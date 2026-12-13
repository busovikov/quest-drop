const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../Sources/QuestDropCore/Web/vr.js'), 'utf8');

class Video extends EventTarget {
  videoWidth = 5120; videoHeight = 2560; readyState = 4; paused = true; currentTime = 0; playbackRate = 1;
  duration = 200; volume = 1; muted = false;
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

function referenceSpace(kind, parent, originOffset) {
  return Object.assign(new EventTarget(), {kind, parent, originOffset,
    getOffsetReferenceSpace(transform) { return referenceSpace(kind, this, transform); }});
}

function eyeMatrix(x = 0, z = 0) {
  return Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1);
}

class RigidTransform {
  constructor(position, orientation = {x: 0, y: 0, z: 0, w: 1}) {
    this.position = position;
    this.orientation = orientation;
    const {x, y, z, w} = orientation;
    this.matrix = Float64Array.of(
      1 - 2 * (y*y + z*z), 2 * (x*y + z*w), 2 * (x*z - y*w), 0,
      2 * (x*y - z*w), 1 - 2 * (x*x + z*z), 2 * (y*z + x*w), 0,
      2 * (x*z + y*w), 2 * (y*z - x*w), 1 - 2 * (x*x + y*y), 0,
      position.x, position.y, position.z, 1);
  }
}

function fromLocal({matrix: m}, x, y, z) {
  return {x: m[12] + x*m[0] + y*m[4] + z*m[8], y: m[13] + x*m[1] + y*m[5] + z*m[9],
    z: m[14] + x*m[2] + y*m[6] + z*m[10]};
}

function toLocal({position, matrix: m}, p, direction = false) {
  const x = p.x - (direction ? 0 : position.x), y = p.y - (direction ? 0 : position.y), z = p.z - (direction ? 0 : position.z);
  return {x: x*m[0] + y*m[1] + z*m[2], y: x*m[4] + y*m[5] + z*m[6], z: x*m[8] + y*m[9] + z*m[10]};
}

class Session extends EventTarget {
  updates = []; frames = new Map(); nextFrame = 0; ended = false;
  visibilityState = 'visible'; inputSources = []; spaces = new Map(); maxRenderLayers = 4;
  async requestReferenceSpace(kind) {
    const space = referenceSpace(kind);
    this.spaces.set(kind, space);
    return space;
  }
  updateRenderState(state) {
    if (state.layers.length > (this.maxRenderLayers ?? 16)) throw new DOMException('Too many layers', 'NotSupportedError');
    this.updates.push(state);
  }
  requestAnimationFrame(callback) { const id = ++this.nextFrame; this.frames.set(id, callback); return id; }
  cancelAnimationFrame(id) { this.frames.delete(id); }
  async end() { this.ended = true; this.dispatchEvent(new Event('end')); }
  getInputPose(space) {
    const pose = this.controllerPose;
    if (!this.inputPoseInBaseSpace || !pose || !space.originOffset) return pose;
    const {matrix: m, position} = pose.transform;
    const axis = toLocal(space.originOffset, {x: m[8], y: m[9], z: m[10]}, true);
    const matrix = eyeMatrix();
    matrix.set([axis.x, axis.y, axis.z], 8);
    return {transform: {matrix, position: toLocal(space.originOffset, position)}};
  }
  draw(yaw = 0, time = 0, pitch = 0) {
    assert.ok(this.updates.at(-1)?.layers?.length, 'XR cannot draw without a layer');
    this.renderState = this.updates.at(-1);
    const [id, callback] = this.frames.entries().next().value;
    assert.ok(callback);
    this.frames.delete(id);
    callback(time, {session: this, getPose: (_source, space) => this.getInputPose(space), getViewerPose() {
      const matrix = new Float32Array(16); matrix[0] = matrix[5] = matrix[15] = 1;
      matrix[8] = Math.sin(yaw) * Math.cos(pitch); matrix[9] = -Math.sin(pitch); matrix[10] = Math.cos(yaw) * Math.cos(pitch);
      const views = [-0.032, 0.032].map((x, i) => ({eye: i === 0 ? 'left' : 'right',
        transform: {inverse: {matrix: eyeMatrix(x)}}, projectionMatrix: eyeMatrix()}));
      return {transform: {matrix, position: {x: 1, y: 1.6, z: 2}}, views};
    }});
  }
}
function setup() {
  const session = new Session(), calls = [], states = [], requests = [], timers = new Map();
  let nextTimer = 0;
  const environment = {isSecureContext: true, navigator: {xr: {
    async isSessionSupported(mode) { assert.equal(mode, 'immersive-vr'); return true; },
    requestSession(mode, options) { requests.push({mode, options}); return Promise.resolve(session); }
  }}, setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
  clearTimeout(id) { timers.delete(id); }, Path2D: class {}, XRMediaBinding: class {
    constructor(received) { assert.equal(received, session); }
    createEquirectLayer(video, options) {
      const layer = {type: 'equirect', video, options, transform: options.transform, destroy() { this.destroyed = true; }};
      calls.push(layer); return layer;
    }
    createQuadLayer(video, options) {
      const layer = {type: 'quad', video, options, transform: options.transform, destroy() { this.destroyed = true; }};
      calls.push(layer); return layer;
    }
  }, XRRigidTransform: RigidTransform};
  vm.createContext(environment); vm.runInContext(source, environment);
  const video = new Video();
  const player = new environment.QuestDropVR.VRPlayer(video, (...state) => states.push(state));
  return {session, video, player, calls, states, requests, timers, environment, describe: environment.QuestDropVR.layerDescription};
}

function mockOverlay(t, {spatialPointer = false, projectionScene = false} = {}) {
  const drawn = [], menuDrawn = [], boxes = [], menuBoxes = [], quads = [], uploads = [], beamCanvases = [], pointerLayers = [], translations = [];
  const pointerVertices = [];
  const movieUploads = [];
  const gl = {NO_ERROR: 0, FRAMEBUFFER_COMPLETE: 1, pixelStorei() {}, bindTexture() {}, texParameteri() {},
    texImage2D(...args) { if (args.at(-1) === t.video) movieUploads.push(t.video.currentTime); },
    createTexture: () => ({}), createFramebuffer: () => ({}), bindFramebuffer() {}, framebufferTexture2D() {},
    checkFramebufferStatus: () => 1, getError: () => 0, deleteTexture() {}, deleteFramebuffer() {}, copyTexSubImage2D() {},
    texSubImage2D(...args) {
      if (args.at(-1) === t.video) movieUploads.push(t.video.currentTime);
      else uploads.push(args.at(-1).width);
    }};
  const sceneLayer = {};
  if (projectionScene) Object.assign(gl, {
    createProgram: () => ({}), createBuffer: () => ({}), createShader: () => ({}), shaderSource() {}, compileShader() {},
    getShaderParameter: () => true, attachShader() {}, deleteShader() {}, linkProgram() {}, getProgramParameter: () => true,
    getAttribLocation: (_program, name) => name === 'point' ? 0 : 1, viewport() {}, useProgram() {}, bindBuffer() {},
    bufferData(_target, vertices) { pointerVertices.push(vertices); }, enableVertexAttribArray() {}, vertexAttribPointer() {},
    enable() {}, blendFunc() {}, drawArrays() {}, disable() {}, disableVertexAttribArray() {}, deleteProgram() {}, deleteBuffer() {},
    getUniformLocation: () => ({}), uniformMatrix4fv() {}, uniform1i() {}, activeTexture() {}, clearColor() {}, scissor() {}, clear() {}
  });
  const context = labels => ({setTransform() {}, save() {}, scale() {}, restore() {},
    translate(x, y) { if (labels === drawn) translations.push({x, y}); },
    clearRect() { labels.length = 0; if (labels === drawn) { boxes.length = 0; translations.length = 0; } else menuBoxes.length = 0; },
    beginPath() {}, fill() {}, fillRect() {},
    moveTo() {}, lineTo() {}, stroke() {}, ellipse() {},
    roundRect(...box) { if (labels === drawn) boxes.push([...box, this.fillStyle]); else menuBoxes.push([...box, this.fillStyle]); },
    measureText(text) { return {width: Array.from(text).length * Number(this.font?.match(/(\d+)px/)?.[1] ?? 20) * 0.52}; },
    fillText: text => labels.push(text)});
  const contexts = [context(drawn), context(menuDrawn)];
  t.environment.document = {createElement: () => ({getContext(kind) {
    if (kind === 'webgl') return gl;
    if (this.height !== 32) return contexts.shift();
    if (!spatialPointer) return null;
    const beam = context([]);
    beam.clearRect = () => {};
    beam.moveTo = (x, y) => { beam.start = {x, y}; };
    beam.ellipse = (x, y) => { beam.tip = {x, y}; };
    beamCanvases.push(beam);
    return beam;
  }})};
  t.environment.XRWebGLBinding = class {
    createQuadLayer(options) {
      assert.equal(options.layout, 'mono');
      const quad = {options, space: options.space, opacity: 1, destroy() { this.destroyed = true; }};
      (options.viewPixelHeight === 32 ? pointerLayers : quads).push(quad);
      return quad;
    }
    getSubImage(layer) {
      assert.ok(t.session.renderState.layers.includes(layer));
      return {colorTexture: {}, viewport: {x: 0, y: 0, width: layer.options.viewPixelWidth, height: layer.options.viewPixelHeight}};
    }
  };
  if (projectionScene) Object.assign(t.environment.XRWebGLBinding.prototype, {
    createProjectionLayer() { return sceneLayer; },
    getViewSubImage(layer) {
      assert.equal(layer, sceneLayer);
      return {colorTexture: {}, viewport: {x: 0, y: 0, width: 640, height: 480}};
    }
  });
  const aimRay = (x, y) => {
    const matrix = new Float32Array(16); matrix[10] = 1;
    t.session.inputPoseInBaseSpace = false;
    t.session.controllerPose = {transform: {matrix, position: {x, y, z: 1}}};
  };
  const aim = (x, y) => {
    const film = t.calls.at(-1);
    const width = film.width ?? film.options.width ?? 2.6;
    const height = film.height ?? film.options.height ?? 1.46;
    aimRay(width * (x - 400) / 800, height / 2 - width * y / 800);
  };
  const aimMenu = (x, y) => {
    const {width, height, centerY, logicalWidth, logicalHeight} = t.player.overlay.menuRect;
    aimRay(width * (x / logicalWidth - 0.5), centerY + height * (0.5 - y / logicalHeight));
  };
  const select = (inputSource, type = 'select') => t.session.dispatchEvent(Object.assign(new Event(type), {inputSource, frame: {
    getPose: (_source, space) => t.session.getInputPose(space)
  }}));
  return {quads, drawn, menuDrawn, boxes, menuBoxes, uploads, movieUploads, beamCanvases, pointerLayers, translations, pointerVertices, sceneLayer,
    aim, aimRay, aimMenu, select};
}

test('VR180 SBS sends separate eyes and a half sphere to the native compositor', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter();
  assert.ok(t.session.updates.at(-1)?.layers.length, 'initial layer is installed before requestAnimationFrame');
  assert.equal(t.session.updates.at(-1).layers[0], t.calls[0]);
  assert.equal(t.player.active, false);
  t.session.draw();
  assert.equal(t.player.active, true);
  assert.equal(t.timers.size, 0);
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

test('VR draws the selected subtitle in a separate quad and releases it on exit', async () => {
  const t = setup();
  const {quads, drawn, uploads} = mockOverlay(t);
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  t.player.setSubtitleTrack({activeCues: [{getCueAsHTML: () => ({textContent: 'Текст'})}]});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  const [quad] = quads;
  assert.equal(t.session.updates.at(-1).layers[1], quad);
  assert.equal(quad.blendTextureSourceAlpha, true);
  t.session.draw();
  assert.deepEqual(drawn, ['Текст']);
  t.player.setSubtitleTrack(null);
  t.session.draw();
  assert.equal(quad.opacity, 0);
  assert.deepEqual(uploads, [800]);
  await t.player.end();
  assert.equal(quad.destroyed, true);
});

test('the cinema transport stays put as settings open and follows the movie bottom when resized', async () => {
  const t = setup();
  const {quads, drawn, menuDrawn, boxes, aim, aimMenu, select} = mockOverlay(t);
  t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  const [quad, menu] = quads;
  t.session.draw();
  assert.deepEqual(drawn, []);
  const film = t.calls[0];
  const videoHeight = 800 * film.options.height / film.options.width;
  assert.equal(quad.space, film.options.space);
  assert.ok(quad.width > film.options.width, 'the grips have room outside the picture');
  assert.equal(quad.transform.position.y, film.transform.position.y);

  const controller = {handedness: 'right', targetRayMode: 'tracked-pointer', targetRaySpace: {},
    gamepad: {mapping: 'xr-standard', axes: [0, 0, 0, 0], buttons: [{}, {}, {}, {pressed: false}]}};
  const hand = {handedness: 'left', targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.session.inputSources = [controller];
  aim(400, videoHeight / 2);
  t.session.draw(0, 16);
  assert.deepEqual(drawn, []);
  assert.equal(quad.opacity, 0, 'the fallback cursor is hidden before the menu opens');
  assert.deepEqual(boxes, []);
  select(controller);
  assert.equal(t.video.paused, false);
  t.session.draw(0, 32);
  for (const label of ['10', 'Субтитры', 'Экран', 'Звук', 'Выход']) assert.ok(menuDrawn.includes(label));
  const menuTransform = menu.transform;
  assert.ok(Math.abs(menu.width / t.player.screen.distance - 0.6) < 1e-8);
  t.session.draw(0, 5000);
  assert.ok(menuDrawn.includes('Выход'));
  aim(900, videoHeight / 2);
  select(controller);
  t.session.draw(0, 5050);
  assert.ok(menuDrawn.includes('Выход'), 'a trigger outside the screen keeps the menu open');

  aimMenu(320, 122);
  select(controller);
  assert.equal(t.video.paused, true);
  aimMenu(320, 66);
  select(controller);
  assert.equal(t.video.currentTime, 100);
  aimMenu(399, 122);
  select(controller);
  assert.equal(t.video.currentTime, 110);
  aimMenu(241, 122);
  select(controller);
  assert.equal(t.video.currentTime, 100);

  aim(400, videoHeight / 2);
  select(hand);
  t.session.draw(0, 5100);
  assert.equal(quad.opacity, 0, 'closing the menu hides the fallback cursor with tracking still active');
  assert.equal(t.session.renderState.layers.length, 2);
  assert.equal(t.video.paused, true);
  select(hand);
  t.session.draw(0, 5150);
  assert.ok(menuDrawn.includes('Выход'), 'a pinch reopens the menu while paused');

  aimMenu(483, 122);
  select(hand);
  t.session.draw(0, 5200);
  assert.ok(menuDrawn.includes('Расстояние'));
  assert.ok(menuDrawn.includes('Размер'));
  assert.deepEqual(menu.transform, menuTransform, 'opening settings leaves the transport pose unchanged');
  aimMenu(165, 250);
  select(hand);
  t.session.draw(0, 5250);
  assert.ok(Math.abs(film.width - film.options.width * 1.5) < 1e-8);
  assert.ok(Math.abs(film.width / film.height - film.options.width / film.options.height) < 1e-8);
  assert.ok(Math.abs(quad.width / film.width - 1.16) < 1e-8);
  assert.ok(Math.abs(menu.transform.position.y - menuTransform.position.y + (film.height - film.options.height) / 2) < 1e-8);
  assert.ok(toLocal(film.transform, menu.transform.position).y + menu.height / 2 < -film.height / 2);
  aimMenu(62, 122); select(hand);
  aimMenu(320, 256);
  select(hand);
  assert.ok(Math.abs(t.video.volume - 0.5) < 1e-8);

  controller.gamepad.axes[3] = -1;
  t.session.draw(0, 5300);
  assert.ok(Math.abs(quad.width / film.width - 1.16) < 1e-8);
  assert.ok(film.width > film.options.width * 1.5);
  t.session.dispatchEvent(new Event('squeeze'));
  t.session.draw(Math.PI / 3, 5350);
  assert.equal(quad.space, film.options.space);
  aimMenu(576, 122);
  select(hand);
  assert.equal(t.session.ended, true);
  assert.equal(t.video.currentTime, 100);
  assert.equal(t.video.paused, true);
  assert.equal(quad.destroyed, true);
  assert.equal(menu.destroyed, true);
});

test('grabbing an edge or a corner resizes the video without hiding the sharp menu', async () => {
  const t = setup();
  const {quads, drawn, menuDrawn, uploads, aim, aimRay, select} = mockOverlay(t);
  const controller = {targetRayMode: 'tracked-pointer', targetRaySpace: {}};
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  t.session.draw(0, 0);
  const film = t.calls[0];
  const centeredAt = film.transform.position;
  const [, menu] = quads;
  const {width, height} = film.options;
  const videoHeight = 800 * height / width;
  aim(400, videoHeight / 2); select(controller);
  t.session.draw(0, 10);
  assert.ok(drawn.includes('↔'));
  assert.equal(menu.options.viewPixelWidth, 1280);
  assert.equal(menu.options.viewPixelHeight, 816);
  assert.equal(menu.width / menu.height, menu.options.viewPixelWidth / menu.options.viewPixelHeight);
  t.session.draw(0, 20);
  assert.equal(uploads.filter(size => size === 1280).length, 1, 'unchanged menu reuses its uploaded image');

  aim(832, videoHeight / 2); select(controller, 'selectstart');
  const rightEdge = width * 432 / 800;
  aimRay(rightEdge * 4, 0.2);
  t.session.draw(0, 40);
  assert.equal(film.width, width * 2.5);
  assert.ok(Math.abs(menu.width / t.player.screen.distance - 0.6) < 1e-8);
  aimRay(rightEdge * 1.5, 0.2);
  t.session.draw(0, 60);
  assert.ok(Math.abs(film.width - width * 1.5) < 1e-8);
  assert.ok(Math.abs(film.height - height * 1.5) < 1e-8);
  assert.equal(film.transform.position, centeredAt, 'width changes keep the screen at the same depth and position');
  select(controller); select(controller, 'selectend');
  assert.ok(Math.abs(menu.width / t.player.screen.distance - 0.6) < 1e-8);
  assert.ok(menuDrawn.includes('Выход'));
  assert.ok(t.session.renderState.layers.includes(menu));

  aim(832, -32); select(hand, 'selectstart');
  const corner = {x: film.width * 432 / 800, y: film.height / 2 + film.width * 32 / 800};
  aimRay(corner.x * 0.8, corner.y * 0.8);
  t.session.draw(0, 80);
  assert.ok(Math.abs(film.width - width * 1.2) < 1e-8);
  select(hand); select(hand, 'selectend');
  aimRay(corner.x * 10, corner.y * 10);
  t.session.draw(0, 100);
  assert.ok(Math.abs(film.width - width * 1.2) < 1e-8);
  assert.equal(t.video.paused, false);
  await t.player.end();
});

test('the timeline previews time and seeks only after a completed drag', async () => {
  const t = setup();
  const {menuDrawn, aim, aimMenu, select} = mockOverlay(t);
  const controller = {targetRayMode: 'tracked-pointer', targetRaySpace: {}};
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.player.setMedia({id: 'first', projection: 'flat', stereo: 'mono'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  t.session.draw();
  aim(400, 100); select(controller);
  t.session.inputSources = [controller];
  t.video.currentTime = 20;

  aimMenu(174, 66);
  t.session.draw(0, 16);
  assert.ok(menuDrawn.includes('0:50') && menuDrawn.includes('0:20 / 3:20'));
  assert.equal(t.video.currentTime, 20);
  select(controller, 'selectstart');
  aimMenu(466, 420);
  t.session.draw(0, 32);
  assert.ok(menuDrawn.includes('2:30 / 3:20'));
  assert.equal(t.video.currentTime, 20);
  t.session.controllerPose = null;
  select(controller); select(controller, 'selectend');
  assert.ok(Math.abs(t.video.currentTime - 150) < 1e-8);

  t.session.inputSources = [hand];
  aimMenu(320, 66); select(hand, 'selectstart');
  aimMenu(612, 66);
  t.session.draw(0, 48);
  select(hand, 'selectend');
  t.session.draw(0, 64);
  assert.ok(menuDrawn.includes('2:30 / 3:20'));
  assert.ok(Math.abs(t.video.currentTime - 150) < 1e-8);

  aimMenu(320, 66); select(hand, 'selectstart');
  t.player.setMedia({id: 'second', projection: 'flat', stereo: 'mono'});
  t.session.draw(0, 80);
  select(hand); select(hand, 'selectend');
  assert.ok(Math.abs(t.video.currentTime - 150) < 1e-8);
  assert.equal(t.player.overlay.open, false);
  await t.player.end();
});

for (const layerLimit of [2, 3, 4]) {
  test(`a ${layerLimit}-layer runtime draws the menu and grips on the shared surface`, async () => {
    const t = setup();
    t.session.maxRenderLayers = layerLimit;
    const {quads, drawn, pointerLayers, translations, aim, aimMenu, select} = mockOverlay(t, {spatialPointer: true});
    const controller = {targetRayMode: 'tracked-pointer', targetRaySpace: {}};
    t.player.setMedia({projection: 'flat', stereo: 'tb'});
    await t.player.enter();
    await new Promise(resolve => setImmediate(resolve));
    t.session.draw();
    assert.equal(quads.length, 1);
    assert.equal(quads[0].options.viewPixelWidth, 1856);
    aim(400, 100); select(controller);
    t.session.draw(0, 20);
    assert.equal(t.session.renderState.layers.length, layerLimit);
    assert.equal(pointerLayers.length, layerLimit - 2);
    assert.ok(drawn.includes('Выход') && drawn.includes('↔'));
    const [screen] = quads;
    const {width, height} = t.calls[0].options;
    const {menuRect} = t.player.overlay;
    const canvasTop = toLocal(t.calls[0].transform, screen.transform.position).y + screen.height / 2;
    const paintedTop = canvasTop - (translations[0].y + translations[1].y) * width / 800;
    assert.ok(Math.abs(paintedTop - (menuRect.centerY + menuRect.height / 2)) < 1e-8);
    t.session.inputSources = [controller];
    aim(856, 400 * height / width);
    t.session.draw(0, 250);
    assert.equal(JSON.parse(t.player.overlay.pointerTrace)[4], -1, 'the grip is unhighlighted outside its painted rectangle');
    aim(832, 400 * height / width);
    t.session.draw(0, 480);
    assert.equal(JSON.parse(t.player.overlay.pointerTrace)[4], 5, 'the ray highlights the painted right grip');
    aimMenu(576, 122); select(controller);
    assert.equal(t.session.ended, true);
  });
}

function beamPoint(layer, point, space) {
  return toLocal(space, fromLocal(layer.transform,
    layer.width * (point.x / layer.options.viewPixelWidth - 0.5),
    layer.height * (0.5 - point.y / layer.options.viewPixelHeight), 0));
}

test('the ray is a quad in the same space as the movie and reaches outside its edges', async () => {
  const t = setup();
  t.session.maxRenderLayers = 5;
  const {quads, beamCanvases, pointerLayers, drawn, aimRay, aimMenu, select} = mockOverlay(t, {spatialPointer: true});
  const controller = {targetRayMode: 'tracked-pointer', targetRaySpace: {}};
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  t.session.draw();
  const [pointer, second] = pointerLayers;
  const [beam] = beamCanvases;
  const movie = t.calls[0];
  assert.equal(pointer.blendTextureSourceAlpha, true);
  assert.equal(pointer.opacity, 0);
  assert.equal(pointer.space, movie.options.space);

  t.session.inputSources = [controller];
  aimRay(0, 0);
  t.session.draw(0, 8);
  assert.equal(pointer.opacity, 0, 'a tracked controller has no visible ray when the menu is closed');
  t.session.controllerPose = null;
  select(controller);

  aimRay(-0.7, -0.35);
  t.session.controllerPose.transform.matrix[8] = -0.96;
  t.session.controllerPose.transform.matrix[10] = 0.28;
  t.session.draw(0, 16);
  assert.equal(pointer.opacity, 1);
  assert.equal(second.opacity, 0);
  const tipX = -0.7 + 0.96 * (1 - 0.01) / 0.28;
  assert.ok(tipX > quads[0].width / 2);
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} ≠ ${expected}`);
  const origin = beamPoint(pointer, beam.start, movie.transform);
  const endpoint = beamPoint(pointer, beam.tip, movie.transform);
  near(origin.x, -0.7);
  near(origin.z, 1);
  near(endpoint.x, tipX);
  near(endpoint.y, -0.35);
  near(endpoint.z, 0.01);

  aimMenu(576, 122);
  t.session.inputSources = [controller, hand];
  t.session.draw(0, 32);
  const [screen] = quads;
  assert.deepEqual(Array.from(t.session.renderState.layers), [movie, screen, pointer, second]);
  assert.equal(second.opacity, 1);
  assert.ok(drawn.includes('Выход'));
  assert.equal(pointer.space, screen.space);
  const menuTip = beamPoint(second, beamCanvases[1].tip, movie.transform);
  near(menuTip.y, -movie.options.height / 2 - 3 * 0.008 - (122 - 8) * 1.8 / 640);
  t.session.inputSources = [];
  t.session.draw(0, 48);
  assert.equal(pointer.opacity, 0);
  assert.equal(second.opacity, 0);
  assert.ok(drawn.includes('Выход'), 'the controls persist after tracking is lost');
  t.session.inputSources = [controller, hand];
  aimRay(0, 0);
  t.session.draw(0, 64);
  assert.equal(pointer.opacity, 1);
  assert.equal(second.opacity, 1);
  select(hand);
  t.session.draw(0, 80);
  assert.equal(pointer.opacity, 0);
  assert.equal(second.opacity, 0);
  await t.player.end();
  assert.equal(pointer.destroyed, true);
  assert.equal(second.destroyed, true);
});

test('a pinpointed control remains clickable when the selection frame loses tracking', async () => {
  const t = setup();
  t.session.maxRenderLayers = 5;
  const {drawn, aim, aimMenu, select} = mockOverlay(t, {spatialPointer: true});
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  t.session.draw();
  aim(400, 100); select(hand);
  aimMenu(320, 122);
  t.session.inputSources = [hand];
  t.session.draw(0, 16);
  t.session.controllerPose = null;
  select(hand, 'selectstart');
  t.session.draw(0, 32);
  select(hand); select(hand, 'selectend');
  assert.equal(t.video.paused, true);
  t.session.draw(0, 48);
  assert.ok(drawn.includes('Выход'));

  aimMenu(483, 122); select(hand, 'selectstart');
  aim(400, 100); select(hand); select(hand, 'selectend');
  t.session.draw(0, 64);
  assert.ok(drawn.includes('Размер'));
  await t.player.end();
});

test('screen placement moves both axes in view space and can be explicitly centered', async () => {
  const t = setup();
  const {quads, aim, aimMenu, menuDrawn, select} = mockOverlay(t);
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  const [quad] = quads;
  t.session.draw();
  const film = t.calls[0];
  aim(400, 160); select(hand);
  const tap = (x, y) => { aimMenu(x, y); select(hand); };
  tap(483, 122);
  tap(320, 305);
  t.session.draw(0, 20);
  assert.ok(menuDrawn.includes('Горизонталь') && menuDrawn.includes('Высота'));
  tap(28 + 274 * 0.75, 258);
  tap(338 + 274 * 0.25, 258);
  t.session.draw(0, 40);
  assert.ok(menuDrawn.includes('Вправо 1,5 м') && menuDrawn.includes('Вниз 0,9 м'));
  assert.ok(Math.abs(film.transform.position.x - 2.5) < 1e-8);
  assert.ok(Math.abs(film.transform.position.y - 0.7) < 1e-8);
  assert.equal(quad.space, film.options.space);

  t.session.dispatchEvent(new Event('visibilitychange'));
  t.session.draw(Math.PI / 2, 60);
  assert.ok(Math.abs(film.transform.position.x + 2) < 1e-8);
  assert.ok(Math.abs(film.transform.position.z - 0.5) < 1e-8);
  tap(528, 192);
  t.session.draw(Math.PI / 2, 80);
  assert.ok(Math.abs(film.transform.position.y - 1.6) < 1e-8);
  assert.ok(Math.abs(film.transform.position.z - 2) < 1e-8);
  assert.equal(quad.space, film.options.space);
  await t.player.end();
});

test('the painted sound button and volume sit under the ray after moving and rotating the stereo screen', async () => {
  const t = setup();
  t.session.maxRenderLayers = 5;
  const {quads, drawn, boxes, translations, movieUploads, pointerVertices, sceneLayer, aim, select} = mockOverlay(t,
    {spatialPointer: true, projectionScene: true});
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  t.player.setMedia({projection: 'flat', stereo: 'tb', name: 'Film.Half.OU.mkv'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  t.session.draw(0.4, 0, 0.2);
  aim(400, 100); select(hand);
  t.player.setScreen({offsetX: 0.35, offsetY: -0.2, yaw: 0.5, roll: -0.32, scale: 1.4, distance: 4.2});
  t.video.readyState = 1;
  t.session.draw(0.4, 16, 0.2);

  const [screen] = quads;
  const [film] = t.calls;
  assert.deepEqual(Array.from(t.session.updates.at(-1).layers), [film, sceneLayer], 'the movie stays visible while the sample is unavailable');
  assert.deepEqual(movieUploads, []);
  t.video.readyState = 4;
  t.session.draw(0.4, 24, 0.2);
  assert.deepEqual(Array.from(t.session.updates.at(-1).layers), [sceneLayer], 'the first drawn movie frame switches to the shared scene');
  assert.equal(screen.space, film.options.space, 'the compositor receives a pose in the base space');
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-6, `${value} ≠ ${expected}`);
  const menuScale = t.player.overlay.menuRect.width * 800 / (film.width * 640);
  const pixels = (x, y) => ({x: translations[0].x + translations[1].x + x * menuScale,
    y: translations[0].y + translations[1].y + y * menuScale});
  const pointInSurface = (x, y) => {
    const point = pixels(x, y);
    return {x: (point.x / t.player.overlay.screen.logicalWidth - 0.5) * screen.width,
      y: (0.5 - point.y / t.player.overlay.screen.logicalHeight) * screen.height};
  };
  for (const x of [0, 640]) {
    const p = pointInSurface(x, 8);
    const top = toLocal(film.transform, fromLocal(screen.transform, p.x, p.y, 0));
    near(top.y, -film.height / 2 - 4.2 * 0.008);
    near(top.z, 0.01);
  }

  const pointAt = (x, y, backwards = false) => {
    const p = pointInSurface(x, y);
    const position = fromLocal(screen.transform, p.x, p.y, 1);
    const matrix = screen.transform.matrix.slice();
    if (backwards) matrix.set([-matrix[8], -matrix[9], -matrix[10]], 8);
    t.session.inputPoseInBaseSpace = true;
    t.session.controllerPose = {transform: {matrix, position}};
    return fromLocal(screen.transform, p.x, p.y, 0);
  };
  t.session.inputSources = [hand];
  const sound = pointAt(62, 122);
  t.session.draw(0.4, 32, 0.2);
  assert.ok(boxes.some(([x, y, , , , color]) => x === 26 && y === 92 && color === '#303d4c'));
  assert.deepEqual(Array.from(t.session.renderState.layers), [sceneLayer]);
  const draws = pointerVertices.slice(-6);
  assert.equal(draws[0][4], 0.5, 'the left eye samples the top half of the movie');
  assert.equal(draws[3][4], 0, 'the right eye samples the bottom half of the movie');
  assert.deepEqual(movieUploads, [0], 'XR frames reuse the same decoded movie frame');
  const vertices = pointerVertices.at(-1);
  near(vertices[12 * 7], sound.x + 0.032);
  near(vertices[12 * 7 + 1], sound.y);
  near(vertices[12 * 7 + 2], sound.z);

  pointAt(62, 122, true); select(hand);
  t.session.draw(0.4, 48, 0.2);
  assert.ok(!drawn.includes('Громкость'), 'a ray facing away must not click the previous button');
  pointAt(62, 122); select(hand, 'selectstart'); select(hand); select(hand, 'selectend');
  t.session.draw(0.4, 64, 0.2);
  assert.ok(drawn.includes('Громкость') && drawn.includes('100%'));

  pointAt(174, 257); select(hand);
  near(t.video.volume, 0.25);
  assert.equal(t.video.muted, false);
  pointAt(320, 311); select(hand);
  assert.equal(t.video.muted, true);
  t.session.draw(0.4, 80, 0.2);
  assert.ok(drawn.includes('Без звука') && drawn.includes('0%'));
  select(hand);
  assert.equal(t.video.muted, false);
  near(t.video.volume, 0.25);

  pointAt(62, 122);
  t.session.draw(0.4, 250, 0.2);
  const sample = JSON.parse(t.player.overlay.pointerTrace);
  assert.equal(sample[3], 4, 'the log identifies the button whose hover is drawn');
  assert.equal(sample[5], Math.round(4.2 * 0.008 * 1000));
  assert.deepEqual(sample[6][0].slice(4), [[62, 122], [62, 122], 4, [26, 92, 66, 60], true]);
  assert.equal(sample[1], 'scene-video');
  assert.ok(t.player.overlay.pointerTrace.length <= 540, 'an XR trace fits in the bounded diagnostics verdict');

  screen.transform = new RigidTransform(fromLocal(screen.transform, t.player.overlay.menuRect.width / 5, 0.1, 0), screen.transform.orientation);
  screen.width *= 1.45;
  screen.height *= 1.45;
  t.session.draw(0.4, 460, 0.2);
  const shifted = JSON.parse(t.player.overlay.pointerTrace);
  assert.notEqual(shifted[3], 4, 'the old world position no longer hovers the moved button');
  assert.deepEqual(shifted[6][0][4], shifted[6][0][5], 'the painted cursor still matches after the surface grows');
  pointAt(62, 122);
  t.session.draw(0.4, 670, 0.2);
  const reaimed = JSON.parse(t.player.overlay.pointerTrace);
  assert.equal(reaimed[3], 4, 'aiming at the new visible position highlights the sound button');
  assert.deepEqual(reaimed[6][0][4], [62, 122]);
  select(hand, 'selectstart'); select(hand); select(hand, 'selectend');
  t.session.draw(0.4, 700, 0.2);
  assert.equal(t.player.overlay.panel, null, 'the moved button is clickable at its painted position');
  aim(400, 100);
  select(hand);
  t.session.draw(0.4, 732, 0.2);
  assert.ok(!t.session.renderState.layers.includes(sceneLayer), 'closing controls restores the playback layers');
  assert.equal(t.session.renderState.layers[0], film, 'the video layer stays attached');
  await t.player.end();
});

test('the subtitle menu selects a track, changes text size and leaves captions visible when closed', async () => {
  const t = setup();
  const {drawn, menuDrawn, aim, aimMenu, select} = mockOverlay(t);
  const hand = {targetRayMode: 'tracked-pointer', targetRaySpace: {}, hand: new Map()};
  const tracks = Array.from({length: 7}, (_, i) => ({kind: 'subtitles', label: `Дорожка ${i + 1}`, mode: 'disabled',
    activeCues: [{getCueAsHTML: () => ({textContent: `Текст ${i + 1}`})}]}));
  t.video.textTracks = tracks;
  t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  t.session.draw();
  const {width, height} = t.calls[0].options;
  const videoHeight = 800 * height / width;
  const tap = (x, y) => { aimMenu(x, y); select(hand); };
  aim(400, videoHeight / 2); select(hand);
  tap(150, 122);
  t.session.draw(0, 16);
  assert.ok(menuDrawn.includes('Выкл.'));
  tap(578, 192);
  t.session.draw(0, 32);
  assert.ok(menuDrawn.includes('Дорожка 6'));
  tap(120, 246);
  tap(580, 361);
  t.session.draw(0, 48);
  assert.equal(tracks[5].mode, 'showing');
  assert.ok(menuDrawn.includes('Размер текста'));
  assert.equal(t.player.captionSize, 2);
  aim(400, videoHeight / 2); select(hand);
  t.session.draw(0, 64);
  assert.deepEqual(drawn, ['Текст 6']);
  t.session.inputSources = [{handedness: 'right', gamepad: {mapping: 'xr-standard', buttons: [{}, {}, {}, {pressed: true}]}}];
  t.session.draw(0, 80);
  assert.equal(tracks[6].mode, 'showing');
  assert.deepEqual(drawn, ['Текст 7']);
  await t.player.end();
});

test('a panorama opens its menu in the direction of the viewer and offers direct centering', async () => {
  const t = setup();
  const {quads, aim, aimMenu, menuDrawn, drawn, select} = mockOverlay(t);
  const controller = {targetRayMode: 'tracked-pointer', targetRaySpace: {}};
  t.player.setMedia({projection: 'vr360', stereo: 'tb'});
  await t.player.enter();
  await new Promise(resolve => setImmediate(resolve));
  const [quad] = quads;
  t.session.draw();
  const film = t.calls[0];
  const original = film.transform;
  aim(900, 200);
  select(controller);
  t.session.draw(Math.PI / 2, 20);
  assert.equal(film.transform, original);
  assert.ok(Math.abs(quad.transform.orientation.y - Math.SQRT1_2) < 1e-6);
  assert.ok(menuDrawn.includes('Выход'));
  assert.ok(menuDrawn.includes('По центру') && !menuDrawn.includes('Экран'));
  assert.equal(drawn.includes('↔'), false);
  aimMenu(482, 122); select(controller);
  t.session.draw(Math.PI / 2, 40);
  assert.ok(Math.abs(film.transform.orientation.y - Math.SQRT1_2) < 1e-6);
  assert.equal(t.player.overlay.open, true);
  await t.player.end();
});

test('flat SBS and top-bottom compute dimensions per eye', () => {
  const describe = setup().describe;
  const sbs = describe({projection: 'flat', stereo: 'sbs'}, 3840, 1080);
  const tb = describe({projection: 'flat', stereo: 'tb'}, 1920, 2160);
  assert.equal(sbs.type, 'quad'); assert.equal(tb.type, 'quad');
  assert.equal(sbs.options.height, 1.8);
  assert.equal(tb.options.height, 1.8);
});

test('half-height vertical packing stretches each eye to the movie aspect ratio', () => {
  const description = setup().describe({projection: 'flat', stereo: 'tb', name: 'Film.Half.OU.mkv'}, 1920, 1080);
  assert.equal(description.options.layout, 'stereo-top-bottom');
  assert.equal(description.options.width, 3.2);
  assert.equal(description.options.height, 1.8);
});

test('expanded MKV stereo keeps the original WebXR screen proportions', () => {
  const describe = setup().describe;
  for (const [stereo, name, width, height] of [['tb', 'Film.Half.OU.mkv', 1920, 2160], ['sbs', 'Film.HSBS.mkv', 3840, 1080]]) {
    const source = {projection: 'flat', stereo, name};
    const expanded = {...source, mkv: {fullStereoPacking: true}};
    assert.deepEqual(describe(expanded, width, height), describe(source, 1920, 1080));
    const withDisplayAspect = {...source, mkv: {fullStereoPacking: true, eyeAspectRatio: 16 / 9}};
    assert.deepEqual(describe(withDisplayAspect, 3840, 2160), describe(source, 1920, 1080));
  }
});
test('mono layout duplicates one image instead of cropping it per eye', () => {
  assert.equal(setup().describe({projection: 'vr180', stereo: 'mono'}, 2000, 2000).options.layout, 'mono');
});

test('switching projection while immersive replaces the compositor layer', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.video.readyState = 0;
  t.player.setMedia({projection: 'vr360', stereo: 'tb'});
  t.video.dispatchEvent(new Event('resize'));
  assert.equal(t.session.updates.at(-1).layers[0], t.calls[0]);
  assert.equal(t.calls.length, 1);
  t.video.readyState = 4;
  t.video.dispatchEvent(new Event('loadedmetadata'));
  t.session.draw();
  assert.equal(t.calls.at(-1).options.layout, 'stereo-top-bottom');
  assert.equal(t.calls.at(-1).options.centralHorizontalAngle, 2 * Math.PI);
  assert.equal(t.calls[0].destroyed, true);
});

test('controller trigger toggles playback; grip recenters the sphere', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.session.dispatchEvent(new Event('select')); assert.equal(t.video.paused, true);
  t.session.dispatchEvent(new Event('select')); assert.equal(t.video.paused, false);
  t.session.dispatchEvent(new Event('squeeze')); t.session.draw(Math.PI / 2);
  const q = t.calls.at(-1).transform.orientation;
  assert.ok(Math.abs(q.y - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(q.w - Math.SQRT1_2) < 1e-6);
  assert.equal(t.calls.length, 1);
});

test('quad screen distance, width and roll follow the sticks and recenter on visibility or reference resets', async () => {
  const t = setup(); t.player.setMedia({projection: 'flat', stereo: 'tb'});
  await t.player.enter();
  t.session.draw();
  const layer = t.calls[0];
  t.session.inputSources = [
    {handedness: 'left', gamepad: {mapping: 'xr-standard', axes: [0, 0, 1, 1]}},
    {handedness: 'right', gamepad: {mapping: 'xr-standard', axes: [0, 0, 1, -1]}}
  ];
  t.session.draw(0, 50);
  assert.ok(layer.transform.position.x > 1);
  assert.ok(layer.transform.position.z < -1);
  assert.ok(layer.width > layer.options.width);
  assert.ok(layer.transform.orientation.z < 0);
  const adjusted = layer.transform;
  const width = layer.width;
  t.session.visibilityState = 'visible-blurred';
  t.session.dispatchEvent(new Event('visibilitychange'));
  t.session.draw(Math.PI / 2, 100);
  assert.equal(layer.transform, adjusted);
  t.session.inputSources = [];
  t.session.visibilityState = 'visible';
  t.session.dispatchEvent(new Event('visibilitychange'));
  t.session.draw(Math.PI / 2, 150, Math.PI / 6);
  assert.ok(Math.abs(layer.transform.position.x - (1 - 3.1 * Math.cos(Math.PI / 6))) < 1e-6);
  assert.ok(Math.abs(layer.transform.position.y - 3.15) < 1e-6);
  assert.ok(Math.abs(layer.transform.position.z - 2) < 1e-6);
  assert.equal(layer.width, width);
  t.session.spaces.get('local').dispatchEvent(new Event('reset'));
  t.session.draw(0, 200);
  assert.ok(Math.abs(layer.transform.position.z + 1.1) < 1e-6);
  assert.equal(t.calls.length, 1);
});

test('XR animation timings are measured separately and reset when VR closes', async () => {
  const t = setup();
  t.session.frameRate = 72;
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter();
  for (const timestamp of [0, 16, 32, 1000]) t.session.draw(0, timestamp);
  assert.equal(t.player.frameTiming.fps, 3);
  assert.equal(t.player.frameTiming.maxGap, 968);
  assert.equal(t.player.frameTiming.target, 72);
  await t.player.end();
  assert.equal(t.player.frameTiming, null);
});

test('WebXR measures video submission independently and cancels the callback on exit', async () => {
  const t = setup();
  let next = 0;
  const callbacks = new Map();
  t.video.requestVideoFrameCallback = callback => { callbacks.set(++next, callback); return next; };
  t.video.cancelVideoFrameCallback = id => callbacks.delete(id);
  t.player.setMedia({id: 'video', projection: 'vr180', stereo: 'sbs'});
  await t.player.enter();
  t.session.draw();
  for (let frame = 0; frame <= 60; frame++) {
    if (frame === 20) continue;
    const [id, callback] = callbacks.entries().next().value;
    callbacks.delete(id);
    callback(frame * 1000 / 60, {presentationTime: frame * 1000 / 60, mediaTime: frame / 60, presentedFrames: frame});
  }
  assert.equal(t.player.presentationTiming.fps, 60);
  assert.ok(Math.abs(t.player.presentationTiming.maxGap - 1000 / 30) < 0.001);
  assert.ok(Math.abs(t.player.presentationTiming.maxMediaGap - 1000 / 30) < 0.001);
  assert.equal(callbacks.size, 1);
  await t.player.end();
  assert.equal(callbacks.size, 0);
  assert.equal(t.player.presentationTiming, null);
});

test('WebXR matches a stable 59.94 fps video with an available 120 Hz mode', async () => {
  const t = setup();
  const refreshRequests = [];
  t.session.frameRate = 90;
  t.session.supportedFrameRates = new Float32Array([72, 90, 120]);
  t.session.updateTargetFrameRate = async rate => { refreshRequests.push(rate); t.session.frameRate = rate; };
  t.player.setMedia({id: 'first', projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  for (let second = 0; second < 7; second++) {
    t.video.currentTime = second;
    t.player.sampleVideoFrames(Math.round(second * 59.94), second * 1000);
    if (second < 6) assert.deepEqual(refreshRequests, []);
  }
  assert.equal(t.player.videoFrameRate, 60);
  assert.deepEqual(refreshRequests, [120]);
  t.player.setMedia({id: 'second', projection: 'vr180', stereo: 'sbs'});
  assert.equal(t.player.videoFrameRate, null);
});

test('WebXR keeps headset refresh when enabled modes cannot match the video', async () => {
  const t = setup();
  const refreshRequests = [];
  t.session.frameRate = 90;
  t.session.supportedFrameRates = [72, 80, 90];
  t.session.updateTargetFrameRate = async rate => { refreshRequests.push(rate); };
  t.player.setMedia({id: 'video', projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  for (let second = 0; second < 7; second++) {
    t.video.currentTime = second;
    t.player.sampleVideoFrames(second * 60, second * 1000);
  }
  assert.equal(t.player.videoFrameRate, 60);
  assert.deepEqual(refreshRequests, []);
});

test('a session without XR frames exits and reports the failure without waiting for video.play', async () => {
  const t = setup();
  t.video.play = () => new Promise(() => {});
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter();
  assert.equal(t.player.pending, false);
  assert.equal(t.player.active, false);
  const [timer] = t.timers.values();
  assert.ok(timer);
  timer();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(t.player.session, null);
  assert.equal(t.session.ended, true);
  assert.equal(t.states.at(-1)[0], 'error');
  assert.match(t.states.at(-1)[1], /показал кадры VR/);
});

test('a failed media layer exits VR and preserves the error', async () => {
  const t = setup();
  t.environment.XRMediaBinding.prototype.createEquirectLayer = () => { throw new Error('layer unavailable'); };
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter();
  assert.equal(t.session.ended, true);
  assert.equal(t.timers.size, 0);
  assert.equal(t.states.at(-1)[0], 'error');
  assert.match(t.states.at(-1)[1], /layer unavailable/);
});

test('stop exits VR and releases the session', async () => {
  const t = setup(); t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.player.setMedia(null); await new Promise(resolve => setImmediate(resolve));
  assert.equal(t.session.ended, true); assert.equal(t.player.session, null); assert.equal(t.player.layer, null);
});

test('leaving from the page pauses and releases the video layer before ending the session', async () => {
  const t = setup();
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.video.currentTime = 82;
  const finish = t.session.end.bind(t.session);
  t.session.end = () => {
    assert.equal(t.video.paused, true);
    assert.equal(t.video.currentTime, 82);
    assert.equal(t.calls[0].destroyed, true);
    assert.equal(t.session.frames.size, 0);
    assert.equal(t.session.updates.at(-1).layers.length, 0);
    return finish();
  };
  await t.player.end();
  assert.equal(t.player.session, null);
  assert.equal(t.states.at(-1)[0], 'ended');
});

test('leaving from the headset pauses at the same position and releases the layer', async () => {
  const t = setup();
  t.player.setMedia({projection: 'vr180', stereo: 'sbs'});
  await t.player.enter(); t.session.draw();
  t.video.currentTime = 42;
  await t.session.end();
  assert.equal(t.player.session, null);
  assert.equal(t.video.paused, true);
  assert.equal(t.video.currentTime, 42);
  assert.equal(t.calls[0].destroyed, true);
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
