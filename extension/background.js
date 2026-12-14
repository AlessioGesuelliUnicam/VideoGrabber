// Video Grabber — service worker
// Rileva i media dalle richieste di rete, li tiene per scheda e gestisce i download
// tramite il Native Messaging Host (ffmpeg / yt-dlp) sul Mac.

import { parseM3U8, parseMPD } from './parsers.js';

const HOST_NAME = 'com.alessio.videograbber';
const MIN_FILE_SIZE = 400 * 1024; // sotto questa soglia mp4/webm sono quasi sempre anteprime o pubblicità

const DEFAULT_SETTINGS = {
  outdir: '~/Downloads',
  preferH264: true,         // yt-dlp: preferisce H.264 per compatibilità con QuickTime
  ytdlpBrowserCookies: false, // yt-dlp: usa i cookie di Chrome (chiede accesso al portachiavi)
  fragments: 'auto'          // HLS: segmenti in parallelo ('auto' = si adatta al server)
};

const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];
const DASH_TYPES = ['application/dash+xml'];
const PLAYLIST_EXT = /\.(m3u8)(\?|#|$)/i;
const DASH_EXT = /\.(mpd)(\?|#|$)/i;
const FILE_EXT = /\.(mp4|m4v|webm|mov|mkv|flv|mp3|m4a|aac|ogg|oga|opus|wav)(\?|#|$)/i;
const SEGMENT_EXT = /\.(ts|m4s|m4f|m4v?f|cmfv|cmfa|aac|vtt|webvtt)(\?|#|$)/i;
const SEGMENT_HINT = /(\/|[?&_-])(seg(ment)?|frag(ment)?|chunk|range|init)[-_=]?\d*/i;

// ───────────────────────── stato ─────────────────────────

const mediaCache = new Map();        // tabId -> array di item
const requestHeaders = new Map();    // requestId -> {referer, origin, extra}
const tabLocks = new Map();          // tabId -> Promise (serializza le scritture)
let jobs = null;                     // jobId -> job (caricato pigramente)

function withTabLock(tabId, fn) {
  const prev = tabLocks.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn);
  tabLocks.set(tabId, next.catch(() => {}));
  return next;
}

async function getMedia(tabId) {
  if (mediaCache.has(tabId)) return mediaCache.get(tabId);
  const key = `media_${tabId}`;
  const stored = (await chrome.storage.session.get(key))[key] || [];
  mediaCache.set(tabId, stored);
  return stored;
}

async function saveMedia(tabId, list) {
  mediaCache.set(tabId, list);
  await chrome.storage.session.set({ [`media_${tabId}`]: list });
  updateBadge(tabId, list);
  broadcast({ type: 'media-updated', tabId });
}

async function clearMedia(tabId) {
  mediaCache.delete(tabId);
  await chrome.storage.session.remove(`media_${tabId}`);
  updateBadge(tabId, []);
}

function updateBadge(tabId, list) {
  const n = list.filter(i => !i.hidden).length;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f6fed' }).catch(() => {});
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function loadJobs() {
  if (jobs) return jobs;
  const { jobs: stored } = await chrome.storage.session.get('jobs');
  jobs = new Map(Object.entries(stored || {}));
  // dopo un riavvio del service worker i job "in corso" non hanno più un processo collegato
  for (const j of jobs.values()) {
    if (j.status === 'running' || j.status === 'queued') {
      if (!hostPort) { j.status = 'error'; j.message = 'Interrotto (estensione riavviata)'; }
    }
  }
  return jobs;
}

let saveJobsTimer = null;
function persistJobs() {
  clearTimeout(saveJobsTimer);
  saveJobsTimer = setTimeout(() => {
    chrome.storage.session.set({ jobs: Object.fromEntries(jobs) });
  }, 250);
  broadcast({ type: 'jobs-updated' });
}

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {}); // nessun popup aperto = errore innocuo
}

// ───────────────────────── rilevamento ─────────────────────────

// Parametri che cambiano tra una richiesta e l'altra della stessa risorsa (token, scadenze, cache-buster)
const VOLATILE_PARAMS = /^(token|edge|expires?|exp|h|b|sig|signature|st|e|t|ts|_|cb|nocache|rnd|random|hdnts|hdnea|policy|key-pair-id)$/i;

function urlParts(u) {
  try {
    const x = new URL(u);
    const params = [...x.searchParams.entries()].filter(([k]) => !VOLATILE_PARAMS.test(k));
    return { base: x.origin + x.pathname, params: new Map(params) };
  } catch {
    return { base: u, params: new Map() };
  }
}

// true se a e b sono la stessa risorsa: stesso percorso e parametri "stabili" uguali,
// oppure i parametri di uno sono un sottoinsieme di quelli dell'altro (il player ne aggiunge qualcuno)
function sameResource(a, b) {
  if (a === b) return true;
  const A = urlParts(a), B = urlParts(b);
  if (A.base !== B.base) return false;
  const [small, big] = A.params.size <= B.params.size ? [A.params, B.params] : [B.params, A.params];
  for (const [k, v] of small) if (big.get(k) !== v) return false;
  return true;
}

function sameStable(a, b) {
  const A = urlParts(a), B = urlParts(b);
  if (A.base !== B.base || A.params.size !== B.params.size) return false;
  for (const [k, v] of A.params) if (B.params.get(k) !== v) return false;
  return true;
}

// stesso percorso e nessun parametro "stabile" in conflitto (stessa chiave, valore diverso)
function compatibleResource(a, b) {
  const A = urlParts(a), B = urlParts(b);
  if (A.base !== B.base) return false;
  for (const [k, v] of A.params) if (B.params.has(k) && B.params.get(k) !== v) return false;
  return true;
}

// url appartiene al master `item`? (una delle sue varianti, oppure stesso percorso del master:
// alcuni player, es. vixcloud, chiedono la variante su /playlist/<id> con parametri diversi)
function isChildOf(url, item) {
  if (!item.childUrls) return false;
  if (item.childUrls.some(c => sameResource(c, url))) return true;
  if (compatibleResource(item.url, url)) return true;
  return item.childUrls.some(c => compatibleResource(c, url));
}

// Header che il browser aggiunge da solo: non servono (o li gestiamo a parte).
// Tutto il resto (X-API-Key, X-Client-UA, Authorization…) è stato messo dal player e va replicato.
const STANDARD_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length',
  'cookie', 'dnt', 'host', 'if-match', 'if-modified-since', 'if-none-match', 'if-range',
  'if-unmodified-since', 'origin', 'pragma', 'priority', 'purpose', 'range', 'referer', 'te',
  'upgrade-insecure-requests', 'user-agent', 'x-client-data', 'x-browser-channel',
  'x-browser-copyright', 'x-browser-validation', 'x-browser-year',
]);

function customHeaders(headers) {
  const out = {};
  let n = 0;
  for (const h of headers || []) {
    const name = h.name.toLowerCase();
    if (STANDARD_HEADERS.has(name) || name.startsWith('sec-') || name.startsWith(':')) continue;
    if (h.value == null) continue;
    out[h.name] = h.value;
    n++;
  }
  return n ? out : null;
}

function headerValue(headers, name) {
  const h = headers?.find(x => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function classify(url, contentType) {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  const path = url.split('?')[0];

  if (HLS_TYPES.includes(ct) || PLAYLIST_EXT.test(path)) return 'hls';
  if (DASH_TYPES.includes(ct) || DASH_EXT.test(path)) return 'dash';
  if (SEGMENT_EXT.test(path)) return null;
  if (ct === 'video/mp2t' || ct === 'video/iso.segment') return null;
  if (ct.startsWith('video/') || ct.startsWith('audio/') || FILE_EXT.test(path)) {
    if (SEGMENT_HINT.test(url) && !FILE_EXT.test(path)) return null;
    return 'file';
  }
  return null;
}

function fileSize(details) {
  const range = headerValue(details.responseHeaders, 'content-range'); // bytes 0-1/12345
  if (range) {
    const total = Number(range.split('/')[1]);
    if (total) return total;
  }
  return Number(headerValue(details.responseHeaders, 'content-length')) || 0;
}

function stripRange(url) {
  // alcuni player chiedono lo stesso file a pezzi con ?range=… o &bytestart=…
  try {
    const u = new URL(url);
    ['range', 'bytestart', 'byteend', 'rn', 'rbuf'].forEach(p => u.searchParams.delete(p));
    return u.href;
  } catch { return url; }
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0) return;
    const referer = headerValue(d.requestHeaders, 'referer');
    const origin = headerValue(d.requestHeaders, 'origin');
    const extra = customHeaders(d.requestHeaders);
    if (referer || origin || extra) requestHeaders.set(d.requestId, { referer, origin, extra });
    if (requestHeaders.size > 2000) requestHeaders.delete(requestHeaders.keys().next().value);
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    const hdrs = requestHeaders.get(d.requestId) || {};
    requestHeaders.delete(d.requestId);
    if (d.tabId < 0) return;
    if (d.statusCode !== 200 && d.statusCode !== 206) return;
    if (d.url.startsWith('blob:') || d.url.startsWith('data:')) return;

    const contentType = headerValue(d.responseHeaders, 'content-type');
    const kind = classify(d.url, contentType);
    if (!kind) return;

    const size = kind === 'file' ? fileSize(d) : 0;
    if (kind === 'file' && size && size < MIN_FILE_SIZE) return;

    onMediaDetected(d.tabId, {
      url: kind === 'file' ? stripRange(d.url) : d.url,
      kind,
      mime: contentType.split(';')[0],
      size,
      referer: hdrs.referer || d.initiator || '',
      origin: hdrs.origin || '',
      extraHeaders: hdrs.extra || null,
      frameUrl: d.documentUrl || '',
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders', 'extraHeaders']
);

async function onMediaDetected(tabId, info) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;

  const added = await withTabLock(tabId, async () => {
    const list = await getMedia(tabId);
    // stesso media già presente (anche se con token o parametri volatili diversi)
    if (list.some(i => i.url === info.url || (i.kind === info.kind && sameStable(i.url, info.url)))) return null;
    // una variante di un master già noto: non va mostrata
    const isChild = list.some(i => isChildOf(info.url, i));
    const item = {
      id: crypto.randomUUID(),
      ...info,
      pageUrl: tab.url,
      title: tab.title || 'video',
      detectedAt: Date.now(),
      hidden: isChild,
      status: info.kind === 'file' ? 'ready' : 'analyzing',
    };
    list.push(item);
    await saveMedia(tabId, list);
    return item;
  });

  if (added && (added.kind === 'hls' || added.kind === 'dash')) {
    analyzeManifest(tabId, added.id);
  }
}

async function analyzeManifest(tabId, itemId) {
  const list = await getMedia(tabId);
  const item = list.find(i => i.id === itemId);
  if (!item) return;

  let patch = { status: 'ready' };
  try {
    const res = await fetch(item.url, {
      credentials: 'include',
      cache: 'no-store',
      headers: item.extraHeaders || {},
      referrer: item.referer || undefined,
      referrerPolicy: 'unsafe-url',
    }).catch(() => fetch(item.url, { credentials: 'include', cache: 'no-store' }));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();

    if (item.kind === 'hls') {
      const p = parseM3U8(text, res.url || item.url);
      if (!p.valid || p.isSubtitle) {
        patch = { status: 'ready', hidden: true }; // non era una vera playlist, o sono solo sottotitoli
      } else if (p.isMaster) {
        const childUrls = [
          ...p.variants.map(v => v.url),
          ...Object.values(p.audios).flat().map(a => a.url),
          ...p.otherMedia,
        ];
        patch = {
          status: 'ready',
          variants: p.variants.map(v => ({ label: v.label, url: v.url, audioUrl: v.audioUrl || null, height: v.height })),
          encryption: p.encryption,
          childUrls,
        };
      } else {
        patch = {
          status: 'ready',
          duration: Math.round(p.duration),
          isLive: p.isLive,
          encryption: p.encryption,
        };
      }
    } else {
      const p = parseMPD(text);
      if (!p.valid) patch = { status: 'ready', hidden: true };
      else patch = {
        status: 'ready',
        duration: Math.round(p.duration),
        isLive: p.isLive,
        encryption: p.encryption,
        heights: p.heights,
      };
    }
  } catch (e) {
    // fetch fallita (es. serve un Referer particolare): lo lasciamo comunque scaricabile
    patch = { status: 'ready', analyzeError: String(e.message || e) };
  }

  await withTabLock(tabId, async () => {
    const cur = await getMedia(tabId);
    const it = cur.find(i => i.id === itemId);
    if (!it) return;
    Object.assign(it, patch);
    // se è un master, nasconde le varianti già comparse
    if (patch.childUrls) {
      for (const other of cur) {
        if (other !== it && !other.childUrls && isChildOf(other.url, it)) other.hidden = true;
      }
    }
    await saveMedia(tabId, cur);
  });
}

// pulizia quando la scheda cambia pagina o viene chiusa
// nuovo documento nella scheda (navigazione o ricarica): si riparte da zero
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId >= 0) withTabLock(d.tabId, () => clearMedia(d.tabId));
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);
// navigazioni senza ricarica (siti a pagina singola) cambiano solo l'URL
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    withTabLock(tabId, async () => {
      const list = await getMedia(tabId);
      // tiene solo ciò che è stato rilevato negli ultimi 3 secondi (appartiene già alla nuova pagina)
      const recent = list.filter(i => Date.now() - i.detectedAt < 3000);
      if (recent.length !== list.length) await saveMedia(tabId, recent);
    });
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  withTabLock(tabId, () => clearMedia(tabId)).then(() => tabLocks.delete(tabId));
});

// ───────────────────────── native host ─────────────────────────

let hostPort = null;
let hostInfo = null;
const pendingPings = [];

function connectHost() {
  if (hostPort) return hostPort;
  try {
    hostPort = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    hostPort = null;
    throw e;
  }
  hostPort.onMessage.addListener(onHostMessage);
  hostPort.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || 'Host disconnesso';
    hostPort = null;
    hostInfo = null;
    while (pendingPings.length) pendingPings.shift()({ ok: false, error: err });
    if (jobs) {
      let changed = false;
      for (const j of jobs.values()) {
        if (j.status === 'running' || j.status === 'queued') {
          j.status = 'error';
          j.message = err;
          changed = true;
        }
      }
      if (changed) persistJobs();
    }
  });
  return hostPort;
}

function pingHost() {
  return new Promise((resolve) => {
    try {
      connectHost();
    } catch (e) {
      resolve({ ok: false, error: String(e.message || e) });
      return;
    }
    const timer = setTimeout(() => {
      const idx = pendingPings.indexOf(done);
      if (idx >= 0) pendingPings.splice(idx, 1);
      resolve({ ok: false, error: 'Nessuna risposta dall\'host' });
    }, 4000);
    function done(r) { clearTimeout(timer); resolve(r); }
    pendingPings.push(done);
    hostPort.postMessage({ cmd: 'ping' });
  });
}

async function onHostMessage(msg) {
  if (msg.type === 'pong') {
    hostInfo = msg;
    while (pendingPings.length) pendingPings.shift()({ ok: true, ...msg });
    // se nessun job è attivo, chiude la connessione dopo il ping per non tenere vivo l'host
    maybeDisconnectIdle();
    return;
  }
  await loadJobs();
  const job = msg.jobId && jobs.get(msg.jobId);
  if (!job) return;

  if (msg.type === 'started') {
    job.status = 'running';
    job.output = msg.output || job.output;
    if (msg.engine) job.engineLabel = msg.engine;
  } else if (msg.type === 'progress') {
    job.status = 'running';
    if (msg.percent != null) job.percent = msg.percent;
    job.speed = msg.speed || '';
    job.eta = msg.eta || '';
    job.detail = msg.detail || '';
    if (msg.warning) job.warning = msg.warning;
  } else if (msg.type === 'done') {
    job.status = 'done';
    job.percent = 100;
    job.output = msg.path;
    job.speed = job.eta = job.detail = '';
    job.finishedAt = Date.now();
    if (msg.autoConnections && msg.connections && job.siteHost) {
      rememberConnections(job.siteHost, msg.connections);
    }
  } else if (msg.type === 'error') {
    job.status = 'error';
    job.message = msg.message;
    job.finishedAt = Date.now();
  } else if (msg.type === 'cancelled') {
    job.status = 'cancelled';
    job.finishedAt = Date.now();
  }
  persistJobs();
  if (msg.type === 'done' || msg.type === 'error' || msg.type === 'cancelled') maybeDisconnectIdle();
}

function maybeDisconnectIdle() {
  if (!hostPort || !jobs) return;
  const active = [...jobs.values()].some(j => j.status === 'running' || j.status === 'queued');
  if (!active && pendingPings.length === 0) {
    setTimeout(() => {
      const stillActive = jobs && [...jobs.values()].some(j => j.status === 'running' || j.status === 'queued');
      if (!stillActive && hostPort && pendingPings.length === 0) {
        hostPort.disconnect();
        hostPort = null;
      }
    }, 3000);
  }
}

// modalità automatica: ricorda per ogni sito quante connessioni ha retto l'ultima volta
async function rememberConnections(host, n) {
  const { learnedConnections = {} } = await chrome.storage.local.get('learnedConnections');
  learnedConnections[host] = n;
  await chrome.storage.local.set({ learnedConnections });
}

async function autoStartFor(host) {
  const { learnedConnections = {} } = await chrome.storage.local.get('learnedConnections');
  const n = learnedConnections[host];
  // riparte dal doppio dell'ultimo valore buono, così riprova a salire se il server lo consente
  return n ? Math.min(32, n * 2) : 16;
}

function siteHostOf(item) {
  try { return new URL(item.pageUrl || item.url).hostname; } catch { return ''; }
}

async function buildHeaders(url, referer, origin, extra) {
  const headers = { 'User-Agent': navigator.userAgent, ...(extra || {}) };
  if (referer) headers['Referer'] = referer;
  if (origin) headers['Origin'] = origin;
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (cookies.length) headers['Cookie'] = cookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch { /* nessun cookie */ }
  return headers;
}

function sanitizeTitle(t) {
  return (t || 'video')
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150) || 'video';
}

async function startJob(job, hostMsg) {
  await loadJobs();
  jobs.set(job.id, job);
  persistJobs();
  try {
    connectHost();
    hostPort.postMessage(hostMsg);
  } catch (e) {
    job.status = 'error';
    job.message = 'Host non raggiungibile: ' + (e.message || e);
    persistJobs();
  }
}

async function downloadItem({ tabId, itemId, variantIndex, audioOnly }) {
  const list = await getMedia(tabId);
  const item = list.find(i => i.id === itemId);
  if (!item) throw new Error('Elemento non trovato');
  if (item.encryption === 'drm') throw new Error('Contenuto protetto da DRM: non scaricabile');

  const settings = await getSettings();
  const ping = await pingHost();

  // senza host: per i file diretti si usa il download di Chrome
  if (!ping.ok) {
    if (item.kind === 'file' && !audioOnly) {
      await chrome.downloads.download({ url: item.url, filename: sanitizeTitle(item.title) + guessExt(item), saveAs: false });
      return { fallback: true };
    }
    throw new Error('Host non installato o non raggiungibile (' + ping.error + '). Esegui install.sh.');
  }

  const inputs = [];
  let label = '';
  if (item.kind === 'hls' && item.variants?.length) {
    const v = item.variants[variantIndex ?? 0] || item.variants[0];
    label = v.label;
    inputs.push({ url: v.url, headers: await buildHeaders(v.url, item.referer, item.origin, item.extraHeaders) });
    if (v.audioUrl) inputs.push({ url: v.audioUrl, headers: await buildHeaders(v.audioUrl, item.referer, item.origin, item.extraHeaders) });
  } else {
    inputs.push({ url: item.url, headers: await buildHeaders(item.url, item.referer, item.origin, item.extraHeaders) });
  }

  const title = sanitizeTitle(item.title) + (label && !audioOnly ? ` [${label.split(' ·')[0]}]` : '');
  const job = {
    id: crypto.randomUUID(),
    engine: 'ffmpeg',
    title,
    sourceUrl: item.url,
    kind: item.kind,
    audioOnly: !!audioOnly,
    status: 'queued',
    percent: 0,
    createdAt: Date.now(),
    siteHost: siteHostOf(item),
  };
  await startJob(job, {
    cmd: 'download',
    jobId: job.id,
    engine: 'ffmpeg',
    autoStart: await autoStartFor(siteHostOf(item)),
    kind: item.kind,
    fragments: settings.fragments,
    inputs,
    title,
    outdir: settings.outdir,
    audioOnly: !!audioOnly,
    duration: item.duration || 0,
    isLive: !!item.isLive,
  });
  return { jobId: job.id };
}

function guessExt(item) {
  const m = item.url.split('?')[0].match(/\.([a-z0-9]{2,4})$/i);
  if (m) return '.' + m[1].toLowerCase();
  if (item.mime.startsWith('audio/')) return '.mp3';
  return '.mp4';
}

async function downloadPage({ tabId, audioOnly }) {
  const tab = await chrome.tabs.get(tabId);
  const settings = await getSettings();
  const ping = await pingHost();
  if (!ping.ok) throw new Error('Host non raggiungibile: ' + ping.error);
  if (!ping.ytdlp) throw new Error('yt-dlp non trovato sul Mac (brew install yt-dlp)');

  const job = {
    id: crypto.randomUUID(),
    engine: 'ytdlp',
    title: sanitizeTitle(tab.title),
    sourceUrl: tab.url,
    kind: 'page',
    audioOnly: !!audioOnly,
    status: 'queued',
    percent: 0,
    createdAt: Date.now(),
  };
  await startJob(job, {
    cmd: 'download',
    jobId: job.id,
    engine: 'ytdlp',
    url: tab.url,
    outdir: settings.outdir,
    audioOnly: !!audioOnly,
    preferH264: settings.preferH264,
    browserCookies: settings.ytdlpBrowserCookies,
  });
  return { jobId: job.id };
}

// ───────────────────────── messaggi dal popup ─────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg)
    .then(r => sendResponse({ ok: true, ...(r || {}) }))
    .catch(e => sendResponse({ ok: false, error: String(e.message || e) }));
  return true;
});

async function handle(msg) {
  switch (msg.cmd) {
    case 'getState': {
      await loadJobs();
      const media = (await getMedia(msg.tabId)).filter(i => !i.hidden);
      const jobList = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
      return { media, jobs: jobList, settings: await getSettings() };
    }
    case 'ping':
      return { host: await pingHost() };
    case 'download':
      return downloadItem(msg);
    case 'downloadPage':
      return downloadPage(msg);
    case 'cancel': {
      if (hostPort) hostPort.postMessage({ cmd: 'cancel', jobId: msg.jobId });
      return {};
    }
    case 'reveal': {
      await pingHost();
      if (hostPort) hostPort.postMessage({ cmd: 'reveal', path: msg.path });
      return {};
    }
    case 'openFolder': {
      const s = await getSettings();
      await pingHost();
      if (hostPort) hostPort.postMessage({ cmd: 'reveal', path: s.outdir, open: true });
      return {};
    }
    case 'clearJobs': {
      await loadJobs();
      for (const [id, j] of jobs) {
        if (!['running', 'queued'].includes(j.status)) jobs.delete(id);
      }
      persistJobs();
      return {};
    }
    case 'clearMedia': {
      await withTabLock(msg.tabId, () => clearMedia(msg.tabId));
      broadcast({ type: 'media-updated', tabId: msg.tabId });
      return {};
    }
    case 'saveSettings': {
      const s = { ...(await getSettings()), ...msg.settings };
      await chrome.storage.local.set({ settings: s });
      return { settings: s };
    }
    default:
      throw new Error('Comando sconosciuto: ' + msg.cmd);
  }
}
