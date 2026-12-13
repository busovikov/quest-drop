/* HTTP streaming and player controls. The immersive compositor is in vr.js. */
'use strict';
/* Playback measurements only; no external services or synthetic speed-test files. */
class PlaybackDiagnostics {
  constructor(video, {fetcher = (...args) => fetch(...args), now = () => performance.now(), changed = () => {}, mock = false} = {}) {
    Object.assign(this, {video, fetcher, now, changed, mock});
    this.generation = 0; this.controller = null;
    this.autoMeasured = false;
    this.autoPausedMeasured = false;
    this.reset(null);
    for (const type of ['playing', 'waiting', 'pause', 'seeking', 'ended'])
      video.addEventListener(type, () => this.event(type));
  }
  reset(media) {
    this.controller?.abort(); this.controller = null; this.generation++;
    this.media = media; this.samples = []; this.stalls = []; this.stallCount = 0;
    this.waitStart = null; this.waitMs = 0; this.hasPlayed = false;
    this.speed = null; this.speedError = ''; this.testing = false; this.syncMs = null;
    this.autoMeasured = false; this.autoPausedMeasured = false;
    this.lastSample = null; this.lagMs = 0;
  }
  ahead() {
    const {currentTime: t, buffered: ranges} = this.video;
    if (!ranges || !Number.isFinite(t)) return 0;
    for (let i = 0; i < ranges.length; i++)
      if (ranges.start(i) <= t && t <= ranges.end(i)) return Math.max(0, ranges.end(i) - t);
    return 0;
  }
  finishWait() {
    if (this.waitStart !== null) this.waitMs += Math.max(0, this.now() - this.waitStart);
    this.waitStart = null;
  }
  event(type) {
    if (!this.media) return;
    if (type === 'waiting' && this.hasPlayed && !this.video.seeking && !this.video.paused && this.waitStart === null) {
      this.waitStart = this.now(); this.stallCount++;
      const previous = this.stalls.at(-1);
      this.stalls.push({at: this.waitStart, position: this.video.currentTime, buffer: this.ahead(),
        interval: previous ? (this.waitStart - previous.at) / 1000 : null, duringSpeedTest: this.testing});
      if (this.stalls.length > 10) this.stalls.shift();
    }
    if (['playing', 'pause', 'seeking', 'ended'].includes(type)) this.finishWait();
    if (type === 'playing') this.hasPlayed = true;
    this.changed();
  }
  sample(visible = true) {
    if (!this.media) return;
    const at = this.now();
    if (visible && this.lastSample !== null) this.lagMs = Math.max(0, at - this.lastSample - 1000);
    else this.lagMs = 0;
    this.lastSample = at;
    let quality;
    try { quality = this.video.getVideoPlaybackQuality?.(); } catch { /* Optional API. */ }
    const finite = value => Number.isFinite(value) ? value : null;
    this.samples.push({at, buffer: this.ahead(), dropped: finite(quality?.droppedVideoFrames),
      total: finite(quality?.totalVideoFrames), playing: !this.video.paused && !this.video.seeking && !this.video.ended,
      testing: this.testing, lag: this.lagMs});
    while (this.samples.length > 90) this.samples.shift();
    this.changed();
    if (this.mock && this.samples.length >= 5
        && !this.autoMeasured && !this.testing && !this.speed) {
      this.autoMeasured = true;
      void this.testSpeed();
    }
    if (this.mock && this.video.paused && this.speed?.whilePlaying && !this.testing && !this.autoPausedMeasured) {
      this.autoPausedMeasured = true;
      void this.testSpeed();
    }
    return finite(quality?.totalVideoFrames);
  }
  report() {
    const recent = this.samples.filter(s => this.now() - s.at <= 15000);
    const first = recent[0], last = recent.at(-1);
    let droppedPct = null;
    if (first?.total !== null && last?.total !== null && last?.total > first?.total
        && first?.dropped !== null && last?.dropped !== null && last.dropped >= first.dropped)
      droppedPct = 100 * (last.dropped - first.dropped) / (last.total - first.total);
    const duration = this.mock ? this.media?.duration : this.video.duration;
    const bitrate = this.media?.size > 0 && Number.isFinite(duration) && duration > 0
      ? this.media.size * 8 / duration / 1e6 : null;
    const active = recent.filter(s => s.playing && !s.testing);
    const speedAge = this.speed ? Math.max(0, (this.now() - this.speed.at) / 1000) : null;
    const freshSpeed = speedAge !== null && speedAge < 120 && this.speed.mediaID === this.media?.id;
    const lastStall = this.stalls.at(-1);
    const report = {bufferSec: this.ahead(), minBufferSec: active.length ? Math.min(...active.map(s => s.buffer)) : null,
      bitrateMbps: bitrate, downloadMbps: this.speed?.mbps ?? null, minDownloadMbps: this.speed?.minMbps ?? null,
      speedAgeSec: speedAge, ttfbMs: this.speed?.ttfb ?? null, speedTesting: this.testing,
      speedError: this.speedError, syncMs: this.syncMs, stalls: this.stallCount,
      stalledSeconds: (this.waitMs + (this.waitStart === null ? 0 : Math.max(0, this.now() - this.waitStart))) / 1000,
      lastStallBufferSec: lastStall?.buffer ?? null, lastStallIntervalSec: lastStall?.interval ?? null,
      stallDuringTest: lastStall?.duringSpeedTest ?? false,
      droppedFrames: last?.dropped ?? null, totalFrames: last?.total ?? null, droppedRecentPct: droppedPct,
      lagMs: recent.length ? Math.max(...recent.map(s => s.lag)) : 0,
      readyState: this.video.readyState, networkState: this.video.networkState,
      paused: this.video.paused, seeking: this.video.seeking, ended: this.video.ended,
      mock: this.mock,
      playerError: this.video.error ? `${this.video.error.code}: ${this.video.error.message || ''}`.slice(0, 200) : '',
      width: this.video.videoWidth, height: this.video.videoHeight};
    if (this.testing) report.verdict = 'Измеряем отдачу файла. Тест конкурирует с просмотром за канал; остановки во время теста отмечаются отдельно.';
    else if (droppedPct > 3 && report.bufferSec >= 3)
      report.verdict = 'Данные в запасе есть, но растут пропуски кадров: вероятна проблема обработки или показа видео. Скорость передачи сама по себе это не исправит.';
    else if (lastStall && !lastStall.duringSpeedTest && lastStall.buffer < 1) {
      if (freshSpeed && bitrate && this.speed.minMbps < bitrate * 1.3)
        report.verdict = 'При остановке буфер опустел, а в тесте мало запаса скорости относительно среднего потока. Проверяем тракт Mac → браузер; это ещё не устанавливает причину в Wi-Fi.';
      else if (freshSpeed && bitrate && this.speed.minMbps >= bitrate * 2)
        report.verdict = 'Буфер опустел, хотя отдельные загрузки файла быстрые. Нужно проверять загрузку диапазонов самим плеером и обработку видео; средняя скорость не исключает краткие провалы.';
      else report.verdict = 'При остановке буфер опустел. Запустите тест отдачи файла, чтобы сравнить скорость поступления данных со средним потоком видео.';
    } else if (report.stalls)
      report.verdict = 'Ожидание данных зафиксировано. Сравните историю буфера и пропуски кадров; причина пока не установлена.';
    else report.verdict = 'Остановок после начала просмотра пока не зафиксировано. Оставьте анализатор работать во время воспроизведения.';
    if (report.lagMs > 500) report.verdict += ' Есть задержки выполнения JavaScript; они могут также появляться при уходе страницы в фон.';
    if (this.speed) report.verdict += this.speed.whilePlaying
      ? ' Замер сделан одновременно с просмотром, поэтому показывает оставшуюся скорость, а не полную.'
      : ' Замер сделан при паузе видео.';
    if (report.playerError) report.verdict = 'Браузер сообщил об ошибке декодирования или чтения файла. Подробности — в отчёте; увеличение буфера не устраняет ошибку декодера.';
    if (this.mock) report.verdict = 'Мок-приёмник: видео и декодер выключены, измеряется только скачивание частей файла. '
      + (this.testing ? 'Идёт замер.' : this.speedError || (this.speed ? 'Замер завершён.' : 'Замер запустится автоматически.'));
    return report;
  }
  async testSpeed() {
    if (this.testing || !this.media) return;
    const generation = this.generation, media = this.media;
    const whilePlaying = !this.video.paused;
    this.testing = true; this.speedError = ''; this.speed = null; this.changed();
    const trials = [];
    try {
      let size = media.size;
      if (!(size > 0)) {
        const controller = new AbortController(); this.controller = controller;
        const timeout = setTimeout(() => controller.abort(), 12000);
        try {
          const response = await this.fetcher(media.url, {method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal: controller.signal});
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          size = Number(response.headers.get('Content-Length'));
          if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Mac не сообщил размер файла');
          media.size = size;
        } finally { clearTimeout(timeout); }
      }
      for (const fraction of [0, 0.3, 0.65]) {
        if (generation !== this.generation) return;
        const start = Math.floor(Math.max(0, size - 1) * fraction);
        const end = Math.min(size - 1, start + 8 * 1024 * 1024 - 1);
        const controller = new AbortController(); this.controller = controller;
        const timeout = setTimeout(() => controller.abort(), 12000);
        let reader;
        try {
          const begin = this.now();
          const response = await this.fetcher(media.url, {credentials: 'same-origin', cache: 'no-store',
            headers: {Range: `bytes=${start}-${end}`}, signal: controller.signal});
          if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${start}-${end}/${size}`) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Неверный ответ на Range: HTTP ${response.status}`);
          }
          let count = 0, firstByte = null;
          reader = response.body.getReader();
          while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            if (firstByte === null) firstByte = this.now() - begin;
            count += value.byteLength;
            if (count > end - start + 1) throw new Error('Mac прислал больше запрошенного диапазона');
          }
          if (count !== end - start + 1) throw new Error('Соединение оборвалось до конца диапазона');
          const elapsed = Math.max(1, this.now() - begin);
          trials.push({bytes: count, ms: elapsed, mbps: count * 8 / elapsed / 1000, ttfb: firstByte ?? elapsed});
        } finally { clearTimeout(timeout); if (reader) await reader.cancel().catch(() => {}); }
      }
      if (generation !== this.generation) return;
      this.speed = {at: this.now(), mediaID: media.id, whilePlaying,
        mbps: trials.reduce((n,t) => n+t.bytes, 0) * 8 / trials.reduce((n,t) => n+t.ms, 0) / 1000,
        minMbps: Math.min(...trials.map(t => t.mbps)), ttfb: Math.max(...trials.map(t => t.ttfb)), trials};
    } catch (error) {
      if (generation === this.generation) this.speedError = error.name === 'AbortError'
        ? 'Передача не завершилась за 12 с' : String(error.message).slice(0, 180);
    } finally {
      if (generation === this.generation) { this.testing = false; this.controller = null; this.changed(); }
    }
  }
}

class MKVPlayback {
  constructor(video, info, start, failed) {
    Object.assign(this, {video, info, failed});
    if (!globalThis.MediaSource?.isTypeSupported(info.type))
      throw new Error('Этот браузер не поддерживает поток MKV. Откройте страницу в браузере Quest.');
    this.source = new MediaSource();
    this.url = URL.createObjectURL(this.source);
    this.loaded = new Set();
    this.prefetched = new Map();
    this.startupTarget = start > 0 ? start : null;
    this.events = new AbortController();
    const options = {signal: this.events.signal};
    this.source.addEventListener('sourceopen', () => {
      if (this.buffer || this.stopped) return;
      try {
        this.buffer = this.source.addSourceBuffer(info.type);
        this.source.duration = info.duration;
        this.buffer.addEventListener('updateend', () => this.pump(), options);
        this.buffer.addEventListener('error', () => this.fail('source-buffer error'), options);
        this.pump();
      } catch (error) { this.fail(error.name); }
    }, options);
    for (const type of ['timeupdate', 'waiting', 'play', 'pause']) video.addEventListener(type, () => this.pump(), options);
    video.addEventListener('seeking', () => this.followCurrentTime(), options);
    video.src = this.url;
  }

  index(time) {
    return Math.max(0, Math.min(this.info.segmentCount - 1, Math.floor(time / this.info.segmentSeconds)));
  }

  get appendWindow() {
    return this.video.paused && !this.video.seeking ? 1 : 3;
  }

  seek(time) {
    const index = this.index(time);
    if (this.request && this.request.index !== index && !this.loaded.has(index) && !this.prefetched.has(index)) {
      this.request.controller.abort();
      this.request = null;
    }
    this.pump();
  }

  seekBeforeMetadata(time) {
    this.startupTarget = time;
    this.seek(time);
  }

  followCurrentTime() {
    this.startupTarget = null;
    this.seek(this.video.currentTime);
  }

  pump() {
    const {buffer} = this;
    if (this.stopped || this.error || !buffer || buffer.updating || this.source.readyState === 'closed') return;
    const index = this.index(this.startupTarget ?? this.video.currentTime);
    // Keep the decoder's window small. Leave the extra reserve as compressed
    // fragments so a slow request cannot block appending the next ready part.
    const readEnd = Math.min(this.info.segmentCount, index + 6);
    for (const part of this.prefetched.keys()) if (part < index || part >= readEnd) this.prefetched.delete(part);
    const first = Math.max(0, index - 2), after = Math.min(this.info.segmentCount, index + 4);
    const old = [...this.loaded].filter(part => part < first || part >= after);
    if (old.length) {
      const early = old.some(part => part < first);
      for (const part of old) if (early ? part < first : part >= after) this.loaded.delete(part);
      try {
        if (early) buffer.remove(0, first * this.info.segmentSeconds);
        else buffer.remove(after * this.info.segmentSeconds, this.info.duration + 1);
      } catch (error) { this.fail(error.name); }
      return;
    }
    const appendWindow = this.appendWindow;
    const appendEnd = Math.min(readEnd, index + appendWindow);
    for (let part = index; part < appendEnd; part++) {
      if (this.loaded.has(part)) continue;
      const data = this.prefetched.get(part);
      if (!data) break;
      try {
        buffer.timestampOffset = part * this.info.segmentSeconds;
        buffer.appendBuffer(data);
        this.loaded.add(part);
        this.prefetched.delete(part);
      } catch (error) { this.fail(`segment ${part}: ${error.name}`); }
      return;
    }
    if (!this.request) {
      const requestEnd = appendWindow === 1 ? appendEnd : readEnd;
      for (let part = index; part < requestEnd; part++) {
        if (this.loaded.has(part) || this.prefetched.has(part)) continue;
        if (part === this.deferredPart && part >= appendEnd) break;
        void this.fetchPart(part);
        return;
      }
    }
    if (index === this.info.segmentCount - 1 && this.loaded.has(index) && this.source.readyState === 'open') {
      try { this.source.endOfStream(); }
      catch { /* The browser can still be updating the source. */ }
    }
  }

  async fetchPart(index) {
    const controller = new AbortController();
    const request = this.request = {index, controller};
    try {
      let data, reason = 'network error';
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const response = await fetch(this.info.url + index, {cache: 'no-store', signal: controller.signal});
          if (response.ok) { data = await response.arrayBuffer(); break; }
          reason = 'HTTP ' + response.status;
          if (response.status < 500 && response.status !== 429) break;
        } catch {
          if (controller.signal.aborted) return;
          reason = 'network error';
        }
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        if (this.request !== request) return;
      }
      if (this.request !== request || this.stopped) return;
      if (!data) {
        const current = this.index(this.startupTarget ?? this.video.currentTime);
        // A speculative failure must not stop playback while ready parts remain.
        if (index >= current + this.appendWindow) this.deferredPart = index;
        else this.fail(`segment ${index}: ${reason}`);
        return;
      }
      if (this.deferredPart === index) this.deferredPart = null;
      this.prefetched.set(index, data);
    } catch (error) {
      if (!controller.signal.aborted && this.request === request) this.fail(`segment ${index}: ${error.name}`);
    } finally {
      if (this.request === request) {
        this.request = null;
        this.pump();
      }
    }
  }

  fail(reason) {
    if (this.error || this.stopped) return;
    this.error = reason;
    this.failed('Mac не смог подготовить фрагмент MKV. Проверьте, что файл доступен и FFmpeg работает.');
  }

  stop() {
    this.stopped = true;
    this.request?.controller.abort();
    this.events.abort();
    this.prefetched.clear();
    URL.revokeObjectURL(this.url);
  }
}

/* Receiver startup. */
const $ = id => document.getElementById(id);
const mockMode = typeof URLSearchParams !== 'undefined' && new URLSearchParams(location.search).get('mock') === '1';
const webVersion = document.querySelector('meta[name="questdrop-web-version"]')?.content;
const video = $('video');
const subtitleElements = new Map();
let mkvPlayback = null;
let paired = false, revision = -1, lastCommand = -1, status = 'ready';
let sessionID = null, transportID = -1, seekAppliedID = -1, pendingSeek = null;
let playAttempt = 0, autoplayBlocked = false, playError = false, syncInFlight = false;
let currentMedia = null, pairingBusy = false, wakeLock;
let deviceID = '';
let restoredPage = QuestDropHot.consume();
let webXRSupported = false;
const diagnostics = new PlaybackDiagnostics(video, {mock: mockMode});
$('video-shell').hidden = mockMode;
const vr = new QuestDropVR.VRPlayer(video, (state, message) => {
  const presenting = vr.active === true;
  $('video-shell').hidden = mockMode || presenting;
  video.controls = !presenting;
  $('vr-support').textContent = state === 'overlay-error' ? 'Меню и субтитры недоступны в этом VR-сеансе.'
    : state === 'error' ? message : '';
  refreshStatus();
  updateVRButton();
});
const statusNames = {ready: 'Готов', loading: 'Загрузка…', playing: 'Воспроизводится', paused: 'Пауза', blocked: 'Нажмите Play в плеере', waiting: 'Буферизация…', seeking: 'Перемотка…', ended: 'Просмотр завершён', error: 'Не удалось воспроизвести'};

function activeSubtitle() {
  return [...subtitleElements.entries()].find(([, {element}]) => element.track.mode === 'showing');
}

function updateSubtitle() {
  const element = activeSubtitle()?.[1].element;
  $('subtitle-error').textContent = element?.readyState === 3 ? 'Не удалось загрузить субтитры.' : '';
  const track = element?.track ?? Array.from(video.textTracks ?? []).find(item =>
    (item.kind === 'captions' || item.kind === 'subtitles') && item.mode === 'showing');
  vr.setSubtitleTrack?.(track ?? null);
}

function setSubtitles(tracks, requested) {
  const subtitles = mockMode ? [] : (tracks ?? []);
  if (!subtitles.length && !subtitleElements.size) return;
  if (requested === undefined && subtitles.length === subtitleElements.size && subtitles.every(item => {
    const old = subtitleElements.get(item.id)?.item;
    return old?.url === item.url && old.label === item.label && old.language === item.language;
  })) return;
  const selected = requested ?? activeSubtitle()?.[0];
  for (const [id, {element, item}] of subtitleElements) {
    if (subtitles.some(track => track.id === id && track.url === item.url && track.label === item.label
      && track.language === item.language)) continue;
    element.remove();
    subtitleElements.delete(id);
  }
  for (const item of subtitles) {
    if (subtitleElements.has(item.id)) continue;
    const element = document.createElement('track');
    element.kind = 'subtitles'; element.label = item.label; element.src = item.url;
    element.srclang = item.language ?? 'und';
    element.addEventListener('error', () => {
      if (activeSubtitle()?.[1].element === element) updateSubtitle();
    });
    subtitleElements.set(item.id, {item, element});
    video.append(element);
  }
  if (selected !== undefined) {
    for (const [key, {element}] of subtitleElements)
      element.track.mode = key === selected ? 'showing' : 'disabled';
  }
  updateSubtitle();
}

video.textTracks?.addEventListener('change', updateSubtitle);

async function api(path, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch(path, {method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body), signal: controller.signal});
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || 'Ошибка подключения'), {status: response.status});
    return data;
  } finally { clearTimeout(timeout); }
}
function setStatus(value) {
  status = value;
  $('playback-state').textContent = statusNames[value] || value;
  $('retry-mkv').hidden = !currentMedia?.mkv || mockMode || vr.active === true || value !== 'error';
}
// Media events are queued. A pause/ended event from the previous source must
// never label the newly loaded source: read the element's current state instead.
function refreshStatus() {
  setStatus(!currentMedia || mockMode ? 'ready' : video.error || playError ? 'error'
    : autoplayBlocked && video.paused ? 'blocked' : video.readyState === 0 ? 'loading'
    : video.ended ? 'ended' : video.seeking || pendingSeek ? 'seeking'
    : video.paused ? 'paused' : video.readyState < 3 ? 'waiting' : 'playing');
}
function pause() {
  ++playAttempt; autoplayBlocked = false; video.pause(); refreshStatus();
}
function applyPendingSeek() {
  if (!pendingSeek) return;
  if (video.readyState < 1 || !Number.isFinite(video.duration)) {
    mkvPlayback?.seekBeforeMetadata(pendingSeek.position);
    return;
  }
  try {
    video.currentTime = Math.min(Math.max(0, pendingSeek.position), video.duration);
    seekAppliedID = pendingSeek.id; pendingSeek = null;
    mkvPlayback?.followCurrentTime();
    $('media-error').textContent = '';
  } catch (error) {
    // Keep the latest target until metadata/seekable ranges become available.
    $('media-error').textContent = `Перемотка ещё не выполнена: ${error.message}`;
  }
  refreshStatus();
}
function connected(value, text) {
  $('dot').classList.toggle('online', value);
  $('connection').textContent = text;
}
if (location.protocol === 'https:') {
  const qr = $('connection-qr');
  qr.addEventListener('load', () => { qr.hidden = false; });
  qr.src = '/api/connection-qr.png';
}

function hasSpatialFormat(media) {
  return !!media && (media.projection !== 'flat' || media.stereo !== 'mono');
}

function showPairing() {
  paired = false;
  mkvPlayback?.stop(); mkvPlayback = null;
  setSubtitles([], '');
  video.pause(); video.removeAttribute('src'); video.load();
  currentMedia = null; revision = -1; lastCommand = -1;
  sessionID = null; pendingSeek = null; ++playAttempt;
  diagnostics.reset(null);
  vr.setMedia(null);
  updateVRButton();
  $('pairing').hidden = false; $('receiver').hidden = true;
  $('reconnecting').hidden = true;
  connected(false, 'Нужно подключить Quest');
}
async function play() {
  if (!currentMedia || mockMode) return;
  if (currentMedia.mkv && status === 'error') {
    const position = pendingSeek?.position ?? video.currentTime;
    if (!pendingSeek && position > 0) pendingSeek = {id: -1, position};
    playError = false;
    $('media-error').textContent = '';
    openMkv(position);
    video.load();
    if (playError) { refreshStatus(); return; }
  }
  const targetRevision = revision;
  const targetSession = sessionID, attempt = ++playAttempt;
  autoplayBlocked = false; playError = false;
  try {
    await video.play();
    if (revision === targetRevision && sessionID === targetSession && attempt === playAttempt) {
      refreshStatus();
    }
  } catch (error) {
    if (revision !== targetRevision || sessionID !== targetSession || attempt !== playAttempt || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') {
      autoplayBlocked = true; refreshStatus();
    } else {
      playError = true; refreshStatus();
      $('media-error').textContent = 'Видео не запускается. Проверьте кодек файла и соединение с Mac. Надёжный базовый вариант — MP4 с H.264 и AAC.';
    }
  }
}
function openMkv(start) {
  mkvPlayback?.stop(); mkvPlayback = null;
  try {
    mkvPlayback = new MKVPlayback(video, currentMedia.mkv, start, message => {
      playError = true;
      $('media-error').textContent = message;
      refreshStatus();
    });
  } catch (error) {
    playError = true;
    video.removeAttribute('src');
    $('media-error').textContent = error.message;
  }
}
function applyState(data) {
  paired = true;
  connected(true, `${data.device.name} · Mac подключён`);
  $('pairing').hidden = true; $('receiver').hidden = false; $('reconnecting').hidden = true;
  $('device-name').textContent = data.device.name;
  deviceID = data.device.id;
  if ((data.sessionID ?? null) !== sessionID || data.revision !== revision || data.media?.id !== currentMedia?.id) {
    const reconnecting = revision === -1;
    lastCommand = data.playback?.baseCommandID ?? -1;
    transportID = -1; seekAppliedID = -1; pendingSeek = null;
    ++playAttempt; autoplayBlocked = false; playError = false;
    const saved = reconnecting && restoredPage?.deviceID === deviceID
      && restoredPage?.mediaID === data.media?.id && restoredPage?.revision === data.revision
      && (!restoredPage.sessionID || restoredPage.sessionID === data.sessionID)
      ? restoredPage : null;
    mkvPlayback?.stop(); mkvPlayback = null;
    setSubtitles([], '');
    if (reconnecting) restoredPage = null;
    if (saved && Number.isSafeInteger(saved.commandID)) lastCommand = saved.commandID;
    revision = data.revision;
    sessionID = data.sessionID ?? null;
    currentMedia = data.media;
    diagnostics.reset(currentMedia?.mkv ? (mockMode ? null : {...currentMedia, size: 0}) : currentMedia);
    $('idle').hidden = !!currentMedia; $('player').hidden = !currentMedia;
    $('media-error').textContent = ''; $('retry-mkv').hidden = true;
    $('vr-support').textContent = '';
    video.pause();
    if (currentMedia) {
      if (saved) {
        if (Number.isFinite(saved.volume)) video.volume = Math.max(0, Math.min(1, saved.volume));
        if (typeof saved.muted === 'boolean') video.muted = saved.muted;
        if (Number.isFinite(saved.rate) && saved.rate >= 0.25 && saved.rate <= 4) video.playbackRate = saved.rate;
      }
      const resumeAt = saved && Number.isFinite(saved.position) ? saved.position : data.resumeAt;
      if (!mockMode && Number.isFinite(resumeAt) && resumeAt > 0)
        pendingSeek = {id: -1, position: resumeAt};
      setSubtitles(currentMedia.subtitles, saved?.subtitleID);
      if (mockMode) video.removeAttribute('src');
      else if (currentMedia.mkv) {
        openMkv(data.playback?.seek?.position ?? resumeAt ?? 0);
      } else video.src = currentMedia.url;
      video.load();
      vr.setMedia(mockMode ? null : currentMedia);
      setStatus(mockMode ? 'ready' : 'loading');
      const shouldPause = saved ? saved.paused : data.playback?.paused;
      if (shouldPause || playError) refreshStatus(); else void play();
      if (data.playback) {
        // Saved local state only overrides commands already seen by that page.
        transportID = saved && data.playback.transportID > saved.commandID ? -1 : data.playback.transportID;
      }
    } else {
      vr.setMedia(null);
      video.removeAttribute('src'); video.load(); setStatus('ready');
    }
  }
  if (currentMedia && data.media && (currentMedia.projection !== data.media.projection || currentMedia.stereo !== data.media.stereo)) {
    currentMedia = data.media; vr.setMedia(mockMode ? null : currentMedia);
    vr.rebuild?.();
  }
  if (currentMedia && data.media) setSubtitles(data.media.subtitles);
  updateVRButton();
  if (data.playback) {
    if (!mockMode) {
      if (data.playback.transportID > transportID) {
        transportID = data.playback.transportID;
        if (data.playback.paused) pause(); else void play();
      }
      const seek = data.playback.seek;
      if (seek && seek.id > seekAppliedID && (!pendingSeek || seek.id >= pendingSeek.id)) pendingSeek = seek;
      applyPendingSeek();
    }
    lastCommand = data.command.id;
  } else if (data.command.id !== lastCommand) {
    lastCommand = data.command.id;
    if (mockMode) return;
    switch (data.command.action) {
      case 'play': void play(); break;
      case 'pause': pause(); break;
      case 'seek': {
        pendingSeek = {id: data.command.id, position: data.command.position};
        applyPendingSeek();
        break;
      }
      case 'stop': pause(); break;
    }
  }
}
function receiverDiagnostics() {
  const report = diagnostics.report();
  if (mkvPlayback?.error) report.playerError = `MKV: ${mkvPlayback.error}`;
  const timing = vr.frameTiming;
  if (timing) {
    const target = Number.isFinite(timing.target) ? ` / ${timing.target} Гц` : '';
    const sourceRate = vr.videoFrameRate ? `Видео ≈ ${vr.videoFrameRate} кадр/с. ` : '';
    const available = Array.from(vr.session?.supportedFrameRates ?? []).slice(0, 10);
    const modes = available.length ? ` Режимы ${available.join(', ')} Гц.` : '';
    const submission = vr.presentationTiming;
    const videoTiming = submission
      ? `Подача видео: ${submission.fps.toFixed(1)} кадр/с, макс. пауза ${submission.maxGap.toFixed(1)} мс, макс. шаг видео ${submission.maxMediaGap.toFixed(1)} мс. `
      : 'Подача видео: замера пока нет. ';
    report.verdict = `WebXR: ${timing.fps.toFixed(1)} кадр/с${target}, макс. интервал ${timing.maxGap.toFixed(1)} мс.${modes} ${sourceRate}${videoTiming}${report.verdict}`;
  }
  if (/^[a-f0-9]{64}$/.test(webVersion)) report.verdict = `Страница ${webVersion.slice(0, 8)}. ${report.verdict}`;
  const pointerTrace = vr.overlay?.pointerTrace;
  if (pointerTrace && pointerTrace.length <= 540) report.verdict = `XRAY ${pointerTrace}\n${report.verdict}`;
  return {...report, fullscreen: !!(document.fullscreenElement || video.webkitDisplayingFullscreen || vr.session),
    visible: !document.hidden};
}

async function sync() {
  if (pairingBusy || syncInFlight) return;
  syncInFlight = true;
  applyPendingSeek(); refreshStatus();
  const started = performance.now();
  try {
    const data = await api('/api/sync', {protocol: 2, sessionID, mediaID: currentMedia?.id ?? null,
      revision, lastCommand, seekAppliedID,
      diagnostics: currentMedia ? receiverDiagnostics() : null,
      ...(!mockMode ? {status, vrActive: vr.active === true,
      position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      duration: Number.isFinite(video.duration) ? video.duration : 0} : {})});
    applyState(data);
    diagnostics.syncMs = performance.now() - started;
  } catch (error) {
    if (error.status === 410) {
      video.pause();
      vr.setMedia(null);
      location.reload();
    } else if (error.status === 401) {
      if (paired || $('pairing').hidden) showPairing();
    } else {
      diagnostics.syncMs = null;
      connected(false, 'Нет связи с Mac'); $('reconnecting').hidden = false;
    }
  } finally { syncInFlight = false; }
}
async function poll() { await sync(); setTimeout(poll, 1000); }
$('pair-form').addEventListener('submit', async event => {
  event.preventDefault(); pairingBusy = true;
  $('pair-button').disabled = true; $('pair-error').textContent = '';
  try {
    await api('/api/pair', {name: $('name').value, code: $('code').value});
    $('code').value = '';
    pairingBusy = false; await sync();
  } catch (error) { $('pair-error').textContent = error.message; }
  finally { pairingBusy = false; $('pair-button').disabled = false; }
});
$('retry-mkv').addEventListener('click', () => { if (status === 'error') void play(); });
function updateVRButton() {
  const button = $('enter-vr');
  const mode = currentMedia?.projection === 'flat' && currentMedia.stereo !== 'mono' ? '3D' : 'VR';
  const ready = video.readyState >= 1 && video.videoWidth > 0;
  $('vr-mode').textContent = mode;
  button.hidden = mockMode || !paired || (!vr.session && !vr.pending && !(webXRSupported && hasSpatialFormat(currentMedia)));
  button.toggleAttribute('data-active', vr.active === true);
  let label;
  if (vr.session) {
    button.disabled = vr.ending === true;
    label = vr.ending ? `Закрываем ${mode}…` : vr.active ? `Выйти из ${mode}` : `Отменить вход в ${mode}`;
  } else if (vr.pending) {
    button.disabled = true;
    label = `Входим в ${mode}…`;
  } else {
    button.disabled = button.hidden || !ready;
    label = ready ? `Смотреть в ${mode}` : 'Загружаем видео…';
  }
  button.title = label;
  button.setAttribute('aria-label', label);
}
async function enterVR() {
  if (vr.session) {
    const closing = vr.end();
    updateVRButton();
    await closing;
    return;
  }
  if (!webXRSupported || !hasSpatialFormat(currentMedia)) return;
  $('vr-support').textContent = '';
  try { const entering = vr.enter(); updateVRButton(); await entering; }
  catch (error) { $('vr-support').textContent = error.message; }
  finally { updateVRButton(); }
}
$('enter-vr').addEventListener('click', enterVR);
video.addEventListener('loadedmetadata', () => { applyPendingSeek(); refreshStatus(); updateVRButton(); });
vr.availability().then(value => { webXRSupported = value.supported; updateVRButton(); });
for (const event of ['playing', 'pause', 'waiting', 'ended', 'seeking', 'seeked', 'emptied', 'loadeddata']) {
  video.addEventListener(event, () => {
    if (!currentMedia) return;
    if (event === 'pause' && video.paused) ++playAttempt;
    refreshStatus();
    if (status === 'playing') $('media-error').textContent = '';
  });
}
video.addEventListener('error', () => {
  if (!currentMedia || !video.error) return;
  refreshStatus();
  $('media-error').textContent = currentMedia.mkv && video.error.message?.includes('URL safety check')
    ? 'Браузер не открыл поток MKV. Обновите страницу QuestDrop.'
    : 'Не удалось прочитать видео. Убедитесь, что файл остался на Mac и его кодек поддерживается Quest. Для проверки попробуйте MP4 H.264 + AAC.';
});
async function keepAwake() {
  if ('wakeLock' in navigator && document.visibilityState === 'visible') {
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* Optional on LAN HTTP. */ }
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void keepAwake(); });
void keepAwake();
const updater = new QuestDropHot.Updater({
  version: webVersion,
  capture: () => ({deviceID, mediaID: currentMedia?.id, revision, sessionID, commandID: lastCommand,
    position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    paused: video.paused, volume: video.volume, muted: video.muted, rate: video.playbackRate,
    subtitleID: activeSubtitle()?.[0] ?? ''}),
  busy: () => !!(vr.session || vr.pending || document.fullscreenElement || video.webkitDisplayingFullscreen
    || currentMedia && !video.paused && !video.ended && status !== 'error'
    || pairingBusy || document.activeElement?.closest('#pair-form')),
  notice: (visible, message) => {
    $('web-update').hidden = !visible;
    if (message) $('web-update').querySelector('span').textContent = message;
  }
});
$('apply-web-update').addEventListener('click', () => updater.apply());
function samplePlayback() {
  const total = diagnostics.sample(!document.hidden);
  if (!mockMode) vr.sampleVideoFrames(total, performance.now());
  setTimeout(samplePlayback, 1000);
}
samplePlayback();
updater.start();
void poll();
