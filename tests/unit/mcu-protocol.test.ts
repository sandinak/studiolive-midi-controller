import {
  decodeMcu,
  encodeAssignment,
  encodeFader,
  encodeLcd,
  encodeLed,
  encodeMeter,
  encodePanRing,
  encodeXTouchColors,
  hexToXTouchColor,
  lcdCell,
  percentToPitch,
  pitchToPercent,
  u16ToMeterLevel,
  McuNote,
} from '../../src/main/surfaces/mcu-protocol';

describe('decodeMcu', () => {
  it('reads pitch bend on channels 0-7 as strip faders and 8 as the master', () => {
    expect(decodeMcu({ type: 'pitch', channel: 0, value: 16383 })).toEqual({ kind: 'fader', strip: 0, value: 16383 });
    expect(decodeMcu({ type: 'pitch', channel: 7, value: 0 })).toEqual({ kind: 'fader', strip: 7, value: 0 });
    expect(decodeMcu({ type: 'pitch', channel: 8, value: 8192 })).toEqual({ kind: 'master-fader', value: 8192 });
    expect(decodeMcu({ type: 'pitch', channel: 9, value: 8192 })).toBeNull();
  });

  it('reads V-Pot CCs as signed ticks (bit 6 = counter-clockwise)', () => {
    expect(decodeMcu({ type: 'cc', channel: 0, controller: 0x10, value: 0x01 })).toEqual({ kind: 'vpot', strip: 0, delta: 1 });
    expect(decodeMcu({ type: 'cc', channel: 0, controller: 0x17, value: 0x43 })).toEqual({ kind: 'vpot', strip: 7, delta: -3 });
    // No ticks is no event, and other CCs (jog wheel, 7-segment echoes) are not V-Pots.
    expect(decodeMcu({ type: 'cc', channel: 0, controller: 0x10, value: 0x40 })).toBeNull();
    expect(decodeMcu({ type: 'cc', channel: 0, controller: 0x3c, value: 0x01 })).toBeNull();
  });

  it('separates fader touch from buttons, and velocity 0 means released', () => {
    expect(decodeMcu({ type: 'noteon', channel: 0, note: 0x68, velocity: 127 })).toEqual({ kind: 'touch', strip: 0, touched: true });
    expect(decodeMcu({ type: 'noteon', channel: 0, note: 0x6f, velocity: 0 })).toEqual({ kind: 'touch', strip: 7, touched: false });
    expect(decodeMcu({ type: 'noteon', channel: 0, note: 0x70, velocity: 127 })).toEqual({ kind: 'master-touch', touched: true });
    expect(decodeMcu({ type: 'noteon', channel: 0, note: McuNote.MUTE + 2, velocity: 127 })).toEqual({ kind: 'button', note: 0x12, pressed: true });
    expect(decodeMcu({ type: 'noteon', channel: 0, note: McuNote.MUTE + 2, velocity: 0 })).toEqual({ kind: 'button', note: 0x12, pressed: false });
    expect(decodeMcu({ type: 'noteoff', channel: 0, note: McuNote.MUTE, velocity: 64 })).toEqual({ kind: 'button', note: 0x10, pressed: false });
  });
});

describe('fader scaling', () => {
  it('maps 0-100 onto the full 14-bit range and back', () => {
    expect(percentToPitch(0)).toBe(0);
    expect(percentToPitch(100)).toBe(16383);
    expect(percentToPitch(150)).toBe(16383);
    expect(pitchToPercent(16383)).toBe(100);
    expect(pitchToPercent(percentToPitch(37))).toBeCloseTo(37, 1);
    expect(encodeFader(3, 50)).toEqual({ type: 'pitch', channel: 3, value: 8192 });
  });
});

describe('feedback encoders', () => {
  it('LEDs are note on with 127 / 1 / 0', () => {
    expect(encodeLed(0x10, 'on')).toEqual({ type: 'noteon', channel: 0, note: 0x10, velocity: 127 });
    expect(encodeLed(0x10, 'blink')).toMatchObject({ velocity: 1 });
    expect(encodeLed(0x10, 'off')).toMatchObject({ velocity: 0 });
  });

  it('pan ring puts centre on position 6 and the ends on 1 and 11', () => {
    expect(encodePanRing(0, 50)).toEqual({ type: 'cc', channel: 0, controller: 0x30, value: 6 });
    expect(encodePanRing(7, 0)).toEqual({ type: 'cc', channel: 0, controller: 0x37, value: 1 });
    expect(encodePanRing(7, 100)).toMatchObject({ value: 11 });
  });

  it('meters are channel pressure with the strip in the high nibble', () => {
    expect(encodeMeter(3, 12)).toEqual([0xd0, 0x3c]);
    expect(encodeMeter(0, 99)).toEqual([0xd0, 0x0c]);
  });

  it('meter levels are 5 dB per segment below full scale', () => {
    expect(u16ToMeterLevel(0)).toBe(0);
    expect(u16ToMeterLevel(65535)).toBe(12);
    expect(u16ToMeterLevel(Math.round(65535 * 10 ** (-30 / 20)))).toBe(6);
    expect(u16ToMeterLevel(Math.round(65535 * 10 ** (-70 / 20)))).toBe(0);
  });

  it('LCD sysex carries the device id, offset and plain ASCII', () => {
    expect(encodeLcd(0x14, 0, 'Kick')).toEqual([0xf0, 0x00, 0x00, 0x66, 0x14, 0x12, 0x00, 75, 105, 99, 107, 0xf7]);
    expect(encodeLcd(0x15, 56, 'é')[5]).toBe(0x12);
    // Accents fold to their base letter; other non-ASCII becomes a space.
    expect(encodeLcd(0x15, 56, 'é→')).toEqual([0xf0, 0x00, 0x00, 0x66, 0x15, 0x12, 56, 101, 32, 0xf7]);
  });

  it('LCD cells are seven wide with a gap after a long name', () => {
    expect(lcdCell('Kick')).toBe('Kick   ');
    expect(lcdCell('Overheads')).toBe('Overhe ');
    expect(lcdCell('Bass DI')).toHaveLength(7);
  });

  it('assignment display letters are 1-26 and digits keep their code', () => {
    expect(encodeAssignment('IN')).toEqual([
      { type: 'cc', channel: 0, controller: 0x4b, value: 9 },
      { type: 'cc', channel: 0, controller: 0x4a, value: 14 },
    ]);
    expect(encodeAssignment('f1')[1]).toMatchObject({ value: 0x31 });
  });

  it('X-Touch colour sysex is padded to eight strips', () => {
    expect(encodeXTouchColors(0x14, [1, 2])).toEqual([0xf0, 0x00, 0x20, 0x32, 0x14, 0x4c, 1, 2, 7, 7, 7, 7, 7, 7, 0xf7]);
  });

  it('console colours land on the nearest X-Touch colour', () => {
    expect(hexToXTouchColor('#ff0000')).toBe(1);
    expect(hexToXTouchColor('#00c000ff')).toBe(2);
    expect(hexToXTouchColor('e0d020')).toBe(3);
    expect(hexToXTouchColor('#1040ff')).toBe(4);
    expect(hexToXTouchColor('#ff00ff')).toBe(5);
    expect(hexToXTouchColor('#00ffff')).toBe(6);
    expect(hexToXTouchColor('#ffffff')).toBe(7);
    // Dark or unknown colours must still be readable.
    expect(hexToXTouchColor('#101010')).toBe(7);
    expect(hexToXTouchColor(null)).toBe(7);
    expect(hexToXTouchColor('nonsense')).toBe(7);
  });
});
