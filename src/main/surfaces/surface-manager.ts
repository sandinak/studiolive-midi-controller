// Finds Mackie Control surfaces among the MIDI ports, opens them, and hands
// them to one McuController. Polled from the main process's MIDI reconnect
// loop, so plugging a surface in (or out) mid-show just works.
//
// A port the surface manager holds is not a MIDI-mapping device: MidiManager
// skips it (see isClaimed), otherwise every fader move would run twice.
//
// Each surface can also be shared with a DAW (see daw-link.ts): the manager
// opens a virtual port pair the DAW uses as its Mackie Control, and a mode
// button flips the surface between the console and the DAW.

import * as easymidi from 'easymidi';
import { EventEmitter } from 'events';
import { McuController, layerNotesFor, type SurfaceMixer } from './mcu-controller';
import { profileForPort, findOutputFor, siblingOutput, siblingPort, type SurfaceProfile } from './surface-profiles';
import { p1mLayoutWrite } from './icon-p1m-labels';
import { encodeLed, type RawMidi } from './mcu-protocol';
import {
  DEFAULT_ASSIGNMENT,
  DawShadow,
  answerHandshake,
  isMcuSysex,
  deviceQuery,
  groupOf,
  ownerOf,
  type Assignment,
  type ControlGroup,
  type LinkMsg,
  type Owner,
  type SurfaceMode,
} from './daw-link';

/** Virtual ports the DAW sees are named from this, e.g. "StudioLive Bridge", "StudioLive Bridge XT". */
export const BRIDGE_PORT_PREFIX = 'StudioLive Bridge';

export interface SurfaceStatus {
  name: string;
  label: string;
  /** 'active' = driving the mixer; 'waiting' = a dual-mode device not yet seen in MC mode. */
  state: 'active' | 'waiting';
  strips?: [number, number];
  layer?: string;
  output: boolean;
  /** The virtual port the DAW should use as this unit's Mackie Control, if the link is on. */
  dawPort?: string;
  /** The DAW has drawn on this unit at least once since the app started. */
  dawSeen?: boolean;
}

export interface SurfaceManagerOptions {
  /** Open a virtual port pair per surface for a DAW. Default true. */
  dawLink?: boolean;
  /** Note of the button that hands the whole surface to the DAW and back. */
  modeNote?: number;
  /** Which control groups the console has and which the DAW has. */
  assignment?: Assignment;
}

interface DawEnd {
  name: string;
  /** Virtual input: what the DAW sends to "its" surface arrives here. */
  input: easymidi.Input;
  /** Virtual output: what we send here, the DAW reads as the surface. */
  output: easymidi.Output;
  shadow: DawShadow;
}

interface OpenPort {
  name: string;
  profile: SurfaceProfile;
  input: easymidi.Input;
  output: easymidi.Output | null;
  active: boolean;
  daw: DawEnd | null;
  /** The P1-M's fourth port while its screen labels are being written. */
  labelOut?: easymidi.Output | null;
  /** DAW-slot ports of a multi-slot device (slot 1 is input/output above). */
  slots?: Slot[];
  /** The slot the device is using, judged by which port last sent a control. */
  slot?: number;
  labelTimer?: ReturnType<typeof setTimeout> | null;
}

interface Slot {
  n: number;
  input: easymidi.Input;
  output: easymidi.Output | null;
}

/** Gap between the messages of a screen-label write, as iMap paces them. */
export const LABEL_GAP_MS = 10;

/** easymidi's own event names for everything either side may send. */
const EVENTS = ['noteon', 'noteoff', 'cc', 'pitch', 'sysex', 'channel aftertouch'] as const;

/**
 * Default console/DAW toggle: the MCU "GLOBAL VIEW" note (0x33). Logic does
 * not use it, so taking it costs the DAW nothing.
 */
export const DEFAULT_MODE_NOTE = 0x33;

export class SurfaceManager extends EventEmitter {
  readonly controller: McuController;
  private ports = new Map<string, OpenPort>();
  private enabled = true;
  /** Ports the user has bound for ordinary MIDI mapping; never taken over. */
  private reserved = new Set<string>();
  private mode: SurfaceMode = 'console';
  private dawLink: boolean;
  private modeNote: number;
  private assignment: Assignment;

  constructor(mixer: SurfaceMixer, options: SurfaceManagerOptions = {}) {
    super();
    this.controller = new McuController(mixer);
    this.dawLink = options.dawLink ?? true;
    this.modeNote = options.modeNote ?? DEFAULT_MODE_NOTE;
    this.assignment = { ...DEFAULT_ASSIGNMENT, ...options.assignment };
  }

  /** Turn automatic surface handling on or off. Off releases every surface. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      for (const name of [...this.ports.keys()]) this.close(name);
      this.emitStatus();
    } else {
      this.poll();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Ports the user has explicitly chosen as MIDI-mapping devices. A surface
   * in that list keeps working the old way: the user has mapped it by hand
   * and automapping would fight those mappings.
   */
  setReserved(names: string[]): void {
    this.reserved = new Set(names);
    let released = false;
    for (const name of [...this.ports.keys()]) {
      if (this.reserved.has(name)) { this.close(name); released = true; }
    }
    if (released) this.emitStatus();
  }

  /** True when MidiManager must leave this input port alone. */
  isClaimed(name: string): boolean {
    return this.ports.has(name);
  }

  /**
   * True if the port is a surface we would drive, or one of our own virtual
   * DAW ports: neither belongs in the MIDI-mapping device fallback.
   */
  static recognises(name: string): boolean {
    return profileForPort(name) !== null || name.startsWith(BRIDGE_PORT_PREFIX);
  }

  getMode(): SurfaceMode {
    return this.mode;
  }

  getAssignment(): Assignment {
    return { ...this.assignment };
  }

  /**
   * Who owns a control group right now. Without a DAW link everything the
   * console can drive is the console's, whatever the assignment says.
   */
  private owner(group: ControlGroup, mode = this.mode, assignment = this.assignment): Owner {
    if (!this.hasDaw()) return 'console';
    if (group === 'handshake') return 'daw';
    return mode === 'daw' ? 'daw' : ownerOf(group, assignment);
  }

  /** Ownership as it stands now, frozen — to compare against after a change. */
  private snapshotOwners(): (g: ControlGroup) => Owner {
    const mode = this.mode;
    const assignment = { ...this.assignment };
    const hasDaw = this.hasDaw();
    return (g) => (hasDaw ? this.owner(g, mode, assignment) : 'console');
  }

  private hasDaw(): boolean {
    return [...this.ports.values()].some(p => p.daw);
  }

  /** Hand the whole surface to the DAW ('daw'), or back to the assignment ('console'). */
  setMode(mode: SurfaceMode): void {
    if (mode === this.mode) return;
    if (mode === 'daw' && !this.hasDaw()) return;
    const before = this.snapshotOwners();
    this.mode = mode;
    this.handOver(before);
  }

  /** Change which groups go to the console and which to the DAW. Takes effect at once. */
  setAssignment(next: Partial<Assignment>): void {
    const before = this.snapshotOwners();
    this.assignment = { ...this.assignment, ...next };
    this.handOver(before);
  }

  /**
   * Redraw whatever changed hands. A part the DAW gains gets the DAW's last
   * drawing back from the shadow; a part the console gains loses the DAW's
   * lit LEDs and is redrawn by the controller.
   */
  private handOver(before: (g: ControlGroup) => Owner): void {
    const changed = (p: OpenPort, msg: LinkMsg) => {
      const g = groupOf(msg, layerNotesFor(p.profile));
      return g !== 'handshake' && before(g) !== this.owner(g) ? this.owner(g) : null;
    };
    // 1. Put out the DAW's LEDs in the parts the console gains, before it draws there.
    for (const p of this.ports.values()) {
      for (const msg of p.daw?.shadow.replay() ?? []) {
        if (changed(p, msg) === 'console' && msg.type === 'noteon' && msg.velocity > 0) this.toSurface(p, { ...msg, velocity: 0 });
      }
    }
    // 2. The console lets go of, or redraws, its parts.
    this.applyOwnership();
    // 3. The DAW's last drawing goes back on the parts it gains.
    for (const p of this.ports.values()) {
      for (const msg of p.daw?.shadow.replay() ?? []) {
        if (changed(p, msg) === 'daw') this.toSurface(p, msg);
      }
    }
    this.emitStatus();
  }

  private applyOwnership(): void {
    this.controller.setOwnership(this.owner('strips') === 'console', this.owner('master') === 'console');
    for (const p of this.ports.values()) this.drawModeLed(p);
  }

  /** Open newly attached surfaces, close vanished ones. Cheap enough to call every few seconds. */
  poll(): void {
    if (!this.enabled) return;
    let inputs: string[];
    let outputs: string[];
    try {
      inputs = easymidi.getInputs();
      outputs = easymidi.getOutputs();
    } catch {
      return;   // no MIDI stack on this host; MidiManager reports that already
    }

    let changed = false;
    for (const name of [...this.ports.keys()]) {
      if (!inputs.includes(name)) { this.close(name); changed = true; }
    }
    for (const name of inputs) {
      if (this.ports.has(name) || this.reserved.has(name)) continue;
      const profile = profileForPort(name);
      if (!profile) continue;
      if (this.open(name, profile, outputs)) changed = true;
    }
    if (changed) this.emitStatus();
  }

  status(): SurfaceStatus[] {
    const placed = new Map(this.controller.describe().map(d => [d.name, d]));
    return [...this.ports.values()].map(p => {
      const d = placed.get(p.name);
      const s: SurfaceStatus = {
        name: p.name,
        label: p.profile.label,
        state: p.active ? 'active' : 'waiting',
        strips: d?.strips,
        layer: d?.layer,
        output: p.output !== null,
      };
      if (p.daw) {
        s.dawPort = p.daw.name;
        s.dawSeen = p.daw.shadow.seen;
      }
      return s;
    });
  }

  closeAll(blank = false): void {
    if (blank) {
      if (this.mode === 'daw') this.setMode('console');
      this.controller.blank();
    }
    for (const name of [...this.ports.keys()]) this.close(name);
    this.controller.dispose();
  }

  // ---------------------------------------------------------------------------

  private open(name: string, profile: SurfaceProfile, outputs: string[]): boolean {
    let input: easymidi.Input;
    try {
      input = new easymidi.Input(name);
    } catch (err) {
      console.warn(`Control surface ${name}: cannot open input: ${(err as Error).message}`);
      return false;
    }
    let output: easymidi.Output | null = null;
    const outName = findOutputFor(name, outputs);
    if (outName) {
      try { output = new easymidi.Output(outName); } catch { output = null; }
    }

    const port: OpenPort = { name, profile, input, output, active: !profile.dualMode, daw: null };
    if (profile.slotPorts && profile.slotPorts > 1) {
      port.slots = [{ n: 1, input, output }];
      port.slot = 1;
      const inputs = (() => { try { return easymidi.getInputs(); } catch { return []; } })();
      for (let n = 2; n <= profile.slotPorts; n++) {
        const inName = siblingPort(name, n, inputs, 'in');
        if (!inName) continue;
        try {
          const outName2 = siblingPort(name, n, outputs, 'out');
          const slotOut = outName2 ? new easymidi.Output(outName2) : null;
          port.slots.push({ n, input: new easymidi.Input(inName), output: slotOut });
        } catch { /* that slot's port is busy or gone */ }
      }
    }
    if (profile.screenLabels) {
      const labelName = siblingOutput(name, 4, outputs);
      if (labelName) {
        try { port.labelOut = new easymidi.Output(labelName); } catch { port.labelOut = null; }
      }
    }
    this.ports.set(name, port);
    if (this.dawLink) port.daw = this.openDawEnd(port);

    for (const slot of port.slots ?? [{ n: 1, input, output }]) {
      for (const event of EVENTS) {
        slot.input.on(event as any, (msg: any) => this.fromSurface(port, toLinkMsg(event, msg), slot.n));
      }
    }

    if (port.active) this.activate(port);
    console.log(`Control surface ${profile.label} on "${name}"${outName ? ` → "${outName}"` : ' (no output: no motors, LEDs or display)'}`
      + `${port.daw ? `, DAW port "${port.daw.name}"` : ''}${port.active ? '' : ' — waiting for Mackie Control mode'}`);
    return true;
  }

  /**
   * The virtual port pair the DAW sees. Same name both ways, which is what
   * Logic's Control Surface setup expects. Not available on Windows (no
   * virtual MIDI ports there), where the surface is console-only.
   */
  private openDawEnd(port: OpenPort): DawEnd | null {
    const base = `${BRIDGE_PORT_PREFIX}${port.profile.extender ? ' XT' : ''}`;
    const taken = new Set([...this.ports.values()].map(p => p.daw?.name));
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
    try {
      const output = new easymidi.Output(name, true);
      const input = new easymidi.Input(name, true);
      const end: DawEnd = { name, input, output, shadow: new DawShadow() };
      for (const event of EVENTS) {
        input.on(event as any, (msg: any) => this.fromDaw(port, toLinkMsg(event, msg)));
      }
      return end;
    } catch (err) {
      console.warn(`Control surface ${port.name}: no DAW link (${(err as Error).message})`);
      return null;
    }
  }

  private fromSurface(port: OpenPort, msg: LinkMsg, slotN = 1): void {
    // A multi-slot device: answer each slot's handshake on that slot, and
    // follow the slot that sends controls (the one the user selected).
    if (port.slots) {
      const slot = port.slots.find(s => s.n === slotN);
      if (msg.type === 'sysex') {
        const hs = answerHandshake(msg.bytes, 'surface');
        if (hs.reply && slot?.output) send(slot.output, { type: 'sysex', bytes: hs.reply });
        if (hs.swallow) return;
      }
      const control = msg.type === 'pitch' || msg.type === 'noteon' || msg.type === 'cc';
      if (slot && control && slotN !== port.slot) {
        port.slot = slotN;
        port.output = slot.output;
        console.log(`Control surface ${port.profile.label}: now on DAW slot ${slotN}`);
        if (port.active) {
          this.controller.removeUnit(port.name);
          this.activate(port);
          this.emitStatus();
        }
      }
    }
    if (!port.active) {
      // A dual-mode device proves it is in Mackie mode by sending a fader
      // as pitch bend; nothing in its standard mode does.
      if (msg.type !== 'pitch') return;
      port.active = true;
      this.activate(port);
      this.emitStatus();
    }

    // The bridge is the surface's host: it answers the handshake itself,
    // or a surface whose DAW isn't running goes offline.
    if (msg.type === 'sysex') {
      const hs = answerHandshake(msg.bytes, 'surface');
      if (hs.reply) this.toSurface(port, { type: 'sysex', bytes: hs.reply });
      if (hs.swallow) return;
    }

    // The mode button is ours in both modes, press and release alike.
    if ((msg.type === 'noteon' || msg.type === 'noteoff') && msg.note === this.modeNote && port.daw) {
      if (msg.type === 'noteon' && msg.velocity > 0) this.setMode(this.mode === 'daw' ? 'console' : 'daw');
      return;
    }

    if (this.owner(groupOf(msg, layerNotesFor(port.profile))) === 'daw') {
      this.toDaw(port, msg);
      return;
    }
    if (msg.type === 'sysex' || msg.type === 'channel aftertouch') return;

    const handled = this.controller.handleInput(port.name, msg);
    // A button can change the bank or layer, which the status shows.
    if (handled && msg.type === 'noteon' && msg.velocity > 0) this.emitStatus();
  }

  private fromDaw(port: OpenPort, msg: LinkMsg): void {
    const daw = port.daw!;
    // ...and the DAW's surface: its queries are answered here, never passed on.
    if (msg.type === 'sysex') {
      // Logic's scan asks every Mackie device ID on the port (Logic Control,
      // its XT, Mackie Control, MCU XT, C4). Answer only as the device this
      // port stands for, or Logic installs phantoms and may drive the port as
      // an extender, which has no transport.
      if (isMcuSysex(msg.bytes) && msg.bytes[4] !== port.profile.deviceId) return;
      const hs = answerHandshake(msg.bytes, 'daw');
      if (hs.reply) this.toDaw(port, { type: 'sysex', bytes: hs.reply });
      if (hs.swallow) return;
    }
    const firstSight = !daw.shadow.seen;
    daw.shadow.record(msg);
    if (firstSight && daw.shadow.seen) this.emitStatus();

    // The mode LED is ours.
    if ((msg.type === 'noteon' || msg.type === 'noteoff') && msg.note === this.modeNote) return;
    if (this.owner(groupOf(msg, layerNotesFor(port.profile))) === 'daw') this.toSurface(port, msg);
  }

  private drawModeLed(port: OpenPort): void {
    if (!port.daw || port.profile.extender) return;
    this.toSurface(port, encodeLed(this.modeNote, this.mode === 'daw' ? 'on' : 'off'));
  }

  private toSurface(port: OpenPort, msg: LinkMsg): void {
    if (port.output) send(port.output, msg);
  }

  private toDaw(port: OpenPort, msg: LinkMsg): void {
    if (port.daw) send(port.daw.output, msg);
  }

  private activate(port: OpenPort): void {
    // Open the conversation; the surface answers with 0x01, handled in fromSurface.
    // Every slot of a multi-slot device is asked, so whichever is selected wakes.
    const query = { type: 'sysex' as const, bytes: deviceQuery(port.profile.deviceId) };
    if (port.slots) for (const s of port.slots) { if (s.output) send(s.output, query); }
    else this.toSurface(port, query);
    this.applyOwnership();
    this.controller.addUnit(port.name, port.profile, {
      send: (msg: RawMidi) => this.toSurface(port, msg),
      sendBytes: (bytes: number[]) => {
        if (bytes[0] === 0xf0) this.toSurface(port, { type: 'sysex', bytes });
        else if ((bytes[0] & 0xf0) === 0xd0) this.toSurface(port, { type: 'channel aftertouch', channel: bytes[0] & 0x0f, pressure: bytes[1] });
      },
    });
    // Ownership was decided before this unit existed; draw the DAW's parts on it.
    this.applyOwnership();
    if (port.daw) {
      for (const msg of port.daw.shadow.replay()) {
        const g = groupOf(msg, layerNotesFor(port.profile));
        if (g !== 'handshake' && this.owner(g) === 'daw') this.toSurface(port, msg);
      }
    }
    this.writeScreenLabels(port);
  }

  /**
   * Name the P1-M's layer buttons for the console. The device forgets them
   * when powered off, so this runs on every attach. Paced like iMap, and
   * abandoned if the surface goes away mid-write.
   */
  private writeScreenLabels(port: OpenPort): void {
    const out = port.labelOut;
    if (!out || port.profile.screenLabels !== 'icon-p1m') return;
    const queue = p1mLayoutWrite();
    const next = () => {
      port.labelTimer = null;
      const m = queue.shift();
      if (!m || this.ports.get(port.name) !== port) return;
      try {
        if (m[0] === 0xf0) out.send('sysex' as any, m as any);
        else if ((m[0] & 0xf0) === 0xe0) out.send('pitch' as any, { channel: m[0] & 0x0f, value: m[1] | (m[2] << 7) } as any);
      } catch { return; }
      port.labelTimer = setTimeout(next, LABEL_GAP_MS);
    };
    next();
  }

  private close(name: string): void {
    const port = this.ports.get(name);
    if (!port) return;
    this.controller.removeUnit(name);
    if (port.labelTimer) clearTimeout(port.labelTimer);
    const slotEnds = (port.slots ?? []).flatMap(s => [s.input, s.output]);
    for (const c of new Set([port.input, port.output, port.daw?.input, port.daw?.output, port.labelOut, ...slotEnds])) {
      try { c?.close(); } catch { /* already gone */ }
    }
    this.ports.delete(name);
    if (!this.hasDaw()) {
      this.mode = 'console';
      this.applyOwnership();
    }
  }

  private emitStatus(): void {
    this.emit('status', this.status());
  }
}

/** easymidi event + payload → LinkMsg. */
function toLinkMsg(event: string, msg: any): LinkMsg {
  if (event === 'sysex') return { type: 'sysex', bytes: [...msg.bytes] };
  const { _type, ...body } = msg ?? {};
  return { type: event, ...body } as LinkMsg;
}

/** Send a LinkMsg on an easymidi output, ignoring a port that has just vanished. */
function send(out: easymidi.Output, msg: LinkMsg): void {
  try {
    if (msg.type === 'sysex') out.send('sysex', msg.bytes as any);
    else {
      const { type, ...body } = msg;
      out.send(type as any, body as any);
    }
  } catch { /* closed on the next poll */ }
}
