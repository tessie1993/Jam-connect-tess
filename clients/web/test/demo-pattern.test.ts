import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteCcController, buildTargetPeer, discoverControllablePeers } from '../demo/controller.mjs';
import {
  APP_PROFILES,
  FM_PATTERN_BYTE_LENGTH,
  PATTERN_BYTE_LENGTH,
  PATTERN_STEPS,
  beatToTransportPosition,
  decodeFmPatternBytes,
  decodePatternBytes,
  decodePatternForSchema,
  encodeFmPatternBytes,
  encodePatternBytes,
  encodePatternForProfile,
  midiNoteName,
  midiNoteToFreq,
} from '../demo/pattern.mjs';
import { DemoSynthEngine, FM_HARMONIC_RATIOS, fmRatioFromNorm } from '../demo/synth.mjs';
import {
  MAX_VISUALIZER_BURSTS,
  MusicVisualizerEngine,
  VISUALIZER_BANDS,
  VISUALIZER_TARGETS,
  VISUALIZER_TARGET_LABELS,
} from '../demo/visualizer.mjs';

test('encodePatternBytes and decodePatternBytes round-trip 303 and 909 patterns in 48 bytes', () => {
  for (const key of ['jam303', 'jam909'] as const) {
    const original = APP_PROFILES[key].defaultSteps;
    const encoded = encodePatternBytes(original);
    assert.equal(encoded.length, PATTERN_BYTE_LENGTH);
    assert.equal(encoded.length, 48);

    const decoded = decodePatternBytes(encoded);
    assert.ok(decoded);
    assert.equal(decoded.length, PATTERN_STEPS);
    assert.deepEqual(decoded, original);
  }

  assert.equal(decodePatternBytes(new Uint8Array(10)), null);
  assert.equal(decodePatternBytes(null), null);
});

test('jam-fm pattern codec round-trips 16 steps + 4-byte FM patch in 52 bytes', () => {
  const originalSteps = APP_PROFILES['jam-fm'].defaultSteps;
  const fmPatch = { fmIndex: 92, fmRatio: 71, attack: 14, decay: 88 };

  const encoded = encodeFmPatternBytes(originalSteps, fmPatch);
  assert.equal(encoded.length, FM_PATTERN_BYTE_LENGTH);
  assert.equal(encoded.length, 52);

  const decoded = decodeFmPatternBytes(encoded);
  assert.ok(decoded);
  assert.deepEqual(decoded.steps, originalSteps);
  assert.deepEqual(decoded.fmPatch, fmPatch);

  // Profile-aware helpers dispatch cleanly by app profile and schema version
  const viaProfile = encodePatternForProfile('jam-fm', originalSteps, fmPatch);
  assert.deepEqual(viaProfile, encoded);
  const viaSchema = decodePatternForSchema('jam-fm.pattern.v1', viaProfile);
  assert.deepEqual(viaSchema, { steps: originalSteps, fmPatch });

  // Truncated buffer (< 52 bytes) is rejected for jam-fm.pattern.v1
  assert.equal(decodeFmPatternBytes(new Uint8Array(48)), null);
  assert.equal(decodePatternForSchema('jam-fm.pattern.v1', new Uint8Array(48)), null);
});

test('beatToTransportPosition maps continuous beats to Bar:Beat:16th accurately', () => {
  assert.deepEqual(beatToTransportPosition(0, 4), {
    totalStep: 0,
    bar: 1,
    beatInBar: 1,
    sixteenthInBeat: 1,
    stepIndex: 0,
  });

  // Beat 1.5 = bar 1, beat 2, 16th 3 (total step 6)
  assert.deepEqual(beatToTransportPosition(1.5, 4), {
    totalStep: 6,
    bar: 1,
    beatInBar: 2,
    sixteenthInBeat: 3,
    stepIndex: 6,
  });

  // Beat 4.25 = bar 2, beat 1, 16th 2 (total step 17, wraps stepIndex to 1)
  assert.deepEqual(beatToTransportPosition(4.25, 4), {
    totalStep: 17,
    bar: 2,
    beatInBar: 1,
    sixteenthInBeat: 2,
    stepIndex: 1,
  });

  // Negative or NaN beat clamps cleanly to step 0
  assert.equal(beatToTransportPosition(-5, 4).totalStep, 0);
  assert.equal(beatToTransportPosition(Number.NaN, 4).totalStep, 0);
});

test('MIDI note helpers and DemoSynthEngine CC normalization & FM voice graph behave accurately', () => {
  assert.ok(Math.abs(midiNoteToFreq(69) - 440) < 1e-9);
  assert.equal(midiNoteName(60), 'C4');
  assert.equal(midiNoteName(36), 'C2');

  assert.equal(fmRatioFromNorm(0), FM_HARMONIC_RATIOS[0]);
  assert.equal(fmRatioFromNorm(1), FM_HARMONIC_RATIOS[FM_HARMONIC_RATIOS.length - 1]);

  const synth = new DemoSynthEngine();
  assert.deepEqual(synth.applyMidiCC(74, 127, false), { param: 'cutoff', norm: 1 });
  assert.deepEqual(synth.applyMidiCC(71, 8192, true), {
    param: 'resonance',
    norm: 8192 / 16383,
  });
  assert.deepEqual(synth.applyMidiCC(75, 0, false), { param: 'decay', norm: 0 });
  assert.deepEqual(synth.applyMidiCC(73, 64, false), { param: 'attack', norm: 64 / 127 });
  assert.deepEqual(synth.applyMidiCC(76, 16383, true), { param: 'detune', norm: 1 });
  assert.equal(synth.applyMidiCC(1, 64, false), null);

  synth.applyFmPatch({ fmIndex: 100, fmRatio: 50, attack: 20, decay: 80 });
  assert.deepEqual(synth.getFmPatch(), { fmIndex: 100, fmRatio: 50, attack: 20, decay: 80 });

  // Verify 2-operator FM voice builds carrier + modulator oscillators routed into carrier.frequency
  const createdOscillators: Array<{
    type: string;
    frequency: { setValueAtTime: (v: number, t: number) => void; values: number[] };
    detune: { setValueAtTime: (v: number, t: number) => void; values: number[] };
    connections: unknown[];
    started: boolean;
    stopped: boolean;
  }> = [];
  const createdGains: Array<{ connections: unknown[] }> = [];

  const makeParam = () => {
    const values: number[] = [];
    return {
      value: 0,
      values,
      setValueAtTime(v: number) {
        values.push(v);
      },
      linearRampToValueAtTime(v: number) {
        values.push(v);
      },
      exponentialRampToValueAtTime(v: number) {
        values.push(v);
      },
      setTargetAtTime(v: number) {
        values.push(v);
      },
    };
  };

  const mockCtx = {
    currentTime: 1.0,
    state: 'running',
    destination: { kind: 'destination' },
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: makeParam(),
        detune: makeParam(),
        connections: [] as unknown[],
        started: false,
        stopped: false,
        connect(dest: unknown) {
          this.connections.push(dest);
        },
        start() {
          this.started = true;
        },
        stop() {
          this.stopped = true;
        },
      };
      createdOscillators.push(osc);
      return osc;
    },
    createGain() {
      const gain = {
        gain: makeParam(),
        connections: [] as unknown[],
        connect(dest: unknown) {
          this.connections.push(dest);
        },
      };
      createdGains.push(gain);
      return gain;
    },
  };

  synth.ctx = mockCtx;
  synth.master = mockCtx.createGain();
  synth.triggerNote('jam-fm', 69, 110, 0);

  assert.equal(createdOscillators.length, 2, 'FM voice must instantiate carrier + modulator');
  const [carrier, modulator] = createdOscillators;
  assert.ok(carrier.started && carrier.stopped);
  assert.ok(modulator.started && modulator.stopped);
  assert.ok(Math.abs(carrier.frequency.values[0] - 440) < 1e-6);
  // Modulator connects to modGain, which connects directly to carrier.frequency
  const modGain = createdGains[1];
  assert.equal(modulator.connections[0], modGain);
  assert.equal(modGain.connections[0], carrier.frequency);

  // Controller & visualizer modes do not synthesize local notes
  const prevCount = createdOscillators.length;
  synth.triggerNote('controller', 60, 100, 0);
  synth.triggerNote('visualizer', 60, 100, 0);
  assert.equal(createdOscillators.length, prevCount);
});

test('RemoteCcController discovers peer supported_cc specs from RosterUpdate and sends clamped MidiCC', () => {
  assert.equal(buildTargetPeer(0), 'host');
  assert.deepEqual(buildTargetPeer(3), { peer: 3 });
  assert.equal(buildTargetPeer('broadcast'), 'broadcast');

  const roster = [
    {
      peerId: 0,
      displayName: 'Acid Host',
      appType: 'jam303',
      rttUs: 0,
      supportedCc: [
        { cc: 74, name: 'Cutoff', min: 10, max: 120, is_14bit: false },
        { cc: 74, name: 'Duplicate Cutoff', min: 0, max: 127, is_14bit: false },
        { cc: 200, name: 'Invalid CC', min: 0, max: 127, is_14bit: false },
      ],
    },
    {
      peerId: 2,
      displayName: 'FM Guest',
      appType: 'jam-fm',
      rttUs: 4200,
      supportedCc: [
        { cc: 76, name: 'Mod Detune', min: 0, max: 16383, is_14bit: true },
        { cc: 73, name: '   ', min: 0, max: 127, is_14bit: false },
      ],
    },
    {
      peerId: 3,
      displayName: 'My Controller',
      appType: 'controller',
      rttUs: 3000,
      supportedCc: [{ cc: 74, name: 'Ignored Self', min: 0, max: 127, is_14bit: false }],
    },
    {
      peerId: 4,
      displayName: 'TV Visualizer',
      appType: 'visualizer',
      rttUs: 5000,
      supportedCc: [],
    },
  ];

  const discovered = discoverControllablePeers(roster, 3);
  assert.equal(discovered.length, 2);
  assert.equal(discovered[0].peerId, 0);
  assert.equal(discovered[0].controls.length, 1);
  assert.equal(discovered[1].peerId, 2);
  assert.equal(discovered[1].controls[0].is14bit, true);
  assert.equal(discovered[1].controls[1].name, 'CC 73');

  const controller = new RemoteCcController();
  controller.updateRoster(roster, 3);
  assert.equal(controller.getControlValue(0, 74), 65); // midpoint of [10, 120]

  const sent: Array<unknown[]> = [];
  const sendFn = (...args: unknown[]) => sent.push(args);

  // Unicast to Host (clamped to max 120)
  const hostDispatch = controller.setControlValue(0, 74, 999, sendFn);
  assert.deepEqual(hostDispatch, {
    target: 'host',
    peerId: 0,
    channel: 0,
    cc: 74,
    name: 'Cutoff',
    value: 120,
    is14bit: false,
  });

  // Unicast 14-bit CC to Guest #2
  const fmDispatch = controller.setControlValue(2, 76, 12345, sendFn);
  assert.deepEqual(fmDispatch, {
    target: { peer: 2 },
    peerId: 2,
    channel: 0,
    cc: 76,
    name: 'Mod Detune',
    value: 12345,
    is14bit: true,
  });

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], ['host', 0, 74, 120, false]);
  assert.deepEqual(sent[1], [{ peer: 2 }, 0, 76, 12345, true]);

  // Incoming CC updates tracked slider state
  assert.equal(controller.recordIncomingCc(0, 74, 42), true);
  assert.equal(controller.getControlValue(0, 74), 42);
  assert.equal(controller.recordIncomingCc(99, 74, 42), false);

  // Removing peer from roster prunes stale entries
  controller.updateRoster([roster[0]], 3);
  assert.equal(controller.getTargets().length, 1);
  assert.equal(controller.getControlSpec(2, 76), null);
});

test('MusicVisualizerEngine responds to beat phase, MIDI notes, MIDI CCs, and renders to Canvas 2D', () => {
  const viz = new MusicVisualizerEngine();

  // Downbeat on bar 1 (beat 0.0, phase 0.0) produces maximum beat + downbeat pulse
  const downbeat = viz.updateClock(
    { isPlaying: true, beat: 0.0, phase: 0.0, bpm: 128, quantum: 4 },
    1000,
  );
  assert.equal(downbeat.isPlaying, true);
  assert.equal(downbeat.activeStep, 0);
  assert.ok(downbeat.beatPulse > 0.99);
  assert.ok(downbeat.downbeatPulse > 0.99);
  assert.equal(downbeat.bands.length, VISUALIZER_BANDS);

  // Incoming MIDI notes spawn bursts (capped cleanly) and ignore note-off
  assert.equal(viz.onMidiNote({ sender: 1, note: 60, velocity: 100, isOn: false }), null);
  const burst = viz.onMidiNote({ sender: 1, note: 60, velocity: 127, isOn: true });
  assert.ok(burst);
  assert.equal(burst.note, 60);
  assert.ok(viz.bands[60 % VISUALIZER_BANDS] >= 0.99);

  for (let i = 0; i < MAX_VISUALIZER_BURSTS + 15; i += 1) {
    viz.onMidiNote({ sender: 2, note: 36 + (i % 24), velocity: 100, isOn: true });
  }
  assert.equal(viz.getFrameState().burstCount, MAX_VISUALIZER_BURSTS);

  // MIDI CC modulates visual styling parameters
  assert.deepEqual(viz.onMidiCC({ cc: 74, value: 127, is14bit: false }), {
    param: 'brightness',
    norm: 1,
  });
  assert.deepEqual(viz.onMidiCC({ cc: 71, value: 64, is14bit: false }), {
    param: 'symmetry',
    norm: 64 / 127,
  });
  assert.deepEqual(viz.onMidiCC({ cc: 75, value: 0, is14bit: false }), {
    param: 'trailDecay',
    norm: 0,
  });
  assert.deepEqual(viz.onMidiCC({ cc: 76, value: 8192, is14bit: true }), {
    param: 'hueShift',
    norm: 8192 / 16383,
  });

  // Advancing clock decays and eventually prunes bursts
  for (let t = 1100; t <= 4000; t += 100) {
    viz.updateClock({ isPlaying: false, beat: 0, phase: 0, bpm: 128, quantum: 4 }, t);
  }
  assert.equal(viz.getFrameState().burstCount, 0);

  // Canvas 2D rendering executes cleanly against a minimal mock context
  let drawOps = 0;
  const mockCanvasCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    fillRect() {
      drawOps += 1;
    },
    createRadialGradient() {
      return { addColorStop() {} };
    },
    beginPath() {},
    arc() {},
    moveTo() {},
    lineTo() {},
    fill() {
      drawOps += 1;
    },
    stroke() {
      drawOps += 1;
    },
  };
  viz.onMidiNote({ sender: 0, note: 64, velocity: 120, isOn: true });
  viz.updateClock({ isPlaying: true, beat: 1.25, phase: 1.25, bpm: 128, quantum: 4 }, 4016);
  viz.renderToCanvas(mockCanvasCtx, 800, 300);
  assert.ok(drawOps > 20, 'renderToCanvas must draw background, halo, phase ring, bursts, and bars');
});

test('MusicVisualizerEngine exports VISUALIZER_TARGETS and routes dual same-app-type peers independently', () => {
  assert.deepEqual(VISUALIZER_TARGETS, [
    'brightness',
    'symmetry',
    'trailDecay',
    'hueShift',
    'beatColor',
    'beatGlow',
  ]);
  for (const target of VISUALIZER_TARGETS) {
    assert.equal(typeof VISUALIZER_TARGET_LABELS[target], 'string');
    assert.ok(VISUALIZER_TARGET_LABELS[target].length > 0);
  }

  const viz = new MusicVisualizerEngine();
  const initial = viz.getFrameState();
  assert.equal(initial.ccState.beatColor, 0.45);
  assert.equal(initial.ccState.beatGlow, 0.25);
  assert.equal(initial.mappingCount, 0);
  assert.equal(typeof initial.beatHue, 'number');
  assert.equal(typeof initial.beatGlowRadius, 'number');
  assert.equal(typeof initial.beatGlowIntensity, 'number');

  // Two jam303 peers: User A (peerId 1) CC 74 cutoff -> beatColor, User B (peerId 2) CC 71 resonance -> beatGlow
  assert.equal(viz.setParameterMapping(1, 74, 'beatColor'), true);
  assert.equal(viz.setParameterMapping(2, 71, 'beatGlow'), true);
  assert.equal(viz.getFrameState().mappingCount, 2);

  const prevBrightness = viz.ccState.brightness;
  const prevSymmetry = viz.ccState.symmetry;

  assert.deepEqual(viz.onMidiCC({ sender: 1, cc: 74, value: 127, is14bit: false }), {
    sender: 1,
    cc: 74,
    param: 'beatColor',
    norm: 1,
    mapped: true,
  });
  assert.deepEqual(viz.onMidiCC({ sender: 2, cc: 71, value: 8192, is14bit: true }), {
    sender: 2,
    cc: 71,
    param: 'beatGlow',
    norm: 8192 / 16383,
    mapped: true,
  });

  // Mapped targets updated independently without affecting legacy brightness/symmetry
  assert.equal(viz.ccState.beatColor, 1);
  assert.equal(viz.ccState.beatGlow, 8192 / 16383);
  assert.equal(viz.ccState.brightness, prevBrightness);
  assert.equal(viz.ccState.symmetry, prevSymmetry);

  // Same CC number on two different peers does not collide
  assert.equal(viz.setParameterMapping(2, 74, 'beatGlow'), true);
  assert.deepEqual(viz.onMidiCC({ sender: 1, cc: 74, value: 0, is14bit: false }), {
    sender: 1,
    cc: 74,
    param: 'beatColor',
    norm: 0,
    mapped: true,
  });
  assert.deepEqual(viz.onMidiCC({ sender: 2, cc: 74, value: 16383, is14bit: true }), {
    sender: 2,
    cc: 74,
    param: 'beatGlow',
    norm: 1,
    mapped: true,
  });
  assert.equal(viz.ccState.beatColor, 0);
  assert.equal(viz.ccState.beatGlow, 1);

  // Out-of-range and non-finite CC values clamp cleanly to [0, 1]
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: 250, is14bit: false })?.norm, 1);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: -10, is14bit: false })?.norm, 0);
  assert.equal(viz.onMidiCC({ sender: 2, cc: 74, value: 20000, is14bit: true })?.norm, 1);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: Number.NaN, is14bit: false })?.norm, 0);

  // Getters return shallow copies so caller mutation cannot corrupt internal mappings
  const copy = viz.getParameterMapping(1, 74);
  assert.deepEqual(copy, { peerId: 1, cc: 74, target: 'beatColor', enabled: true });
  copy.target = 'hueShift';
  copy.enabled = false;
  assert.deepEqual(viz.getParameterMapping(1, 74), {
    peerId: 1,
    cc: 74,
    target: 'beatColor',
    enabled: true,
  });
  const allCopies = viz.getParameterMappings();
  assert.equal(allCopies.length, 3);
  allCopies[0].enabled = false;
  assert.equal(viz.getParameterMapping(1, 74)?.enabled, true);
});

test('MusicVisualizerEngine handles enable/disable, remove, clear, explicit mode, and invalid inputs', () => {
  const viz = new MusicVisualizerEngine();

  // Invalid inputs are rejected without creating mappings or enabling explicitMappingMode
  assert.equal(viz.setParameterMapping(-1, 74, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(1.5, 74, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(Number.NaN, 74, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(Number.POSITIVE_INFINITY, 74, 'beatColor'), false);
  assert.equal(viz.setParameterMapping('1', 74, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(1, -1, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(1, 128, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(1, 74.5, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(1, Number.NaN, 'beatColor'), false);
  assert.equal(viz.setParameterMapping(1, 74, 'unknownTarget'), false);
  assert.equal(viz.setParameterEnabled(1, 74, false), false);
  assert.equal(viz.removeParameterMapping(1, 74), false);
  assert.equal(viz.getParameterMapping(-1, 74), null);
  assert.equal(viz.getParameterMapping(1, 999), null);
  assert.equal(viz.explicitMappingMode, false);
  assert.equal(viz.getFrameState().mappingCount, 0);

  // Legacy fallback still works before explicit mode is entered
  assert.deepEqual(viz.onMidiCC({ sender: 9, cc: 74, value: 127 }), {
    param: 'brightness',
    norm: 1,
  });

  // Creating an initially disabled mapping enables explicit mode and suppresses fallback
  assert.equal(viz.setParameterMapping(1, 74, 'beatColor', false), true);
  assert.equal(viz.explicitMappingMode, true);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: 64 }), null);
  assert.equal(viz.onMidiCC({ sender: 2, cc: 71, value: 64 }), null);
  assert.equal(viz.onMidiCC({ cc: 74, value: 0 }), null);
  assert.equal(viz.onMidiCC({ sender: 'bad', cc: 74, value: 127 }), null);
  assert.equal(viz.ccState.beatColor, 0.45);
  assert.equal(viz.ccState.brightness, 1);

  // Re-enabling preserves target choice and resumes routing
  assert.equal(viz.setParameterEnabled(1, 74, true), true);
  assert.deepEqual(viz.onMidiCC({ sender: 1, cc: 74, value: 64 }), {
    sender: 1,
    cc: 74,
    param: 'beatColor',
    norm: 64 / 127,
    mapped: true,
  });
  assert.equal(viz.ccState.beatColor, 64 / 127);

  // Disabling suppresses further updates without removing the mapping
  assert.equal(viz.setParameterEnabled(1, 74, false), true);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: 127 }), null);
  assert.equal(viz.ccState.beatColor, 64 / 127);
  assert.deepEqual(viz.getParameterMapping(1, 74), {
    peerId: 1,
    cc: 74,
    target: 'beatColor',
    enabled: false,
  });

  // Removing a single mapping keeps explicitMappingMode active
  assert.equal(viz.removeParameterMapping(1, 74), true);
  assert.equal(viz.removeParameterMapping(1, 74), false);
  assert.equal(viz.getFrameState().mappingCount, 0);
  assert.equal(viz.explicitMappingMode, true);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: 0 }), null);

  // clearParameterMappings resets explicitMappingMode and restores legacy fallback
  viz.clearParameterMappings();
  assert.equal(viz.explicitMappingMode, false);
  assert.deepEqual(viz.onMidiCC({ sender: 1, cc: 74, value: 0 }), {
    param: 'brightness',
    norm: 0,
  });

  // setExplicitMappingMode lets UI suppress unmapped CCs even with zero mappings
  viz.setExplicitMappingMode(true);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: 127 }), null);
  viz.setExplicitMappingMode(false);
  assert.deepEqual(viz.onMidiCC({ sender: 1, cc: 74, value: 127 }), {
    param: 'brightness',
    norm: 1,
  });
});

test('MusicVisualizerEngine pruneMappingsForRoster removes disconnected peers and stale CCs on appType switch', () => {
  const viz = new MusicVisualizerEngine();
  viz.setParameterMapping(0, 74, 'brightness');
  viz.setParameterMapping(1, 74, 'beatColor');
  viz.setParameterMapping(1, 76, 'hueShift'); // jam-fm Mod Detune
  viz.setParameterMapping(2, 71, 'beatGlow', false);

  // Peer 2 disconnects; Peer 1 switches from jam-fm (CC 74/76) to jam303 (CC 74/71/75); Host uses supported_cc
  const pruned = viz.pruneMappingsForRoster([
    {
      peerId: 0,
      appType: 'jam303',
      supported_cc: [{ cc: 74, name: 'Cutoff' }],
    },
    {
      peerId: 1,
      appType: 'jam303',
      supportedCc: [
        { cc: 74, name: 'Cutoff' },
        { cc: 71, name: 'Resonance' },
        { cc: 200, name: 'Invalid' },
        { cc: '76', name: 'StringIgnored' },
      ],
    },
    { peerId: -1, supportedCc: [{ cc: 74 }] },
    null,
  ]);
  assert.equal(pruned, 2);
  assert.deepEqual(viz.getParameterMappings(), [
    { peerId: 0, cc: 74, target: 'brightness', enabled: true },
    { peerId: 1, cc: 74, target: 'beatColor', enabled: true },
  ]);

  // Peer 1 switches to visualizer (no supportedCc); explicitMappingMode stays true after pruning all
  assert.equal(viz.pruneMappingsForRoster([{ peerId: 1, appType: 'visualizer', supportedCc: [] }]), 2);
  assert.equal(viz.getFrameState().mappingCount, 0);
  assert.equal(viz.explicitMappingMode, true);
  assert.equal(viz.onMidiCC({ sender: 1, cc: 74, value: 127 }), null);

  // Non-array roster prunes cleanly without throwing
  viz.setParameterMapping(3, 74, 'beatGlow');
  assert.equal(viz.pruneMappingsForRoster(null), 1);
  assert.equal(viz.getFrameState().mappingCount, 0);
});

test('MusicVisualizerEngine renders independent beat indicator color and glow intensity to Canvas 2D', () => {
  interface CapturedGradient {
    x0: number;
    y0: number;
    r0: number;
    x1: number;
    y1: number;
    r1: number;
    stops: Array<{ offset: number; color: string }>;
  }
  interface CapturedFill {
    style: unknown;
    shadowBlur: number;
    shadowColor: string;
  }

  const parseHsla = (color: string) => {
    const match = /^hsla\(\s*(\d+),\s*[\d.]+%,\s*[\d.]+%,\s*([\d.]+)\s*\)$/.exec(color);
    assert.ok(match, `Expected hsla(...) color, got: ${color}`);
    return { hue: Number(match[1]), alpha: Number(match[2]) };
  };

  const renderSnapshot = (
    targetViz: { renderToCanvas: (ctx: unknown, width: number, height: number) => void },
    width = 800,
    height = 300,
  ) => {
    const gradients: CapturedGradient[] = [];
    const fills: CapturedFill[] = [];
    let saveCalls = 0;
    let restoreCalls = 0;

    const ctx = {
      fillStyle: '' as unknown,
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      shadowBlur: 0,
      shadowColor: '',
      save() {
        saveCalls += 1;
      },
      restore() {
        restoreCalls += 1;
      },
      fillRect() {},
      createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
        const grad: CapturedGradient = { x0, y0, r0, x1, y1, r1, stops: [] };
        gradients.push(grad);
        return {
          addColorStop(offset: number, color: string) {
            grad.stops.push({ offset, color });
          },
        };
      },
      beginPath() {},
      arc() {},
      moveTo() {},
      lineTo() {},
      fill() {
        fills.push({
          style: ctx.fillStyle,
          shadowBlur: ctx.shadowBlur,
          shadowColor: ctx.shadowColor,
        });
      },
      stroke() {},
    };

    targetViz.renderToCanvas(ctx, width, height);
    assert.equal(saveCalls, restoreCalls, 'Canvas save/restore calls must be balanced');
    assert.ok(gradients.length >= 2, 'Expected outer halo and central beat core gradients');
    assert.ok(fills.length >= 2, 'Expected outer halo and central beat core fills');
    return { halo: gradients[0], core: gradients[1], coreFill: fills[1] };
  };

  const viz = new MusicVisualizerEngine();
  // Use beat 1.5 (phase 1.5 in 4/4) so downbeatPulse === 0 and beatPulse is active
  viz.updateClock({ isPlaying: true, beat: 1.5, phase: 1.5, bpm: 120, quantum: 4 }, 1000);
  viz.setParameterMapping(1, 74, 'beatColor');
  viz.setParameterMapping(2, 71, 'beatGlow');
  viz.setParameterMapping(3, 76, 'hueShift');

  // Changing hueShift must NOT change beat indicator hue in frame state or gradients
  viz.onMidiCC({ sender: 1, cc: 74, value: 0, is14bit: false }); // beatColor = 0 -> hue 0
  viz.onMidiCC({ sender: 2, cc: 71, value: 0, is14bit: false }); // beatGlow = 0
  viz.onMidiCC({ sender: 3, cc: 76, value: 0, is14bit: true }); // hueShift = 0
  const base = renderSnapshot(viz);
  const baseState = viz.getFrameState();

  viz.onMidiCC({ sender: 3, cc: 76, value: 8192, is14bit: true }); // hueShift ~= 0.5
  const shiftedGlobal = renderSnapshot(viz);
  const shiftedGlobalState = viz.getFrameState();
  assert.equal(shiftedGlobalState.beatHue, baseState.beatHue);
  assert.equal(parseHsla(shiftedGlobal.halo.stops[0].color).hue, baseState.beatHue);
  assert.equal(parseHsla(shiftedGlobal.core.stops[0].color).hue, baseState.beatHue);
  assert.equal(parseHsla(shiftedGlobal.coreFill.shadowColor).hue, baseState.beatHue);

  // Changing beatColor shifts beatHue and rendered halo/core/shadow hues independently of hueShift
  viz.onMidiCC({ sender: 1, cc: 74, value: 95, is14bit: false }); // ~269 deg
  const recolored = renderSnapshot(viz);
  const recoloredState = viz.getFrameState();
  assert.notEqual(recoloredState.beatHue, baseState.beatHue);
  assert.equal(recoloredState.ccState.hueShift, 8192 / 16383);
  assert.equal(parseHsla(recolored.halo.stops[0].color).hue, recoloredState.beatHue);
  assert.equal(parseHsla(recolored.core.stops[0].color).hue, recoloredState.beatHue);
  assert.equal(parseHsla(recolored.coreFill.shadowColor).hue, recoloredState.beatHue);

  // Increasing beatGlow increases glow intensity, radius, alpha, and shadowBlur
  viz.onMidiCC({ sender: 2, cc: 71, value: 127, is14bit: false }); // beatGlow = 1
  const glowing = renderSnapshot(viz);
  const glowingState = viz.getFrameState();
  assert.ok(glowingState.beatGlowIntensity > recoloredState.beatGlowIntensity);
  assert.ok(glowingState.beatGlowRadius > recoloredState.beatGlowRadius);
  assert.ok(glowing.halo.r1 > recolored.halo.r1);
  assert.ok(glowing.coreFill.shadowBlur > recolored.coreFill.shadowBlur);
  assert.ok(
    parseHsla(glowing.coreFill.shadowColor).alpha >
      parseHsla(recolored.coreFill.shadowColor).alpha,
  );
  assert.ok(
    parseHsla(glowing.halo.stops[0].color).alpha >
      parseHsla(recolored.halo.stops[0].color).alpha,
  );

  // Minimal context without save/restore resets shadowBlur cleanly and handles tiny/invalid bounds
  const minimalCtx = {
    fillStyle: '' as unknown,
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    shadowBlur: -1,
    shadowColor: '',
    fillRect() {},
    createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
      assert.ok(r0 >= 0 && r1 > r0, `Expected valid gradient radii, got r0=${r0}, r1=${r1}`);
      return { addColorStop() {} };
    },
    beginPath() {},
    arc() {},
    moveTo() {},
    lineTo() {},
    fill() {},
    stroke() {},
  };
  viz.renderToCanvas(minimalCtx, 8, 8);
  assert.equal(minimalCtx.shadowBlur, 0);
  viz.renderToCanvas(null, 800, 300);
  viz.renderToCanvas(minimalCtx, 0, 300);
});

test('DemoSynthEngine uses Tone.js instruments with smooth envelopes, master dynamics, and monotonic scheduling', () => {
  const nativeGains: Array<{ gain: { value: number; setTargetAtTime: (v: number) => void }; connections: unknown[] }> = [];
  const rawCtx = {
    currentTime: 2.0,
    state: 'running',
    destination: { kind: 'native-destination' },
    createGain() {
      const node = {
        gain: {
          value: 1,
          setTargetAtTime(v: number) {
            this.value = v;
          },
        },
        connections: [] as unknown[],
        connect(dest: unknown) {
          this.connections.push(dest);
          return dest;
        },
      };
      nativeGains.push(node);
      return node;
    },
    createMediaStreamDestination() {
      return { stream: { id: 'tone-webrtc-stream' } };
    },
  };

  class MockToneNode {
    kind: string;
    options: Record<string, unknown>;
    connections: unknown[] = [];
    setCalls: Array<Record<string, unknown>> = [];
    triggers: unknown[][] = [];
    started = false;
    frequency = { value: 1000 };
    Q = { value: 1 };

    constructor(kind: string, options: Record<string, unknown> = {}) {
      this.kind = kind;
      this.options = options;
    }
    connect(dest: unknown) {
      this.connections.push(dest);
      return dest;
    }
    set(params: Record<string, unknown>) {
      this.setCalls.push(params);
    }
    start() {
      this.started = true;
      return this;
    }
    triggerAttackRelease(...args: unknown[]) {
      this.triggers.push(args);
    }
  }

  const createdNodes: MockToneNode[] = [];
  const makeCtor = (kind: string) =>
    class extends MockToneNode {
      constructor(a?: unknown, b?: unknown) {
        const opts =
          typeof a === 'object' && a !== null
            ? (a as Record<string, unknown>)
            : typeof b === 'object' && b !== null
              ? (b as Record<string, unknown>)
              : { value: a };
        super(kind, opts);
        createdNodes.push(this);
      }
    };

  const mockTone = {
    getContext: () => ({ rawContext: rawCtx }),
    now: () => rawCtx.currentTime,
    start: async () => {},
    Gain: makeCtor('Gain'),
    Filter: makeCtor('Filter'),
    Compressor: makeCtor('Compressor'),
    Limiter: makeCtor('Limiter'),
    Distortion: makeCtor('Distortion'),
    Chorus: makeCtor('Chorus'),
    FeedbackDelay: makeCtor('FeedbackDelay'),
    MonoSynth: makeCtor('MonoSynth'),
    PolySynth: makeCtor('PolySynth'),
    FMSynth: makeCtor('FMSynth'),
    MembraneSynth: makeCtor('MembraneSynth'),
    NoiseSynth: makeCtor('NoiseSynth'),
    MetalSynth: makeCtor('MetalSynth'),
  };

  const synth = new DemoSynthEngine({ tone: mockTone });
  const ctx = synth.ensureContext();
  assert.equal(ctx, rawCtx, 'ensureContext must expose native AudioContext for mixer compatibility');
  assert.equal(synth.isUsingTone(), true);
  assert.equal(synth.getLocalMonitorBus(), nativeGains[0]);
  assert.deepEqual(synth.getOutputMediaStream(), { id: 'tone-webrtc-stream' });

  // Verify Tone master limiter feeds native synthBus
  const limiter = createdNodes.find((n) => n.kind === 'Limiter');
  assert.ok(limiter, 'Tone master limiter must be instantiated');
  assert.equal(limiter.connections[0], nativeGains[0]);

  // Verify Chorus is started for FM stereo warmth
  const chorus = createdNodes.find((n) => n.kind === 'Chorus');
  assert.ok(chorus?.started, 'FM chorus LFO must be started');

  // Verify Acid 303 uses -24dB filter and fatsawtooth with smooth attack
  const acid = createdNodes.find((n) => n.kind === 'MonoSynth');
  assert.ok(acid);
  assert.equal((acid.options.filter as { rolloff?: number })?.rolloff, -24);
  assert.equal((acid.options.oscillator as { type?: string })?.type, 'fatsawtooth');
  assert.ok(((acid.options.envelope as { attack?: number })?.attack ?? 0) >= 0.005);

  // Trigger all 3 instruments + all 4 drum voices
  synth.triggerNote('jam303', 36, 110, 0);
  synth.triggerNote('jam303', 48, 120, 0); // Same timestamp must bump monotonically
  synth.triggerNote('jam-fm', 69, 100, 0);
  synth.triggerNote('jam909', 36, 125, 0); // Kick
  synth.triggerNote('jam909', 38, 118, 0); // Snare
  synth.triggerNote('jam909', 39, 120, 0); // Clap
  synth.triggerNote('jam909', 42, 95, 0);  // Hi-hat

  assert.equal(acid.triggers.length, 2);
  assert.ok(
    (acid.triggers[1][2] as number) > (acid.triggers[0][2] as number),
    'rapid monophonic triggers must enforce strictly increasing Tone start times',
  );

  const fm = createdNodes.find((n) => n.kind === 'PolySynth');
  assert.ok(fm);
  assert.equal(fm.triggers.length, 1);
  assert.ok(Math.abs((fm.triggers[0][0] as number) - 440) < 1e-6);

  const membranes = createdNodes.filter((n) => n.kind === 'MembraneSynth');
  const noises = createdNodes.filter((n) => n.kind === 'NoiseSynth');
  const metal = createdNodes.find((n) => n.kind === 'MetalSynth');
  assert.equal(membranes.length, 2, 'kick + snare body MembraneSynths');
  assert.equal(noises.length, 2, 'snare wires + clap NoiseSynths');
  assert.ok(metal, 'hi-hat MetalSynth');
  assert.equal(membranes[0].triggers.length, 1, 'kick triggered');
  assert.equal(membranes[1].triggers.length, 1, 'snare body triggered');
  assert.equal(noises[0].triggers.length, 1, 'snare noise triggered');
  assert.equal(noises[1].triggers.length, 1, 'clap noise triggered');
  assert.equal(metal.triggers.length, 1, 'hi-hat triggered');

  // CC updates propagate into Tone voice parameters
  const prevAcidSets = acid.setCalls.length;
  const prevFmSets = fm.setCalls.length;
  synth.applyMidiCC(74, 100, false);
  synth.applyMidiCC(71, 80, false);
  synth.applyFmPatch({ fmIndex: 90, fmRatio: 60, attack: 30, decay: 70 });
  assert.ok(acid.setCalls.length > prevAcidSets);
  assert.ok(fm.setCalls.length > prevFmSets);
});

