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
    if (this.samples.length >= 5
        && !this.autoMeasured && !this.testing && !this.speed) {
      this.autoMeasured = true;
      void this.testSpeed();
    }
    if (this.video.paused && this.speed?.whilePlaying && !this.testing && !this.autoPausedMeasured) {
      this.autoPausedMeasured = true;
      void this.testSpeed();
    }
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

/* Receiver startup. */
const $ = id => document.getElementById(id);
const mockMode = typeof URLSearchParams !== 'undefined' && new URLSearchParams(location.search).get('mock') === '1';
const video = $('video');
let paired = false, revision = -1, lastCommand = -1, status = 'ready';
let sessionID = null, transportID = -1, seekAppliedID = -1, pendingSeek = null;
let playAttempt = 0, autoplayBlocked = false, playError = false, syncInFlight = false;
let currentMedia = null, pairingBusy = false, wakeLock;
let lastWaitingBuffer = null, hasPlayed = false;
let deviceID = '';
let restoredPage = QuestDropHot.consume();
let secureURL = null, vrSupport = {supported: false, reason: 'checking'};
const diagnostics = new PlaybackDiagnostics(video, {changed: renderDiagnostics, mock: mockMode});
$('mock-receiver').textContent = mockMode ? 'Вернуться к видео' : 'Мок-приёмник без видео';
$('mock-receiver').href = mockMode ? '/' : '/?mock=1';
$('video-shell').hidden = mockMode;
$('fullscreen').hidden = mockMode;
function renderDiagnostics() {
  const r = diagnostics.report();
  const f = (v, suffix, digits = 1) => Number.isFinite(v) ? `${v.toFixed(digits)}${suffix}` : '—';
  $('diagnostic-verdict').textContent = r.verdict;
  $('diag-speed').textContent = r.speedTesting ? 'Измеряем…' : r.speedError || `${f(r.downloadMbps, '')} / ${f(r.minDownloadMbps, ' Мбит/с')}`
    + (r.speedAgeSec === null ? ' · нажмите «Измерить»' : ` · ${Math.floor(r.speedAgeSec)} с назад`);
  $('diag-bitrate').textContent = f(r.bitrateMbps, ' Мбит/с');
  $('diag-buffer').textContent = `${f(r.bufferSec, '')} / ${f(r.minBufferSec, ' с')}`;
  $('diag-stalls').textContent = `${r.stalls} / ${f(r.stalledSeconds, ' с')}`
    + (r.lastStallIntervalSec === null ? '' : ` · интервал ${f(r.lastStallIntervalSec, ' с')}`);
  $('diag-frames').textContent = `${f(r.droppedRecentPct, '%')} · всего ${r.droppedFrames ?? '—'} / ${r.totalFrames ?? '—'}`;
  $('diag-latency').textContent = `${f(r.syncMs, '')} / ${f(r.ttfbMs, ' мс')}`;
  $('test-speed').disabled = r.speedTesting || !currentMedia;
  if (!$('diagnostic-report').hidden) $('diagnostic-report').textContent = JSON.stringify(r, null, 2);
  const canvas = $('buffer-chart'), ctx = canvas.getContext?.('2d');
  if (!ctx) return;
  const w = canvas.width, h = canvas.height, now = performance.now();
  const samples = diagnostics.samples;
  const max = Math.max(10, ...samples.map(s => s.buffer));
  ctx.clearRect(0, 0, w, h); ctx.font = '12px sans-serif'; ctx.lineWidth = 1;
  for (const fraction of [0, 0.5, 1]) {
    const y = h - 22 - fraction * (h - 36);
    ctx.strokeStyle = '#353b49'; ctx.beginPath(); ctx.moveTo(42, y); ctx.lineTo(w, y); ctx.stroke();
    ctx.fillStyle = '#aeb2c0'; ctx.fillText(`${Math.round(max * fraction)} с`, 2, y + 4);
  }
  const x = at => 42 + (w - 42) * Math.max(0, 1 - (now - at) / 90000);
  ctx.strokeStyle = '#c8e6a4'; ctx.lineWidth = 2; ctx.beginPath();
  samples.forEach((s, i) => { const y = h - 22 - s.buffer / max * (h - 36); if (!i) ctx.moveTo(x(s.at), y); else ctx.lineTo(x(s.at), y); });
  ctx.stroke(); ctx.fillStyle = '#ffb7b3';
  for (const stall of diagnostics.stalls) if (now - stall.at <= 90000) ctx.fillRect(x(stall.at), h - 18, 3, 12);
}
const vr = new QuestDropVR.VRPlayer(video, (state, message) => {
  if (state === 'error') $('vr-support').textContent = message;
  else if (state === 'active') $('vr-support').textContent = 'VR включён: изображение разделено по глазам.';
  else if (state === 'ended') $('vr-support').textContent = 'VR-сеанс завершён. Можно войти снова.';
  updateVRButton();
});
const projectionNames = {flat: 'Плоское видео', vr180: '180°', vr360: '360°'};
const stereoNames = {mono: 'Моно', sbs: '3D · слева/справа (SBS)', tb: '3D · сверху/снизу (TB)'};
const statusNames = {ready: 'Готов', loading: 'Загрузка…', playing: 'Воспроизводится', paused: 'Пауза', blocked: 'Нажмите «Смотреть»', waiting: 'Буферизация…', seeking: 'Перемотка…', ended: 'Просмотр завершён', error: 'Не удалось воспроизвести'};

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
  if (!pendingSeek || video.readyState < 1 || !Number.isFinite(video.duration)) return;
  try {
    video.currentTime = Math.min(Math.max(0, pendingSeek.position), video.duration);
    seekAppliedID = pendingSeek.id; pendingSeek = null;
    $('media-error').textContent = '';
  } catch (error) {
    // Keep the latest target until metadata/seekable ranges become available.
    $('media-error').textContent = `Перемотка ещё не выполнена: ${error.message}`;
  }
  refreshStatus();
}
function bufferAhead() {
  const position = video.currentTime;
  const ranges = video.buffered;
  if (!Number.isFinite(position) || !ranges) return 0;
  // Only the contiguous range containing the playhead can feed playback.
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= position && position <= ranges.end(i))
      return Math.max(0, ranges.end(i) - position);
  }
  return 0;
}
function updatePlaybackStats() {
  if (!currentMedia) return;
  $('buffer-state').textContent = `Буфер: ${bufferAhead().toFixed(1)} с вперёд`;
  try {
    const quality = video.getVideoPlaybackQuality?.();
    $('frame-state').textContent = quality && Number.isFinite(quality.totalVideoFrames)
      ? `Пропуски кадров: ${quality.droppedVideoFrames} / ${quality.totalVideoFrames}` : '';
  } catch { $('frame-state').textContent = ''; }
  $('playback-diagnostic').hidden = lastWaitingBuffer === null;
  if (lastWaitingBuffer !== null) {
    $('playback-diagnostic').textContent = `При последнем ожидании данных буфер был ${lastWaitingBuffer.toFixed(1)} с. `
      + 'Если запас падает к нулю — данные не успевают поступать. Если запас есть, но растут пропуски кадров — проверьте воспроизведение файла и нагрузку шлема.';
  }
}
function connected(value, text) {
  $('dot').classList.toggle('online', value);
  $('connection').textContent = text;
}
function showPairing() {
  paired = false;
  video.pause(); video.removeAttribute('src'); video.load();
  currentMedia = null; revision = -1; lastCommand = -1;
  sessionID = null; pendingSeek = null; ++playAttempt;
  diagnostics.reset(null);
  vr.setMedia(null);
  $('pairing').hidden = false; $('receiver').hidden = true;
  $('reconnecting').hidden = true;
  connected(false, 'Нужно подключить Quest');
}
async function play() {
  if (!currentMedia || mockMode) return;
  const targetRevision = revision;
  const targetSession = sessionID, attempt = ++playAttempt;
  autoplayBlocked = false; playError = false;
  try {
    await video.play();
    if (revision === targetRevision && sessionID === targetSession && attempt === playAttempt) {
      $('play-prompt').hidden = true; refreshStatus();
    }
  } catch (error) {
    if (revision !== targetRevision || sessionID !== targetSession || attempt !== playAttempt || error.name === 'AbortError') return;
    if (error.name === 'NotAllowedError') {
      autoplayBlocked = true; refreshStatus(); $('play-prompt').hidden = false;
    } else {
      playError = true; refreshStatus();
      $('media-error').textContent = 'Видео не запускается. Проверьте кодек файла и соединение с Mac. Надёжный базовый вариант — MP4 с H.264 и AAC.';
    }
  }
}
function applyState(data) {
  paired = true;
  connected(true, `${data.device.name} · Mac подключён`);
  $('pairing').hidden = true; $('receiver').hidden = false; $('reconnecting').hidden = true;
  $('device-name').textContent = data.device.name;
  deviceID = data.device.id;
  secureURL = data.secureURL;
  updateVRButton();
  if ((data.sessionID ?? null) !== sessionID || data.revision !== revision || data.media?.id !== currentMedia?.id) {
    const reconnecting = revision === -1;
    lastCommand = data.playback?.baseCommandID ?? -1;
    transportID = -1; seekAppliedID = -1; pendingSeek = null;
    ++playAttempt; autoplayBlocked = false; playError = false;
    const saved = reconnecting && restoredPage?.deviceID === deviceID
      && restoredPage?.mediaID === data.media?.id && restoredPage?.revision === data.revision
      && (!restoredPage.sessionID || restoredPage.sessionID === data.sessionID)
      ? restoredPage : null;
    if (reconnecting) restoredPage = null;
    if (saved && Number.isSafeInteger(saved.commandID)) lastCommand = saved.commandID;
    revision = data.revision;
    sessionID = data.sessionID ?? null;
    currentMedia = data.media;
    diagnostics.reset(currentMedia);
    lastWaitingBuffer = null;
    hasPlayed = false;
    $('playback-diagnostic').hidden = true;
    $('idle').hidden = !!currentMedia; $('player').hidden = !currentMedia;
    $('media-error').textContent = ''; $('play-prompt').hidden = true;
    video.pause();
    if (currentMedia) {
      $('title').textContent = currentMedia.name;
      const mode = `${projectionNames[currentMedia.projection]} · ${stereoNames[currentMedia.stereo]}`;
      $('format').textContent = mode;
      $('vr-mode').textContent = `Формат файла: ${mode}`;
      $('vr-hint').hidden = mockMode || currentMedia.projection === 'flat' && currentMedia.stereo === 'mono';
      if (saved) {
        if (Number.isFinite(saved.volume)) video.volume = Math.max(0, Math.min(1, saved.volume));
        if (typeof saved.muted === 'boolean') video.muted = saved.muted;
        if (Number.isFinite(saved.rate) && saved.rate >= 0.25 && saved.rate <= 4) video.playbackRate = saved.rate;
      }
      const resumeAt = saved && Number.isFinite(saved.position) ? saved.position : data.resumeAt;
      if (!mockMode && Number.isFinite(resumeAt) && resumeAt > 0)
        pendingSeek = {id: -1, position: resumeAt};
      if (!mockMode) video.src = currentMedia.url;
      else video.removeAttribute('src');
      video.load();
      vr.setMedia(mockMode ? null : currentMedia);
      updateVRButton();
      setStatus(mockMode ? 'ready' : 'loading');
      const shouldPause = saved ? saved.paused : data.playback?.paused;
      if (shouldPause) refreshStatus(); else void play();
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
    const mode = `${projectionNames[currentMedia.projection]} · ${stereoNames[currentMedia.stereo]}`;
    $('format').textContent = mode; $('vr-mode').textContent = `Формат файла: ${mode}`;
    $('vr-hint').hidden = mockMode || currentMedia.projection === 'flat' && currentMedia.stereo === 'mono';
  }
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
async function sync() {
  updatePlaybackStats();
  if (pairingBusy || syncInFlight) return;
  syncInFlight = true;
  applyPendingSeek(); refreshStatus();
  const started = performance.now();
  try {
    const data = await api('/api/sync', {protocol: 2, sessionID, mediaID: currentMedia?.id ?? null,
      revision, lastCommand, seekAppliedID,
      diagnostics: currentMedia ? {...diagnostics.report(),
        fullscreen: !!(document.fullscreenElement || video.webkitDisplayingFullscreen || vr.session),
        visible: !document.hidden, playerError: video.error ? `${video.error.code}: ${video.error.message || ''}`.slice(0, 200) : ''} : null,
      ...(!mockMode ? {status, vrActive: !!vr.session,
      position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      duration: Number.isFinite(video.duration) ? video.duration : 0} : {})});
    applyState(data);
    diagnostics.syncMs = performance.now() - started;
    $('diagnostic-sharing').textContent = data.diagnosticsSupported
      ? 'Измерения передаются только в приложение на Mac. Диагностический отчёт доступен на этом Mac для разбора проблемы.'
      : 'Измерения пока видны только на этой странице. Для передачи отчёта на Mac нужна обновлённая версия приложения.';
  } catch (error) {
    if (error.status === 401) {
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
$('play').addEventListener('click', () => { void play(); });
function updateVRButton() {
  const button = $('enter-vr');
  if (vr.session) { button.disabled = false; button.textContent = 'Выйти из VR'; return; }
  if (vr.pending) { button.disabled = true; button.textContent = 'Входим в VR…'; return; }
  if (vrSupport.supported) {
    button.disabled = !video.videoWidth; button.textContent = 'WebXR: смотреть в VR';
  } else {
    button.disabled = true; button.textContent = 'Дополнительный WebXR недоступен';
    $('vr-support').textContent = vrSupport.reason === 'https'
      ? 'Обычный плеер работает по HTTP. Дополнительный WebXR требует защищённого контекста; автоматический переход на HTTPS отключён.'
      : 'WebXR Media Layers на этом устройстве недоступны. Обычный плеер продолжает работать.';
  }
}
async function enterVR() {
  if (vr.session) { await vr.end(); return; }
  if (!vrSupport.supported) return;
  $('vr-support').textContent = '';
  try { const entering = vr.enter(); updateVRButton(); await entering; }
  catch (error) { $('vr-support').textContent = error.message; }
  finally { updateVRButton(); }
}
$('enter-vr').addEventListener('click', enterVR);
video.addEventListener('loadedmetadata', () => { applyPendingSeek(); refreshStatus(); updateVRButton(); });
vr.availability().then(value => { vrSupport = value; updateVRButton(); });
$('fullscreen').addEventListener('click', async () => {
  try {
    // Fullscreen must be requested in the user gesture, before awaiting play().
    if (video.requestFullscreen) await video.requestFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    else throw new Error('unsupported');
    if (video.paused) void play();
  } catch {
    $('media-error').textContent = 'Используйте кнопку полного экрана в стандартных элементах управления видео.';
  }
});
for (const event of ['playing', 'pause', 'waiting', 'ended', 'seeking', 'seeked', 'emptied', 'loadeddata']) {
  video.addEventListener(event, () => {
    if (!currentMedia) return;
    if (event === 'pause' && video.paused) ++playAttempt;
    refreshStatus();
    if (event === 'waiting' && hasPlayed && !video.seeking && !video.paused) lastWaitingBuffer = bufferAhead();
    if (event === 'playing' && !video.paused && video.readyState >= 3) hasPlayed = true;
    updatePlaybackStats();
    if (status === 'playing') { $('play-prompt').hidden = true; $('media-error').textContent = ''; }
  });
}
for (const event of ['progress', 'loadeddata', 'seeked']) video.addEventListener(event, updatePlaybackStats);
video.addEventListener('error', () => {
  if (!currentMedia || !video.error) return;
  refreshStatus();
  $('media-error').textContent = 'Не удалось прочитать видео. Убедитесь, что файл остался на Mac и его кодек поддерживается Quest. Для проверки попробуйте MP4 H.264 + AAC.';
});
async function keepAwake() {
  if ('wakeLock' in navigator && document.visibilityState === 'visible') {
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* Optional on LAN HTTP. */ }
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void keepAwake(); });
void keepAwake();
const updater = new QuestDropHot.Updater({
  version: document.querySelector('meta[name="questdrop-web-version"]')?.content,
  capture: () => ({deviceID, mediaID: currentMedia?.id, revision, sessionID, commandID: lastCommand,
    position: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    paused: video.paused, volume: video.volume, muted: video.muted, rate: video.playbackRate}),
  busy: () => !!(vr.session || vr.pending || document.fullscreenElement || video.webkitDisplayingFullscreen
    || currentMedia && !video.paused && !video.ended
    || pairingBusy || document.activeElement?.closest('#pair-form')),
  notice: (visible, message) => {
    $('web-update').hidden = !visible;
    if (message) $('web-update').querySelector('span').textContent = message;
  }
});
$('apply-web-update').addEventListener('click', () => updater.apply());
$('test-speed').addEventListener('click', () => { void diagnostics.testSpeed(); });
$('show-report').addEventListener('click', () => {
  $('diagnostic-report').hidden = !$('diagnostic-report').hidden;
  renderDiagnostics();
});
function samplePlayback() {
  diagnostics.sample(!document.hidden);
  setTimeout(samplePlayback, 1000);
}
samplePlayback();
updater.start();
void poll();
