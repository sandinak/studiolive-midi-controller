/**
 * The levels sent to another app over OSC (level-sender.ts): what goes on the
 * wire, when, to where, and what never does.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createSocket, Socket } from 'dgram';
import {
  bundle, DEFAULT_LEVEL_TARGET, encodeLevel, isLocalAddress, LevelMixer, LevelSender, LEVEL_INTERVAL_MS,
  loadLevelTarget, MAX_DATAGRAM, sampleToLevel, sanitizeLevelTarget, saveLevelTarget,
} from '../../src/main/level-sender';

interface Heard { address: string; level: number; name: string }

/** Read a datagram back, strictly: a reader that trusts nothing. */
function read(buf: Buffer): Heard[] {
  const out: Heard[] = [];
  const text = (at: number): [string, number] => {
    const end = buf.indexOf(0, at);
    if (end < 0) throw new Error('a string without an end');
    return [buf.toString('utf-8', at, end), (end + 4) & ~3];
  };
  expect(buf.length % 4).toBe(0);
  expect(buf.toString('ascii', 0, 8)).toBe('#bundle\0');
  expect(buf.readBigUInt64BE(8)).toBe(1n);
  let at = 16;
  while (at < buf.length) {
    const size = buf.readInt32BE(at);
    expect(size % 4).toBe(0);
    const start = at + 4;
    const [address, tags] = text(start);
    const [types, value] = text(tags);
    expect(types).toBe(',fs');
    const [name, end] = text(value + 4);
    expect(end).toBe(start + size);
    out.push({ address, level: buf.readFloatBE(value), name });
    at = end;
  }
  return out;
}

class FakeMixer implements LevelMixer {
  connected = true;
  names: Array<string | null> = ['Elphaba', 'Glinda', 'Fiyero'];
  mutes: Array<boolean | null> = [false, false, false];
  faders: Array<number | null> = [75, 75, 75];
  isConnected() { return this.connected; }
  inputCount() { return this.names.length; }
  getName(ch: number) { return this.names[ch - 1]; }
  getMute(ch: number) { return this.mutes[ch - 1]; }
  getFader(ch: number) { return this.faders[ch - 1]; }
}

const FULL = 65535;

describe('where it may send', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.20.5', '169.254.7.7'])(
    '%s is on a local network', (host) => expect(isLocalAddress(host)).toBe(true));

  it.each(['8.8.8.8', '172.32.0.1', '192.169.1.1', '192.168.20.255', '10.0.0.0', '255.255.255.255', '224.0.0.1',
    '1.2.3', '192.168.1.300', '192.168.20.5.example.com', 'console.local', '::1', '', 7, null, undefined])(
    '%s is not', (host) => expect(isLocalAddress(host)).toBe(false));

  it('takes only what makes sense from a file or the window', () => {
    expect(sanitizeLevelTarget(undefined)).toEqual(DEFAULT_LEVEL_TARGET);
    expect(sanitizeLevelTarget({ enabled: true, host: ' 192.168.20.5 ', port: 53200 }))
      .toEqual({ enabled: true, host: '192.168.20.5', port: 53200 });
    // An address it must not send to turns it off, it doesn't send elsewhere.
    expect(sanitizeLevelTarget({ enabled: true, host: '8.8.8.8', port: 53200 }).enabled).toBe(false);
    expect(sanitizeLevelTarget({ enabled: 'yes', host: '127.0.0.1' }).enabled).toBe(false);
    for (const port of [0, -1, 65536, 1.5, NaN, '53200', null]) {
      expect(sanitizeLevelTarget({ enabled: true, host: '127.0.0.1', port }).port).toBe(53200);
    }
  });

  it('is off until turned on, and kept', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levels-'));
    const file = path.join(dir, 'deeper', 'levels-out.json');
    try {
      expect(loadLevelTarget(file)).toEqual(DEFAULT_LEVEL_TARGET);
      expect(DEFAULT_LEVEL_TARGET.enabled).toBe(false);
      saveLevelTarget(file, { enabled: true, host: '10.0.0.7', port: 9000 });
      expect(loadLevelTarget(file)).toEqual({ enabled: true, host: '10.0.0.7', port: 9000 });
      fs.writeFileSync(file, '{ half a fi');
      expect(loadLevelTarget(file)).toEqual(DEFAULT_LEVEL_TARGET);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what a level is', () => {
  it('spreads the meters\' 60 dB over 0 to 1', () => {
    expect(sampleToLevel(FULL)).toBe(1);
    expect(sampleToLevel(FULL / 10)).toBeCloseTo(40 / 60, 4);      // -20 dB
    expect(sampleToLevel(FULL / 1000)).toBeCloseTo(0, 4);          // -60 dB
    for (const s of [0, -5, NaN, 1]) expect(sampleToLevel(s)).toBe(0);
    expect(sampleToLevel(1e9)).toBe(1);
  });

  it('writes one message a channel', () => {
    const [heard] = read(bundle([encodeLevel(5, 0.5, 'Elphaba')])[0]);
    expect(heard).toEqual({ address: '/studiolive/line/5', level: 0.5, name: 'Elphaba' });
  });

  it('keeps a name to one printable line', () => {
    const name = (text: string) => read(bundle([encodeLevel(1, 0, text)])[0])[0].name;
    expect(name('Zoë 🎤')).toBe('Zoë 🎤');
    expect(name('two\nlines\0and more')).toBe('two lines and more');
    expect([...name('é'.repeat(300))]).toHaveLength(64);
    expect(name('')).toBe('');
  });

  it('never makes a datagram the network would cut up', () => {
    const messages = Array.from({ length: 128 }, (_, i) => encodeLevel(i + 1, 0.25, `Somebody with a long name ${i}`));
    const packets = bundle(messages);
    expect(packets.length).toBeGreaterThan(1);
    for (const p of packets) expect(p.length).toBeLessThanOrEqual(MAX_DATAGRAM);
    expect(packets.flatMap(read).map(h => h.address)).toEqual(messages.map((_, i) => `/studiolive/line/${i + 1}`));
    expect(bundle([])).toEqual([]);
  });
});

/* The same bytes are in qlcconsole's own test (LiveInputs_Test): change one,
   change the other. */
it('makes the packet qlcconsole reads', () => {
  const packets = bundle([encodeLevel(1, sampleToLevel(16384), 'Elphaba'), encodeLevel(12, 0, 'Dr. Dillamond \u00e9')]);
  expect(packets.map(p => p.toString('hex'))).toEqual([
    '2362756e646c65000000000000000001000000242f73747564696f6c6976652f6c696e652f3100002c6673003f4c9ff2'
    + '456c706861626100000000302f73747564696f6c6976652f6c696e652f3132002c6673000000000044722e2044696c6c'
    + '616d6f6e6420c3a900000000',
  ]);
});

describe('LevelSender on the wire', () => {
  let mixer: FakeMixer;
  let listener: Socket;
  let port: number;
  let heard: Heard[][];
  let clock: number;
  let sender: LevelSender;

  beforeEach(async () => {
    mixer = new FakeMixer();
    heard = [];
    clock = 1000;
    listener = createSocket('udp4');
    listener.on('message', (buf) => heard.push(read(buf)));
    await new Promise<void>(done => listener.bind(0, '127.0.0.1', done));
    port = listener.address().port;
    sender = new LevelSender(mixer, () => clock);
  });

  afterEach(async () => {
    sender.close();
    await new Promise<void>(done => listener.close(() => done()));
  });

  const arrived = async (count: number) => {
    for (let i = 0; i < 200 && heard.length < count; i++) await new Promise(r => setTimeout(r, 5));
    expect(heard).toHaveLength(count);
  };
  /** Long enough for anything on its way to have come. */
  const nothingMore = async (count: number) => {
    await new Promise(r => setTimeout(r, 60));
    expect(heard).toHaveLength(count);
  };
  const on = () => sender.setTarget({ enabled: true, host: '127.0.0.1', port });

  it('sends nothing until it is turned on', async () => {
    sender.onInputMeters([FULL, FULL, FULL]);
    expect(sender.status()).toMatchObject({ enabled: false, sending: false });
    await nothingMore(0);
    on();
    sender.onInputMeters([FULL, FULL / 10, 0]);
    await arrived(1);
    expect(heard[0].map(h => [h.address, h.name])).toEqual([
      ['/studiolive/line/1', 'Elphaba'], ['/studiolive/line/2', 'Glinda'], ['/studiolive/line/3', 'Fiyero']]);
    expect(heard[0].map(h => Number(h.level.toFixed(3)))).toEqual([1, 0.667, 0]);
    expect(sender.status()).toMatchObject({ enabled: true, sending: true, error: null });
    sender.setTarget({ enabled: false, host: '127.0.0.1', port });
    clock += 1000;
    sender.onInputMeters([FULL, FULL, FULL]);
    await nothingMore(1);
  });

  it('keeps on when nothing changes, 25 times a second, and loses no peak', async () => {
    on();
    sender.onInputMeters([0, 0, 0]);
    clock += LEVEL_INTERVAL_MS - 1;
    sender.onInputMeters([FULL, 0, 0]);         // a short, loud note between two sends
    clock += 1;
    sender.onInputMeters([0, 0, 0]);
    clock += LEVEL_INTERVAL_MS;
    sender.onInputMeters([0, 0, 0]);
    await arrived(3);
    expect(heard.map(p => p[0].level)).toEqual([0, 1, 0]);
  });

  it('a muted channel, or one with its fader down, is silent', async () => {
    mixer.mutes = [true, false, false];
    mixer.faders = [75, 0, null];
    on();
    sender.onInputMeters([FULL, FULL, FULL]);
    await arrived(1);
    expect(heard[0].map(h => h.level)).toEqual([0, 0, 1]);
  });

  it('says nothing of a channel the console hasn\'t told us about', async () => {
    mixer.mutes = [null, false, null];
    on();
    sender.onInputMeters([FULL, FULL, FULL]);
    await arrived(1);
    expect(heard[0].map(h => h.name)).toEqual(['Glinda']);
    mixer.mutes = [null, null, null];
    clock += 1000;
    sender.onInputMeters([FULL, FULL, FULL]);
    await nothingMore(1);
  });

  it('sends only the channels there are, and nothing without a console', async () => {
    on();
    sender.onInputMeters(new Array(64).fill(FULL));
    await arrived(1);
    expect(heard[0]).toHaveLength(3);
    mixer.connected = false;
    clock += 1000;
    sender.onInputMeters([FULL, FULL, FULL]);
    clock += 3000;
    expect(sender.status().sending).toBe(false);
    await nothingMore(1);
  });

  it('goes on after a clock that was set back', async () => {
    on();
    sender.onInputMeters([FULL, 0, 0]);
    clock -= 3600_000;
    sender.onInputMeters([FULL, 0, 0]);
    await arrived(2);
  });
});
