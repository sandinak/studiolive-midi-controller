// Mackie Control Universal (MCU) protocol — decode what a surface sends and
// encode what we send back. Pure functions, no I/O, so every byte is testable.
//
// The MCU protocol is what the "audio" control surfaces speak natively or in
// their DAW mode: Behringer X-Touch / X-Touch Extender (MC mode), iCON
// P1-M / P1-X / Platform M+, the X-Touch Compact and Mini in MC mode, and the
// BCF2000 in Mackie emulation. Speaking it once gets all of them.
//
// Wire summary (channels are wire 0-15 here, as easymidi reports them):
//   fader       pitch bend, channel 0-7 = strips, 8 = master, 14-bit
//   fader touch note 0x68-0x6F strips, 0x70 master; velocity 127 / 0
//   buttons     note on, velocity 127 pressed / 0 released (rarely note off)
//   V-Pot turn  CC 0x10-0x17, bit 6 = counter-clockwise, bits 0-5 = ticks
//   V-Pot ring  CC 0x30-0x37 out
//   LEDs        note on out, velocity 127 on / 1 blink / 0 off
//   meters      channel pressure on channel 0, (strip << 4) | level 0-12
//   LCD         sysex F0 00 00 66 <dev> 12 <offset> <ascii...> F7, 2 x 56
//   7-segment   CC 0x40-0x4B, assignment display is 0x4B (left) / 0x4A

/** Note numbers for the controls this bridge uses. */
export const McuNote = {
  REC: 0x00,          // 0x00-0x07
  SOLO: 0x08,         // 0x08-0x0F
  MUTE: 0x10,         // 0x10-0x17
  SELECT: 0x18,       // 0x18-0x1F
  VPOT_PUSH: 0x20,    // 0x20-0x27
  BANK_LEFT: 0x2e,
  BANK_RIGHT: 0x2f,
  CHANNEL_LEFT: 0x30,
  CHANNEL_RIGHT: 0x31,
  FLIP: 0x32,
  F1: 0x36,           // F1-F8 = 0x36-0x3D
  // "Global view" row (labelled MIDI TRACKS ... USER on the MCU and X-Touch).
  MIDI_TRACKS: 0x3e,
  INPUTS: 0x3f,
  AUDIO_TRACKS: 0x40,
  AUDIO_INST: 0x41,
  AUX: 0x42,
  BUSSES: 0x43,
  OUTPUTS: 0x44,
  USER: 0x45,
  FADER_TOUCH: 0x68,  // 0x68-0x6F
  MASTER_TOUCH: 0x70,
} as const;

export const MCU_STRIPS = 8;
export const MCU_MASTER_CHANNEL = 8;
export const MCU_LCD_WIDTH = 56;
export const MCU_CELL = 7;
/** Highest meter segment the MCU protocol defines (0x0C = clip-free top). */
export const MCU_METER_MAX = 12;

/** Sysex device id: 0x14 for a main unit, 0x15 for an extender. */
export type McuDeviceId = 0x14 | 0x15;

/** A raw MIDI message as easymidi reports it (wire channel 0-15). */
export type RawMidi =
  | { type: 'noteon' | 'noteoff'; channel: number; note: number; velocity: number }
  | { type: 'cc'; channel: number; controller: number; value: number }
  | { type: 'pitch'; channel: number; value: number };

/** What a surface control means, independent of its bytes. */
export type McuEvent =
  | { kind: 'fader'; strip: number; value: number }            // value 0-16383
  | { kind: 'master-fader'; value: number }
  | { kind: 'touch'; strip: number; touched: boolean }
  | { kind: 'master-touch'; touched: boolean }
  | { kind: 'vpot'; strip: number; delta: number }             // signed ticks
  | { kind: 'button'; note: number; pressed: boolean };

/** Decode one raw message. Returns null for anything the protocol doesn't define. */
export function decodeMcu(msg: RawMidi): McuEvent | null {
  switch (msg.type) {
    case 'pitch': {
      const value = clamp(Math.round(msg.value), 0, 16383);
      if (msg.channel >= 0 && msg.channel < MCU_STRIPS) {
        return { kind: 'fader', strip: msg.channel, value };
      }
      if (msg.channel === MCU_MASTER_CHANNEL) return { kind: 'master-fader', value };
      return null;
    }
    case 'cc': {
      if (msg.controller >= 0x10 && msg.controller <= 0x17) {
        const ticks = msg.value & 0x3f;
        if (ticks === 0) return null;
        const delta = msg.value & 0x40 ? -ticks : ticks;
        return { kind: 'vpot', strip: msg.controller - 0x10, delta };
      }
      return null;
    }
    case 'noteon':
    case 'noteoff': {
      const pressed = msg.type === 'noteon' && msg.velocity > 0;
      if (msg.note >= McuNote.FADER_TOUCH && msg.note < McuNote.FADER_TOUCH + MCU_STRIPS) {
        return { kind: 'touch', strip: msg.note - McuNote.FADER_TOUCH, touched: pressed };
      }
      if (msg.note === McuNote.MASTER_TOUCH) return { kind: 'master-touch', touched: pressed };
      return { kind: 'button', note: msg.note, pressed };
    }
  }
  return null;
}

/** Fader position 0-100 (the StudioLive's linear fader travel) → 14-bit. */
export function percentToPitch(pct: number): number {
  return Math.round((clamp(pct, 0, 100) / 100) * 16383);
}

/** 14-bit fader position → 0-100. */
export function pitchToPercent(value: number): number {
  return (clamp(value, 0, 16383) / 16383) * 100;
}

/** Motor fader: move strip (0-7) or master (8) to `pct`. */
export function encodeFader(channel: number, pct: number): RawMidi {
  return { type: 'pitch', channel, value: percentToPitch(pct) };
}

export type LedState = 'off' | 'on' | 'blink';

export function encodeLed(note: number, state: LedState): RawMidi {
  const velocity = state === 'on' ? 0x7f : state === 'blink' ? 0x01 : 0x00;
  return { type: 'noteon', channel: 0, note, velocity };
}

/**
 * V-Pot LED ring showing a pan position (0-100, 50 = centre) as a single dot.
 * Ring positions run 1-11 with 6 in the middle; 0 would blank the ring.
 */
export function encodePanRing(strip: number, pan: number): RawMidi {
  const position = 1 + Math.round((clamp(pan, 0, 100) / 100) * 10);
  return { type: 'cc', channel: 0, controller: 0x30 + strip, value: position };
}

export function encodeRingOff(strip: number): RawMidi {
  return { type: 'cc', channel: 0, controller: 0x30 + strip, value: 0 };
}

/** Meter level 0-12 for a strip. Sent as channel pressure; the surface decays it. */
export function encodeMeter(strip: number, level: number): number[] {
  const lvl = clamp(Math.round(level), 0, MCU_METER_MAX);
  return [0xd0, ((strip & 0x07) << 4) | lvl];
}

/**
 * StudioLive meter sample (u16, full scale 65535) → MCU meter level 0-12.
 * The 60 dB the app's own meters show is spread over the 12 segments, 5 dB each.
 */
export function u16ToMeterLevel(sample: number): number {
  if (!(sample > 0)) return 0;
  const db = 20 * Math.log10(Math.min(sample, 65535) / 65535);
  return clamp(Math.round((db + 60) / 5), 0, MCU_METER_MAX);
}

/** Write `text` to the LCD starting at `offset` (0-111; the bottom row starts at 56). */
export function encodeLcd(deviceId: McuDeviceId, offset: number, text: string): number[] {
  const bytes = [...lcdAscii(text)].map(c => c.charCodeAt(0));
  return [0xf0, 0x00, 0x00, 0x66, deviceId, 0x12, clamp(offset, 0, 111), ...bytes, 0xf7];
}

/** Fit a label into one 7-character LCD cell: 6 characters and a gap. */
export function lcdCell(text: string): string {
  const clean = lcdAscii(text);
  return (clean.length > MCU_CELL - 1 ? clean.slice(0, MCU_CELL - 1) : clean).padEnd(MCU_CELL, ' ');
}

/** The LCD takes 7-bit printable ASCII only. Anything else becomes a space. */
function lcdAscii(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, ' ');
}

/**
 * Two-character assignment display (the "LI" / "AU" window). MCU 7-segment
 * characters are the low six bits of ASCII, so letters are 1-26 and digits
 * keep their codes.
 */
export function encodeAssignment(text: string): RawMidi[] {
  const chars = (text + '  ').slice(0, 2).toUpperCase();
  return [
    { type: 'cc', channel: 0, controller: 0x4b, value: sevenSegment(chars[0]) },
    { type: 'cc', channel: 0, controller: 0x4a, value: sevenSegment(chars[1]) },
  ];
}

function sevenSegment(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 0x40 && code <= 0x5f) return code - 0x40;
  return code & 0x3f;
}

/**
 * X-Touch scribble-strip colours in Mackie Control mode:
 * F0 00 00 66 <dev> 72 <c0..c7> F7, dev 0x14 main / 0x15 extender. This is
 * what Logic sends (seen on the bridge 2026-12-02). Behringer's own
 * F0 00 20 32 <dev> 4C form is for its Xctl mode; in MC mode the X-Touch
 * ignored it and the strips stayed dark.
 */
export const XTOUCH_COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;

export function encodeXTouchColors(deviceId: McuDeviceId, colors: number[]): number[] {
  const padded = Array.from({ length: MCU_STRIPS }, (_, i) => clamp(colors[i] ?? 7, 0, 7));
  return [0xf0, 0x00, 0x00, 0x66, deviceId, 0x72, ...padded, 0xf7];
}

/**
 * Nearest X-Touch colour for a console channel colour. Accepts the forms
 * MixerManager.getChannelColor returns: "#rrggbb", "#rrggbbaa", "rrggbb".
 * Unknown or dark colours give white, so a strip is never unreadable.
 */
export function hexToXTouchColor(hex: string | null | undefined): number {
  if (!hex) return 7;
  const m = /^#?([0-9a-f]{6})/i.exec(hex.trim());
  if (!m) return 7;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 0xff, g = (n >> 8) & 0xff, b = n & 0xff;
  const max = Math.max(r, g, b);
  if (max < 48) return 7;
  // Threshold each primary at half the brightest one; that names the hue
  // without caring how saturated the console's palette is.
  const on = (v: number) => (v >= max / 2 ? 1 : 0);
  // The X-Touch palette is indexed by exactly these bits: 1 red, 2 green,
  // 3 yellow, 4 blue, 5 magenta, 6 cyan, 7 white.
  return on(r) | (on(g) << 1) | (on(b) << 2);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
