import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parameters } from '../apps/jam303/jam303-audiograph-params.ts';
import {
  JAM303_NOTES,
  JAM303_PAYLOAD_BYTE_LENGTH,
  JAM303_SCHEMA_VERSION,
  jam303PatternCodec,
  midiNoteToName,
  type Jam303Step,
} from '../apps/jam303/jam303-codec.ts';
import {
  JAM303_CUTOFF_LFO_CENTER_HZ,
  JAM303_FILTER_CEILING_HZ,
  JAM303_MAX_DELAY_FEEDBACK,
  JAM303_MAX_FILTER_PEAK_HZ,
  Jam303AudioGraph,
  clampDelayFeedback,
  clampFilterEnvelopeOctaves,
  scaleTb303Resonance,
} from '../apps/jam303/jam303-audiograph.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';

test('jam303.full.v1 codec round-trips all 16 steps, notes, octaves, flags, and swing', () => {
  assert.equal(jam303PatternCodec.schemaVersion, 'jam303.full.v1');
  assert.equal(JAM303_SCHEMA_VERSION, 'jam303.full.v1');

  const steps: Jam303Step[] = Array.from({ length: 16 }, (_, i) => ({
    note: JAM303_NOTES[i % JAM303_NOTES.length],
    octave: i % 5,
    gate: i % 2 === 0,
    accent: i % 3 === 0,
    slide: i % 5 === 0,
  }));

  const bytes = jam303PatternCodec.encode({ patterns: { tb303: steps }, swingPct: 37 });
  assert.equal(bytes.length, JAM303_PAYLOAD_BYTE_LENGTH);
  assert.equal(bytes.length, 35);

  const decoded = jam303PatternCodec.decode(bytes, JAM303_SCHEMA_VERSION);
  assert.ok(decoded, 'decode should succeed for valid payload');
  assert.equal(decoded.swingPct, 37);
  assert.deepEqual(decoded.patterns.tb303, steps);
});

test('jam303.full.v1 codec clamps swing and octaves on encode', () => {
  const steps: Jam303Step[] = Array.from({ length: 16 }, (_, i) => ({
    note: i === 0 ? 'F#' : i === 1 ? 'INVALID' : 'C',
    octave: i === 0 ? 99 : i === 1 ? -4 : 2,
    gate: i === 0,
    accent: i === 1,
    slide: false,
  }));

  const highSwing = jam303PatternCodec.encode({ patterns: { tb303: steps }, swingPct: 185 });
  const decHigh = jam303PatternCodec.decode(highSwing);
  assert.ok(decHigh);
  assert.equal(decHigh.swingPct, 100);
  assert.equal(decHigh.patterns.tb303[0].note, 'F#');
  assert.equal(decHigh.patterns.tb303[0].octave, 7);
  assert.equal(decHigh.patterns.tb303[1].note, 'C');
  assert.equal(decHigh.patterns.tb303[1].octave, 0);

  const lowSwing = jam303PatternCodec.encode({ patterns: { tb303: [] }, swingPct: -42 });
  const decLow = jam303PatternCodec.decode(lowSwing);
  assert.ok(decLow);
  assert.equal(decLow.swingPct, 0);
  assert.equal(decLow.patterns.tb303.length, 16);
  assert.deepEqual(decLow.patterns.tb303[0], {
    note: 'C',
    octave: 2,
    gate: false,
    accent: false,
    slide: false,
  });
});

test('jam303.full.v1 codec rejects malformed and wrong-length buffers returning null', () => {
  const valid = jam303PatternCodec.encode({
    patterns: {
      tb303: [{ note: 'C', octave: 2, gate: true, accent: false, slide: false }],
    },
    swingPct: 15,
  });

  // Wrong schema version
  assert.equal(jam303PatternCodec.decode(valid, 'jam909.full.v1'), null);

  // Wrong lengths
  assert.equal(jam303PatternCodec.decode(new Uint8Array(0)), null);
  assert.equal(jam303PatternCodec.decode(valid.slice(0, valid.length - 1)), null);
  const tooLong = new Uint8Array(valid.length + 1);
  tooLong.set(valid);
  assert.equal(jam303PatternCodec.decode(tooLong), null);

  // Bad magic byte
  const badMagic = valid.slice();
  badMagic[0] = 0x99;
  assert.equal(jam303PatternCodec.decode(badMagic), null);

  // Bad version byte
  const badVersion = valid.slice();
  badVersion[1] = 0x02;
  assert.equal(jam303PatternCodec.decode(badVersion), null);

  // Invalid note index (12..15)
  const badNote = valid.slice();
  badNote[3] = 0x0c | (2 << 4);
  assert.equal(jam303PatternCodec.decode(badNote), null);

  // Reserved high bit in pitch byte
  const badPitchHighBit = valid.slice();
  badPitchHighBit[3] |= 0x80;
  assert.equal(jam303PatternCodec.decode(badPitchHighBit), null);

  // Unknown flag bits
  const badFlags = valid.slice();
  badFlags[4] = 0x08;
  assert.equal(jam303PatternCodec.decode(badFlags), null);
});

test('ParameterCcBridge preserves all Jam303 hardware MIDI CCs and fits within 128 slots', () => {
  const bridge = new ParameterCcBridge(parameters);

  assert.ok(bridge.specs.length > 0 && bridge.specs.length <= MAX_CC_SLOTS);
  assert.equal(bridge.specs.length, 26);

  // Verify compressor.release maps to release.value (regression guard for legacy typo)
  assert.equal(parameters.compressor.release.deviceParameter, 'release.value');

  // Verify all hardware MIDI CCs are preserved
  const expectedHardwareCcs: Record<string, number> = {
    'tb303.tune': 94,
    'tb303.cutoff': 74,
    'tb303.resonance': 71,
    'tb303.envMod': 1,
    'tb303.decay': 80,
    'tb303.accent': 11,
    'distortion.drive': 77,
  };
  for (const [paramId, expectedCc] of Object.entries(expectedHardwareCcs)) {
    const entry = bridge.getEntryByParamId(paramId);
    assert.ok(entry, `Expected parameter ${paramId} in Jam303 CC bridge`);
    assert.equal(entry.spec.cc, expectedCc, `${paramId} must map to CC ${expectedCc}`);
    assert.equal(entry.explicitMidiCc, expectedCc);
  }

  // Every spec must have a unique CC number in 0..127
  const uniqueCcs = new Set(bridge.specs.map((s) => s.cc));
  assert.equal(uniqueCcs.size, bridge.specs.length);
  for (const cc of uniqueCcs) {
    assert.ok(Number.isInteger(cc) && cc >= 0 && cc < MAX_CC_SLOTS);
  }

  // Round-trip & clamping checks across continuous, stepped, and option params
  const encCutoff = bridge.encodeParamToCc('tb303.cutoff', 99_999);
  assert.ok(encCutoff && encCutoff.cc === 74 && encCutoff.is14bit);
  assert.equal(encCutoff.value, 16_383);
  const decCutoff = bridge.decodeCcToParam(74, encCutoff.value, true);
  assert.deepEqual(decCutoff, { parameterId: 'tb303.cutoff', value: 8000 });

  const encCutoffLow = bridge.encodeParamToCc('tb303.cutoff', -500);
  assert.ok(encCutoffLow);
  assert.equal(encCutoffLow.value, 0);
  const decCutoffLow = bridge.decodeCcToParam(74, -50, true);
  assert.deepEqual(decCutoffLow, { parameterId: 'tb303.cutoff', value: 100 });

  const encDrive = bridge.encodeParamToCc('distortion.drive', 0.5);
  assert.ok(encDrive && encDrive.cc === 77 && encDrive.is14bit);
  const decDrive = bridge.decodeCcToParam(77, encDrive.value, true);
  assert.ok(decDrive && typeof decDrive.value === 'number');
  assert.ok(Math.abs(decDrive.value - 0.5) < 0.001);

  const encTune = bridge.encodeParamToCc('tb303.tune', 300);
  assert.ok(encTune && encTune.cc === 94 && encTune.is14bit);
  const decTune = bridge.decodeCcToParam(94, encTune.value, true);
  assert.deepEqual(decTune, { parameterId: 'tb303.tune', value: 300 });

  const waveformEntry = bridge.getEntryByParamId('tb303.waveform');
  assert.ok(waveformEntry);
  const encWave = bridge.encodeParamToCc('tb303.waveform', 'square');
  assert.deepEqual(encWave, { cc: waveformEntry.spec.cc, value: 1, is14bit: false });
  assert.deepEqual(bridge.decodeCcToParam(waveformEntry.spec.cc, 99, false), {
    parameterId: 'tb303.waveform',
    value: 'square',
  });
  assert.deepEqual(bridge.decodeCcToParam(waveformEntry.spec.cc, -5, false), {
    parameterId: 'tb303.waveform',
    value: 'sawtooth',
  });
});

test('midiNoteToName converts MIDI note numbers accurately with clamping', () => {
  assert.equal(midiNoteToName(36), 'C2');
  assert.equal(midiNoteToName(48), 'C3');
  assert.equal(midiNoteToName(60), 'C4');
  assert.equal(midiNoteToName(69), 'A4');
  assert.equal(midiNoteToName(-10), 'C-1');
  assert.equal(midiNoteToName(200), 'G9');
});

test('Jam303 safety helpers clamp resonance, filter envelope octaves, and delay feedback', () => {
  assert.equal(scaleTb303Resonance(1), 1);
  assert.ok(Math.abs(scaleTb303Resonance(4.8) - 3.09) < 1e-6);
  assert.ok(Math.abs(scaleTb303Resonance(20) - 11.45) < 1e-6);
  assert.ok(Math.abs(scaleTb303Resonance(99) - 11.45) < 1e-6);
  assert.equal(scaleTb303Resonance(-5), 1);
  assert.equal(scaleTb303Resonance(Number.NaN), 1);

  for (const baseFreq of [60, 200, 400, 2000, 8000, 12500, 16000]) {
    const oct = clampFilterEnvelopeOctaves(7.5, baseFreq);
    assert.ok(oct >= 0);
    if (baseFreq <= JAM303_MAX_FILTER_PEAK_HZ) {
      assert.ok(baseFreq * Math.pow(2, oct) <= JAM303_MAX_FILTER_PEAK_HZ + 1e-6);
    } else {
      assert.equal(oct, 0);
    }
  }
  assert.equal(clampFilterEnvelopeOctaves(-2, 400), 0);

  assert.equal(clampDelayFeedback(-0.5), 0);
  assert.equal(clampDelayFeedback(0.3), 0.3);
  assert.equal(clampDelayFeedback(1.0), JAM303_MAX_DELAY_FEEDBACK);
  assert.equal(clampDelayFeedback(2.5), JAM303_MAX_DELAY_FEEDBACK);
});

test('Jam303AudioGraph enforces master safety, scaled Q, octave clamp, lazy cutoffLfo, delay cap, and live/step loudness parity', () => {
  const prevTone = (globalThis as { Tone?: unknown }).Tone;
  const prevRes = parameters.tb303.resonance.value;
  const prevFeedback = parameters.delay.feedback.value;
  const prevCutoff = parameters.tb303.cutoff.value;
  const prevEnvMod = parameters.tb303.envMod.value;

  const filterCtorCalls: Array<Record<string, unknown> | undefined> = [];
  const lfoEvents: string[] = [];
  const volumeEvents: Array<{ method: string; value: number; ramp?: number; time: number }> = [];
  const limiterArgs: number[] = [];
  const compressorArgs: Array<[number, number]> = [];
  const makeNode = (extra: Record<string, unknown> = {}) => ({
    connect() {
      return this;
    },
    disconnect() {
      return this;
    },
    toDestination() {
      return this;
    },
    chain() {
      return this;
    },
    ...extra,
  });

  (globalThis as { Tone?: unknown }).Tone = {
    Split: class {
      constructor() {
        return makeNode();
      }
    },
    Merge: class {
      constructor() {
        return makeNode();
      }
    },
    Compressor: class {
      threshold: { value: number };
      ratio: { value: number };
      knee = { value: 30 };
      attack = { value: 0.003 };
      release = { value: 0.25 };
      constructor(threshold = 0, ratio = 1) {
        compressorArgs.push([threshold, ratio]);
        this.threshold = { value: threshold };
        this.ratio = { value: ratio };
        Object.assign(this, makeNode());
      }
    },
    Limiter: class {
      threshold: { value: number };
      constructor(threshold = 0) {
        limiterArgs.push(threshold);
        this.threshold = { value: threshold };
        Object.assign(this, makeNode());
      }
    },
    Gain: class {
      gain: { value: number };
      constructor(value = 1) {
        this.gain = { value };
        Object.assign(this, makeNode());
      }
    },
    PingPongDelay: class {
      delayTime: { value: unknown };
      feedback: { value: unknown };
      wet: { value: unknown };
      constructor(opts: { delayTime: unknown; feedback: unknown; wet: unknown }) {
        this.delayTime = { value: opts.delayTime };
        this.feedback = { value: opts.feedback };
        this.wet = { value: opts.wet };
        Object.assign(this, makeNode());
      }
    },
    Distortion: class {
      oversample: string;
      distortion: number;
      wet: { value: unknown };
      constructor(opts: { oversample: string; distortion: number; wet: unknown }) {
        this.oversample = opts.oversample;
        this.distortion = opts.distortion;
        this.wet = { value: opts.wet };
        Object.assign(this, makeNode());
      }
    },
    MonoSynth: class {
      oscillator: { type: string; detune: { value: number } };
      envelope: Record<string, number>;
      filter: { Q: { value: number }; type: string; rolloff: number };
      filterEnvelope: Record<string, number>;
      volume = {
        value: 0,
        setValueAtTime(v: number, t: number) {
          volumeEvents.push({ method: 'setValueAtTime', value: v, time: t });
          this.value = v;
        },
        rampTo(v: number, r: number, t: number) {
          volumeEvents.push({ method: 'rampTo', value: v, ramp: r, time: t });
          this.value = v;
        },
      };
      portamento = 0;
      constructor(opts: {
        oscillator: { type: string };
        envelope: Record<string, number>;
        filter: { Q: number; type: string; rolloff: number };
        filterEnvelope: Record<string, number>;
      }) {
        this.oscillator = { type: opts.oscillator.type, detune: { value: 0 } };
        this.envelope = { ...opts.envelope };
        this.filter = {
          Q: { value: opts.filter.Q },
          type: opts.filter.type,
          rolloff: opts.filter.rolloff,
        };
        this.filterEnvelope = { ...opts.filterEnvelope };
        Object.assign(this, makeNode());
      }
      triggerAttackRelease() {}
      triggerAttack() {}
      triggerRelease() {}
    },
    Filter: class {
      frequency: { value: number; overridden: boolean };
      detune: { value: number; overridden: boolean };
      type: string;
      rolloff: number;
      Q: { value: number };
      constructor(opts?: Record<string, unknown>) {
        filterCtorCalls.push(opts);
        this.frequency = { value: Number(opts?.frequency ?? 350), overridden: false };
        this.detune = { value: Number(opts?.detune ?? 0), overridden: false };
        this.type = String(opts?.type ?? 'lowpass');
        this.rolloff = Number(opts?.rolloff ?? -12);
        this.Q = { value: Number(opts?.Q ?? 1) };
        Object.assign(this, makeNode());
      }
    },
    LFO: class {
      frequency: { value: unknown };
      // Real Tone.LFO defaults amplitude.value to 1
      amplitude = { value: 1 };
      phase = 0;
      min: number;
      max: number;
      constructor(frequency: unknown, min: number, max: number) {
        this.frequency = { value: frequency };
        this.min = min;
        this.max = max;
      }
      toDestination() {
        return this;
      }
      chain() {
        return this;
      }
      connect(dest: unknown) {
        if (dest && typeof dest === 'object' && 'overridden' in dest) {
          (dest as { overridden: boolean }).overridden = true;
        }
        lfoEvents.push(`connect:${this.min}-${this.max}:${typeof dest}`);
        return this;
      }
      disconnect(dest?: unknown) {
        // Mirrors Tone.js 15.1.22: disconnect() intentionally does NOT clear overridden
        lfoEvents.push(`disconnect:${this.min}-${this.max}:${typeof dest}`);
        return this;
      }
      sync() {
        return this;
      }
      unsync() {
        return this;
      }
      start() {
        return this;
      }
      stop() {
        return this;
      }
    },
  };

  try {
    // Contract & de-harshing param defaults
    assert.deepEqual(parameters.distortion.oversample.options, ['none', '2x', '4x']);
    assert.equal(parameters.distortion.oversample.value, '2x');
    assert.equal(parameters.distortion.drive.value, 0.24);
    assert.equal(parameters.distortion.dryWet.value, 0.45);
    assert.equal(parameters.limiter.threshold.value, -1.5);
    assert.equal(parameters.limiter.makeup.value, 1);

    const graph = new Jam303AudioGraph();

    // Master bus safety
    assert.deepEqual(limiterArgs, [-1.5]);
    assert.deepEqual(compressorArgs, [[-18, 3]]);
    assert.equal(graph.makeupGain.gain.value, 1);
    const comp = graph.masterCompressor as unknown as {
      knee: { value: number };
      attack: { value: number };
      release: { value: number };
    };
    assert.equal(comp.knee.value, 12);
    assert.equal(comp.attack.value, 0.015);
    assert.equal(comp.release.value, 0.15);

    // Envelopes & distortion defaults
    assert.equal(graph.tb303.envelope.attack, 0.0045);
    assert.equal(graph.tb303.envelope.release, 0.065);
    assert.equal(graph.tb303.filterEnvelope.attack, 0.005);
    assert.equal(graph.distortion.oversample, '2x');
    assert.equal(graph.distortion.distortion, 0.24);
    assert.equal(graph.distortion.wet.value, 0.45);

    // Series ceiling filter + lazy cutoffLfo on filter.detune (never overrides filter.frequency)
    assert.deepEqual(filterCtorCalls[0], {
      type: 'lowpass',
      frequency: JAM303_FILTER_CEILING_HZ,
      rolloff: -12,
      Q: 0.7,
    });
    assert.equal(graph.filter.frequency.value, JAM303_FILTER_CEILING_HZ);
    assert.equal((graph.filter.frequency as unknown as { overridden: boolean }).overridden, false);
    assert.equal(lfoEvents.length, 0, 'No LFO should connect or spuriously disconnect at amount=0 init');

    graph.cutoffLfo.amount = 0.5;
    assert.equal(graph.filter.frequency.value, JAM303_CUTOFF_LFO_CENTER_HZ);
    assert.equal((graph.filter.frequency as unknown as { overridden: boolean }).overridden, false);
    assert.equal((graph.filter.detune as unknown as { overridden: boolean }).overridden, true);
    assert.equal(lfoEvents.length, 1);
    assert.ok(lfoEvents[0].startsWith('connect:-3600-1200'));

    graph.cutoffLfo.amount = 0;
    assert.equal(graph.filter.frequency.value, JAM303_FILTER_CEILING_HZ);
    assert.equal((graph.filter.frequency as unknown as { overridden: boolean }).overridden, false);
    assert.equal(lfoEvents.length, 2);
    assert.ok(lfoEvents[1].startsWith('disconnect:-3600-1200'));

    // Scaled resonance preserves UI param value
    assert.ok(Math.abs(Number(graph.tb303.filter.Q.value) - scaleTb303Resonance(4.8)) < 1e-6);
    graph.updateDeviceParameterValue('tb303', 'resonance', 20);
    assert.equal(graph.params.tb303.resonance.value, 20);
    assert.ok(Math.abs(Number(graph.tb303.filter.Q.value) - 11.45) < 1e-6);

    // Delay feedback capped at 0.9 while preserving UI param value
    graph.updateDeviceParameterValue('delay', 'feedback', 1);
    assert.equal(graph.params.delay.feedback.value, 1);
    assert.equal(graph.delay.feedback.value, 0.9);

    // Octave clamping across envMod setter, cutoff update, step note, and live note
    graph.updateDeviceParameterValue('tb303', 'cutoff', 6000);
    graph.tb303.envMod = 1;
    assert.ok(6000 * Math.pow(2, graph.tb303.filterEnvelope.octaves) <= JAM303_MAX_FILTER_PEAK_HZ + 1e-6);

    // Raising cutoff after envMod also re-clamps octaves
    graph.updateDeviceParameterValue('tb303', 'cutoff', 8000);
    assert.ok(8000 * Math.pow(2, graph.tb303.filterEnvelope.octaves) <= JAM303_MAX_FILTER_PEAK_HZ + 1e-6);

    // Live vs sequencer loudness parity (-6 accent / -10 normal) with smoothing & time clamp
    volumeEvents.length = 0;
    graph.params.tb303.envMod.value = 1;
    graph.play303StepNote('C2', false, false, '16n', -0.5);
    assert.deepEqual(volumeEvents.at(-1), { method: 'rampTo', value: -10, ramp: 0.005, time: 0 });
    assert.ok(8000 * Math.pow(2, graph.tb303.filterEnvelope.octaves) <= JAM303_MAX_FILTER_PEAK_HZ + 1e-6);

    graph.start303Note('C2', false, 1.0);
    assert.deepEqual(volumeEvents.at(-1), { method: 'rampTo', value: -10, ramp: 0.005, time: 1.0 });

    graph.play303StepNote('C2', true, false, '16n', 1.25);
    assert.deepEqual(volumeEvents.at(-1), { method: 'rampTo', value: -6, ramp: 0.005, time: 1.25 });

    graph.start303Note('C2', true, 1.5);
    assert.deepEqual(volumeEvents.at(-1), { method: 'rampTo', value: -6, ramp: 0.005, time: 1.5 });
    assert.ok(8000 * Math.pow(2, graph.tb303.filterEnvelope.octaves) <= JAM303_MAX_FILTER_PEAK_HZ + 1e-6);
  } finally {
    parameters.tb303.resonance.value = prevRes;
    parameters.delay.feedback.value = prevFeedback;
    parameters.tb303.cutoff.value = prevCutoff;
    parameters.tb303.envMod.value = prevEnvMod;
    if (prevTone === undefined) delete (globalThis as { Tone?: unknown }).Tone;
    else (globalThis as { Tone?: unknown }).Tone = prevTone;
  }
});

