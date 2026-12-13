const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../Sources/QuestDropCore/Web/app.js'), 'utf8').split('/* Receiver startup. */')[0];
function harness({fetcher} = {}) {
  let clock = 0;
  class Video extends EventTarget {
    paused = false; ended = false; seeking = false; currentTime = 5; duration = 100;
    buffered = {length: 1, start: () => 0, end: () => 5.2};
    readyState = 2; networkState = 2; videoWidth = 6144; videoHeight = 3072;
    quality = {totalVideoFrames: 100, droppedVideoFrames: 0};
    getVideoPlaybackQuality() { return this.quality; }
  }
  const context = {AbortController, performance: {now: () => clock}, setTimeout, clearTimeout,
    fetch: fetcher || (() => {throw new Error('unexpected fetch');})};
  vm.createContext(context); vm.runInContext(source+'\nthis.Analyzer = PlaybackDiagnostics;', context);
  const video = new Video(), analyzer = new context.Analyzer(video);
  analyzer.reset({id: 'movie', url: '/video/movie', size: 8 * 1024 * 1024});
  return {video, analyzer, advance: ms => clock += ms, event: name => video.dispatchEvent(new Event(name))};
}
test('stalls exclude startup, seeking and pause; repeated waiting is one stall with measured duration', () => {
  const t = harness();
  t.event('waiting'); assert.equal(t.analyzer.report().stalls, 0);
  t.event('playing'); t.advance(1000); t.event('waiting'); t.event('waiting');
  t.advance(2500); assert.equal(t.analyzer.report().stalledSeconds, 2.5);
  t.event('playing'); t.advance(1500); t.event('waiting');
  assert.equal(t.analyzer.report().stalls, 2);
  assert.equal(t.analyzer.report().lastStallIntervalSec, 4);
  t.event('seeking'); t.video.seeking = true; t.event('waiting');
  t.video.seeking = false; t.video.paused = true; t.event('waiting');
  assert.equal(t.analyzer.report().stalls, 2);
});
test('dropped frames with buffered data point to processing, and reset clears history', () => {
  const t = harness();
  t.video.buffered.end = () => 20; t.analyzer.sample(); t.advance(1000);
  t.video.quality = {totalVideoFrames: 160, droppedVideoFrames: 12}; t.analyzer.sample();
  assert.equal(t.analyzer.report().droppedRecentPct, 20);
  assert.match(t.analyzer.report().verdict, /обработки или показа/);
  t.analyzer.reset({id: 'other', url: '/video/other', size: 100});
  assert.equal(t.analyzer.report().droppedRecentPct, null);
  assert.equal(t.analyzer.report().stalls, 0);
});
test('rapid empty-buffer stalls with fast range downloads do not blame Wi-Fi', () => {
  const t = harness(); t.event('playing'); t.event('waiting');
  t.analyzer.speed = {at: 0, mediaID: 'movie', mbps: 200, minMbps: 180, ttfb: 5};
  assert.match(t.analyzer.report().verdict, /загрузку диапазонов самим плеером/);
  t.advance(121000);
  assert.match(t.analyzer.report().verdict, /Запустите тест/);
});
test('speed test measures exactly three actual file ranges and uses bytes divided by total time', async () => {
  let t, calls = [];
  t = harness({fetcher: async (url, options) => {
    assert.equal(url, '/video/movie'); assert.equal(options.cache, 'no-store');
    const [, a, b] = options.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const start = Number(a), end = Number(b); calls.push([start, end]);
    let sent = false; t.advance(10);
    return {status: 206, headers: {get: () => `bytes ${start}-${end}/${t.analyzer.media.size}`},
      body: {getReader: () => ({read: async () => {
        if (sent) return {done: true}; sent = true; t.advance(90);
        return {done: false, value: {byteLength: end-start+1}};
      }, cancel: async () => {}})}};
  }});
  await t.analyzer.testSpeed();
  assert.equal(calls.length, 3); assert.equal(calls[0][0], 0); assert.ok(calls[1][0] > 0);
  const expected = calls.reduce((n,[a,b]) => n+b-a+1,0)*8/0.3/1e6;
  assert.ok(Math.abs(t.analyzer.report().downloadMbps-expected) < 0.001);
  assert.equal(t.analyzer.report().ttfbMs, 100);
  assert.equal(t.analyzer.testing, false);
});
test('a truncated body is an error, never a misleading fast speed result', async () => {
  const t = harness({fetcher: async () => ({status:206, headers:{get:()=> 'bytes 0-8388607/8388608'},
    body:{getReader:()=>({read:async()=>({done:true}),cancel:async()=>{}})}})});
  await t.analyzer.testSpeed();
  assert.equal(t.analyzer.report().downloadMbps, null);
  assert.match(t.analyzer.report().speedError, /оборвалось/);
});
test('a server ignoring Range is cancelled without downloading the whole file', async () => {
  let cancelled = false;
  const t = harness({fetcher: async () => ({status:200, headers:{get:()=>null},body:{cancel:async()=>{cancelled=true;}}})});
  await t.analyzer.testSpeed();
  assert.equal(cancelled,true); assert.match(t.analyzer.report().speedError,/Range/);
});
test('changing video aborts an in-flight measurement and rejects its late result', async () => {
  let resolve, signal;
  const t = harness({fetcher: (url, opts) => {signal=opts.signal; return new Promise(r=>{resolve=r;});}});
  const pending = t.analyzer.testSpeed();
  t.analyzer.reset({id:'new',url:'/video/new',size:1000}); assert.equal(signal.aborted,true);
  resolve({status:200,headers:{get:()=>null},body:{cancel:async()=>{}}}); await pending;
  assert.equal(t.analyzer.speed,null); assert.equal(t.analyzer.speedError,''); assert.equal(t.analyzer.testing,false);
});

test('ordinary playback and pause never start automatic range downloads', () => {
  const t = harness();
  for (let i = 0; i < 10; i++) { t.advance(1000); t.analyzer.sample(); }
  assert.equal(t.analyzer.autoMeasured, false);
  assert.equal(t.analyzer.testing, false);
  t.analyzer.speed = {whilePlaying: true};
  t.video.paused = true;
  t.analyzer.sample();
  assert.equal(t.analyzer.autoPausedMeasured, false);
});
