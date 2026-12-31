import { createSocket, Socket } from 'dgram';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Sends each input channel's level to another app as OSC over UDP, so that
 * app can follow who is singing. qlcconsole's live inputs are the first to
 * listen, but nothing here is about it: it is one plain message a channel,
 *
 *     /studiolive/line/5  ,fs  0.82  "Elphaba"
 *
 * the level (0 to 1 over the 60 dB the app's own meters show) and the
 * channel's name on the console. No external library, as in tuio-manager.
 *
 * - Off until turned on, and kept per computer, not in the profile: a profile
 *   from somebody else can't start it.
 * - Only to an address on a local network. Channel names are people's names.
 * - It keeps sending while nothing changes. Silence on the wire means the
 *   console or this app is gone, and the other side is meant to see that.
 * - A channel that is muted, or whose fader is down, is sent as 0: nobody
 *   hears it, whatever its microphone picks up backstage.
 */

export interface LevelTarget {
  enabled: boolean;
  host: string;
  port: number;
}

/** qlcconsole's live inputs listen on 53200. */
export const DEFAULT_LEVEL_TARGET: LevelTarget = { enabled: false, host: '127.0.0.1', port: 53200 };

/** What the sender asks of the console. */
export interface LevelMixer {
  isConnected(): boolean;
  /** How many input channels the console has. */
  inputCount(): number;
  getName(channel: number): string | null;
  /** null: not known (yet). */
  getMute(channel: number): boolean | null;
  /** Fader position, 0 to 100; null: not known. */
  getFader(channel: number): number | null;
}

export interface LevelStatus extends LevelTarget {
  /** Something was sent in the last two seconds. */
  sending: boolean;
  /** Why nothing gets through, when something is wrong. */
  error: string | null;
}

/** Sends at most this often (25 a second). */
export const LEVEL_INTERVAL_MS = 40;
/** A datagram stays under this, so it is never cut into pieces on the way. */
export const MAX_DATAGRAM = 1400;
/** The longest name sent, in characters. */
const MAX_NAME = 64;
/** The range of a meter, in dB. */
const METER_DB = 60;
/** The most channels ever sent, whatever the console says it has. */
const MAX_CHANNELS = 128;

/** Four octets on a local network: loopback, private or link-local. */
export function isLocalAddress(host: unknown): host is string {
  if (typeof host !== 'string') return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some(n => n > 255)) return false;
  if (a === 127) return true;
  if (d === 255 || d === 0) return false;      // one computer, not all of them
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** `value` as a target, each part back to its default where it makes no sense. */
export function sanitizeLevelTarget(value: unknown): LevelTarget {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const host = typeof v.host === 'string' ? v.host.trim() : '';
  const port = typeof v.port === 'number' && Number.isInteger(v.port) && v.port >= 1 && v.port <= 65535
    ? v.port : DEFAULT_LEVEL_TARGET.port;
  const known = isLocalAddress(host);
  return {
    // Nowhere to send to: not on.
    enabled: v.enabled === true && (known || host === ''),
    host: known ? host : DEFAULT_LEVEL_TARGET.host,
    port,
  };
}

/** The saved target, or the default when there is none that can be read. */
export function loadLevelTarget(file: string): LevelTarget {
  try {
    return sanitizeLevelTarget(JSON.parse(fs.readFileSync(file, 'utf-8')));
  } catch (_) {
    return { ...DEFAULT_LEVEL_TARGET };
  }
}

export function saveLevelTarget(file: string, target: LevelTarget): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Whole or not at all: written beside it, then put in its place.
  const next = `${file}.new`;
  fs.writeFileSync(next, JSON.stringify(sanitizeLevelTarget(target), null, 2));
  fs.renameSync(next, file);
}

/** A meter sample (u16, full scale 65535) as 0 to 1 over the meters' 60 dB. */
export function sampleToLevel(sample: number): number {
  if (!(sample > 0)) return 0;
  const db = 20 * Math.log10(Math.min(sample, 65535) / 65535);
  return Math.min(1, Math.max(0, (db + METER_DB) / METER_DB));
}

/** An OSC string: UTF-8, ended by a zero, filled up to a multiple of four. */
function oscString(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf-8');
  return Buffer.concat([bytes, Buffer.alloc(4 - (bytes.length % 4))]);
}

/** One channel's message. */
export function encodeLevel(channel: number, level: number, name: string): Buffer {
  const value = Buffer.alloc(4);
  value.writeFloatBE(level, 0);
  // One printable line: a name on the console may hold anything.
  const label = [...name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim()].slice(0, MAX_NAME).join('');
  return Buffer.concat([oscString(`/studiolive/line/${channel}`), oscString(',fs'), value, oscString(label)]);
}

/** `messages` in as many OSC bundles as they need, each at most MAX_DATAGRAM. */
export function bundle(messages: Buffer[]): Buffer[] {
  // "#bundle", and the time tag that means "now".
  const head = Buffer.concat([oscString('#bundle'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 1])]);
  const out: Buffer[] = [];
  let parts: Buffer[] = [];
  let size = head.length;
  for (const m of messages) {
    if (parts.length > 0 && size + 4 + m.length > MAX_DATAGRAM) {
      out.push(Buffer.concat([head, ...parts]));
      parts = [];
      size = head.length;
    }
    const length = Buffer.alloc(4);
    length.writeInt32BE(m.length, 0);
    parts.push(length, m);
    size += 4 + m.length;
  }
  if (parts.length > 0) out.push(Buffer.concat([head, ...parts]));
  return out;
}

export class LevelSender {
  private socket: Socket | null = null;
  private target: LevelTarget = { ...DEFAULT_LEVEL_TARGET };
  private lastSend = -Infinity;
  /** The loudest of each channel since the last send. */
  private peaks: number[] = [];
  private error: string | null = null;

  constructor(private readonly mixer: LevelMixer, private readonly now: () => number = Date.now) {}

  /** Send to `target` from now on; not enabled, nothing is sent. */
  setTarget(target: unknown): LevelStatus {
    this.target = sanitizeLevelTarget(target);
    this.error = null;
    this.peaks = [];
    if (!this.target.enabled) this.close();
    return this.status();
  }

  status(): LevelStatus {
    return { ...this.target, sending: this.target.enabled && this.now() - this.lastSend < 2000, error: this.error };
  }

  /** The console's input meters: one u16 a channel, before mute and fader. */
  onInputMeters(samples: ArrayLike<number>): void {
    if (!this.target.enabled || !this.mixer.isConnected()) return;
    const count = Math.min(samples.length, this.mixer.inputCount(), MAX_CHANNELS);
    for (let i = 0; i < count; i++) {
      this.peaks[i] = Math.max(this.peaks[i] ?? 0, samples[i] || 0);
    }
    const now = this.now();
    if (now - this.lastSend < LEVEL_INTERVAL_MS && now >= this.lastSend) return;

    const messages: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const ch = i + 1;
      const mute = this.mixer.getMute(ch);
      // Not known yet, the console still telling us: say nothing of it, which
      // the other side takes as "not heard", not as silent or loud.
      if (mute === null) continue;
      const fader = this.mixer.getFader(ch);
      const open = !mute && !(fader !== null && fader <= 0);
      messages.push(encodeLevel(ch, open ? sampleToLevel(this.peaks[i]) : 0, this.mixer.getName(ch) ?? `Ch ${ch}`));
    }
    this.peaks = [];
    if (messages.length === 0) return;
    this.lastSend = now;
    for (const packet of bundle(messages)) this.send(packet);
  }

  close(): void {
    if (!this.socket) return;
    try { this.socket.close(); } catch (_) { /* closed already */ }
    this.socket = null;
  }

  private send(packet: Buffer): void {
    try {
      if (!this.socket) {
        const socket = createSocket('udp4');
        socket.on('error', (err) => {
          this.error = err.message;
          if (this.socket === socket) this.close();
        });
        // Only sending: it never keeps the app from quitting.
        socket.unref();
        this.socket = socket;
      }
      this.socket.send(packet, this.target.port, this.target.host, (err) => {
        // Nobody listening there (yet) is not an error of ours to stop for.
        this.error = err ? err.message : null;
      });
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.close();
    }
  }
}
