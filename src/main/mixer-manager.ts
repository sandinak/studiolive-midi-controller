// Mixer Manager - Wraps the StudioLive API for easier control

import { SimpleClient as StudioLiveClient } from 'presonus-studiolive-api/simple';
import { Client, Discovery } from 'presonus-studiolive-api';
import type { ChannelSelector, ChannelSwitchName, DiscoveryType } from 'presonus-studiolive-api';
import { ChannelSwitch } from 'presonus-studiolive-api';
import { EventEmitter } from 'events';
import * as os from 'os';

export class MixerManager extends EventEmitter {
  private client: StudioLiveClient | null = null;
  // True only after `client.connect()` resolves — the TCP handshake completed.
  // Guards against isConnected() lying while a connect attempt is mid-flight
  // (long TCP timeout to an offline mixer) or after the remote side drops us.
  private handshakeComplete: boolean = false;
  // Which connect attempt is current. Four code paths call connect() — startup,
  // the discovery fallback, the renderer's IPC and the reconnect loop — and they
  // can overlap, because a connect takes seconds. Without this, a slow attempt
  // that eventually failed would run its teardown over whatever connection had
  // succeeded in the meantime: the client was nulled, isConnected() went false,
  // and the next reconnect destroyed the socket a backup was mid-transfer on.
  private connectGen: number = 0;
  private mixerIp: string | null = null;
  private mixerModel: string | null = null;
  private mixerDeviceName: string | null = null;
  private mixerSerial: string | null = null;
  private muteGroupPollInterval: NodeJS.Timeout | null = null;
  private lastMuteGroupStates: boolean[] = [false, false, false, false, false, false, false, false];
  // What we most recently *commanded* each mute group to — used by
  // toggleMuteGroup() so we always alternate. Reading state before toggling
  // proved unreliable on some mixer firmware (state-tree echo is missing or
  // delayed), which was making every click send "set on" and the group
  // appeared to "turn on but never off".
  private commandedMuteGroupStates: boolean[] = [false, false, false, false, false, false, false, false];
  private dcaLevelPollInterval: NodeJS.Timeout | null = null;
  private lastDcaLevels: (number | null)[] = [null, null, null, null, null, null, null, null];
  private hasDcaMappingsCallback: (() => boolean) | null = null;
  // Set true once a mute-group PV packet has been observed. The 200ms poll is
  // only a fallback for firmware that doesn't emit those packets; once we've
  // seen one we know PV works and the poll is pure redundancy, so it stops
  // itself. Reset on each connect (in startMuteGroupPolling).
  private pvMuteGroupSeen: boolean = false;
  // Time to let the state tree populate after the TCP handshake before we read
  // it back. Real mixers need ~500ms; tests override this to keep the suite
  // fast (51 connects would otherwise burn ~25s of real waiting).
  private stateSettleMs: number = 500;

  constructor() {
    super();
  }

  /**
   * Connect to the StudioLive mixer
   */
  async connect(ipAddress: string, model?: string, deviceName?: string, serial?: string): Promise<void> {
    const alreadyHere = this.isConnected() && this.mixerIp === ipAddress;
    if (process.env.SLMC_TRACE_CONNECT) {
      // eslint-disable-next-line no-console
      console.log(
        `[connect ${new Date().toISOString().slice(11, 23)}] ${ipAddress}`
        + ` ${alreadyHere ? 'SKIPPED (already connected)' : 'TEARING DOWN AND RECONNECTING'}\n`
        + (new Error().stack || '').split('\n').slice(2, 6).join('\n'),
      );
    }
    // Already here. Reconnecting to the console we are connected to costs a
    // teardown and gains nothing — and during a file transfer it is actively
    // destructive: `disconnect()` destroys the socket, so every download in
    // flight is left waiting on a connection that no longer exists until its
    // own timeout expires.
    //
    // Four separate paths call this — startup auto-connect, the discovery
    // fallback (which can land tens of seconds later), the renderer's
    // connect-mixer IPC, and the reconnect loop — and none of them coordinated.
    // Measured against a 16R: a discovery-driven connect arriving 25s into a
    // backup failed every remaining document.
    if (alreadyHere) {
      return;
    }

    if (this.client) {
      await this.disconnect();
    }

    this.handshakeComplete = false;
    const myGen = ++this.connectGen;
    // Our own client, so a superseded attempt closes its own socket rather than
    // whatever is current by the time it unwinds. Declared out here because the
    // catch block needs it too.
    let myClient: StudioLiveClient | null = null;

    try {
      // Constructor takes an object with host and port
      this.client = new StudioLiveClient({ host: ipAddress, port: 53000 });
      myClient = this.client;
      this.mixerIp = ipAddress;
      this.mixerModel = model || null;
      this.mixerDeviceName = deviceName || null;
      this.mixerSerial = serial || null;

      // Normalize a mute/solo/lr/link value into a boolean. The library's
      // value transformer usually converts the raw Buffer for us, but can
      // silently pass the Buffer through for byte patterns it doesn't
      // recognize — which then reaches the renderer as truthy-always.
      const normalizeBoolish = (value: any): boolean => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value > 0;
        if (value instanceof Buffer && value.length >= 4) return value.readFloatLE(0) > 0;
        return !!value;
      };

      // Set up event listeners
      this.client.on('level', (data) => {
        this.emit('level', data);
      });

      this.client.on('mute', (data) => {
        this.emit('mute', { ...data, status: normalizeBoolish(data?.status) });
      });

      this.client.on('solo', (data) => {
        this.emit('solo', { ...data, status: normalizeBoolish(data?.status) });
      });

      // Listen for PV/PS/PC packets to detect property changes from the mixer
      // (e.g. color, name, icon, mute changes made in Universal Control)
      const pvHandler = (data: any) => {
        if (!data || !data.name) return;
        const path = String(data.name); // e.g. "line/ch1/color"

        // Mute-group state changes — handle directly from PV instead of
        // relying on the 200ms poll, which depends on a sometimes-unreliable
        // `state.get('mutegroup.mutegroupN')`. Path format: `mutegroup/mutegroupN`.
        const mgMatch = path.match(/^mutegroup\/mutegroup(\d+)$/);
        if (mgMatch) {
          const groupNum = parseInt(mgMatch[1], 10);
          if (groupNum >= 1 && groupNum <= 8) {
            // PV mute-group packets work on this mixer — the fallback poll can
            // stop next tick (see startMuteGroupPolling).
            this.pvMuteGroupSeen = true;
            const state = normalizeBoolish(data.value);
            // Keep our caches in sync so the poll doesn't fire a duplicate emit.
            this.lastMuteGroupStates[groupNum - 1] = state;
            this.commandedMuteGroupStates[groupNum - 1] = state;
            this.emit('propertyChange', {
              path: `mutegroup/mutegroup${groupNum}`,
              value: state ? 1.0 : 0.0,
            });
          }
          return;
        }

        const match = path.match(/^(\w+)\/ch(\d+)\/(\w+)$/);
        if (!match) return;
        const [, rawType, chStr, prop] = match;
        const channelType = rawType.toUpperCase();
        const channel = parseInt(chStr, 10);
        let value = data.value;

        // Defensive: boolean properties must arrive as booleans at the renderer,
        // otherwise a pass-through Buffer reads as always-truthy.
        if (prop === 'mute' || prop === 'solo' || prop === 'lr' || prop === 'link') {
          value = normalizeBoolish(value);
        }

        // Map known property names to our event types
        const propMap: Record<string, string> = {
          color: 'color', username: 'name', mute: 'mute',
          solo: 'solo', icon: 'icon', lr: 'lr',
          inputsrc: 'inputsrc', link: 'link',
          // Pan has no UI consumer yet (the renderer ignores unknown types);
          // control surfaces use it to keep their V-Pot rings in step.
          pan: 'pan', stereopan: 'pan',
        };
        const type = propMap[prop];
        if (type) {
          this.emit('propertyChange', { channel: { type: channelType, channel }, type, value, path });
        }
      };
      (this.client as any).on('PV', pvHandler);
      (this.client as any).on('PS', pvHandler);
      (this.client as any).on('PC', pvHandler);

      // Event is 'closed' not 'close'.
      // When the remote side drops the TCP connection (mixer powered off,
      // network loss), tear down our state so isConnected() returns false and
      // the reconnect loop can take over. `disconnect()` nulls `this.client`
      // before calling close(), so the early-return prevents a double emit.
      this.client.on('closed', () => {
        if (!this.client) return;
        this.handshakeComplete = false;
        this.stopMuteGroupPolling();
        this.stopDCALevelPolling();
        const ip = this.mixerIp;
        this.client = null;
        this.mixerIp = null;
        this.mixerModel = null;
        this.mixerDeviceName = null;
        this.mixerSerial = null;
        this.emit('disconnected', ip);
      });

      // Listen for connected event to know when state is ready
      this.client.on('connected', () => {
        // Wait a moment for state to fully populate, then emit state-ready event
        setTimeout(() => {
          if ((this.client as any).state) {
            const testName = (this.client as any).state.get('line.ch1.username');
            const testVolume = (this.client as any).state.get('line.ch1.volume');

            // If state has data, update mixer info from state and emit state-ready event
            if (testName || testVolume !== null) {
              // Try to get device name and model from mixer state
              try {
                // Try multiple possible paths for device name
                let deviceName = (this.client as any).state.get('device.name');
                if (!deviceName) {
                  deviceName = (this.client as any).state.get('global.name');
                }
                if (!deviceName) {
                  deviceName = (this.client as any).state.get('global.devicename');
                }

                const model = (this.client as any).state.get('device.model');

                if (deviceName && !this.mixerDeviceName) {
                  this.mixerDeviceName = deviceName;
                }
                if (model && !this.mixerModel) {
                  this.mixerModel = model;
                }
              } catch (error) {
                // Ignore errors reading device info
              }

              this.emit('state-ready');
            }
          }
        }, 1000);
      });

      await this.client.connect();
      // TCP handshake completed — isConnected() may now report true.
      this.handshakeComplete = true;

      // Subscribe to real-time audio meter data in background — must NOT block connect
      const clientRef = this.client;
      (clientRef as any).meterSubscribe()
        .then(() => {
          clientRef.on('meter' as any, (data: any) => {
            this.emit('meter', data);
          });
        })
        .catch((_e: any) => { /* Non-fatal: meters unavailable */ });

      // Give the state a moment to populate
      await new Promise(resolve => setTimeout(resolve, this.stateSettleMs));

      // Test if we can read state
      const testName = (this.client as any).state?.get('line.ch1.username');
      const testVolume = (this.client as any).state?.get('line.ch1.volume');

      // Log channel counts from the API for diagnostics
      const counts = (this.client as any).channelCounts;

      if (myGen !== this.connectGen) {
        // A newer connect took over while we were handshaking. Close our own
        // socket and leave the current connection untouched.
        try { (myClient as any)?.removeAllListeners?.(); } catch (_e) {}
        try { await myClient?.close(); } catch (_e) {}
        return;
      }

      // Start polling mute group states to detect changes from the mixer
      this.startMuteGroupPolling();

      // Start polling DCA fader levels (not included in MS/FaderPosition packets)
      this.startDCALevelPolling();

      this.emit('connected', ipAddress);
    } catch (error) {
      // Connection failed after `this.client` was assigned — tear down the
      // partial client so isConnected() reports false and the reconnect loop
      // can keep trying. Without this, the UI shows a green dot for a mixer
      // that never actually handshook, and the reconnect guard stays latched.
      try { (myClient as any)?.removeAllListeners?.(); } catch (_e) {}
      try { await myClient?.close(); } catch (_e) {}

      if (myGen === this.connectGen) {
        this.handshakeComplete = false;
        if (this.client === myClient) {
          this.stopMuteGroupPolling();
          this.stopDCALevelPolling();
          this.client = null;
        }
        this.mixerIp = null;
        this.mixerModel = null;
        this.mixerDeviceName = null;
        this.mixerSerial = null;
      }
      this.emit('error', error);
      throw new Error(`Failed to connect to mixer: ${error}`);
    }
  }

  /**
   * Disconnect from the mixer
   */
  async disconnect(): Promise<void> {
    if (process.env.SLMC_TRACE_CONNECT) {
      // eslint-disable-next-line no-console
      console.log(
        `[disconnect ${new Date().toISOString().slice(11, 23)}]\n`
        + (new Error().stack || '').split('\n').slice(2, 7).join('\n'),
      );
    }
    if (this.client) {
      // Stop polling
      this.stopMuteGroupPolling();
      this.stopDCALevelPolling();

      // Unsubscribe from meter data before closing
      try { (this.client as any).meterUnsubscribe(); } catch (_e) {}

      // Null `this.client` BEFORE close() so the 'closed' event handler
      // bails early and we don't double-emit 'disconnected'.
      const client = this.client;
      this.client = null;
      this.handshakeComplete = false;
      // Method is 'close' not 'disconnect'
      await client.close();
      const ip = this.mixerIp;
      this.mixerIp = null;
      this.mixerModel = null;
      this.mixerDeviceName = null;
      this.mixerSerial = null;
      this.emit('disconnected', ip);
    }
  }

  /**
   * Set channel volume (0-100 linear scale)
   */
  setVolume(channel: ChannelSelector, value: number): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }

    // setChannelVolumeLinear is async - must catch the promise rejection
    this.client.setChannelVolumeLinear(channel, value).catch((error: Error) => {
      const channelStr = 'type' in channel ? `${channel.type}/${channel.channel}` : JSON.stringify(channel);
      const counts = (this.client as any)?.channelCounts;
      // Silently ignore volume errors — will retry on next MIDI message
    });
  }

  /**
   * Read a per-channel switch (phantom, polarity, mono, or a processor in/out).
   *
   * Mirrors getChannelMute's contract: null when the mixer has not reported
   * the parameter, so the renderer can tell "off" apart from "unknown" and
   * grey the control rather than showing a confident wrong state.
   */
  getChannelSwitch(type: string, channel: number, name: ChannelSwitchName): boolean | null {
    if (!this.client) {
      return null;
    }
    try {
      return this.client.getSwitch({ type: type.toUpperCase(), channel } as ChannelSelector, name);
    } catch (error) {
      return null;
    }
  }

  /** Read every switch for a channel in one pass, for the channel menu. */
  getChannelSwitches(type: string, channel: number): Record<string, boolean | null> {
    const out: Record<string, boolean | null> = {};
    for (const name of Object.keys(ChannelSwitch) as ChannelSwitchName[]) {
      out[name] = this.getChannelSwitch(type, channel, name);
    }
    return out;
  }

  /**
   * Set a per-channel switch.
   *
   * The console confirms the change with a ParamValue packet about 150ms
   * later; the API seeds its cache on write so a read in that window still
   * reports the new value.
   */
  setChannelSwitch(type: string, channel: number, name: ChannelSwitchName, state: boolean): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.setSwitch({ type: type.toUpperCase(), channel } as ChannelSelector, name, state);
  }

  /**
   * Read preamp gain in decibels, or null when the mixer has not reported it.
   *
   * The wire value is a fraction of the console's own gain range (0-60 dB on
   * the StudioLive III), which the API converts using the range the console
   * publishes rather than a hard-coded one.
   */
  getPreampGain(type: string, channel: number): number | null {
    if (!this.client) {
      return null;
    }
    try {
      return this.client.getPreampGain({ type: type.toUpperCase(), channel } as ChannelSelector);
    } catch (error) {
      return null;
    }
  }

  /** The console's gain range for a channel, for labelling the UI control. */
  getPreampGainRange(type: string, channel: number): { min: number; max: number } {
    const fallback = { min: 0, max: 60 };
    if (!this.client) return fallback;
    try {
      const range = this.client.getParameterRange(
        `${type.toLowerCase()}/ch${channel}/preampgain`
      );
      if (!range || typeof range.min !== 'number' || typeof range.max !== 'number') return fallback;
      return { min: range.min, max: range.max };
    } catch (error) {
      return fallback;
    }
  }

  /** Set preamp gain in decibels. The API clamps to the console's range. */
  setPreampGain(type: string, channel: number, decibels: number): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.setPreampGain({ type: type.toUpperCase(), channel } as ChannelSelector, decibels);
  }

  /**
   * The console's own channel preset library.
   *
   * Names come back as `NN.Title.Category.channel`, where Category is an
   * instrument family the console assigns — Drum, Guit, Vocal, Keys, Perc,
   * Brass, Wind. That category is what lets the UI put the presets matching a
   * channel's instrument at the top of the list.
   */
  async getChannelPresets(): Promise<{ name: string; title: string; category: string }[]> {
    if (!this.client) return [];
    try {
      const presets = await this.client.getChannelPresets();
      return (presets || []).map((p: any) => {
        const parts = String(p.name).split('.');
        return {
          name: p.name,
          title: p.title,
          // `NN.Title.Category.channel` — the category sits second from the
          // end. Anything not matching that shape gets an empty category and
          // simply never matches a channel's instrument.
          category: parts.length >= 4 ? parts[parts.length - 2] : '',
        };
      });
    } catch (error) {
      return [];
    }
  }

  /**
   * Recall a console channel preset onto a channel.
   *
   * This overwrites the channel's processing — EQ, compressor, gate, limiter
   * and the high-pass filter. Verified against a 16R across four presets:
   * preamp gain, phantom power and polarity are left untouched. It still
   * confirms first and is refused in Run mode, because there is no undo.
   */
  async recallChannelPreset(type: string, channel: number, presetFile: string): Promise<void> {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    await this.client.recallChannelStrip(
      { type: type.toUpperCase(), channel } as ChannelSelector,
      presetFile
    );
  }

  /**
   * Toggle mute on a channel
   */
  toggleMute(channel: ChannelSelector): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.toggleMute(channel);
  }

  /**
   * Set mute state
   */
  setMute(channel: ChannelSelector, muted: boolean): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.setMute(channel, muted);
  }

  /**
   * Toggle solo on a channel
   */
  toggleSolo(channel: ChannelSelector): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.toggleSolo(channel);
  }

  /**
   * Set solo state
   */
  setSolo(channel: ChannelSelector, soloed: boolean): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.setSolo(channel, soloed);
  }

  /**
   * Set pan (-100 to 100, where 0 is center)
   */
  setPan(channel: ChannelSelector, value: number): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    this.client.setPan(channel, value);
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.client !== null && this.handshakeComplete;
  }

  /**
   * Get current mixer IP
   */
  getMixerIp(): string | null {
    return this.mixerIp;
  }

  /**
   * Get current mixer model name
   */
  getMixerModel(): string | null {
    return this.mixerModel;
  }

  /**
   * Get current mixer device name (user-assigned name)
   */
  getMixerDeviceName(): string | null {
    return this.mixerDeviceName;
  }

  /**
   * Get current mixer serial number
   */
  getMixerSerial(): string | null {
    return this.mixerSerial;
  }

  /**
   * Get current mixer name (for backward compatibility)
   * Returns device name if available, otherwise model
   */
  getMixerName(): string | null {
    return this.mixerDeviceName || this.mixerModel;
  }

  /**
   * DEPRECATED: Old getMixerName implementation
   * First tries to get from mixer state, falls back to stored name
   */
  getMixerNameFromState(): string | null {
    // Try to get the device name from the mixer state
    if (this.client && (this.client as any).state) {
      try {
        const deviceName = (this.client as any).state.get('device.name');
        if (deviceName && typeof deviceName === 'string') {
          return deviceName;
        }
      } catch (error) {
        // Ignore error, fall back to stored name
      }
    }
    // Fall back to stored device name or model
    return this.mixerDeviceName || this.mixerModel;
  }

  /**
   * Discover mixers on the network
   * @param timeout Discovery timeout in milliseconds (default: 10000ms)
   * @returns Array of discovered devices
   */
  static async discover(timeout = 10000): Promise<DiscoveryType[]> {
    const devices = await Client.discover(timeout);
    return devices;
  }

  /**
   * Discover mixers with a per-device callback fired as each is found.
   * Returns all discovered devices once the timeout expires.
   */
  static async discoverProgressive(timeout = 10000, onDevice: (device: DiscoveryType) => void): Promise<DiscoveryType[]> {
    const discovery = new Discovery();
    const collected: DiscoveryType[] = [];
    const seen = new Set<string>();

    /** Return the set of IPv4 addresses assigned to local interfaces. */
    const getLocalIps = (): Set<string> => {
      const ips = new Set<string>();
      for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const iface of ifaces ?? []) {
          if (iface.family === 'IPv4') ips.add(iface.address);
        }
      }
      return ips;
    };

    discovery.on('discover', (device: DiscoveryType) => {
      // Refresh local IPs on every packet — they can change while scanning.
      // Discard any packet whose source IP matches a local interface; this
      // prevents the app from discovering its own machine.
      const localIps = getLocalIps();
      if (localIps.has(device.ip)) return;

      const key = device.serial || device.ip;
      if (!seen.has(key)) {
        seen.add(key);
        collected.push(device);
        onDevice(device);
      }
    });

    await discovery.start(timeout);
    return collected;
  }

  /**
   * Get channel name from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Channel name or null if not available
   */
  getChannelName(type: string, channel: number): string | null {
    if (!this.client) {
      return null;
    }
    try {
      // Map DCA to filtergroup (where manual DCA group names are stored)
      // Note: autofiltergroup contains auto-generated groups based on icons (~Drums, ~Guitars, etc.)
      let statePath = type.toLowerCase();
      let propertyName = 'username';

      if (statePath === 'dca') {
        statePath = 'filtergroup';
        // filtergroup uses 'name' property (not 'username')
        propertyName = 'name';
      } else if (statePath === 'autofilter') {
        statePath = 'autofiltergroup';
        // autofiltergroup uses 'name' property (not 'username')
        propertyName = 'name';
      }

      // Access state: line.ch1.username, aux.ch1.username, filtergroup.ch1.name, etc.
      const path = `${statePath}.ch${channel}.${propertyName}`;

      let name = (this.client as any).state?.get(path);

      // Strip channel number prefix if present (e.g., "1:Piano" -> "Piano")
      if (name && typeof name === 'string') {
        const match = name.match(/^\d+:(.+)$/);
        if (match) {
          name = match[1];
        }
        // Remove the ~ prefix from DCA group names
        if (type.toLowerCase() === 'dca' && name.startsWith('~')) {
          name = name.substring(1);
        }
      }

      const result = name || `Ch ${channel}`;

      return result;
    } catch (error) {
      return `Ch ${channel}`;
    }
  }

  /**
   * Get all channel names for a given type
   * @param type Channel type (default: 'line')
   * @param count Number of channels to fetch (default: 16)
   * @returns Array of channel info with channel number and name
   */
  /** Nesting depth of active quiet periods. */
  private quietDepth = 0;

  /**
   * Whether the console should be left alone right now.
   *
   * Read by the meter forwarding in the main process, which otherwise pushes an
   * IPC message to the renderer about sixty times a second.
   */
  isQuiet(): boolean {
    return this.quietDepth > 0;
  }

  /**
   * Run `fn` with the app's routine console chatter suspended.
   *
   * A document transfer moves tens of megabytes across the same connection the
   * UI uses for level meters, DCA polling at 100 ms and mute-group polling at
   * 200 ms. Those exist to keep faders looking live, which is worth nothing
   * during a backup and actively harmful: a 35-second transfer that completes
   * in plain Node stalls after one document inside the running app, with the
   * main process event loop blocked hard enough that its own timers stop firing
   * (see docs/config-backup-restore-plan.md §12).
   *
   * Nested, so a restore that internally takes a backup does not have the quiet
   * period ended underneath it by the inner call.
   *
   * The pollers are stopped rather than made to skip work, because the cost is
   * the traffic and the IPC, not the loop body.
   */
  async withQuietConsole<T>(fn: () => Promise<T>): Promise<T> {
    this.quietDepth++;
    if (this.quietDepth === 1) {
      this.stopMuteGroupPolling();
      this.stopDCALevelPolling();
    }
    try {
      return await fn();
    } finally {
      this.quietDepth--;
      if (this.quietDepth === 0 && this.client) {
        // Only restart what this connection had running; a disconnect during
        // the transfer leaves `client` null and nothing to restart.
        this.startMuteGroupPolling();
        this.startDCALevelPolling();
      }
    }
  }

  /**
   * The connected client, narrowed to the document-transfer calls.
   *
   * Backup and restore need `List`, `ZRtr`, `ZStr` and `Dele`, which live on the
   * protocol client rather than on this wrapper — there is no per-parameter
   * translation to do, so wrapping each one would add a layer that only forwards.
   * Narrowing the type keeps the rest of the client out of reach of callers who
   * only mean to transfer documents.
   *
   * Returns null when no console is connected.
   */
  getDocumentClient(): {
    sendFileRequest(verb: string, path: string, options?: { timeout?: number }): Promise<Buffer>;
    downloadDocument(path: string, options?: { timeout?: number }): Promise<Buffer>;
    uploadDocument(path: string, ubjson: Buffer, options?: { timeout?: number }): Promise<unknown>;
    deleteDocument(path: string, options?: { timeout?: number }): Promise<Buffer>;
  } | null {
    if (!this.client) return null;
    const client = this.client as unknown as Record<string, unknown>;
    // A console reached through an older build of the protocol library will not
    // have these; saying so beats a TypeError three frames deeper.
    for (const method of ['sendFileRequest', 'downloadDocument', 'uploadDocument']) {
      if (typeof client[method] !== 'function') return null;
    }
    return this.client as never;
  }

  /**
   * Get channel counts from the connected mixer
   */
  getChannelCounts(): Record<string, number> | null {
    if (!this.client) return null;
    return (this.client as any).channelCounts || null;
  }

  getAllChannelNames(type: string = 'line', count: number = 16): { channel: number; name: string }[] {
    const names = [];
    for (let i = 1; i <= count; i++) {
      const name = this.getChannelName(type, i) || `Ch ${i}`;
      names.push({
        channel: i,
        name: name
      });
    }
    return names;
  }

  /**
   * Get current level of a channel (0-100)
   */
  getLevel(channel: ChannelSelector): number | null {
    if (!this.client) {
      return null;
    }
    try {
      return this.client.getLevel(channel);
    } catch (error) {
      return null;
    }
  }

  /**
   * Fader position 0-100 for any channel type, DCAs included. The client's
   * getLevel reports DCA (filtergroup) faders as 0-1 floats; everything else
   * is already 0-100.
   */
  getFaderLevel(channel: ChannelSelector): number | null {
    const raw = this.getLevel(channel);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    return channel.type === ('DCA' as any) ? this.normalizeDcaLevel(raw) : Math.min(100, Math.max(0, raw));
  }

  /**
   * Channel pan 0-100 (50 = centre) from mixer state, or null when unknown.
   * For a stereo-linked channel this is the stereo width, as setPan sets.
   * The console stores it as a 0-1 float; a value already above 1 is taken
   * as 0-100.
   */
  getChannelPan(type: string, channel: number): number | null {
    if (!this.client) return null;
    try {
      const state = (this.client as any).state;
      const base = `${type.toLowerCase()}.ch${channel}`;
      // A stereo-linked channel's "pan" is its width, kept in stereopan: that
      // is what setPan writes for it, while plain pan sits unused at 0.5.
      const linked = this.getChannelLink(type, channel) === true;
      let pan = state?.get(`${base}.${linked ? 'stereopan' : 'pan'}`);
      if (pan instanceof Buffer && pan.length >= 4) pan = pan.readFloatLE(0);
      if (typeof pan !== 'number' || !Number.isFinite(pan)) return null;
      return pan <= 1 ? pan * 100 : Math.min(100, pan);
    } catch {
      return null;
    }
  }

  /**
   * Get channel color from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Channel color (hex string) or null if not available
   */
  getChannelColor(type: string, channel: number): string | null {
    if (!this.client) {
      return null;
    }
    try {
      const path = `${type.toLowerCase()}.ch${channel}.color`;
      const color = (this.client as any).state?.get(path);

      // If color is a number (RGB), convert to hex
      if (typeof color === 'number') {
        const hex = '#' + color.toString(16).padStart(6, '0');
        return hex;
      }

      // Only return if it's a valid string, otherwise return null
      if (typeof color === 'string' && color.length > 0) {
        return color;
      }

      return null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get channel mute state from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Mute state (true/false) or null if not available
   */
  getChannelMute(type: string, channel: number): boolean | null {
    if (!this.client) {
      return null;
    }
    try {
      const path = `${type.toLowerCase()}.ch${channel}.mute`;
      let mute = (this.client as any).state?.get(path);

      if (mute === null || mute === undefined) {
        return null;
      }

      // Handle Buffer values (convert to float first)
      if (mute instanceof Buffer) {
        mute = mute.readFloatLE(0);
      }

      const result = mute > 0;
      return result;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get channel solo state from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Solo state (true/false) or null if not available
   */
  getChannelSolo(type: string, channel: number): boolean | null {
    if (!this.client) {
      return null;
    }
    try {
      const path = `${type.toLowerCase()}.ch${channel}.solo`;
      let solo = (this.client as any).state?.get(path);

      if (solo === null || solo === undefined) {
        return null;
      }

      // Handle Buffer values (convert to float first)
      if (solo instanceof Buffer) {
        solo = solo.readFloatLE(0);
      }

      return solo > 0;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get channel icon from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Channel icon ID or null if not available
   */
  getChannelIcon(type: string, channel: number): string | null {
    if (!this.client) {
      return null;
    }
    try {
      const path = `${type.toLowerCase()}.ch${channel}.iconid`;
      const iconId = (this.client as any).state?.get(path);
      return iconId || null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get all channel icons for a given type
   * @param type Channel type (default: 'line')
   * @param count Number of channels to fetch (default: 16)
   * @returns Array of channel info with channel number and icon ID
   */
  getAllChannelIcons(type: string = 'line', count: number = 16): { channel: number; icon: string | null }[] {
    const icons = [];
    for (let i = 1; i <= count; i++) {
      const icon = this.getChannelIcon(type, i);
      icons.push({
        channel: i,
        icon: icon
      });
    }
    return icons;
  }

  /**
   * Get channel stereo link status from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Link status (true/false) or null if not available
   */
  getChannelLink(type: string, channel: number): boolean | null {
    if (!this.client) {
      return null;
    }

    // Only LINE channels support stereo linking
    if (type.toUpperCase() !== 'LINE') {
      return false;
    }

    try {
      const path = `${type.toLowerCase()}.ch${channel}.link`;
      let link = (this.client as any).state?.get(path);

      if (link === null || link === undefined) {
        return null;
      }

      // Handle Buffer values (convert to float first)
      if (link instanceof Buffer) {
        link = link.readFloatLE(0);
      }

      // Link is true if value > 0
      return link > 0;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get channel main assign state from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Main assign state (true/false) or null if not available
   */
  getChannelMainAssign(type: string, channel: number): boolean | null {
    if (!this.client) {
      return null;
    }
    try {
      const path = `${type.toLowerCase()}.ch${channel}.lr`;
      let lr = (this.client as any).state?.get(path);

      if (lr === null || lr === undefined) {
        return null;
      }

      // Handle Buffer values (convert to float first). Boolean(Buffer) is
      // always true, so without this a pass-through Buffer reads as
      // always-assigned — see getChannelMute/Solo/Link for the same guard.
      if (lr instanceof Buffer) {
        lr = lr.readFloatLE(0);
      }

      return lr > 0;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get channel input source from mixer state
   * @param type Channel type (e.g., 'line', 'aux', 'fxreturn')
   * @param channel Channel number (1-based)
   * @returns Input source number (0-3) or null if not available
   * Note: The mixer returns a float value (0.0, 0.333, 0.667, 1.0) which maps to:
   * 0.0 = Analog (0), 0.333 = Network (1), 0.667 = USB (2), 1.0 = SD Card (3)
   */
  getChannelInputSource(type: string, channel: number): number | null {
    if (!this.client) {
      return null;
    }
    try {
      const path = `${type.toLowerCase()}.ch${channel}.inputsrc`;
      const inputsrc = (this.client as any).state?.get(path);

      if (inputsrc === null || inputsrc === undefined) {
        return null;
      }

      // Convert float value (0.0 to 1.0) to discrete input source number (0-3)
      // Based on actual mixer output:
      // 0.0 = Analog, 0.333 = Network, 0.667 = USB, 1.0 = SD Card
      const floatValue = Number(inputsrc);
      let discreteValue: number;

      if (floatValue < 0.2) {
        discreteValue = 0; // Analog (0.0)
      } else if (floatValue < 0.5) {
        discreteValue = 1; // Network (0.333)
      } else if (floatValue < 0.85) {
        discreteValue = 2; // USB (0.667)
      } else {
        discreteValue = 3; // SD Card (1.0)
      }

      return discreteValue;
    } catch (error) {
      return null;
    }
  }

  /**
   * Set channel input source on the mixer
   * @param type Channel type (e.g., 'line', 'fxreturn')
   * @param channel Channel number (1-based)
   * @param source Input source number: 0=Analog, 1=Network, 2=USB, 3=SD Card
   */
  setChannelInputSource(type: string, channel: number, source: number): void {
    if (!this.client) {
      throw new Error('Not connected to mixer');
    }
    if (source < 0 || source > 3) {
      throw new Error(`Invalid input source: ${source}`);
    }

    const floatValues = [0.0, 0.333333, 0.666667, 1.0];
    const value = floatValues[source];
    const path = `${type.toLowerCase()}.ch${channel}.inputsrc`;

    const toFloat = (v: number) => {
      const buffer = Buffer.allocUnsafe(4);
      buffer.writeFloatLE(v, 0);
      return buffer;
    };

    (this.client as any)._sendPacket(
      'PV',
      Buffer.concat([Buffer.from(`${path}\x00\x00\x00`), toFloat(value)])
    );

    // Update local state immediately
    (this.client as any).state?.set(path, value);
  }

  /**
   * Get all channel input sources for a given type
   * @param type Channel type (default: 'line')
   * @param count Number of channels to fetch (default: 16)
   * @returns Array of channel info with channel number and input source
   */
  getAllChannelInputSources(type: string = 'line', count: number = 16): { channel: number; inputsrc: number | null }[] {
    const sources = [];
    for (let i = 1; i <= count; i++) {
      const inputsrc = this.getChannelInputSource(type, i);
      sources.push({
        channel: i,
        inputsrc: inputsrc
      });
    }
    return sources;
  }

  /**
   * Get LINE channels assigned to a DCA group (manual filter group)
   * @param dcaChannel DCA group number (1-8)
   * @returns Array of LINE channel numbers assigned to this DCA group
   */
  getDCAGroupAssignments(dcaChannel: number): number[] {
    if (!this.client) {
      return [];
    }

    try {
      const assignments: number[] = [];

      // Check each LINE channel (1-64) to see if it's assigned to this DCA
      // The filtergroup.ch{N}.line{M} property indicates if LINE channel M is assigned to DCA N
      for (let lineChannel = 1; lineChannel <= 64; lineChannel++) {
        const path = `filtergroup.ch${dcaChannel}.line${lineChannel}`;
        const assigned = (this.client as any).state?.get(path);

        // If the value is truthy (1, true, etc.), the channel is assigned
        if (assigned) {
          assignments.push(lineChannel);
        }
      }

      return assignments;
    } catch (error) {
      return [];
    }
  }

  /**
   * Get LINE channels assigned to an auto-filter group (icon-based group)
   * @param autoGroupChannel Auto-filter group number (1-8)
   * @returns Array of LINE channel numbers assigned to this auto-filter group
   */
  getAutoFilterGroupAssignments(autoGroupChannel: number): number[] {
    if (!this.client) {
      return [];
    }

    try {
      const assignments: number[] = [];

      // Check each LINE channel (1-64) to see if it's assigned to this auto-filter group
      // The autofiltergroup.ch{N}.line{M} property indicates if LINE channel M is assigned to auto-group N
      for (let lineChannel = 1; lineChannel <= 64; lineChannel++) {
        const path = `autofiltergroup.ch${autoGroupChannel}.line${lineChannel}`;
        const assigned = (this.client as any).state?.get(path);

        // If the value is truthy (1, true, etc.), the channel is assigned
        if (assigned) {
          assignments.push(lineChannel);
        }
      }

      return assignments;
    } catch (error) {
      return [];
    }
  }

  /**
   * Get all auto-filter group names
   * @param count Number of auto-filter groups to fetch (default: 8)
   * @returns Array of auto-filter group info with channel number and name
   */
  getAllAutoFilterGroupNames(count: number = 8): { channel: number; name: string }[] {
    const names = [];
    for (let i = 1; i <= count; i++) {
      // Auto-filter groups use 'name' property in autofiltergroup
      let name = this.getChannelName('autofilter', i);

      // Remove the ~ prefix from auto-filter group names
      if (name && name.startsWith('~')) {
        name = name.substring(1);
      }

      names.push({
        channel: i,
        name: name || `Auto ${i}`
      });
    }
    return names;
  }

  /**
   * Get mute group state
   * @param groupNum Mute group number (1-8)
   * @returns Mute group state (true if active, false if inactive)
   */
  getMuteGroupState(groupNum: number): boolean {
    if (!this.client || groupNum < 1 || groupNum > 8) {
      return false;
    }
    try {
      // State map uses dot-separated paths
      const path = `mutegroup.mutegroup${groupNum}`;
      let state = (this.client as any).state?.get(path);

      // State can be either a number or a Buffer
      // If it's a Buffer, read it as a float
      if (state instanceof Buffer) {
        state = state.readFloatLE(0);
      }

      // State is a float: 1.0 = active, 0.0 = inactive
      return state > 0;
    } catch (error) {
      return false;
    }
  }

  /**
   * Set mute group state
   * @param groupNum Mute group number (1-8)
   * @param active True to activate mute group, false to deactivate
   */
  setMuteGroupState(groupNum: number, active: boolean): void {
    if (!this.client || groupNum < 1 || groupNum > 8) {
      throw new Error('Invalid mute group number or not connected');
    }
    try {
      const path = `mutegroup/mutegroup${groupNum}`;
      const value = active ? 1.0 : 0.0;

      // Use the same pattern as setMute() - send packet directly to mixer
      const MessageCode = { ParamValue: 'PV' };
      const toFloat = (v: number) => {
        const buffer = Buffer.allocUnsafe(4);
        buffer.writeFloatLE(v, 0);
        return buffer;
      };

      (this.client as any)._sendPacket(
        MessageCode.ParamValue,
        Buffer.concat([Buffer.from(`${path}\x00\x00\x00`), toFloat(value)])
      );

      // Also update local state so getMuteGroupState() returns the correct value immediately
      (this.client as any).state?.set(path, value);
    } catch (error) {
      throw new Error(`Failed to set mute group ${groupNum} state: ${error}`);
    }
  }

  /**
   * Toggle mute group state.
   * Flips our locally-tracked "commanded" state rather than re-reading the
   * mixer's state, because that state path is sometimes null/stale on real
   * mixers — which would make every call decide "set on" and the group
   * never turns off. Polling syncs `commandedMuteGroupStates` when the
   * mixer itself reports a change (external source of truth).
   */
  toggleMuteGroup(groupNum: number): void {
    if (groupNum < 1 || groupNum > 8) return;
    const next = !this.commandedMuteGroupStates[groupNum - 1];
    this.setMuteGroupState(groupNum, next);
    this.commandedMuteGroupStates[groupNum - 1] = next;
    this.lastMuteGroupStates[groupNum - 1] = next;
  }

  /**
   * Get mute group custom name
   * @param groupNum Mute group number (1-8)
   * @returns Custom name or default name
   */
  getMuteGroupName(groupNum: number): string {
    if (!this.client || groupNum < 1 || groupNum > 8) {
      return `M${groupNum}`;
    }
    try {
      const path = `mutegroup.mutegroup${groupNum}username`;
      const name = (this.client as any).state?.get(path);
      return name && name.trim() !== '' ? name : `M${groupNum}`;
    } catch (error) {
      return `M${groupNum}`;
    }
  }

  /**
   * Get all mute group names
   * @returns Array of mute group info with group number and name
   */
  getAllMuteGroupNames(): { group: number; name: string; active: boolean }[] {
    const groups = [];
    for (let i = 1; i <= 8; i++) {
      groups.push({
        group: i,
        name: this.getMuteGroupName(i),
        active: this.getMuteGroupState(i)
      });
    }
    return groups;
  }

  /**
   * Get which channels are assigned to a mute group
   * @param groupNum Mute group number (1-8)
   * @returns Array of channel assignments { type: string, channel: number }
   */
  getMuteGroupAssignments(groupNum: number): Array<{ type: string; channel: number }> {
    if (!this.client || groupNum < 1 || groupNum > 8) {
      return [];
    }

    try {
      const state = (this.client as any).state;

      // Get the mutes property - it's a bit string where each '1' indicates a channel is assigned
      const path = `mutegroup.mutegroup${groupNum}mutes`;
      const mutesValue = state?.get(path);

      if (!mutesValue || typeof mutesValue !== 'string') {
        return [];
      }

      // Parse the bit string to extract channel assignments
      // The string is a series of 0s and 1s, where each position represents a LINE channel
      // Position 0 = LINE 1, Position 1 = LINE 2, etc.
      const assignments: Array<{ type: string; channel: number }> = [];

      for (let i = 0; i < mutesValue.length; i++) {
        if (mutesValue[i] === '1') {
          // Channel numbers are 1-based, so add 1 to the index
          assignments.push({ type: 'LINE', channel: i + 1 });
        }
      }

      return assignments;
    } catch (error) {
      return [];
    }
  }

  /**
   * Start polling mute group states to detect changes from the mixer
   * Since the Client library doesn't emit events for mute group changes,
   * we need to poll the state periodically
   */
  private startMuteGroupPolling(): void {
    this.stopMuteGroupPolling();

    // Fresh connection — re-arm the fallback until this mixer proves it emits
    // PV mute-group packets.
    this.pvMuteGroupSeen = false;

    // Initialize last + commanded states from whatever the mixer reports now.
    for (let groupNum = 1; groupNum <= 8; groupNum++) {
      const s = this.getMuteGroupState(groupNum);
      this.lastMuteGroupStates[groupNum - 1] = s;
      this.commandedMuteGroupStates[groupNum - 1] = s;
    }

    // Poll every 200ms (5 times per second)
    this.muteGroupPollInterval = setInterval(() => {
      if (!this.client) {
        this.stopMuteGroupPolling();
        return;
      }

      // PV packets are handling mute-group changes directly — the poll is
      // redundant, so shut it down and let PV be the sole source of truth.
      if (this.pvMuteGroupSeen) {
        this.stopMuteGroupPolling();
        return;
      }

      for (let groupNum = 1; groupNum <= 8; groupNum++) {
        const currentState = this.getMuteGroupState(groupNum);
        const lastState = this.lastMuteGroupStates[groupNum - 1];

        if (currentState !== lastState) {
          this.lastMuteGroupStates[groupNum - 1] = currentState;
          // Mixer itself reported a real change (physical button, UC, etc.) —
          // sync commanded state so the next toggle flips from the right base.
          this.commandedMuteGroupStates[groupNum - 1] = currentState;
          this.emit('propertyChange', {
            path: `mutegroup/mutegroup${groupNum}`,
            value: currentState ? 1.0 : 0.0
          });
        }
      }
    }, 200);
  }

  /**
   * Stop polling mute group states
   */
  private stopMuteGroupPolling(): void {
    if (this.muteGroupPollInterval) {
      clearInterval(this.muteGroupPollInterval);
      this.muteGroupPollInterval = null;
    }
  }

  /**
   * Start polling DCA fader levels to detect changes from the physical mixer.
   * The PreSonus API's MS (FaderPosition) packet does NOT include DCA/filtergroup data,
   * so we poll the state (updated by PV messages) and emit level events when changes are detected.
   */
  /**
   * Register a callback that returns true if any DCA channel is currently mapped.
   * When provided, the DCA poll skips processing when no DCA mappings exist,
   * saving CPU when the user has no DCA faders configured.
   */
  setDcaMappingsChecker(fn: () => boolean): void {
    this.hasDcaMappingsCallback = fn;
  }

  private startDCALevelPolling(): void {
    this.stopDCALevelPolling();

    // Initialize last known levels
    for (let i = 1; i <= 8; i++) {
      const level = this.getLevel({ type: 'DCA' as any, channel: i });
      this.lastDcaLevels[i - 1] = level !== null && level !== undefined ? this.normalizeDcaLevel(level) : null;
    }

    // Poll every 100ms (10 times per second) for responsive fader tracking
    this.dcaLevelPollInterval = setInterval(() => {
      if (!this.client) {
        this.stopDCALevelPolling();
        return;
      }

      // Skip expensive loop when no DCA channels are mapped
      if (this.hasDcaMappingsCallback && !this.hasDcaMappingsCallback()) return;

      for (let i = 1; i <= 8; i++) {
        const rawLevel = this.getLevel({ type: 'DCA' as any, channel: i });
        if (rawLevel === null || rawLevel === undefined) continue;

        const normalizedLevel = this.normalizeDcaLevel(rawLevel);
        const lastLevel = this.lastDcaLevels[i - 1];

        // Emit level event if the value changed (with small tolerance for float precision)
        if (lastLevel === null || Math.abs(normalizedLevel - lastLevel) > 0.1) {
          this.lastDcaLevels[i - 1] = normalizedLevel;

          this.emit('level', {
            channel: {
              type: 'DCA',
              channel: i,
            },
            level: normalizedLevel,
            type: 'level',
          });
        }
      }
    }, 100);
  }

  /**
   * Stop polling DCA fader levels
   */
  private stopDCALevelPolling(): void {
    if (this.dcaLevelPollInterval) {
      clearInterval(this.dcaLevelPollInterval);
      this.dcaLevelPollInterval = null;
    }
  }

  /**
   * Normalize DCA level to 0-100 range.
   * PV packets from the mixer send values as 0.0–1.0 floats.
   * Values > 1.0 are treated as already in the 0-100 range and clamped.
   */
  private normalizeDcaLevel(value: number): number {
    if (value <= 1.0) {
      // PV float 0-1 → 0-100, rounded to 1 decimal to avoid float drift
      return Math.round(value * 1000) / 10;
    }
    return Math.min(100, Math.max(0, value));
  }
}

