import { McuController, panText, type SurfaceMixer, type StripType } from '../../src/main/surfaces/mcu-controller';
import { profileForPort } from '../../src/main/surfaces/surface-profiles';
import { McuNote, type RawMidi } from '../../src/main/surfaces/mcu-protocol';

/** A console with 32 inputs, 8 aux mixes, 4 FX buses and no subgroups. */
function fakeMixer(overrides: Partial<SurfaceMixer> = {}) {
  const counts: Record<string, number> = { LINE: 32, AUX: 8, FX: 4, SUB: 0, FXRETURN: 4, DCA: 8 };
  const state = new Map<string, any>();
  const calls: string[] = [];
  const mixer: SurfaceMixer = {
    isConnected: () => true,
    channelCount: (t: StripType) => counts[t] ?? 0,
    getName: (t, c) => state.get(`${t}${c}.name`) ?? null,
    getLevel: (t, c) => state.get(`${t}${c}.level`) ?? 0,
    getMute: (t, c) => state.get(`${t}${c}.mute`) ?? false,
    getSolo: (t, c) => state.get(`${t}${c}.solo`) ?? false,
    getPan: (t, c) => state.get(`${t}${c}.pan`) ?? 50,
    getColor: (t, c) => state.get(`${t}${c}.color`) ?? null,
    setVolume: (t, c, v) => { calls.push(`vol ${t}${c} ${Math.round(v)}`); },
    toggleMute: (t, c) => { calls.push(`mute ${t}${c}`); },
    toggleSolo: (t, c) => { calls.push(`solo ${t}${c}`); },
    setPan: (t, c, p) => { calls.push(`pan ${t}${c} ${p}`); state.set(`${t}${c}.pan`, p); },
    ...overrides,
  };
  return { mixer, state, calls };
}

function fakeIo() {
  const sent: RawMidi[] = [];
  const bytes: number[][] = [];
  return { io: { send: (m: RawMidi) => sent.push(m), sendBytes: (b: number[]) => bytes.push(b) }, sent, bytes };
}

const XTOUCH = profileForPort('X-Touch')!;
const XTOUCH_EXT = profileForPort('X-Touch-Ext')!;
const P1M = profileForPort('iCON P1-M V1.09')!;

/** A hand on a fader: touch, move, let go. Channel 8 is the master. */
function move(ctl: McuController, unit: string, channel: number, value: number): void {
  const touch = channel === 8 ? 112 : 104 + channel;
  ctl.handleInput(unit, { type: 'noteon', channel: 0, note: touch, velocity: 127 });
  ctl.handleInput(unit, { type: 'pitch', channel, value });
  ctl.handleInput(unit, { type: 'noteon', channel: 0, note: touch, velocity: 0 });
}

const press = (note: number): RawMidi => ({ type: 'noteon', channel: 0, note, velocity: 127 });
const lcdText = (b: number[]) => String.fromCharCode(...b.slice(7, -1));

describe('McuController', () => {
  let clock = 1000;
  const now = () => clock;
  beforeEach(() => { clock = 1000; });

  it('draws the current mix on attach: faders, mutes, names, colours, layer', () => {
    const { mixer, state } = fakeMixer();
    state.set('LINE1.level', 100);
    state.set('LINE2.mute', true);
    state.set('LINE1.name', 'Kick');
    state.set('LINE1.color', '#ff0000');
    const ctl = new McuController(mixer, now);
    const { io, sent, bytes } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);

    expect(sent).toContainEqual({ type: 'pitch', channel: 0, value: 16383 });
    expect(sent).toContainEqual({ type: 'noteon', channel: 0, note: McuNote.MUTE + 1, velocity: 127 });
    expect(sent).toContainEqual({ type: 'noteon', channel: 0, note: McuNote.INPUTS, velocity: 127 });
    const top = bytes.find(b => b[4] === 0x14 && b[5] === 0x12 && b[6] === 0)!;
    expect(lcdText(top).startsWith('Kick   Ch 2   ')).toBe(true);
    const colors = bytes.find(b => b[3] === 0x66 && b[5] === 0x72)!;
    expect(colors[6]).toBe(1);   // red
  });

  it('moves the mapped channel from a fader, and the master moves Main', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    ctl.addUnit('X-Touch', XTOUCH, fakeIo().io);
    move(ctl, 'X-Touch', 2, 16383);
    move(ctl, 'X-Touch', 8, 0);
    expect(calls).toEqual(['vol LINE3 100', 'vol MAIN1 0']);
  });

  it('does not fight a touched fader, and puts it right on release', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    sent.length = 0;

    ctl.handleInput('X-Touch', press(McuNote.FADER_TOUCH));
    ctl.onLevel('LINE', 1, 80);
    expect(sent.filter(m => m.type === 'pitch')).toEqual([]);

    ctl.handleInput('X-Touch', { type: 'noteon', channel: 0, note: McuNote.FADER_TOUCH, velocity: 0 });
    // Release redraws from the console's own state (level 0 in the fake).
    expect(sent).toContainEqual({ type: 'pitch', channel: 0, value: 0 });
  });

  it('takes a fader only while it is touched, unless the unit has no touch sense', () => {
    let clock2 = 0;
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, () => clock2);
    ctl.addUnit('X-Touch', XTOUCH, fakeIo().io);
    ctl.handleInput('X-Touch', { type: 'pitch', channel: 0, value: 16383 });   // a motor settling
    expect(calls).toEqual([]);
    move(ctl, 'X-Touch', 0, 16383);
    expect(calls).toEqual(['vol LINE1 100']);

    // A unit that should report touch but never does: a long run of moves is a hand.
    calls.length = 0;
    for (let i = 0; i < 20; i++) { clock2 += 20; ctl.handleInput('X-Touch', { type: 'pitch', channel: 1, value: 400 * i }); }
    expect(calls.length).toBeGreaterThan(0);

    // A BCF2000 has no touch sense at all.
    const b = fakeMixer();
    const bcf = new McuController(b.mixer, () => 0);
    bcf.addUnit('BCF2000 Port 1', profileForPort('BCF2000 Port 1')!, fakeIo().io);
    bcf.handleInput('BCF2000 Port 1', { type: 'pitch', channel: 0, value: 16383 });
    expect(b.calls).toEqual(['vol LINE1 100']);
  });

  it('ignores the console echoing our own fader move back', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    move(ctl, 'X-Touch', 0, 8192);
    sent.length = 0;
    clock += 100;
    ctl.onLevel('LINE', 1, 49);
    expect(sent.filter(m => m.type === 'pitch')).toEqual([]);
    clock += 1000;
    ctl.onLevel('LINE', 1, 20);
    expect(sent).toContainEqual({ type: 'pitch', channel: 0, value: 3277 });
  });

  it('toggles mute and solo, and lights LEDs only when the console says so', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    sent.length = 0;
    ctl.handleInput('X-Touch', press(McuNote.MUTE + 4));
    ctl.handleInput('X-Touch', press(McuNote.SOLO + 5));
    expect(calls).toEqual(['mute LINE5', 'solo LINE6']);
    expect(sent).toEqual([]);
    ctl.onMute('LINE', 5, true);
    expect(sent).toEqual([{ type: 'noteon', channel: 0, note: McuNote.MUTE + 4, velocity: 127 }]);
  });

  it('turns pan with the V-Pot and centres it on push', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    ctl.addUnit('X-Touch', XTOUCH, fakeIo().io);
    ctl.handleInput('X-Touch', { type: 'cc', channel: 0, controller: 0x10, value: 0x43 });
    ctl.handleInput('X-Touch', press(McuNote.VPOT_PUSH));
    expect(calls).toEqual(['pan LINE1 44', 'pan LINE1 50']);
  });

  it('a fast V-Pot turn builds on its own writes, not on a console still catching up', () => {
    // The console's pan stays at 50 (no echo yet) while four ticks arrive 20 ms apart.
    const { mixer, calls } = fakeMixer({ getPan: () => 50, setPan: (t, c, p) => { calls.push(`pan ${t}${c} ${p}`); } });
    const ctl = new McuController(mixer, now);
    ctl.addUnit('X-Touch', XTOUCH, fakeIo().io);
    for (let i = 0; i < 4; i++) { ctl.handleInput('X-Touch', { type: 'cc', channel: 0, controller: 0x10, value: 0x01 }); clock += 20; }
    expect(calls).toEqual(['pan LINE1 52', 'pan LINE1 54', 'pan LINE1 56', 'pan LINE1 58']);
    // Once the turn stops, the console is the truth again.
    clock += 1000;
    ctl.handleInput('X-Touch', { type: 'cc', channel: 0, controller: 0x10, value: 0x01 });
    expect(calls[calls.length - 1]).toBe('pan LINE1 52');
  });

  it('banks by eight, one channel at a time, and stops at the ends', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    ctl.addUnit('X-Touch', XTOUCH, fakeIo().io);
    ctl.handleInput('X-Touch', press(McuNote.BANK_RIGHT));
    expect(ctl.bank).toBe(8);
    ctl.handleInput('X-Touch', press(McuNote.CHANNEL_RIGHT));
    expect(ctl.bank).toBe(9);
    for (let i = 0; i < 10; i++) ctl.handleInput('X-Touch', press(McuNote.BANK_RIGHT));
    expect(ctl.bank).toBe(24);   // 32 inputs, 8 strips
    for (let i = 0; i < 10; i++) ctl.handleInput('X-Touch', press(McuNote.BANK_LEFT));
    expect(ctl.bank).toBe(0);

    ctl.handleInput('X-Touch', press(McuNote.BANK_RIGHT));
    move(ctl, 'X-Touch', 0, 0);
    expect(calls).toEqual(['vol LINE9 0']);
  });

  it('lays an extender after the main unit and banks them together', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    ctl.addUnit('X-Touch-Ext', XTOUCH_EXT, fakeIo().io);
    ctl.addUnit('X-Touch', XTOUCH, fakeIo().io);
    expect(ctl.describe().map(d => d.strips)).toEqual([[1, 8], [9, 16]]);

    move(ctl, 'X-Touch-Ext', 0, 16383);
    // An extender has no master fader; channel 8 there means nothing.
    move(ctl, 'X-Touch-Ext', 8, 16383);
    expect(calls).toEqual(['vol LINE9 100']);

    ctl.handleInput('X-Touch', press(McuNote.BANK_RIGHT));
    expect(ctl.bank).toBe(16);
  });

  it('switches layers from the global-view row or F-keys, and refuses empty ones', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);

    ctl.handleInput('X-Touch', press(McuNote.AUX));
    expect(ctl.layerType).toBe('AUX');
    move(ctl, 'X-Touch', 1, 0);
    // Aux masters have no solo or pan here: those controls do nothing.
    ctl.handleInput('X-Touch', press(McuNote.SOLO + 1));
    ctl.handleInput('X-Touch', { type: 'cc', channel: 0, controller: 0x11, value: 1 });
    expect(calls).toEqual(['vol AUX2 0']);

    ctl.handleInput('X-Touch', press(McuNote.F1 + 3));   // subgroups: none on this console
    expect(ctl.layerType).toBe('AUX');
    ctl.handleInput('X-Touch', press(McuNote.F1 + 5));
    expect(ctl.layerType).toBe('DCA');
    expect(sent).toContainEqual({ type: 'cc', channel: 0, controller: 0x4b, value: 4 });   // "D"
  });

  it('a profile can name its own layer buttons, replacing the defaults', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent } = fakeIo();
    const custom = { ...P1M, layerButtons: { AUX: 0x4f, DCA: 0x54 } };
    ctl.addUnit('custom', custom, io);

    ctl.handleInput('custom', press(0x4f));
    expect(ctl.layerType).toBe('AUX');
    expect(sent).toContainEqual({ type: 'noteon', channel: 0, note: 0x4f, velocity: 127 });
    ctl.handleInput('custom', press(0x54));
    expect(ctl.layerType).toBe('DCA');
    expect(ctl.handleInput('custom', press(McuNote.INPUTS))).toBe(false);
    expect(ctl.layerType).toBe('DCA');
  });

  it('strips past the last channel are dark and inert', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    ctl.handleInput('X-Touch', press(McuNote.BUSSES));   // 4 FX buses
    sent.length = 0;
    move(ctl, 'X-Touch', 5, 16383);
    ctl.handleInput('X-Touch', press(McuNote.MUTE + 5));
    expect(calls).toEqual([]);
  });

  it('only sends what changed on a refresh', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, sent, bytes } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    sent.length = 0; bytes.length = 0;
    ctl.refresh();
    expect(sent).toEqual([]);
    expect(bytes).toEqual([]);
  });

  it('shows the value on the bottom row while it is being changed', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, bytes } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    ctl.handleInput('X-Touch', { type: 'cc', channel: 0, controller: 0x10, value: 0x05 });
    const bottom = bytes.filter(b => b[6] === 56).pop()!;
    expect(lcdText(bottom).slice(0, 7)).toBe('R10    ');
    clock += 2000;
    ctl.expireHolds();
    expect(lcdText(bytes.filter(b => b[6] === 56).pop()!).slice(0, 7)).toBe('Ch 1   ');
    ctl.dispose();
  });

  it('sends input meters on the inputs layer only, skipping silence', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, now);
    const { io, bytes } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    bytes.length = 0;
    const samples = new Array(32).fill(0);
    samples[1] = 65535;
    ctl.onInputMeters(samples);
    expect(bytes).toEqual([[0xd0, 0x1c]]);
    ctl.setLayer('AUX');
    bytes.length = 0;
    ctl.onInputMeters(samples);
    expect(bytes).toEqual([]);
  });

  it('does nothing to the mixer while it is disconnected, and says so on the LCD', () => {
    const { mixer, calls } = fakeMixer({ isConnected: () => false });
    const ctl = new McuController(mixer, now);
    const { io, bytes } = fakeIo();
    ctl.addUnit('X-Touch', XTOUCH, io);
    move(ctl, 'X-Touch', 0, 16383);
    ctl.handleInput('X-Touch', press(McuNote.MUTE));
    expect(calls).toEqual([]);
    expect(lcdText(bytes.find(b => b[6] === 0)!)).toMatch(/^no     mixer/);
  });
});

describe('McuController with a one-strip FaderPort 2', () => {
  const FP2 = profileForPort('PreSonus FP2')!;

  it('Prev and Next (SELECT 1 / 2 on the FaderPort 2) move it a channel', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, () => 0);
    ctl.addUnit('PreSonus FP2', profileForPort('PreSonus FP2')!, fakeIo().io);
    ctl.handleInput('PreSonus FP2', press(0x19));
    move(ctl, 'PreSonus FP2', 0, 16383);
    ctl.handleInput('PreSonus FP2', press(0x18));
    move(ctl, 'PreSonus FP2', 0, 0);
    expect(calls).toEqual(['vol LINE2 100', 'vol LINE1 0']);
  });

  it('is one strip that banks by one, and strips it lacks do nothing', () => {
    const { mixer, calls } = fakeMixer();
    const ctl = new McuController(mixer, () => 0);
    ctl.addUnit('PreSonus FP2', FP2, fakeIo().io);
    expect(ctl.describe()[0].strips).toEqual([1, 1]);
    ctl.handleInput('PreSonus FP2', press(McuNote.BANK_RIGHT));
    move(ctl, 'PreSonus FP2', 0, 16383);
    move(ctl, 'PreSonus FP2', 1, 16383);
    ctl.handleInput('PreSonus FP2', press(McuNote.MUTE + 1));
    expect(calls).toEqual(['vol LINE2 100']);
  });

  it('sits after an 8-strip main unit as strip 9', () => {
    const { mixer } = fakeMixer();
    const ctl = new McuController(mixer, () => 0);
    ctl.addUnit('PreSonus FP2', FP2, fakeIo().io);
    ctl.addUnit('iCON P1-M Port 1', P1M, fakeIo().io);
    expect(ctl.describe().map(d => d.strips)).toEqual([[1, 1], [2, 9]]);
  });
});

describe('panText', () => {
  it('reads like a console', () => {
    expect(panText(50)).toBe('C');
    expect(panText(20)).toBe('L30');
    expect(panText(100)).toBe('R50');
  });
});
