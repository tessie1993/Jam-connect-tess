import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parameters } from '../apps/jam909/jam909-audiograph-params.ts';
import {
  DRUM_PAD_NOTE_NAMES,
  DRUM_TO_MIDI_NOTE,
  DRUM_TRACKS,
  JAM909_PATTERN_BYTE_LENGTH,
  JAM909_PATTERN_FORMAT_VERSION,
  JAM909_PATTERN_SCHEMA_VERSION,
  JAM909_STEPS,
  MIDI_NOTE_TO_DRUM,
  drumToMidiNote,
  jam909PatternCodec,
  midiNoteToDrum,
  padNoteToMidiNote,
} from '../apps/jam909/jam909-codec.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';
import type { InstrumentPatterns } from '../apps/shared/types.ts';

function buildFullTestPatterns(): InstrumentPatterns {
  const patterns: InstrumentPatterns = {};
  DRUM_TRACKS.forEach((track, trackIdx) => {
    patterns[track] = Array.from({ length: JAM909_STEPS }, (_, stepIdx) => ({
      gate: (stepIdx + trackIdx) % 3 === 0 || (trackIdx === 9 && stepIdx === 15),
      accent: (stepIdx * 3 + trackIdx) % 5 === 0,
    }));
  });
  return patterns;
}

test('jam909.full.v1 codec round-trips all 10 tracks × 16 steps × gate/accent and swing', () => {
  assert.equal(jam909PatternCodec.schemaVersion, 'jam909.full.v1');
  assert.equal(JAM909_PATTERN_SCHEMA_VERSION, 'jam909.full.v1');
  assert.equal(DRUM_TRACKS.length, 10);
  // 2-byte header (version + swing) + 10 tracks * 4 bytes (gate u16 + accent u16) = 42 bytes
  assert.equal(JAM909_PATTERN_BYTE_LENGTH, 42);

  const patterns = buildFullTestPatterns();
  const encoded = jam909PatternCodec.encode({ patterns, swingPct: 37 });
  assert.equal(encoded.byteLength, JAM909_PATTERN_BYTE_LENGTH);
  assert.equal(encoded[0], JAM909_PATTERN_FORMAT_VERSION);
  assert.equal(encoded[1], 37);

  const decoded = jam909PatternCodec.decode(encoded, 'jam909.full.v1');
  assert.ok(decoded, 'valid buffer should decode');
  assert.equal(decoded.swingPct, 37);
  assert.deepEqual(Object.keys(decoded.patterns), [...DRUM_TRACKS]);

  for (const track of DRUM_TRACKS) {
    assert.equal(decoded.patterns[track].length, JAM909_STEPS);
    assert.deepEqual(decoded.patterns[track], patterns[track], `track ${track} should round-trip`);
  }

  // Decode without explicit schemaVersion argument also works.
  const decodedImplicit = jam909PatternCodec.decode(encoded);
  assert.ok(decodedImplicit);
  assert.equal(decodedImplicit.swingPct, 37);

  // Sparse / missing tracks encode safely as all false.
  const sparse = jam909PatternCodec.encode({
    patterns: { BD: [{ gate: true, accent: true }] },
    swingPct: 0,
  });
  const sparseDecoded = jam909PatternCodec.decode(sparse);
  assert.ok(sparseDecoded);
  assert.equal(sparseDecoded.patterns.BD[0].gate, true);
  assert.equal(sparseDecoded.patterns.BD[0].accent, true);
  assert.equal(sparseDecoded.patterns.BD[1].gate, false);
  assert.equal(sparseDecoded.patterns.SD.every((s) => !s.gate && !s.accent), true);
});

test('jam909.full.v1 codec clamps swing on encode and rejects malformed/wrong-length buffers', () => {
  const emptyPatterns: InstrumentPatterns = {};

  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: -25 }))?.swingPct, 0);
  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 145 }))?.swingPct, 100);
  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 18.6 }))?.swingPct, 19);
  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: Number.NaN }))?.swingPct, 0);

  // Wrong lengths
  assert.equal(jam909PatternCodec.decode(new Uint8Array(0)), null);
  assert.equal(jam909PatternCodec.decode(new Uint8Array(1)), null);
  assert.equal(jam909PatternCodec.decode(new Uint8Array(JAM909_PATTERN_BYTE_LENGTH - 1)), null);
  assert.equal(jam909PatternCodec.decode(new Uint8Array(JAM909_PATTERN_BYTE_LENGTH + 1)), null);

  // Wrong format version byte
  const badVersion = jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 10 });
  badVersion[0] = 0x02;
  assert.equal(jam909PatternCodec.decode(badVersion), null);

  // Out-of-range swing byte (> 100)
  const badSwing = jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 10 });
  badSwing[1] = 101;
  assert.equal(jam909PatternCodec.decode(badSwing), null);

  // Wrong schemaVersion
  const valid = jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 20 });
  assert.equal(jam909PatternCodec.decode(valid, 'jam303.full.v1'), null);
  assert.equal(jam909PatternCodec.decode(valid, 'jam909.full.v2'), null);
});

test('Jam909 drum MIDI note mapping is complete and round-trips bijectively', () => {
  assert.equal(Object.keys(DRUM_TO_MIDI_NOTE).length, DRUM_TRACKS.length);
  assert.equal(Object.keys(MIDI_NOTE_TO_DRUM).length, DRUM_TRACKS.length);
  assert.equal(Object.keys(DRUM_PAD_NOTE_NAMES).length, DRUM_TRACKS.length);

  const seenNotes = new Set<number>();
  for (const drum of DRUM_TRACKS) {
    const midi = drumToMidiNote(drum);
    assert.ok(Number.isInteger(midi) && midi >= 0 && midi <= 127);
    assert.ok(!seenNotes.has(midi), `duplicate MIDI note ${midi} for ${drum}`);
    seenNotes.add(midi);

    assert.equal(midiNoteToDrum(midi), drum);
    assert.equal(midiNoteToDrum(String(midi)), drum);
    assert.equal(midiNoteToDrum(DRUM_PAD_NOTE_NAMES[drum]), drum);
    assert.equal(padNoteToMidiNote(DRUM_PAD_NOTE_NAMES[drum]), midi);
    assert.equal(padNoteToMidiNote(midi), midi);
  }

  assert.equal(midiNoteToDrum(99), null);
  assert.equal(midiNoteToDrum(36.5), null);
  assert.equal(midiNoteToDrum('Z9'), null);
  assert.equal(padNoteToMidiNote('Z9'), null);
  assert.equal(padNoteToMidiNote(128), null);
});

test('ParameterCcBridge maps all Jam909 parameters to unique CCs 0..127 and clamps encode/decode', () => {
  const bridge = new ParameterCcBridge(parameters);

  let totalParams = 0;
  for (const dev of Object.keys(parameters)) {
    totalParams += Object.keys(parameters[dev]).length;
  }

  assert.equal(totalParams, 61);
  assert.equal(bridge.specs.length, totalParams);
  assert.ok(bridge.specs.length <= MAX_CC_SLOTS);

  // Every CC is unique and within 0..127
  const usedCcs = new Set<number>();
  for (const spec of bridge.specs) {
    assert.ok(Number.isInteger(spec.cc) && spec.cc >= 0 && spec.cc < MAX_CC_SLOTS);
    assert.ok(!usedCcs.has(spec.cc), `duplicate CC ${spec.cc} for ${spec.name}`);
    usedCcs.add(spec.cc);
  }

  // Explicit hardware mapping preserved for reverb.decay (CC 91)
  assert.equal(bridge.getEntryByParamId('reverb.decay')?.spec.cc, 91);

  // Continuous knob encode/decode round-trip and clamping
  const bdTune = bridge.encodeParamToCc('BD.tune', 186.24);
  assert.ok(bdTune && bdTune.is14bit);
  const bdTuneDecoded = bridge.decodeCcToParam(bdTune.cc, bdTune.value, bdTune.is14bit);
  assert.ok(bdTuneDecoded && typeof bdTuneDecoded.value === 'number');
  assert.ok(Math.abs(bdTuneDecoded.value - 186.24) < 0.5);

  const clampedHigh = bridge.encodeParamToCc('BD.tune', 99999);
  assert.ok(clampedHigh);
  assert.equal(clampedHigh.value, 16_383);

  const clampedLow = bridge.encodeParamToCc('BD.tune', -99999);
  assert.ok(clampedLow);
  assert.equal(clampedLow.value, 0);

  // Option parameter (distortion.oversample) round-trip and clamping
  const ov = bridge.encodeParamToCc('distortion.oversample', '4x');
  assert.ok(ov && !ov.is14bit);
  assert.equal(ov.value, 2);
  assert.deepEqual(bridge.decodeCcToParam(ov.cc, 99, false), {
    parameterId: 'distortion.oversample',
    value: '4x',
  });
  assert.deepEqual(bridge.decodeCcToParam(ov.cc, -5, false), {
    parameterId: 'distortion.oversample',
    value: 'none',
  });
});

test('Jam909 index.html removes legacy scripts/SW and keeps unified JAM tab + MIDI selectors', () => {
  const html = readFileSync(
    fileURLToPath(new URL('../apps/jam909/index.html', import.meta.url)),
    'utf8',
  );

  // Legacy scripts and SW completely removed
  for (const forbidden of [
    'system.js',
    'config.js',
    'peerjs',
    'qrcodejs',
    'html5-qrcode',
    'eruda',
    'jam909-service-worker.js',
    'id="invite-btn"',
    'id="join-btn"',
    'id="resync-btn"',
    'id="jamconnect"',
  ]) {
    assert.ok(!html.includes(forbidden), `index.html must not contain ${forbidden}`);
  }

  // Required unified shell hooks & assets
  for (const required of [
    'href="../shared/styles.css"',
    'href="./css/jam909.css"',
    'src="../dist/apps/jam909/jam909-app.js"',
    'type="module"',
    'href="../"',
    'id="jam-tab-root"',
    'id="midi-input-select"',
    'id="midi-output-select"',
    'id="comp-reductionmeter-canvas"',
    'id="limiter-reductionmeter-canvas"',
    'id="mixer-toggle"',
  ]) {
    assert.ok(html.includes(required), `index.html must contain ${required}`);
  }
});

test('Jam909 parameter defaults fix SD.decay, distortion oversample, dynamics, and drum drive sends', () => {
  // SD.decay goes through TR909Snare.decay setter so both body and noise respond.
  assert.equal(parameters.SD.decay.deviceParameter, 'decay');
  assert.equal(parameters.SD.decay.value, 0.16);

  // OH reverb range matches all other drums (0..1).
  assert.equal(parameters.OH.reverb.range.max, 1);

  // Distortion and master bus dynamics defaults.
  assert.equal(parameters.distortion.oversample.value, '2x');
  assert.deepEqual(parameters.distortion.oversample.options, ['none', '2x', '4x']);
  assert.equal(parameters.distortion.distortion.value, 0.25);

  assert.equal(parameters.compressor.threshold.value, -22);
  assert.equal(parameters.compressor.ratio.value, 3.5);
  assert.equal(parameters.limiter.threshold.value, -1.5);
  assert.equal(parameters.limiter.makeup.value, 1);

  // Moderated default drive sends across all 10 drum voices.
  const expectedDrives: Record<string, number> = {
    BD: 0.22,
    SD: 0.25,
    CP: 0.15,
    LT: 0.2,
    MT: 0.18,
    HT: 0.18,
    CH: 0.08,
    OH: 0.08,
    RS: 0.15,
    RC: 0.08,
  };
  for (const [drum, expected] of Object.entries(expectedDrives)) {
    assert.equal(parameters[drum].drive.value, expected, `${drum}.drive should default to ${expected}`);
  }
});

interface MockNodeRecord {
  kind: string;
  options: unknown;
  connectedTo: unknown[];
  toDestCalls: number;
  disposed: boolean;
  chained: unknown[][];
}

function createToneMock() {
  const created: MockNodeRecord[] = [];
  const offlineCallbacks: Array<{ duration: number }> = [];

  function makeNode(kind: string, options?: unknown) {
    const rec: MockNodeRecord = {
      kind,
      options,
      connectedTo: [],
      toDestCalls: 0,
      disposed: false,
      chained: [],
    };
    created.push(rec);
    const node: Record<string, unknown> = {
      __rec: rec,
      name: kind,
      connect(dest: unknown) {
        rec.connectedTo.push(dest);
        return this;
      },
      toDestination() {
        rec.toDestCalls += 1;
        return this;
      },
      chain(...nodes: unknown[]) {
        rec.chained.push(nodes);
        return this;
      },
      dispose() {
        rec.disposed = true;
      },
    };
    return node;
  }

  class MockGain {
    gain: { value: number };
    __rec: MockNodeRecord;
    constructor(val = 1) {
      const base = makeNode('Gain', val);
      Object.assign(this, base);
      this.__rec = base.__rec as MockNodeRecord;
      this.gain = { value: val };
    }
    connect!: (dest: unknown) => this;
    toDestination!: () => this;
    chain!: (...nodes: unknown[]) => this;
    dispose!: () => void;
  }

  class MockFilter {
    frequency: { value: number };
    Q: { value: number };
    type: string;
    rolloff: number;
    __rec: MockNodeRecord;
    constructor(opts: Record<string, unknown> = {}) {
      const base = makeNode('Filter', opts);
      Object.assign(this, base);
      this.__rec = base.__rec as MockNodeRecord;
      this.frequency = { value: Number(opts.frequency ?? 350) };
      this.Q = { value: Number(opts.Q ?? 1) };
      this.type = String(opts.type ?? 'lowpass');
      this.rolloff = Number(opts.rolloff ?? -12);
    }
    connect!: (dest: unknown) => this;
    toDestination!: () => this;
    chain!: (...nodes: unknown[]) => this;
    dispose!: () => void;
  }

  class MockChannel {
    volume: { value: number };
    pan: { value: number };
    __rec: MockNodeRecord;
    constructor(opts: Record<string, unknown> = {}) {
      const base = makeNode('Channel', opts);
      Object.assign(this, base);
      this.__rec = base.__rec as MockNodeRecord;
      this.volume = { value: Number(opts.volume ?? 0) };
      this.pan = { value: Number(opts.pan ?? 0) };
    }
    connect!: (dest: unknown) => this;
    toDestination!: () => this;
    chain!: (...nodes: unknown[]) => this;
    dispose!: () => void;
  }

  class MockDistortion {
    distortion: number;
    oversample: string;
    wet: { value: number };
    name = 'Distortion';
    __rec: MockNodeRecord;
    constructor(opts: number | Record<string, unknown> = 0.4) {
      const base = makeNode('Distortion', opts);
      Object.assign(this, base);
      this.__rec = base.__rec as MockNodeRecord;
      if (typeof opts === 'number') {
        this.distortion = opts;
        this.oversample = 'none';
        this.wet = { value: 1 };
      } else {
        this.distortion = Number(opts.distortion ?? 0.4);
        this.oversample = String(opts.oversample ?? 'none');
        this.wet = { value: Number(opts.wet ?? 1) };
      }
    }
    connect!: (dest: unknown) => this;
    toDestination!: () => this;
    chain!: (...nodes: unknown[]) => this;
    dispose!: () => void;
  }

  class MockSynth {
    detune: { value: number };
    envelope: Record<string, number>;
    modulationEnvelope: Record<string, number>;
    noise: { type: string };
    calls: Array<{ method: string; args: unknown[] }> = [];
    __rec: MockNodeRecord;
    constructor(kind: string, opts: Record<string, unknown> = {}) {
      const base = makeNode(kind, opts);
      Object.assign(this, base);
      this.__rec = base.__rec as MockNodeRecord;
      this.detune = { value: Number(opts.detune ?? 0) };
      this.envelope = {
        attack: 0.005,
        decay: 0.1,
        sustain: 0,
        release: 0.1,
        ...((opts.envelope as Record<string, number> | undefined) ?? {}),
      };
      this.modulationEnvelope = {
        attack: 0.005,
        decay: 0.1,
        sustain: 0,
        release: 0.1,
        ...((opts.modulationEnvelope as Record<string, number> | undefined) ?? {}),
      };
      this.noise = {
        type: String((opts.noise as Record<string, unknown> | undefined)?.type ?? 'white'),
      };
    }
    triggerAttackRelease(...args: unknown[]) {
      this.calls.push({ method: 'triggerAttackRelease', args });
    }
    triggerAttack(...args: unknown[]) {
      this.calls.push({ method: 'triggerAttack', args });
    }
    triggerRelease(...args: unknown[]) {
      this.calls.push({ method: 'triggerRelease', args });
    }
    connect!: (dest: unknown) => this;
    toDestination!: () => this;
    chain!: (...nodes: unknown[]) => this;
    dispose!: () => void;
  }

  class MockPlayer {
    buffer: unknown = null;
    loaded = true;
    fadeOut = 0;
    state = 'stopped';
    calls: Array<{ method: string; args: unknown[] }> = [];
    __rec: MockNodeRecord;
    constructor() {
      const base = makeNode('Player');
      Object.assign(this, base);
      this.__rec = base.__rec as MockNodeRecord;
    }
    start(...args: unknown[]) {
      this.state = 'started';
      this.calls.push({ method: 'start', args });
      return this;
    }
    stop(...args: unknown[]) {
      this.state = 'stopped';
      this.calls.push({ method: 'stop', args });
      return this;
    }
    connect!: (dest: unknown) => this;
    toDestination!: () => this;
    chain!: (...nodes: unknown[]) => this;
    dispose!: () => void;
  }

  const toneMock = {
    now: () => 0,
    start: async () => {},
    getContext: () => ({}),
    Gain: MockGain,
    Split: class {
      constructor(ch?: number) {
        Object.assign(this, makeNode('Split', ch));
      }
    },
    Merge: class {
      constructor() {
        Object.assign(this, makeNode('Merge'));
      }
    },
    Compressor: class {
      threshold: { value: number };
      ratio: { value: number };
      __rec: MockNodeRecord;
      constructor(threshold = -24, ratio = 12) {
        const base = makeNode('Compressor', { threshold, ratio });
        Object.assign(this, base);
        this.__rec = base.__rec as MockNodeRecord;
        this.threshold = { value: threshold };
        this.ratio = { value: ratio };
      }
    },
    Limiter: class {
      threshold: { value: number };
      __rec: MockNodeRecord;
      constructor(threshold = -6) {
        const base = makeNode('Limiter', { threshold });
        Object.assign(this, base);
        this.__rec = base.__rec as MockNodeRecord;
        this.threshold = { value: threshold };
      }
    },
    Reverb: class {
      name = 'Reverb';
      constructor(opts?: unknown) {
        Object.assign(this, makeNode('Reverb', opts));
      }
    },
    Distortion: MockDistortion,
    BitCrusher: class {
      bits: { value: number };
      constructor(opts?: { bits?: number }) {
        Object.assign(this, makeNode('BitCrusher', opts));
        this.bits = { value: opts?.bits ?? 4 };
      }
    },
    Filter: MockFilter,
    Channel: MockChannel,
    Synth: class extends MockSynth {
      constructor(opts?: Record<string, unknown>) {
        super('Synth', opts);
      }
    },
    FMSynth: class extends MockSynth {
      constructor(opts?: Record<string, unknown>) {
        super('FMSynth', opts);
      }
    },
    MembraneSynth: class extends MockSynth {
      constructor(opts?: Record<string, unknown>) {
        super('MembraneSynth', opts);
      }
    },
    MetalSynth: class extends MockSynth {
      constructor(opts?: Record<string, unknown>) {
        super('MetalSynth', opts);
      }
    },
    NoiseSynth: class extends MockSynth {
      constructor(opts?: Record<string, unknown>) {
        super('NoiseSynth', opts);
      }
    },
    Player: MockPlayer,
    async Offline(cb: () => void | Promise<void>, duration: number) {
      offlineCallbacks.push({ duration });
      await cb();
      return { duration, loaded: true };
    },
  };

  return { toneMock, created, offlineCallbacks };
}

test('TR909 drum voices apply de-harshing filters, softer attacks, and full dispose cleanup', async () => {
  const prevTone = (globalThis as Record<string, unknown>).Tone;
  const { toneMock } = createToneMock();
  (globalThis as Record<string, unknown>).Tone = toneMock;

  try {
    const { TR909Ride } = await import('../apps/jam909/devices/TR909Ride.ts');
    const { TR909Rimshot } = await import('../apps/jam909/devices/TR909Rimshot.ts');
    const { TR909Snare } = await import('../apps/jam909/devices/TR909Snare.ts');
    const { TR909TomVoice } = await import('../apps/jam909/devices/TR909Toms.ts');

    // TR909Ride
    const ride = new TR909Ride({ tune: 1.0, decay: 2.0 });
    assert.equal(ride.postFilter.frequency.value, 10500);
    assert.equal(ride.postFilter.type, 'lowpass');
    assert.equal(ride.washLowpass.frequency.value, 11500);
    assert.equal(ride.washLowpass.type, 'lowpass');
    assert.equal(ride.stick.envelope.attack, 0.0018);
    assert.equal((ride.stickGain as unknown as { gain: { value: number } }).gain.value, 0.28);
    assert.equal((ride.metalGain as unknown as { gain: { value: number } }).gain.value, 0.58);
    const metalOpts = (ride.metalCore as unknown as { __rec: MockNodeRecord }).__rec
      .options as Record<string, unknown>;
    assert.equal(metalOpts.modulationIndex, 8.5);
    assert.equal((metalOpts.modulation as { type: string }).type, 'triangle');
    assert.equal(ride.metalCore.envelope.attack, 0.003);
    assert.deepEqual(
      (ride.cymbalMixer as unknown as { __rec: MockNodeRecord }).__rec.chained[0],
      [ride.bodyFilter, ride.bitCrusher, ride.postFilter, ride.output],
    );
    assert.deepEqual(
      (ride.wash as unknown as { __rec: MockNodeRecord }).__rec.chained[0],
      [ride.washFilter, ride.washLowpass, ride.washGain],
    );
    ride.triggerAttack(0, 1);
    const stickCall = (ride.stick as unknown as { calls: Array<{ args: unknown[] }> }).calls[0];
    assert.equal(stickCall.args[0], 3400);
    ride.dispose();
    assert.equal((ride.postFilter as unknown as { __rec: MockNodeRecord }).__rec.disposed, true);
    assert.equal((ride.washLowpass as unknown as { __rec: MockNodeRecord }).__rec.disposed, true);

    // TR909Rimshot
    const rs = new TR909Rimshot();
    assert.equal(rs.distortion.distortion, 0.06);
    assert.equal(rs.distortion.oversample, '2x');
    assert.equal(rs.click.envelope.attack, 0.0018);
    assert.equal(rs.osc1.envelope.attack, 0.0018);
    assert.equal(rs.osc2.envelope.attack, 0.0018);
    assert.equal(rs.osc3.envelope.attack, 0.0018);
    assert.equal(rs.clickFilter.frequency.value, 2500);
    assert.equal(rs.clickFilter.Q.value, 1.7);
    assert.equal((rs.clickGain as unknown as { gain: { value: number } }).gain.value, 0.55);
    assert.equal((rs.gain1 as unknown as { gain: { value: number } }).gain.value, 0.55);
    assert.equal((rs.gain2 as unknown as { gain: { value: number } }).gain.value, 0.75);
    assert.equal((rs.gain3 as unknown as { gain: { value: number } }).gain.value, 0.25);

    // TR909Snare
    const sd = new TR909Snare();
    assert.equal(sd.bodySynth.envelope.attack, 0.0022);
    assert.equal(sd.noiseSynth.envelope.attack, 0.0022);
    assert.equal(sd.filter.frequency.value, 1850);
    assert.equal(sd.filter.type, 'highpass');
    assert.equal(sd.highCut.frequency.value, 9200);
    assert.equal(sd.highCut.type, 'lowpass');
    sd.decay = 0.22;
    assert.equal(sd.noiseSynth.envelope.decay, 0.22);
    assert.equal(sd.bodySynth.envelope.decay, 0.25);
    sd.dispose();
    assert.equal((sd.highCut as unknown as { __rec: MockNodeRecord }).__rec.disposed, true);

    // TR909TomVoice
    const tom = new TR909TomVoice('mid');
    assert.equal(tom.body1.envelope.attack, 0.003);
    assert.equal(tom.body2.envelope.attack, 0.003);
    assert.equal(tom.click.noise.type, 'pink');
    assert.equal(tom.click.envelope.attack, 0.002);
    assert.equal(tom.clickFilter.frequency.value, 1850);
    assert.equal(tom.clickFilter.Q.value, 1.4);
  } finally {
    if (prevTone === undefined) {
      delete (globalThis as Record<string, unknown>).Tone;
    } else {
      (globalThis as Record<string, unknown>).Tone = prevTone;
    }
  }
});

test('Jam909AudioGraph fixes RC velocity, routes post-filters, and implements safe CH -> OH choke', async () => {
  const prevTone = (globalThis as Record<string, unknown>).Tone;
  const { toneMock } = createToneMock();
  (globalThis as Record<string, unknown>).Tone = toneMock;

  try {
    const { Jam909AudioGraph } = await import('../apps/jam909/jam909-audiograph.ts');
    const graph = new Jam909AudioGraph();

    // Master dynamics and unity makeup gain
    assert.equal((graph.masterLimiter as unknown as { threshold: { value: number } }).threshold.value, -1.5);
    assert.equal((graph.masterCompressor as unknown as { threshold: { value: number } }).threshold.value, -22);
    assert.equal((graph.masterCompressor as unknown as { ratio: { value: number } }).ratio.value, 3.5);
    assert.equal(graph.makeupGain.gain.value, 1);

    // Post-distortion warmth lowpass
    assert.equal(graph.distortionToneFilter.frequency.value, 9500);
    assert.equal(graph.distortionToneFilter.type, 'lowpass');
    const distRec = (graph.devices.effects.distortion as unknown as { __rec: MockNodeRecord }).__rec;
    assert.equal(distRec.connectedTo[0], graph.distortionToneFilter);
    assert.equal(
      (graph.distortionToneFilter as unknown as { __rec: MockNodeRecord }).__rec.connectedTo[0],
      graph.groupBus,
    );

    // BD octaves, SD decay setter, CP/CH/OH post-filters
    const bd = graph.createBD();
    assert.equal(((bd as unknown as { __rec: MockNodeRecord }).__rec.options as { octaves: number }).octaves, 5.2);

    const sd = graph.createSD();
    assert.equal(sd.noiseSynth.envelope.decay, 0.16);
    assert.ok(Math.abs(sd.bodySynth.envelope.decay - 0.19) < 1e-9);

    const cp = graph.createCP();
    assert.equal(cp.envelope.attack, 0.0045);
    const cpFilter = (cp as unknown as { __rec: MockNodeRecord }).__rec.connectedTo[0] as {
      frequency: { value: number };
      __rec: MockNodeRecord;
    };
    assert.equal(cpFilter.frequency.value, 7500);
    cp.toDestination();
    assert.equal(cpFilter.__rec.toDestCalls, 1);
    cp.dispose();
    assert.equal(cpFilter.__rec.disposed, true);

    const ch = graph.createCH();
    const chOpts = (ch as unknown as { __rec: MockNodeRecord }).__rec.options as Record<string, unknown>;
    assert.equal(chOpts.volume, -6);
    assert.equal(ch.envelope.attack, 0.0025);
    assert.equal(chOpts.resonance, 3100);
    assert.equal(chOpts.octaves, 0.72);
    const ohOpts = (graph.createOH() as unknown as { __rec: MockNodeRecord }).__rec.options as Record<string, unknown>;
    assert.equal(ohOpts.volume, -6);
    assert.equal(ohOpts.resonance, 3100);
    assert.equal(ohOpts.octaves, 0.72);
    const chFilter = (ch as unknown as { __rec: MockNodeRecord }).__rec.connectedTo[0] as {
      frequency: { value: number };
      __rec: MockNodeRecord;
    };
    assert.equal(chFilter.frequency.value, 11200);
    ch.detune.value = 123;
    ch.envelope.decay = 0.09;
    assert.equal(ch.note, 'G3');
    const dummyDest = { id: 'dest' };
    ch.connect(dummyDest);
    assert.equal(chFilter.__rec.connectedTo.at(-1), dummyDest);
    ch.dispose();
    assert.equal(chFilter.__rec.disposed, true);

    // RC renderDrumBuffer passes velocity 1.0 (not 4.0)
    const playCalls: Array<{ velocity: number }> = [];
    const origPlayDrum = graph.playDrum.bind(graph);
    graph.playDrum = (inst, time, velocity) => {
      playCalls.push({ velocity });
      origPlayDrum(inst, time, velocity);
    };
    await graph.renderDrumBuffer('RC');
    assert.equal(playCalls[0]?.velocity, 1.0);

    // Offline CH render must not choke the live OH player
    const ohPlayer = graph.players.OH as unknown as {
      fadeOut: number;
      state: string;
      calls: Array<{ method: string; args: unknown[] }>;
    };
    const ohLive = graph.devices.instruments.OH as unknown as {
      calls: Array<{ method: string; args: unknown[] }>;
    };
    ohPlayer.state = 'started';
    await graph.renderDrumBuffer('CH');
    assert.equal(ohPlayer.calls.filter((c) => c.method === 'stop').length, 0);
    assert.equal(ohLive.calls.filter((c) => c.method === 'triggerRelease').length, 0);
    graph.playDrum = origPlayDrum;

    // chokeOpenHat: stops OH player only when started, sets fadeOut = 0.008, releases live OH
    ohPlayer.state = 'stopped';
    graph.chokeOpenHat(1.5);
    assert.equal(ohPlayer.fadeOut, 0.008);
    assert.equal(ohPlayer.calls.filter((c) => c.method === 'stop').length, 0);
    assert.equal(ohLive.calls.filter((c) => c.method === 'triggerRelease').length, 1);

    ohPlayer.state = 'started';
    graph.playDrum(graph.devices.instruments.CH as never, 2.0, 0.8);
    assert.equal(ohPlayer.fadeOut, 0.008);
    assert.deepEqual(ohPlayer.calls.at(-1), { method: 'stop', args: [2.0] });
    assert.deepEqual(ohLive.calls.at(-1), { method: 'triggerRelease', args: [2.0] });
  } finally {
    if (prevTone === undefined) {
      delete (globalThis as Record<string, unknown>).Tone;
    } else {
      (globalThis as Record<string, unknown>).Tone = prevTone;
    }
  }
});
