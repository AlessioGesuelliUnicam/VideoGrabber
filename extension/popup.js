const $ = (id) => document.getElementById(id);
let tabId = null;
let state = { media: [], jobs: [], settings: {} };
let hostOk = false;

function send(msg) {
  return chrome.runtime.sendMessage(msg).then((r) => {
    if (!r?.ok) throw new Error(r?.error || 'Errore');
    return r;
  });
}

function toast(text, isErr = false) {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('err', isErr);
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), isErr ? 6000 : 2500);
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

function fmtSize(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}

function fmtDur(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(sec).padStart(2, '0')}`;
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    const file = x.pathname.split('/').filter(Boolean).pop() || '';
    return `${x.hostname} · ${decodeURIComponent(file).slice(0, 60)}`;
  } catch { return u.slice(0, 80); }
}

// ───────────── render media ─────────────

function renderMedia() {
  const list = $('mediaList');
  list.replaceChildren();
  $('mediaEmpty').classList.toggle('hidden', state.media.length > 0);

  // più recenti in alto
  for (const item of [...state.media].reverse()) {
    const badges = [];
    const kindLabel = { hls: 'HLS', dash: 'DASH', file: (item.mime.split('/')[1] || 'FILE').toUpperCase().slice(0, 5) }[item.kind];
    badges.push(el('span', { class: `badge ${item.kind}` }, kindLabel));
    if (item.encryption === 'drm') badges.push(el('span', { class: 'badge drm' }, 'DRM'));
    if (item.isLive) badges.push(el('span', { class: 'badge live' }, 'LIVE'));

    const meta = [
      item.duration ? fmtDur(item.duration) : '',
      item.size ? fmtSize(item.size) : '',
      item.heights?.length ? `fino a ${item.heights[0]}p` : '',
      item.encryption === 'aes' ? 'cifrato AES (ok)' : '',
      item.status === 'analyzing' ? 'analisi…' : '',
      shortUrl(item.url),
    ].filter(Boolean).join(' · ');

    let select = null;
    if (item.variants?.length) {
      select = el('select', { title: 'Qualità' },
        item.variants.map((v, i) => el('option', { value: i }, v.label)));
    }

    const drm = item.encryption === 'drm';
    const dlBtn = el('button', {
      class: 'primary',
      disabled: drm,
      onclick: () => startDownload(item, select ? Number(select.value) : 0, false, dlBtn),
    }, 'Scarica');
    const audioBtn = el('button', {
      disabled: drm || !hostOk,
      title: hostOk ? 'Estrae solo l\'audio' : 'Richiede l\'host',
      onclick: () => startDownload(item, select ? Number(select.value) : 0, true, audioBtn),
    }, 'Audio');
    const copyBtn = el('button', {
      class: 'icon',
      title: 'Copia URL',
      onclick: async () => { await navigator.clipboard.writeText(item.url); toast('URL copiato'); },
    }, '⧉');

    const card = el('div', { class: 'card' },
      el('div', { class: 'top' }, badges, el('div', { class: 'title', title: item.title }, item.title)),
      el('div', { class: 'meta', title: item.url }, meta),
      el('div', { class: 'actions' }, select, dlBtn, audioBtn, copyBtn),
      drm ? el('div', { class: 'error' }, 'Protetto da DRM: non scaricabile.') : null,
      item.isLive ? el('div', { class: 'meta' }, 'Diretta: registra finché non premi Annulla.') : null,
    );
    list.append(card);
  }
}

async function startDownload(item, variantIndex, audioOnly, btn) {
  btn.disabled = true;
  try {
    const r = await send({ cmd: 'download', tabId, itemId: item.id, variantIndex, audioOnly });
    toast(r.fallback ? 'Download avviato con Chrome (host non attivo)' : 'Download avviato');
  } catch (e) {
    toast(e.message, true);
  } finally {
    setTimeout(() => { btn.disabled = false; }, 800);
  }
}

// ───────────── render jobs ─────────────

const STATUS_TEXT = {
  queued: 'In coda',
  running: 'In corso',
  done: 'Completato',
  error: 'Errore',
  cancelled: 'Annullato',
};

function renderJobs() {
  const list = $('jobList');
  list.replaceChildren();
  $('jobsEmpty').classList.toggle('hidden', state.jobs.length > 0);

  for (const j of state.jobs) {
    const active = j.status === 'running' || j.status === 'queued';
    const pct = Math.max(0, Math.min(100, j.percent || 0));
    const indeterminate = active && !j.percent;

    const info = [
      STATUS_TEXT[j.status] || j.status,
      active && j.percent ? `${pct.toFixed(1)}%` : '',
      j.speed, j.eta ? `ETA ${j.eta}` : '', j.detail,
      j.engineLabel || (j.engine === 'ytdlp' ? 'yt-dlp' : 'ffmpeg'),
      j.audioOnly ? 'audio' : '',
    ].filter(Boolean).join(' · ');

    const actions = [];
    if (active) {
      actions.push(el('button', { onclick: () => send({ cmd: 'cancel', jobId: j.id }) }, 'Annulla'));
    }
    if (j.status === 'done' && j.output) {
      actions.push(el('button', { onclick: () => send({ cmd: 'reveal', path: j.output }) }, 'Mostra nel Finder'));
    }

    list.append(el('div', { class: `card status-${j.status}` },
      el('div', { class: 'top' }, el('div', { class: 'title', title: j.output || j.title }, j.output ? j.output.split('/').pop() : j.title)),
      el('div', { class: 'meta' }, info),
      (active || j.status === 'done') ? el('div', { class: `progress ${indeterminate ? 'indeterminate' : ''}` },
        el('div', { style: `width:${j.status === 'done' ? 100 : pct}%` })) : null,
      j.status === 'error' && j.message ? el('div', { class: 'error' }, j.message) : null,
      j.warning ? el('div', { class: 'warning' }, '⚠ ' + j.warning) : null,
      actions.length ? el('div', { class: 'actions' }, actions) : null,
    ));
  }
}

// ───────────── host / settings ─────────────

async function checkHost() {
  try {
    const { host } = await send({ cmd: 'ping' });
    hostOk = !!host.ok;
    $('hostDot').className = 'dot ' + (host.ok ? 'ok' : 'err');
    if (host.ok) {
      const parts = ['host ok'];
      if (!host.ffmpeg) parts.push('manca ffmpeg');
      if (!host.ytdlp) parts.push('manca yt-dlp');
      $('hostText').textContent = parts.join(' · ');
      $('host').title = `ffmpeg: ${host.ffmpeg || 'non trovato'}\nyt-dlp: ${host.ytdlp || 'non trovato'} ${host.ytdlpVersion || ''}`;
    } else {
      $('hostText').textContent = 'host non attivo';
      $('host').title = (host.error || '') + '\nEsegui install.sh nella cartella del progetto.';
    }
  } catch (e) {
    hostOk = false;
    $('hostDot').className = 'dot err';
    $('hostText').textContent = 'host non attivo';
  }
  $('ytVideo').disabled = $('ytAudio').disabled = !hostOk;
  renderMedia();
}

function fillSettings() {
  const s = state.settings;
  $('outdir').value = s.outdir || '~/Downloads';
  $('preferH264').checked = !!s.preferH264;
  $('ytdlpCookies').checked = !!s.ytdlpBrowserCookies;
  $('fragments').value = String(s.fragments || 'auto');
}

async function saveSettings() {
  const r = await send({
    cmd: 'saveSettings',
    settings: {
      outdir: $('outdir').value.trim() || '~/Downloads',
      preferH264: $('preferH264').checked,
      ytdlpBrowserCookies: $('ytdlpCookies').checked,
      fragments: $('fragments').value === 'auto' ? 'auto' : Number($('fragments').value),
    },
  });
  state.settings = r.settings;
  toast('Impostazioni salvate');
}

async function refresh() {
  const r = await send({ cmd: 'getState', tabId });
  const mediaChanged = JSON.stringify(r.media) !== JSON.stringify(state.media);
  state = { media: r.media, jobs: r.jobs, settings: r.settings };
  if (mediaChanged) renderMedia(); // evita di resettare la qualità scelta durante i download
  renderJobs();
}

// ───────────── avvio ─────────────

(async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;

  await refresh();
  renderMedia();
  fillSettings();
  checkHost();

  $('host').addEventListener('click', checkHost);
  $('clearMedia').addEventListener('click', () => send({ cmd: 'clearMedia', tabId }).then(refresh));
  $('clearJobs').addEventListener('click', () => send({ cmd: 'clearJobs' }).then(refresh));
  $('openFolder').addEventListener('click', () => send({ cmd: 'openFolder' }).catch(e => toast(e.message, true)));

  $('ytVideo').addEventListener('click', () =>
    send({ cmd: 'downloadPage', tabId, audioOnly: false }).then(() => toast('yt-dlp avviato')).catch(e => toast(e.message, true)));
  $('ytAudio').addEventListener('click', () =>
    send({ cmd: 'downloadPage', tabId, audioOnly: true }).then(() => toast('yt-dlp avviato')).catch(e => toast(e.message, true)));

  for (const id of ['outdir', 'preferH264', 'ytdlpCookies', 'fragments']) {
    $(id).addEventListener('change', () => saveSettings().catch(e => toast(e.message, true)));
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'jobs-updated') refresh();
    if (msg.type === 'media-updated' && msg.tabId === tabId) refresh();
  });
})();
