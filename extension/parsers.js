// Parser per playlist HLS (.m3u8) e manifest DASH (.mpd).
// Niente DOMParser: il service worker MV3 non lo ha, quindi si lavora su testo.

function resolveUrl(u, base) {
  try { return new URL(u, base).href; } catch { return u; }
}

// Legge una lista di attributi tipo: BANDWIDTH=123,RESOLUTION=1280x720,CODECS="avc1,mp4a"
export function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    attrs[m[1]] = v;
  }
  return attrs;
}

export function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    return { valid: false };
  }

  const result = {
    valid: true,
    isMaster: false,
    variants: [],
    audios: {},       // groupId -> [{url, name, language, isDefault}]
    otherMedia: [],   // URL di sottotitoli e altre tracce: non vanno mostrati come video
    isSubtitle: false, // playlist di soli sottotitoli (segmenti .vtt/.srt)
    duration: 0,
    isLive: true,
    encryption: 'none', // none | aes | drm
    segmentCount: 0,
  };

  let pendingVariant = null;
  const segmentUrls = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      result.isMaster = true;
      const a = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const res = a.RESOLUTION ? a.RESOLUTION.split('x').map(Number) : null;
      pendingVariant = {
        bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || 0),
        width: res ? res[0] : 0,
        height: res ? res[1] : 0,
        codecs: a.CODECS || '',
        audioGroup: a.AUDIO || null,
        frameRate: a['FRAME-RATE'] ? Number(a['FRAME-RATE']) : 0,
      };
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (a.TYPE !== 'AUDIO' && a.URI) {
        result.isMaster = true;
        result.otherMedia.push(resolveUrl(a.URI, baseUrl));
      }
      if (a.TYPE === 'AUDIO' && a.URI) {
        result.isMaster = true;
        const g = a['GROUP-ID'] || 'default';
        (result.audios[g] = result.audios[g] || []).push({
          url: resolveUrl(a.URI, baseUrl),
          name: a.NAME || a.LANGUAGE || 'audio',
          language: a.LANGUAGE || '',
          isDefault: a.DEFAULT === 'YES',
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-SESSION-KEY:') || line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributes(line.slice(line.indexOf(':') + 1));
      const method = (a.METHOD || '').toUpperCase();
      const keyformat = (a.KEYFORMAT || 'identity').toLowerCase();
      if (method === 'NONE') continue;
      if (method === 'AES-128' && keyformat === 'identity') {
        if (result.encryption === 'none') result.encryption = 'aes';
      } else {
        // SAMPLE-AES con FairPlay/Widevine/PlayReady = DRM
        result.encryption = 'drm';
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice(8));
      if (!isNaN(d)) result.duration += d;
      result.segmentCount++;
      continue;
    }

    if (line.startsWith('#EXT-X-ENDLIST')) {
      result.isLive = false;
      continue;
    }

    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:VOD')) {
      result.isLive = false;
      continue;
    }

    if (!line.startsWith('#') && pendingVariant) {
      pendingVariant.url = resolveUrl(line, baseUrl);
      result.variants.push(pendingVariant);
      pendingVariant = null;
      continue;
    }

    if (!line.startsWith('#')) segmentUrls.push(line);
  }

  // playlist media fatta solo di sottotitoli
  if (!result.isMaster && segmentUrls.length &&
      segmentUrls.every(u => /\.(vtt|webvtt|srt|ttml|dfxp)(\?|#|$)/i.test(u))) {
    result.isSubtitle = true;
  }

  if (result.isMaster) {
    result.isLive = false; // non determinabile dal master, lo si scopre scaricando
    result.variants.sort((x, y) => (y.height - x.height) || (y.bandwidth - x.bandwidth));
    for (const v of result.variants) {
      const audioList = v.audioGroup ? result.audios[v.audioGroup] : null;
      if (audioList && audioList.length) {
        const pick = audioList.find(x => x.isDefault) || audioList[0];
        v.audioUrl = pick.url;
      }
      v.label = variantLabel(v);
    }
  }

  return result;
}

export function variantLabel(v) {
  const parts = [];
  if (v.height) parts.push(`${v.height}p${v.frameRate > 30 ? Math.round(v.frameRate) : ''}`);
  else if (/mp4a|aac|opus|ac-3|ec-3/i.test(v.codecs) && !/avc|hvc|hev|vp0?9|av01/i.test(v.codecs)) parts.push('Solo audio');
  if (v.bandwidth) parts.push(`${(v.bandwidth / 1e6).toFixed(1)} Mbps`);
  return parts.join(' · ') || 'Variante';
}

// DASH: estrazione minima di durata, risoluzioni e protezione DRM.
export function parseMPD(text) {
  if (!/<MPD[\s>]/.test(text)) return { valid: false };
  const result = { valid: true, duration: 0, heights: [], encryption: 'none', isLive: false };

  const dur = text.match(/mediaPresentationDuration="([^"]+)"/);
  if (dur) result.duration = parseISODuration(dur[1]);
  if (/type="dynamic"/.test(text)) result.isLive = true;
  if (/<ContentProtection/i.test(text)) result.encryption = 'drm';

  const hs = new Set();
  const re = /<Representation\b[^>]*\bheight="(\d+)"/g;
  let m;
  while ((m = re.exec(text)) !== null) hs.add(Number(m[1]));
  result.heights = [...hs].sort((a, b) => b - a);
  return result;
}

export function parseISODuration(s) {
  const m = s.match(/P(?:(\d+(?:\.\d+)?)D)?T?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?/);
  if (!m) return 0;
  const [, d, h, mi, se] = m.map(x => (x ? parseFloat(x) : 0));
  return d * 86400 + h * 3600 + mi * 60 + se;
}
