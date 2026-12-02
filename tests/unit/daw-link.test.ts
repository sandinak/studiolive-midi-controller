import {
  DEFAULT_ASSIGNMENT,
  DawShadow,
  answerHandshake,
  deviceQuery,
  groupOf,
  isDawTransportNote,
  ownerOf,
} from '../../src/main/surfaces/daw-link';

const lcd = (dev: number, offset: number, text: string) =>
  ({ type: 'sysex' as const, bytes: [0xf0, 0, 0, 0x66, dev, 0x12, offset, ...[...text].map(c => c.charCodeAt(0)), 0xf7] });
const note = (n: number) => ({ type: 'noteon' as const, channel: 0, note: n, velocity: 127 });
const cc = (c: number) => ({ type: 'cc' as const, channel: 0, controller: c, value: 1 });

describe('control groups', () => {
  it('transport, modifiers and cursor keys are transport', () => {
    for (const n of [0x5e, 0x5b, 0x56, 0x46, 0x60]) expect(isDawTransportNote(n)).toBe(true);
    for (const n of [0x10, 0x2e, 0x68]) expect(isDawTransportNote(n)).toBe(false);
  });

  it('sorts every MCU control the iCON P1-M sent into its group', () => {
    // Taken from the P1-M capture on 2026-12-02.
    expect(groupOf({ type: 'pitch', channel: 0, value: 2044 })).toBe('strips');
    expect(groupOf({ type: 'pitch', channel: 8, value: 0 })).toBe('master');
    expect(groupOf(note(104))).toBe('strips');      // fader touch
    expect(groupOf(note(112))).toBe('master');      // master touch
    expect(groupOf(cc(16))).toBe('strips');         // V-Pot
    expect(groupOf(note(32))).toBe('strips');       // V-Pot push
    expect(groupOf(note(16))).toBe('strips');       // mute
    expect(groupOf(note(8))).toBe('strips');        // solo
    expect(groupOf(note(24))).toBe('select');
    expect(groupOf(note(0))).toBe('rec');
    expect(groupOf(note(46))).toBe('strips');       // bank
    for (const n of [91, 92, 93, 94, 95, 86]) expect(groupOf(note(n))).toBe('transport');
    expect(groupOf(cc(60))).toBe('transport');      // jog
  });

  it('layer keys follow the strips only when the console uses them', () => {
    expect(groupOf(note(0x36))).toBe('other');
    expect(groupOf(note(0x36), new Set([0x36]))).toBe('strips');
  });

  it('sorts what the DAW draws', () => {
    expect(groupOf(lcd(0x14, 0, 'Audio 1'))).toBe('strips');
    expect(groupOf({ type: 'sysex', bytes: [0xf0, 0, 0x20, 0x32, 0x14, 0x4c, 1, 2, 3, 4, 5, 6, 7, 1, 0xf7] })).toBe('strips');
    // Logic's own colour message, as it sent it to the bridge.
    expect(groupOf({ type: 'sysex', bytes: [0xf0, 0, 0, 0x66, 0x15, 0x72, 4, 4, 4, 4, 4, 2, 2, 4, 0xf7] })).toBe('strips');
    expect(groupOf({ type: 'sysex', bytes: [0xf0, 0, 0, 0x66, 0x14, 0x00, 0xf7] })).toBe('handshake');
    expect(groupOf({ type: 'channel aftertouch', channel: 0, pressure: 0x1c })).toBe('strips');
    expect(groupOf(cc(0x30))).toBe('strips');       // ring
    expect(groupOf(cc(0x4b))).toBe('strips');       // assignment display
    expect(groupOf(cc(0x45))).toBe('transport');    // timecode digit
    expect(groupOf(note(0x4a))).toBe('other');      // automation: read
  });

  it('by default the console has strips and master; the DAW everything else', () => {
    const owners = (['strips', 'master', 'select', 'rec', 'transport', 'other'] as const)
      .map(g => ownerOf(g, DEFAULT_ASSIGNMENT));
    expect(owners).toEqual(['console', 'console', 'daw', 'daw', 'daw', 'daw']);
    expect(ownerOf('transport', { ...DEFAULT_ASSIGNMENT, strips: 'daw' })).toBe('daw');
    expect(ownerOf('strips', { ...DEFAULT_ASSIGNMENT, strips: 'daw' })).toBe('daw');
  });
});

describe('DawShadow', () => {
  it('replays the last fader, LED, ring and display values', () => {
    const s = new DawShadow();
    expect(s.seen).toBe(false);
    s.record({ type: 'pitch', channel: 0, value: 100 });
    s.record({ type: 'pitch', channel: 0, value: 9000 });
    s.record({ type: 'noteon', channel: 0, note: 0x10, velocity: 127 });
    s.record({ type: 'noteoff', channel: 0, note: 0x11, velocity: 64 });
    s.record({ type: 'cc', channel: 0, controller: 0x31, value: 6 });
    s.record({ type: 'cc', channel: 0, controller: 0x10, value: 1 });   // not state: ignored
    s.record({ type: 'channel aftertouch', channel: 0, pressure: 0x1c });  // meters decay: ignored
    expect(s.seen).toBe(true);
    expect(s.replay()).toEqual([
      { type: 'pitch', channel: 0, value: 9000 },
      { type: 'noteon', channel: 0, note: 0x10, velocity: 127 },
      { type: 'noteon', channel: 0, note: 0x11, velocity: 0 },
      { type: 'cc', channel: 0, controller: 0x31, value: 6 },
    ]);
  });

  it('assembles partial LCD writes into one full-screen redraw', () => {
    const s = new DawShadow();
    s.record(lcd(0x14, 0, 'Audio 1'));
    s.record(lcd(0x14, 7, 'Bass   '));
    s.record(lcd(0x14, 56, 'Vol'));
    const [msg] = s.replay();
    expect(msg.type).toBe('sysex');
    const bytes = (msg as any).bytes as number[];
    expect(bytes.slice(0, 7)).toEqual([0xf0, 0, 0, 0x66, 0x14, 0x12, 0]);
    expect(bytes).toHaveLength(7 + 112 + 1);
    const text = String.fromCharCode(...bytes.slice(7, -1));
    expect(text.slice(0, 14)).toBe('Audio 1Bass   ');
    expect(text.slice(56, 59)).toBe('Vol');
  });

  it("keeps Logic's Mackie colour message as sent", () => {
    const s = new DawShadow();
    const colors = [0xf0, 0, 0, 0x66, 0x14, 0x72, 4, 4, 1, 1, 3, 3, 7, 7, 0xf7];
    s.record({ type: 'sysex', bytes: colors });
    expect(s.replay()).toEqual([{ type: 'sysex', bytes: colors }]);
  });

  it('keeps Behringer colours as sent', () => {
    const s = new DawShadow();
    const colors = [0xf0, 0, 0x20, 0x32, 0x14, 0x4c, 1, 2, 3, 4, 5, 6, 7, 1, 0xf7];
    s.record({ type: 'sysex', bytes: colors });
    expect(s.replay()).toEqual([{ type: 'sysex', bytes: colors }]);
  });
});

describe('Mackie handshake, answered by the bridge', () => {
  const H = [0xf0, 0, 0, 0x66];

  it('answers the surface as its host — the P1-M goes quiet if nobody does', () => {
    // The P1-M's short query, exactly as captured on 2026-12-02.
    expect(answerHandshake([...H, 0x14, 0x01, 0xf7], 'surface')).toEqual({
      reply: [...H, 0x14, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xf7], swallow: true,
    });
    // A full MCU query: serial and challenge are echoed back.
    const serial = [1, 2, 3, 4, 5, 6, 7], chal = [8, 9, 10, 11];
    expect(answerHandshake([...H, 0x15, 0x01, ...serial, ...chal, 0xf7], 'surface').reply)
      .toEqual([...H, 0x15, 0x02, ...serial, ...chal, 0xf7]);
    expect(answerHandshake([...H, 0x14, 0x03, ...serial, 0xf7], 'surface')).toEqual({ reply: null, swallow: true });
  });

  it('answers the DAW as its surface', () => {
    const q = answerHandshake([...H, 0x14, 0x00, 0xf7], 'daw');
    expect(q.swallow).toBe(true);
    expect(q.reply!.slice(0, 6)).toEqual([...H, 0x14, 0x01]);
    expect(q.reply).toHaveLength(6 + 7 + 4 + 1);
    expect(answerHandshake([...H, 0x14, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xf7], 'daw').reply!.slice(4, 6)).toEqual([0x14, 0x03]);
    expect(answerHandshake([...H, 0x14, 0x13, 0x00, 0xf7], 'daw').reply!.slice(4, 6)).toEqual([0x14, 0x14]);
  });

  it('leaves everything else alone', () => {
    expect(answerHandshake(lcd(0x14, 0, 'x').bytes, 'daw')).toEqual({ reply: null, swallow: false });
    expect(answerHandshake([0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7], 'surface')).toEqual({ reply: null, swallow: false });
  });

  it('device query is what the bridge opens with', () => {
    expect(deviceQuery(0x15)).toEqual([...H, 0x15, 0x00, 0xf7]);
  });

  it("the DAW's wipe commands belong to the strips' owner", () => {
    for (const cmd of [0x61, 0x62, 0x63]) expect(groupOf({ type: 'sysex', bytes: [...H, 0x14, cmd, 0xf7] })).toBe('strips');
  });
});
