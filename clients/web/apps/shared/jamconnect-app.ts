import {
  JamConnectController,
  Permissions,
  initJamConnector,
  type AppEvent,
  type AudioRoutingState,
  type JamConnectorLike,
  type ModalViewState,
  type PeerInfo,
  type SavedAppSnapshot,
  type TargetPeer,
} from './sdk.ts';
import type { AudioGraphBase } from './audiograph-base.ts';
import {
  ClockLookaheadScheduler,
  computeScheduledLocalAudioTime,
} from './clock-scheduler.ts';
import { Knob } from './controls/knob.ts';
import { LevelMeter } from './controls/level-meter.ts';
import { Switch } from './controls/switch.ts';
import { TabControl } from './controls/tabcontrol.ts';
import { Toggle } from './controls/toggle.ts';
import { Visualizer } from './controls/visualizer.ts';
import { JamTabController } from './jam-tab.ts';
import { ParameterCcBridge } from './param-cc-bridge.ts';
import type { SequencerBase } from './sequencer-base.ts';
import type {
  AudioParameterDefinition,
  InstrumentPatterns,
  JamAppProfileConfig,
  SequencerStep,
} from './types.ts';

export interface ParameterControlsRegistry {
  knobs: Record<string, Knob>;
  switches: Record<string, Switch>;
  toggles: Record<string, Toggle>;
}

/**
 * Returns whether a pattern payload with `localSchema` can be sent to `target`
 * without triggering a `SchemaMismatch` protocol error in `jamconnector-core`.
 *
 * Broadcasts are always safe when `localSchema` is set because the Host router
 * silently filters broadcasts to peers with matching `pattern_schema`.
 */
export function isPatternTargetCompatible(
  localSchema: string | null | undefined,
  target: TargetPeer,
  peers: ReadonlyArray<Pick<PeerInfo, 'peerId' | 'patternSchema'>>,
): boolean {
  if (!localSchema) return false;
  if (target === 'broadcast') return true;
  const targetPeerId = target === 'host' ? 0 : target.peer;
  const dest = peers.find((p) => p.peerId === targetPeerId);
  return dest?.patternSchema === localSchema;
}

const CHROMATIC_NOTE_NAMES = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
] as const;

/**
 * Standard DAW QWERTY-to-piano mapping (physical `KeyboardEvent.code` -> semitone offset from C).
 * Home row (`A..;`) plays white keys; top row (`W, E, T, Y, U, O, P`) plays black keys.
 */
export const KEYBOARD_PIANO_SEMITONE_BY_CODE: Readonly<Record<string, number>> = {
  KeyA: 0, // C
  KeyW: 1, // C#
  KeyS: 2, // D
  KeyE: 3, // D#
  KeyD: 4, // E
  KeyF: 5, // F
  KeyT: 6, // F#
  KeyG: 7, // G
  KeyY: 8, // G#
  KeyH: 9, // A
  KeyU: 10, // A#
  KeyJ: 11, // B
  KeyK: 12, // C (+1 oct)
  KeyO: 13, // C# (+1 oct)
  KeyL: 14, // D (+1 oct)
  KeyP: 15, // D# (+1 oct)
  Semicolon: 16, // E (+1 oct)
};

const KEYBOARD_PIANO_KEY_TO_CODE: Readonly<Record<string, string>> = {
  a: 'KeyA',
  w: 'KeyW',
  s: 'KeyS',
  e: 'KeyE',
  d: 'KeyD',
  f: 'KeyF',
  t: 'KeyT',
  g: 'KeyG',
  y: 'KeyY',
  h: 'KeyH',
  u: 'KeyU',
  j: 'KeyJ',
  k: 'KeyK',
  o: 'KeyO',
  l: 'KeyL',
  p: 'KeyP',
  ';': 'Semicolon',
  z: 'KeyZ',
  x: 'KeyX',
};

export interface KeyboardPianoNote {
  code: string;
  midiNote: number;
  noteName: string;
  pitchClass: string;
  octave: number;
}

/**
 * Resolve a physical key code (e.g. `"KeyA"`, `"KeyW"`) and base octave into a
 * MIDI note and scientific pitch name (e.g. `C3`, MIDI `48`).
 */
export function resolveKeyboardPianoNote(
  code: string,
  baseOctave: number,
): KeyboardPianoNote | null {
  const semitoneOffset = KEYBOARD_PIANO_SEMITONE_BY_CODE[code];
  if (semitoneOffset === undefined) return null;
  const clampedBase = Math.max(0, Math.min(7, Math.floor(baseOctave)));
  const midiNote = Math.max(0, Math.min(127, (clampedBase + 1) * 12 + semitoneOffset));
  const pitchClass = CHROMATIC_NOTE_NAMES[midiNote % 12];
  const octave = Math.floor(midiNote / 12) - 1;
  return {
    code,
    midiNote,
    noteName: `${pitchClass}${octave}`,
    pitchClass,
    octave,
  };
}

/**
 * Resolve a normalized physical key code from a `KeyboardEvent`, falling back
 * to `event.key` when synthetic events omit `code`.
 */
export function resolveKeyboardEventCode(
  event: Pick<KeyboardEvent, 'code' | 'key'>,
): string {
  if (event.code) return event.code;
  const normalized = typeof event.key === 'string' ? event.key.toLowerCase() : '';
  return KEYBOARD_PIANO_KEY_TO_CODE[normalized] ?? '';
}

/**
 * Returns true when the event target is an editable form control or
 * contentEditable element where typing should not trigger piano notes.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export interface KeyboardPianoControllerOptions {
  defaultOctave?: number;
  minOctave?: number;
  maxOctave?: number;
  onNoteDown: (noteName: string, midiNote: number, velocity: number) => void;
  onNoteUp: (noteName: string, midiNote: number, activeNoteCount: number) => void;
  onOctaveChange?: (octave: number) => void;
}

/**
 * Reusable computer-keyboard piano controller (`keydown`/`keyup`/`blur`) shared
 * across all JamConnect web apps, including standalone `JamSessionBridge` apps
 * (`JamBASS`, `JamBREAKZ`) as well as `JamConnectApp` subclasses.
 */
export class KeyboardPianoController {
  private readonly _minOctave: number;
  private readonly _maxOctave: number;
  private readonly _onNoteDown: KeyboardPianoControllerOptions['onNoteDown'];
  private readonly _onNoteUp: KeyboardPianoControllerOptions['onNoteUp'];
  private readonly _onOctaveChange?: KeyboardPianoControllerOptions['onOctaveChange'];

  private _octave: number;
  private _activeNotes = new Map<string, KeyboardPianoNote>();
  private _attached = false;
  private readonly _boundKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
  private readonly _boundKeyUp = (e: KeyboardEvent): void => this.handleKeyUp(e);
  private readonly _boundBlur = (): void => this.releaseAllNotes();

  constructor(options: KeyboardPianoControllerOptions) {
    this._minOctave = Math.max(0, Math.min(7, Math.floor(options.minOctave ?? 0)));
    this._maxOctave = Math.max(this._minOctave, Math.min(7, Math.floor(options.maxOctave ?? 7)));
    this._octave = Math.max(
      this._minOctave,
      Math.min(this._maxOctave, Math.floor(options.defaultOctave ?? 3)),
    );
    this._onNoteDown = options.onNoteDown;
    this._onNoteUp = options.onNoteUp;
    this._onOctaveChange = options.onOctaveChange;
  }

  get octave(): number {
    return this._octave;
  }
  set octave(value: number) {
    if (!Number.isFinite(value)) return;
    const clamped = Math.max(this._minOctave, Math.min(this._maxOctave, Math.floor(value)));
    if (clamped !== this._octave) {
      this._octave = clamped;
      this._onOctaveChange?.(clamped);
    }
  }

  get activeNoteCount(): number {
    return this._activeNotes.size;
  }

  attach(): void {
    if (
      this._attached ||
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    this._attached = true;
    window.addEventListener('keydown', this._boundKeyDown);
    window.addEventListener('keyup', this._boundKeyUp);
    window.addEventListener('blur', this._boundBlur);
  }

  dispose(): void {
    if (!this._attached) return;
    this._attached = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', this._boundKeyDown);
      window.removeEventListener('keyup', this._boundKeyUp);
      window.removeEventListener('blur', this._boundBlur);
    }
    this.releaseAllNotes();
  }

  handleKeyDown(event: KeyboardEvent): void {
    if (event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (isEditableEventTarget(event.target)) {
      return;
    }

    const code = resolveKeyboardEventCode(event);
    if (!code) return;

    if (code === 'KeyZ') {
      this.octave = this._octave - 1;
      return;
    }
    if (code === 'KeyX') {
      this.octave = this._octave + 1;
      return;
    }

    if (this._activeNotes.has(code)) return;

    const resolved = resolveKeyboardPianoNote(code, this._octave);
    if (!resolved) return;

    this._activeNotes.set(code, resolved);
    const velocity = event.shiftKey ? 120 : 100;
    this._onNoteDown(resolved.noteName, resolved.midiNote, velocity);
  }

  handleKeyUp(event: KeyboardEvent): void {
    const code = resolveKeyboardEventCode(event);
    if (!code) return;

    const active = this._activeNotes.get(code);
    if (!active) return;

    this._activeNotes.delete(code);
    this._onNoteUp(active.noteName, active.midiNote, this._activeNotes.size);
  }

  releaseAllNotes(): void {
    if (this._activeNotes.size === 0) return;
    const held = Array.from(this._activeNotes.values());
    this._activeNotes.clear();
    for (const note of held) {
      this._onNoteUp(note.noteName, note.midiNote, 0);
    }
  }
}

/**
 * Unified JamConnect-Rust base application class for Jam303, Jam909, and JamFM.
 *
 * Replaces legacy PeerJS/SystemJS `JamConnectClient` with `JamConnector` +
 * `@jamconnect/web-client`, driving step playback from `ClockLookaheadScheduler`
 * and mapping all synth/FX parameters via `ParameterCcBridge`.
 */
export class JamConnectApp {
  readonly profile: JamAppProfileConfig;
  readonly appName: string;
  readonly audioGraph: AudioGraphBase;
  readonly themeColorName: string;
  readonly ccBridge: ParameterCcBridge;
  readonly controller: JamConnectController;
  readonly jamTab: JamTabController;
  readonly scheduler: ClockLookaheadScheduler;

  currentStep = 0;
  parameterControls: ParameterControlsRegistry = {
    knobs: {},
    switches: {},
    toggles: {},
  };

  /** Guard set while applying remote events to prevent echo broadcasts. */
  isApplyingRemoteUpdate = false;

  displayTempo: HTMLElement | null;
  playLed: HTMLElement | null;
  playBtn: HTMLButtonElement | null;
  stopBtn: HTMLButtonElement | null;
  volumeSlider: HTMLInputElement | null;
  volumeVal: HTMLElement | null;
  tempoSlider: HTMLInputElement | null;
  tempoVal: HTMLInputElement | null;
  swingSlider: HTMLInputElement | null;
  swingVal: HTMLElement | null;
  placeholder: HTMLElement | null;
  displayStep: HTMLElement | null;
  jamBadge: HTMLElement | null;
  midiInputSelect: HTMLSelectElement | null;
  midiInputDot: HTMLElement | null;
  midiOutputSelect: HTMLSelectElement | null;
  midiOutputDot: HTMLElement | null;

  tabControl: TabControl;
  visualizer: Visualizer | null = null;
  vuMeter: LevelMeter | null = null;

  private _sequencer: SequencerBase | null = null;
  private _connector: JamConnectorLike | null = null;
  private _offlinePlaying = false;
  private _offlineBpm: number;
  private _swingPct = 0;
  private _activeAudioStreamTarget: number | null = null;
  private _pendingAudioStreamTarget: number | null = null;
  private _audioStreamSeq = 0;
  private _prevRole: ModalViewState['role'] = 'idle';
  private _keyboardOctave: number;
  private _activeKeyboardNotes = new Map<string, KeyboardPianoNote>();
  private _keyboardListenersAttached = false;
  private readonly _boundHandleKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
  private readonly _boundHandleKeyUp = (e: KeyboardEvent): void => this.handleKeyUp(e);
  private readonly _boundHandleWindowBlur = (): void => this.releaseAllKeyboardNotes();

  constructor(audioGraph: AudioGraphBase, profile: JamAppProfileConfig) {
    this.profile = profile;
    this.appName = profile.appType;
    this.audioGraph = audioGraph;
    this.audioGraph.onAudioInitialized = () => this.onAudioInitialized();
    this.audioGraph.toDestination();

    this.themeColorName = profile.themeColorName || 'emerald';
    this._offlineBpm = profile.defaultBpm ?? 120;
    this._keyboardOctave = Math.max(0, Math.min(7, Math.floor(profile.defaultKeyboardOctave ?? 3)));
    this.ccBridge = new ParameterCcBridge(this.audioGraph.params);
    this.controller = new JamConnectController();

    this.displayTempo = document.getElementById('display-tempo');
    this.playLed = document.getElementById('play-led');
    this.playBtn = document.getElementById('play-btn') as HTMLButtonElement | null;
    this.stopBtn = document.getElementById('stop-btn') as HTMLButtonElement | null;
    this.volumeSlider = document.getElementById('volume-slider') as HTMLInputElement | null;
    this.volumeVal = document.getElementById('volume-val');
    this.tempoSlider = document.getElementById('tempo-slider') as HTMLInputElement | null;
    this.tempoVal = document.getElementById('tempo-val') as HTMLInputElement | null;
    this.swingSlider = document.getElementById('swing-slider') as HTMLInputElement | null;
    this.swingVal = document.getElementById('swing-val');
    this.placeholder = document.getElementById('vis-placeholder');
    if (this.placeholder) {
      this.placeholder.textContent = '[AUDIO ENGINE INACTIVE]';
    }
    this.displayStep = document.getElementById('display-step');
    this.jamBadge = document.getElementById('jam-badge');

    this.midiInputSelect = document.getElementById('midi-input-select') as HTMLSelectElement | null;
    this.midiOutputSelect = document.getElementById('midi-output-select') as HTMLSelectElement | null;
    this.midiInputDot =
      document.getElementById('midi-input-dot') ?? document.getElementById('midi-dot');
    this.midiOutputDot = document.getElementById('midi-output-dot');

    this.tabControl = new TabControl();
    this.tabControl.render();

    const jamTabRoot = document.getElementById(profile.jamTabContainerId ?? 'jam-tab-root');
    this.jamTab = new JamTabController({
      container: jamTabRoot,
      appType: this.appName,
      defaultDisplayName: profile.defaultDisplayName,
      controller: this.controller,
      callbacks: {
        onStartHost: (name) => this.startHostSession(name),
        onStartGuest: (name) => this.startGuestSession(name),
        onDisplayNameChanged: (name) => this.updateDisplayName(name),
        onDisconnect: () => this.disconnectSession(),
        onLatencyCompChanged: (ms) => this.controller.setAudioLatencyCompMs(ms),
        onAssignMixer: (mixerPeerId) => this._assignMixer(mixerPeerId),
        onRequestParamControl: (target) => this.controller.requestParamControl(target),
        onRespondParamControl: (reqId, accepted) =>
          this.controller.respondParamControl(reqId, accepted),
        onRevokeParamControl: (peerId) => this.controller.revokeParamControl(peerId),
        getAudioMixerSource: () => {
          const ctx = this.audioGraph.getAudioContext();
          const sourceNode = this.audioGraph.getMixerSourceNode();
          if (!ctx || !sourceNode) return null;
          return { ctx, sourceNode, label: `${this.jamTab.getDisplayName()} (Local)` };
        },
        getCurrentBpm: () => (this.isConnected ? this._connector!.getClockReading().bpm : this._offlineBpm),
        captureAppSnapshot: () => this.captureAppSnapshot(),
        restoreAppSnapshot: (snapshot) => this.restoreAppSnapshot(snapshot),
      },
    });

    this.controller.subscribe((state) => this._onControllerState(state));

    this.scheduler = new ClockLookaheadScheduler({
      getClockSource: () => {
        if (!this._connector || this.controller.getState().role === 'idle') return null;
        return {
          getClockReading: () => this._connector!.getClockReading(),
          getAudioLatencyCompUs: () => this._connector!.getClockState().audioLatencyCompUs,
        };
      },
      getOfflineState: () => ({ isPlaying: this._offlinePlaying, bpm: this._offlineBpm }),
      getSwingPct: () => this._swingPct,
      getAudioNowSec: () => (typeof Tone !== 'undefined' ? Tone.now() : 0),
      onMirrorBpm: (bpm) => this._mirrorBpmToUiAndTone(bpm),
      onPlayingChanged: (isPlaying) => this.updateTransportUI(isPlaying),
      onStep: (stepIdx, audioTimeSec) => this.playStep(stepIdx, audioTimeSec),
      onDrawStep: (stepIdx, audioTimeSec) => {
        if (typeof Tone !== 'undefined' && Tone.Draw?.schedule) {
          Tone.Draw.schedule(() => this.drawStep(stepIdx, audioTimeSec), audioTimeSec);
        } else {
          this.drawStep(stepIdx, audioTimeSec);
        }
      },
    });

    this.createParameterControls();
  }

  get sequencer(): SequencerBase | null {
    return this._sequencer;
  }
  set sequencer(value: SequencerBase | null) {
    this._sequencer = value;
    if (this._sequencer) {
      this._sequencer.onBpmChangeRequest = (bpm) => this.updateBpm(bpm);
      this._sequencer.onSwingChangeRequest = (swing) => this.updateSwing(swing);
      this._sequencer.onParameterChangeRequest = (deviceName, paramName, paramValue) =>
        this.onParameterChangeRequest(deviceName, paramName, paramValue);
      this._sequencer.onPatternChanged = () => this.broadcastCurrentPattern();
    }
  }

  get connector(): JamConnectorLike | null {
    return this._connector;
  }

  get isConnected(): boolean {
    return Boolean(this._connector && this.controller.getState().role !== 'idle');
  }

  get isSequencerPlaying(): boolean {
    if (this.isConnected) {
      return this._connector!.getClockReading().isPlaying;
    }
    return this._offlinePlaying;
  }

  get hasTransportPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle' || state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_TRANSPORT) !== 0;
  }

  get hasTempoPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle' || state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_TEMPO) !== 0;
  }

  get hasSendCcPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle') return false;
    if (state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_SEND_CC) !== 0;
  }

  get hasSendPatternPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle') return false;
    if (state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_SEND_PATTERN) !== 0;
  }

  /**
   * Initialize the WASM module and create a Host session.
   */
  async startHostSession(displayName: string): Promise<void> {
    try {
      await this.audioGraph.initializeAudio();
      const { JamConnector } = await initJamConnector();
      const host = JamConnector.createHost({
        displayName,
        appType: this.appName,
        appVersion: '0.1.0',
        supportedCc: this.ccBridge.getSupportedCc(),
        patternSchema: this.profile.patternCodec?.schemaVersion ?? null,
        initialBpm: this._offlineBpm,
        defaultGuestPermissions: Permissions.DEFAULT_GUEST | Permissions.CAN_STREAM_AUDIO,
        audioLatencyCompMs: this.controller.getState().audioLatencyCompMs,
      });
      this._attachConnector('host', host);
      await this.controller.createInvite();
    } catch (err) {
      this.jamTab.showError(`Failed to start Host session: ${String(err)}`);
    }
  }

  /**
   * Initialize the WASM module and create a Guest session.
   */
  async startGuestSession(displayName: string): Promise<void> {
    try {
      await this.audioGraph.initializeAudio();
      const { JamConnector } = await initJamConnector();
      const guest = JamConnector.createGuest({
        displayName,
        appType: this.appName,
        appVersion: '0.1.0',
        supportedCc: this.ccBridge.getSupportedCc(),
        patternSchema: this.profile.patternCodec?.schemaVersion ?? null,
        audioLatencyCompMs: this.controller.getState().audioLatencyCompMs,
      });
      this._attachConnector('guest', guest);
    } catch (err) {
      this.jamTab.showError(`Failed to start Guest session: ${String(err)}`);
    }
  }

  updateDisplayName(displayName: string): void {
    if (!this.isConnected) return;
    this.controller.updatePeerProfile({
      displayName,
      appType: this.appName,
      supportedCc: this.ccBridge.getSupportedCc(),
      patternSchema: this.profile.patternCodec?.schemaVersion ?? null,
    });
  }

  disconnectSession(): void {
    this._stopOutboundAudioStream();
    this.audioGraph.setLocalSpeakerMuted(false);
    this._connector?.setRemoteAudioCallback(null);
    this._connector = null;
    this._offlinePlaying = false;
    this.scheduler.reset();
    this.controller.disconnect();
    this.jamTab.resetAudioMixer();
    this.updateTransportUI(false);
  }

  private _attachConnector(role: 'host' | 'guest', connector: JamConnectorLike): void {
    this._connector = connector;
    this._offlinePlaying = false;
    connector.setRemoteAudioCallback((ev) => this.jamTab.handleRemoteAudioEvent(ev));
    this.controller.attachConnector(role, connector);
    connector.setEventCallback((ev) => {
      this.controller.handleEvent(ev);
      this.onAppEvent(ev);
    });
  }

  /**
   * Handle JamConnector events relevant to the instrument app.
   */
  onAppEvent(event: AppEvent): void {
    switch (event.type) {
      case 'peerJoined':
        if (
          this.controller.getState().role === 'host' &&
          this.profile.patternCodec &&
          event.peer.patternSchema === this.profile.patternCodec.schemaVersion
        ) {
          this.broadcastCurrentPattern({ peer: event.peer.peerId }, event.peer);
        }
        break;
      case 'patternReceived':
        this._handlePatternReceived(event.schemaVersion, event.payload);
        break;
      case 'midiReceived':
        this._handleMidiReceived(event.event);
        break;
      case 'audioRoutingChanged':
        void this._syncOutboundAudioStream(event.routing);
        break;
      case 'transportChanged':
        this._mirrorBpmToUiAndTone(event.transport.bpm);
        this.updateTransportUI(event.transport.isPlaying);
        break;
      case 'hostDisconnected':
        this.disconnectSession();
        break;
      default:
        break;
    }
  }

  private _assignMixer(mixerPeerId: number | null): void {
    const enabled = mixerPeerId !== null;
    this.controller.setAudioRouting(enabled, mixerPeerId);
  }

  private _canStreamToTarget(target: number): boolean {
    const state = this.controller.getState();
    return (
      Boolean(this._connector) &&
      state.role !== 'idle' &&
      state.audioRouting.enabled &&
      state.audioRouting.mixerPeerId === target &&
      state.assignedPeerId !== target &&
      (state.role === 'host' || (state.localPermissions & Permissions.CAN_STREAM_AUDIO) !== 0)
    );
  }

  private async _syncOutboundAudioStream(routing: AudioRoutingState): Promise<void> {
    const state = this.controller.getState();
    const canStream =
      Boolean(this._connector) &&
      state.role !== 'idle' &&
      routing.enabled &&
      routing.mixerPeerId !== null &&
      routing.mixerPeerId !== undefined &&
      state.assignedPeerId !== routing.mixerPeerId &&
      (state.role === 'host' || (state.localPermissions & Permissions.CAN_STREAM_AUDIO) !== 0);

    if (!canStream || routing.mixerPeerId === null || routing.mixerPeerId === undefined) {
      this._stopOutboundAudioStream();
      this.audioGraph.setLocalSpeakerMuted(this.controller.isLocalMixer);
      return;
    }

    const target = routing.mixerPeerId;
    if (this._activeAudioStreamTarget === target || this._pendingAudioStreamTarget === target) {
      return;
    }

    if (this._activeAudioStreamTarget !== null && this._activeAudioStreamTarget !== target) {
      this._stopOutboundAudioStream();
    }

    const stream = this.audioGraph.getAudioStream();
    const connector = this._connector;
    if (!stream || !connector) return;

    const seq = ++this._audioStreamSeq;
    this._pendingAudioStreamTarget = target;
    try {
      await connector.startAudioStream(stream, target);
      if (
        this._audioStreamSeq === seq &&
        this._connector === connector &&
        this._canStreamToTarget(target)
      ) {
        this._activeAudioStreamTarget = target;
        this.audioGraph.setLocalSpeakerMuted(true);
      } else {
        const targetStillOwned =
          this._connector === connector &&
          (this._pendingAudioStreamTarget === target || this._activeAudioStreamTarget === target);
        if (!targetStillOwned) {
          try {
            connector.stopAudioStream(target);
          } catch {
            // Ignore teardown errors for superseded/disconnected stream.
          }
        }
      }
    } catch (err) {
      if (this._audioStreamSeq === seq && this._connector === connector) {
        this.jamTab.showError(`Audio stream notice: ${String(err)}`);
      }
    } finally {
      if (this._audioStreamSeq === seq) {
        this._pendingAudioStreamTarget = null;
      }
    }
  }

  private _stopOutboundAudioStream(): void {
    this._audioStreamSeq += 1;
    const target = this._activeAudioStreamTarget;
    if (target !== null) {
      try {
        this._connector?.stopAudioStream(target);
      } catch {
        // Ignore teardown errors.
      }
    }
    this._activeAudioStreamTarget = null;
    this._pendingAudioStreamTarget = null;
  }

  private _onControllerState(state: ModalViewState): void {
    if (this.playBtn) {
      this.playBtn.disabled = !this.hasTransportPermission;
    }
    if (this.stopBtn) {
      this.stopBtn.disabled = !this.hasTransportPermission;
    }
    if (this.tempoSlider) {
      this.tempoSlider.disabled = !this.hasTempoPermission;
    }
    if (this.tempoVal) {
      this.tempoVal.disabled = !this.hasTempoPermission;
    }

    if (this.jamBadge) {
      if (state.role !== 'idle') {
        this.jamBadge.classList.remove('hidden');
        this.jamBadge.textContent = state.role === 'host' ? 'HOST JAM' : 'GUEST JAM';
      } else {
        this.jamBadge.classList.add('hidden');
      }
    }

    if (this._prevRole !== 'idle' && state.role === 'idle') {
      this._stopOutboundAudioStream();
    }
    this._prevRole = state.role;

    void this._syncOutboundAudioStream(state.audioRouting);
  }

  private _handlePatternReceived(schemaVersion: string, payload: number[]): void {
    const codec = this.profile.patternCodec;
    if (!codec || !this._sequencer) return;
    const accepted = [codec.schemaVersion, ...(codec.acceptedSchemaVersions ?? [])];
    if (!accepted.includes(schemaVersion)) return;

    const decoded = codec.decode(Uint8Array.from(payload), schemaVersion);
    if (!decoded) return;

    this.isApplyingRemoteUpdate = true;
    this._sequencer.isApplyingRemoteUpdate = true;
    try {
      this._sequencer.instrumentPatterns = decoded.patterns as InstrumentPatterns;
      this._sequencer.refresh();
      this.updateSwing(decoded.swingPct);
    } finally {
      this._sequencer.isApplyingRemoteUpdate = false;
      this.isApplyingRemoteUpdate = false;
    }
  }

  private _handleMidiReceived(ev: Extract<AppEvent, { type: 'midiReceived' }>['event']): void {
    if (ev.kind === 'controlChange') {
      // Honor explicit peer-to-peer parameter control consent (#47): only mutate
      // local synth parameters when `isTargeted === true`.
      if (ev.isTargeted !== true) return;
      const update = this.ccBridge.decodeCcToParam(ev.cc, ev.value, ev.is14bit);
      if (!update) return;
      this.isApplyingRemoteUpdate = true;
      try {
        this.applyDeviceParameterChange(update.parameterId, update.value);
      } finally {
        this.isApplyingRemoteUpdate = false;
      }
    } else if (ev.kind === 'note' && this.profile.noteBridge) {
      const nowPerfUs = performance.now() * 1000;
      const audioNowSec = typeof Tone !== 'undefined' ? Tone.now() : 0;
      const scheduledAudioTimeSec = computeScheduledLocalAudioTime(
        ev.scheduledLocalTimeUs,
        nowPerfUs,
        audioNowSec,
      );
      this.profile.noteBridge.onRemoteMidiNote({
        sender: ev.sender,
        channel: ev.channel,
        note: ev.note,
        velocity: ev.velocity,
        isOn: ev.isOn,
        scheduledAudioTimeSec,
        isSequencerPlaying: this.isSequencerPlaying,
      });
    }
  }

  /**
   * Encode and broadcast the current sequencer pattern + swing via `sendPattern`.
   */
  broadcastCurrentPattern(target: TargetPeer = 'broadcast', knownPeer?: PeerInfo): void {
    if (this.isApplyingRemoteUpdate || !this.isConnected || !this.hasSendPatternPermission) return;
    const codec = this.profile.patternCodec;
    if (!codec || !this._sequencer) return;
    const statePeers = this.controller.getState().peers;
    const peers =
      knownPeer && !statePeers.some((p) => p.peerId === knownPeer.peerId)
        ? [...statePeers, knownPeer]
        : statePeers;
    if (!isPatternTargetCompatible(codec.schemaVersion, target, peers)) {
      return;
    }
    const bytes = codec.encode({
      patterns: this._sequencer.instrumentPatterns,
      swingPct: this._swingPct,
    });
    this._connector?.sendPattern(target, this.appName, codec.schemaVersion, bytes);
  }

  /**
   * Captures full local instrument state for serverless Jam Hibernation (#81).
   */
  captureAppSnapshot(): SavedAppSnapshot {
    const rawPatterns = this._sequencer?.instrumentPatterns ?? {};
    const rawParams = this.audioGraph.getParameterValues();
    const volume = this.volumeSlider ? Number(this.volumeSlider.value) : Math.round(this.audioGraph.volume * 100);
    return {
      appType: this.appName,
      bpm: this.isConnected ? this._connector!.getClockReading().bpm : this._offlineBpm,
      swingPct: this._swingPct,
      volume: Number.isFinite(volume) ? Math.max(0, Math.min(100, volume)) : 100,
      state: {
        patterns: JSON.parse(JSON.stringify(rawPatterns)) as Record<string, unknown>,
        parameters: JSON.parse(JSON.stringify(rawParams)) as Record<string, unknown>,
        presetName: this._sequencer?.presetSelect?.value ?? null,
      },
    };
  }

  /**
   * Restores a hibernated snapshot without echoing parameter CC updates back to
   * the session; broadcasts the restored pattern once if connected and permitted.
   */
  restoreAppSnapshot(snapshot: SavedAppSnapshot): void {
    this.isApplyingRemoteUpdate = true;
    if (this._sequencer) {
      this._sequencer.isApplyingRemoteUpdate = true;
    }
    try {
      if (typeof snapshot.volume === 'number' && Number.isFinite(snapshot.volume)) {
        if (this.volumeSlider) this.volumeSlider.value = String(Math.round(snapshot.volume));
        this.updateVolume(snapshot.volume);
      }
      if (typeof snapshot.bpm === 'number' && Number.isFinite(snapshot.bpm)) {
        this._offlineBpm = Math.max(30, Math.min(300, Math.round(snapshot.bpm)));
        this._mirrorBpmToUiAndTone(this._offlineBpm);
      }
      if (typeof snapshot.swingPct === 'number' && Number.isFinite(snapshot.swingPct)) {
        this.updateSwing(snapshot.swingPct);
      }

      const rawParams = snapshot.state?.parameters;
      if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
        for (const [deviceName, deviceParams] of Object.entries(
          rawParams as Record<string, unknown>,
        )) {
          if (!deviceParams || typeof deviceParams !== 'object' || Array.isArray(deviceParams)) {
            continue;
          }
          for (const [paramName, value] of Object.entries(
            deviceParams as Record<string, unknown>,
          )) {
            this.applyDeviceParameterChange(`${deviceName}.${paramName}`, value);
          }
        }
      }

      const rawPatterns = snapshot.state?.patterns;
      if (
        this._sequencer &&
        rawPatterns &&
        typeof rawPatterns === 'object' &&
        !Array.isArray(rawPatterns)
      ) {
        this._sequencer.instrumentPatterns = JSON.parse(
          JSON.stringify(rawPatterns),
        ) as InstrumentPatterns;
        this._sequencer.refresh();
      }

      const presetName = snapshot.state?.presetName;
      if (this._sequencer?.presetSelect && typeof presetName === 'string' && presetName) {
        const hasOpt = Array.from(this._sequencer.presetSelect.options).some(
          (o) => o.value === presetName,
        );
        if (hasOpt) {
          this._sequencer.presetSelect.value = presetName;
        }
      }
    } finally {
      if (this._sequencer) {
        this._sequencer.isApplyingRemoteUpdate = false;
      }
      this.isApplyingRemoteUpdate = false;
    }

    if (this.isConnected && this.hasTempoPermission && typeof snapshot.bpm === 'number') {
      this.controller.setBpm(this._offlineBpm);
    }
    this.broadcastCurrentPattern();
  }

  /**
   * Send a live MIDI note event (e.g., pad trigger or keyboard play) over JamConnector.
   */
  sendLiveMidiNote(
    note: number,
    velocity: number,
    isOn: boolean,
    channel = 0,
    target: TargetPeer = 'broadcast',
  ): void {
    if (!this.isConnected) return;
    const state = this.controller.getState();
    const canSend =
      state.role === 'host' || (state.localPermissions & Permissions.CAN_SEND_NOTES) !== 0;
    if (!canSend) return;
    this._connector?.sendMidiNote(target, channel, note, velocity, isOn);
  }

  //// ------------------------
  //// UI SETUP METHODS
  //// ------------------------
  createParameterControls(): void {
    Object.keys(this.audioGraph.params).forEach((deviceName) => {
      this.audioGraph.getDeviceByName(deviceName);
      Object.keys(this.audioGraph.params[deviceName]).forEach((parameterName) => {
        const def = this.audioGraph.params[deviceName][parameterName];
        const parameterId = `${deviceName}.${parameterName}`;
        if (def.range) {
          this.createParameterKnob(parameterId, def);
        } else if (def.options) {
          this.createParameterSwitch(parameterId, def);
        } else if (def.boolean === true) {
          this.createParameterToggle(parameterId, def);
        }
      });
    });
  }

  createParameterKnob(_parameterId: string, _def: AudioParameterDefinition): void {}
  createParameterSwitch(_parameterId: string, _def: AudioParameterDefinition): void {}
  createParameterToggle(_parameterId: string, _def: AudioParameterDefinition): void {}

  setupParameterControls(): void {
    Object.keys(this.audioGraph.params).forEach((deviceName) => {
      const device = this.audioGraph.getDeviceByName(deviceName);
      Object.keys(this.audioGraph.params[deviceName]).forEach((parameterName) => {
        const def = this.audioGraph.params[deviceName][parameterName];
        const parameterId = `${deviceName}.${parameterName}`;
        const defaultValue = this.audioGraph.params[deviceName][parameterName].value;
        const fallback = device
          ? (this.audioGraph.constructor as typeof AudioGraphBase).getDeviceParameterValue(
              device,
              def.deviceParameter,
            )
          : undefined;
        const resolved = defaultValue !== undefined ? defaultValue : fallback;

        if (def.range) {
          this.setupParameterKnob(parameterId, def, Number(resolved ?? def.range.min ?? 0));
        } else if (def.options) {
          this.setupParameterSwitch(parameterId, def, String(resolved ?? ''));
        } else if (def.boolean === true) {
          this.setupParameterToggle(parameterId, def, Boolean(resolved));
        }
      });
    });
  }

  setupParameterKnob(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: number,
  ): void {
    const min = def.range?.min ?? 0;
    const max = def.range?.max ?? 1;
    const multiplier = def.range?.displayValueMultiplier ?? 1;
    const unit = def.range?.displayValueUnit ? ` ${def.range.displayValueUnit}` : '';
    const step = def.range?.step ?? null;

    this.parameterControls.knobs[parameterId] = new Knob(
      parameterId,
      (val) => {
        const displayVal = `${(val * multiplier).toFixed(2)}${unit}`;
        this.onParameterChange(parameterId, def, val, displayVal);
      },
      defaultValue,
      min,
      max,
      step,
    );
  }

  setupParameterSwitch(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: string,
  ): void {
    this.parameterControls.switches[parameterId] = new Switch(
      parameterId,
      (val) => this.onParameterChange(parameterId, def, val, val ?? ''),
      defaultValue,
    );
  }

  setupParameterToggle(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: boolean,
  ): void {
    this.parameterControls.toggles[parameterId] = new Toggle(
      parameterId,
      (val) => this.onParameterChange(parameterId, def, val, String(val)),
      defaultValue,
    );
  }

  onParameterChangeRequest(
    deviceName: string,
    parameterName: string,
    parameterValue: unknown,
  ): void {
    const parameterId = `${deviceName}.${parameterName}`;
    this.applyDeviceParameterChange(parameterId, parameterValue);
  }

  onParameterChange(
    parameterId: string,
    def: AudioParameterDefinition,
    parameterValue: unknown,
    _parameterDisplayValue: string | null = null,
  ): void {
    this.audioGraph.updateParameterValue(parameterId, parameterValue);

    if (this.audioGraph.activeMidiOutput && typeof def.midiControlMapping === 'number') {
      const midiVal = this.audioGraph.getMidiValue(parameterId, Number(parameterValue));
      this.audioGraph.activeMidiOutput.sendControlChange(def.midiControlMapping, midiVal, 1);
    }

    if (!this.isApplyingRemoteUpdate && this.isConnected && this.hasSendCcPermission) {
      const encoded = this.ccBridge.encodeParamToCc(parameterId, parameterValue);
      if (encoded) {
        this._connector?.sendMidiCC('broadcast', 0, encoded.cc, encoded.value, encoded.is14bit);
        const grantedTargets = this.controller.getState().paramControl.activeGrantsAsRequester;
        for (const targetId of grantedTargets) {
          const dest: TargetPeer = targetId === 0 ? 'host' : { peer: targetId };
          this._connector?.sendMidiCC(dest, 0, encoded.cc, encoded.value, encoded.is14bit);
        }
      }
    }
  }

  applyDeviceParameterChange(parameterId: string, value: unknown): void {
    if (this.parameterControls.knobs[parameterId] && typeof value === 'number') {
      this.parameterControls.knobs[parameterId].value = value;
    } else if (this.parameterControls.switches[parameterId]) {
      this.parameterControls.switches[parameterId].value = String(value);
    } else if (this.parameterControls.toggles[parameterId]) {
      this.parameterControls.toggles[parameterId].value = Boolean(value);
    }
  }

  onAudioInitialized(): void {
    if (this.placeholder) {
      this.placeholder.style.display = 'none';
    }
    try {
      this.visualizer = new Visualizer(this.audioGraph.output, 'visualizer-canvas', {
        strokeColor: this.profile.visualizerStrokeColor ?? '#22c55e',
        bgColor: this.profile.visualizerBackgroundColor ?? '#091209',
      });
      this.visualizer.start();
    } catch {
      // Canvas optional in headless/minimal markup.
    }
    try {
      this.vuMeter = new LevelMeter(this.audioGraph.output, 'vu-meter-canvas');
      this.vuMeter.start();
    } catch {
      // Meter optional in headless/minimal markup.
    }
  }

  //// ------------------------
  //// TRANSPORT & UI CONTROLS
  //// ------------------------
  updateVolume(volume: number | string): void {
    const numeric = typeof volume === 'number' ? volume : parseFloat(volume);
    if (!Number.isFinite(numeric)) return;
    this.audioGraph.volume = numeric / 100.0;
    if (this.volumeVal) {
      this.volumeVal.textContent = String(Math.round(numeric));
    }
  }

  updateBpm(bpm: number | string): void {
    const numeric = typeof bpm === 'number' ? bpm : parseFloat(bpm);
    if (!Number.isFinite(numeric)) return;
    const clamped = Math.max(30, Math.min(300, Math.round(numeric)));
    this._offlineBpm = clamped;
    this._mirrorBpmToUiAndTone(clamped);

    if (!this.isApplyingRemoteUpdate && this.isConnected && this.hasTempoPermission) {
      this.controller.setBpm(clamped);
    }
  }

  private _mirrorBpmToUiAndTone(bpm: number): void {
    const rounded = Math.round(bpm);
    if (typeof Tone !== 'undefined' && Tone.Transport?.bpm) {
      Tone.Transport.bpm.value = rounded;
    }
    if (this.tempoSlider) this.tempoSlider.value = String(rounded);
    if (this.tempoVal) this.tempoVal.value = String(rounded);
    if (this.displayTempo) this.displayTempo.textContent = `${rounded} BPM`;
  }

  updateSwing(swingPercentage: number): void {
    if (!Number.isFinite(swingPercentage)) return;
    const clamped = Math.max(0, Math.min(100, Math.round(swingPercentage)));
    this._swingPct = clamped;
    if (this.swingSlider) this.swingSlider.value = String(clamped);
    if (this.swingVal) this.swingVal.textContent = `${clamped}%`;
    if (typeof Tone !== 'undefined' && Tone.Transport) {
      Tone.Transport.swing = clamped / 100;
      Tone.Transport.swingSubdivision = '16n';
    }
    if (!this.isApplyingRemoteUpdate) {
      this.broadcastCurrentPattern();
    }
  }

  updateTransportUI(isPlaying: boolean): void {
    if (isPlaying) {
      if (this.stopBtn) this.stopBtn.style.display = 'flex';
      if (this.playBtn) this.playBtn.style.display = 'none';
      if (this.playLed) {
        this.playLed.className = `w-3 h-3 rounded-full bg-${this.themeColorName}-500 shadow-md shadow-${this.themeColorName}-500/80 animate-pulse`;
      }
    } else {
      this.currentStep = 0;
      if (this.stopBtn) this.stopBtn.style.display = 'none';
      if (this.playBtn) this.playBtn.style.display = 'flex';
      if (this.playLed) {
        this.playLed.className = 'w-3 h-3 rounded-full bg-slate-800 border border-slate-700';
      }
      document.querySelectorAll<HTMLElement>('[id^="step-led-"]').forEach((led) => {
        led.className = 'w-3 h-3 rounded-full bg-slate-950 border border-slate-800';
      });
      if (this.displayStep) {
        this.displayStep.textContent = 'STEP: 01/16';
        this.displayStep.classList.remove('highlight');
      }
    }
  }

  async play(): Promise<void> {
    await this.audioGraph.initializeAudio();
    if (!this.hasTransportPermission) return;
    if (this.isConnected) {
      this.controller.play();
    } else {
      this._offlinePlaying = true;
      this.scheduler.reset();
      this.updateTransportUI(true);
    }
  }

  stop(): void {
    if (!this.hasTransportPermission) return;
    if (this.isConnected) {
      this.controller.stop();
    } else {
      this._offlinePlaying = false;
      this.scheduler.reset();
      this.updateTransportUI(false);
    }
  }

  init(): void {
    if (typeof lucide !== 'undefined' && lucide?.createIcons) {
      lucide.createIcons();
    }

    this.playBtn?.addEventListener('click', () => void this.play());
    this.stopBtn?.addEventListener('click', () => this.stop());

    this.volumeSlider?.addEventListener('input', (e: Event) => {
      this.updateVolume((e.target as HTMLInputElement).value);
    });
    if (this.volumeSlider) {
      this.updateVolume(this.volumeSlider.value);
    }

    this.tempoSlider?.addEventListener('input', (e: Event) => {
      this.updateBpm((e.target as HTMLInputElement).value);
    });
    this.tempoVal?.addEventListener('dblclick', () => {
      if (this.tempoVal) this.tempoVal.readOnly = false;
    });
    this.tempoVal?.addEventListener('blur', () => {
      if (this.tempoVal) this.tempoVal.readOnly = true;
    });
    this.tempoVal?.addEventListener('input', (e: Event) => {
      this.updateBpm((e.target as HTMLInputElement).value);
    });

    this.swingSlider?.addEventListener('input', (e: Event) => {
      this.updateSwing(parseFloat((e.target as HTMLInputElement).value));
    });

    this._mirrorBpmToUiAndTone(this._offlineBpm);
    this.sequencer?.render();
    this.scheduler.start();
    this._attachKeyboardListeners();
    if (
      !this._pageHideHandler &&
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      this._pageHideHandler = () => {
        if (this.isConnected) {
          this.disconnectSession();
        }
      };
      window.addEventListener('pagehide', this._pageHideHandler);
    }
  }

  //// ------------------------
  //// COMPUTER KEYBOARD PIANO
  //// ------------------------
  get keyboardOctave(): number {
    return this._keyboardOctave;
  }
  set keyboardOctave(value: number) {
    if (!Number.isFinite(value)) return;
    this._keyboardOctave = Math.max(0, Math.min(7, Math.floor(value)));
  }

  get activeKeyboardNoteCount(): number {
    return this._activeKeyboardNotes.size;
  }

  changeKeyboardOctave(delta: number): void {
    this.keyboardOctave = this.keyboardOctave + delta;
  }

  private _attachKeyboardListeners(): void {
    if (
      this._keyboardListenersAttached ||
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    this._keyboardListenersAttached = true;
    window.addEventListener('keydown', this._boundHandleKeyDown);
    window.addEventListener('keyup', this._boundHandleKeyUp);
    window.addEventListener('blur', this._boundHandleWindowBlur);
  }

  disposeKeyboardListeners(): void {
    if (!this._keyboardListenersAttached) return;
    this._keyboardListenersAttached = false;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', this._boundHandleKeyDown);
      window.removeEventListener('keyup', this._boundHandleKeyUp);
      window.removeEventListener('blur', this._boundHandleWindowBlur);
    }
    this.releaseAllKeyboardNotes();
  }

  handleKeyDown(event: KeyboardEvent): void {
    if (event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (isEditableEventTarget(event.target)) {
      return;
    }

    const code = resolveKeyboardEventCode(event);
    if (!code) return;

    if (code === 'KeyZ') {
      this.changeKeyboardOctave(-1);
      return;
    }
    if (code === 'KeyX') {
      this.changeKeyboardOctave(1);
      return;
    }

    if (this._activeKeyboardNotes.has(code)) return;

    const resolved = resolveKeyboardPianoNote(code, this.keyboardOctave);
    if (!resolved) return;

    this._activeKeyboardNotes.set(code, resolved);
    this._syncPianoKeyHighlight(resolved.pitchClass);
    const velocity = event.shiftKey ? 120 : 100;
    this.onKeyboardNoteDown(resolved.noteName, resolved.midiNote, velocity);
  }

  handleKeyUp(event: KeyboardEvent): void {
    const code = resolveKeyboardEventCode(event);
    if (!code) return;

    const active = this._activeKeyboardNotes.get(code);
    if (!active) return;

    this._activeKeyboardNotes.delete(code);
    this._syncPianoKeyHighlight(active.pitchClass);
    this.onKeyboardNoteUp(active.noteName, active.midiNote);
  }

  releaseAllKeyboardNotes(): void {
    if (this._activeKeyboardNotes.size === 0) return;
    const held = Array.from(this._activeKeyboardNotes.values());
    this._activeKeyboardNotes.clear();
    for (const note of held) {
      this._syncPianoKeyHighlight(note.pitchClass);
      this.onKeyboardNoteUp(note.noteName, note.midiNote);
    }
  }

  protected runWithAudio(fn: (now: number) => void, shouldRun?: () => boolean): void {
    const execute = (): void => {
      if (shouldRun && !shouldRun()) return;
      const now = typeof Tone !== 'undefined' ? Tone.now() : 0;
      fn(now);
    };
    if (this.audioGraph.isAudioStarted) {
      execute();
    } else {
      void this.audioGraph.initializeAudio().then(execute);
    }
  }

  private _syncPianoKeyHighlight(pitchClass: string): void {
    if (typeof document === 'undefined') return;
    const piano = document.getElementById('piano');
    if (!piano) return;
    const isPitchActive = Array.from(this._activeKeyboardNotes.values()).some(
      (n) => n.pitchClass === pitchClass,
    );
    piano.querySelectorAll<HTMLButtonElement>('button.piano-note').forEach((btn) => {
      if ((btn.textContent ?? '').trim() === pitchClass) {
        btn.classList.toggle('active', isPitchActive);
      }
    });
  }

  onKeyboardNoteDown(noteName: string, midiNote: number, velocity: number): void {
    this.runWithAudio(
      (now) => {
        this.audioGraph.onMidiNoteOn(1, noteName, velocity / 127, now);
        this.sendLiveMidiNote(midiNote, velocity, true, 0);
      },
      () => this._activeKeyboardNotes.size > 0,
    );
  }

  onKeyboardNoteUp(noteName: string, midiNote: number): void {
    const now = typeof Tone !== 'undefined' ? Tone.now() : 0;
    this.audioGraph.onMidiNoteOff(1, noteName, now);
    this.sendLiveMidiNote(midiNote, 0, false, 0);
  }

  private _pageHideHandler: (() => void) | null = null;

  drawStep(stepIdx: number, _time: number): void {
    this.sequencer?.turnStepLedOff();
    this.sequencer?.turnStepLedOn(stepIdx);
    this.currentStep = stepIdx;

    if (this.displayStep) {
      this.displayStep.textContent = `STEP: ${String(stepIdx + 1).padStart(2, '0')}/16`;
      this.displayStep.classList.toggle('highlight', stepIdx === 0);
    }
  }

  playStep(stepIdx: number, time: number): void {
    if (!this._sequencer) return;
    Object.keys(this.audioGraph.devices.instruments).forEach((instrumentName) => {
      const pattern = this._sequencer!.instrumentPatterns[instrumentName];
      const stepData = pattern?.[stepIdx];
      if (stepData && stepData.gate) {
        const noteFreq = stepData.note
          ? `${stepData.note}${stepData.octave ?? ''}`
          : this.audioGraph.devices.instruments[instrumentName].padNote;
        this.playNote(instrumentName, noteFreq, stepData, stepData.duration ?? '16n', time);
      }
    });
  }

  playNote(
    _instrumentName: string,
    _note: string | number | undefined,
    _stepData: SequencerStep,
    _duration: string | number,
    _time: number,
  ): void {}
}
