// One surface, two masters: the StudioLive and a DAW (Logic Pro) that drives
// Mackie Control itself.
//
// The app owns the physical surface and gives the DAW a virtual MIDI port
// pair to treat as its Mackie Control. A mode button flips the surface:
//
//   console  each control group goes where the assignment says (by
//            default the strips and master to the StudioLive, select, rec,
//            transport and everything else to the DAW), so both run at once.
//   daw      an override: everything passes straight through, both ways.
//
// The DAW keeps writing while the surface shows the console, so what it
// draws is recorded here (DawShadow) and replayed the moment the surface
// flips back: faders, LEDs, V-Pot rings, both LCD rows, the displays.

import { MCU_LCD_WIDTH, type RawMidi } from './mcu-protocol';

export type SurfaceMode = 'console' | 'daw';

/** Any message either side sends: the RawMidi kinds plus sysex and channel pressure. */
export type LinkMsg =
  | RawMidi
  | { type: 'sysex'; bytes: number[] }
  | { type: 'channel aftertouch'; channel: number; pressure: number };

/**
 * Controls are routed by group, and every group has one owner at a time, so
 * the console and the DAW work the same surface together: faders on the
 * StudioLive while the transport runs Logic.
 *
 *   strips     faders 1-8, touch, V-Pots, MUTE, SOLO, BANK/CHANNEL, the layer
 *              keys, and what they draw (LCD, rings, meters, colours, the
 *              assignment display)
 *   master     the master fader
 *   select     SELECT 1-8 and their LEDs
 *   rec        REC 1-8 and their LEDs
 *   transport  transport, utility, modifiers, cursor keys, jog, timecode
 *   other      every other button: F-keys, automation, assign, FLIP, the extras
 *              a surface adds. Only the DAW can use these.
 *   handshake  sysex conversation (device query and reply). Always passed.
 */
export type ControlGroup = 'strips' | 'master' | 'select' | 'rec' | 'transport' | 'other' | 'handshake';
export type Owner = 'console' | 'daw';
/** The groups whose owner the user picks. transport and other are always the DAW's. */
export type Assignment = Record<'strips' | 'master' | 'select' | 'rec', Owner>;

export const DEFAULT_ASSIGNMENT: Assignment = { strips: 'console', master: 'console', select: 'daw', rec: 'daw' };

/** Owner of a group under an assignment. */
export function ownerOf(group: ControlGroup, a: Assignment): Owner {
  switch (group) {
    case 'strips': case 'master': case 'select': case 'rec': return a[group];
    default: return 'daw';
  }
}

/**
 * Transport-like buttons: modifiers (0x46-0x49), the utility and transport
 * block (save, undo, markers, nudge, cycle, drop, replace, click, rewind,
 * forward, stop, play, record: 0x50-0x5F), and cursor / zoom / scrub (0x60-0x65).
 */
export function isDawTransportNote(note: number): boolean {
  return (note >= 0x46 && note <= 0x49) || (note >= 0x50 && note <= 0x65);
}

const JOG_CC = 0x3c;

function noteGroup(note: number, layerNotes: ReadonlySet<number>): ControlGroup {
  if (note <= 0x07) return 'rec';
  if (note <= 0x17) return 'strips';                 // solo, mute
  if (note <= 0x1f) return 'select';
  if (note <= 0x27) return 'strips';                 // V-Pot push
  if (note >= 0x2e && note <= 0x31) return 'strips'; // bank / channel
  if (layerNotes.has(note)) return 'strips';
  if (note >= 0x68 && note <= 0x6f) return 'strips'; // fader touch
  if (note === 0x70) return 'master';
  if (isDawTransportNote(note)) return 'transport';
  return 'other';
}

const MCU_HEADER = [0xf0, 0x00, 0x00, 0x66];

/** A Mackie sysex (F0 00 00 66 dev ...), whatever device it addresses. */
export function isMcuSysex(bytes: number[]): boolean {
  return bytes.length > 5 && MCU_HEADER.every((b, i) => bytes[i] === b);
}

/** Sysex command byte of an MCU message (F0 00 00 66 <dev> <cmd> ...), or -1. */
function mcuCommand(bytes: number[]): number {
  return MCU_HEADER.every((b, i) => bytes[i] === b) ? bytes[5] ?? -1 : -1;
}

/** LCD write (0x12) or scribble colours (0x72, or Behringer's 4C): drawing, not conversation. */
function isDrawingSysex(bytes: number[]): boolean {
  const cmd = mcuCommand(bytes);
  if (cmd === 0x12 || cmd === 0x72) return true;
  return bytes[1] === 0x00 && bytes[2] === 0x20 && bytes[3] === 0x32 && bytes[5] === 0x4c;
}

/**
 * Which group a message belongs to, in either direction. `layerNotes` are
 * the buttons the console uses to pick a layer: they count as strips, so
 * they follow the faders.
 */
export function groupOf(msg: LinkMsg, layerNotes: ReadonlySet<number> = new Set()): ControlGroup {
  switch (msg.type) {
    case 'pitch': return msg.channel === 8 ? 'master' : msg.channel < 8 ? 'strips' : 'other';
    case 'noteon':
    case 'noteoff': return noteGroup(msg.note, layerNotes);
    case 'cc':
      if (msg.controller >= 0x10 && msg.controller <= 0x17) return 'strips';   // V-Pot turn
      if (msg.controller >= 0x30 && msg.controller <= 0x37) return 'strips';   // rings
      if (msg.controller === 0x4a || msg.controller === 0x4b) return 'strips'; // assignment display
      if (msg.controller === JOG_CC || (msg.controller >= 0x40 && msg.controller <= 0x49)) return 'transport';
      return 'other';
    case 'channel aftertouch': return 'strips';                                // meters
    case 'sysex': {
      // Faders to bottom (0x61), all LEDs off (0x62) and reset (0x63) wipe
      // the strips: only the strips' owner may send them.
      const cmd = mcuCommand(msg.bytes);
      if (isDrawingSysex(msg.bytes) || cmd === 0x61 || cmd === 0x62 || cmd === 0x63) return 'strips';
      return 'handshake';
    }
  }
}

/**
 * The last thing the DAW drew on each part of the surface, so it can be put
 * back after the console has had the surface. Meters are not kept: the
 * surface decays them and the DAW sends fresh ones continuously.
 */
export class DawShadow {
  private faders = new Map<number, number>();
  private notes = new Map<number, number>();
  private ccs = new Map<number, number>();
  /** LCD text per sysex device id, 2 x 56. */
  private lcd = new Map<number, string[]>();
  private colors: number[] | null = null;

  record(msg: LinkMsg): void {
    switch (msg.type) {
      case 'pitch': this.faders.set(msg.channel, msg.value); break;
      case 'noteon': this.notes.set(msg.note, msg.velocity); break;
      case 'noteoff': this.notes.set(msg.note, 0); break;
      case 'cc':
        // Rings 0x30-0x37 and the displays 0x40-0x4B hold state.
        if ((msg.controller >= 0x30 && msg.controller <= 0x37) || (msg.controller >= 0x40 && msg.controller <= 0x4b)) {
          this.ccs.set(msg.controller, msg.value);
        }
        break;
      case 'sysex': this.recordSysex(msg.bytes); break;
    }
  }

  private recordSysex(bytes: number[]): void {
    if (mcuCommand(bytes) === 0x12) {
      const dev = bytes[4];
      const offset = bytes[6] ?? 0;
      const text = bytes.slice(7, -1);
      const cells = this.lcd.get(dev) ?? Array(MCU_LCD_WIDTH * 2).fill(' ');
      text.forEach((c, i) => { if (offset + i < cells.length) cells[offset + i] = String.fromCharCode(c); });
      this.lcd.set(dev, cells);
    } else if (isDrawingSysex(bytes)) {
      this.colors = [...bytes];
    }
  }

  /** Everything needed to redraw the DAW's view from scratch. */
  replay(): LinkMsg[] {
    const out: LinkMsg[] = [];
    for (const [channel, value] of this.faders) out.push({ type: 'pitch', channel, value });
    for (const [note, velocity] of this.notes) out.push({ type: 'noteon', channel: 0, note, velocity });
    for (const [controller, value] of this.ccs) out.push({ type: 'cc', channel: 0, controller, value });
    for (const [dev, cells] of this.lcd) {
      out.push({ type: 'sysex', bytes: [...MCU_HEADER, dev, 0x12, 0x00, ...cells.map(c => c.charCodeAt(0)), 0xf7] });
    }
    if (this.colors) out.push({ type: 'sysex', bytes: [...this.colors] });
    return out;
  }

  /** True once the DAW has drawn anything at all, i.e. it is really connected. */
  get seen(): boolean {
    return this.faders.size + this.notes.size + this.lcd.size > 0;
  }
}

// ---------------------------------------------------------------------------
// The Mackie handshake, answered by the bridge on both sides.
//
// A Mackie surface asks its host "who are you" (host connection query, 0x01)
// and goes quiet if nobody answers: an iCON P1-M stops sending its faders and
// buttons. With a DAW in the middle that may not be running, the bridge must
// be the surface's host itself, and the DAW's surface, rather than pass the
// conversation along. Nothing in the handshake is checked: hosts accept any
// response, and so do surfaces.
// ---------------------------------------------------------------------------

/** Serial the bridge reports to the DAW: "SLMC001", 7 ASCII bytes. */
const BRIDGE_SERIAL = [...'SLMC001'].map(c => c.charCodeAt(0));

export const MCU_QUERY_DEVICE = 0x00;

/** Host's device query, sent to a surface when it is attached. */
export function deviceQuery(deviceId: number): number[] {
  return [...MCU_HEADER, deviceId, 0x00, 0xf7];
}

/**
 * The bridge's answer to a handshake message, or null if `bytes` isn't one.
 *   from the surface: 0x01 query → 0x02 host reply (echoing serial and challenge)
 *   from the DAW:     0x00 query → 0x01 (serial, challenge); 0x02 → 0x03 confirm;
 *                     0x13 version request → 0x14 version
 * `swallow` is true for every handshake message, answered or not (0x03, 0x04),
 * so none of it is passed through.
 */
export function answerHandshake(bytes: number[], from: 'surface' | 'daw'): { reply: number[] | null; swallow: boolean } {
  const cmd = mcuCommand(bytes);
  const dev = bytes[4];
  const pass = { reply: null, swallow: false };
  if (cmd < 0) return pass;
  if (from === 'surface') {
    if (cmd === 0x01) {
      const body = bytes.slice(6, -1);
      const serial = body.length >= 11 ? body.slice(0, 7) : Array(7).fill(0);
      const challenge = body.length >= 11 ? body.slice(7, 11) : Array(4).fill(0);
      return { reply: [...MCU_HEADER, dev, 0x02, ...serial, ...challenge, 0xf7], swallow: true };
    }
    if (cmd === 0x03 || cmd === 0x04) return { reply: null, swallow: true };
    return pass;
  }
  switch (cmd) {
    case 0x00: return { reply: [...MCU_HEADER, dev, 0x01, ...BRIDGE_SERIAL, 0x00, 0x00, 0x00, 0x00, 0xf7], swallow: true };
    case 0x02: return { reply: [...MCU_HEADER, dev, 0x03, ...BRIDGE_SERIAL, 0xf7], swallow: true };
    case 0x13: return { reply: [...MCU_HEADER, dev, 0x14, ...[...'V1.00'].map(c => c.charCodeAt(0)), 0xf7], swallow: true };
    default: return pass;
  }
}
