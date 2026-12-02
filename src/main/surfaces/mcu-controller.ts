// Drives one or more Mackie Control units as a single banked surface over
// the StudioLive.
//
// The units are laid side by side: with an X-Touch and an X-Touch Extender
// the strips read 1-16, and BANK moves all sixteen at once. Layer (which
// kind of mixer channel the strips show) and bank are shared; touch, what has
// been drawn on each LCD, and the motor positions are per unit.
//
// What the controls do:
//   fader              channel level (linear travel, as the app's own faders)
//   master fader       Main L/R
//   V-Pot              pan; push = centre
//   MUTE / SOLO        toggle; LEDs follow the console, not our guess
//   BANK < >           by the number of strips; CHANNEL < > by one
//   INPUTS / AUX / BUSSES / OUTPUTS / AUDIO TRACKS / USER, or F1-F6:
//                      layer = inputs, aux mixes, FX buses, subgroups,
//                      FX returns, DCAs
//
// Nothing here can reach phantom power, gain or any Run-mode-locked switch.

import {
  MCU_CELL,
  MCU_LCD_WIDTH,
  MCU_MASTER_CHANNEL,
  MCU_STRIPS,
  McuNote,
  decodeMcu,
  encodeAssignment,
  encodeFader,
  encodeLcd,
  encodeLed,
  encodeMeter,
  encodePanRing,
  encodeRingOff,
  encodeXTouchColors,
  hexToXTouchColor,
  lcdCell,
  pitchToPercent,
  u16ToMeterLevel,
  type RawMidi,
} from './mcu-protocol';
import type { SurfaceProfile } from './surface-profiles';

/** Mixer channel kinds a layer can show. Names match presonus-studiolive-api. */
export type StripType = 'LINE' | 'AUX' | 'FX' | 'SUB' | 'FXRETURN' | 'DCA';

export interface StripTarget {
  type: StripType;
  channel: number;
}

/** What the controller needs from the mixer. index.ts adapts MixerManager to this. */
export interface SurfaceMixer {
  isConnected(): boolean;
  channelCount(type: StripType): number;
  getName(type: StripType, channel: number): string | null;
  getLevel(type: StripType | 'MAIN', channel: number): number | null;   // 0-100
  getMute(type: StripType, channel: number): boolean | null;
  getSolo(type: StripType, channel: number): boolean | null;
  getPan(type: StripType, channel: number): number | null;              // 0-100
  getColor(type: StripType, channel: number): string | null;
  setVolume(type: StripType | 'MAIN', channel: number, pct: number): void;
  toggleMute(type: StripType, channel: number): void;
  toggleSolo(type: StripType, channel: number): void;
  setPan(type: StripType, channel: number, pan: number): void;
}

/** Bytes out to one unit. */
export interface SurfaceIo {
  send(msg: RawMidi): void;
  sendBytes(bytes: number[]): void;
}

interface LayerDef {
  type: StripType;
  /** Two characters for the assignment display. */
  code: string;
  /** Short prefix for a strip whose channel has no name. */
  prefix: string;
  /** Buttons that select it: a global-view button and an F-key, for surfaces without the former. */
  notes: number[];
  hasMute: boolean;
  hasSolo: boolean;
  hasPan: boolean;
}

export const LAYERS: LayerDef[] = [
  { type: 'LINE', code: 'IN', prefix: 'Ch', notes: [McuNote.INPUTS, McuNote.F1], hasMute: true, hasSolo: true, hasPan: true },
  { type: 'AUX', code: 'AU', prefix: 'Aux', notes: [McuNote.AUX, McuNote.F1 + 1], hasMute: true, hasSolo: false, hasPan: false },
  { type: 'FX', code: 'FX', prefix: 'FX', notes: [McuNote.BUSSES, McuNote.F1 + 2], hasMute: true, hasSolo: false, hasPan: false },
  { type: 'SUB', code: 'SU', prefix: 'Sub', notes: [McuNote.OUTPUTS, McuNote.F1 + 3], hasMute: true, hasSolo: true, hasPan: true },
  { type: 'FXRETURN', code: 'FR', prefix: 'FXR', notes: [McuNote.AUDIO_TRACKS, McuNote.F1 + 4], hasMute: true, hasSolo: true, hasPan: true },
  { type: 'DCA', code: 'DC', prefix: 'DCA', notes: [McuNote.USER, McuNote.F1 + 5], hasMute: false, hasSolo: false, hasPan: false },
];

/** The buttons that pick a layer. They travel with the strips when the surface is shared. */
export const LAYER_NOTES: ReadonlySet<number> = new Set(LAYERS.flatMap(l => l.notes));

const DEFAULT_LAYER_BUTTONS: ReadonlyMap<number, StripType> = new Map(LAYERS.flatMap(l => l.notes.map(n => [n, l.type] as const)));
const layerButtonCache = new WeakMap<SurfaceProfile, ReadonlyMap<number, StripType>>();

/**
 * Note -> layer for a surface. A profile with its own `layerButtons` uses
 * only those (the iCON P1-M has none of the labelled layer buttons); others
 * use the global-view buttons and F1-F6.
 */
export function layerButtonsFor(profile: SurfaceProfile): ReadonlyMap<number, StripType> {
  if (!profile.layerButtons) return DEFAULT_LAYER_BUTTONS;
  let map = layerButtonCache.get(profile);
  if (!map) {
    map = new Map(Object.entries(profile.layerButtons).map(([type, note]) => [note as number, type as StripType]));
    layerButtonCache.set(profile, map);
  }
  return map;
}

/** The layer buttons of a surface as a set, for routing. */
export function layerNotesFor(profile: SurfaceProfile): ReadonlySet<number> {
  return new Set([...layerButtonsFor(profile).keys(), ...(profile.channelButtons ?? [])]);
}

/** How long a value stays on the LCD's bottom row after it was changed. */
const VALUE_HOLD_MS = 1500;
/** Untouched fader messages within this window that mean a hand, not a motor settling. */
const UNTOUCHED_RUN = 12;
const UNTOUCHED_WINDOW_MS = 1500;

/** After we move a level, ignore the console echoing it back for this long (surfaces without touch sense). */
const ECHO_GUARD_MS = 400;
/** V-Pot pan step per tick, in the console's 0-100 pan units. */
const PAN_STEP = 2;

interface Unit {
  name: string;
  profile: SurfaceProfile;
  io: SurfaceIo;
  /** Global strip index of this unit's strip 0. */
  offset: number;
  touched: boolean[];
  masterTouched: boolean;
  /**
   * Fader moves are taken only while the fader is touched, so motors
   * settling (which the X-Touch reports as moves) never write to the console.
   * Cleared if the unit turns out not to send touch after all.
   */
  needsTouch: boolean;
  /** Untouched moves per fader key since the last touch, to spot a unit without touch sense. */
  untouched: Map<string, { count: number; since: number }>;
  /** Last value sent per output key, so a refresh only sends what changed. */
  sent: Map<string, string>;
}

export class McuController {
  private units: Unit[] = [];
  private layerIndex = 0;
  private bankStart = 0;
  /** Strip index → time of our last level write, for the echo guard. */
  private lastLocalMove = new Map<string, number>();
  /**
   * Our last pan writes. A fast V-Pot turn sends ticks faster than the
   * console confirms them (~150 ms), so each tick builds on what we last
   * wrote rather than on a console value that is still catching up.
   */
  private lastLocalPan = new Map<string, { pan: number; at: number }>();
  /** Global strip index → bottom-row text and when it expires. */
  private heldValues = new Map<number, { text: string; until: number }>();
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  /** Which parts of the surface are the console's to draw; the rest belong to the DAW. */
  private ownsStrips = true;
  private ownsMaster = true;

  constructor(private mixer: SurfaceMixer, private now: () => number = Date.now) {}

  // ---------------------------------------------------------------------------
  // Units
  // ---------------------------------------------------------------------------

  /**
   * Attach a unit. Mains come first, then extenders, each in the order they
   * were attached, so strips 1-8 sit on the unit with the master fader.
   */
  addUnit(name: string, profile: SurfaceProfile, io: SurfaceIo): void {
    if (this.units.some(u => u.name === name)) return;
    this.units.push({
      name, profile, io, offset: 0,
      touched: Array(MCU_STRIPS).fill(false), masterTouched: false, sent: new Map(),
      needsTouch: !profile.noTouch, untouched: new Map(),
    });
    this.relayout();
    this.refresh();
  }

  removeUnit(name: string): void {
    const before = this.units.length;
    this.units = this.units.filter(u => u.name !== name);
    if (this.units.length !== before) {
      this.relayout();
      this.refresh();
    }
  }

  unitNames(): string[] {
    return this.units.map(u => u.name);
  }

  describe(): { name: string; label: string; strips: [number, number]; layer: StripType }[] {
    const layer = this.layer();
    return this.units.map(u => {
      const first = this.bankStart + u.offset + 1;
      return { name: u.name, label: u.profile.label, strips: [first, first + stripsOf(u) - 1] as [number, number], layer: layer.type };
    });
  }

  get layerType(): StripType {
    return this.layer().type;
  }

  get bank(): number {
    return this.bankStart;
  }

  private relayout(): void {
    const ordered = [
      ...this.units.filter(u => !u.profile.extender),
      ...this.units.filter(u => u.profile.extender),
    ];
    let offset = 0;
    for (const u of ordered) { u.offset = offset; offset += stripsOf(u); }
    this.units = ordered;
    this.clampBank();
  }

  private totalStrips(): number {
    return this.units.reduce((n, u) => n + stripsOf(u), 0);
  }

  private layer(): LayerDef {
    return LAYERS[this.layerIndex];
  }

  /** The mixer channel under a global strip index, or null past the last channel. */
  targetFor(globalStrip: number): StripTarget | null {
    const layer = this.layer();
    const channel = this.bankStart + globalStrip + 1;
    const count = this.mixer.channelCount(layer.type);
    if (channel < 1 || channel > count) return null;
    return { type: layer.type, channel };
  }

  private clampBank(): void {
    const count = this.mixer.channelCount(this.layer().type);
    const maxStart = Math.max(0, count - Math.max(1, this.totalStrips()));
    this.bankStart = Math.min(Math.max(0, this.bankStart), maxStart);
  }

  // ---------------------------------------------------------------------------
  // Surface → mixer
  // ---------------------------------------------------------------------------

  /** Handle one raw message from a unit. Returns true if it meant something to us. */
  handleInput(unitName: string, msg: RawMidi): boolean {
    const unit = this.units.find(u => u.name === unitName);
    if (!unit) return false;
    const ev = decodeMcu(msg);
    if (!ev) return false;
    // A strip number the unit doesn't have would land on the next unit's channel.
    if ('strip' in ev && ev.strip >= stripsOf(unit)) return false;

    switch (ev.kind) {
      case 'fader': {
        if (!this.handMoved(unit, `fader${ev.strip}`, unit.touched[ev.strip])) return true;
        const target = this.targetFor(unit.offset + ev.strip);
        if (!target || !this.mixer.isConnected()) return true;
        const pct = pitchToPercent(ev.value);
        this.lastLocalMove.set(key(target), this.now());
        this.mixer.setVolume(target.type, target.channel, pct);
        // The motor must not fight the hand, but the cache must know where
        // the fader is, or the next refresh would yank it back.
        unit.sent.set(`fader${ev.strip}`, JSON.stringify(encodeFader(ev.strip, pct)));
        this.holdValue(unit.offset + ev.strip, `${Math.round(pct)}%`);
        return true;
      }
      case 'master-fader': {
        if (!this.handMoved(unit, 'fader8', unit.masterTouched)) return true;
        if (unit.profile.extender || !this.mixer.isConnected()) return true;
        this.lastLocalMove.set('MAIN-1', this.now());
        const pct = pitchToPercent(ev.value);
        this.mixer.setVolume('MAIN', 1, pct);
        unit.sent.set('fader8', JSON.stringify(encodeFader(MCU_MASTER_CHANNEL, pct)));
        return true;
      }
      case 'touch':
        unit.touched[ev.strip] = ev.touched;
        unit.untouched.delete(`fader${ev.strip}`);
        // On release, put the motor where the console really is.
        if (!ev.touched) this.renderStrip(unit, ev.strip, true);
        return true;
      case 'master-touch':
        unit.masterTouched = ev.touched;
        unit.untouched.delete('fader8');
        if (!ev.touched) this.renderMaster(unit, true);
        return true;
      case 'vpot': {
        const target = this.targetFor(unit.offset + ev.strip);
        if (!target || !this.layer().hasPan || !this.mixer.isConnected()) return true;
        const mine = this.lastLocalPan.get(key(target));
        const current = mine && this.now() - mine.at < ECHO_GUARD_MS
          ? mine.pan
          : this.mixer.getPan(target.type, target.channel) ?? 50;
        const next = Math.min(100, Math.max(0, current + ev.delta * PAN_STEP));
        this.lastLocalPan.set(key(target), { pan: next, at: this.now() });
        this.mixer.setPan(target.type, target.channel, next);
        this.onPan(target.type, target.channel, next);
        this.holdValue(unit.offset + ev.strip, panText(next));
        return true;
      }
      case 'button':
        if (!ev.pressed) return true;
        return this.handleButton(unit, ev.note);
    }
  }

  /**
   * Whether a fader message is a hand on the fader rather than its motor.
   * A unit that should send touch but sends a long run of untouched moves
   * (a hand, with touch sense off or absent) is trusted from then on.
   */
  private handMoved(unit: Unit, key: string, touched: boolean): boolean {
    if (!unit.needsTouch || touched) return true;
    const now = this.now();
    const run = unit.untouched.get(key);
    const r = run && now - run.since < UNTOUCHED_WINDOW_MS ? run : { count: 0, since: now };
    r.count++;
    unit.untouched.set(key, r);
    if (r.count < UNTOUCHED_RUN) return false;
    unit.needsTouch = false;
    console.log(`Control surface ${unit.profile.label}: faders move without touch; taking moves as they come`);
    return true;
  }

  private handleButton(unit: Unit, note: number): boolean {
    const channel = unit.profile.channelButtons;
    if (channel && note === channel[0]) return this.moveBank(-1);
    if (channel && note === channel[1]) return this.moveBank(1);
    const stripButton = (base: number) => note >= base && note < base + stripsOf(unit) ? note - base : -1;

    let s = stripButton(McuNote.MUTE);
    if (s >= 0) {
      const t = this.targetFor(unit.offset + s);
      if (t && this.layer().hasMute && this.mixer.isConnected()) this.mixer.toggleMute(t.type, t.channel);
      return true;
    }
    s = stripButton(McuNote.SOLO);
    if (s >= 0) {
      const t = this.targetFor(unit.offset + s);
      if (t && this.layer().hasSolo && this.mixer.isConnected()) this.mixer.toggleSolo(t.type, t.channel);
      return true;
    }
    s = stripButton(McuNote.VPOT_PUSH);
    if (s >= 0) {
      const t = this.targetFor(unit.offset + s);
      if (t && this.layer().hasPan && this.mixer.isConnected()) {
        this.lastLocalPan.set(key(t), { pan: 50, at: this.now() });
        this.mixer.setPan(t.type, t.channel, 50);
        this.onPan(t.type, t.channel, 50);
        this.holdValue(unit.offset + s, panText(50));
      }
      return true;
    }

    switch (note) {
      case McuNote.BANK_LEFT: return this.moveBank(-Math.max(1, this.totalStrips()));
      case McuNote.BANK_RIGHT: return this.moveBank(Math.max(1, this.totalStrips()));
      case McuNote.CHANNEL_LEFT: return this.moveBank(-1);
      case McuNote.CHANNEL_RIGHT: return this.moveBank(1);
    }

    const layerType = layerButtonsFor(unit.profile).get(note);
    if (layerType) {
      this.setLayer(layerType);
      return true;
    }
    return false;
  }

  moveBank(delta: number): boolean {
    const before = this.bankStart;
    this.bankStart += delta;
    this.clampBank();
    if (this.bankStart !== before) {
      this.heldValues.clear();
      this.refresh();
    }
    return true;
  }

  /** Switch the strips to another kind of channel. Unknown or empty layers are refused. */
  setLayer(type: StripType): boolean {
    const idx = LAYERS.findIndex(l => l.type === type);
    if (idx < 0 || this.mixer.channelCount(type) < 1) return false;
    if (idx !== this.layerIndex) {
      this.layerIndex = idx;
      this.bankStart = 0;
      this.heldValues.clear();
    }
    this.refresh();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Mixer → surface
  // ---------------------------------------------------------------------------

  /** A channel level changed on the console (or from the app, or from us). */
  onLevel(type: string, channel: number, pct: number): void {
    const t = type.toUpperCase();
    const k = `${t}-${channel}`;
    if (this.now() - (this.lastLocalMove.get(k) ?? -Infinity) < ECHO_GUARD_MS) return;
    if (t === 'MAIN') {
      for (const u of this.units) if (!u.profile.extender && !u.masterTouched) this.sendCached(u, 'fader8', encodeFader(MCU_MASTER_CHANNEL, pct));
      return;
    }
    this.forStrip(t, channel, (u, strip) => {
      if (!u.touched[strip]) this.sendCached(u, `fader${strip}`, encodeFader(strip, pct));
    });
  }

  onMute(type: string, channel: number, muted: boolean): void {
    if (!this.layer().hasMute) return;
    this.forStrip(type.toUpperCase(), channel, (u, strip) =>
      this.sendCached(u, `mute${strip}`, encodeLed(McuNote.MUTE + strip, muted ? 'on' : 'off')));
  }

  onSolo(type: string, channel: number, soloed: boolean): void {
    if (!this.layer().hasSolo) return;
    this.forStrip(type.toUpperCase(), channel, (u, strip) =>
      this.sendCached(u, `solo${strip}`, encodeLed(McuNote.SOLO + strip, soloed ? 'on' : 'off')));
  }

  onPan(type: string, channel: number, pan: number): void {
    if (!this.layer().hasPan) return;
    this.forStrip(type.toUpperCase(), channel, (u, strip) =>
      this.sendCached(u, `ring${strip}`, encodePanRing(strip, pan)));
  }

  /** A name or colour changed: redraw that strip's LCD cell and colour. */
  onLabelChange(type: string, channel: number): void {
    if (this.layer().type !== type.toUpperCase()) return;
    for (const u of this.units) this.renderLabels(u);
  }

  /** INPUT_SIGNAL meters, one u16 per input channel. Only drawn on the inputs layer. */
  onInputMeters(samples: ArrayLike<number>): void {
    if (!this.ownsStrips || this.layer().type !== 'LINE') return;
    for (const u of this.units) {
      if (!u.profile.lcd) continue;   // no meters without the LCD row they sit in
      for (let strip = 0; strip < stripsOf(u); strip++) {
        const t = this.targetFor(u.offset + strip);
        if (!t) continue;
        const level = u16ToMeterLevel(samples[t.channel - 1] ?? 0);
        // Meters decay on the unit, so a silent strip needs nothing sent.
        if (level > 0) u.io.sendBytes(encodeMeter(strip, level));
      }
    }
  }

  /** Redraw everything: on attach, bank or layer change, and when the console's state arrives. */
  refresh(): void {
    for (const u of this.units) {
      for (let strip = 0; strip < stripsOf(u); strip++) this.renderStrip(u, strip, false);
      this.renderMaster(u, false);
      this.renderLabels(u);
      this.renderLayerLeds(u);
    }
  }

  /**
   * Say which parts of the surface the console draws. Giving a part away
   * puts out the LEDs and rings the console lit there; taking one back
   * redraws it in full, since someone else has drawn over it.
   */
  setOwnership(strips: boolean, master: boolean): void {
    const gainStrips = strips && !this.ownsStrips;
    const gainMaster = master && !this.ownsMaster;
    if (!strips && this.ownsStrips) {
      for (const u of this.units) {
        for (let strip = 0; strip < MCU_STRIPS; strip++) {
          u.io.send(encodeLed(McuNote.MUTE + strip, 'off'));
          u.io.send(encodeLed(McuNote.SOLO + strip, 'off'));
          u.io.send(encodeRingOff(strip));
        }
        if (!u.profile.extender) for (const note of layerButtonsFor(u.profile).keys()) u.io.send(encodeLed(note, 'off'));
      }
    }
    this.ownsStrips = strips;
    this.ownsMaster = master;
    for (const u of this.units) {
      for (const k of [...u.sent.keys()]) {
        if (k === 'fader8' ? gainMaster || !master : gainStrips || !strips) u.sent.delete(k);
      }
    }
    if (gainStrips || gainMaster) this.refresh();
  }

  /** Give the whole surface away (the DAW override). */
  suspend(): void {
    this.setOwnership(false, false);
  }

  get isSuspended(): boolean {
    return !this.ownsStrips && !this.ownsMaster;
  }

  /** May the console draw on this output key right now? */
  private mayDraw(k: string): boolean {
    return k === 'fader8' ? this.ownsMaster : this.ownsStrips;
  }

  /** Blank every unit — on quit, so the surface does not keep showing a stale mix. */
  blank(): void {
    for (const u of this.units) {
      u.sent.clear();
      for (let strip = 0; strip < MCU_STRIPS; strip++) {
        u.io.send(encodeFader(strip, 0));
        u.io.send(encodeLed(McuNote.MUTE + strip, 'off'));
        u.io.send(encodeLed(McuNote.SOLO + strip, 'off'));
        u.io.send(encodeRingOff(strip));
      }
      if (u.profile.lcd) u.io.sendBytes(encodeLcd(u.profile.deviceId, 0, ' '.repeat(MCU_LCD_WIDTH * 2)));
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  private renderStrip(u: Unit, strip: number, force: boolean): void {
    const layer = this.layer();
    const t = this.targetFor(u.offset + strip);
    const cache = (k: string, msg: RawMidi) => force ? this.sendFresh(u, k, msg) : this.sendCached(u, k, msg);

    if (!t || !this.mixer.isConnected()) {
      if (!u.touched[strip]) cache(`fader${strip}`, encodeFader(strip, 0));
      cache(`mute${strip}`, encodeLed(McuNote.MUTE + strip, 'off'));
      cache(`solo${strip}`, encodeLed(McuNote.SOLO + strip, 'off'));
      cache(`ring${strip}`, encodeRingOff(strip));
      return;
    }
    if (!u.touched[strip]) cache(`fader${strip}`, encodeFader(strip, this.mixer.getLevel(t.type, t.channel) ?? 0));
    const muted = layer.hasMute && this.mixer.getMute(t.type, t.channel) === true;
    const soloed = layer.hasSolo && this.mixer.getSolo(t.type, t.channel) === true;
    cache(`mute${strip}`, encodeLed(McuNote.MUTE + strip, muted ? 'on' : 'off'));
    cache(`solo${strip}`, encodeLed(McuNote.SOLO + strip, soloed ? 'on' : 'off'));
    cache(`ring${strip}`, layer.hasPan
      ? encodePanRing(strip, this.mixer.getPan(t.type, t.channel) ?? 50)
      : encodeRingOff(strip));
  }

  private renderMaster(u: Unit, force: boolean): void {
    if (u.profile.extender || u.masterTouched) return;
    const level = this.mixer.isConnected() ? this.mixer.getLevel('MAIN', 1) ?? 0 : 0;
    const msg = encodeFader(MCU_MASTER_CHANNEL, level);
    if (force) this.sendFresh(u, 'fader8', msg); else this.sendCached(u, 'fader8', msg);
  }

  private renderLabels(u: Unit): void {
    const layer = this.layer();
    const connected = this.mixer.isConnected();
    if (u.profile.lcd) {
      let top = '';
      let bottom = '';
      for (let strip = 0; strip < stripsOf(u); strip++) {
        const g = u.offset + strip;
        const t = this.targetFor(g);
        if (!t) { top += ' '.repeat(MCU_CELL); bottom += ' '.repeat(MCU_CELL); continue; }
        const fallback = `${layer.prefix} ${t.channel}`;
        const name = connected ? this.mixer.getName(t.type, t.channel) : null;
        top += lcdCell(name && name !== `Ch ${t.channel}` ? name : fallback);
        bottom += lcdCell(this.heldText(g) ?? fallback);
      }
      if (!connected) top = lcdCell('no').concat(lcdCell('mixer')).padEnd(MCU_LCD_WIDTH, ' ');
      this.sendCachedBytes(u, 'lcd-top', encodeLcd(u.profile.deviceId, 0, top));
      this.sendCachedBytes(u, 'lcd-bottom', encodeLcd(u.profile.deviceId, MCU_LCD_WIDTH, bottom));
    }
    if (u.profile.xtouchColors) {
      const colors = Array.from({ length: MCU_STRIPS }, (_, strip) => {
        const t = strip < stripsOf(u) ? this.targetFor(u.offset + strip) : null;
        if (!t) return 0;
        return connected ? hexToXTouchColor(this.mixer.getColor(t.type, t.channel)) : 7;
      });
      this.sendCachedBytes(u, 'colors', encodeXTouchColors(u.profile.deviceId, colors));
    }
  }

  private renderLayerLeds(u: Unit): void {
    if (u.profile.extender) return;
    const active = this.layer();
    for (const [note, type] of layerButtonsFor(u.profile)) {
      this.sendCached(u, `layer${note}`, encodeLed(note, type === active.type ? 'on' : 'off'));
    }
    for (const msg of encodeAssignment(active.code)) this.sendCached(u, `assign${(msg as any).controller}`, msg);
  }

  // ---------------------------------------------------------------------------
  // Value hold: the bottom LCD row shows "72%" / "L 30" briefly after a change
  // ---------------------------------------------------------------------------

  private holdValue(globalStrip: number, text: string): void {
    this.heldValues.set(globalStrip, { text, until: this.now() + VALUE_HOLD_MS });
    for (const u of this.units) {
      if (globalStrip >= u.offset && globalStrip < u.offset + stripsOf(u)) this.renderLabels(u);
    }
    if (!this.holdTimer) {
      this.holdTimer = setTimeout(() => this.expireHolds(), VALUE_HOLD_MS + 50);
      // Never keep the process alive just to blank a label.
      (this.holdTimer as any).unref?.();
    }
  }

  private heldText(globalStrip: number): string | null {
    const h = this.heldValues.get(globalStrip);
    return h && h.until > this.now() ? h.text : null;
  }

  /** Drop expired values and redraw; reschedules while any are still showing. */
  expireHolds(): void {
    this.holdTimer = null;
    const now = this.now();
    for (const [g, h] of this.heldValues) if (h.until <= now) this.heldValues.delete(g);
    for (const u of this.units) this.renderLabels(u);
    if (this.heldValues.size > 0) {
      this.holdTimer = setTimeout(() => this.expireHolds(), 250);
      (this.holdTimer as any).unref?.();
    }
  }

  dispose(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Call `fn` for each unit strip currently showing `type`/`channel`. */
  private forStrip(type: string, channel: number, fn: (u: Unit, strip: number) => void): void {
    if (this.layer().type !== type) return;
    const g = channel - 1 - this.bankStart;
    for (const u of this.units) {
      const strip = g - u.offset;
      if (strip >= 0 && strip < stripsOf(u)) fn(u, strip);
    }
  }

  private sendCached(u: Unit, k: string, msg: RawMidi): void {
    if (!this.mayDraw(k)) return;
    const sig = JSON.stringify(msg);
    if (u.sent.get(k) === sig) return;
    u.sent.set(k, sig);
    u.io.send(msg);
  }

  private sendFresh(u: Unit, k: string, msg: RawMidi): void {
    if (!this.mayDraw(k)) return;
    u.sent.set(k, JSON.stringify(msg));
    u.io.send(msg);
  }

  private sendCachedBytes(u: Unit, k: string, bytes: number[]): void {
    if (!this.mayDraw(k)) return;
    const sig = bytes.join(',');
    if (u.sent.get(k) === sig) return;
    u.sent.set(k, sig);
    u.io.sendBytes(bytes);
  }
}

/** Strips on a unit: 8 for a Mackie Control, 1 for a FaderPort 2. */
function stripsOf(u: Unit): number {
  return u.profile.strips ?? MCU_STRIPS;
}

function key(t: StripTarget): string {
  return `${t.type}-${t.channel}`;
}

export function panText(pan: number): string {
  const offset = Math.round(pan - 50);
  if (offset === 0) return 'C';
  return offset < 0 ? `L${-offset}` : `R${offset}`;
}
