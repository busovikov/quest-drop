const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../Sources/QuestDropCore/Web/app.js'), 'utf8').split('/* Receiver startup. */')[0];
const vrSource = fs.readFileSync(path.join(__dirname, '../Sources/QuestDropCore/Web/vr.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function startPlayback(start, environment = {}, responseStatus = () => 200, delayPart = () => null) {
  const requested = [], appended = [];
  class SourceBuffer extends EventTarget {
    appendBuffer() {
      appended.push(this.timestampOffset);
      queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
    }
    remove() { queueMicrotask(() => this.dispatchEvent(new Event('updateend'))); }
  }
  class MediaSource extends EventTarget {
    static isTypeSupported() { return true; }
    readyState = 'open';
    addSourceBuffer() { return new SourceBuffer(); }
  }
  const context = {...environment, MediaSource, AbortController, URL: {createObjectURL: () => 'blob:mock', revokeObjectURL() {}},
    fetch: async url => {
      const part = Number(url.split('/').at(-1));
      requested.push(part);
      const status = responseStatus(part);
      return {status, ok: status === 200, arrayBuffer: async () => {
        await delayPart(part);
        return new ArrayBuffer(1);
      }};
    }};
  const MKVPlayback = vm.runInNewContext(source + '\nMKVPlayback', context);
  const video = Object.assign(new EventTarget(), {currentTime: 0, paused: false, seeking: false,
    readyState: 4, videoWidth: 1920, videoHeight: 1080, playbackRate: 1,
    async play() { this.paused = false; this.dispatchEvent(new Event('play')); },
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }});
  const playback = new MKVPlayback(video, {url: '/mkv/test/', duration: 60, type: 'video/mp4',
    segmentSeconds: 4, segmentCount: 15}, start, assert.fail);
  playback.source.dispatchEvent(new Event('sourceopen'));
  await tick();
  return {context, video, playback, requested, appended, advanceTo: async time => {
    video.currentTime = time;
    video.dispatchEvent(new Event('timeupdate'));
    await tick();
  }};
}

test('MKV prefetch follows playback without requiring a seek from zero', async () => {
  const t = await startPlayback(0);
  assert.deepEqual(t.requested, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(t.appended, [0, 4, 8]);
  await t.advanceTo(4.2);
  await t.advanceTo(8.2);
  await t.advanceTo(12.2);
  assert.deepEqual(t.requested, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(t.appended, [0, 4, 8, 12, 16, 20]);
});

test('ready fragments continue reaching the decoder while a later download is stalled', async () => {
  let resumeDownload;
  const delayed = new Promise(resolve => { resumeDownload = resolve; });
  const t = await startPlayback(0, {}, undefined, part => part === 6 ? delayed : null);
  await t.advanceTo(4.2);
  await t.advanceTo(8.2);
  await t.advanceTo(12.2);
  assert.equal(t.playback.request.index, 6);
  assert.deepEqual(t.appended, [0, 4, 8, 12, 16, 20]);
  await t.advanceTo(16.2);
  resumeDownload();
  await tick();
  assert.deepEqual(t.appended, [0, 4, 8, 12, 16, 20, 24]);
  assert.deepEqual(Array.from(t.playback.prefetched.keys()), [7, 8, 9]);
});

test('seeking past the reserve cancels a slow download and discards old fragments', async () => {
  let resumeDownload;
  const delayed = new Promise(resolve => { resumeDownload = resolve; });
  const t = await startPlayback(0, {}, undefined, part => part === 6 ? delayed : null);
  await t.advanceTo(4.2);
  const old = t.playback.request;
  t.video.currentTime = 40.2;
  t.video.dispatchEvent(new Event('seeking'));
  await tick();
  assert.equal(old.controller.signal.aborted, true);
  assert.deepEqual(t.appended.slice(-3), [40, 44, 48]);
  resumeDownload();
  await tick();
  assert.deepEqual(Array.from(t.playback.prefetched.keys()), [13, 14]);
});

test('an applied startup seek releases the prefetch position without a native seeking event', async () => {
  const t = await startPlayback(18);
  assert.deepEqual(t.requested, [4, 5, 6, 7, 8, 9]);
  t.video.currentTime = 18;
  t.playback.followCurrentTime();
  await t.advanceTo(20.2);
  assert.deepEqual(t.requested, [4, 5, 6, 7, 8, 9, 10]);
});

test('a temporary segment failure is retried before stopping either playback mode', async () => {
  let attempts = 0;
  const t = await startPlayback(0, {setTimeout: queueMicrotask}, part => part === 1 && attempts++ === 0 ? 503 : 200);
  assert.deepEqual(t.requested, [0, 1, 1, 2, 3, 4, 5]);
  assert.deepEqual(t.appended, [0, 4, 8]);
});

test('a failed early prefetch is retried when its fragment enters the decoder window', async () => {
  let attempts = 0;
  const t = await startPlayback(0, {setTimeout: queueMicrotask}, part => part === 4 && attempts++ < 4 ? 503 : 200);
  assert.deepEqual(t.requested, [0, 1, 2, 3, 4, 4, 4, 4]);
  await t.advanceTo(4.2);
  assert.deepEqual(t.appended, [0, 4, 8, 12]);
  assert.equal(attempts, 4);
  await t.advanceTo(8.2);
  assert.deepEqual(t.appended, [0, 4, 8, 12, 16]);
  assert.equal(attempts, 5);
});

test('normal playback and WebXR keep filling the same MKV buffer across mode changes', async () => {
  const session = Object.assign(new EventTarget(), {
    async requestReferenceSpace() { return {}; },
    updateRenderState({layers}) { this.layers = layers; },
    requestAnimationFrame(draw) { this.draw = () => draw(0, {session: this, getViewerPose: () => null}); return 1; },
    cancelAnimationFrame() {},
    async end() { this.dispatchEvent(new Event('end')); }
  });
  const t = await startPlayback(0, {
    isSecureContext: true, navigator: {xr: {requestSession: async () => session}}, setTimeout, clearTimeout,
    XRMediaBinding: class { createQuadLayer(video) { return {video}; } },
    XRRigidTransform: class {}
  });
  vm.runInContext(vrSource, t.context);
  const vr = new t.context.QuestDropVR.VRPlayer(t.video, () => {});
  vr.setMedia({id: 'test', projection: 'flat', stereo: 'tb'});
  await t.advanceTo(4.2);
  await vr.enter();
  session.draw();
  assert.equal(vr.active, true);
  assert.equal(session.layers[0].video, t.video);
  await t.advanceTo(8.2);
  await t.advanceTo(12.2);
  assert.deepEqual(t.requested, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  await vr.end();
  assert.equal(t.video.currentTime, 12.2);
  assert.equal(t.video.paused, true);
  assert.equal(t.video.src, 'blob:mock');
  await t.video.play();
  await t.advanceTo(16.2);
  assert.deepEqual(t.requested, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});
