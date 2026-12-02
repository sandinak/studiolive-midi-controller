import { p1mLayoutWrite, labelAt, styleAt, P1M_DESK_LABELS } from '../../src/main/surfaces/icon-p1m-labels';

describe('iCON P1-M screen labels', () => {
  const factory = p1mLayoutWrite({});

  it("is iMap's write: begin, assignments, labels, end, all addressed to the P1-M", () => {
    const sysex = factory.filter(m => m[0] === 0xf0);
    expect(sysex.every(m => m.slice(1, 5).join() === '29,3,16,7' && m[m.length - 1] === 0xf7)).toBe(true);
    expect(factory[0][5]).toBe(0x21);
    expect(factory[factory.length - 1][5]).toBe(0x24);
    expect(factory.filter(m => m[5] === 0x25)).toHaveLength(9);
    expect(factory.filter(m => m[5] === 0x26)).toHaveLength(8);
  });

  it("knows where Logic mode's page 2 layer buttons are", () => {
    expect(labelAt(factory, 17)).toEqual([' Inputs ', '        ']);
    expect(labelAt(factory, 20)).toEqual(['  Aux   ', '        ']);
    expect(labelAt(factory, 24)).toEqual([' Global ', '  View  ']);
    expect(labelAt(factory, 0)).toEqual([' Track  ', '        ']);
  });

  it('renames only the console buttons, centred, and touches no other byte', () => {
    const desk = p1mLayoutWrite();
    expect(labelAt(desk, 17)).toEqual(['  Desk  ', ' Inputs ']);
    expect(labelAt(desk, 24)).toEqual([' All to ', ' Logic  ']);
    expect(labelAt(desk, 16)).toEqual(labelAt(factory, 16));   // MIDI Tracks stays Logic's
    let changed = 0;
    desk.forEach((m, i) => m.forEach((b, k) => { if (b !== factory[i][k]) changed++; }));
    expect(changed).toBeLessThanOrEqual(Object.keys(P1M_DESK_LABELS).length * 17);
    expect(desk.map(m => m.length)).toEqual(factory.map(m => m.length));
  });

  it('sets a two-line style where a one-line button gets two lines (seen on the P1-M: only "Desk" showed)', () => {
    const desk = p1mLayoutWrite();
    expect(styleAt(factory, 17)).toBe(3);          // " Inputs ": one line
    expect(styleAt(desk, 17)).toBeGreaterThanOrEqual(4);
    expect(styleAt(desk, 24)).toBe(styleAt(factory, 24));   // Global View already had two
    expect(styleAt(p1mLayoutWrite({ 24: ['Logic', ''] }), 24)).toBeLessThan(4);
    expect(styleAt(desk, 0)).toBe(styleAt(factory, 0));
  });

  it('keeps labels printable and at most 8 characters a line', () => {
    const w = p1mLayoutWrite({ 0: ['Much too long', 'é\u0001ok'] });
    expect(labelAt(w, 0)).toEqual(['Much too', '   ok   ']);
  });
});
