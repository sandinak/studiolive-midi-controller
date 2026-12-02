import * as easymidi from 'easymidi';
import { SurfaceManager } from '../../src/main/surfaces/surface-manager';
import type { SurfaceMixer } from '../../src/main/surfaces/mcu-controller';

const mock = easymidi as any;

// Capture every Input/Output the manager opens so a test can play the device.
const opened: { inputs: any[]; outputs: any[] } = { inputs: [], outputs: [] };
const RealInput = mock.Input;
const RealOutput = mock.Output;

beforeAll(() => {
  mock.Input = class extends RealInput { constructor(n: string) { super(n); opened.inputs.push(this); } };
  mock.Output = class extends RealOutput { constructor(n: string) { super(n); opened.outputs.push(this); } };
});
afterAll(() => {
  mock.Input = RealInput;
  mock.Output = RealOutput;
});

function mixer(calls: string[]): SurfaceMixer {
  return {
    isConnected: () => true,
    channelCount: (t) => (t === 'LINE' ? 16 : 8),
    getName: () => null, getLevel: () => 0, getMute: () => false, getSolo: () => false,
    getPan: () => 50, getColor: () => null,
    setVolume: (t, c, v) => { calls.push(`vol ${t}${c} ${Math.round(v)}`); },
    toggleMute: (t, c) => { calls.push(`mute ${t}${c}`); },
    toggleSolo: () => {}, setPan: () => {},
  };
}

const inputNamed = (name: string) => opened.inputs.filter(i => i.name === name).pop();

/** A hand on a surface fader: touch it, then move it. Channel 8 is the master. */
function touchMove(input: any, channel: number, value: number): void {
  input.emit('noteon', { channel: 0, note: channel === 8 ? 112 : 104 + channel, velocity: 127 });
  input.emit('pitch', { channel, value });
}

describe('SurfaceManager', () => {
  let calls: string[];
  let mgr: SurfaceManager;

  beforeEach(() => {
    opened.inputs.length = 0;
    opened.outputs.length = 0;
    calls = [];
    mgr = new SurfaceManager(mixer(calls));
  });
  afterEach(() => mgr.closeAll());

  it('takes over a Mackie surface, leaves other controllers alone', () => {
    mock.__setMockInputs(['Launchkey MK4 49 MIDI Out', 'X-Touch']);
    mock.__setMockOutputs(['Launchkey MK4 49 MIDI In', 'X-Touch']);
    mgr.poll();
    expect(mgr.isClaimed('X-Touch')).toBe(true);
    expect(mgr.isClaimed('Launchkey MK4 49 MIDI Out')).toBe(false);
    expect(mgr.status()).toEqual([
      { name: 'X-Touch', label: 'Behringer X-Touch', state: 'active', strips: [1, 8], layer: 'LINE', output: true,
        dawPort: 'StudioLive Bridge', dawSeen: false },
    ]);

    touchMove(inputNamed('X-Touch'), 0, 16383);
    expect(calls).toEqual(['vol LINE1 100']);
    // The motors, LEDs and LCD were drawn on attach, through the paired output.
    const out = opened.outputs.find(o => o.name === 'X-Touch');
    expect(out.send).toHaveBeenCalledWith('pitch', { channel: 0, value: 0 });
    expect(out.send).toHaveBeenCalledWith('sysex', expect.arrayContaining([0xf0, 0x00, 0x00, 0x66, 0x14, 0x12]));
  });

  it('waits for a dual-mode device to prove it is in Mackie mode', () => {
    mock.__setMockInputs(['X-TOUCH MINI']);
    mock.__setMockOutputs(['X-TOUCH MINI']);
    mgr.poll();
    const input = inputNamed('X-TOUCH MINI');
    expect(mgr.status()[0].state).toBe('waiting');

    // Standard mode: a knob on CC 16 is not a V-Pot, a note is not a mute.
    input.emit('noteon', { channel: 0, note: 0x10, velocity: 127 });
    expect(calls).toEqual([]);

    touchMove(input, 8, 0);
    expect(mgr.status()[0].state).toBe('active');
    expect(calls).toEqual(['vol MAIN1 0']);
  });

  it('releases a surface the user maps by hand, and drops one that is unplugged', () => {
    mock.__setMockInputs(['X-Touch', 'X-Touch-Ext']);
    mock.__setMockOutputs(['X-Touch', 'X-Touch-Ext']);
    mgr.poll();
    expect(mgr.status().map(s => s.strips)).toEqual([[1, 8], [9, 16]]);

    mgr.setReserved(['X-Touch-Ext']);
    mgr.poll();
    expect(mgr.isClaimed('X-Touch-Ext')).toBe(false);
    expect(inputNamed('X-Touch-Ext').closed).toBe(true);

    mock.__setMockInputs([]);
    mgr.poll();
    expect(mgr.status()).toEqual([]);
  });

  it('turning automapping off releases everything and stops polling', () => {
    mock.__setMockInputs(['iCON P1-M V1.09']);
    mock.__setMockOutputs(['iCON P1-M V1.09']);
    mgr.poll();
    expect(mgr.isClaimed('iCON P1-M V1.09')).toBe(true);
    mgr.setEnabled(false);
    expect(mgr.isClaimed('iCON P1-M V1.09')).toBe(false);
    mgr.poll();
    expect(mgr.status()).toEqual([]);
  });

  describe('sharing the surface with a DAW', () => {
    const MODE = 0x33;
    let surfaceIn: any, surfaceOut: any, dawIn: any, dawOut: any;
    const sent = (o: any) => o.send.mock.calls.map((c: any[]) => [c[0], c[1]]);

    beforeEach(() => {
      mock.__setMockInputs(['X-Touch']);
      mock.__setMockOutputs(['X-Touch']);
      mgr.poll();
      surfaceIn = inputNamed('X-Touch');
      surfaceOut = opened.outputs.find(o => o.name === 'X-Touch');
      dawIn = inputNamed('StudioLive Bridge');      // the DAW writes here
      dawOut = opened.outputs.find(o => o.name === 'StudioLive Bridge');  // the DAW reads this
      surfaceOut.send.mockClear();
      dawOut.send.mockClear();
    });

    it('in console mode, transport goes to the DAW and strips to the mixer', () => {
      surfaceIn.emit('noteon', { channel: 0, note: 0x5e, velocity: 127 });   // play
      touchMove(surfaceIn, 0, 16383);
      expect(sent(dawOut)).toEqual([['noteon', { channel: 0, note: 0x5e, velocity: 127 }]]);
      expect(calls).toEqual(['vol LINE1 100']);
    });

    it('in console mode, the DAW lights transport but cannot draw over the console', () => {
      dawIn.emit('noteon', { channel: 0, note: 0x5e, velocity: 127 });
      dawIn.emit('pitch', { channel: 0, value: 5000 });
      dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x12, 0, 65, 0xf7] });
      expect(sent(surfaceOut)).toEqual([['noteon', { channel: 0, note: 0x5e, velocity: 127 }]]);
      expect(mgr.status()[0].dawSeen).toBe(true);
    });

    it('the mode button hands everything to the DAW, redraws its view, and back', () => {
      dawIn.emit('pitch', { channel: 0, value: 5000 });
      dawIn.emit('noteon', { channel: 0, note: 0x00, velocity: 127 });   // rec arm 1
      surfaceIn.emit('noteon', { channel: 0, note: MODE, velocity: 127 });
      surfaceIn.emit('noteon', { channel: 0, note: MODE, velocity: 0 });
      expect(mgr.getMode()).toBe('daw');
      expect(sent(surfaceOut)).toEqual(expect.arrayContaining([
        ['pitch', { channel: 0, value: 5000 }],
        ['noteon', { channel: 0, note: 0x00, velocity: 127 }],
        ['noteon', { channel: 0, note: MODE, velocity: 127 }],
      ]));

      // Now the strips are the DAW's, and the mixer hears nothing.
      touchMove(surfaceIn, 0, 16383);
      surfaceIn.emit('noteon', { channel: 0, note: 0x10, velocity: 127 });
      expect(calls).toEqual([]);
      expect(sent(dawOut)).toEqual([
        ['noteon', { channel: 0, note: 104, velocity: 127 }],   // touch reaches Logic too
        ['pitch', { channel: 0, value: 16383 }],
        ['noteon', { channel: 0, note: 0x10, velocity: 127 }],
      ]);
      // The mode button itself never reaches the DAW.
      expect(sent(dawOut).some(([, b]: any) => b.note === MODE)).toBe(false);

      surfaceOut.send.mockClear();
      surfaceIn.emit('noteon', { channel: 0, note: MODE, velocity: 127 });
      expect(mgr.getMode()).toBe('console');
      // The console repaints its strips; record arm is still Logic's, so its LED stays.
      expect(sent(surfaceOut)).toEqual(expect.arrayContaining([
        ['pitch', { channel: 0, value: 0 }],
        ['noteon', { channel: 0, note: MODE, velocity: 0 }],
      ]));
      expect(sent(surfaceOut)).not.toContainEqual(['noteon', { channel: 0, note: 0x00, velocity: 0 }]);
    });

    it('works both at once: faders on the console, select, rec and transport on Logic', () => {
      touchMove(surfaceIn, 0, 16383);
      surfaceIn.emit('noteon', { channel: 0, note: 0x10, velocity: 127 });   // mute 1
      surfaceIn.emit('noteon', { channel: 0, note: 0x18, velocity: 127 });   // select 1
      surfaceIn.emit('noteon', { channel: 0, note: 0x00, velocity: 127 });   // rec 1
      surfaceIn.emit('noteon', { channel: 0, note: 0x5e, velocity: 127 });   // play
      surfaceIn.emit('noteon', { channel: 0, note: 0x4a, velocity: 127 });   // an unknown/extra button
      expect(calls).toEqual(['vol LINE1 100', 'mute LINE1']);
      expect(sent(dawOut).map(([, b]: any) => b.note)).toEqual([0x18, 0x00, 0x5e, 0x4a]);

      // Logic lights its select LED; its fader and LCD stay off the console's strips.
      surfaceOut.send.mockClear();
      dawIn.emit('noteon', { channel: 0, note: 0x18, velocity: 127 });
      dawIn.emit('pitch', { channel: 0, value: 3000 });
      dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x12, 0, 65, 0xf7] });
      expect(sent(surfaceOut)).toEqual([['noteon', { channel: 0, note: 0x18, velocity: 127 }]]);
    });

    it('reassigning the strips to Logic hands them over and keeps the master on the console', () => {
      dawIn.emit('pitch', { channel: 0, value: 3000 });
      mgr.setAssignment({ strips: 'daw' });
      expect(sent(surfaceOut)).toContainEqual(['pitch', { channel: 0, value: 3000 }]);
      touchMove(surfaceIn, 0, 100);
      touchMove(surfaceIn, 8, 16383);
      expect(calls).toEqual(['vol MAIN1 100']);
      expect(sent(dawOut)).toEqual([
        ['noteon', { channel: 0, note: 104, velocity: 127 }],
        ['pitch', { channel: 0, value: 100 }],
      ]);
      expect(mgr.getAssignment()).toEqual({ strips: 'daw', master: 'console', select: 'daw', rec: 'daw' });
    });

    it('is the host to the surface and the surface to the DAW', () => {
      // On attach the bridge asked the surface who it is.
      const fresh = new SurfaceManager(mixer(calls));
      opened.outputs.length = 0;
      mock.__setMockInputs(['X-Touch']);
      fresh.poll();
      const out2 = opened.outputs.find(o => o.name === 'X-Touch');
      expect(out2.send).toHaveBeenCalledWith('sysex', [0xf0, 0, 0, 0x66, 0x14, 0x00, 0xf7]);
      fresh.closeAll();

      // Surface asks → the bridge answers it, and Logic never hears about it.
      surfaceIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x01, 0xf7] });
      expect(sent(surfaceOut)).toEqual([['sysex', [0xf0, 0, 0, 0x66, 0x14, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xf7]]]);
      expect(sent(dawOut)).toEqual([]);

      // Logic asks → the bridge answers as the surface, and the surface never hears about it.
      surfaceOut.send.mockClear();
      dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x00, 0xf7] });
      expect(sent(dawOut)[0][1].slice(0, 6)).toEqual([0xf0, 0, 0, 0x66, 0x14, 0x01]);
      expect(sent(surfaceOut)).toEqual([]);

      // Logic's "all LEDs off" can't blank the console's strips.
      dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x62, 0xf7] });
      expect(sent(surfaceOut)).toEqual([]);
    });

    it("answers Logic's device scan only as the device it stands for", () => {
      // Logic asks every Mackie ID on the port (seen live, 2026-12-02). Answering
      // them all made Logic drive the port as an extender, with no transport.
      for (const dev of [0x10, 0x11, 0x15, 0x17]) {
        dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, dev, 0x00, 0xf7] });
        dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, dev, 0x13, 0x00, 0xf7] });
        dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, dev, 0x12, 0, 65, 0xf7] });
      }
      expect(sent(dawOut)).toEqual([]);
      expect(sent(surfaceOut)).toEqual([]);
      dawIn.emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x00, 0xf7] });
      expect(sent(dawOut)).toHaveLength(1);
    });

    it("on the iCON P1-M, the iMap page's layer buttons go to the console and the rest to Logic", () => {
      mgr.closeAll();
      opened.inputs.length = 0; opened.outputs.length = 0;
      mock.__setMockInputs(['iCON P1-M Port 1']);
      mock.__setMockOutputs(['iCON P1-M Port 1']);
      mgr = new SurfaceManager(mixer(calls));
      mgr.poll();
      const pIn = inputNamed('iCON P1-M Port 1');
      const pDaw = opened.outputs.find(o => o.name === 'StudioLive Bridge');
      pDaw.send.mockClear();
      pIn.emit('noteon', { channel: 0, note: 0x42, velocity: 127 });   // "Desk Aux" (Logic's AUX)
      expect(mgr.status()[0].layer).toBe('AUX');
      pIn.emit('noteon', { channel: 0, note: 0x2a, velocity: 127 });   // PAN: Logic's
      expect(sent(pDaw)).toEqual([['noteon', { channel: 0, note: 0x2a, velocity: 127 }]]);
    });

    it("names the P1-M's layer buttons on attach, over its fourth port, paced like iMap", () => {
      jest.useFakeTimers();
      try {
        mgr.closeAll();
        opened.inputs.length = 0; opened.outputs.length = 0;
        mock.__setMockInputs(['iCON P1-M Port 1']);
        mock.__setMockOutputs(['iCON P1-M Port 1', 'iCON P1-M Port 4']);
        mgr = new SurfaceManager(mixer(calls));
        mgr.poll();
        const p4 = opened.outputs.find(o => o.name === 'iCON P1-M Port 4');
        expect(p4.send).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1000);
        const sent4 = p4.send.mock.calls;
        expect(sent4).toHaveLength(21);
        const labels = sent4.filter((c: any[]) => c[0] === 'sysex' && c[1][5] === 0x26).map((c: any[]) => String.fromCharCode(...c[1])).join('');
        expect(labels).toContain('  Desk   Inputs ');
        expect(labels).toContain(' All to  Logic  ');
        // The Mackie port gets none of it.
        const p1 = opened.outputs.find(o => o.name === 'iCON P1-M Port 1');
        expect(p1.send.mock.calls.some((c: any[]) => c[0] === 'sysex' && c[1][1] === 0x1d)).toBe(false);
        mgr.closeAll();
        expect(p4.closed).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('abandons a label write when the P1-M is unplugged mid-way', () => {
      jest.useFakeTimers();
      try {
        mgr.closeAll();
        opened.inputs.length = 0; opened.outputs.length = 0;
        mock.__setMockInputs(['iCON P1-M Port 1']);
        mock.__setMockOutputs(['iCON P1-M Port 1', 'iCON P1-M Port 4']);
        mgr = new SurfaceManager(mixer(calls));
        mgr.poll();
        const p4 = opened.outputs.find(o => o.name === 'iCON P1-M Port 4');
        mock.__setMockInputs([]);
        mgr.poll();
        jest.advanceTimersByTime(1000);
        expect(p4.send).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it("follows the P1-M's selected DAW slot, each on its own port", () => {
      mgr.closeAll();
      opened.inputs.length = 0; opened.outputs.length = 0;
      const ports = ['iCON P1-M Port 1', 'iCON P1-M Port 2', 'iCON P1-M Port 3', 'iCON P1-M Port 4'];
      mock.__setMockInputs(ports);
      mock.__setMockOutputs(ports);
      mgr = new SurfaceManager(mixer(calls));
      mgr.poll();
      expect(mgr.status()).toHaveLength(1);   // one surface, not three
      const out = (n: number) => opened.outputs.find(o => o.name === `iCON P1-M Port ${n}`);
      const inp = (n: number) => opened.inputs.find(i => i.name === `iCON P1-M Port ${n}`);
      // Every slot is asked who it is, and each answer goes back on its own port.
      for (const n of [1, 2, 3]) expect(out(n).send).toHaveBeenCalledWith('sysex', [0xf0, 0, 0, 0x66, 0x14, 0x00, 0xf7]);
      inp(3).emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x01, 0xf7] });
      expect(out(3).send).toHaveBeenCalledWith('sysex', expect.arrayContaining([0x14, 0x02]));
      expect(out(1).send.mock.calls.some((c: any[]) => c[0] === 'sysex' && c[1][5] === 0x02)).toBe(false);

      // Slot 3 sends a fader: the bridge moves there, drives the console and draws on Port 3.
      calls.length = 0;
      out(1).send.mockClear(); out(3).send.mockClear();
      touchMove(inp(3), 0, 16383);
      expect(calls).toContain('vol LINE1 100');
      expect(out(3).send).toHaveBeenCalled();
      expect(out(1).send.mock.calls.filter((c: any[]) => c[0] !== 'sysex')).toEqual([]);
      // A stray aftertouch from slot 1 does not pull it back.
      inp(1).emit('poly aftertouch', { channel: 0, note: 1, pressure: 1 });
      inp(1).emit('sysex', { bytes: [0xf0, 0, 0, 0x66, 0x14, 0x01, 0xf7] });
      out(3).send.mockClear();
      inp(3).emit('noteon', { channel: 0, note: 0x10, velocity: 127 });
      expect(calls).toContain('mute LINE1');
    });

    it('a motor settling, with no hand on the fader, never writes to the console', () => {
      surfaceIn.emit('pitch', { channel: 2, value: 9000 });
      surfaceIn.emit('pitch', { channel: 8, value: 9000 });
      expect(calls).toEqual([]);
      touchMove(surfaceIn, 2, 9000);
      expect(calls).toEqual(['vol LINE3 55']);
    });

    it('can run with the DAW link off', () => {
      mgr.closeAll();
      opened.inputs.length = 0; opened.outputs.length = 0;
      mgr = new SurfaceManager(mixer(calls), { dawLink: false });
      mgr.poll();
      expect(mgr.status()[0].dawPort).toBeUndefined();
      mgr.setMode('daw');
      expect(mgr.getMode()).toBe('console');
    });
  });
});
