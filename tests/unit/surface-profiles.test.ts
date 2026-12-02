import { profileForPort, findOutputFor, siblingOutput } from '../../src/main/surfaces/surface-profiles';

describe('profileForPort', () => {
  const id = (name: string) => profileForPort(name)?.id ?? null;

  it('recognises the Behringer family by the names each OS gives them', () => {
    expect(id('X-Touch')).toBe('xtouch');
    expect(id('X-TOUCH INT')).toBe('xtouch');
    expect(id('X-Touch-Ext')).toBe('xtouch-ext');
    expect(id('X-TOUCH_EXT 1')).toBe('xtouch-ext');
    expect(id('X-TOUCH COMPACT')).toBe('xtouch-compact');
    expect(id('X-TOUCH MINI')).toBe('xtouch-mini');
    expect(id('BCF2000 Port 1')).toBe('bcf2000');
  });

  it('recognises iCON mains and extenders', () => {
    expect(id('iCON P1-M V1.09')).toBe('icon-p1m');
    expect(id('P1-M')).toBe('icon-p1m');
    expect(id('iCON P1-X V1.02')).toBe('icon-p1x');
    expect(id('Platform M+ V2.15')).toBe('icon-platform-m');
    expect(id('Platform X+ V1.05')).toBe('icon-platform-x');
    // The P1-M as macOS really names it (2026-12-02): Port 1 is Mackie, 2-4 are not ours.
    expect(id('iCON P1-M Port 1')).toBe('icon-p1m');
    expect(id('iCON P1-M Port 2')).toBeNull();
    expect(id('iCON P1-M Port 4')).toBeNull();
  });

  it('recognises the PreSonus FaderPort 2 as a one-strip surface', () => {
    expect(profileForPort('PreSonus FP2')!.strips).toBe(1);
  });

  it('marks extenders and dual-mode devices', () => {
    expect(profileForPort('X-Touch-Ext')!.extender).toBe(true);
    expect(profileForPort('X-Touch-Ext')!.deviceId).toBe(0x15);
    expect(profileForPort('X-Touch')!.extender).toBe(false);
    expect(profileForPort('X-TOUCH MINI')!.dualMode).toBe(true);
    expect(profileForPort('iCON P1-M V1.09')!.dualMode).toBe(false);
  });

  it('leaves ordinary controllers and secondary DIN ports alone', () => {
    expect(id('Launchkey MK4 49 MIDI Out')).toBeNull();
    expect(id('USB2.0-MIDI Port 1')).toBeNull();
    expect(id('Network RTP Session 1')).toBeNull();
    expect(id('MIDIIN2 (X-Touch)')).toBeNull();
    // The X-Touch's own DIN sockets, next to its Mackie port "X-Touch INT".
    expect(id('X-Touch EXT')).toBeNull();
    expect(id('X-Touch INT')).toBe('xtouch');
    expect(id('PMJ Black 1')).toBeNull();
  });
});

describe('findOutputFor', () => {
  it('prefers the same name', () => {
    expect(findOutputFor('X-Touch', ['Other', 'X-Touch'])).toBe('X-Touch');
  });

  it('swaps Out for In', () => {
    expect(findOutputFor('Launchkey MK4 49 MIDI Out', ['Launchkey MK4 49 MIDI In'])).toBe('Launchkey MK4 49 MIDI In');
  });

  it('pairs Windows-style names with no shared spelling', () => {
    expect(findOutputFor('X-Touch INT', ['Microsoft GS Wavetable Synth', 'X-Touch INT'])).toBe('X-Touch INT');
    expect(findOutputFor('iCON P1-M V1.09 Input', ['iCON P1-M V1.09 Output'])).toBe('iCON P1-M V1.09 Output');
  });

  it('returns null rather than guessing at an unrelated port', () => {
    expect(findOutputFor('X-Touch', ['X-Touch-Ext'])).toBeNull();
  });
});

describe('siblingOutput', () => {
  it("finds a multi-port device's other ports on each OS", () => {
    expect(siblingOutput('iCON P1-M Port 1', 4, ['iCON P1-M Port 1', 'iCON P1-M Port 4'])).toBe('iCON P1-M Port 4');
    expect(siblingOutput('iCON P1-M', 4, ['iCON P1-M', 'MIDIOUT2 (iCON P1-M)', 'MIDIOUT4 (iCON P1-M)'])).toBe('MIDIOUT4 (iCON P1-M)');
    expect(siblingOutput('iCON P1-M Port 1', 4, ['iCON P1-X Port 4'])).toBeNull();
  });
});
