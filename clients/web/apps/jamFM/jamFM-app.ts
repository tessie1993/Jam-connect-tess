import { LevelMeter } from '../shared/controls/level-meter.ts';
import { JamConnectApp } from '../shared/jamconnect-app.ts';
import type { AudioParameterDefinition, SequencerStep } from '../shared/types.ts';
import { JamFMAudioGraph } from './jamFM-audiograph.ts';
import {
  jamFmPatternCodec,
  midiNoteToName,
  noteNameToMidi,
  type JamFMStep,
} from './jamfm-codec.ts';
import { JamFMSequencer } from './jamFM-sequencer.ts';

export class JamFMApp extends JamConnectApp {
  readonly fmAudioGraph: JamFMAudioGraph;
  readonly fmSequencer: JamFMSequencer;
  private _activeMidiInput: MIDIInput | null = null;
  private _midiAccess: MIDIAccess | null = null;

  constructor() {
    const audioGraph = new JamFMAudioGraph();
    super(audioGraph, {
      appType: 'jam-fm',
      defaultDisplayName: 'JamFM',
      themeColorName: 'amber',
      visualizerStrokeColor: '#FBBF24',
      visualizerBackgroundColor: '#151B24',
      defaultBpm: 124,
      defaultKeyboardOctave: 3,
      patternCodec: jamFmPatternCodec,
      presetStoragePrefix: 'jam-fm',
      noteBridge: {
        onRemoteMidiNote: ({ note, velocity, isOn, scheduledAudioTimeSec, isSequencerPlaying }) => {
          if (isOn) {
            if (isSequencerPlaying && this.sequencer && !this.sequencer.isSequenceEmpty()) {
              return;
            }
            const normVelocity = Math.max(0, Math.min(1, velocity / 127));
            this.fmAudioGraph.startNote(midiNoteToName(note), normVelocity, scheduledAudioTimeSec);
          } else {
            this.fmAudioGraph.stopNote(scheduledAudioTimeSec);
          }
        },
      },
    });

    this.fmAudioGraph = audioGraph;
    this.fmSequencer = new JamFMSequencer(this.fmAudioGraph, this.themeColorName);
    this.fmSequencer.isTransportPlaying = () => this.isSequencerPlaying;
    this.fmSequencer.onLiveNote = (note, velocity, isOn) => {
      const midiNote = noteNameToMidi(note);
      if (midiNote !== null) {
        this.sendLiveMidiNote(midiNote, Math.round(velocity * 127), isOn, 0);
      }
    };
    this.sequencer = this.fmSequencer;
  }

  override createParameterKnob(parameterId: string, _def: AudioParameterDefinition): void {
    const [deviceName, parameterName] = parameterId.split('.');
    const deviceKnobs = document.getElementById(`${deviceName}-knobs`);
    const paramsContainer = deviceKnobs?.querySelector('.params-container');
    if (paramsContainer) {
      paramsContainer.appendChild(this.createKnobElement(deviceName, parameterName));
    }
  }

  createKnobElement(deviceName: string, parameterName: string): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'device-knob flex flex-col items-center gap-gutter-xs';

    const label = document.createElement('span');
    label.className = 'font-label text-label-sm uppercase tracking-wider text-light-on-surface';
    label.textContent = parameterName.toUpperCase();

    const bezel = document.createElement('div');
    bezel.className = 'w-14 h-14 rounded-full metal-knob-bezel p-1 flex items-center justify-center';

    const dial = document.createElement('div');
    dial.id = `${deviceName}.${parameterName}`;
    dial.setAttribute('data-value', '1');
    dial.className = 'knob-dial w-full h-full rounded-full bg-oled-surface border border-oled-outline relative';

    const marker = document.createElement('span');
    marker.className = 'absolute top-1 left-1/2 -translate-x-1/2 w-1 h-3 rounded-full bg-oled-gold';
    dial.appendChild(marker);
    bezel.appendChild(dial);

    const readout = document.createElement('span');
    readout.className = 'non-mixer-element font-mono text-mono-sm tabular-nums text-light-on-surface';
    readout.setAttribute('data-parameter', `${deviceName}.${parameterName}`);
    readout.textContent = '--';

    wrap.append(label, bezel, readout);
    return wrap;
  }

  override createParameterSwitch(parameterId: string, def: AudioParameterDefinition): void {
    const [deviceName, parameterName] = parameterId.split('.');
    const deviceKnobs = document.getElementById(`${deviceName}-knobs`);
    const paramsContainer = deviceKnobs?.querySelector('.params-container');
    const options = Array.isArray(def.options) ? def.options.map(String) : [];
    const optionNames = Array.isArray(def.optionNames)
      ? def.optionNames.map(String)
      : options.map(String);

    if (paramsContainer) {
      paramsContainer.appendChild(
        this.createSwitchElement(deviceName, parameterName, options, optionNames),
      );
    }
  }

  createSwitchElement(
    deviceName: string,
    parameterName: string,
    options: string[],
    optionNames: string[],
  ): HTMLElement {
    const isGrid = options.length > 3;

    const wrap = document.createElement('div');
    wrap.className = 'device-switch flex flex-col items-center gap-gutter-xs';

    const label = document.createElement('span');
    label.className = 'font-label text-label-sm uppercase tracking-wider text-light-on-surface';
    label.textContent = parameterName.toUpperCase();

    const group = document.createElement('div');
    group.id = `${deviceName}.${parameterName}`;
    group.className = isGrid
      ? 'grid grid-cols-3 gap-gutter-xs'
      : 'inline-flex rounded-sm bg-metal-silver-dark border border-metal-silver-border p-gutter-xs gap-gutter-xs';

    options.forEach((option, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-parameter', `${deviceName}.${parameterName}`);
      btn.setAttribute('data-value', option);
      btn.className = `${index === 0 ? 'active-led ' : ''}studio-switch-btn tactile-key px-2 py-1 rounded-xs border border-metal-silver-border font-mono text-mono-sm uppercase text-light-on-surface`;
      btn.textContent = optionNames[index] ?? option;
      group.appendChild(btn);
    });

    wrap.append(label, group);
    return wrap;
  }

  override onParameterChange(
    parameterId: string,
    def: AudioParameterDefinition,
    parameterValue: unknown,
    parameterDisplayValue: string | null = null,
  ): void {
    if (parameterDisplayValue !== null) {
      const valueEl = document.querySelector<HTMLElement>(
        `span[data-parameter="${parameterId}"]`,
      );
      if (valueEl) {
        valueEl.textContent = parameterDisplayValue;
      }
    }
    super.onParameterChange(parameterId, def, parameterValue, parameterDisplayValue);
  }

  override onAudioInitialized(): void {
    super.onAudioInitialized();
    if (!this.vuMeter) {
      try {
        this.vuMeter = new LevelMeter(this.audioGraph.output, 'levelmeter-canvas');
        this.vuMeter.start();
      } catch {
        // Level meter canvas optional in minimal/headless markup.
      }
    }
  }

  override playStep(stepIdx: number, time: number): void {
    const pattern = this.fmSequencer.instrumentPatterns.fm;
    const stepData = pattern?.[stepIdx];
    if (stepData && stepData.gate) {
      const noteName = stepData.note ? `${stepData.note}${stepData.octave ?? 2}` : undefined;
      this.playNote('fm', noteName, stepData, stepData.duration ?? '16n', time);
    }
  }

  override playNote(
    _instrumentName: string,
    note: string | number | undefined,
    stepData: SequencerStep,
    duration: string | number,
    time: number,
  ): void {
    if (note === undefined) return;
    const fmStep = stepData as JamFMStep;
    const velocity = typeof fmStep.velocity === 'number' ? fmStep.velocity : fmStep.accent ? 1 : 0.8;
    const stepDuration = fmStep.duration ?? duration;
    this.fmAudioGraph.playNote(note, velocity, Boolean(fmStep.slide), stepDuration, time);
  }

  override get keyboardOctave(): number {
    return this.fmSequencer?.currentOctave ?? super.keyboardOctave;
  }
  override set keyboardOctave(value: number) {
    if (!Number.isFinite(value)) return;
    const clamped = Math.max(1, Math.min(5, Math.floor(value)));
    super.keyboardOctave = clamped;
    if (this.fmSequencer) {
      this.fmSequencer.currentOctave = clamped;
    }
  }

  override onKeyboardNoteDown(noteName: string, midiNote: number, velocity: number): void {
    this.runWithAudio(
      (now) => {
        this.fmAudioGraph.startNote(noteName, velocity / 127, now);
        this.sendLiveMidiNote(midiNote, velocity, true, 0);
        this.fmSequencer.stepNoteClicked(noteName);
      },
      () => this.activeKeyboardNoteCount > 0,
    );
  }

  override onKeyboardNoteUp(_noteName: string, midiNote: number): void {
    if (this.activeKeyboardNoteCount === 0) {
      const now = typeof Tone !== 'undefined' ? Tone.now() : 0;
      this.fmAudioGraph.stopNote(now);
    }
    this.sendLiveMidiNote(midiNote, 0, false, 0);
  }

  override init(): void {
    this.setupParameterControls();
    super.init();
    void this._setupWebMidiInput();
  }

  private async _setupWebMidiInput(): Promise<void> {
    if (!this.midiInputSelect || typeof navigator === 'undefined' || !navigator.requestMIDIAccess) {
      return;
    }
    try {
      const access = await navigator.requestMIDIAccess();
      this._midiAccess = access;
      this._populateMidiInputs();
      access.onstatechange = () => this._populateMidiInputs();
      this.midiInputSelect.addEventListener('change', () => {
        this._bindSelectedMidiInput(this.midiInputSelect?.value ?? '');
      });
    } catch {
      // Web MIDI denied or unavailable (e.g., headless browser).
    }
  }

  private _populateMidiInputs(): void {
    if (!this.midiInputSelect || !this._midiAccess) return;
    const prevValue = this.midiInputSelect.value;
    this.midiInputSelect.replaceChildren();
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'No MIDI Device';
    this.midiInputSelect.appendChild(emptyOpt);

    this._midiAccess.inputs.forEach((input) => {
      const opt = document.createElement('option');
      opt.value = input.id;
      opt.textContent = input.name || input.id;
      this.midiInputSelect!.appendChild(opt);
    });

    if (prevValue && this._midiAccess.inputs.has(prevValue)) {
      this.midiInputSelect.value = prevValue;
    }
    this._bindSelectedMidiInput(this.midiInputSelect.value);
  }

  private _bindSelectedMidiInput(inputId: string): void {
    if (this._activeMidiInput) {
      this._activeMidiInput.onmidimessage = null;
      this._activeMidiInput = null;
    }
    const nextInput = inputId ? this._midiAccess?.inputs.get(inputId) ?? null : null;
    if (!nextInput) {
      this._setMidiDotActive(false);
      return;
    }
    this._activeMidiInput = nextInput;
    this._setMidiDotActive(true);
    nextInput.onmidimessage = (event: MIDIMessageEvent) => {
      const data = event.data;
      if (!data || data.length < 3) return;
      const status = data[0] & 0xf0;
      const d1 = data[1];
      const d2 = data[2];

      if (status === 0x90 && d2 > 0) {
        void this.fmAudioGraph.initializeAudio().then(() => {
          this.fmAudioGraph.startNote(midiNoteToName(d1), d2 / 127, Tone.now());
          this.sendLiveMidiNote(d1, d2, true, 0);
        });
      } else if (status === 0x80 || (status === 0x90 && d2 === 0)) {
        this.fmAudioGraph.stopNote(Tone.now());
        this.sendLiveMidiNote(d1, 0, false, 0);
      } else if (status === 0xb0) {
        const decoded = this.ccBridge.decodeCcToParam(d1, d2, false);
        if (decoded) {
          this.applyDeviceParameterChange(decoded.parameterId, decoded.value);
        }
      }
    };
  }

  private _setMidiDotActive(active: boolean): void {
    if (!this.midiInputDot) return;
    this.midiInputDot.classList.toggle('bg-oled-green', active);
    this.midiInputDot.classList.toggle('bg-slate-500', !active);
  }
}

const app = new JamFMApp();
app.init();
