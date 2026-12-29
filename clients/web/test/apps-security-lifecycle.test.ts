import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AudioMixerEngine,
  BrowserQrScanner,
  JamConnectController,
  mountSafeQrSvg,
  Permissions,
  sanitizeQrSvgNode,
  type AppEvent,
  type AudioContextLike,
  type JamConnectorLike,
  type RemoteAudioEvent,
} from '../src/index.ts';
import { JamSessionBridge } from '../apps/shared/jam-session-bridge.ts';
import { JamTabController } from '../apps/shared/jam-tab.ts';
import { createDemoServer, SECURITY_HEADERS } from '../scripts/serve-demo.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(TEST_DIR, '..');

function httpGetRaw(
  port: number,
  rawPath: string,
  method = 'GET',
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method },
      (res) => {
        const chunks: string[] = [];
        res.setEncoding('utf8');
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: chunks.join(''),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('serve-demo.mjs rejects sibling-prefix traversal, bad encoding, null bytes, and emits security headers', async () => {
  const server = createDemoServer(WEB_DIR);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  try {
    // Sibling sharing ROOT_DIR prefix (e.g. .../clients/web-sibling/secret.txt) must return 403, not 404.
    const siblingRes = await httpGetRaw(port, '/../web-sibling/secret.txt');
    assert.equal(siblingRes.status, 403);
    assert.equal(siblingRes.headers['x-content-type-options'], 'nosniff');

    const parentRes = await httpGetRaw(port, '/../Cargo.toml');
    assert.equal(parentRes.status, 403);

    // Malformed percent-encoding and null byte must return 400.
    const badEncodingRes = await httpGetRaw(port, '/%E0%A4%A');
    assert.equal(badEncodingRes.status, 400);

    const nullByteRes = await httpGetRaw(port, '/demo/index.html%00.txt');
    assert.equal(nullByteRes.status, 400);

    // Normal redirect and static response include all expected security headers.
    const rootRes = await httpGetRaw(port, '/');
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.location, '/demo/');
    assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(rootRes.headers['referrer-policy'], 'no-referrer');

    const demoRes = await httpGetRaw(port, '/demo/index.html');
    assert.equal(demoRes.status, 200);
    for (const [headerName, expectedValue] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(demoRes.headers[headerName.toLowerCase()], expectedValue, `header ${headerName}`);
    }
    assert.ok(String(demoRes.headers['content-security-policy']).includes("'wasm-unsafe-eval'"));
    assert.equal(demoRes.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(demoRes.headers['cross-origin-embedder-policy'], 'credentialless');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err: unknown) => (err ? reject(err) : resolve())),
    );
  }
});

interface FakeNode {
  nodeType: number;
  tagName?: string;
  localName?: string;
  textContent: string;
  attributes: Array<{ name: string; value: string }>;
  childNodes: FakeNode[];
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeNode): FakeNode;
  getAttribute(name: string): string | undefined;
}

function makeFakeElement(
  tagName: string,
  attrs: Record<string, string> = {},
  childNodes: FakeNode[] = [],
): FakeNode {
  const attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
  const node: FakeNode = {
    nodeType: 1,
    tagName,
    localName: tagName,
    textContent: '',
    attributes,
    childNodes: [...childNodes],
    setAttribute(name, value) {
      const existing = node.attributes.find((a) => a.name === name);
      if (existing) existing.value = value;
      else node.attributes.push({ name, value });
    },
    appendChild(child) {
      node.childNodes.push(child);
      return child;
    },
    getAttribute(name) {
      return node.attributes.find((a) => a.name === name)?.value;
    },
  };
  return node;
}

function makeFakeText(textContent: string): FakeNode {
  return {
    nodeType: 3,
    textContent,
    attributes: [],
    childNodes: [],
    setAttribute() {},
    appendChild(child) {
      return child;
    },
    getAttribute() {
      return undefined;
    },
  };
}

function makeFakeTargetDoc() {
  const createdNs: string[] = [];
  return {
    createdNs,
    createElementNS(ns: string, tag: string) {
      createdNs.push(ns);
      return makeFakeElement(tag) as unknown as Element;
    },
    createTextNode(text: string) {
      return makeFakeText(text) as unknown as Text;
    },
  };
}

test('sanitizeQrSvgNode strips dangerous elements/attributes and preserves valid QR SVG', () => {
  const doc = makeFakeTargetDoc();

  // Reject non-svg root (e.g. parsererror / html)
  assert.equal(sanitizeQrSvgNode(makeFakeElement('parsererror'), doc), null);
  assert.equal(sanitizeQrSvgNode(makeFakeElement('html'), doc), null);

  const hostileSvg = makeFakeElement(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      viewbox: '0 0 21 21',
      width: '210',
      height: '210',
      onload: 'alert(1)',
      onclick: 'alert(2)',
      style: 'background:url(javascript:alert(3))',
    },
    [
      makeFakeElement('script', {}, [makeFakeText('alert(4)')]),
      makeFakeElement('foreignObject', {}, [makeFakeElement('body')]),
      makeFakeElement('a', { href: 'javascript:alert(5)' }),
      makeFakeElement('g', {}, [
        makeFakeElement('rect', {
          x: '0',
          y: '0',
          width: '21',
          height: '21',
          fill: '#fff',
          href: 'javascript:alert(6)',
          'xlink:href': 'javascript:alert(7)',
        }),
        makeFakeElement('path', {
          d: 'M0 0h1v1H0z',
          fill: 'url(javascript:alert(8))',
          stroke: '#000',
          'shape-rendering': 'crispEdges',
          onmouseover: 'alert(9)',
        }),
        makeFakeElement('title', {}, [makeFakeText('Invite QR')]),
      ]),
    ],
  );

  const sanitized = sanitizeQrSvgNode(hostileSvg, doc) as unknown as FakeNode | null;
  assert.ok(sanitized);
  assert.equal(sanitized.tagName, 'svg');
  assert.equal(sanitized.getAttribute('viewBox'), '0 0 21 21');
  assert.equal(sanitized.getAttribute('onload'), undefined);
  assert.equal(sanitized.getAttribute('onclick'), undefined);
  assert.equal(sanitized.getAttribute('style'), undefined);
  assert.ok(doc.createdNs.every((ns) => ns === 'http://www.w3.org/2000/svg'));

  // Only <g> survived at top level (<script>, <foreignObject>, <a> stripped)
  assert.deepEqual(
    sanitized.childNodes.map((c) => c.tagName),
    ['g'],
  );
  const g = sanitized.childNodes[0];
  assert.deepEqual(
    g.childNodes.map((c) => c.tagName),
    ['rect', 'path', 'title'],
  );
  assert.equal(g.childNodes[0].getAttribute('fill'), '#fff');
  assert.equal(g.childNodes[0].getAttribute('href'), undefined);
  assert.equal(g.childNodes[0].getAttribute('xlink:href'), undefined);
  assert.equal(g.childNodes[1].getAttribute('d'), 'M0 0h1v1H0z');
  assert.equal(g.childNodes[1].getAttribute('fill'), undefined);
  assert.equal(g.childNodes[1].getAttribute('stroke'), '#000');
  assert.equal(g.childNodes[1].getAttribute('onmouseover'), undefined);
  assert.equal(g.childNodes[2].childNodes[0].textContent, 'Invite QR');

  // Wrong xmlns is stripped
  const badNs = sanitizeQrSvgNode(
    makeFakeElement('svg', { xmlns: 'http://evil.example/svg' }),
    doc,
  ) as unknown as FakeNode;
  assert.equal(badNs.getAttribute('xmlns'), undefined);
});

function createDeferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockBridgeFixture() {
  const startedTargets: number[] = [];
  const stoppedTargets: number[] = [];
  const deferreds = new Map<number, ReturnType<typeof createDeferred>>();
  let eventCb: ((ev: AppEvent) => void) | null = null;
  let remoteAudioCb: ((ev: RemoteAudioEvent) => void) | null = null;
  const mockStream = { id: 'local-audio' } as unknown as MediaStream;

  const mockConnector: JamConnectorLike = {
    setEventCallback(cb) {
      eventCb = cb;
    },
    setRemoteAudioCallback(cb) {
      remoteAudioCb = cb;
    },
    async createInvite() {
      return { peerId: 1, payload: 'JC1:TEST', qrSvg: '<svg></svg>' };
    },
    async completeHandshake() {},
    async acceptInvite() {
      return { payload: 'JA1:TEST', qrSvg: '<svg></svg>' };
    },
    play() {},
    pause() {},
    stop() {},
    setBpm() {},
    setAudioLatencyCompMs() {},
    setPeerPermissions() {},
    kickPeer() {},
    updatePeerProfile() {},
    setAudioRouting() {},
    getVersion: () => '0.1.0-test',
    getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
    setDefaultGuestPermissions() {},
    requestParamControl() {},
    respondParamControl() {},
    revokeParamControl() {},
    async startAudioStream(_stream, targetPeerId) {
      const target = targetPeerId ?? 0;
      startedTargets.push(target);
      const d = createDeferred();
      deferreds.set(target, d);
      return d.promise;
    },
    stopAudioStream(targetPeerId) {
      if (targetPeerId !== undefined) stoppedTargets.push(targetPeerId);
    },
    sendMidiNote() {},
    sendMidiCC() {},
    sendPattern() {},
    getClockReading() {
      return { isPlaying: false, beat: 0, phase: 0, bpm: 120, quantum: 4, effectiveHostTimeUs: 0 };
    },
    getClockState() {
      return {
        transport: { revision: 0, isPlaying: false, bpm: 120, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
        currentOffsetUs: 0,
        audioLatencyCompUs: 0,
      };
    },
    disconnect() {},
  };

  const controller = new JamConnectController();
  const bridge = new JamSessionBridge({
    appType: 'jam-test',
    defaultDisplayName: 'Tester',
    defaultBpm: 120,
    params: {},
    patternCodec: {
      schemaVersion: 'jam-test.v1',
      encode: () => new Uint8Array(0),
      decode: () => null,
    },
    controller,
    jamTabContainer: null,
    connectorFactory: {
      createHost: () => mockConnector,
      createGuest: () => mockConnector,
    },
    callbacks: {
      ensureAudioReady: async () => {},
      getMasterAudioTap: () => ({
        getAudioContext: () => null,
        getAudioStream: () => mockStream,
        getMixerSourceNode: () => null,
        setLocalSpeakerMuted: () => {},
        isLocalSpeakerMuted: () => false,
        dispose: () => {},
      }),
      getSwingPct: () => 0,
      onBpmChanged: () => {},
      onPlayingChanged: () => {},
      onStep: () => {},
      onDrawStep: () => {},
      getCurrentPatternState: () => ({ patterns: {}, swingPct: 0 }),
      applyRemotePatternState: () => {},
      applyRemoteParameter: () => {},
    },
  });

  return {
    bridge,
    controller,
    startedTargets,
    stoppedTargets,
    deferreds,
    emitEvent: (ev: AppEvent) => eventCb?.(ev),
    getRemoteAudioCb: () => remoteAudioCb,
  };
}

test('JamSessionBridge._syncOutboundAudioStream stops stale stream on target switch, disable, and disconnect mid-await', async () => {
  // Case A: rapid mixer reassignment A(1) -> B(2) while startAudioStream(1) is awaiting
  {
    const fx = makeMockBridgeFixture();
    await fx.bridge.startHostSession('Host');
    fx.controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 1 } });
    assert.deepEqual(fx.startedTargets, [1]);

    // Reassign to peer 2 before peer 1 finishes awaiting
    fx.controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 2 } });
    assert.deepEqual(fx.startedTargets, [1, 2]);

    // Peer 1 resolves stale -> must immediately call stopAudioStream(1)
    fx.deferreds.get(1)!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(fx.stoppedTargets, [1]);

    // Peer 2 resolves current -> must stay active (not stopped)
    fx.deferreds.get(2)!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(fx.stoppedTargets, [1]);
    fx.bridge.dispose();
  }

  // Case B: routing disabled while startAudioStream(1) is awaiting
  {
    const fx = makeMockBridgeFixture();
    await fx.bridge.startHostSession('Host');
    fx.controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 1 } });
    fx.controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: false, mixerPeerId: null } });

    fx.deferreds.get(1)!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(fx.stoppedTargets, [1]);
    fx.bridge.dispose();
  }

  // Case C: disconnectSession() called while startAudioStream(1) is awaiting
  {
    const fx = makeMockBridgeFixture();
    await fx.bridge.startHostSession('Host');
    fx.controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 1 } });
    fx.bridge.disconnectSession();

    fx.deferreds.get(1)!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(fx.stoppedTargets, [1]);
    fx.bridge.dispose();
  }
});

test('jamFM-app.ts removes insertAdjacentHTML and builds safe DOM elements', () => {
  const src = fs.readFileSync(path.join(WEB_DIR, 'apps/jamFM/jamFM-app.ts'), 'utf8');
  assert.equal(src.includes('insertAdjacentHTML'), false);
  assert.ok(src.includes('createKnobElement'));
  assert.ok(src.includes('createSwitchElement'));
  assert.ok(src.includes('textContent'));
});

test('AudioMixerEngine uses interactive 48kHz AudioContext, falls back, recovers statechange, reuses spectrum buffer, and guards tracks', async () => {
  const ctorArgs: Array<unknown[]> = [];
  const stateListeners = new Map<string, Set<() => void>>();
  let resumeCalls = 0;

  const mockNode = () => ({ connect() {}, disconnect() {} });
  const mockGain = () => ({ ...mockNode(), gain: { value: 1 } });
  const mockAnalyser = (binCount = 128) => ({
    ...mockNode(),
    fftSize: 256,
    frequencyBinCount: binCount,
    getByteFrequencyData(arr: Uint8Array<ArrayBuffer>) {
      arr.fill(42);
    },
  });

  const makeMockCtx = (initialState = 'suspended'): AudioContextLike & { _state: string } => {
    const ctx = {
      _state: initialState,
      get state() {
        return ctx._state;
      },
      destination: {},
      resume() {
        resumeCalls += 1;
        return Promise.reject(new Error('Autoplay blocked'));
      },
      addEventListener(type: string, listener: () => void) {
        if (!stateListeners.has(type)) stateListeners.set(type, new Set());
        stateListeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        stateListeners.get(type)?.delete(listener);
      },
      createGain: mockGain,
      createAnalyser: () => mockAnalyser(128),
      createMediaStreamSource: mockNode,
    };
    return ctx;
  };

  // Test interactive 48kHz ctor options
  const prevAudioContext = (globalThis as Record<string, unknown>).AudioContext;
  let lastCreatedCtx: (AudioContextLike & { _state: string }) | null = null;
  try {
    (globalThis as Record<string, unknown>).AudioContext = class {
      constructor(...args: unknown[]) {
        ctorArgs.push(args);
        lastCreatedCtx = makeMockCtx('suspended');
        return lastCreatedCtx;
      }
    };

    const mixer = new AudioMixerEngine({ documentRef: null });
    assert.ok(mixer.ensureContext());
    assert.deepEqual(ctorArgs[0], [{ latencyHint: 'interactive', sampleRate: 48000 }]);
    assert.equal(resumeCalls, 1);

    // Wait a microtask to confirm rejected resume() did not trigger unhandled rejection
    await new Promise((r) => setTimeout(r, 0));

    // statechange -> interrupted triggers safe resume attempt
    lastCreatedCtx!._state = 'interrupted';
    for (const fn of stateListeners.get('statechange') ?? []) fn();
    assert.equal(resumeCalls, 2);

    // sampleMasterSpectrum reuses exact same Uint8Array instance
    const bins1 = mixer.sampleMasterSpectrum();
    const bins2 = mixer.sampleMasterSpectrum();
    assert.ok(bins1 && bins2);
    assert.equal(bins1, bins2);
    assert.equal(bins1[0], 42);

    // addRemoteStream guards empty getAudioTracks()
    const emptyStream = { getAudioTracks: () => [] } as unknown as MediaStream;
    assert.equal(mixer.addRemoteStream(9, emptyStream), null);

    // addRemoteStream attaches ended/mute/unmute listeners and removeRemoteStream removes them
    const trackListeners = new Map<string, Set<() => void>>();
    const mockTrack = {
      kind: 'audio',
      addEventListener(type: string, fn: () => void) {
        if (!trackListeners.has(type)) trackListeners.set(type, new Set());
        trackListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        trackListeners.get(type)?.delete(fn);
      },
    };
    const validStream = { getAudioTracks: () => [mockTrack] } as unknown as MediaStream;
    assert.ok(mixer.addRemoteStream(1, validStream));
    assert.equal(trackListeners.get('ended')?.size, 1);
    assert.equal(trackListeners.get('mute')?.size, 1);
    assert.equal(trackListeners.get('unmute')?.size, 1);

    mixer.removeRemoteStream(1);
    assert.equal(trackListeners.get('ended')?.size, 0);
    assert.equal(trackListeners.get('mute')?.size, 0);
    assert.equal(trackListeners.get('unmute')?.size, 0);

    // destroy() detaches statechange listener
    mixer.destroy();
    assert.equal(stateListeners.get('statechange')?.size, 0);

    // Fallback to zero-arg constructor when options object is rejected
    ctorArgs.length = 0;
    (globalThis as Record<string, unknown>).AudioContext = class {
      constructor(...args: unknown[]) {
        ctorArgs.push(args);
        if (args.length > 0) throw new TypeError('Unsupported AudioContextOptions');
        return makeMockCtx('running');
      }
    };
    const fallbackMixer = new AudioMixerEngine({ documentRef: null });
    assert.ok(fallbackMixer.ensureContext());
    assert.equal(ctorArgs.length, 2);
    assert.equal(ctorArgs[1].length, 0);
    fallbackMixer.destroy();
  } finally {
    if (prevAudioContext === undefined) {
      delete (globalThis as Record<string, unknown>).AudioContext;
    } else {
      (globalThis as Record<string, unknown>).AudioContext = prevAudioContext;
    }
  }
});

test('JamTabController._startScanner stops active scanner before restarting', async () => {
  const events: string[] = [];
  const origStart = BrowserQrScanner.prototype.start;
  const origStop = BrowserQrScanner.prototype.stop;
  let seq = 0;

  try {
    BrowserQrScanner.prototype.start = async function () {
      seq += 1;
      events.push(`start:${seq}`);
    };
    BrowserQrScanner.prototype.stop = function () {
      events.push(`stop:${seq}`);
    };

    const controller = new JamConnectController();
    const tab = new JamTabController({
      container: null,
      appType: 'jam-test',
      defaultDisplayName: 'Test',
      controller,
      callbacks: {
        onStartHost: async () => {},
        onStartGuest: async () => {},
        onDisplayNameChanged: () => {},
        onDisconnect: () => {},
        onLatencyCompChanged: () => {},
        onAssignMixer: () => {},
        onRequestParamControl: () => {},
        onRespondParamControl: () => {},
        onRevokeParamControl: () => {},
        getAudioMixerSource: () => null,
        getCurrentBpm: () => 120,
      },
    });

    const priv = tab as unknown as {
      _qrVideo: { hidden: boolean };
      _startScanner: () => Promise<void>;
    };
    priv._qrVideo = { hidden: true };

    await priv._startScanner();
    await priv._startScanner();
    assert.deepEqual(events, ['start:1', 'stop:1', 'start:2']);
    tab.dispose();
  } finally {
    BrowserQrScanner.prototype.start = origStart;
    BrowserQrScanner.prototype.stop = origStop;
  }
});

test('serve-demo.mjs rejects symlink escapes with 403 and non-GET/HEAD methods with 405', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jamconnect-serve-sec-'));
  const srvRoot = path.join(baseDir, 'srv_root');
  const evilDir = path.join(baseDir, 'srv_root-evil');
  fs.mkdirSync(srvRoot, { recursive: true });
  fs.mkdirSync(evilDir, { recursive: true });
  fs.writeFileSync(path.join(srvRoot, 'ok.txt'), 'SAFE_OK', 'utf8');
  fs.writeFileSync(path.join(evilDir, 'secret.txt'), 'TOP_SECRET_SIBLING', 'utf8');
  fs.symlinkSync(path.join(evilDir, 'secret.txt'), path.join(srvRoot, 'escape-link.txt'));
  fs.symlinkSync(path.join(srvRoot, 'ok.txt'), path.join(srvRoot, 'safe-link.txt'));

  const server = createDemoServer(srvRoot);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  try {
    // Symlink escaping root must return 403 with security headers and no secret leakage.
    const escapeRes = await httpGetRaw(port, '/escape-link.txt');
    assert.equal(escapeRes.status, 403);
    assert.equal(escapeRes.body.includes('TOP_SECRET_SIBLING'), false);
    assert.equal(escapeRes.headers['x-content-type-options'], 'nosniff');

    // Symlink staying inside root is allowed.
    const safeLinkRes = await httpGetRaw(port, '/safe-link.txt');
    assert.equal(safeLinkRes.status, 200);
    assert.equal(safeLinkRes.body, 'SAFE_OK');

    // Missing file still returns 404.
    const missingRes = await httpGetRaw(port, '/does-not-exist.txt');
    assert.equal(missingRes.status, 404);

    // HEAD is allowed and returns empty body.
    const headRes = await httpGetRaw(port, '/ok.txt', 'HEAD');
    assert.equal(headRes.status, 200);
    assert.equal(headRes.body, '');

    // Disallowed HTTP methods return 405 with Allow: GET, HEAD and security headers.
    for (const method of ['POST', 'PUT', 'DELETE', 'TRACE', 'OPTIONS']) {
      const res = await httpGetRaw(port, '/ok.txt', method);
      assert.equal(res.status, 405, `method ${method}`);
      assert.equal(res.headers.allow, 'GET, HEAD', `Allow header for ${method}`);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', `nosniff for ${method}`);
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err: unknown) => (err ? reject(err) : resolve())),
    );
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('sanitizeQrSvgNode handles depth-5000 trees, obfuscated schemes, url() in fill/stroke, and mountSafeQrSvg accepts XML prolog', () => {
  const doc = makeFakeTargetDoc();

  // Build depth-5000 nested <g> tree inside <svg>.
  let deep: FakeNode = makeFakeElement('rect', { width: '1', height: '1', fill: '#000' });
  for (let i = 0; i < 5000; i += 1) {
    deep = makeFakeElement('g', {}, [deep]);
  }
  const deepSvg = makeFakeElement('svg', { viewBox: '0 0 21 21' }, [deep]);

  const sanitizedDeep = sanitizeQrSvgNode(deepSvg, doc) as unknown as FakeNode | null;
  assert.ok(sanitizedDeep);
  let depth = 0;
  let cur: FakeNode | undefined = sanitizedDeep;
  while (cur && cur.childNodes.length > 0) {
    cur = cur.childNodes[0];
    depth += 1;
  }
  assert.ok(depth <= 32, `expected bounded depth <= 32, got ${depth}`);

  // Strip obfuscated scheme and url(...) on fill/stroke.
  const obfuscated = makeFakeElement(
    'svg',
    { viewBox: '0 0 10 10' },
    [
      makeFakeElement('path', {
        d: '  java\tscript:alert(1)',
        fill: 'url(https://evil.example/leak.svg#p)',
        stroke: '  u\tr\nl(https://evil.example/s.svg#p)',
      }),
      makeFakeElement('rect', {
        fill: '#000',
        stroke: '#fff',
        width: '1',
        height: '1',
      }),
    ],
  );
  const sanitizedObf = sanitizeQrSvgNode(obfuscated, doc) as unknown as FakeNode | null;
  assert.ok(sanitizedObf);
  assert.equal(sanitizedObf.childNodes[0].getAttribute('d'), undefined);
  assert.equal(sanitizedObf.childNodes[0].getAttribute('fill'), undefined);
  assert.equal(sanitizedObf.childNodes[0].getAttribute('stroke'), undefined);
  assert.equal(sanitizedObf.childNodes[1].getAttribute('fill'), '#000');
  assert.equal(sanitizedObf.childNodes[1].getAttribute('stroke'), '#fff');

  // mountSafeQrSvg accepts XML prolog and case-insensitive <SVG>, rejects <parsererror>.
  const prevDomParser = (globalThis as Record<string, unknown>).DOMParser;
  try {
    (globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString(markup: string) {
        if (markup.includes('bad-xml')) {
          return {
            documentElement: makeFakeElement('svg'),
            querySelector: (sel: string) => (sel === 'parsererror' ? {} : null),
          };
        }
        return {
          documentElement: makeFakeElement('SVG', { viewBox: '0 0 21 21' }),
          querySelector: () => null,
        };
      }
    };

    const mounted: Array<unknown> = [];
    const container = {
      replaceChildren(...nodes: Array<unknown>) {
        mounted.length = 0;
        mounted.push(...nodes);
      },
    };

    assert.equal(
      mountSafeQrSvg(
        container,
        '<?xml version="1.0" encoding="UTF-8"?>\n<svg viewBox="0 0 21 21"></svg>',
        doc as unknown as Document,
      ),
      true,
    );
    assert.equal(mounted.length, 1);

    assert.equal(
      mountSafeQrSvg(container, '<SVG viewBox="0 0 21 21"></SVG>', doc as unknown as Document),
      true,
    );
    assert.equal(mounted.length, 1);

    assert.equal(
      mountSafeQrSvg(container, '<svg>bad-xml</svg>', doc as unknown as Document),
      false,
    );
    assert.equal(mounted.length, 0);
  } finally {
    if (prevDomParser === undefined) {
      delete (globalThis as Record<string, unknown>).DOMParser;
    } else {
      (globalThis as Record<string, unknown>).DOMParser = prevDomParser;
    }
  }
});

test('JamSessionBridge._syncOutboundAudioStream ABA race A1(1)->B(2)->A2(1) preserves A2', async () => {
  for (const mode of ['reject-a1', 'resolve-a1'] as const) {
    const calls: Array<{ target: number; d: ReturnType<typeof createDeferred> }> = [];
    const stoppedTargets: number[] = [];
    const errors: string[] = [];
    let muted = false;
    const mockStream = { id: 'local-audio' } as unknown as MediaStream;

    const mockConnector: JamConnectorLike = {
      setEventCallback() {},
      setRemoteAudioCallback() {},
      async createInvite() {
        return { peerId: 1, payload: 'JC1:TEST', qrSvg: '<svg></svg>' };
      },
      async completeHandshake() {},
      async acceptInvite() {
        return { payload: 'JA1:TEST', qrSvg: '<svg></svg>' };
      },
      play() {},
      pause() {},
      stop() {},
      setBpm() {},
      setAudioLatencyCompMs() {},
      setPeerPermissions() {},
      kickPeer() {},
      updatePeerProfile() {},
      setAudioRouting() {},
      getVersion: () => '0.1.0-test',
      getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
      setDefaultGuestPermissions() {},
      requestParamControl() {},
      respondParamControl() {},
      revokeParamControl() {},
      async startAudioStream(_stream, targetPeerId) {
        const d = createDeferred();
        calls.push({ target: targetPeerId ?? 0, d });
        return d.promise;
      },
      stopAudioStream(targetPeerId) {
        if (targetPeerId !== undefined) stoppedTargets.push(targetPeerId);
      },
      sendMidiNote() {},
      sendMidiCC() {},
      sendPattern() {},
      getClockReading() {
        return { isPlaying: false, beat: 0, phase: 0, bpm: 120, quantum: 4, effectiveHostTimeUs: 0 };
      },
      getClockState() {
        return {
          transport: { revision: 0, isPlaying: false, bpm: 120, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
          currentOffsetUs: 0,
          audioLatencyCompUs: 0,
        };
      },
      disconnect() {},
    };

    const controller = new JamConnectController();
    const bridge = new JamSessionBridge({
      appType: 'jam-test',
      defaultDisplayName: 'Tester',
      defaultBpm: 120,
      params: {},
      patternCodec: {
        schemaVersion: 'jam-test.v1',
        encode: () => new Uint8Array(0),
        decode: () => null,
      },
      controller,
      jamTabContainer: null,
      connectorFactory: {
        createHost: () => mockConnector,
        createGuest: () => mockConnector,
      },
      callbacks: {
        ensureAudioReady: async () => {},
        getMasterAudioTap: () => ({
          getAudioContext: () => null,
          getAudioStream: () => mockStream,
          getMixerSourceNode: () => null,
          setLocalSpeakerMuted: (m: boolean) => {
            muted = m;
          },
          isLocalSpeakerMuted: () => muted,
          dispose: () => {},
        }),
        getSwingPct: () => 0,
        onBpmChanged: () => {},
        onPlayingChanged: () => {},
        onStep: () => {},
        onDrawStep: () => {},
        getCurrentPatternState: () => ({ patterns: {}, swingPct: 0 }),
        applyRemotePatternState: () => {},
        applyRemoteParameter: () => {},
      },
    });
    bridge.jamTab.showError = (msg: string | null) => {
      if (msg) errors.push(msg);
    };

    await bridge.startHostSession('Host');
    controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 1 } });
    controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 2 } });
    controller.handleEvent({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 1 } });

    assert.deepEqual(
      calls.map((c) => c.target),
      [1, 2, 1],
    );

    const [a1, b, a2] = calls;
    if (mode === 'reject-a1') {
      a1.d.reject(new Error('stale A1 rejected'));
    } else {
      a1.d.resolve();
    }
    await new Promise((r) => setTimeout(r, 0));

    // Stale A1 must NOT stop peer 1 (owned by pending A2), emit error, or clear pending target.
    assert.deepEqual(stoppedTargets, [], `${mode}: A1 must not stop A2`);
    assert.deepEqual(errors, [], `${mode}: A1 error must be suppressed`);

    const priv = bridge as unknown as {
      _activeAudioStreamTarget: number | null;
      _pendingAudioStreamTarget: number | null;
    };
    assert.equal(priv._pendingAudioStreamTarget, 1, `${mode}: A2 still pending`);

    b.d.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(stoppedTargets, [2], `${mode}: stale B stopped`);

    a2.d.resolve();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(stoppedTargets, [2], `${mode}: A2 remains unstopped`);
    assert.equal(priv._activeAudioStreamTarget, 1, `${mode}: A2 active`);
    assert.equal(priv._pendingAudioStreamTarget, null, `${mode}: pending cleared`);
    assert.equal(muted, true, `${mode}: local speakers muted`);
    assert.deepEqual(errors, [], `${mode}: no errors`);

    bridge.dispose();
  }
});

test('BrowserQrScanner.stop() mid-getUserMedia stops late tracks and leaves isRunning false', async () => {
  const prevNavigator = (globalThis as Record<string, unknown>).navigator;
  let resolveGum!: (stream: MediaStream) => void;
  let stoppedTracks = 0;

  const mockStream = {
    getTracks: () => [
      {
        stop() {
          stoppedTracks += 1;
        },
      },
    ],
  } as unknown as MediaStream;

  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: () =>
            new Promise<MediaStream>((resolve) => {
              resolveGum = resolve;
            }),
        },
      },
    });

    const video = {
      srcObject: null as MediaStream | null,
      playsInline: false,
      readyState: 0,
      async play() {},
      pause() {},
    } as unknown as HTMLVideoElement;

    const scanner = new BrowserQrScanner(() => null);
    const startPromise = scanner.start(video, () => {});
    await new Promise((r) => setTimeout(r, 0));

    scanner.stop(video);
    resolveGum(mockStream);
    await startPromise;

    assert.equal(scanner.isRunning, false);
    assert.equal(video.srcObject, null);
    assert.equal(stoppedTracks, 1);
  } finally {
    if (prevNavigator === undefined) {
      delete (globalThis as Record<string, unknown>).navigator;
    } else {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prevNavigator,
      });
    }
  }
});

test('JamTabController._startScanner double-click prevents late s1 rejection from tearing down s2', async () => {
  const origStart = BrowserQrScanner.prototype.start;
  const origStop = BrowserQrScanner.prototype.stop;
  const d1 = createDeferred();
  const d2 = createDeferred();
  let callIdx = 0;
  let s2Stopped = false;
  const errors: string[] = [];

  try {
    BrowserQrScanner.prototype.start = async function () {
      callIdx += 1;
      if (callIdx === 1) {
        return d1.promise;
      }
      return d2.promise;
    };
    BrowserQrScanner.prototype.stop = function () {
      if (callIdx >= 2) {
        s2Stopped = true;
      }
    };

    const controller = new JamConnectController();
    const tab = new JamTabController({
      container: null,
      appType: 'jam-test',
      defaultDisplayName: 'Test',
      controller,
      callbacks: {
        onStartHost: async () => {},
        onStartGuest: async () => {},
        onDisplayNameChanged: () => {},
        onDisconnect: () => {},
        onLatencyCompChanged: () => {},
        onAssignMixer: () => {},
        onRequestParamControl: () => {},
        onRespondParamControl: () => {},
        onRevokeParamControl: () => {},
        getAudioMixerSource: () => null,
        getCurrentBpm: () => 120,
      },
    });
    tab.showError = (msg: string | null) => {
      if (msg) errors.push(msg);
    };

    const priv = tab as unknown as {
      _qrVideo: { hidden: boolean };
      _scanner: BrowserQrScanner | null;
      _startScanner: () => Promise<void>;
    };
    priv._qrVideo = { hidden: true };

    const p1 = priv._startScanner();
    const p2 = priv._startScanner();
    const s2Ref = priv._scanner;
    assert.ok(s2Ref);

    // Reset flag because starting s2 calls stop() on s1 while callIdx is already 2 if awaited after p2 starts.
    s2Stopped = false;

    d1.reject(new Error('late s1 failure'));
    await p1;

    assert.equal(priv._scanner, s2Ref);
    assert.equal(s2Stopped, false);
    assert.deepEqual(errors, []);

    d2.resolve();
    await p2;
    assert.equal(priv._scanner, s2Ref);
    tab.dispose();
  } finally {
    BrowserQrScanner.prototype.start = origStart;
    BrowserQrScanner.prototype.stop = origStop;
  }
});
