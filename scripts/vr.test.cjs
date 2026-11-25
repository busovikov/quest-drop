const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../Sources/QuestDropCore/Web/vr.js'), 'utf8');

class Video extends EventTarget {
  videoWidth = 5120; videoHeight = 2560; paused = true;
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}
class Session extends EventTarget {
  updates = []; frames = []; ended = false;
  async requestReferenceSpace() { return {kind: 'local'}; }
  updateRenderState(state) { this.updates.push(state); }
  requestAnimationFrame(callback) { this.frames.push(callback); }
  async end() { this.ended = true; this.dispatchEvent(new Event('end')); }
  draw(yaw = 0) {
    const callback = this.frames.shift();
    assert.ok(callback);
    callback(0, {session: this, getViewerPose() {
      const matrix = new Float32Array(16); matrix[0] = matrix[5] = matrix[15] = 1;
      matrix[8] = Math.sin(yaw); matrix[10] = Math.cos(yaw);
      return {transform: {matrix, position: {x: 1, y: 1.6, z: 2}}};
    }});
  }
}
function setup() {
  const session = new Session(), calls = [], states = [], requests = [];
  const environment = {isSecureContext: true, navigator: {xr: {
    async isSessionSupported(mode) { assert.equal(mode, 'immersive-vr'); return true; },
    requestSession(mode, options) { requests.push({mode, options}); return Promise.resolve(session); }
  }}, XRMediaBinding: class {
    constructor(received) { assert.equal(received, session); }
    createEquirectLayer(video, options) { const layer = {type: 'equirect', video, options}; calls.push(layer); return layer; }
    createQuadLayer(video, options) { const layer = {type: 'quad', video, options}; calls.push(layer); return layer; }
  }, XRRigidTransform: class { constructor(position, orientation) { this.position = position; this.orientation = orientation; } }};
  vm.createContext(environment); vm.runInContext(source, environment);
  const video = new Video();
  const player = new environment.QuestDropVR.VRPlayer(video, (...state) => states.push(state));
  return {session, video, player, calls, states, requests, environment, describe: environment.QuestDropVR.layerDescription};
}

test('VR180 SBS sends separate eyes and a half sphere to the native compositor', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  assert.equal(t.requests[0].mode, 'immersive-vr');
  assert.deepEqual(Array.from(t.requests[0].options.requiredFeatures), ['local', 'layers']);
  const layer = t.calls[0];
  assert.equal(layer.type, 'equirect'); assert.equal(layer.options.layout, 'stereo-left-right');
  assert.equal(layer.options.centralHorizontalAngle, Math.PI);
  assert.equal(layer.options.upperVerticalAngle, Math.PI / 2);
  assert.equal(layer.options.lowerVerticalAngle, -Math.PI / 2);
  assert.equal(t.session.updates.at(-1).layers[0], layer);
  assert.equal(t.video.paused, false);
});

test('VR360 top-bottom uses full sphere and correct eye order', () => {
  const d = setup().describe({projection: 'vr360', stereo: 'tb'}, 3840, 3840);
  assert.equal(d.options.centralHorizontalAngle, 2 * Math.PI);
  assert.equal(d.options.layout, 'stereo-top-bottom');
});

test('flat SBS and top-bottom compute dimensions per eye', () => {
  const describe = setup().describe;
  const sbs = describe({projection: 'flat', stereo: 'sbs'}, 3840, 1080);
  const tb = describe({projection: 'flat', stereo: 'tb'}, 1920, 2160);
  assert.equal(sbs.type, 'quad'); assert.equal(tb.type, 'quad');
  assert.equal(sbs.options.height, 1.8); assert.equal(tb.options.height, 1.8);
});

test('mono layout duplicates one image instead of cropping it per eye', () => {
  assert.equal(setup().describe({projection: 'vr180', stereo: 'mono'}, 2000, 2000).options.layout, 'mono');
});

test('switching projection while immersive replaces the compositor layer', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.player.setMedia({projection: 'vr360', stereo: 'tb'});
  assert.equal(t.session.updates.at(-1).layers.length, 0);
  t.session.draw();
  assert.equal(t.calls.at(-1).options.layout, 'stereo-top-bottom');
  assert.equal(t.calls.at(-1).options.centralHorizontalAngle, 2 * Math.PI);
});

test('controller trigger toggles playback; grip recenters the sphere', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.session.dispatchEvent(new Event('select')); assert.equal(t.video.paused, true);
  t.session.dispatchEvent(new Event('select')); assert.equal(t.video.paused, false);
  t.session.dispatchEvent(new Event('squeeze')); t.session.draw(Math.PI / 2);
  const q = t.calls.at(-1).options.transform.orientation;
  assert.ok(Math.abs(q.y - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(q.w - Math.SQRT1_2) < 1e-6);
});

test('stop exits VR and releases the session', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.player.setMedia(null); await new Promise(resolve => setImmediate(resolve));
  assert.equal(t.session.ended, true); assert.equal(t.player.session, null); assert.equal(t.player.layer, null);
});

test('stopping during a pending permission prompt cannot enter a stale video', async () => {
  const t = setup(); let grant;
  t.environment.navigator.xr.requestSession = () => new Promise(resolve => { grant = resolve; });
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  const entering = t.player.enter(); t.player.setMedia(null); grant(t.session); await entering;
  assert.equal(t.session.ended, true); assert.equal(t.player.session, null); assert.equal(t.calls.length, 0);
});

test('HTTP LAN cannot silently fall back to a flat fullscreen pretending to be VR', async () => {
  const t = setup(); t.environment.isSecureContext = false;
  assert.equal((await t.player.availability()).reason, 'https');
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await assert.rejects(t.player.enter(), /HTTPS/); assert.equal(t.requests.length, 0);
});

test('permission denial is reported and allows a later retry', async () => {
  const t = setup();
  t.environment.navigator.xr.requestSession = () => Promise.reject(Object.assign(new Error('denied'), {name: 'NotAllowedError'}));
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await assert.rejects(t.player.enter(), /не разрешил/);
  assert.equal(t.player.pending, false); assert.equal(t.player.session, null);
});
