import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  JAMFM_ACCEPTED_SCHEMA_VERSIONS,
  JAMFM_DURATIONS,
  JAMFM_NOTES,
  JAMFM_PAYLOAD_BYTES,
  JAMFM_SCHEMA_VERSION,
  JAMFM_STEP_COUNT,
  decodeJamFmPattern,
  encodeJamFmPattern,
  jamFmPatternCodec,
  midiNoteToName,
  noteNameToMidi,
  type JamFMStep,
} from '../apps/jamFM/jamfm-codec.ts';
import {
  JamFMAudioGraph,
  jamFmParameters,
  scaleFilterResonance,
} from '../apps/jamFM/jamFM-audiograph.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';

test('jam-fm.full.v1 codec round-trips 16 steps with duration, velocity, flags, and swing', () => {
  assert.equal(jamFmPatternCodec.schemaVersion, JAMFM_SCHEMA_VERSION);
  assert.equal(JAMFM_SCHEMA_VERSION, 'jam-fm.full.v1');
  assert.deepEqual(jamFmPatternCodec.acceptedSchemaVersions, ['jamfm.full.v1']);
  assert.deepEqual(JAMFM_ACCEPTED_SCHEMA_VERSIONS, ['jamfm.full.v1']);
  assert.equal(JAMFM_PAYLOAD_BYTES, 52);

  const steps: JamFMStep[] = Array.from({ length: JAMFM_STEP_COUNT }, (_, i) => ({
    note: JAMFM_NOTES[i % JAMFM_NOTES.length],
    octave: i % 6, // covers 0..5
    gate: i % 2 === 0,
    accent: i % 3 === 0,
    slide: i % 5 === 0,
    duration: JAMFM_DURATIONS[i % JAMFM_DURATIONS.length],
    velocity: i % 4 === 0 ? 1.0 : i % 4 === 1 ? 0.8 : i % 4 === 2 ? 0.4 : 0.0,
  }));

  const encoded = jamFmPatternCodec.encode({
    patterns: { fm: steps },
    swingPct: 37,
  });
  assert.equal(encoded.byteLength, JAMFM_PAYLOAD_BYTES);

  // Decode canonical schema
  const decoded = jamFmPatternCodec.decode(encoded, 'jam-fm.full.v1');
  assert.ok(decoded !== null);
  assert.equal(decoded.swingPct, 37);
  assert.equal(decoded.patterns.fm.length, JAMFM_STEP_COUNT);

  for (let i = 0; i < JAMFM_STEP_COUNT; i += 1) {
    const expected = steps[i];
    const actual = decoded.patterns.fm[i] as JamFMStep;
    assert.equal(actual.note, expected.note, `step ${i} note`);
    assert.equal(actual.octave, expected.octave, `step ${i} octave`);
    assert.equal(actual.gate, expected.gate, `step ${i} gate`);
    assert.equal(actual.accent, expected.accent, `step ${i} accent`);
    assert.equal(actual.slide, expected.slide, `step ${i} slide`);
    assert.equal(actual.duration, expected.duration, `step ${i} duration`);
    assert.equal(actual.velocity, expected.velocity, `step ${i} velocity`);
  }

  // Decode legacy alias schema ("jamfm.full.v1")
  const decodedAlias = jamFmPatternCodec.decode(encoded, 'jamfm.full.v1');
  assert.deepEqual(decodedAlias, decoded);

  // Decode with omitted schemaVersion defaults to accepted
  const decodedDefault = decodeJamFmPattern(encoded);
  assert.deepEqual(decodedDefault, decoded);
});

test('jam-fm.full.v1 codec clamps swing, octave, velocity, and falls back safely on defaults', () => {
  const encodedHigh = encodeJamFmPattern({
    patterns: {
      fm: [
        {
          note: 'INVALID',
          octave: 99,
          gate: true,
          accent: true,
          slide: false,
          duration: '999n',
          velocity: 5.0,
        },
        {
          note: 'D#',
          octave: -3,
          gate: false,
          accent: false,
          slide: true,
          duration: '8n.',
          velocity: -2.0,
        },
        // Omitted velocity with accent=true -> 1.0; omitted velocity with accent=false -> 0.8
        { note: 'G', octave: 3, gate: true, accent: true, slide: false, duration: '4n' },
        { note: 'A', octave: 2, gate: true, accent: false, slide: false, duration: '2n' },
      ],
    },
    swingPct: 250,
  });

  const decodedHigh = decodeJamFmPattern(encodedHigh, 'jam-fm.full.v1');
  assert.ok(decodedHigh !== null);
  assert.equal(decodedHigh.swingPct, 100);

  const s0 = decodedHigh.patterns.fm[0] as JamFMStep;
  assert.equal(s0.note, 'C');
  assert.equal(s0.octave, 8);
  assert.equal(s0.duration, '16n');
  assert.equal(s0.velocity, 1.0);

  const s1 = decodedHigh.patterns.fm[1] as JamFMStep;
  assert.equal(s1.note, 'D#');
  assert.equal(s1.octave, 0);
  assert.equal(s1.duration, '8n.');
  assert.equal(s1.velocity, 0.0);

  const s2 = decodedHigh.patterns.fm[2] as JamFMStep;
  assert.equal(s2.velocity, 1.0);

  const s3 = decodedHigh.patterns.fm[3] as JamFMStep;
  assert.equal(s3.velocity, 0.8);

  // Negative & NaN swing clamp to 0
  const negSwing = decodeJamFmPattern(encodeJamFmPattern({ patterns: {}, swingPct: -42 }));
  assert.equal(negSwing?.swingPct, 0);
  const nanSwing = decodeJamFmPattern(encodeJamFmPattern({ patterns: {}, swingPct: Number.NaN }));
  assert.equal(nanSwing?.swingPct, 0);
});

test('jam-fm.full.v1 codec rejects malformed, wrong-length, and unknown-schema buffers', () => {
  const valid = encodeJamFmPattern({
    patterns: {
      fm: Array.from({ length: 16 }, () => ({
        note: 'C',
        octave: 2,
        gate: true,
        accent: false,
        slide: false,
        duration: '16n',
        velocity: 0.8,
      })),
    },
    swingPct: 0,
  });

  // Unknown schema
  assert.equal(decodeJamFmPattern(valid, 'jam-fm.pattern.v1'), null);
  assert.equal(decodeJamFmPattern(valid, 'jam303.full.v1'), null);

  // Wrong lengths
  assert.equal(decodeJamFmPattern(new Uint8Array(0), 'jam-fm.full.v1'), null);
  assert.equal(decodeJamFmPattern(valid.subarray(0, JAMFM_PAYLOAD_BYTES - 1), 'jam-fm.full.v1'), null);
  const tooLong = new Uint8Array(JAMFM_PAYLOAD_BYTES + 1);
  tooLong.set(valid);
  assert.equal(decodeJamFmPattern(tooLong, 'jam-fm.full.v1'), null);

  // Bad magic & version
  const badMagic = valid.slice();
  badMagic[0] = 0x00;
  assert.equal(decodeJamFmPattern(badMagic, 'jam-fm.full.v1'), null);
  const badVersion = valid.slice();
  badVersion[2] = 0x02;
  assert.equal(decodeJamFmPattern(badVersion, 'jam-fm.full.v1'), null);

  // Swing byte > 100
  const badSwing = valid.slice();
  badSwing[3] = 101;
  assert.equal(decodeJamFmPattern(badSwing, 'jam-fm.full.v1'), null);

  // Invalid note index (>= 12)
  const badNote = valid.slice();
  badNote[4] = (12 << 4) | 2;
  assert.equal(decodeJamFmPattern(badNote, 'jam-fm.full.v1'), null);

  // Invalid octave (> 8)
  const badOctave = valid.slice();
  badOctave[4] = (0 << 4) | 9;
  assert.equal(decodeJamFmPattern(badOctave, 'jam-fm.full.v1'), null);

  // Reserved flag bit set (0x08)
  const badFlag = valid.slice();
  badFlag[5] = (0x08 << 4) | 1;
  assert.equal(decodeJamFmPattern(badFlag, 'jam-fm.full.v1'), null);

  // Invalid duration index (>= 7)
  const badDuration = valid.slice();
  badDuration[5] = (0x01 << 4) | 7;
  assert.equal(decodeJamFmPattern(badDuration, 'jam-fm.full.v1'), null);
});

test('midiNoteToName and noteNameToMidi convert accurately across MIDI range', () => {
  assert.equal(midiNoteToName(60), 'C4');
  assert.equal(midiNoteToName(69), 'A4');
  assert.equal(midiNoteToName(36), 'C2');
  assert.equal(midiNoteToName(0), 'C-1');
  assert.equal(midiNoteToName(127), 'G9');

  assert.equal(noteNameToMidi('C4'), 60);
  assert.equal(noteNameToMidi('A4'), 69);
  assert.equal(noteNameToMidi('C#3'), 49);
  assert.equal(noteNameToMidi('invalid'), null);
  assert.equal(noteNameToMidi('C10'), null);
});

test('ParameterCcBridge preserves JamFM hardware CCs, stays <= 128, and clamps encode/decode', () => {
  const bridge = new ParameterCcBridge(jamFmParameters);

  assert.ok(bridge.specs.length > 0);
  assert.ok(bridge.specs.length <= MAX_CC_SLOTS);

  // Every assigned CC must be unique and within 0..127
  const seenCcs = new Set<number>();
  for (const spec of bridge.specs) {
    assert.ok(spec.cc >= 0 && spec.cc < MAX_CC_SLOTS, `CC out of range: ${spec.cc}`);
    assert.ok(!seenCcs.has(spec.cc), `Duplicate CC assigned: ${spec.cc}`);
    seenCcs.add(spec.cc);
  }

  // Required hardware MIDI CCs preserved verbatim
  const expectedHardwareCcs: Record<string, number> = {
    'synth.harmonicity': 70,
    'synth.mod-amount': 1,
    'adsr.attack': 73,
    'adsr.decay': 80,
    'adsr.sustain': 64,
    'adsr.release': 72,
    'filter.cutoff': 74,
    'filter.resonance': 71,
    'distortion.distortion': 12,
    'chorus.dryWet': 13,
    'reverb.dryWet': 91,
  };
  for (const [paramId, expectedCc] of Object.entries(expectedHardwareCcs)) {
    assert.equal(
      bridge.getEntryByParamId(paramId)?.spec.cc,
      expectedCc,
      `Expected ${paramId} on CC ${expectedCc}`,
    );
  }

  // Duplicate hardware CC 13 on delay.dryWet gets its own unique free slot
  const delayDryWetCc = bridge.getEntryByParamId('delay.dryWet')?.spec.cc;
  assert.ok(delayDryWetCc !== undefined && delayDryWetCc !== 13);

  // Continuous 14-bit round-trip & clamping on filter.cutoff (250..2800 Hz, CC 74)
  const encMid = bridge.encodeParamToCc('filter.cutoff', 1525);
  assert.ok(encMid && encMid.cc === 74 && encMid.is14bit);
  const decMid = bridge.decodeCcToParam(encMid.cc, encMid.value, encMid.is14bit);
  assert.ok(decMid && typeof decMid.value === 'number');
  assert.ok(Math.abs(decMid.value - 1525) < 1);

  const encAbove = bridge.encodeParamToCc('filter.cutoff', 99999);
  assert.deepEqual(encAbove, { cc: 74, value: 16383, is14bit: true });
  const encBelow = bridge.encodeParamToCc('filter.cutoff', -100);
  assert.deepEqual(encBelow, { cc: 74, value: 0, is14bit: true });
  assert.equal(bridge.decodeCcToParam(74, 99999, true)?.value, 2800);
  assert.equal(bridge.decodeCcToParam(74, -500, true)?.value, 250);

  // Options enum round-trip & clamping on filter.type, filter.rolloff, delay.time
  const encFilterType = bridge.encodeParamToCc('filter.type', 'highpass');
  assert.ok(encFilterType && encFilterType.value === 1 && !encFilterType.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(encFilterType.cc, 99, false), {
    parameterId: 'filter.type',
    value: 'highpass',
  });
  assert.deepEqual(bridge.decodeCcToParam(encFilterType.cc, -1, false), {
    parameterId: 'filter.type',
    value: 'lowpass',
  });

  const encRolloff = bridge.encodeParamToCc('filter.rolloff', '-24');
  assert.ok(encRolloff && encRolloff.value === 1 && !encRolloff.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(encRolloff.cc, 1, false), {
    parameterId: 'filter.rolloff',
    value: '-24',
  });

  const encDelayTime = bridge.encodeParamToCc('delay.time', '8n.');
  assert.ok(encDelayTime && encDelayTime.value === 2 && !encDelayTime.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(encDelayTime.cc, 2, false), {
    parameterId: 'delay.time',
    value: '8n.',
  });
});

test('jamFmParameters fixes chorus.depth range, duplicate CC 13, and warm defaults', () => {
  assert.deepEqual(
    { min: jamFmParameters.chorus.depth.range.min, max: jamFmParameters.chorus.depth.range.max },
    { min: 0, max: 1 },
  );
  assert.equal(jamFmParameters.chorus.depth.value, 0.35);

  // Verify no duplicate midiControlMapping values across jamFmParameters
  const seenMappings = new Map<number, string>();
  for (const [deviceName, deviceParams] of Object.entries(jamFmParameters)) {
    for (const [paramName, paramDef] of Object.entries(deviceParams)) {
      const mapping = paramDef.midiControlMapping;
      if (mapping !== undefined) {
        const paramId = `${deviceName}.${paramName}`;
        assert.ok(
          !seenMappings.has(mapping),
          `Duplicate midiControlMapping ${mapping} on ${seenMappings.get(mapping)} and ${paramId}`,
        );
        seenMappings.set(mapping, paramId);
      }
    }
  }
  assert.equal(jamFmParameters.chorus.dryWet.midiControlMapping, 13);
  assert.equal(jamFmParameters.delay.dryWet.midiControlMapping, undefined);

  assert.equal(jamFmParameters.filter.cutoff.value, 1400);
  assert.equal(jamFmParameters.filter.resonance.value, 2.0);
  assert.equal(jamFmParameters.filterLfo.amount.value, 0.15);
  assert.equal(jamFmParameters.chorus.feedback.value, 0.2);
  assert.equal(jamFmParameters.chorus.dryWet.value, 0.28);
  assert.equal(jamFmParameters.delay.feedback.value, 0.35);
  assert.equal(jamFmParameters.delay.dryWet.value, 0.25);
  assert.equal(jamFmParameters.reverb.preDelay.value, 0.012);
  assert.equal(jamFmParameters.reverb.decay.value, 0.85);
  assert.equal(jamFmParameters.reverb.dryWet.value, 0.25);
});

test('JamFMAudioGraph wires zero-centered filterLfo, 2x distortion, warmthFilter, master bus caps, and parameter clamping', () => {
  const globalAny = globalThis as unknown as { Tone?: unknown };
  const prevTone = globalAny.Tone;

  const savedParams = {
    resonance: jamFmParameters.filter.resonance.value,
    rolloff: jamFmParameters.filter.rolloff.value,
    chorusFeedback: jamFmParameters.chorus.feedback.value,
    chorusDepth: jamFmParameters.chorus.depth.value,
    delayFeedback: jamFmParameters.delay.feedback.value,
  };

  let compressorArgs: unknown[] = [];
  let limiterArgs: unknown[] = [];
  let lfoArgs: unknown[] = [];
  let lfoConnectedTo: unknown = null;
  let lfoStarted = false;
  let chorusStarted = false;
  let chainNodes: unknown[] = [];
  const filterConfigs: Array<Record<string, unknown>> = [];
  let distortionOptions: Record<string, unknown> | undefined;
  const triggerCalls: Array<{ method: string; args: unknown[] }> = [];

  class MockNode {
    connect(_dest: unknown): this {
      return this;
    }
    toDestination(): this {
      return this;
    }
  }

  class MockSplit extends MockNode {
    constructor(_channels?: number) {
      super();
    }
  }

  class MockMerge extends MockNode {}

  class MockGain extends MockNode {
    gain: { value: number };
    constructor(val = 1) {
      super();
      this.gain = { value: val };
    }
  }

  class MockCompressor extends MockNode {
    constructor(threshold?: number, ratio?: number) {
      super();
      compressorArgs = [threshold, ratio];
    }
  }

  class MockLimiter extends MockNode {
    constructor(threshold?: number) {
      super();
      limiterArgs = [threshold];
    }
  }

  class MockFMSynth extends MockNode {
    harmonicity = { value: 1 };
    modulationIndex = { value: 0 };
    envelope = { attack: 0.2, decay: 0.5, sustain: 0.5, release: 0.5 };
    modulationEnvelope = { attack: 0.2, decay: 0.5, sustain: 0.5, release: 0.5 };
    portamento = 0;
    constructor(_options?: Record<string, unknown>) {
      super();
    }
    chain(...nodes: unknown[]): this {
      chainNodes = nodes;
      return this;
    }
    triggerAttackRelease(...args: unknown[]): void {
      triggerCalls.push({ method: 'triggerAttackRelease', args });
    }
    triggerAttack(...args: unknown[]): void {
      triggerCalls.push({ method: 'triggerAttack', args });
    }
    triggerRelease(...args: unknown[]): void {
      triggerCalls.push({ method: 'triggerRelease', args });
    }
  }

  class MockFilter extends MockNode {
    frequency: { value: number };
    detune: { value: number };
    Q: { value: number };
    type: string;
    rolloff: number;
    constructor(options: Record<string, unknown> = {}) {
      super();
      filterConfigs.push(options);
      this.frequency = { value: Number(options.frequency ?? 350) };
      this.detune = { value: Number(options.detune ?? 0) };
      this.Q = { value: Number(options.Q ?? 1) };
      this.type = String(options.type ?? 'lowpass');
      this.rolloff = Number(options.rolloff ?? -12);
    }
  }

  class MockLFO extends MockNode {
    frequency: { value: string | number };
    amplitude = { value: 1 };
    min: number;
    max: number;
    constructor(freq: string | number, min: number, max: number) {
      super();
      lfoArgs = [freq, min, max];
      this.frequency = { value: freq };
      this.min = min;
      this.max = max;
    }
    override connect(dest: unknown): this {
      lfoConnectedTo = dest;
      return this;
    }
    start(): this {
      lfoStarted = true;
      return this;
    }
    stop(): this {
      return this;
    }
  }

  class MockDistortion extends MockNode {
    distortion: number;
    oversample: 'none' | '2x' | '4x';
    wet: { value: number };
    constructor(options: { distortion?: number; wet?: number; oversample?: 'none' | '2x' | '4x' } = {}) {
      super();
      distortionOptions = options;
      this.distortion = options.distortion ?? 0.4;
      this.oversample = options.oversample ?? 'none';
      this.wet = { value: options.wet ?? 1 };
    }
  }

  class MockChorus extends MockNode {
    frequency: { value: number | string };
    feedback: { value: number };
    depth: number;
    wet: { value: number };
    constructor(options: { frequency?: number | string; depth?: number; feedback?: number; wet?: number } = {}) {
      super();
      this.frequency = { value: options.frequency ?? 1.5 };
      this.depth = options.depth ?? 0.7;
      this.feedback = { value: options.feedback ?? 0 };
      this.wet = { value: options.wet ?? 1 };
    }
    start(): this {
      chorusStarted = true;
      return this;
    }
  }

  class MockPingPongDelay extends MockNode {
    delayTime: { value: string | number };
    feedback: { value: number };
    wet: { value: number };
    constructor(options: { delayTime?: string | number; feedback?: number; wet?: number } = {}) {
      super();
      this.delayTime = { value: options.delayTime ?? '8n' };
      this.feedback = { value: options.feedback ?? 0 };
      this.wet = { value: options.wet ?? 1 };
    }
  }

  class MockReverb extends MockNode {
    preDelay: number;
    decay: number;
    wet: { value: number };
    constructor(options: { preDelay?: number; decay?: number; wet?: number } = {}) {
      super();
      this.preDelay = options.preDelay ?? 0.01;
      this.decay = options.decay ?? 1.5;
      this.wet = { value: options.wet ?? 1 };
    }
  }

  globalAny.Tone = {
    Split: MockSplit,
    Merge: MockMerge,
    Gain: MockGain,
    Compressor: MockCompressor,
    Limiter: MockLimiter,
    FMSynth: MockFMSynth,
    Filter: MockFilter,
    LFO: MockLFO,
    Distortion: MockDistortion,
    Chorus: MockChorus,
    PingPongDelay: MockPingPongDelay,
    Reverb: MockReverb,
  };

  try {
    const graph = new JamFMAudioGraph();

    // Master bus safety: super(jamFmParameters, -1.5, -18, 3)
    assert.deepEqual(limiterArgs, [-1.5]);
    assert.deepEqual(compressorArgs, [-18, 3]);

    // Zero-centered bipolar filterLfo routed to filter.detune (cents) so filter.frequency is never overridden
    assert.deepEqual(lfoArgs, ['2n.', -1200, 1200]);
    assert.equal(graph.filterLfo.amplitude.value, 0.15);
    assert.equal(lfoConnectedTo, graph.filter.detune);
    assert.equal(lfoStarted, true);
    assert.equal(chorusStarted, true);

    // Distortion 2x oversampling
    assert.equal(distortionOptions?.oversample, '2x');
    assert.equal(graph.distortion.oversample, '2x');

    // Post-distortion warmthFilter inserted between distortion and chorus
    assert.equal(filterConfigs.length, 2);
    assert.equal(graph.warmthFilter.frequency.value, 10500);
    assert.equal(graph.warmthFilter.type, 'lowpass');
    assert.equal(graph.warmthFilter.rolloff, -12);
    assert.deepEqual(chainNodes, [
      graph.filter,
      graph.distortion,
      graph.warmthFilter,
      graph.chorus,
      graph.delay,
      graph.reverb,
      graph.groupBus,
    ]);

    // Initial scaled filter Q (UI 2.0 at -12 dB/oct -> 1 + 1 * 0.65 = 1.65)
    assert.equal(graph.filter.Q.value, scaleFilterResonance(2.0, -12));
    assert.equal(graph.filter.frequency.value, 1400);

    // Resonance scaling on -12 and -24 rolloff preserves UI value
    graph.updateDeviceParameterValue('filter', 'resonance', 20);
    assert.equal(jamFmParameters.filter.resonance.value, 20);
    assert.ok(Math.abs(Number(graph.filter.Q.value) - 13.35) < 1e-9);

    graph.updateDeviceParameterValue('filter', 'rolloff', '-24');
    assert.equal(graph.filter.rolloff, -24);
    assert.equal(jamFmParameters.filter.rolloff.value, '-24');
    assert.equal(jamFmParameters.filter.resonance.value, 20);
    assert.ok(Math.abs(Number(graph.filter.Q.value) - 10.5) < 1e-9);

    // Feedback and depth caps
    graph.updateDeviceParameterValue('chorus', 'feedback', 0.95);
    assert.equal(graph.chorus.feedback.value, 0.75);
    assert.equal(jamFmParameters.chorus.feedback.value, 0.95);

    graph.updateDeviceParameterValue('chorus', 'depth', 2.5);
    assert.equal(graph.chorus.depth, 1);
    assert.equal(jamFmParameters.chorus.depth.value, 1);

    graph.updateDeviceParameterValue('delay', 'feedback', 0.95);
    assert.equal(graph.delay.feedback.value, 0.9);
    assert.equal(jamFmParameters.delay.feedback.value, 0.95);

    // Safe time/velocity guards
    graph.playNote('C3', 2.0, true, '16n', -1);
    graph.startNote('C3', -0.5, -2);
    graph.stopNote(-3);
    assert.deepEqual(triggerCalls, [
      { method: 'triggerAttackRelease', args: ['C3', '16n', 0, 1] },
      { method: 'triggerAttack', args: ['C3', 0, 0] },
      { method: 'triggerRelease', args: [0] },
    ]);
  } finally {
    jamFmParameters.filter.resonance.value = savedParams.resonance;
    jamFmParameters.filter.rolloff.value = savedParams.rolloff;
    jamFmParameters.chorus.feedback.value = savedParams.chorusFeedback;
    jamFmParameters.chorus.depth.value = savedParams.chorusDepth;
    jamFmParameters.delay.feedback.value = savedParams.delayFeedback;
    if (prevTone === undefined) {
      delete globalAny.Tone;
    } else {
      globalAny.Tone = prevTone;
    }
  }
});
