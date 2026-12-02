// Which MIDI ports are Mackie Control surfaces, and what each one has.
//
// Matching is on the port name the OS reports, with case and punctuation
// ignored ("X-TOUCH_EXT", "X-Touch-Ext 1", "MIDIIN2 (X-Touch-Ext)" all reduce
// to the same thing). The first profile that matches wins, so the more
// specific names come first.

import type { McuDeviceId } from './mcu-protocol';
import type { StripType } from './mcu-controller';

export interface SurfaceProfile {
  id: string;
  /** Shown in the UI and the log. */
  label: string;
  /** Tested against the port name with everything but [a-z0-9] removed. */
  match: RegExp;
  /** Sysex id for LCD writes: 0x14 main, 0x15 extender. */
  deviceId: McuDeviceId;
  /** An extender carries strips only: no master fader, no bank buttons of its own. */
  extender: boolean;
  /** Has the 2 x 56 character LCD (or a screen that takes the same sysex). */
  lcd: boolean;
  /** Takes the Behringer scribble-strip colour sysex. */
  xtouchColors: boolean;
  /**
   * The device has a non-Mackie mode with the same port name, where CC 16-23
   * are ordinary knobs. Such a surface is only taken over once it sends a
   * fader as pitch bend, which nothing in its standard mode does.
   */
  dualMode: boolean;
  /** Channel strips on the unit when not 8. */
  strips?: number;
  /**
   * The buttons that pick a layer, when the surface lacks the usual ones
   * (global-view buttons and F1-F6). Replaces the defaults entirely.
   */
  layerButtons?: Partial<Record<StripType, number>>;
  /** Has a touchscreen whose button labels the bridge can set (see icon-p1m-labels). */
  screenLabels?: 'icon-p1m';
  /**
   * The device has this many DAW slots, each a Mackie device on its own port
   * (1..n). Whichever one the user has selected is the one that sends; the
   * bridge listens on all of them and follows it.
   */
  slotPorts?: number;
  /** Faders without touch sense (or no faders): moves are taken without a touch. */
  noTouch?: boolean;
  /**
   * Extra buttons that bank one channel left and right, for a surface whose
   * own channel buttons send other notes. They count as the console's.
   */
  channelButtons?: [number, number];
}

const MAIN = 0x14 as const;
const EXT = 0x15 as const;

export const SURFACE_PROFILES: SurfaceProfile[] = [
  // ---- Behringer -----------------------------------------------------------
  { id: 'xtouch-ext', label: 'Behringer X-Touch Extender', match: /xtouch.?ext/,
    deviceId: EXT, extender: true, lcd: true, xtouchColors: true, dualMode: false },
  { id: 'xtouch-compact', label: 'Behringer X-Touch Compact (MC mode)', match: /xtouchcompact/,
    deviceId: MAIN, extender: false, lcd: false, xtouchColors: false, dualMode: true },
  { id: 'xtouch-mini', label: 'Behringer X-Touch Mini (MC mode)', match: /xtouchmini/,
    deviceId: MAIN, extender: false, lcd: false, xtouchColors: false, dualMode: true , noTouch: true },
  { id: 'xtouch', label: 'Behringer X-Touch', match: /xtouch/,
    deviceId: MAIN, extender: false, lcd: true, xtouchColors: true, dualMode: false },
  { id: 'bcf2000', label: 'Behringer BCF2000 (Mackie emulation)', match: /bcf2000/,
    deviceId: MAIN, extender: false, lcd: false, xtouchColors: false, dualMode: true , noTouch: true },

  // ---- iCON Pro Audio --------------------------------------------------------
  // P1-X and Platform X+ are the extenders; P1-M, P1-Nano and Platform M+ are mains.
  { id: 'icon-p1x', label: 'iCON P1-X', match: /p1x/,
    deviceId: EXT, extender: true, lcd: true, xtouchColors: false, dualMode: false },
  { id: 'icon-platform-x', label: 'iCON Platform X+', match: /platformx/,
    deviceId: EXT, extender: true, lcd: true, xtouchColors: false, dualMode: false },
  // The touchscreen grid's labels and notes come from iCON's iMap layout. In
  // Logic mode, page 2 sends the standard global-view notes (Inputs, Aux,
  // Busses, Outputs, Audio Tracks, User), so the default layer buttons apply;
  // docs/usage.md has a layout that relabels them for the console.
  { id: 'icon-p1m', label: 'iCON P1-M', match: /p1m/,
    deviceId: MAIN, extender: false, lcd: true, xtouchColors: false, dualMode: false,
    screenLabels: 'icon-p1m', slotPorts: 3 },
  { id: 'icon-p1nano', label: 'iCON P1-Nano', match: /p1nano/,
    deviceId: MAIN, extender: false, lcd: true, xtouchColors: false, dualMode: false },
  { id: 'icon-platform-m', label: 'iCON Platform M+', match: /platformm/,
    deviceId: MAIN, extender: false, lcd: true, xtouchColors: false, dualMode: false },

  // ---- PreSonus -------------------------------------------------------------
  // FaderPort 2 (2018): one Mackie-style strip, no display. Its port is "PreSonus FP2".
  { id: 'faderport2', label: 'PreSonus FaderPort 2', match: /presonusfp2|faderport2/,
    deviceId: MAIN, extender: false, lcd: false, xtouchColors: false, dualMode: false, strips: 1,
    // Prev / Next send SELECT 1 / SELECT 2 (seen on the hardware 2026-12-02).
    channelButtons: [0x18, 0x19] },

  // ---- Anything that says what it is ------------------------------------------
  { id: 'mcu-xt', label: 'Mackie Control extender', match: /mackiecontrolxt|mcuxt|mackiecontrolextender/,
    deviceId: EXT, extender: true, lcd: true, xtouchColors: false, dualMode: false },
  { id: 'mcu', label: 'Mackie Control', match: /mackiecontrol|mcupro|^mcu/,
    deviceId: MAIN, extender: false, lcd: true, xtouchColors: false, dualMode: false },
];

/** Reduce a port name to the form the profiles match against. */
export function normalizePortName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Ports a surface exposes that are not its control port. iCON and Behringer
 * units on Windows show "MIDIIN2 (...)" / "MIDIOUT2 (...)" for a DIN thru;
 * attaching to that would be a second, silent copy of the same surface.
 */
function isSecondaryPort(name: string): boolean {
  const n = name.trim();
  return /^midi(in|out)[2-9]\b/i.test(n) || /\bport\s*[2-9]\s*$/i.test(n)
    // The full-size X-Touch shows "X-Touch INT" (its Mackie port) and
    // "X-Touch EXT" (its rear MIDI DIN sockets), seen on macOS 2026-12-02.
    // The Extender is "X-Touch-Ext", with a hyphen.
    || /^x-touch ext\b/i.test(n);
}

export function profileForPort(name: string): SurfaceProfile | null {
  if (isSecondaryPort(name)) return null;
  const norm = normalizePortName(name);
  return SURFACE_PROFILES.find(p => p.match.test(norm)) ?? null;
}

/**
 * The output port to pair with an input port. Same name first (macOS, Linux
 * ALSA), then the usual In/Out swaps, then any output with the same
 * normalised name once "in"/"out" words are dropped.
 */
export function findOutputFor(inputName: string, outputs: string[]): string | null {
  if (outputs.includes(inputName)) return inputName;
  const swaps: [RegExp, string][] = [
    [/\bOut\b/, 'In'], [/\bOUT\b/, 'IN'], [/\bout\b/, 'in'],
    [/MIDIIN/i, 'MIDIOUT'],
  ];
  for (const [re, rep] of swaps) {
    const candidate = inputName.replace(re, rep);
    if (candidate !== inputName && outputs.includes(candidate)) return candidate;
  }
  const stem = (s: string) => normalizePortName(s.replace(/\b(midi\s*)?(in|out)(put)?\b/gi, ''));
  const want = stem(inputName);
  return outputs.find(o => stem(o) === want) ?? null;
}

/**
 * A multi-port device's n-th port, given the name of its first:
 * "iCON P1-M Port 1" -> "iCON P1-M Port 3" on macOS and Linux,
 * "MIDIIN3 (iCON P1-M)" / "MIDIOUT3 (iCON P1-M)" on Windows.
 */
export function siblingPort(firstName: string, n: number, ports: string[], dir: 'in' | 'out'): string | null {
  const byPort = firstName.replace(/\bPort\s*1\b/i, m => m.replace('1', String(n)));
  if (byPort !== firstName && ports.includes(byPort)) return byPort;
  const strip = (x: string) => x.replace(/^MIDI(IN|OUT)\d*\s*\((.*)\)$/i, '$2');
  const device = normalizePortName(strip(firstName).replace(/\bPort\s*\d+\b/i, ''));
  const prefix = new RegExp(`^MIDI${dir === 'in' ? 'IN' : 'OUT'}${n}\\s*\\(`, 'i');
  return ports.find(o => prefix.test(o) && normalizePortName(strip(o)) === device) ?? null;
}

export function siblingOutput(firstName: string, n: number, outputs: string[]): string | null {
  return siblingPort(firstName, n, outputs, 'out');
}
