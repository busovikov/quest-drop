const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const web = path.join(__dirname, '../Sources/QuestDropCore/Web');
const source = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const hot = fs.readFileSync(path.join(web, 'hot.js'), 'utf8');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function harness(saved, command = {id: 7, action: 'seek', position: 10}, mock = false) {
  const elements = new Map();
  let fullscreenCount = 0, enterCount = 0, playCount = 0, loadCount = 0, redirected = false;
  let metadataAuto = true, rejectNextPlay = null;
  class Element extends EventTarget {
    hidden = true; textContent = ''; disabled = false; value = '';
    currentTime = 0; duration = 120; videoWidth = 5120; videoHeight = 2560;
    readyState = 4; paused = true; src = ''; volume = 1; muted = false; playbackRate = 1;
    classList = {toggle() {}};
    load() {
      loadCount++; this.currentTime = 0; this.error = null; this.ended = false;
      this.readyState = 0;
      if (metadataAuto) queueMicrotask(() => { this.readyState = 4; this.dispatchEvent(new Event('loadedmetadata')); });
    }
    pause() { this.paused = true; } removeAttribute() {}
    play() { this.paused = false; playCount++; return rejectNextPlay ? new Promise((_, reject) => { rejectNextPlay(reject); rejectNextPlay = null; }) : Promise.resolve(); }
    requestFullscreen() { fullscreenCount++; return Promise.resolve(); }
    querySelector() { return {textContent: ''}; }
  }
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new Element());
  const state = {device: {name: 'Test Quest', id: 'device'}, revision: 1,
    media: {id: 'movie', name: 'sample_180_sbs.mp4', url: '/video/test', projection: 'vr180', stereo: 'sbs'},
    secureURL: 'https://192.168.1.10:43212/', command};
  const document = new Element();
  document.getElementById = id => { assert.ok(elements.has(id), id); return elements.get(id); };
  document.querySelector = () => null;
  document.visibilityState = 'visible';
  const data = new Map();
  const requests = [];
  if (saved) data.set('questdrop:web-update-state', JSON.stringify({...saved, savedAt: Date.now()}));
  const context = {document, navigator: {}, AbortController, URLSearchParams, performance: {now: () => Date.now()},
    location: {protocol: 'http:', search: mock ? '?mock=1' : '', assign() { redirected = true; }},
    sessionStorage: {getItem: k => data.get(k) ?? null, removeItem: k => data.delete(k), setItem: (k,v) => data.set(k,v)},
    setTimeout() { return 1; }, clearTimeout() {},
    fetch: async (url, options) => { requests.push(JSON.parse(options.body)); return {ok: true, json: async () => structuredClone(state)}; },
    QuestDropVR: {VRPlayer: class {
      session = null; pending = false;
      async availability() { return {supported: false, reason: 'https'}; }
      setMedia() {} async enter() { enterCount++; } async end() {}
    }}};
  vm.createContext(context); vm.runInContext(hot, context); vm.runInContext(source, context);
  await tick();
  return {elements, video: elements.get('video'),
    state, requests, sync: async () => { await vm.runInContext('sync()', context); await tick(); },
    apply: async value => { context.nextState = structuredClone(value); vm.runInContext('applyState(nextState)', context); await tick(); },
    deferMetadata: () => { metadataAuto = false; },
    metadata: async () => { elements.get('video').readyState = 4; elements.get('video').dispatchEvent(new Event('loadedmetadata')); await tick(); },
    deferPlay: callback => { rejectNextPlay = callback; },
    refreshStats: () => vm.runInContext('updatePlaybackStats()', context),
    report: () => vm.runInContext('diagnostics.report()', context),
    updateDeferred: () => vm.runInContext('updater.busy()', context),
    counts: () => ({fullscreenCount, enterCount, playCount, loadCount, redirected})};
}
const saved = {deviceID: 'device', mediaID: 'movie', revision: 1, commandID: 7,
  position: 73.5, paused: true, volume: 0.4, muted: true, rate: 1.5};

test('VR180 SBS still opens native fullscreen over HTTP and never redirects to TLS', async () => {
  const t = await harness();
  assert.equal(t.video.src, '/video/test');
  t.elements.get('fullscreen').dispatchEvent(new Event('click')); await tick();
  assert.equal(t.counts().fullscreenCount, 1);
  assert.equal(t.counts().enterCount, 0); assert.equal(t.counts().redirected, false);
  assert.equal(t.elements.get('enter-vr').disabled, true);
  assert.ok(!html.match(/<video[^>]*\bplaysinline\b/));
});

test('hot replacement restores position and pause without replaying an old seek command', async () => {
  const t = await harness(saved);
  assert.equal(t.video.currentTime, 73.5); assert.equal(t.video.paused, true);
  assert.equal(t.counts().playCount, 0); assert.equal(t.video.volume, 0.4);
  assert.equal(t.video.muted, true); assert.equal(t.video.playbackRate, 1.5);
});

test('playing video resumes after replacement', async () => {
  const t = await harness({...saved, paused: false});
  assert.equal(t.video.currentTime, 73.5); assert.equal(t.video.paused, false);
});

test('a newer command from Mac overrides the restored page state', async () => {
  const t = await harness(saved, {id: 8, action: 'play'});
  assert.equal(t.video.paused, false);
});

test('a new seek from Mac takes precedence over the saved position', async () => {
  const t = await harness(saved, {id: 8, action: 'seek', position: 88});
  assert.equal(t.video.currentTime, 88);
});

test('state from a different video cannot seek or pause a newly sent file', async () => {
  const t = await harness({...saved, mediaID: 'old-movie'}, {id: 0, action: 'none'});
  assert.equal(t.video.currentTime, 0); assert.equal(t.video.paused, false);
});

test('buffer display counts playable seconds, excluding disconnected future ranges', async () => {
  const t = await harness();
  t.video.currentTime = 15;
  t.video.buffered = {length: 2, start: i => [10, 80][i], end: i => [23, 110][i]};
  t.refreshStats();
  assert.equal(t.elements.get('buffer-state').textContent, 'Буфер: 8.0 с вперёд');
  t.video.currentTime = 50; t.refreshStats();
  assert.equal(t.elements.get('buffer-state').textContent, 'Буфер: 0.0 с вперёд');
});

test('waiting remembers the depleted buffer after playback recovers; seeking does not overwrite it', async () => {
  const t = await harness();
  t.video.dispatchEvent(new Event('waiting'));
  assert.equal(t.elements.get('playback-diagnostic').hidden, true);
  t.video.dispatchEvent(new Event('playing'));
  t.video.buffered = {length: 1, start: () => 0, end: () => 10.2};
  t.video.currentTime = 10;
  t.video.dispatchEvent(new Event('waiting'));
  t.video.buffered = {length: 1, start: () => 0, end: () => 40};
  t.video.dispatchEvent(new Event('playing'));
  assert.match(t.elements.get('buffer-state').textContent, /30.0/);
  assert.match(t.elements.get('playback-diagnostic').textContent, /0.2 с/);
  t.video.seeking = true; t.video.dispatchEvent(new Event('waiting'));
  assert.match(t.elements.get('playback-diagnostic').textContent, /0.2 с/);
});

test('frame counts are reported when supported and optional on older players', async () => {
  const t = await harness();
  t.video.getVideoPlaybackQuality = () => ({totalVideoFrames: 200, droppedVideoFrames: 12});
  t.refreshStats();
  assert.equal(t.elements.get('frame-state').textContent, 'Пропуски кадров: 12 / 200');
  t.video.getVideoPlaybackQuality = () => { throw new Error('not supported'); };
  assert.doesNotThrow(t.refreshStats);
  assert.equal(t.elements.get('frame-state').textContent, '');
});

test('hot updates cannot interrupt inline playback or buffering but can apply while paused', async () => {
  const t = await harness();
  assert.equal(t.video.paused, false);
  assert.equal(t.updateDeferred(), true);
  t.video.dispatchEvent(new Event('waiting'));
  assert.equal(t.updateDeferred(), true);
  t.video.pause();
  assert.equal(t.updateDeferred(), false);
  assert.match(html, /<video[^>]*preload="auto"/);
});

test('mock receiver never loads or decodes video and ignores remote transport commands', async () => {
  const t = await harness(null, {id: 1, action: 'play'}, true);
  assert.equal(t.video.src, ''); assert.equal(t.counts().playCount, 0);
  assert.equal(t.elements.get('video-shell').hidden, true);
  assert.equal(t.report().mock, true); assert.equal(t.video.currentTime, 0);
  assert.equal(t.elements.get('mock-receiver').href, '/');
});

function modern(t, overrides = {}) {
  return {...structuredClone(t.state), sessionID: 'boot-1', resumeAt: 0,
    command: {id: 10, action: 'none'},
    playback: {baseCommandID: 10, transportID: 10, paused: false, seek: null}, ...overrides};
}
test('switching A → B drops old deferred seeks; queued old events cannot corrupt B status', async () => {
  const t = await harness(null, {id: 0, action: 'none'});
  t.deferMetadata();
  const a = modern(t); await t.apply(a);
  await t.apply({...a, command: {id: 11, action: 'seek'},
    playback: {...a.playback, seek: {id: 11, position: 90}}});
  const b = {...a, revision: 2, media: {...a.media, id: 'movie-b', url: '/video/b'},
    command: {id: 11, action: 'none'}, playback: {...a.playback, baseCommandID: 11, transportID: 11}};
  await t.apply(b);
  for (const event of ['pause', 'ended', 'waiting', 'error']) t.video.dispatchEvent(new Event(event));
  assert.equal(t.elements.get('playback-state').textContent, 'Загрузка…');
  await t.metadata();
  assert.equal(t.video.currentTime, 0); assert.equal(t.video.paused, false);
  t.video.dispatchEvent(new Event('pause'));
  assert.equal(t.elements.get('playback-state').textContent, 'Воспроизводится');
});
test('latest metadata-delayed seek wins; pause and seek survive the same poll', async () => {
  const t = await harness(null, {id: 0, action: 'none'});
  t.deferMetadata(); const a = modern(t); await t.apply(a);
  await t.apply({...a, command: {id: 12, action: 'pause'},
    playback: {...a.playback, transportID: 12, paused: true, seek: {id: 11, position: 40}}});
  await t.apply({...a, command: {id: 13, action: 'seek'},
    playback: {...a.playback, transportID: 12, paused: true, seek: {id: 13, position: 80}}});
  await t.metadata();
  assert.equal(t.video.currentTime, 80); assert.equal(t.video.paused, true);
  Object.assign(t.state, {...a, command: {id: 13, action: 'seek'},
    playback: {...a.playback, transportID: 12, paused: true, seek: {id: 13, position: 80}}});
  await t.sync();
  assert.equal(t.requests.at(-1).seekAppliedID, 13);
  assert.equal(t.requests.at(-1).status, 'paused');
  assert.equal(t.requests.at(-1).mediaID, 'movie');
  assert.equal(t.requests.at(-1).sessionID, 'boot-1');
});
test('repeated send and format change retain position, pause and loaded source', async () => {
  const t = await harness(null, {id: 0, action: 'none'});
  const a = modern(t); await t.apply(a);
  t.video.currentTime = 55; t.video.pause(); const count = t.counts().loadCount;
  await t.apply(a);
  await t.apply({...a, media: {...a.media, projection: 'vr360', stereo: 'tb'}});
  assert.equal(t.counts().loadCount, count); assert.equal(t.video.currentTime, 55);
  assert.equal(t.video.paused, true); assert.match(t.elements.get('format').textContent, /360°/);
});
test('a late failed Play cannot overwrite a newer Pause command', async () => {
  const t = await harness(null, {id: 0, action: 'none'});
  const a = modern(t); await t.apply(a);
  let reject; t.deferPlay(callback => { reject = callback; });
  await t.apply({...a, command: {id: 11, action: 'play'}, playback: {...a.playback, transportID: 11}});
  await t.apply({...a, command: {id: 12, action: 'pause'}, playback: {...a.playback, transportID: 12, paused: true}});
  reject(Object.assign(new Error('old failure'), {name: 'NotAllowedError'})); await tick();
  assert.equal(t.video.paused, true);
  assert.equal(t.elements.get('playback-state').textContent, 'Пауза');
  assert.equal(t.elements.get('play-prompt').hidden, true);
});
test('a server restart scopes commands even when revision and media ID collide', async () => {
  const t = await harness(null, {id: 0, action: 'none'});
  const a = modern(t); await t.apply(a); t.video.currentTime = 77;
  await t.apply({...a, sessionID: 'boot-2', resumeAt: 25,
    playback: {...a.playback, paused: true}});
  assert.equal(t.video.currentTime, 25); assert.equal(t.video.paused, true);
});
