import { midiNoteToFreq } from './pattern.mjs';

export const FM_HARMONIC_RATIOS = [0.5, 1, 1.5, 2, 3, 4, 5, 7];

/**
 * Map a normalized 0..1 control value to a musical FM modulator:carrier harmonic ratio.
 */
export function fmRatioFromNorm(norm) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(norm) ? norm : 0));
  const idx = Math.min(
    FM_HARMONIC_RATIOS.length - 1,
    Math.floor(clamped * FM_HARMONIC_RATIOS.length),
  );
  return FM_HARMONIC_RATIOS[idx];
}

function clamp01(value, fallback = 0) {
  const n = Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.min(1, n));
}

function hasToneApi(candidate) {
  return Boolean(
    candidate &&
      typeof candidate.getContext === 'function' &&
      typeof candidate.MonoSynth === 'function' &&
      typeof candidate.PolySynth === 'function' &&
      typeof candidate.FMSynth === 'function' &&
      typeof candidate.MembraneSynth === 'function' &&
      typeof candidate.NoiseSynth === 'function' &&
      typeof candidate.MetalSynth === 'function' &&
      typeof candidate.Filter === 'function' &&
      typeof candidate.Gain === 'function' &&
      typeof candidate.Compressor === 'function' &&
      typeof candidate.Limiter === 'function',
  );
}

/**
 * Tone.js-powered synthesizer for the JamConnect browser studio demo, with an
 * automatic click-free Web Audio fallback when `globalThis.Tone` is unavailable
 * (e.g., offline environments or headless unit tests).
 *
 * Supports three switchable voices (`jam303` warm acid bassline, `jam909`
 * punchy analog drums, and `jam-fm` polyphonic 2-operator FM synth) with live
 * MIDI CC modulation:
 * - CC 74: Cutoff / Tone / FM Index
 * - CC 71: Resonance / Punch / FM Harmonic Ratio
 * - CC 75: Decay
 * - CC 73: Attack (FM)
 * - CC 76: Modulator Detune (14-bit or 7-bit, FM)
 */
export class DemoSynthEngine {
  constructor(options = {}) {
    this.ctx = null;
    this.synthBus = null;
    this.master = null;
    this.localGain = null;
    this.streamDestination = null;
    this.muted = false;
    this.streamingActive = false;
    this.routedThroughMixer = false;
    this.cutoffNorm = 0.45;
    this.resonanceNorm = 0.55;
    this.decayNorm = 0.35;
    this.attackNorm = 0.08;
    this.detuneNorm = 0.5;

    this._toneOverride = options.tone ?? null;
    this.tone = null;
    this.toneGraph = null;
    this._lastVoiceTime = Object.create(null);
  }

  _resolveTone() {
    const candidate = this._toneOverride ?? globalThis.Tone;
    return hasToneApi(candidate) ? candidate : null;
  }

  isUsingTone() {
    return Boolean(this.toneGraph);
  }

  ensureContext() {
    const Tone = this._resolveTone();

    if (!this.ctx) {
      let rawCtx = null;
      if (Tone) {
        const toneCtx = Tone.getContext();
        rawCtx = toneCtx?.rawContext ?? toneCtx ?? null;
      } else {
        const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AudioCtx) {
          return null;
        }
        rawCtx = new AudioCtx();
      }

      if (!rawCtx) {
        return null;
      }

      this.ctx = rawCtx;
      this.synthBus = rawCtx.createGain();
      this.synthBus.gain.value = Tone ? 0.85 : 0.35;
      this.master = this.synthBus;

      this.localGain = rawCtx.createGain();
      this.localGain.gain.value = this.localGainTarget();
      this.synthBus.connect(this.localGain);
      this.localGain.connect(rawCtx.destination);

      if (Tone) {
        this._initToneGraph(Tone);
      }
    }

    if (this.tone && typeof this.tone.start === 'function' && this.ctx.state === 'suspended') {
      void this.tone.start();
    }
    if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  _initToneGraph(Tone) {
    if (this.toneGraph || !this.synthBus) {
      return;
    }
    this.tone = Tone;

    // Master warmth & dynamics chain: gentle air rolloff -> glue comp -> brickwall limiter
    const masterBus = new Tone.Gain(0.9);
    const masterWarmth = new Tone.Filter({
      type: 'lowpass',
      frequency: 13500,
      rolloff: -12,
      Q: 0.7,
    });
    const masterComp = new Tone.Compressor({
      threshold: -14,
      ratio: 2.8,
      attack: 0.015,
      release: 0.18,
    });
    const masterLimiter = new Tone.Limiter(-1);

    masterBus.connect(masterWarmth);
    masterWarmth.connect(masterComp);
    masterComp.connect(masterLimiter);
    masterLimiter.connect(this.synthBus);

    // 1. Acid 303 Bass: 2-voice fat sawtooth into -24dB ladder-style resonant filter,
    //    subtle warm saturation, high-cut smoothing, and light tempo-friendly delay.
    const acid303 = new Tone.MonoSynth({
      volume: -6,
      portamento: 0.014,
      oscillator: {
        type: 'fatsawtooth',
        count: 2,
        spread: 10,
      },
      filter: {
        type: 'lowpass',
        rolloff: -24,
        Q: 3.5,
      },
      envelope: {
        attack: 0.008,
        attackCurve: 'exponential',
        decay: 0.22,
        sustain: 0.14,
        release: 0.09,
        releaseCurve: 'exponential',
      },
      filterEnvelope: {
        attack: 0.008,
        decay: 0.2,
        sustain: 0.1,
        release: 0.09,
        baseFrequency: 180,
        octaves: 3.0,
        exponent: 2,
      },
    });
    const acidWarmth = new Tone.Filter({
      type: 'lowpass',
      frequency: 6800,
      rolloff: -12,
      Q: 0.7,
    });
    let acidOut = acid303;
    if (typeof Tone.Distortion === 'function') {
      const acidDrive = new Tone.Distortion({
        distortion: 0.16,
        wet: 0.22,
        oversample: '2x',
      });
      acidOut.connect(acidDrive);
      acidOut = acidDrive;
    }
    acidOut.connect(acidWarmth);
    if (typeof Tone.FeedbackDelay === 'function') {
      const acidDelay = new Tone.FeedbackDelay({
        delayTime: 0.24,
        feedback: 0.22,
        wet: 0.14,
      });
      acidWarmth.connect(acidDelay);
      acidDelay.connect(masterBus);
    } else {
      acidWarmth.connect(masterBus);
    }

    // 2. Polyphonic 2-Op FM Synth: smooth carrier & modulator envelopes so harmonics
    //    bloom cleanly without sharp transient clicks, warmed by LPF + chorus + delay.
    const fmSynth = new Tone.PolySynth(Tone.FMSynth, {
      maxPolyphony: 8,
      volume: -7,
      harmonicity: fmRatioFromNorm(this.resonanceNorm),
      modulationIndex: 1.5 + this.cutoffNorm * 8.5,
      oscillator: { type: 'sine' },
      modulation: { type: 'sine' },
      envelope: {
        attack: 0.012 + this.attackNorm * 0.22,
        attackCurve: 'exponential',
        decay: 0.16 + this.decayNorm * 0.65,
        sustain: 0.22,
        release: 0.24 + this.decayNorm * 0.45,
        releaseCurve: 'exponential',
      },
      modulationEnvelope: {
        attack: 0.016 + this.attackNorm * 0.16,
        attackCurve: 'exponential',
        decay: 0.14 + this.decayNorm * 0.5,
        sustain: 0.1,
        release: 0.2,
        releaseCurve: 'exponential',
      },
    });
    const fmFilter = new Tone.Filter({
      type: 'lowpass',
      frequency: 5600,
      rolloff: -12,
      Q: 0.7,
    });
    fmSynth.connect(fmFilter);
    let fmTail = fmFilter;
    if (typeof Tone.Chorus === 'function') {
      const fmChorus = new Tone.Chorus({
        frequency: 1.4,
        delayTime: 3.2,
        depth: 0.45,
        wet: 0.28,
      });
      if (typeof fmChorus.start === 'function') {
        fmChorus.start();
      }
      fmTail.connect(fmChorus);
      fmTail = fmChorus;
    }
    if (typeof Tone.FeedbackDelay === 'function') {
      const fmDelay = new Tone.FeedbackDelay({
        delayTime: 0.3,
        feedback: 0.24,
        wet: 0.18,
      });
      fmTail.connect(fmDelay);
      fmTail = fmDelay;
    }
    fmTail.connect(masterBus);

    // 3. Analog 909 Drum Kit: click-free envelopes, pink-noise snare/clap,
    //    band-shaped metallic hi-hat, and bus compression for warm punch.
    const drumBus = new Tone.Gain(0.95);
    const drumComp = new Tone.Compressor({
      threshold: -16,
      ratio: 3.2,
      attack: 0.008,
      release: 0.14,
    });
    drumBus.connect(drumComp);
    drumComp.connect(masterBus);

    const kick = new Tone.MembraneSynth({
      volume: -2,
      pitchDecay: 0.055,
      octaves: 5.2,
      oscillator: { type: 'sine' },
      envelope: {
        attack: 0.004,
        attackCurve: 'exponential',
        decay: 0.28,
        sustain: 0.001,
        release: 0.12,
        releaseCurve: 'exponential',
      },
    });
    const kickFilter = new Tone.Filter({
      type: 'lowpass',
      frequency: 2600,
      rolloff: -12,
      Q: 0.8,
    });
    kick.connect(kickFilter);
    kickFilter.connect(drumBus);

    const snareBody = new Tone.MembraneSynth({
      volume: -7,
      pitchDecay: 0.028,
      octaves: 1.7,
      oscillator: { type: 'triangle' },
      envelope: {
        attack: 0.004,
        attackCurve: 'exponential',
        decay: 0.11,
        sustain: 0.001,
        release: 0.06,
      },
    });
    snareBody.connect(drumBus);

    const snareNoise = new Tone.NoiseSynth({
      volume: -8,
      noise: { type: 'pink' },
      envelope: {
        attack: 0.005,
        decay: 0.17,
        sustain: 0,
        release: 0.06,
      },
    });
    const snareBand = new Tone.Filter({
      type: 'bandpass',
      frequency: 2100,
      Q: 1.3,
    });
    const snareAirCut = new Tone.Filter({
      type: 'lowpass',
      frequency: 7200,
      rolloff: -12,
    });
    snareNoise.connect(snareBand);
    snareBand.connect(snareAirCut);
    snareAirCut.connect(drumBus);

    const clap = new Tone.NoiseSynth({
      volume: -7,
      noise: { type: 'pink' },
      envelope: {
        attack: 0.007,
        decay: 0.18,
        sustain: 0,
        release: 0.08,
      },
    });
    const clapFilter = new Tone.Filter({
      type: 'bandpass',
      frequency: 1350,
      Q: 2.0,
    });
    clap.connect(clapFilter);
    clapFilter.connect(drumBus);

    const hat = new Tone.MetalSynth({
      volume: -14,
      harmonicity: 5.1,
      modulationIndex: 24,
      resonance: 3200,
      octaves: 1.2,
      envelope: {
        attack: 0.003,
        decay: 0.055,
        release: 0.025,
      },
    });
    const hatHighpass = new Tone.Filter({
      type: 'highpass',
      frequency: 6200,
      rolloff: -12,
    });
    const hatLowpass = new Tone.Filter({
      type: 'lowpass',
      frequency: 11200,
      rolloff: -12,
    });
    hat.connect(hatHighpass);
    hatHighpass.connect(hatLowpass);
    hatLowpass.connect(drumBus);

    this.toneGraph = {
      masterBus,
      masterWarmth,
      masterComp,
      masterLimiter,
      acid303,
      acidWarmth,
      fmSynth,
      fmFilter,
      drumBus,
      kick,
      kickFilter,
      snareBody,
      snareNoise,
      snareBand,
      clap,
      clapFilter,
      hat,
    };

    this._syncToneParams();
  }

  _syncToneParams() {
    if (!this.toneGraph) {
      return;
    }
    const { acid303, fmSynth, fmFilter, kick, kickFilter, snareNoise, snareBand, clap, hat } =
      this.toneGraph;

    // Acid 303 parameters
    const baseCutoff = 90 * 24 ** this.cutoffNorm;
    const acidDecay = 0.09 + this.decayNorm * 0.42;
    const acidQ = 1.0 + this.resonanceNorm * 9.5;
    if (typeof acid303.set === 'function') {
      acid303.set({
        filter: { Q: acidQ },
        envelope: {
          decay: acidDecay,
          release: 0.06 + this.decayNorm * 0.14,
        },
        filterEnvelope: {
          baseFrequency: baseCutoff,
          decay: acidDecay,
          release: 0.06 + this.decayNorm * 0.14,
        },
      });
    }

    // FM Synth parameters
    const ratio = fmRatioFromNorm(this.resonanceNorm);
    const detuneCents = (this.detuneNorm - 0.5) * 100;
    const fmAttack = 0.01 + this.attackNorm * 0.24;
    const fmDecay = 0.14 + this.decayNorm * 0.7;
    const fmModIndex = 0.8 + this.cutoffNorm * 8.5;
    if (typeof fmSynth.set === 'function') {
      fmSynth.set({
        harmonicity: ratio,
        modulationIndex: fmModIndex,
        detune: detuneCents,
        envelope: {
          attack: fmAttack,
          decay: fmDecay,
          release: 0.2 + this.decayNorm * 0.45,
        },
        modulationEnvelope: {
          attack: Math.max(0.012, fmAttack * 0.9),
          decay: fmDecay * 0.8,
          release: 0.16 + this.decayNorm * 0.3,
        },
      });
    }
    if (fmFilter?.frequency && 'value' in fmFilter.frequency) {
      fmFilter.frequency.value = 3200 + this.cutoffNorm * 5200;
    }

    // 909 Drum Kit parameters
    if (typeof kick.set === 'function') {
      kick.set({
        octaves: 4.2 + this.resonanceNorm * 2.8,
        envelope: {
          decay: 0.22 + this.decayNorm * 0.28,
        },
      });
    }
    if (kickFilter?.frequency && 'value' in kickFilter.frequency) {
      kickFilter.frequency.value = 1400 + this.cutoffNorm * 2600;
    }
    if (typeof snareNoise.set === 'function') {
      snareNoise.set({
        envelope: {
          decay: 0.11 + this.decayNorm * 0.18,
        },
      });
    }
    if (snareBand?.frequency && 'value' in snareBand.frequency) {
      snareBand.frequency.value = 1400 + this.cutoffNorm * 1800;
    }
    if (snareBand?.Q && 'value' in snareBand.Q) {
      snareBand.Q.value = 1.0 + this.resonanceNorm * 2.2;
    }
    if (typeof clap.set === 'function') {
      clap.set({
        envelope: {
          decay: 0.13 + this.decayNorm * 0.18,
        },
      });
    }
    if (typeof hat.set === 'function') {
      hat.set({
        envelope: {
          decay: 0.035 + this.decayNorm * 0.085,
        },
      });
    }
  }

  _nextVoiceTime(voiceKey, requestedTime) {
    const prev = this._lastVoiceTime[voiceKey];
    const safeTime =
      typeof prev === 'number' && requestedTime <= prev ? prev + 0.001 : requestedTime;
    this._lastVoiceTime[voiceKey] = safeTime;
    return safeTime;
  }

  localGainTarget() {
    return !this.muted && !this.routedThroughMixer ? 1 : 0;
  }

  applyLocalGain() {
    if (!this.localGain || !this.ctx) {
      return;
    }
    const target = this.localGainTarget();
    if (typeof this.localGain.gain.setTargetAtTime === 'function') {
      this.localGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.01);
    } else {
      this.localGain.gain.value = target;
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applyLocalGain();
  }

  setStreamingActive(active) {
    this.streamingActive = Boolean(active);
  }

  setRoutedThroughMixer(routed) {
    this.routedThroughMixer = Boolean(routed);
    this.applyLocalGain();
  }

  getLocalMonitorBus() {
    const ctx = this.ensureContext();
    return ctx ? this.synthBus || this.master : null;
  }

  getOutputMediaStream() {
    const ctx = this.ensureContext();
    const bus = this.synthBus || this.master;
    if (!ctx || !bus) {
      return null;
    }
    if (!this.streamDestination && typeof ctx.createMediaStreamDestination === 'function') {
      this.streamDestination = ctx.createMediaStreamDestination();
      bus.connect(this.streamDestination);
    }
    return this.streamDestination?.stream ?? null;
  }

  applyMidiCC(cc, value, is14bit = false) {
    const maxVal = is14bit ? 16383 : 127;
    const norm = clamp01(value / maxVal, 0);
    let result = null;
    if (cc === 74) {
      this.cutoffNorm = norm;
      result = { param: 'cutoff', norm };
    } else if (cc === 71) {
      this.resonanceNorm = norm;
      result = { param: 'resonance', norm };
    } else if (cc === 75) {
      this.decayNorm = norm;
      result = { param: 'decay', norm };
    } else if (cc === 73) {
      this.attackNorm = norm;
      result = { param: 'attack', norm };
    } else if (cc === 76) {
      this.detuneNorm = norm;
      result = { param: 'detune', norm };
    }
    if (result) {
      this._syncToneParams();
    }
    return result;
  }

  getCcValue(cc, is14bit = false) {
    const scale = is14bit ? 16383 : 127;
    if (cc === 74) return Math.round(this.cutoffNorm * scale);
    if (cc === 71) return Math.round(this.resonanceNorm * scale);
    if (cc === 75) return Math.round(this.decayNorm * scale);
    if (cc === 73) return Math.round(this.attackNorm * scale);
    if (cc === 76) return Math.round(this.detuneNorm * scale);
    return 0;
  }

  getFmPatch() {
    return {
      fmIndex: Math.round(this.cutoffNorm * 127),
      fmRatio: Math.round(this.resonanceNorm * 127),
      attack: Math.round(this.attackNorm * 127),
      decay: Math.round(this.decayNorm * 127),
    };
  }

  applyFmPatch(patch) {
    if (!patch) {
      return;
    }
    if (Number.isFinite(patch.fmIndex)) {
      this.cutoffNorm = clamp01(patch.fmIndex / 127, this.cutoffNorm);
    }
    if (Number.isFinite(patch.fmRatio)) {
      this.resonanceNorm = clamp01(patch.fmRatio / 127, this.resonanceNorm);
    }
    if (Number.isFinite(patch.attack)) {
      this.attackNorm = clamp01(patch.attack / 127, this.attackNorm);
    }
    if (Number.isFinite(patch.decay)) {
      this.decayNorm = clamp01(patch.decay / 127, this.decayNorm);
    }
    this._syncToneParams();
  }

  triggerNote(appType, note, velocity = 100, whenOffsetSec = 0) {
    if (appType === 'controller' || appType === 'visualizer') {
      return;
    }
    const ctx = this.ensureContext();
    const bus = this.synthBus || this.master;
    if (!ctx || !bus || (this.muted && !this.streamingActive && !this.routedThroughMixer)) {
      return;
    }
    const vel = Math.max(0.05, Math.min(1, velocity / 127));
    const offset = Math.max(0, whenOffsetSec);

    if (this.toneGraph) {
      const now =
        this.tone && typeof this.tone.now === 'function' ? this.tone.now() : ctx.currentTime;
      const startTime = now + offset;
      if (appType === 'jam909') {
        this._triggerToneDrum(note, vel, startTime);
      } else if (appType === 'jam-fm') {
        this._triggerToneFm(note, vel, startTime);
      } else {
        this._triggerToneAcid303(note, vel, startTime);
      }
      return;
    }

    const startTime = ctx.currentTime + offset;
    if (appType === 'jam909') {
      this.triggerDrum(ctx, note, vel, startTime);
    } else if (appType === 'jam-fm') {
      this.triggerFmSynth(ctx, note, vel, startTime);
    } else {
      this.triggerAcid303(ctx, note, vel, startTime);
    }
  }

  _triggerToneAcid303(note, vel, startTime) {
    const { acid303 } = this.toneGraph;
    const t = this._nextVoiceTime('acid303', startTime);
    const freq = midiNoteToFreq(note);
    const duration = 0.08 + this.decayNorm * 0.28;
    if (typeof acid303.set === 'function') {
      acid303.set({
        filterEnvelope: {
          octaves: 1.8 + vel * 2.4,
        },
      });
    }
    acid303.triggerAttackRelease(freq, duration, t, vel);
  }

  _triggerToneFm(note, vel, startTime) {
    const { fmSynth } = this.toneGraph;
    const freq = midiNoteToFreq(note);
    const duration = 0.08 + this.attackNorm * 0.18 + this.decayNorm * 0.36;
    fmSynth.triggerAttackRelease(freq, duration, startTime, vel);
  }

  _triggerToneDrum(note, vel, startTime) {
    const { kick, snareBody, snareNoise, clap, hat } = this.toneGraph;
    if (note === 36) {
      const t = this._nextVoiceTime('kick', startTime);
      const kickFreq = 42 + this.cutoffNorm * 16;
      const dur = 0.16 + this.decayNorm * 0.24;
      kick.triggerAttackRelease(kickFreq, dur, t, vel);
      return;
    }
    if (note === 38) {
      const tBody = this._nextVoiceTime('snareBody', startTime);
      const tNoise = this._nextVoiceTime('snareNoise', startTime);
      snareBody.triggerAttackRelease(185, 0.09, tBody, vel * 0.85);
      snareNoise.triggerAttackRelease(0.11 + this.decayNorm * 0.14, tNoise, vel * 0.9);
      return;
    }
    if (note === 39) {
      const tClap = this._nextVoiceTime('clap', startTime);
      clap.triggerAttackRelease(0.12 + this.decayNorm * 0.14, tClap, vel * 0.95);
      return;
    }
    const tHat = this._nextVoiceTime('hat', startTime);
    const hatFreq = 240 + this.cutoffNorm * 140;
    const hatDur = 0.035 + this.decayNorm * 0.065;
    hat.triggerAttackRelease(hatFreq, hatDur, tHat, vel * 0.75);
  }

  // --- Click-free Web Audio fallback (used when Tone.js is not loaded) ---

  triggerAcid303(ctx, note, vel, startTime) {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const amp = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(midiNoteToFreq(note), startTime);

    const baseCutoff = 110 * 32 ** this.cutoffNorm;
    const peakCutoff = Math.min(7000, baseCutoff * (1.6 + vel * 2.0));
    const decaySec = 0.08 + this.decayNorm * 0.38;

    filter.type = 'lowpass';
    filter.Q.setValueAtTime(0.9 + this.resonanceNorm * 11, startTime);
    filter.frequency.setValueAtTime(peakCutoff, startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(80, baseCutoff), startTime + decaySec);

    amp.gain.setValueAtTime(0.0001, startTime);
    amp.gain.linearRampToValueAtTime(0.42 * vel, startTime + 0.009);
    amp.gain.exponentialRampToValueAtTime(0.0001, startTime + decaySec + 0.06);

    osc.connect(filter);
    filter.connect(amp);
    amp.connect(this.master);

    osc.start(startTime);
    osc.stop(startTime + decaySec + 0.09);
  }

  triggerFmSynth(ctx, note, vel, startTime) {
    const carrierFreq = midiNoteToFreq(note);
    const ratio = fmRatioFromNorm(this.resonanceNorm);
    const detuneCents = (this.detuneNorm - 0.5) * 100;
    const attackSec = 0.01 + this.attackNorm * 0.22;
    const decaySec = 0.12 + this.decayNorm * 0.72;
    const stopTime = startTime + attackSec + decaySec + 0.08;

    // 2-operator FM: Modulator -> modGain -> Carrier.frequency -> amp -> master
    const carrier = ctx.createOscillator();
    const modulator = ctx.createOscillator();
    const modGain = ctx.createGain();
    const amp = ctx.createGain();

    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(carrierFreq, startTime);

    modulator.type = 'sine';
    modulator.frequency.setValueAtTime(carrierFreq * ratio, startTime);
    if (modulator.detune && typeof modulator.detune.setValueAtTime === 'function') {
      modulator.detune.setValueAtTime(detuneCents, startTime);
    }

    const peakModHz = Math.max(1, carrierFreq * (0.25 + this.cutoffNorm * 3.8) * vel);
    modGain.gain.setValueAtTime(0.5, startTime);
    modGain.gain.linearRampToValueAtTime(peakModHz, startTime + Math.max(0.01, attackSec * 0.8));
    modGain.gain.exponentialRampToValueAtTime(
      Math.max(0.5, peakModHz * 0.08),
      startTime + attackSec + decaySec * 0.85,
    );

    amp.gain.setValueAtTime(0.0001, startTime);
    amp.gain.linearRampToValueAtTime(0.4 * vel, startTime + attackSec);
    amp.gain.exponentialRampToValueAtTime(0.0001, startTime + attackSec + decaySec);

    modulator.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(amp);
    amp.connect(this.master);

    carrier.start(startTime);
    modulator.start(startTime);
    carrier.stop(stopTime);
    modulator.stop(stopTime);
  }

  triggerDrum(ctx, note, vel, startTime) {
    if (note === 36) {
      // 909 Kick: pitch-swept sine with 4ms click-free attack
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(150, startTime);
      osc.frequency.exponentialRampToValueAtTime(42, startTime + 0.085);
      amp.gain.setValueAtTime(0.0001, startTime);
      amp.gain.linearRampToValueAtTime(0.82 * vel, startTime + 0.004);
      amp.gain.exponentialRampToValueAtTime(0.001, startTime + 0.24 + this.decayNorm * 0.25);
      osc.connect(amp);
      amp.connect(this.master);
      osc.start(startTime);
      osc.stop(startTime + 0.52);
      return;
    }

    // Filtered noise burst with smooth 4ms attack for snare (38), clap (39), or closed hat (42+)
    const duration = note === 42 ? 0.05 + this.decayNorm * 0.06 : 0.14 + this.decayNorm * 0.18;
    const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = note === 42 ? 'bandpass' : 'bandpass';
    filter.frequency.setValueAtTime(
      note === 42 ? 7500 : note === 39 ? 1400 : 1950 * (0.65 + this.cutoffNorm),
      startTime,
    );
    filter.Q.setValueAtTime(1.1 + this.resonanceNorm * 3.2, startTime);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, startTime);
    amp.gain.linearRampToValueAtTime(0.42 * vel, startTime + 0.004);
    amp.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    noise.connect(filter);
    filter.connect(amp);
    amp.connect(this.master);
    noise.start(startTime);

    if (note === 38) {
      // Snare tonal body with smooth 3ms attack
      const body = ctx.createOscillator();
      const bodyAmp = ctx.createGain();
      body.type = 'triangle';
      body.frequency.setValueAtTime(190, startTime);
      body.frequency.exponentialRampToValueAtTime(115, startTime + 0.08);
      bodyAmp.gain.setValueAtTime(0.0001, startTime);
      bodyAmp.gain.linearRampToValueAtTime(0.34 * vel, startTime + 0.003);
      bodyAmp.gain.exponentialRampToValueAtTime(0.001, startTime + 0.12);
      body.connect(bodyAmp);
      bodyAmp.connect(this.master);
      body.start(startTime);
      body.stop(startTime + 0.14);
    }
  }
}
