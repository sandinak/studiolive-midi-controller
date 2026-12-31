// Main Electron process for StudioLive MIDI Controller

import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import { MidiManager } from './midi-manager';
import { MixerManager } from './mixer-manager';
import { MappingEngine } from './mapping-engine';
import { clampCount } from './ipc-validators';
import {
  decideSwitchWrite,
  decideGainWrite,
  decidePresetRecall,
  asAppMode,
  type AppMode,
  decideConsoleTransfer,
} from './switch-policy';
import { compareVersions, pickLatestVersion } from './update-checker';
import { buildLevelFeedback } from './midi-feedback';
import { subnetHosts, isInSubnet } from './net-utils';
import { slugifyPresetName, presetPathFor, isWithinDirectory } from './preset-paths';
import { TuioManager } from './tuio-manager';
import { LevelSender, loadLevelTarget, saveLevelTarget } from './level-sender';
import { SurfaceManager } from './surfaces/surface-manager';
import type { SurfaceMixer, StripType } from './surfaces/mcu-controller';
import { captureBackup, transportFromClient } from './console-backup-capture';
import { readBackupFile, summariseBackup } from './console-backup';
import {
  planRestore,
  executeRestore,
  restoreTransportFromClient,
  type RestorePlan,
} from './console-backup-restore';
import type { MidiMapping } from '../shared/types';
import type { DiscoveryType } from 'presonus-studiolive-api';

/**
 * Run without ever showing or focusing a window.
 *
 * Set by the hardware and screenshot harnesses. It is a main-process
 * environment flag rather than a command-line switch because Electron reads its
 * own switches before the app does, and the window is created from
 * `whenReady`.
 */
const HEADLESS = process.env.SLMC_HEADLESS === '1';

/**
 * Send MIDI feedback for a channel at `percentage` (0-100) via `mapping`.
 * MidiManager takes a 1-16 Logic channel and converts to wire 0-15 itself,
 * so the value from buildLevelFeedback is passed through untouched.
 */
function sendLevelFeedback(mapping: MidiMapping, percentage: number): void {
  const msg = buildLevelFeedback(mapping, percentage);
  if (!msg) return;
  if (msg.type === 'cc') {
    midiManager.sendCC(msg.channel, msg.controller, msg.value);
  } else {
    midiManager.sendNoteOn(msg.channel, msg.note, msg.velocity);
  }
}

// ---------------------------------------------------------------------------
// Volume command throttle — coalesces rapid MIDI fader moves into fewer
// mixer packets so the console isn't flooded (reduces UC latency).
// ---------------------------------------------------------------------------
const VOLUME_THROTTLE_MS = 25; // ms between packets per channel
const pendingVolume = new Map<string, { channel: any; value: number; timer: ReturnType<typeof setTimeout> }>();

function throttledSetVolume(mixerMgr: MixerManager, channel: any, value: number): void {
  const key = `${channel.type}-${channel.channel}`;
  const existing = pendingVolume.get(key);
  if (existing) {
    // Replace pending value — latest wins
    existing.value = value;
    return;
  }
  // First message for this channel — send immediately, then throttle further updates
  mixerMgr.setVolume(channel, value);
  const entry = { channel, value, timer: setTimeout(() => {
    const e = pendingVolume.get(key);
    pendingVolume.delete(key);
    if (e && e.value !== value) {
      // A newer value arrived while we were waiting — send it.
      // This runs in a timer, outside the message handler's try/catch, so the
      // mixer may have disconnected during the window; setVolume() throws
      // synchronously when that happens. Guard + catch so an uncaught throw
      // can't take down the main process.
      if (!mixerMgr.isConnected()) return;
      try {
        mixerMgr.setVolume(e.channel, e.value);
      } catch {
        // Dropped mid-throttle — next MIDI move will resend.
      }
    }
  }, VOLUME_THROTTLE_MS) };
  pendingVolume.set(key, entry);
}

/**
 * Set a channel's level the way every MIDI source must: throttled, and
 * carried to the right-hand channel of a stereo-linked pair.
 */
function applyVolume(channel: any, value: number): void {
  const volChannel = { ...channel };
  // Default channel to 1 for MAIN/TALKBACK (channel is optional in ChannelSelector)
  if (volChannel.channel === undefined && (volChannel.type === 'MAIN' || volChannel.type === 'TALKBACK')) {
    volChannel.channel = 1;
  }
  if (!('type' in volChannel) || volChannel.channel === undefined) return;
  throttledSetVolume(mixerManager, volChannel, value);
  // Our own level writes are not echoed back as level events, so tell the
  // control surfaces directly; one that made this move ignores it (echo guard).
  surfaceManager.controller.onLevel(volChannel.type, volChannel.channel, value);

  // Check if this channel is stereo-linked and update the paired channel
  try {
    const isLinked = mixerManager.getChannelLink(volChannel.type, volChannel.channel);
    if (isLinked) {
      // This is the left channel of a stereo pair, also update the right channel
      throttledSetVolume(mixerManager, { type: volChannel.type, channel: volChannel.channel + 1 }, value);
      surfaceManager.controller.onLevel(volChannel.type, volChannel.channel + 1, value);
    }
  } catch (err) {
    // Silently ignore stereo link errors to avoid crashes
  }
}

// ---------------------------------------------------------------------------
// Toggle debounce — prevents multiple rapid MIDI messages from a single
// button press from toggling mute/solo/mutegroup back and forth.
// ---------------------------------------------------------------------------
const TOGGLE_DEBOUNCE_MS = 150;
const lastToggle = new Map<string, number>();

function shouldToggle(key: string): boolean {
  const now = Date.now();
  const last = lastToggle.get(key) ?? 0;
  if (now - last < TOGGLE_DEBOUNCE_MS) return false;
  lastToggle.set(key, now);
  return true;
}

/** Returns the platform-appropriate directory for storing profiles/presets. */
function getProfilesDir(): string {
  if (process.platform === 'darwin') {
    // ~/Library/Application Support/StudioLive Midi Controller
    return path.join(app.getPath('appData'), 'StudioLive Midi Controller');
  }
  // Windows / Linux: use app's user data directory
  return app.getPath('userData');
}

/** Ensures the profiles directory exists and returns its path. */
function ensureProfilesDir(): string {
  const dir = getProfilesDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

let mainWindow: BrowserWindow | null = null;
const midiManager = new MidiManager();
const mixerManager = new MixerManager();
const mappingEngine = new MappingEngine();
const tuioManager = new TuioManager();
/** Each input's level to another app over OSC (qlcconsole's live inputs). */
const levelSender = new LevelSender({
  isConnected: () => mixerManager.isConnected(),
  inputCount: () => (mixerManager.getChannelCounts() as Record<string, number> | null)?.LINE ?? 0,
  getName: (ch) => mixerManager.getChannelName('LINE', ch),
  getMute: (ch) => mixerManager.getChannelMute('LINE', ch),
  getFader: (ch) => mixerManager.getFaderLevel({ type: 'LINE' as any, channel: ch }),
});
/** Kept per computer, not in a profile: a shared one can't turn it on. */
const levelTargetFile = () => path.join(app.getPath('userData'), 'levels-out.json');
let currentPresetPath: string | null = null;

/**
 * MixerManager as a Mackie Control surface sees it. Writes go through the
 * same throttle, stereo-link and toggle-debounce paths as mapped MIDI, and
 * nothing here can reach a Run-mode-locked control (gain, phantom, switches).
 */
const surfaceMixer: SurfaceMixer = {
  isConnected: () => mixerManager.isConnected(),
  channelCount: (type: StripType) => {
    const counts = mixerManager.getChannelCounts() as Record<string, number> | null;
    return counts?.[type] ?? 0;
  },
  getName: (type, ch) => mixerManager.getChannelName(type, ch),
  getLevel: (type, ch) => mixerManager.getFaderLevel({ type: type as any, channel: ch }),
  getMute: (type, ch) => mixerManager.getChannelMute(type, ch),
  getSolo: (type, ch) => mixerManager.getChannelSolo(type, ch),
  getPan: (type, ch) => mixerManager.getChannelPan(type, ch),
  getColor: (type, ch) => mixerManager.getChannelColor(type, ch),
  setVolume: (type, ch, pct) => applyVolume({ type, channel: ch }, pct),
  toggleMute: (type, ch) => {
    if (shouldToggle(`mute-${type}-${ch}`)) mixerManager.toggleMute({ type: type as any, channel: ch });
  },
  toggleSolo: (type, ch) => {
    if (shouldToggle(`solo-${type}-${ch}`)) mixerManager.toggleSolo({ type: type as any, channel: ch });
  },
  setPan: (type, ch, pan) => mixerManager.setPan({ type: type as any, channel: ch }, pan),
};
const surfaceManager = new SurfaceManager(surfaceMixer);
function controlSurfaceInfo() {
  return {
    enabled: surfaceManager.isEnabled(),
    mode: surfaceManager.getMode(),
    assignment: surfaceManager.getAssignment(),
    surfaces: surfaceManager.status(),
  };
}
surfaceManager.on('status', () => {
  mainWindow?.webContents.send('control-surfaces', controlSurfaceInfo());
});

/**
 * Ports the user picked as MIDI-mapping devices stay theirs. Re-synced on
 * every reconnect tick, so loading a preset or adding a device takes effect.
 */
function syncSurfaces(): void {
  const enabled = mappingEngine.getControlSurfacesEnabled();
  if (surfaceManager.isEnabled() !== enabled) surfaceManager.setEnabled(enabled);
  const wanted = mappingEngine.getSurfaceAssignment();
  const current = surfaceManager.getAssignment();
  if (Object.entries(wanted).some(([g, o]) => (current as any)[g] !== o)) surfaceManager.setAssignment(wanted);
  surfaceManager.setReserved(mappingEngine.getPreferredMidiDevices());
  surfaceManager.poll();
}

/**
 * Mirror of the renderer's Edit/Run mode, kept here so the main process can
 * refuse a dangerous write on its own rather than trusting the UI to have
 * disabled the control. The renderer greys those controls out too — this is
 * the interlock behind that, for the case where a bug, a stale window, or a
 * mis-sent IPC would otherwise flip phantom power mid-performance.
 */
let appMode: AppMode = 'edit';

// Skip DCA polling when no DCA channels are mapped (saves CPU)
mixerManager.setDcaMappingsChecker(() =>
  surfaceManager.controller.layerType === 'DCA' ||
  mappingEngine.getMappings().some(m =>
    'type' in m.mixer.channel &&
    (m.mixer.channel as any).type?.toUpperCase() === 'DCA'
  )
);
let discoveredMixers: DiscoveryType[] = [];
let midiReconnectTimer: ReturnType<typeof setInterval> | null = null;
let midiStaleCheckTimer: ReturnType<typeof setInterval> | null = null;
let mixerReconnectTimer: ReturnType<typeof setInterval> | null = null;
let mixerConnecting = false; // Guard against overlapping mixer connect attempts
let mixerConnectGen = 0;     // Incremented on every new connection request; lets user override in-progress attempts
let midiScanCleanup: (() => void) | null = null; // Cleanup fn for multi-port MIDI scan
const MIDI_RECONNECT_MS = 3000;   // Check MIDI every 3 seconds
const MIDI_STALE_CHECK_MS = 2000; // Check for stale/disconnected MIDI devices every 2 seconds
const MIXER_RECONNECT_MS = 3000;  // Check mixer every 3 seconds

function createWindow() {
  // Use app.getAppPath() for reliable icon resolution in both dev and packaged builds
  const appRoot = app.getAppPath();
  const iconPath = process.platform === 'darwin'
    ? path.join(appRoot, 'assets', 'icon.icns')
    : path.join(appRoot, 'assets', 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    icon: iconPath,
    // Headless runs must not appear in the developer's session at all.
    // `show: false` is only half of it — see the dock handling in whenReady;
    // without that, macOS activates the app and steals focus before any window
    // has had the chance to hide itself.
    show: !HEADLESS,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,        // preload needs Node access for ipcRenderer/shell
    }
  });

  // For now, just show a simple HTML page
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  // Confirm before quitting
  mainWindow.on('close', (event) => {
    if (mainWindow) {
      event.preventDefault();
      dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Quit', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: 'Confirm Quit',
        message: 'Are you sure you want to quit StudioLive MIDI Controller?'
      }).then(({ response }) => {
        if (response === 0) {
          // User chose Quit — tear down and exit
          stopReconnectionLoop();
          mainWindow?.removeAllListeners('close');
          app.quit();
        }
      });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Initialize the application
async function initializeApp() {

  levelSender.setTarget(loadLevelTarget(levelTargetFile()));

  // Start TUIO multi-touch UDP listener
  tuioManager.start();
  tuioManager.on('cursor-update', (cursor) => {
    mainWindow?.webContents.send('tuio-event', { type: 'update', ...cursor });
  });
  tuioManager.on('cursor-remove', ({ id }: { id: number }) => {
    mainWindow?.webContents.send('tuio-event', { type: 'remove', id });
  });

  // Set up MIDI event handlers
  midiManager.on('disconnected', (deviceName: string) => {
    if (mainWindow) {
      mainWindow.webContents.send('midi-device-lost', deviceName);
    }
  });

  midiManager.on('message', (midiMessage) => {

    // Forward to renderer for UI updates
    if (mainWindow) {
      mainWindow.webContents.send('midi-activity', midiMessage);
    }

    // Translate MIDI to mixer command
    const command = mappingEngine.translateMidiToMixer(midiMessage);
    if (command) {


      // Forward to renderer for UI updates
      if (mainWindow) {
        mainWindow.webContents.send('mixer-activity', command);
      }

      // Execute mixer command
      try {
        switch (command.action) {
          case 'volume': {
            if (command.value !== undefined) applyVolume(command.channel, command.value);
            break;
          }
          case 'mute':
            if (command.toggle && 'type' in command.channel) {
              const muteKey = `mute-${command.channel.type}-${command.channel.channel}`;
              if (shouldToggle(muteKey)) mixerManager.toggleMute(command.channel);
            }
            break;
          case 'solo':
            if (command.toggle && 'type' in command.channel) {
              const soloKey = `solo-${command.channel.type}-${command.channel.channel}`;
              if (shouldToggle(soloKey)) mixerManager.toggleSolo(command.channel);
            }
            break;
          case 'pan':
            if (command.value !== undefined && 'type' in command.channel) {
              mixerManager.setPan(command.channel, command.value);
            }
            break;
          case 'mutegroup':
            if (command.toggle && 'channel' in command.channel && typeof command.channel.channel === 'number') {
              const mgKey = `mutegroup-${command.channel.channel}`;
              if (shouldToggle(mgKey)) mixerManager.toggleMuteGroup(command.channel.channel);
            }
            break;
          case 'switch': {
            if (!('type' in command.channel) || command.channel.channel === undefined) break;

            // A MIDI message is not exempt from the Run-mode interlock — the
            // same decision, from the same place, as a click in the UI.
            const decision = decideSwitchWrite(appMode, command.switchName);
            if (!decision.allowed) break;

            const swKey = `switch-${decision.switchName}-${command.channel.type}-${command.channel.channel}`;
            if (shouldToggle(swKey)) {
              mixerManager.setChannelSwitch(
                command.channel.type, command.channel.channel, decision.switchName, Boolean(command.toggle)
              );
            }
            break;
          }
          case 'gain': {
            if (!('type' in command.channel) || command.channel.channel === undefined) break;
            const decision = decideGainWrite(appMode, command.value);
            if (!decision.allowed) break;
            mixerManager.setPreampGain(command.channel.type, command.channel.channel, decision.decibels);
            break;
          }
        }
      } catch (error) {
        console.error('Command failed:', command.action, error);
      }
    }
  });

  // Set up mixer event handlers
  mixerManager.on('level', (data) => {
    // Forward to renderer for UI fader updates
    if (mainWindow) {
      mainWindow.webContents.send('mixer-level', data);
    }

    // Control surfaces follow the console regardless of the mapping-feedback
    // switch: a motor fader that doesn't track is worse than none.
    if (data?.channel?.type) surfaceManager.controller.onLevel(data.channel.type, data.channel.channel ?? 1, data.level);

    // Send MIDI feedback for external mixer changes (only if enabled)
    if (!mappingEngine.getMidiFeedbackEnabled()) {
      return;
    }

    try {
      const mapping = mappingEngine.findVolumeMapping(data.channel.type, data.channel.channel);

      if (mapping && midiManager.hasOutput()) {
        // The event field is `level`, on a 0-100 scale — see LevelEvent in
        // presonus-studiolive-api. MixerManager's DCA poll emits the same shape.
        sendLevelFeedback(mapping, data.level);
      }
    } catch (error) {
      // Silently ignore feedback errors
    }
  });

  mixerManager.on('mute', (data) => {
    // Forward to renderer for UI updates
    if (mainWindow) {
      mainWindow.webContents.send('mixer-mute', data);
    }
    if (data?.channel?.type) surfaceManager.controller.onMute(data.channel.type, data.channel.channel, data.status);
  });

  mixerManager.on('solo', (data) => {
    // Forward to renderer for UI updates
    if (mainWindow) {
      mainWindow.webContents.send('mixer-solo', data);
    }
    if (data?.channel?.type) surfaceManager.controller.onSolo(data.channel.type, data.channel.channel, data.status);
  });

  mixerManager.on('propertyChange', (data) => {
    // Forward property changes (main assignment, input source, etc.) to renderer
    if (mainWindow) {
      mainWindow.webContents.send('mixer-property-change', data);
    }
    const ch = data?.channel;
    if (!ch?.type) return;
    const surface = surfaceManager.controller;
    switch (data.type) {
      case 'mute': surface.onMute(ch.type, ch.channel, Boolean(data.value)); break;
      case 'solo': surface.onSolo(ch.type, ch.channel, Boolean(data.value)); break;
      case 'name':
      case 'color': surface.onLabelChange(ch.type, ch.channel); break;
      case 'pan': {
        // pan and stereopan both arrive as 'pan'; a linked channel's is its
        // width (stereopan) and its plain pan is a constant 0.5 to ignore.
        const isWidth = String(data.path ?? '').endsWith('stereopan');
        if (isWidth !== (mixerManager.getChannelLink(ch.type, ch.channel) === true)) break;
        const pan = typeof data.value === 'number' ? data.value : mixerManager.getChannelPan(ch.type, ch.channel);
        if (typeof pan === 'number' && Number.isFinite(pan)) surface.onPan(ch.type, ch.channel, pan <= 1 ? pan * 100 : pan);
        break;
      }
    }
  });

  // Forward INPUT_SIGNAL meter levels to renderer (throttled to ~60fps)
  // Send only the u16 array for input channels — smaller payload, less IPC overhead
  const MG_INPUT_SIGNAL = 0; // MeterGroups.INPUT_SIGNAL
  let lastMeterSend = 0;
  let lastSurfaceMeterSend = 0;
  mixerManager.on('meter', (data: any) => {
    const inputLevels = data[MG_INPUT_SIGNAL];
    // Surface meters at 10 Hz: the unit holds and decays each reading itself.
    if (inputLevels && !mixerManager.isQuiet() && Date.now() - lastSurfaceMeterSend >= 100) {
      lastSurfaceMeterSend = Date.now();
      surfaceManager.controller.onInputMeters(inputLevels);
    }
    if (inputLevels && !mixerManager.isQuiet()) levelSender.onInputMeters(inputLevels);
    if (!inputLevels || !mainWindow) return;
    // Silence during a document transfer. Sixty IPC messages a second to the
    // renderer is the bulk of what starves a backup (plan §12).
    if (mixerManager.isQuiet()) return;
    const now = Date.now();
    if (now - lastMeterSend < 16) return;
    lastMeterSend = now;
    mainWindow.webContents.send('mixer-meter', inputLevels);
  });

  // Forward mixer disconnect to renderer so the UI can show the warning stripe immediately
  mixerManager.on('disconnected', () => {
    if (mainWindow) {
      mainWindow.webContents.send('mixer-lost');
    }
    surfaceManager.controller.refresh();
  });

  // Listen for state-ready event and forward to renderer
  mixerManager.on('state-ready', () => {
    // The console's names, levels and mutes are in: draw them on the surfaces.
    surfaceManager.controller.refresh();
    if (mainWindow && mainWindow.webContents) {
      // Wait for the renderer to be ready before sending the event
      if (mainWindow.webContents.isLoading()) {
        mainWindow.webContents.once('did-finish-load', () => {
          mainWindow!.webContents.send('mixer-state-ready');
        });
      } else {
        mainWindow.webContents.send('mixer-state-ready');
      }
    }
  });

  // Auto-load default preset on startup if one exists in the profiles dir.
  // Checks 'default.json' first, then 'logic-pro-default.json' for backward compat.
  // No bundled fallback — starts fresh if no user preset is present.
  const profilesDir = getProfilesDir();
  const defaultPresetCandidates = [
    path.join(profilesDir, 'default.json'),
    path.join(profilesDir, 'logic-pro-default.json'),
  ];
  const autoLoadPath = defaultPresetCandidates.find(p => fs.existsSync(p));
  if (autoLoadPath) {
    try {
      mappingEngine.loadPreset(autoLoadPath);
      currentPresetPath = autoLoadPath;
      if (mainWindow) {
        const mtime = fs.statSync(autoLoadPath).mtime.toISOString();
        mainWindow.webContents.send('preset-loaded', {
          name: path.basename(autoLoadPath, '.json'),
          path: autoLoadPath,
          mtime
        });
      }
    } catch (_error) {
      // Start fresh if preset loading fails
    }
  }

  // Take over Mackie Control surfaces first, so the fallback below can't
  // grab one as a plain MIDI device.
  syncSurfaces();

  // Auto-connect to all preferred MIDI devices BEFORE mixer (mixer connect can block)
  const availableMidiDevices = midiManager.getAvailableDevices();
  const preferredMidiDevices = mappingEngine.getPreferredMidiDevices();

  let connectedAny = false;
  for (const preferred of preferredMidiDevices) {
    if (availableMidiDevices.includes(preferred)) {
      try {
        midiManager.connectDevice(preferred);
        connectedAny = true;
        if (mainWindow) {
          mainWindow.webContents.send('connection-restored', { type: 'midi', device: preferred });
        }
      } catch (_error) {
        // Will retry via reconnection loop
      }
    }
  }

  // Fallback: if no preferred devices connected yet, auto-pick Logic or first available
  if (!connectedAny) {
    const mappable = availableMidiDevices.filter(d => !SurfaceManager.recognises(d));
    const logicDevice = mappable.find(d => d.toLowerCase().includes('logic'));
    const fallback = logicDevice || mappable[0];
    if (fallback) {
      try {
        midiManager.connectDevice(fallback);
        if (mainWindow) {
          mainWindow.webContents.send('connection-restored', { type: 'midi', device: fallback });
        }
      } catch (_error) {
        // Will retry via reconnection loop
      }
    }
  }

  // Start reconnection loop NOW — before the potentially slow mixer connect
  // so MIDI can auto-reconnect while we wait for the mixer
  startReconnectionLoop();

  // Try autodiscovery first, but prefer saved IP from preset
  try {
    const preferredIp = mappingEngine.getPreferredMixerIp();

    if (preferredIp) {
      try {
        await mixerManager.connect(
          preferredIp,
          mappingEngine.getPreferredMixerModel() || undefined,
          mappingEngine.getPreferredMixerDeviceName() || undefined,
          mappingEngine.getPreferredMixerSerial() || undefined
        );
        if (mainWindow) {
          mainWindow.webContents.send('connection-restored', { type: 'mixer', ip: preferredIp });
        }
      } catch (error) {
        // Will retry via reconnection loop or discovery below
      }
    }

    // If not connected yet, try autodiscovery
    if (!mixerManager.isConnected()) {
      if (discoveredMixers.length === 0) {
        discoveredMixers = await MixerManager.discover(10000);
      }

      // Discovery above can take ten seconds, and the `isConnected()` test that
      // let us in here was made before it. In that window the user — or the
      // renderer restoring a saved mixer — may already have connected to a
      // specific console, and connecting to `discoveredMixers[0]` would then
      // tear that down in favour of whichever mixer happened to answer first.
      //
      // With two consoles on the network that is not hypothetical: a backup of
      // the 16R at 192.168.21.41 was severed ten seconds in by this branch
      // connecting to a 32R at 192.168.20.210, and every remaining document
      // failed. Re-check now that the wait is over.
      if (discoveredMixers.length > 0 && !mixerManager.isConnected()) {
        // Auto-connect to first discovered mixer
        const mixer = discoveredMixers[0];
        await mixerManager.connect(mixer.ip, mixer.name, undefined, mixer.serial);
        if (mainWindow) {
          mainWindow.webContents.send('connection-restored', { type: 'mixer', ip: mixer.ip });
        }
      } else {
        // Fall back to environment variable or default IP
        const mixerIp = process.env.MIXER_IP;
        if (mixerIp && !mixerManager.isConnected()) {
          await mixerManager.connect(mixerIp).catch(() => {
            // Silent fail
          });
          if (mixerManager.isConnected() && mainWindow) {
            mainWindow.webContents.send('connection-restored', { type: 'mixer', ip: mixerIp });
          }
        }
      }
    }
  } catch (error) {
    // Silent fail
  }

}

/**
 * Persistent reconnection — separate timers for MIDI and mixer so a
 * slow mixer TCP timeout never blocks MIDI reconnection.
 */
function startReconnectionLoop() {
  // --- MIDI reconnect (fast, synchronous) ---
  // Connect to any preferred device that's available but not yet connected
  if (!midiReconnectTimer) {
    midiReconnectTimer = setInterval(() => {
      syncSurfaces();
      const preferred = mappingEngine.getPreferredMidiDevices();
      if (preferred.length === 0) return;
      const available = midiManager.getAvailableDevices();
      for (const device of preferred) {
        if (!midiManager.isDeviceConnected(device) && available.includes(device)) {
          try {
            midiManager.connectDevice(device);
            if (mainWindow) {
              mainWindow.webContents.send('connection-restored', { type: 'midi', device });
            }
          } catch (_err) {
            // Will retry next interval
          }
        }
      }
    }, MIDI_RECONNECT_MS);
  }

  // --- MIDI stale-device check (fast poll to detect physical disconnects) ---
  // getAvailableDevices() reflects OS-level MIDI state; isConnected() evicts devices
  // that have disappeared and emits 'disconnected' so the renderer updates immediately.
  if (!midiStaleCheckTimer) {
    midiStaleCheckTimer = setInterval(() => {
      midiManager.isConnected(); // side effect: evicts stale + emits 'disconnected'
    }, MIDI_STALE_CHECK_MS);
  }

  // --- Mixer reconnect (async, can be slow) ---
  if (!mixerReconnectTimer) {
    mixerReconnectTimer = setInterval(async () => {
      if (mixerConnecting) return; // Previous attempt still in progress
      // A console file transfer owns the connection while it runs. Reconnecting
      // under it destroys the socket its downloads are waiting on, and each one
      // then sits until its own timeout — a backup that reconnects halfway
      // through loses every document after that point. The transfer has its own
      // timeouts, so a genuinely dead connection still fails fast.
      if (mixerManager.isQuiet()) return;
      if (!mixerManager.isConnected()) {
        const preferredIp = mappingEngine.getPreferredMixerIp();
        if (preferredIp) {
          const myGen = ++mixerConnectGen;
          mixerConnecting = true;
          try {
            await mixerManager.connect(
              preferredIp,
              mappingEngine.getPreferredMixerModel() || undefined,
              mappingEngine.getPreferredMixerDeviceName() || undefined,
              mappingEngine.getPreferredMixerSerial() || undefined
            );
            // Only emit restored event if we still own the connection slot
            if (myGen === mixerConnectGen && mainWindow) {
              mainWindow.webContents.send('connection-restored', { type: 'mixer', ip: preferredIp });
            }
          } catch (err) {
            // Will retry next interval
          } finally {
            if (myGen === mixerConnectGen) mixerConnecting = false;
          }
        }
      }
    }, MIXER_RECONNECT_MS);
  }
}

function stopReconnectionLoop() {
  if (midiReconnectTimer) {
    clearInterval(midiReconnectTimer);
    midiReconnectTimer = null;
  }
  if (midiStaleCheckTimer) {
    clearInterval(midiStaleCheckTimer);
    midiStaleCheckTimer = null;
  }
  if (mixerReconnectTimer) {
    clearInterval(mixerReconnectTimer);
    mixerReconnectTimer = null;
  }
}

app.whenReady().then(() => {
  // Headless: no dock icon, so the app is never activated and never takes the
  // foreground. The automated harness drives the renderer through
  // `executeJavaScript`, which does not need a visible — or even showable —
  // window, and a test run that steals the screen is not usable while anyone is
  // working in that session.
  if (HEADLESS) {
    app.dock?.hide();
  } else if (process.platform === 'darwin') {
    const { nativeImage } = require('electron');
    const pngPath = path.join(app.getAppPath(), 'assets', 'icon.png');
    const dockImage = nativeImage.createFromPath(pngPath);
    if (!dockImage.isEmpty()) {
      // app.dock is undefined off macOS; Electron 43's types make that explicit.
      app.dock?.setIcon(dockImage);
    }
  }

  createWindow();
  initializeApp();
});

app.on('window-all-closed', () => {
  stopReconnectionLoop();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', async (event) => {
  event.preventDefault();
  if (midiScanCleanup) {
    midiScanCleanup();
    midiScanCleanup = null;
  }
  stopReconnectionLoop();
  midiManager.disconnectAll();
  surfaceManager.closeAll(true);
  tuioManager.stop();
  levelSender.close();
  await mixerManager.disconnect();
  app.exit(0);
});

app.on('activate', () => {
  // On macOS `activate` can fire before `whenReady` resolves (e.g. when the
  // app is launched via the dock). Constructing a BrowserWindow before the
  // app is ready throws "Cannot create BrowserWindow before app is ready".
  if (!app.isReady()) return;
  if (mainWindow === null) {
    createWindow();
    startReconnectionLoop();
  }
});

// IPC Handlers for UI communication
ipcMain.handle('get-discovered-mixers', async () => {
  return discoveredMixers;
});

ipcMain.handle('get-preferred-mixer-ip', async () => {
  return mappingEngine.getPreferredMixerIp();
});

// ---------------------------------------------------------------------------
// Active subnet sweep — TCP-probes every host on each local IPv4 interface's
// subnet for port 53000. This is needed because PreSonus Universal Control
// (which commonly runs alongside this app) binds UDP/47809 without
// SO_REUSEPORT, blocking us from receiving discovery broadcasts on macOS.
// ---------------------------------------------------------------------------

function probeTcp(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (r: boolean) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(r);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    try { socket.connect(port, ip); } catch { done(false); }
  });
}

/**
 * Sweep every host on each local IPv4 /22-or-smaller subnet. Calls `onFound`
 * for each responder. Skips the machine's own IPs and the network/broadcast
 * addresses. Concurrency-limited to avoid exhausting fd limits.
 * `priorityIps` places their containing interfaces first in the target list
 * so likely candidates get probed early even when the sweep is large.
 */
async function sweepLocalSubnets(
  onFound: (ip: string) => void,
  opts: { timeoutMs?: number; concurrency?: number; maxHostsPerIface?: number; priorityIps?: string[] } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 600;
  const concurrency = opts.concurrency ?? 128;
  const maxHostsPerIface = opts.maxHostsPerIface ?? 1024; // /22 safety cap
  const priorityIps = opts.priorityIps ?? [];

  const seen = new Set<string>();
  const localIps = new Set<string>();

  // Per-interface host lists, then sorted so interfaces containing a priority
  // IP get probed first. This ensures the user's known candidate mixers are
  // reached within the first second or two of the scan.
  type IfaceBucket = { priority: number; hosts: string[] };
  const buckets: IfaceBucket[] = [];

  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      localIps.add(iface.address);
    }
  }

  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      const hosts = subnetHosts(iface.address, iface.netmask, { maxHosts: maxHostsPerIface })
        .filter(host => {
          if (localIps.has(host) || seen.has(host)) return false;
          seen.add(host);
          return true;
        });
      if (hosts.length === 0) continue;
      // Interface is high-priority if any candidate IP falls in its range.
      const isPriority = priorityIps.some(p => isInSubnet(p, iface.address, iface.netmask));
      buckets.push({ priority: isPriority ? 0 : 1, hosts });
    }
  }

  buckets.sort((a, b) => a.priority - b.priority);
  const targets = buckets.flatMap(b => b.hosts);

  let idx = 0;
  const workers: Promise<void>[] = [];
  for (let w = 0; w < concurrency; w++) {
    workers.push((async () => {
      while (idx < targets.length) {
        const ip = targets[idx++];
        if (await probeTcp(ip, 53000, timeoutMs)) {
          onFound(ip);
        }
      }
    })());
  }
  await Promise.all(workers);
}

/**
 * Open a short-lived SimpleClient connection purely to read the mixer's
 * identity (user-assigned name, model, serial) from its state tree, then
 * close. Used to enrich TCP-probed entries that the UDP broadcast path
 * didn't supply metadata for — so the user sees real names in the Find
 * Mixer list without committing to a full "use this mixer" connection.
 */
async function identifyMixer(
  ip: string,
  timeoutMs: number = 4000,
): Promise<{ model?: string; deviceName?: string; serial?: string } | null> {
  // Lazy-require so tests that stub 'presonus-studiolive-api/simple' still work.
  const { SimpleClient } = require('presonus-studiolive-api/simple');
  const client = new SimpleClient({ host: ip, port: 53000 });
  // Swallow error events so an unreachable or protocol-mismatch host doesn't
  // bubble an unhandled-error event to the app.
  try { client.on('error', () => {}); } catch {}
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { model?: string; deviceName?: string; serial?: string } | null) => {
      if (settled) return;
      settled = true;
      try { client.close(); } catch {}
      resolve(result);
    };
    const overallTimeout = setTimeout(() => finish(null), timeoutMs);
    client.connect().then(() => {
      // State populates in the first ~500-800ms after handshake; sample then.
      setTimeout(() => {
        if (settled) return;
        const state = (client as any).state;
        const pick = (...paths: string[]): string | undefined => {
          for (const p of paths) {
            const v = state && state.get ? state.get(p) : null;
            if (typeof v === 'string' && v.trim()) return v.trim();
          }
          return undefined;
        };
        const deviceName = pick('global.devicename', 'global.name', 'device.name');
        const model = pick('global.mixer_name', 'device.model');
        const serial = pick('global.mixer_serial', 'device.serial');
        clearTimeout(overallTimeout);
        finish({ model, deviceName, serial });
      }, 800);
    }).catch(() => {
      clearTimeout(overallTimeout);
      finish(null);
    });
  });
}

// Renderer-facing identify: brief connect to read identity without committing
// to "use this mixer". Used by the Find Mixer dialog's manual/saved probes.
ipcMain.handle('identify-mixer-ip', async (_event, ip: string, timeoutMs: number = 4000) => {
  if (typeof ip !== 'string' || !ip) return null;
  return identifyMixer(ip, Math.max(500, Math.min(10000, timeoutMs)));
});

ipcMain.handle('discover-mixers', async (event) => {
  discoveredMixers = [];
  // Track IPs we've already surfaced so UDP and TCP paths don't double-emit.
  // Entries with a real `serial` are "rich" and win over minimal ones.
  const emitted = new Map<string, DiscoveryType>();
  const identifyPromises: Promise<void>[] = [];

  const emitRich = (rich: DiscoveryType) => {
    const prev = emitted.get(rich.ip);
    if (prev && prev.serial) return; // already have a rich entry for this IP
    emitted.set(rich.ip, rich);
    const idx = discoveredMixers.findIndex(d => d.ip === rich.ip);
    if (idx >= 0) discoveredMixers[idx] = rich; else discoveredMixers.push(rich);
    event.sender.send('discovery-result', rich);
  };

  const udpPromise = MixerManager.discoverProgressive(10000, (device) => {
    emitRich(device);
  });

  // Prioritize the interface that hosts the user's saved mixer IP — that's
  // where the next mixer is most likely to appear too.
  const savedIp = mappingEngine.getPreferredMixerIp();
  const priorityIps = savedIp ? [savedIp] : [];

  const sweepPromise = sweepLocalSubnets((ip) => {
    if (emitted.has(ip)) return; // UDP got there first with richer data
    const minimal = {
      name: '', model: '', serial: '', ip, port: 53000, timestamp: new Date(),
    } as unknown as DiscoveryType;
    emitted.set(ip, minimal);
    discoveredMixers.push(minimal);
    event.sender.send('discovery-result', minimal);

    // Enrich the entry by briefly connecting to read identity from state.
    identifyPromises.push(
      identifyMixer(ip, 4000).then((info) => {
        if (!info) return;
        if (!info.model && !info.serial && !info.deviceName) return;
        emitRich({
          name: info.model || '',
          model: info.model || '',
          deviceName: info.deviceName,
          serial: info.serial || '',
          ip,
          port: 53000,
          timestamp: new Date(),
        } as unknown as DiscoveryType);
      }).catch(() => {}),
    );
  }, { priorityIps });

  await Promise.all([udpPromise, sweepPromise]);
  await Promise.all(identifyPromises);
  return discoveredMixers;
});

ipcMain.handle('check-mixer-match', async (_event, serial: string | null, model: string | null, ip: string) => {
  return mappingEngine.checkMixerMatch(serial, model, ip);
});

// Create a fresh preset for a newly-encountered mixer. Leaves the current
// preset file on disk untouched — the new preset becomes the active one.
ipcMain.handle('create-preset-for-mixer', async (_event, name: string, ip: string, model?: string, deviceName?: string, serial?: string) => {
  try {
    if (typeof name !== 'string' || !name.trim()) {
      return { success: false, error: 'Preset name is required' };
    }
    if (typeof ip !== 'string' || !ip) {
      return { success: false, error: 'Mixer IP is required' };
    }
    const presetsDir = ensureProfilesDir();
    const safeSlug = slugifyPresetName(name);
    if (!safeSlug) {
      return { success: false, error: 'Invalid preset name' };
    }
    const presetPath = path.join(presetsDir, `${safeSlug}.json`);
    if (fs.existsSync(presetPath)) {
      return { success: false, error: `A preset named "${safeSlug}" already exists` };
    }
    mappingEngine.createPresetForMixer(
      presetPath,
      name.trim(),
      ip,
      model || null,
      deviceName || null,
      serial || null,
    );
    currentPresetPath = presetPath;
    if (mainWindow) {
      const mtime = fs.statSync(presetPath).mtime.toISOString();
      mainWindow.webContents.send('preset-loaded', {
        name: name.trim(),
        path: presetPath,
        mtime,
      });
    }
    return { success: true, path: presetPath, name: name.trim() };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

// Active TCP probe of a mixer IP. UDP broadcast discovery is confined to the
// local broadcast domain, so it misses mixers reachable via routing/VPN. This
// lets the renderer supplement discovery by directly probing port 53000.
ipcMain.handle('probe-mixer-ip', async (_event, ip: string, timeoutMs: number = 1500) => {
  if (typeof ip !== 'string' || !ip) return { reachable: false };
  return new Promise((resolve) => {
    const net = require('net');
    const socket = new net.Socket();
    let settled = false;
    const done = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve({ reachable });
    };
    socket.setTimeout(Math.max(250, Math.min(10000, timeoutMs)));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    try {
      socket.connect(53000, ip);
    } catch {
      done(false);
    }
  });
});

ipcMain.handle('connect-mixer', async (_event, ip: string, model?: string, deviceName?: string, serial?: string) => {
  // User-initiated connections always proceed. Bump the generation so any
  // in-progress auto-reconnect attempt knows it has been superseded.
  const myGen = ++mixerConnectGen;
  mixerConnecting = true;
  try {
    await mixerManager.connect(ip, model, deviceName, serial);
    // If another connection request came in while we were connecting, don't
    // update the preferred mixer — the later request owns that.
    if (myGen !== mixerConnectGen) {
      return { success: false, error: 'Superseded by newer connection request' };
    }
    mappingEngine.setPreferredMixerInfo(ip, model || null, deviceName || null, serial || null);
    return { success: true, ip, model, deviceName, serial };
  } catch (error) {
    if (myGen !== mixerConnectGen) {
      return { success: false, error: 'Superseded by newer connection request' };
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  } finally {
    if (myGen === mixerConnectGen) mixerConnecting = false;
  }
});

ipcMain.handle('get-mixer-status', async () => {
  return {
    connected: mixerManager.isConnected(),
    ip: mixerManager.getMixerIp(),
    model: mixerManager.getMixerModel(),
    deviceName: mixerManager.getMixerDeviceName(),
    serial: mixerManager.getMixerSerial(),
    name: mixerManager.getMixerName(), // For backward compatibility
    preferredIp: mappingEngine.getPreferredMixerIp(),
    preferredModel: mappingEngine.getPreferredMixerModel(),
    preferredDeviceName: mappingEngine.getPreferredMixerDeviceName(),
    preferredSerial: mappingEngine.getPreferredMixerSerial()
  };
});

ipcMain.handle('get-midi-devices', async () => {
  midiManager.isConnected(); // validates + evicts stale devices as a side effect
  return {
    inputs: midiManager.getAvailableDevices(),
    outputs: midiManager.getAvailableOutputDevices(),
    connected: midiManager.getConnectedDevices()  // now an array
  };
});

ipcMain.handle('get-midi-status', async () => {
  midiManager.isConnected(); // validates + evicts stale devices as a side effect
  const devices = midiManager.getConnectedDevices();
  return {
    connected: devices.length > 0,
    device: devices[0] || null,   // backward compat
    devices,                       // all connected devices
    preferredDevices: mappingEngine.getPreferredMidiDevices()
  };
});

ipcMain.handle('get-connected-midi-devices', async () => {
  midiManager.isConnected(); // validates + evicts stale devices as a side effect
  return midiManager.getConnectedDevices();
});

ipcMain.handle('get-tuio-port', () => tuioManager.listenPort);

ipcMain.handle('get-level-target', () => levelSender.status());

ipcMain.handle('set-level-target', (_event, target: unknown) => {
  const status = levelSender.setTarget(target);
  try {
    saveLevelTarget(levelTargetFile(), status);
  } catch (err) {
    console.warn('[Levels] Could not save where to send them:', err);
  }
  return status;
});

ipcMain.handle('get-control-surfaces', () => controlSurfaceInfo());

ipcMain.handle('set-surface-assignment', (_event, assignment: unknown) => {
  mappingEngine.setSurfaceAssignment(assignment);
  syncSurfaces();
  return controlSurfaceInfo();
});

ipcMain.handle('set-surface-mode', (_event, mode: unknown) => {
  if (mode === 'console' || mode === 'daw') surfaceManager.setMode(mode);
  return controlSurfaceInfo();
});

ipcMain.handle('set-control-surfaces-enabled', (_event, enabled: unknown) => {
  mappingEngine.setControlSurfacesEnabled(enabled === true);
  syncSurfaces();
  return controlSurfaceInfo();
});

ipcMain.handle('connect-midi-device', async (_event, deviceName: string) => {
  try {
    // Choosing a surface as a mapping device means mapping it by hand:
    // release it from automapping before opening it here.
    surfaceManager.setReserved([...mappingEngine.getPreferredMidiDevices(), deviceName]);
    midiManager.connectDevice(deviceName);
    mappingEngine.addPreferredMidiDevice(deviceName);
    return { success: true, device: deviceName };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('disconnect-midi-device', async (_event, deviceName: string) => {
  try {
    midiManager.disconnectDevice(deviceName);
    mappingEngine.removePreferredMidiDevice(deviceName);
    // A surface given back is automapped again.
    syncSurfaces();
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

// Scan ALL MIDI input ports simultaneously for MIDI learn mode.
// The first CC, Note On, or Pitch Bend received on any port fires midi-scan-captured.
ipcMain.handle('start-midi-scan', async () => {
  // Stop any previous scan first
  if (midiScanCleanup) {
    midiScanCleanup();
    midiScanCleanup = null;
  }

  let fired = false;
  midiScanCleanup = midiManager.scanAllInputs((deviceName, message) => {
    if (fired) return; // Only capture the first signal
    fired = true;

    if (mainWindow) {
      mainWindow.webContents.send('midi-scan-captured', { deviceName, message });
    }

    // Auto-stop after first capture
    if (midiScanCleanup) {
      midiScanCleanup();
      midiScanCleanup = null;
    }
  });

  return { success: true };
});

ipcMain.handle('stop-midi-scan', async () => {
  if (midiScanCleanup) {
    midiScanCleanup();
    midiScanCleanup = null;
  }
  return { success: true };
});

// Mixer control IPC handlers
ipcMain.handle('set-mixer-volume', async (_event, type: string, channel: number, value: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return { success: false, error: 'Not connected to mixer' };
    }
    // Value should be 0-100 for the API
    mixerManager.setVolume({ type: type as any, channel }, value);
    surfaceManager.controller.onLevel(type, channel, value);

    // Send MIDI feedback based on the mapping (only if enabled)
    if (mappingEngine.getMidiFeedbackEnabled()) {
      const mapping = mappingEngine.findVolumeMapping(type, channel);

      if (mapping && midiManager.hasOutput()) {
        sendLevelFeedback(mapping, value);
      }
    }

    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('get-channel-counts', async () => {
  try {
    if (!mixerManager.isConnected()) return null;
    return mixerManager.getChannelCounts();
  } catch (error) {
    return null;
  }
});

ipcMain.handle('get-channel-names', async (_event, type: string = 'line', count: number = 16) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getAllChannelNames(type, clampCount(count));
  } catch (error) {
    return [];
  }
});

ipcMain.handle('get-mixer-level', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return null;
    }
    return mixerManager.getLevel({ type: type as any, channel });
  } catch (error) {
    return null;
  }
});

ipcMain.handle('get-channel-colors', async (_event, type: string = 'line', count: number = 16) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    const colors = [];
    const safeCount = clampCount(count);
    for (let i = 1; i <= safeCount; i++) {
      const color = mixerManager.getChannelColor(type, i);
      colors.push({ channel: i, color });
    }
    return colors;
  } catch (error) {
    return [];
  }
});

ipcMain.handle('get-channel-mute', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return null;
    }
    return mixerManager.getChannelMute(type, channel);
  } catch (error) {
    return null;
  }
});

ipcMain.handle('get-channel-icons', async (_event, type: string = 'line', count: number = 16) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getAllChannelIcons(type, clampCount(count));
  } catch (error) {
    return [];
  }
});

ipcMain.handle('get-channel-link', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return null;
    }
    return mixerManager.getChannelLink(type, channel);
  } catch (error) {
    return null;
  }
});

ipcMain.handle('get-channel-input-sources', async (_event, type: string = 'line', count: number = 16) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getAllChannelInputSources(type, clampCount(count));
  } catch (error) {
    return [];
  }
});

ipcMain.handle('get-dca-group-assignments', async (_event, dcaChannel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getDCAGroupAssignments(dcaChannel);
  } catch (error) {
    return [];
  }
});

ipcMain.handle('get-autofilter-group-assignments', async (_event, autoGroupChannel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getAutoFilterGroupAssignments(autoGroupChannel);
  } catch (error) {
    return [];
  }
});

ipcMain.handle('get-autofilter-group-names', async (_event, count: number = 8) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getAllAutoFilterGroupNames(clampCount(count, 64));
  } catch (error) {
    return [];
  }
});

// Mute group handlers
ipcMain.handle('get-mute-group-names', async () => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getAllMuteGroupNames();
  } catch (error) {
    return [];
  }
});

ipcMain.handle('toggle-mute-group', async (_event, groupNum: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return { success: false, error: 'Not connected to mixer' };
    }
    mixerManager.toggleMuteGroup(groupNum);
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('get-mute-group-state', async (_event, groupNum: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return false;
    }
    return mixerManager.getMuteGroupState(groupNum);
  } catch (error) {
    return false;
  }
});

ipcMain.handle('get-mute-group-assignments', async (_event, groupNum: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return [];
    }
    return mixerManager.getMuteGroupAssignments(groupNum);
  } catch (error) {
    return [];
  }
});

ipcMain.handle('toggle-mute', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return { success: false, error: 'Not connected to mixer' };
    }
    mixerManager.toggleMute({ type: type as any, channel });
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('get-channel-solo', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return null;
    }
    return mixerManager.getChannelSolo(type, channel);
  } catch (error) {
    return null;
  }
});

ipcMain.handle('get-channel-main-assign', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return null;
    }
    return mixerManager.getChannelMainAssign(type, channel);
  } catch (error) {
    return null;
  }
});

// Stub: renderer invokes this but the API doesn't expose a set method yet
ipcMain.handle('set-channel-main-assign', async () => {
  return { success: false, error: 'Not yet implemented' };
});

ipcMain.handle('toggle-solo', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return { success: false, error: 'Not connected to mixer' };
    }
    mixerManager.toggleSolo({ type: type as any, channel });
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

// Mapping management IPC handlers
ipcMain.handle('get-mappings', async () => {
  return mappingEngine.getMappings();
});

ipcMain.handle('get-current-preset', async () => {
  return mappingEngine.getCurrentPreset();
});

ipcMain.handle('add-mapping', async (_event, mapping) => {
  mappingEngine.addMapping(mapping);
  return { success: true };
});

ipcMain.handle('update-mapping', async (_event, index: number, mapping) => {
  mappingEngine.updateMapping(index, mapping);
  return { success: true };
});

ipcMain.handle('remove-mapping', async (_event, index: number) => {
  mappingEngine.removeMapping(index);
  return { success: true };
});

ipcMain.handle('save-preset', async (_event, name: string, description?: string) => {
  try {
    const presetsDir = ensureProfilesDir();
    const presetPath = presetPathFor(presetsDir, name);
    if (!presetPath) {
      return { success: false, error: 'Invalid preset name' };
    }
    mappingEngine.savePreset(presetPath, name, description);
    return { success: true, path: presetPath };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('load-preset', async (_event, presetName: string) => {
  try {
    const presetsDir = getProfilesDir();
    const presetPath = presetPathFor(presetsDir, presetName);
    if (!presetPath) {
      return { success: false, error: 'Invalid preset name' };
    }
    mappingEngine.loadPreset(presetPath);
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('load-preset-dialog', async () => {
  try {
    const { dialog } = require('electron');
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Load Preset',
      defaultPath: ensureProfilesDir(),
      filters: [
        { name: 'Preset Files', extensions: ['json'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      properties: ['openFile']
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: 'No file selected' };
    }

    const presetPath = result.filePaths[0];
    mappingEngine.loadPreset(presetPath);

    // Store the current preset path
    currentPresetPath = presetPath;

    const mtime = fs.statSync(presetPath).mtime.toISOString();
    return { success: true, path: presetPath, name: path.basename(presetPath, '.json'), mtime };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('save-preset-dialog', async (_event, currentPath?: string) => {
  try {
    const { dialog } = require('electron');
    const defaultPath = currentPath || path.join(ensureProfilesDir(), 'preset.json');

    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Save Preset',
      defaultPath: defaultPath,
      filters: [
        { name: 'Preset Files', extensions: ['json'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePath) {
      return { success: false, error: 'No file selected' };
    }

    const presetPath = result.filePath;
    const presetName = path.basename(presetPath, '.json');
    mappingEngine.savePreset(presetPath, presetName);

    // Store the current preset path
    currentPresetPath = presetPath;

    return { success: true, path: presetPath, name: presetName };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('get-app-version', () => app.getVersion());

/**
 * Metadata for the About dialog, read from package.json rather than repeated in
 * the renderer so the two cannot drift.
 */
ipcMain.handle('get-app-info', () => {
  const pkg = require(path.join(app.getAppPath(), 'package.json'));
  return {
    name: pkg.build?.productName || pkg.name,
    version: app.getVersion(),
    description: pkg.description,
    author: typeof pkg.author === 'string' ? pkg.author : pkg.author?.name,
    license: pkg.license,
    homepage: pkg.homepage,
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    platform: `${process.platform} ${process.arch}`,
    apiLibrary: pkg.dependencies?.['presonus-studiolive-api'] || null,
  };
});

ipcMain.handle('get-fader-filter', () => {
  return mappingEngine.getFaderFilter();
});

ipcMain.handle('set-fader-filter', (_event, filter: 'all' | 'added' | 'mapped') => {
  mappingEngine.setFaderFilter(filter);
});

ipcMain.handle('get-current-preset-path', async () => {
  return currentPresetPath || null;
});

ipcMain.handle('save-preset-to-path', async (_event, presetPath: string) => {
  try {
    if (typeof presetPath !== 'string' || !presetPath) {
      return { success: false, error: 'Preset path is required' };
    }
    // The renderer only ever passes back the path it got from
    // get-current-preset-path, so accept exactly that, or anything inside the
    // profiles directory. Without this the handler is an arbitrary-file-write
    // primitive for any script that reaches the renderer.
    const isCurrent = currentPresetPath !== null
      && path.resolve(presetPath) === path.resolve(currentPresetPath);
    if (!isCurrent && !isWithinDirectory(getProfilesDir(), presetPath)) {
      return { success: false, error: 'Refusing to write outside the profiles directory' };
    }
    const name = path.basename(presetPath, '.json');
    mappingEngine.savePreset(presetPath, name);
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('set-midi-feedback-enabled', async (_event, enabled: boolean) => {
  mappingEngine.setMidiFeedbackEnabled(enabled);
  return { success: true };
});

ipcMain.handle('send-transport', async (_event, action: 'start' | 'stop') => {
  midiManager.sendTransport(action);
  return { success: true };
});

ipcMain.handle('get-midi-device-colors', async () => {
  return mappingEngine.getMidiDeviceColors();
});

ipcMain.handle('set-midi-device-color', async (_event, device: string, color: string) => {
  mappingEngine.setMidiDeviceColor(device, color);
  return { success: true };
});

ipcMain.handle('get-dca-colors', async () => {
  return mappingEngine.getDcaColors();
});

ipcMain.handle('set-dca-color', async (_event, dcaNum: number, color: string) => {
  mappingEngine.setDcaColor(dcaNum, color);
  return { success: true };
});

ipcMain.handle('get-level-visibility', async () => {
  return {
    visibility: mappingEngine.getLevelVisibility(),
    peakHold: mappingEngine.getPeakHold()
  };
});

ipcMain.handle('set-level-visibility', async (_event, v: string) => {
  mappingEngine.setLevelVisibility(v as any);
  return { success: true };
});

ipcMain.handle('set-peak-hold', async (_event, v: boolean) => {
  mappingEngine.setPeakHold(v);
  return { success: true };
});

ipcMain.handle('get-fader-stacking', async () => {
  return mappingEngine.getFaderStacking();
});

ipcMain.handle('set-fader-stacking', async (_event, v: boolean) => {
  mappingEngine.setFaderStacking(v);
  return { success: true };
});

ipcMain.handle('set-channel-input-source', async (_event, type: string, channel: number, source: number) => {
  try {
    if (!mixerManager.isConnected()) {
      return { success: false, error: 'Not connected to mixer' };
    }
    mixerManager.setChannelInputSource(type, channel, source);
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { success: false, error: errorMessage };
  }
});

ipcMain.handle('set-app-mode', async (_event, mode: unknown) => {
  appMode = asAppMode(mode);
  return { success: true, mode: appMode };
});

ipcMain.handle('get-channel-switches', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) return null;
    return mixerManager.getChannelSwitches(type, channel);
  } catch (error) {
    return null;
  }
});

ipcMain.handle(
  'set-channel-switch',
  async (_event, type: string, channel: number, name: unknown, state: unknown) => {
    try {
      if (!mixerManager.isConnected()) {
        return { success: false, error: 'Not connected to mixer' };
      }

      const decision = decideSwitchWrite(appMode, name);
      if (!decision.allowed) {
        return { success: false, error: decision.error };
      }

      mixerManager.setChannelSwitch(type, channel, decision.switchName, Boolean(state));
      return { success: true, state: Boolean(state) };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMessage };
    }
  }
);

ipcMain.handle('get-preamp-gain', async (_event, type: string, channel: number) => {
  try {
    if (!mixerManager.isConnected()) return null;
    return {
      gain: mixerManager.getPreampGain(type, channel),
      range: mixerManager.getPreampGainRange(type, channel),
    };
  } catch (error) {
    return null;
  }
});

// Gain is Edit-mode only. It is not a performance control — you ride the
// fader, not the preamp — and a mis-set gain on a live channel is the one
// change here that can produce feedback.
ipcMain.handle(
  'set-preamp-gain',
  async (_event, type: string, channel: number, decibels: unknown) => {
    try {
      if (!mixerManager.isConnected()) {
        return { success: false, error: 'Not connected to mixer' };
      }
      const decision = decideGainWrite(appMode, decibels);
      if (!decision.allowed) {
        return { success: false, error: decision.error };
      }
      mixerManager.setPreampGain(type, channel, decision.decibels);
      return { success: true, gain: mixerManager.getPreampGain(type, channel) };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMessage };
    }
  }
);

ipcMain.handle('get-channel-presets', async () => {
  try {
    if (!mixerManager.isConnected()) return [];
    return await mixerManager.getChannelPresets();
  } catch (error) {
    return [];
  }
});

// Recalling a preset rewrites the channel's processing and cannot be undone, so
// it is barred in Run mode alongside phantom power and polarity.
ipcMain.handle(
  'recall-channel-preset',
  async (_event, type: string, channel: number, presetFile: unknown) => {
    try {
      if (!mixerManager.isConnected()) {
        return { success: false, error: 'Not connected to mixer' };
      }
      const decision = decidePresetRecall(appMode, presetFile);
      if (!decision.allowed) {
        return { success: false, error: decision.error };
      }
      await mixerManager.recallChannelPreset(type, channel, decision.presetFile);
      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMessage };
    }
  }
);

ipcMain.handle('open-docs', async () => {
  const liveUrl = 'https://sandinak.github.io/studiolive-midi-controller/';

  // Try live docs first with a 3-second timeout
  const liveReachable = await new Promise<boolean>((resolve) => {
    const https = require('https');
    const req = https.request(liveUrl, { method: 'HEAD', timeout: 3000 }, (res: any) => {
      resolve(res.statusCode >= 200 && res.statusCode < 400);
      res.resume();
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });

  if (liveReachable) {
    await shell.openExternal(liveUrl);
    return { success: true };
  }

  // Fall back to local copy
  const localPath = path.join(app.getAppPath(), 'docs', 'index.html');
  const err = await shell.openPath(localPath);
  return { success: !err, error: err || 'Docs not available (offline and no local copy)' };
});

ipcMain.handle('get-changelog', async () => {
  try {
    const fs = require('fs');
    const candidates = [
      path.join(app.getAppPath(), 'CHANGELOG.md'),
      path.join(__dirname, '../../CHANGELOG.md'),
      path.join(__dirname, '../../../CHANGELOG.md'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return { success: true, content: fs.readFileSync(p, 'utf8') };
      }
    }
    return { success: false, error: 'CHANGELOG.md not found' };
  } catch (e: any) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('check-for-updates', async () => {
  const https = require('https');
  const currentVersion: string = require('../../package.json').version;

  const MAX_RESPONSE_SIZE = 1_048_576; // 1 MB per request

  /** Fetch a GitHub API path and return the parsed JSON, or null on any error. */
  function fetchGitHubJson(apiPath: string): Promise<any> {
    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: 'api.github.com',
          path: apiPath,
          method: 'GET',
          headers: { 'User-Agent': 'StudioLive-MIDI-Controller' },
        },
        (res: any) => {
          let data = '';
          let aborted = false;

          res.on('data', (chunk: any) => {
            data += chunk;
            if (data.length > MAX_RESPONSE_SIZE && !aborted) {
              aborted = true;
              req.destroy();
              resolve(null);
            }
          });

          res.on('end', () => {
            if (aborted) return;
            try { resolve(JSON.parse(data)); } catch { resolve(null); }
          });
        }
      );

      req.on('error', () => resolve(null));
      req.setTimeout(5000, () => { req.destroy(); resolve(null); });
      req.end();
    });
  }

  try {
    // Fetch releases/latest (for release notes + download URL) AND tags (catches
    // versions pushed as git tags before a formal Release is published on GitHub)
    const [releaseData, tagsData] = await Promise.all([
      fetchGitHubJson('/repos/sandinak/studiolive-midi-controller/releases/latest'),
      fetchGitHubJson('/repos/sandinak/studiolive-midi-controller/tags?per_page=5'),
    ]);

    const { latestVersion, downloadUrl, releaseNotes } = pickLatestVersion(releaseData, tagsData);
    const updateAvailable = compareVersions(latestVersion, currentVersion) > 0;

    return {
      success: true,
      currentVersion,
      latestVersion,
      updateAvailable,
      downloadUrl,
      releaseNotes,
    };
  } catch (error) {
    return {
      success: false,
      currentVersion,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

// ─── Console configuration backup and restore ──────────────────────────────
//
// These are the only handlers that move whole documents rather than single
// parameters, and restore is the most destructive operation in the app. The
// shape reflects that: a restore is planned and applied in two separate calls,
// and the plan is held here between them so the renderer cannot hand back
// something it has edited.

/** The plan from the last `plan-console-restore`, awaiting an apply. */
let pendingRestore: { plan: RestorePlan; file: string } | null = null;

/** Resolve the transfer client, or an error explaining why not. */
function documentClient() {
  if (!mixerManager.isConnected()) {
    return { error: 'Not connected to a mixer' } as const;
  }
  const client = mixerManager.getDocumentClient();
  if (!client) {
    return { error: 'This build of the mixer API does not support document transfer' } as const;
  }
  return { client } as const;
}

ipcMain.handle('backup-console', async () => {
  const gate = decideConsoleTransfer(appMode, 'backup');
  if (!gate.allowed) return { success: false, error: gate.error };

  const resolved = documentClient();
  if ('error' in resolved) return { success: false, error: resolved.error };

  try {
    const model = String(mixerManager.getMixerModel() || 'console')
      .replace(/[^A-Za-z0-9]+/g, '') || 'console';
    const stamp = new Date().toISOString().slice(0, 10);

    const result = await dialog.showSaveDialog(mainWindow!, {
      title: 'Back Up Console',
      defaultPath: path.join(app.getPath('documents'), `${model}_${stamp}.bak`),
      filters: [{ name: 'Console Backup', extensions: ['bak'] }],
    });
    if (result.canceled || !result.filePath) {
      return { success: false, cancelled: true };
    }

    const capture = await mixerManager.withQuietConsole(() =>
      captureBackup(transportFromClient(resolved.client), {
      onProgress: (progress) => {
        mainWindow?.webContents.send('console-transfer-progress', {
          operation: 'backup', ...progress,
        });
        },
      }));

    fs.writeFileSync(result.filePath, capture.archive);

    return {
      success: true,
      path: result.filePath,
      documents: capture.paths.length,
      projects: capture.projects,
      hasUserContent: capture.hasUserContent,
      failures: capture.failures,
      unknownFloatKeys: capture.unknownFloatKeys,
      bytes: capture.archive.length,
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('inspect-backup', async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Open Console Backup',
      properties: ['openFile'],
      filters: [{ name: 'Console Backup', extensions: ['bak'] }],
    });
    if (result.canceled || !result.filePaths[0]) return { success: false, cancelled: true };
    const file = result.filePaths[0];
    const summary = summariseBackup(readBackupFile(file));
    return { success: true, path: file, summary };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('plan-console-restore', async (_event, options?: { includeFactoryLibrary?: boolean }) => {
  const gate = decideConsoleTransfer(appMode, 'restore');
  if (!gate.allowed) return { success: false, error: gate.error };

  const resolved = documentClient();
  if ('error' in resolved) return { success: false, error: resolved.error };

  try {
    const chosen = await dialog.showOpenDialog(mainWindow!, {
      title: 'Restore Console From Backup',
      properties: ['openFile'],
      filters: [{ name: 'Console Backup', extensions: ['bak'] }],
    });
    if (chosen.canceled || !chosen.filePaths[0]) return { success: false, cancelled: true };
    const file = chosen.filePaths[0];

    const backup = readBackupFile(file);
    const base = transportFromClient(resolved.client);
    const plan = await planRestore(backup, restoreTransportFromClient(base, resolved.client), {
      includeFactoryLibrary: options?.includeFactoryLibrary === true,
    });

    pendingRestore = { plan, file };

    // The buffers are megabytes and the renderer has no use for them; it needs
    // enough to describe the change and ask for confirmation.
    return {
      success: true,
      path: file,
      writes: plan.writes.map((w) => ({
        consolePath: w.consolePath,
        kind: w.kind,
        overwrites: w.overwrites,
        existingTitle: w.existingTitle,
        bytes: w.ubjson.length,
      })),
      skipped: plan.skipped,
      projects: plan.projects,
      missingProjects: plan.missingProjects,
      totalBytes: plan.totalBytes,
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('apply-console-restore', async (_event, confirmation?: { allowOverwrite?: boolean }) => {
  const gate = decideConsoleTransfer(appMode, 'restore');
  if (!gate.allowed) return { success: false, error: gate.error };

  if (!pendingRestore) {
    return { success: false, error: 'No restore has been planned — choose a backup first' };
  }

  const resolved = documentClient();
  if ('error' in resolved) return { success: false, error: resolved.error };

  const { plan, file } = pendingRestore;
  // Consumed either way: a plan is a snapshot of the console as it was listed,
  // and re-applying a stale one would report creates for slots now occupied.
  pendingRestore = null;

  try {
    const base = transportFromClient(resolved.client);
    const result = await mixerManager.withQuietConsole(() =>
      executeRestore(plan, restoreTransportFromClient(base, resolved.client), {
      allowOverwrite: confirmation?.allowOverwrite === true,
      onProgress: (progress) => {
        mainWindow?.webContents.send('console-transfer-progress', {
          operation: 'restore', done: progress.done, total: progress.total,
          path: progress.consolePath,
        });
        },
      }));
    return { success: true, path: file, written: result.written, failures: result.failures };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
});
