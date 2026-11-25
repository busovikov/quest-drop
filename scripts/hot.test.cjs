const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../Sources/QuestDropCore/Web/hot.js'), 'utf8');
const key = 'questdrop:web-update-state';
function harness() {
  const data = new Map();
  const storage = {getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k)};
  const context = {sessionStorage: storage, setTimeout: () => 1, clearTimeout() {}, AbortController};
  vm.createContext(context); vm.runInContext(source, context);
  return {data, storage, ...context.QuestDropHot};
}

test('a changed version reloads once and transfers the player state', async () => {
  const t = harness(); let reloads = 0;
  const state = {mediaID: 'movie', deviceID: 'quest', revision: 3, commandID: 7, position: 73.5,
    paused: true, volume: 0.4, muted: true, rate: 1.5};
  const updater = new t.Updater({version: 'a'.repeat(64), capture: () => state,
    busy: () => false, notice() {}, storage: t.storage, reload: () => reloads++,
    fetcher: async () => ({ok: true, json: async () => ({version: 'b'.repeat(64)})})});
  await updater.check(); await updater.check();
  assert.equal(reloads, 1);
  const saved = t.consume(t.storage);
  for (const [k, v] of Object.entries(state)) assert.equal(saved[k], v);
  assert.equal(t.consume(t.storage), null);
});

test('fullscreen or immersive playback defers update until the viewer exits', async () => {
  const t = harness(); let busy = true, reloads = 0, notices = 0;
  const updater = new t.Updater({version: 'a'.repeat(64), capture: () => ({}),
    busy: () => busy, notice: value => { if (value) notices++; }, storage: t.storage,
    reload: () => reloads++, fetcher: async () => ({ok: true, json: async () => ({version: 'b'.repeat(64)})})});
  await updater.check(); assert.equal(reloads, 0); assert.equal(notices, 1);
  busy = false;
  await updater.check(); assert.equal(reloads, 1);
});

test('a failed network request never reloads the page', async () => {
  const t = harness(); let reloads = 0;
  const updater = new t.Updater({version: 'a'.repeat(64), capture: () => ({}),
    busy: () => false, notice() {}, storage: t.storage, reload: () => reloads++,
    fetcher: async () => { throw new Error('offline'); }});
  await updater.check(); assert.equal(reloads, 0); assert.equal(t.data.size, 0);
});

test('blocked storage defers reload to avoid losing the video position', async () => {
  const t = harness(); let reloads = 0, notice = '';
  const updater = new t.Updater({version: 'a'.repeat(64), capture: () => ({position: 72}),
    busy: () => false, notice: (_, text) => { notice = text; },
    storage: {setItem() { throw new Error('denied'); }}, reload: () => reloads++,
    fetcher: async () => ({ok: true, json: async () => ({version: 'b'.repeat(64)})})});
  await updater.check(); assert.equal(reloads, 0); assert.match(notice, /позицию/);
});

test('unchanged, invalid or failed version responses cannot cause a reload loop', async () => {
  for (const response of [{ok: false}, {ok: true, json: async () => ({version: 'invalid'})},
    {ok: true, json: async () => ({version: 'a'.repeat(64)})}]) {
    const t = harness(); let reloads = 0;
    const updater = new t.Updater({version: 'a'.repeat(64), capture: () => ({}),
      busy: () => false, notice() {}, storage: t.storage, reload: () => reloads++, fetcher: async () => response});
    await updater.check(); assert.equal(reloads, 0);
  }
});

test('stale, malformed and future restore states are discarded', () => {
  const t = harness();
  for (const value of ['{broken', JSON.stringify({savedAt: Date.now() - 121000}), JSON.stringify({savedAt: Date.now() + 10000})]) {
    t.data.set(key, value); assert.equal(t.consume(t.storage), null); assert.equal(t.data.has(key), false);
  }
});
