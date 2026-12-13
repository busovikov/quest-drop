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
async function harness(saved, command = {id: 7, action: 'seek', position: 10}, mock = false, secure = false) {
  const elements = new Map();
  let enterCount = 0, playCount = 0, loadCount = 0, redirected = false;
  let metadataAuto = true, rejectNextPlay = null;
  class Element extends EventTarget {
    hidden = true; textContent = ''; disabled = false; value = '';
    currentTime = 0; duration = 120; videoWidth = 5120; videoHeight = 2560;
    readyState = 4; paused = true; src = ''; volume = 1; muted = false; playbackRate = 1;
    attributes = new Map();
    children = [];
    classList = {active: new Set(), toggle(name, enabled) { if (enabled) this.active.add(name); else this.active.delete(name); }};
    load() {
      loadCount++; this.currentTime = 0; this.error = null; this.ended = false;
      this.readyState = 0;
      if (metadataAuto) queueMicrotask(() => { this.readyState = 4; this.dispatchEvent(new Event('loadedmetadata')); });
    }
    pause() { this.paused = true; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    toggleAttribute(name, enabled) { if (enabled) this.setAttribute(name, ''); else this.removeAttribute(name); }
    play() { this.paused = false; playCount++; return rejectNextPlay ? new Promise((_, reject) => { rejectNextPlay(reject); rejectNextPlay = null; }) : Promise.resolve(); }
    querySelector() { return {textContent: ''}; }
    append(child) { child.parent = this; this.children.push(child); }
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  }
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], new Element());
  elements.get('video').controls = /<video\b[^>]*\bcontrols\b/.test(html);
  elements.get('video').textTracks = new EventTarget();
  const controlTokens = new Set();
  elements.get('video').controlsList = {
    contains: token => controlTokens.has(token),
    toggle: (token, enabled) => enabled ? controlTokens.add(token) : controlTokens.delete(token)
  };
  const state = {device: {name: 'Test Quest', id: 'device'}, revision: 1,
    media: {id: 'movie', name: 'sample_180_sbs.mp4', url: '/video/test', projection: 'vr180', stereo: 'sbs'},
    secureURL: 'https://192.168.1.10:43212/', command};
  const document = new Element();
  document.getElementById = id => { assert.ok(elements.has(id), id); return elements.get(id); };
  document.querySelector = () => null;
  document.createElement = name => {
    assert.equal(name, 'track');
    return Object.assign(new Element(), {track: {mode: 'disabled'}});
  };
  document.visibilityState = 'visible';
  const data = new Map();
  const requests = [];
  if (saved) data.set('questdrop:web-update-state', JSON.stringify({...saved, savedAt: Date.now()}));
  const context = {document, navigator: {}, AbortController, URLSearchParams, performance: {now: () => Date.now()},
    location: {protocol: secure ? 'https:' : 'http:', search: mock ? '?mock=1' : '', assign() { redirected = true; }},
    sessionStorage: {getItem: k => data.get(k) ?? null, removeItem: k => data.delete(k), setItem: (k,v) => data.set(k,v)},
    setTimeout() { return 1; }, clearTimeout() {},
    fetch: async (url, options) => { requests.push(JSON.parse(options.body)); return {ok: true, json: async () => structuredClone(state)}; },
    QuestDropVR: {VRPlayer: class {
      session = null; pending = false;
      constructor(_video, onState) { this.onState = onState; }
      async availability() { return secure ? {supported: true} : {supported: false, reason: 'https'}; }
      setMedia(media) { this.media = media; }
      setSubtitleTrack(track) { this.subtitleTrack = track; }
      sampleVideoFrames() {} async enter() { enterCount++; } async end() {}
    }}};
  vm.createContext(context); vm.runInContext(hot, context); vm.runInContext(source, context);
  await tick();
  return {elements, video: elements.get('video'),
    state, requests, sync: async () => { await vm.runInContext('sync()', context); await tick(); },
    apply: async value => { context.nextState = structuredClone(value); vm.runInContext('applyState(nextState)', context); await tick(); },
    deferMetadata: () => { metadataAuto = false; },
    metadata: async () => { elements.get('video').readyState = 4; elements.get('video').dispatchEvent(new Event('loadedmetadata')); await tick(); },
    deferPlay: callback => { rejectNextPlay = callback; },
    sample: () => vm.runInContext('diagnostics.sample()', context),
    immersive: active => vm.runInContext(active
      ? "vr.session = {}; vr.active = true; vr.onState('active')"
      : "vr.session = null; vr.active = false; vr.onState('ended')", context),
    report: () => vm.runInContext('diagnostics.report()', context),
    vrMedia: () => vm.runInContext('vr.media', context),
    vrSubtitle: () => vm.runInContext('vr.subtitleTrack', context),
    updateDeferred: () => vm.runInContext('updater.busy()', context),
    counts: () => ({enterCount, playCount, loadCount, redirected})};
}
const saved = {deviceID: 'device', mediaID: 'movie', revision: 1, commandID: 7,
  position: 73.5, paused: true, volume: 0.4, muted: true, rate: 1.5};

test('VR180 SBS keeps native video controls over HTTP without redirecting to TLS', async () => {
  const t = await harness();
  assert.equal(t.video.src, '/video/test');
  assert.equal(t.video.controls, true);
  assert.equal(t.elements.has('fullscreen'), false);
  assert.equal(t.video.controlsList.contains('nofullscreen'), false);
  assert.equal(t.counts().enterCount, 0); assert.equal(t.counts().redirected, false);
  assert.equal(t.elements.get('enter-vr').hidden, true);
  assert.ok(!html.match(/<video[^>]*\bplaysinline\b/));
});

test('a spatial video on HTTPS offers WebXR in the header and restores native controls on exit', async () => {
  const t = await harness(undefined, undefined, false, true);
  const vrButton = t.elements.get('enter-vr');
  assert.match(html, /<header>\s*<button id="enter-vr"/);
  assert.equal(vrButton.attributes.get('aria-label'), 'Смотреть в VR');
  assert.equal(vrButton.hidden, false);
  assert.equal(vrButton.disabled, false);
  const originalLoads = t.counts().loadCount;
  assert.equal(t.video.controls, true);
  vrButton.dispatchEvent(new Event('click'));
  await tick();
  assert.equal(t.counts().enterCount, 1);
  t.immersive(true);
  assert.equal(vrButton.attributes.get('aria-label'), 'Выйти из VR');
  assert.equal(vrButton.attributes.has('data-active'), true);
  assert.equal(t.elements.get('video-shell').hidden, true);
  assert.equal(t.video.controls, false);
  assert.equal(t.video.src, '/video/test');
  t.immersive(false);
  assert.equal(t.elements.get('video-shell').hidden, false);
  assert.equal(t.video.controls, true);
  assert.equal(t.counts().loadCount, originalLoads);
  assert.equal(vrButton.attributes.has('data-active'), false);

  t.state.media = {...t.state.media, projection: 'flat', stereo: 'mono'};
  await t.sync();
  assert.equal(vrButton.hidden, true);
  assert.equal(t.video.controls, true);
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

test('a paused assignment uses the native video controls and hides the MKV retry action', async () => {
  const t = await harness(saved);
  assert.equal(t.video.controls, true);
  assert.equal(t.video.paused, true);
  assert.equal(t.elements.has('play'), false);
  assert.equal(t.elements.get('retry-mkv').hidden, true);
});

test('flat stereo offers 3D and uses the native subtitle selection in WebXR', async () => {
  const t = await harness(undefined, undefined, false, true);
  t.state.media = {...t.state.media, projection: 'flat', stereo: 'tb',
    subtitles: [{id: 'rus', url: '/subtitles/test/rus.vtt', label: 'Русский', language: 'ru'}]};
  await t.sync();
  assert.equal(t.elements.get('vr-mode').textContent, '3D');
  assert.equal(t.elements.get('enter-vr').attributes.get('aria-label'), 'Смотреть в 3D');
  assert.equal(t.elements.has('subtitle-choice'), false);
  const [subtitle] = t.video.children;
  assert.equal(subtitle.src, '/subtitles/test/rus.vtt');
  assert.equal(subtitle.kind, 'subtitles');
  subtitle.track.mode = 'showing';
  t.video.textTracks.dispatchEvent(new Event('change'));
  assert.equal(t.vrSubtitle(), subtitle.track);
  subtitle.track.mode = 'disabled';
  t.video.textTracks.dispatchEvent(new Event('change'));
  assert.equal(t.vrSubtitle(), null);
});

test('flat stereo leaves the browser fullscreen button available on the HTTPS page', async () => {
  const t = await harness(undefined, undefined, false, true);
  t.state.media = {...t.state.media, projection: 'flat', stereo: 'tb'};
  await t.sync();
  assert.equal(t.elements.has('stereo-fullscreen'), false);
  assert.equal(t.video.controls, true);
  assert.equal(t.video.controlsList.contains('nofullscreen'), false);
  assert.equal(t.counts().enterCount, 0);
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

test('local reports retain buffer and frame measurements without a diagnostics panel', async () => {
  const t = await harness();
  t.video.currentTime = 15;
  t.video.buffered = {length: 2, start: i => [10, 80][i], end: i => [23, 110][i]};
  t.video.getVideoPlaybackQuality = () => ({totalVideoFrames: 200, droppedVideoFrames: 12});
  t.sample();
  await t.sync();
  assert.equal(t.requests.at(-1).diagnostics.bufferSec, 8);
  assert.equal(t.requests.at(-1).diagnostics.droppedFrames, 12);
  assert.equal(t.requests.at(-1).diagnostics.totalFrames, 200);
  t.video.currentTime = 50;
  assert.equal(t.report().bufferSec, 0);
  t.video.getVideoPlaybackQuality = () => { throw new Error('not supported'); };
  assert.doesNotThrow(t.sample);
  await t.sync();
  assert.equal(t.requests.at(-1).diagnostics.droppedFrames, null);
  assert.equal(t.requests.at(-1).status, 'playing');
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
  const a = modern(t);
  a.media = {...a.media, projection: 'flat', stereo: 'mono'};
  await t.apply(a);
  t.video.currentTime = 55; t.video.pause(); const count = t.counts().loadCount;
  await t.apply(a);
  await t.apply({...a, media: {...a.media, projection: 'vr180', stereo: 'sbs'}});
  assert.equal(t.vrMedia().projection, 'vr180'); assert.equal(t.vrMedia().stereo, 'sbs');
  await t.apply({...a, media: {...a.media, projection: 'vr360', stereo: 'tb'}});
  assert.equal(t.counts().loadCount, count); assert.equal(t.video.currentTime, 55);
  assert.equal(t.video.paused, true);
  assert.equal(t.vrMedia().projection, 'vr360'); assert.equal(t.vrMedia().stereo, 'tb');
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
  assert.equal(t.elements.get('retry-mkv').hidden, true);
});
test('a server restart scopes commands even when revision and media ID collide', async () => {
  const t = await harness(null, {id: 0, action: 'none'});
  const a = modern(t); await t.apply(a); t.video.currentTime = 77;
  await t.apply({...a, sessionID: 'boot-2', resumeAt: 25,
    playback: {...a.playback, paused: true}});
  assert.equal(t.video.currentTime, 25); assert.equal(t.video.paused, true);
});
