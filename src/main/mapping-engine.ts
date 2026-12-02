// Mapping Engine - Translates MIDI messages to mixer commands

import type { MidiMessage, MixerCommand, MidiMapping, MappingPreset } from '../shared/types';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';

export class MappingEngine extends EventEmitter {
  private mappings: MidiMapping[] = [];
  private currentPreset: string | null = null;
  private currentPresetPath: string | null = null;
  private preferredMixerIp: string | null = null;
  private preferredMixerModel: string | null = null;
  private preferredMixerDeviceName: string | null = null;
  private preferredMixerSerial: string | null = null;
  private preferredMidiDevices: string[] = [];
  private midiDeviceColors: Record<string, string> = {};
  private dcaColors: Record<string, string> = {};
  private faderFilter: 'all' | 'added' | 'mapped' = 'all';
  private midiFeedbackEnabled: boolean = true;
  private levelVisibility: 'none' | 'indicator' | 'meter' = 'none';
  private peakHold: boolean = false;
  private faderStacking: boolean = false;
  private controlSurfaces: boolean = true;
  private surfaceAssignment: NonNullable<MappingPreset['surfaceAssignment']> = {};

  // O(1) lookup structures — rebuilt on every mappings mutation
  private midiLookup: Map<string, MidiMapping> = new Map();
  private noteValueMappings: MidiMapping[] = [];   // range-based — must linear-scan
  private volumeLookup: Map<string, MidiMapping> = new Map();

  constructor() {
    super();
  }

  // ---------------------------------------------------------------------------
  // Lookup table management
  // ---------------------------------------------------------------------------

  /**
   * Rebuild all O(1) lookup structures from the current mappings array.
   * Must be called whenever this.mappings changes.
   */
  private rebuildLookup(): void {
    this.midiLookup.clear();
    this.noteValueMappings = [];
    this.volumeLookup.clear();

    for (const m of this.mappings) {
      // ---- MIDI lookup (for translateMidiToMixer) ----
      const device = m.midi.device ?? '';

      if (m.midi.type === 'cc') {
        // Key includes device so per-device mappings don't overwrite global ones
        const key = `cc-${device}-${m.midi.channel}-${m.midi.controller}`;
        this.midiLookup.set(key, m);
      } else if (
        m.midi.type === 'note' ||
        m.midi.type === 'note-on' ||
        m.midi.type === 'note-off' ||
        m.midi.type === 'note-toggle'
      ) {
        const key = `note-${device}-${m.midi.channel}-${m.midi.note}`;
        this.midiLookup.set(key, m);
      } else if (m.midi.type === 'note-value') {
        // Range-based — cannot use a single Map key; kept in a separate small list
        this.noteValueMappings.push(m);
      }

      // ---- Volume lookup (for MIDI feedback on level events) ----
      if (m.mixer.action === 'volume' && 'type' in m.mixer.channel) {
        const chType = ((m.mixer.channel as any).type || 'LINE').toUpperCase();
        const chNum  = (m.mixer.channel as any).channel;
        if (chNum !== undefined) {
          this.volumeLookup.set(`${chType}-${chNum}`, m);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Preset management
  // ---------------------------------------------------------------------------

  /**
   * Load a mapping preset from file
   */
  loadPreset(presetPath: string): void {
    try {
      // Reject oversized files before reading
      const MAX_PRESET_SIZE = 5_242_880; // 5 MB
      const stat = fs.statSync(presetPath);
      if (stat.size > MAX_PRESET_SIZE) {
        throw new Error(`Preset file too large: ${stat.size} bytes`);
      }

      const data = fs.readFileSync(presetPath, 'utf-8');
      const preset: MappingPreset = JSON.parse(data);

      // Basic schema validation
      if (!preset || typeof preset !== 'object') {
        throw new Error('Invalid preset: not an object');
      }
      if (!Array.isArray(preset.mappings)) {
        throw new Error('Invalid preset: mappings must be an array');
      }
      if (typeof preset.name !== 'string' || !preset.name) {
        throw new Error('Invalid preset: name is required');
      }

      this.mappings = preset.mappings;
      this.currentPreset = preset.name;
      this.currentPresetPath = presetPath;
      this.preferredMixerIp = preset.mixerIp || null;
      this.preferredMixerModel = preset.mixerModel || null;
      this.preferredMixerDeviceName = preset.mixerDeviceName || null;
      this.preferredMixerSerial = preset.mixerSerial || null;
      // Support both new midiDevices array and legacy midiDevice string
      if (preset.midiDevices && preset.midiDevices.length > 0) {
        this.preferredMidiDevices = preset.midiDevices;
      } else if (preset.midiDevice) {
        this.preferredMidiDevices = [preset.midiDevice];
      } else {
        this.preferredMidiDevices = [];
      }
      this.faderFilter = preset.faderFilter || 'all';
      this.midiFeedbackEnabled = preset.midiFeedbackEnabled !== undefined ? preset.midiFeedbackEnabled : true;
      this.midiDeviceColors = preset.midiDeviceColors || {};
      this.dcaColors = preset.dcaColors || {};
      this.levelVisibility = preset.levelVisibility || 'none';
      this.peakHold = preset.peakHold || false;
      this.faderStacking = preset.faderStacking || false;
      this.controlSurfaces = preset.controlSurfaces !== false;
      this.surfaceAssignment = sanitizeAssignment(preset.surfaceAssignment);

      this.rebuildLookup();
      this.emit('preset-loaded', preset);
    } catch (error) {
      this.emit('error', error);
      throw new Error(`Failed to load preset: ${error}`);
    }
  }

  /**
   * Save current mappings as a preset
   */
  savePreset(presetPath: string, name: string, description?: string): void {
    const preset: MappingPreset = {
      name,
      version: '1.0',
      description,
      mixerIp: this.preferredMixerIp || undefined,
      mixerModel: this.preferredMixerModel || undefined,
      mixerDeviceName: this.preferredMixerDeviceName || undefined,
      mixerSerial: this.preferredMixerSerial || undefined,
      midiDevices: this.preferredMidiDevices.length > 0 ? this.preferredMidiDevices : undefined,
      midiDeviceColors: Object.keys(this.midiDeviceColors).length > 0 ? this.midiDeviceColors : undefined,
      dcaColors: Object.keys(this.dcaColors).length > 0 ? this.dcaColors : undefined,
      faderFilter: this.faderFilter,
      midiFeedbackEnabled: this.midiFeedbackEnabled,
      levelVisibility: this.levelVisibility !== 'none' ? this.levelVisibility : undefined,
      peakHold: this.peakHold || undefined,
      faderStacking: this.faderStacking || undefined,
      // Only written when off, so presets from before this field read as on.
      controlSurfaces: this.controlSurfaces ? undefined : false,
      surfaceAssignment: Object.keys(this.surfaceAssignment).length > 0 ? this.surfaceAssignment : undefined,
      mappings: this.mappings
    };

    try {
      // Ensure presets directory exists
      const presetsDir = path.dirname(presetPath);
      if (!fs.existsSync(presetsDir)) {
        fs.mkdirSync(presetsDir, { recursive: true });
      }

      fs.writeFileSync(presetPath, JSON.stringify(preset, null, 2));
      this.currentPreset = name;
      this.currentPresetPath = presetPath;
      this.emit('preset-saved', preset);
    } catch (error) {
      this.emit('error', error);
      throw new Error(`Failed to save preset: ${error}`);
    }
  }

  /**
   * Auto-save current preset (if one is loaded)
   */
  autoSavePreset(): void {
    if (this.currentPresetPath && this.currentPreset) {
      try {
        this.savePreset(this.currentPresetPath, this.currentPreset);
        // Auto-save successful
      } catch (error) {
        console.error('Failed to auto-save preset:', error);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Mapping CRUD
  // ---------------------------------------------------------------------------

  /**
   * Add a new mapping
   */
  addMapping(mapping: MidiMapping): void {
    this.mappings.push(mapping);
    this.rebuildLookup();
    this.emit('mapping-added', mapping);
  }

  /**
   * Remove a mapping by index
   */
  removeMapping(index: number): void {
    if (index >= 0 && index < this.mappings.length) {
      const removed = this.mappings.splice(index, 1)[0];
      this.rebuildLookup();
      this.emit('mapping-removed', removed);
    }
  }

  /**
   * Update a mapping by index
   */
  updateMapping(index: number, mapping: MidiMapping): void {
    if (index >= 0 && index < this.mappings.length) {
      this.mappings[index] = mapping;
      this.rebuildLookup();
      this.emit('mapping-updated', mapping);
    }
  }

  /**
   * Clear all mappings
   */
  clearMappings(): void {
    this.mappings = [];
    this.rebuildLookup();
    this.emit('mappings-cleared');
  }

  /**
   * Get all current mappings.
   * Returns the internal array directly — callers must not mutate it.
   * (IPC sends a structured-clone copy automatically; internal callers only read.)
   */
  getMappings(): MidiMapping[] {
    return this.mappings;
  }

  /**
   * Find the volume mapping for a given channel type + number in O(1).
   * Used for MIDI feedback when the mixer reports a level change.
   */
  findVolumeMapping(channelType: string, channelNumber: number): MidiMapping | undefined {
    return this.volumeLookup.get(`${channelType.toUpperCase()}-${channelNumber}`);
  }

  // ---------------------------------------------------------------------------
  // MIDI → Mixer translation
  // ---------------------------------------------------------------------------

  /**
   * Translate a MIDI message to a mixer command.
   * Uses pre-built Maps for O(1) lookup on CC and note messages.
   */
  translateMidiToMixer(midiMessage: MidiMessage): MixerCommand | null {
    let mapping: MidiMapping | undefined;
    const msgDevice = midiMessage.device ?? '';

    if (midiMessage.type === 'cc') {
      // Try device-specific mapping first, then global (empty device)
      mapping =
        this.midiLookup.get(`cc-${msgDevice}-${midiMessage.channel}-${midiMessage.controller}`) ??
        this.midiLookup.get(`cc--${midiMessage.channel}-${midiMessage.controller}`);

    } else if (midiMessage.type === 'note_on' || midiMessage.type === 'note_off') {
      // Try device-specific, then global
      mapping =
        this.midiLookup.get(`note-${msgDevice}-${midiMessage.channel}-${midiMessage.note}`) ??
        this.midiLookup.get(`note--${midiMessage.channel}-${midiMessage.note}`);

      // Note-value range mappings — still need a linear scan (small list)
      if (!mapping && midiMessage.type === 'note_on' && midiMessage.note !== undefined) {
        mapping = this.noteValueMappings.find(m => {
          if (m.midi.device && m.midi.device !== msgDevice) return false;
          return (
            m.midi.channel === midiMessage.channel &&
            midiMessage.note! >= ((m.midi as any).noteMin ?? 0) &&
            midiMessage.note! <= ((m.midi as any).noteMax ?? 127)
          );
        });
      }
    }

    if (!mapping) {
      return null;
    }

    // Build mixer command
    const command: MixerCommand = {
      action: mapping.mixer.action,
      channel: mapping.mixer.channel
    };

    // Carry which switch a 'switch' mapping targets through to the executor.
    if (mapping.mixer.action === 'switch') {
      command.switchName = mapping.mixer.switch;
    }

    // Handle different action types
    switch (mapping.mixer.action) {
      case 'gain':
      case 'volume':
      case 'pan': {
        let scaledValue: number;

        if (mapping.midi.type === 'note-value' && midiMessage.note !== undefined) {
          const noteMin = (mapping.midi as any).noteMin || 24;
          const noteMax = (mapping.midi as any).noteMax || 60;
          const noteRange = noteMax - noteMin;
          const [rangeMin, rangeMax] = mapping.mixer.range ||
            (mapping.mixer.action === 'gain' ? [0, 60] : [0, 100]);
          scaledValue = rangeMin + ((midiMessage.note - noteMin) / noteRange) * (rangeMax - rangeMin);
          scaledValue = Math.max(rangeMin, Math.min(rangeMax, scaledValue));
        } else {
          // Gain is in decibels over the console's own 0-60 range; everything
          // else is a 0-100 percentage. A mapping can narrow either, which for
          // gain is the difference between a controller sweep reaching a
          // sensible maximum and reaching +60 dB.
          const defaultRange: [number, number] =
            mapping.mixer.action === 'gain' ? [0, 60] : [0, 100];
          const [min, max] = mapping.mixer.range || defaultRange;
          scaledValue = min + (midiMessage.value / 127) * (max - min);
        }

        command.value = scaledValue;
        break;
      }
      case 'mute':
      case 'solo':
      case 'mutegroup':
      case 'switch': {
        let shouldActivate = false;

        if (mapping.midi.type === 'cc') {
          const threshold = (mapping.midi as any).threshold !== undefined ? (mapping.midi as any).threshold : 64;
          shouldActivate = midiMessage.value >= threshold;
        } else {
          shouldActivate = midiMessage.type === 'note_on';
        }

        if ((mapping.midi as any).invert) {
          shouldActivate = !shouldActivate;
        }

        command.toggle = shouldActivate;
        break;
      }
    }

    return command;
  }

  // ---------------------------------------------------------------------------
  // Accessors
  // ---------------------------------------------------------------------------

  getCurrentPreset(): string | null {
    return this.currentPreset;
  }

  getPreferredMixerIp(): string | null {
    return this.preferredMixerIp;
  }

  setPreferredMixerIp(ip: string): void {
    this.preferredMixerIp = ip;
    this.autoSavePreset();
  }

  getPreferredMixerModel(): string | null { return this.preferredMixerModel; }
  getPreferredMixerDeviceName(): string | null { return this.preferredMixerDeviceName; }
  getPreferredMixerSerial(): string | null { return this.preferredMixerSerial; }

  /** Save mixer metadata alongside the IP — single auto-save call for all fields. */
  setPreferredMixerInfo(ip: string, model: string | null, deviceName: string | null, serial: string | null): void {
    this.preferredMixerIp = ip;
    this.preferredMixerModel = model;
    this.preferredMixerDeviceName = deviceName;
    this.preferredMixerSerial = serial;
    this.autoSavePreset();
  }

  /**
   * Switch to a fresh preset for a different mixer. Clears mappings and
   * per-mixer state (DCA colors), writes a new preset file, and makes it the
   * active preset. The previous preset file on disk is left untouched.
   * MIDI-controller state (devices, colors, feedback prefs, display prefs)
   * carries over since those belong to the user's setup, not the mixer.
   */
  createPresetForMixer(
    presetPath: string,
    name: string,
    ip: string,
    model: string | null,
    deviceName: string | null,
    serial: string | null,
  ): void {
    this.mappings = [];
    this.rebuildLookup();
    this.dcaColors = {};
    // Point at the new mixer WITHOUT auto-saving to the previous preset path.
    this.preferredMixerIp = ip;
    this.preferredMixerModel = model;
    this.preferredMixerDeviceName = deviceName;
    this.preferredMixerSerial = serial;
    // savePreset updates currentPreset + currentPresetPath so subsequent
    // auto-saves land in the new file.
    this.savePreset(presetPath, name);
    this.emit('preset-loaded', { name, mappings: [] });
  }

  /**
   * Check if a mixer matches the preset's stored mixer identity.
   * Returns null if no mixer is stored in the preset (first use).
   * Matches on serial number (unique per device) when available,
   * falls back to model + IP comparison.
   */
  checkMixerMatch(serial: string | null, model: string | null, ip: string): { match: boolean; presetMixer: { serial?: string; model?: string; ip?: string; deviceName?: string } } | null {
    // No mixer stored in preset — this is the first connection
    if (!this.preferredMixerSerial && !this.preferredMixerIp) return null;

    const presetMixer = {
      serial: this.preferredMixerSerial || undefined,
      model: this.preferredMixerModel || undefined,
      ip: this.preferredMixerIp || undefined,
      deviceName: this.preferredMixerDeviceName || undefined,
    };

    // Serial is the authoritative identifier if both sides have it
    if (serial && this.preferredMixerSerial) {
      return { match: serial === this.preferredMixerSerial, presetMixer };
    }

    // Fallback: match on model (different models have incompatible channel layouts)
    if (model && this.preferredMixerModel && model !== this.preferredMixerModel) {
      return { match: false, presetMixer };
    }

    // Same model (or no model info) and same IP — assume match
    if (ip === this.preferredMixerIp) {
      return { match: true, presetMixer };
    }

    // Same model, different IP — might be same device with new IP
    return { match: false, presetMixer };
  }

  getPreferredMidiDevices(): string[] {
    return [...this.preferredMidiDevices];
  }

  addPreferredMidiDevice(device: string): void {
    if (!this.preferredMidiDevices.includes(device)) {
      this.preferredMidiDevices.push(device);
      this.autoSavePreset();
    }
  }

  removePreferredMidiDevice(device: string): void {
    const before = this.preferredMidiDevices.length;
    this.preferredMidiDevices = this.preferredMidiDevices.filter(d => d !== device);
    if (this.preferredMidiDevices.length < before) {
      this.autoSavePreset();
    }
  }

  /** Backward compat — returns first preferred device */
  getPreferredMidiDevice(): string | null {
    return this.preferredMidiDevices.length > 0 ? this.preferredMidiDevices[0] : null;
  }

  /** Backward compat — adds to list */
  setPreferredMidiDevice(device: string): void {
    this.addPreferredMidiDevice(device);
  }

  getFaderFilter(): 'all' | 'added' | 'mapped' {
    return this.faderFilter;
  }

  setFaderFilter(filter: 'all' | 'added' | 'mapped'): void {
    this.faderFilter = filter;
    this.autoSavePreset();
  }

  getMidiFeedbackEnabled(): boolean {
    return this.midiFeedbackEnabled;
  }

  setMidiFeedbackEnabled(enabled: boolean): void {
    this.midiFeedbackEnabled = enabled;
    this.autoSavePreset();
  }

  getMidiDeviceColors(): Record<string, string> {
    return { ...this.midiDeviceColors };
  }

  setMidiDeviceColor(device: string, color: string): void {
    if (color) {
      this.midiDeviceColors[device] = color;
    } else {
      delete this.midiDeviceColors[device];
    }
    this.autoSavePreset();
  }

  getDcaColors(): Record<string, string> {
    return { ...this.dcaColors };
  }

  setDcaColor(dcaNum: number, color: string): void {
    if (color) {
      this.dcaColors[String(dcaNum)] = color;
    } else {
      delete this.dcaColors[String(dcaNum)];
    }
    this.autoSavePreset();
  }

  getLevelVisibility(): 'none' | 'indicator' | 'meter' {
    return this.levelVisibility;
  }

  setLevelVisibility(v: 'none' | 'indicator' | 'meter'): void {
    this.levelVisibility = v;
    this.autoSavePreset();
  }

  getPeakHold(): boolean {
    return this.peakHold;
  }

  setPeakHold(v: boolean): void {
    this.peakHold = v;
    this.autoSavePreset();
  }

  getControlSurfacesEnabled(): boolean {
    return this.controlSurfaces;
  }

  setControlSurfacesEnabled(v: boolean): void {
    this.controlSurfaces = v;
    this.autoSavePreset();
  }

  getSurfaceAssignment(): NonNullable<MappingPreset['surfaceAssignment']> {
    return { ...this.surfaceAssignment };
  }

  setSurfaceAssignment(a: unknown): void {
    this.surfaceAssignment = { ...this.surfaceAssignment, ...sanitizeAssignment(a) };
    this.autoSavePreset();
  }

  getFaderStacking(): boolean {
    return this.faderStacking;
  }

  setFaderStacking(v: boolean): void {
    this.faderStacking = v;
    this.autoSavePreset();
  }
}

/** Keep only known groups with a known owner — a preset file is user-editable. */
function sanitizeAssignment(a: unknown): NonNullable<MappingPreset['surfaceAssignment']> {
  const out: NonNullable<MappingPreset['surfaceAssignment']> = {};
  if (!a || typeof a !== 'object') return out;
  for (const g of ['strips', 'master', 'select', 'rec'] as const) {
    const v = (a as Record<string, unknown>)[g];
    if (v === 'console' || v === 'daw') out[g] = v;
  }
  return out;
}
