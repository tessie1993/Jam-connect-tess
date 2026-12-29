import { AudioGraphBase } from '../shared/audiograph-base.ts';
import type { AudioDeviceLike } from '../shared/types.ts';
import { parameters, type Jam303Parameters } from './jam303-audiograph-params.ts';

interface ToneParamValue {
  value: number | string;
  setValueAtTime?(value: number, time: number): void;
}

interface ToneVolumeParam {
  value: number;
  setValueAtTime(value: number, time: number): void;
  rampTo?(value: number, rampTime?: number, startTime?: number): void;
  linearRampToValueAtTime?(value: number, endTime: number): void;
}

interface TB303SynthLike extends ToneAudioNodeLike {
  oscillator: { type: string; detune: ToneParamValue };
  envelope: { attack: number; decay: number; sustain: number; release: number };
  filter: { Q: ToneParamValue; type: string; rolloff: number };
  filterEnvelope: {
    attack: number;
    decay: number;
    sustain: number;
    release: number;
    baseFrequency: number;
    octaves: number;
    exponent: number;
  };
  volume: ToneVolumeParam;
  portamento: number;
  _accent: number;
  _envMod: number;
  decay: number;
  envMod: number;
  accent: number;
  drive: number;
  chain(...nodes: unknown[]): this;
  triggerAttackRelease(note: string | number, duration: string | number, time?: number): void;
  triggerAttack(note: string | number, time?: number): void;
  triggerRelease(time?: number): void;
}

interface TonePingPongDelayLike extends ToneAudioNodeLike {
  delayTime: ToneParamValue;
  feedback: ToneParamValue;
  wet: ToneParamValue;
}

interface ToneDistortionLike extends ToneAudioNodeLike {
  oversample: string;
  distortion: number;
  wet: ToneParamValue;
}

interface ToneFilterLike extends ToneAudioNodeLike {
  frequency: ToneParamValue;
  detune: ToneParamValue;
}

interface ToneLFOLike extends ToneAudioNodeLike {
  frequency: ToneParamValue;
  amplitude: { value: number };
  phase: number;
  amount: number;
  state?: string;
  sync(): this;
  unsync(): this;
  start(time?: number | string): this;
  stop(time?: number | string): this;
}

interface ToneSynthConstructors {
  PingPongDelay: new (options: {
    delayTime: unknown;
    feedback: unknown;
    wet: unknown;
  }) => TonePingPongDelayLike;
  Distortion: new (options: {
    oversample: unknown;
    distortion: unknown;
    wet: unknown;
  }) => ToneDistortionLike;
  MonoSynth: new (options: Record<string, unknown>) => TB303SynthLike;
  Filter: new (options?: Record<string, unknown>) => ToneFilterLike;
  LFO: new (frequency: unknown, min: number, max: number) => ToneLFOLike;
}

export const JAM303_FILTER_CEILING_HZ = 11500;
export const JAM303_CUTOFF_LFO_CENTER_HZ = 1800;
export const JAM303_MAX_FILTER_PEAK_HZ = 12500;
export const JAM303_MAX_DELAY_FEEDBACK = 0.9;

/**
 * Scales UI TB-303 resonance (1..20) smoothly into a safe internal biquad Q
 * (1..11.45) to tame -24 dB/oct resonant spikes while preserving acid character.
 */
export function scaleTb303Resonance(uiResonance: number): number {
  const safeQ = Number.isFinite(uiResonance) ? uiResonance : 1;
  return 1 + (Math.max(1, Math.min(20, safeQ)) - 1) * 0.55;
}

/**
 * Dynamically clamps filterEnvelope.octaves so baseFrequency * 2^octaves
 * stays at or below JAM303_MAX_FILTER_PEAK_HZ.
 */
export function clampFilterEnvelopeOctaves(requestedOctaves: number, baseFreq: number): number {
  const safeBase = Math.max(60, Number.isFinite(baseFreq) ? baseFreq : 60);
  const maxOctaves = Math.max(0, Math.log2(JAM303_MAX_FILTER_PEAK_HZ / safeBase));
  const requested = Number.isFinite(requestedOctaves) ? Math.max(0, requestedOctaves) : 0;
  return Math.min(requested, maxOctaves);
}

/**
 * Caps effective delay feedback to prevent runaway self-oscillation clipping.
 */
export function clampDelayFeedback(feedback: number): number {
  const safeFeedback = Number.isFinite(feedback) ? feedback : 0;
  return Math.max(0, Math.min(JAM303_MAX_DELAY_FEEDBACK, safeFeedback));
}

function getToneCtors(): ToneSynthConstructors {
  return Tone as unknown as ToneSynthConstructors;
}

export class Jam303AudioGraph extends AudioGraphBase {
  declare params: Jam303Parameters;

  readonly tb303: TB303SynthLike;
  readonly delay: TonePingPongDelayLike;
  readonly distortion: ToneDistortionLike;
  readonly filter: ToneFilterLike;
  readonly cutoffLfo: ToneLFOLike;
  readonly resonanceLfo: ToneLFOLike;

  constructor() {
    super(parameters, -1.5, -18, 3);
    const toneCtors = getToneCtors();

    // Apply initial compressor ballistics when supported by the Tone.Compressor instance
    const comp = this.masterCompressor as Record<string, unknown>;
    const setCompParam = (name: string, val: unknown): void => {
      const p = comp[name] as { value?: unknown } | undefined;
      if (p && typeof p === 'object' && 'value' in p) {
        p.value = val;
      }
    };
    setCompParam('knee', Number(this.params.compressor.knee.value));
    setCompParam('attack', Number(this.params.compressor.attack.value));
    setCompParam('release', Number(this.params.compressor.release.value));

    // Ping Pong Delay Unit
    this.delay = new toneCtors.PingPongDelay({
      delayTime: this.params.delay.rate.value,
      feedback: clampDelayFeedback(Number(this.params.delay.feedback.value)),
      wet: this.params.delay.amount.value,
    });
    this.devices.effects.delay = this.delay;

    // Saturation / Distortion Unit
    this.distortion = new toneCtors.Distortion({
      oversample: this.params.distortion.oversample.value,
      distortion: this.params.distortion.drive.value,
      wet: this.params.distortion.dryWet.value,
    });
    this.devices.effects.distortion = this.distortion;

    // TB-303 MonoSynth
    const initialCutoff = Number(this.params.tb303.cutoff.value);
    const initialEnvMod = Number(this.params.tb303.envMod.value);
    this.tb303 = new toneCtors.MonoSynth({
      oscillator: {
        type: this.params.tb303.waveform.value,
      },
      envelope: {
        attack: 0.0045,
        decay: this.params.tb303.decay.value,
        sustain: 0,
        release: 0.065,
      },
      filter: {
        Q: scaleTb303Resonance(Number(this.params.tb303.resonance.value)),
        type: 'lowpass',
        rolloff: -24,
      },
      filterEnvelope: {
        attack: 0.005,
        decay: this.params.tb303.decay.value,
        sustain: 0.0,
        release: 0.1,
        baseFrequency: initialCutoff,
        octaves: clampFilterEnvelopeOctaves(initialEnvMod * 5, initialCutoff),
        exponent: 2,
      },
    });
    this.devices.instruments.tb303 = this.tb303 as unknown as AudioDeviceLike;

    this.tb303._accent = Number(this.params.tb303.accent.value);

    Object.defineProperty(this.tb303, 'decay', {
      get: () => this.tb303.envelope.decay,
      set: (val: number) => {
        this.tb303.envelope.decay = val;
        this.tb303.filterEnvelope.decay = val;
      },
    });

    this.tb303._envMod = initialEnvMod;
    Object.defineProperty(this.tb303, 'envMod', {
      get: () => this.tb303._envMod,
      set: (val: number) => {
        this.tb303._envMod = val;
        this.tb303.filterEnvelope.octaves = clampFilterEnvelopeOctaves(
          val * 5,
          this.tb303.filterEnvelope.baseFrequency,
        );
      },
    });

    Object.defineProperty(this.tb303, 'accent', {
      get: () => this.tb303._accent,
      set: (val: number) => {
        this.tb303._accent = val;
      },
    });

    Object.defineProperty(this.tb303, 'drive', {
      get: () => this.distortion.distortion,
      set: (val: number) => {
        this.distortion.distortion = val;
      },
    });

    // Series warmth ceiling filter + lazily-connected LFOs
    this.filter = new toneCtors.Filter({
      type: 'lowpass',
      frequency: JAM303_FILTER_CEILING_HZ,
      rolloff: -12,
      Q: 0.7,
    });
    this.devices.modules.filter = this.filter;

    // Route cutoffLfo in cents to filter.detune so filter.frequency is never overridden
    // (Tone.js 15.1.22 disconnect() does not clear Signal.overridden on filter.frequency).
    this.cutoffLfo = new toneCtors.LFO(this.params.cutoffLfo.rate.value, -3600, 1200);
    this.devices.modules.cutoffLfo = this.cutoffLfo;

    let cutoffLfoConnected = false;
    Object.defineProperty(this.cutoffLfo, 'amount', {
      get: () => this.cutoffLfo.amplitude.value,
      set: (val: number) => {
        if (!cutoffLfoConnected && val > 0) {
          this.filter.frequency.value = JAM303_CUTOFF_LFO_CENTER_HZ;
          this.cutoffLfo.connect(this.filter.detune);
          cutoffLfoConnected = true;
        } else if (cutoffLfoConnected && val <= 0) {
          this.cutoffLfo.disconnect?.(this.filter.detune);
          this.filter.frequency.value = JAM303_FILTER_CEILING_HZ;
          cutoffLfoConnected = false;
        }
        this.cutoffLfo.amplitude.value = val;
      },
    });

    this.cutoffLfo.amount = 0;
    this.cutoffLfo.phase = Number(this.params.cutoffLfo.phase.value ?? 0);

    const resMin = this.params.tb303.resonance.range?.min ?? 1;
    const resMax = this.params.tb303.resonance.range?.max ?? 20;
    this.resonanceLfo = new toneCtors.LFO(this.params.resonanceLfo.rate.value, resMin, resMax);
    this.devices.modules.resonanceLfo = this.resonanceLfo;

    let resonanceLfoConnected = false;
    Object.defineProperty(this.resonanceLfo, 'amount', {
      get: () => this.resonanceLfo.amplitude.value,
      set: (val: number) => {
        if (!resonanceLfoConnected && val > 0) {
          this.resonanceLfo.connect(this.tb303.filter.Q);
          resonanceLfoConnected = true;
        } else if (resonanceLfoConnected && val <= 0) {
          this.resonanceLfo.disconnect?.(this.tb303.filter.Q);
          resonanceLfoConnected = false;
        }
        this.resonanceLfo.amplitude.value = val;
      },
    });

    this.resonanceLfo.amount = 0;
    this.resonanceLfo.phase = Number(this.params.resonanceLfo.phase.value ?? 0);

    // Chain 303 Audio Routing into AudioGraphBase master compressor -> limiter -> output
    this.tb303.chain(this.filter, this.distortion, this.delay, this.groupBus);
  }

  override updateDeviceParameterValue(
    deviceName: string,
    parameterName: string,
    parameterValue: unknown,
  ): void {
    if (deviceName === 'tb303' && parameterName === 'resonance') {
      const uiQ = Number(parameterValue);
      const scaledQ = scaleTb303Resonance(uiQ);
      super.updateDeviceParameterValue(deviceName, parameterName, scaledQ);
      this.params.tb303.resonance.value = uiQ;
      return;
    }
    if (deviceName === 'delay' && parameterName === 'feedback') {
      const uiFeedback = Number(parameterValue);
      const clampedFeedback = clampDelayFeedback(uiFeedback);
      super.updateDeviceParameterValue(deviceName, parameterName, clampedFeedback);
      this.params.delay.feedback.value = uiFeedback;
      return;
    }
    super.updateDeviceParameterValue(deviceName, parameterName, parameterValue);
    if (deviceName === 'tb303' && parameterName === 'cutoff') {
      const envMod = Number(this.params.tb303.envMod.value ?? 0);
      this.tb303.filterEnvelope.octaves = clampFilterEnvelopeOctaves(
        envMod * 5,
        this.tb303.filterEnvelope.baseFrequency,
      );
    }
  }

  override start(): boolean {
    if (!super.start()) return false;
    try {
      this.cutoffLfo.start();
      this.resonanceLfo.start();
    } catch {
      // Ignore if AudioContext is not yet running.
    }
    return true;
  }

  override stop(): boolean {
    if (!super.stop()) return false;
    try {
      this.cutoffLfo.stop();
      this.resonanceLfo.stop();
    } catch {
      // Ignore stop errors when LFO was not started.
    }
    return true;
  }

  private _setVolumeAtTime(targetDb: number, time: number): void {
    const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
    const vol = this.tb303.volume;
    if (typeof vol.rampTo === 'function') {
      vol.rampTo(targetDb, 0.005, safeTime);
    } else if (typeof vol.linearRampToValueAtTime === 'function') {
      vol.linearRampToValueAtTime(targetDb, safeTime + 0.005);
    } else {
      vol.setValueAtTime(targetDb, safeTime);
    }
  }

  play303StepNote(
    noteFreq: string | number,
    accent: boolean,
    slide: boolean,
    duration: string | number,
    time: number,
  ): void {
    try {
      const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
      const envMod = Number(this.params.tb303.envMod.value ?? 0);
      const accentAmt = Number(this.params.tb303.accent.value ?? 0.8);
      const decay = Number(this.params.tb303.decay.value ?? 0.3);
      const baseFreq = Number(
        this.tb303.filterEnvelope.baseFrequency ?? this.params.tb303.cutoff.value ?? 400,
      );

      if (accent) {
        this._setVolumeAtTime(-6, safeTime);
        this.tb303.filterEnvelope.octaves = clampFilterEnvelopeOctaves(
          envMod * 7.5 * accentAmt,
          baseFreq,
        );
        this.tb303.envelope.decay = decay * 0.7;
      } else {
        this._setVolumeAtTime(-10, safeTime);
        this.tb303.filterEnvelope.octaves = clampFilterEnvelopeOctaves(envMod * 4.5, baseFreq);
        this.tb303.envelope.decay = decay;
      }

      this.tb303.portamento = slide ? 0.08 : 0;
      this.tb303.triggerAttackRelease(noteFreq, duration, safeTime);
    } catch (err) {
      console.error('play303StepNote error', err);
    }
  }

  start303Note(
    noteFreq: string | number,
    accent: boolean,
    time: number,
    slide = false,
  ): void {
    try {
      const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
      const envMod = Number(this.params.tb303.envMod.value ?? 0);
      const accentAmt = Number(this.params.tb303.accent.value ?? 0.8);
      const decay = Number(this.params.tb303.decay.value ?? 0.3);
      const baseFreq = Number(
        this.tb303.filterEnvelope.baseFrequency ?? this.params.tb303.cutoff.value ?? 400,
      );

      if (accent) {
        this._setVolumeAtTime(-6, safeTime);
        this.tb303.filterEnvelope.octaves = clampFilterEnvelopeOctaves(
          envMod * 7.5 * accentAmt,
          baseFreq,
        );
        this.tb303.envelope.decay = decay * 0.7;
      } else {
        this._setVolumeAtTime(-10, safeTime);
        this.tb303.filterEnvelope.octaves = clampFilterEnvelopeOctaves(envMod * 4.5, baseFreq);
        this.tb303.envelope.decay = decay;
      }

      this.tb303.portamento = slide ? 0.08 : 0;
      this.tb303.triggerAttack(noteFreq, safeTime);
    } catch (err) {
      console.error('start303Note error', err);
    }
  }

  stop303Note(time: number): void {
    try {
      const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
      this.tb303.triggerRelease(safeTime);
    } catch (err) {
      console.error('stop303Note error', err);
    }
  }
}
