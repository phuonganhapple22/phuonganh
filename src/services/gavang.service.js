import { load } from 'cheerio';
import { createHttpClient } from '@/src/utils/httpClient';
import { mapPool, isStaleLiveMatch } from '@/src/utils/playerGet';

// Domain nguồn lậu này cũng đổi thường xuyên (đã thấy nhiều domain mirror
// cùng thương hiệu: gavangtv.tv, gavangtvv.cc, gavanglinkp.tv...) — override
// qua biến môi trường GAVANG_DOMAIN trên Vercel/GitHub Actions khi cần,
// không cần sửa code.
const GAVANG_BASE_URL = process.env.GAVANG_DOMAIN || process.env.GAVANG_BASE_URL || 'https://gavanglinkp.tv';

// KHÁC HẲN Giờ Vàng/Khán Đài (phải chạy Puppeteer vì dữ liệu chỉ có sau khi
// chạy JS): trang chủ Gà Vàng TV render SẴN toàn bộ danh sách trận (tên
// đội, giờ đá, tỉ số...) ngay trong HTML thô (xem .match-card trong response
// HTML) — chỉ cần fetch HTML thường + cheerio, NHANH và NHẸ hơn nhiều, y hệt
// cách Pháo Hoa dùng API JSON (chỉ khác nguồn dữ liệu là HTML thay vì JSON).
const client = createHttpClient(
  {
    baseURL: GAVANG_BASE_URL,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8'
    },
    timeout: 8000
  },
  { maxAttempts: 2 }
);


// FIX (29/11/2026 — "Gà Vàng không quét được link các trận live, báo không có trận live"):
// trang Gà Vàng (gavang1.org) KHÔNG còn nhét sẵn link .m3u8/.flv + #commentators-grid vào HTML trang chi tiết
// nữa — trình duyệt lấy link qua API JSON riêng (bắt DevTools):
//   GET https://seo.alpro-api-service.com/v2/match-streams?match=<uuid>&sport=football&b=gavang1.org
//   (header: origin + referer = https://gavang1.org)
//   GET https://seo.alpro-api-service.com/v1/match-details?uuid=<uuid>&lang=en  (trạng thái trận: status_name, finished, kick_off_timestamp)
// Code mới: ưu tiên gọi API match-streams theo uuid (uuid = data-match-id trên thẻ trận, hoặc dò từ trang chi tiết),
// đọc JSON theo kiểu "đi tìm mọi link m3u8/flv" nên không phụ thuộc tên field; không ra thì mới quay lại cách cũ (HTML).
// Đổi host API bằng biến GAVANG_API_BASE nếu nguồn đổi.
const GAVANG_API_BASE = String(process.env.GAVANG_API_BASE || 'https://seo.alpro-api-service.com').trim().replace(/\/+$/, '');
const GAVANG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
// FIX (30/11/2026): phản hồi THẬT của match-streams KHÔNG chứa link, chỉ có streamId, vd:
//   {"sources":[{"kind":"streamer","name":"...","weight":1,"protocol":"hls","streamId":"69a1...","suffix":"","logo":"...","topicId":"<uuid>_<streamId>"}]}
// Link phát do trình duyệt tự ghép (bắt DevTools): https://playback.livetl005.com/live/<streamId>.m3u8 (và .flv).
// Host CDN đổi thì đặt biến GAVANG_PLAYBACK_BASE (vd https://playback.livetl005.com), không cần sửa code.
const GAVANG_PLAYBACK_BASE = String(process.env.GAVANG_PLAYBACK_BASE || 'https://playback.livetl005.com').trim().replace(/\/+$/, '');

const GAVANG_DEBUG = String(process.env.GAVANG_DEBUG || '').toLowerCase() === 'on';

function apiHeaders() {
  return {
    'User-Agent': GAVANG_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.6,en;q=0.5',
    Origin: GAVANG_BASE_URL,
    Referer: `${GAVANG_BASE_URL}/`
  };
}

// Client riêng cho API JSON (không gắn baseURL của trang, URL tuyệt đối).
const apiClient = createHttpClient(
  { headers: apiHeaders(), timeout: 8000 },
  { maxAttempts: 2 }
);

function siteHostParam() {
  try { return new URL(GAVANG_BASE_URL).hostname; } catch { return ''; }
}

function normalizeUrlString(v) {
  let t = String(v || '').trim();
  if (!t) return '';
  t = t.replace(/\\\//g, '/');
  if (/%3A%2F%2F/i.test(t)) { try { t = decodeURIComponent(t); } catch { /* giữ nguyên */ } }
  return t;
}

const STREAM_URL_RE = /^https?:\/\/[^\s"'<>]+?\.(m3u8|flv)(\?[^\s"'<>]*)?$/i;
function isStreamUrl(v) { return typeof v === 'string' && STREAM_URL_RE.test(normalizeUrlString(v)); }
function pickStr(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * Đi duyệt JSON bất kỳ, mỗi object có chứa link .m3u8/.flv -> 1 "server" (BLV). Không phụ thuộc tên field.
 * Link HLS và FLV nằm cùng object được ghép lại với nhau.
 */
function extractStreamsFromJson(root) {
  const out = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) { node.forEach((x) => walk(x, depth + 1)); return; }
    if (typeof node !== 'object') return;
    const urls = [];
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && isStreamUrl(v)) urls.push({ key: k, url: normalizeUrlString(v) });
    }
    const sid = typeof node.streamId === 'string' ? node.streamId.trim() : '';
    if (!urls.length && /^[A-Za-z0-9_-]{8,64}$/.test(sid)) {
      const base = `${GAVANG_PLAYBACK_BASE}/live/${sid}${typeof node.suffix === 'string' ? node.suffix : ''}`;
      if (!seen.has(`${base}.m3u8`)) {
        seen.add(`${base}.m3u8`);
        out.push({
          name: pickStr(node, ['name', 'streamer_name', 'nickname', 'title']) || '',
          avatar: pickStr(node, ['logo', 'avatar', 'image']),
          id: sid,
          cdn: '',
          weight: Number(node.weight) || 0,
          hls: `${base}.m3u8`,
          flv: `${base}.flv`
        });
      }
    }
    if (urls.length) {
      const hls = urls.find((u) => /\.m3u8(\?|$)/i.test(u.url))?.url || '';
      const flv = urls.find((u) => /\.flv(\?|$)/i.test(u.url))?.url || '';
      const main = hls || flv;
      if (main && !seen.has(main)) {
        seen.add(main);
        if (flv) seen.add(flv);
        out.push({
          name: pickStr(node, ['name', 'streamer_name', 'streamerName', 'nickname', 'nick_name', 'title', 'label', 'server']) || '',
          avatar: pickStr(node, ['avatar', 'avatar_url', 'logo', 'image', 'img', 'photo']),
          id: pickStr(node, ['id', 'uuid', 'streamer_id', 'streamerId']) || '',
          cdn: pickStr(node, ['cdn', 'cdn_name']),
          hls,
          flv
        });
      }
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(root, 0);
  return out.map((x, i) => ({ x, i })).sort((a, b) => (b.x.weight || 0) - (a.x.weight || 0) || a.i - b.i).map(({ x }) => x);
}

/** Quét chuỗi (HTML/JSON dạng text) tìm link .m3u8/.flv — có xử lý thoát \/ và %3A%2F%2F. */
function extractStreamsFromText(text) {
  const t = String(text || '');
  const variants = [t.replace(/\\\//g, '/')];
  try { if (/%3A%2F%2F/i.test(t)) variants.push(decodeURIComponent(t.replace(/\\\//g, '/'))); } catch { /* bỏ qua */ }
  const found = new Set();
  const out = [];
  for (const v of variants) {
    // phần path không chứa ? và = để KHÔNG nuốt link trang player dạng https://host/e?hls=<link m3u8>
    const re = /https?:\/\/[^\s"'<>\\&?=]+?\.(?:m3u8|flv)(?:\?[^\s"'<>\\&]*)?/gi;
    let m;
    while ((m = re.exec(v)) !== null) {
      const u = m[0];
      if (found.has(u)) continue;
      found.add(u);
      out.push({ name: '', avatar: '', id: '', cdn: '', hls: /\.m3u8/i.test(u) ? u : '', flv: /\.flv/i.test(u) ? u : '' });
    }
  }
  return out;
}

function toCommentators(rawList, playerReferer, label = 'Server') {
  const list = [];
  const seen = new Set();
  rawList.forEach((r, i) => {
    const streamUrl = r.hls || r.flv;
    if (!streamUrl || seen.has(streamUrl)) return;
    seen.add(streamUrl);
    const name = r.name || `${label} ${i + 1}`;
    list.push({
      id: r.id || name,
      name,
      avatar: getFullUrl(r.avatar),
      streamUrl,
      flvStreamUrl: r.flv || '',
      isLive: true,
      cdn: detectCdn(streamUrl, r.cdn),
      referer: playerReferer
    });
  });
  const rank = (c) => (/\.m3u8(\?|$)/i.test(c.streamUrl) ? 0 : (/\.flv(\?|$)/i.test(c.streamUrl) ? 2 : 1));
  return list.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(({ c }) => c);
}

/** Gọi API match-streams của Gà Vàng theo uuid trận. Trả [] nếu lỗi/không có link (không ném lỗi). */
async function fetchStreamsFromApi(uuid, sport) {
  if (!uuid) return { streams: [], raw: '', note: 'thiếu uuid' };
  const params = new URLSearchParams({ match: uuid, sport: sport || 'football' });
  const host = siteHostParam();
  if (host) params.set('b', host);
  const url = `${GAVANG_API_BASE}/v2/match-streams?${params.toString()}`;
  try {
    const { data } = await apiClient.get(url);
    let streams = typeof data === 'string' ? extractStreamsFromText(data) : extractStreamsFromJson(data);
    if (!streams.length && data && typeof data === 'object') streams = extractStreamsFromText(JSON.stringify(data));
    if (!streams.length && GAVANG_DEBUG) {
      const peek = (typeof data === 'string' ? data : JSON.stringify(data) || '').slice(0, 300);
      console.log(`[gavang] match-streams ${uuid}: không thấy link m3u8/flv — mẫu phản hồi: ${peek}`);
    }
    const raw = typeof data === 'string' ? data : JSON.stringify(data || '');
    return { streams, raw, note: streams.length ? '' : 'API trả về nhưng không có link' };
  } catch (error) {
    return { streams: [], raw: '', note: `API lỗi: ${error.response?.status || ''} ${error.message}`.trim() };
  }
}

/** Gọi API match-details: trạng thái thật của trận (status_name, finished, kick_off_timestamp). */
async function fetchMatchDetails(uuid) {
  if (!uuid) return null;
  try {
    const { data } = await apiClient.get(`${GAVANG_API_BASE}/v1/match-details?uuid=${encodeURIComponent(uuid)}&lang=en`);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

// Trận "đang đá" theo API (status_name 1H/2H/HT/OT/PEN... và chưa finished) — dùng để cứu trận mà trang chủ quên gắn class live.
function isLiveByDetails(d) {
  if (!d || d.finished === true) return false;
  const name = String(d.status_name || '').toUpperCase();
  if (/^(1H|2H|HT|OT|ET|PEN|LIVE|Q[1-4]|H[12])/.test(name)) return true;
  return false;
}

/** uuid trận: ưu tiên data-match-id; không thì dò từ trang chi tiết (tham số match= của player hoặc "uuid":"..."). */
function discoverUuid(html) {
  const t = String(html || '').replace(/\\\//g, '/');
  const patterns = [
    /[?&]match=([a-z0-9]{10,24})\b/i,
    /["']?(?:match_?id|matchId|match_uuid|uuid)["']?\s*[:=]\s*["']([a-z0-9]{10,24})["']/i,
    /data-match-id=["']([a-z0-9]{10,24})["']/i
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) return m[1];
  }
  return '';
}

function getFullUrl(url) {
  if (!url) return '';
  if (url.startsWith('http') || url.startsWith('data:')) return url;
  return `${GAVANG_BASE_URL}${url.startsWith('/') ? '' : '/'}${url}`;
}

// FIX (29/11/2026 — "Gà Vàng (gavang1.org) bấm Server 1 báo 'đang xem bản sao, xem tại trang chính
// thức'"): bắt request THẬT của trình duyệt khi phát stream cho thấy link CDN
// (playback.livetl005.com/live/...) KHÔNG nhận Referer/Origin là domain trang Gà Vàng mà là domain của
// TRANG PLAYER NHÚNG: `origin: https://playyyz5.cc` + `referer: https://playyyz5.cc/e?hls=...&b=gavang1.org...`.
// Gắn Referer = domain trang xem (gavang1.org) thì CDN coi là "bản sao" và trả clip quảng cáo. Domain
// player có thể xoay vòng (playyyz1..N...) nên: ưu tiên TỰ DÒ từ trang chi tiết trận (iframe/đường dẫn
// dạng https://<host>/e?hls=...), không dò được mới dùng GAVANG_PLAYER_DOMAIN (mặc định playyyz5.cc).
const GAVANG_PLAYER_ORIGIN = String(process.env.GAVANG_PLAYER_DOMAIN || 'https://playyyz5.cc').trim().replace(/\/+$/, '');

function discoverPlayerOrigin(html) {
  const text = String(html || '');
  // Chấp nhận cả dạng JSON thoát dấu gạch chéo (https:\/\/host\/e?hls=...).
  const re = /https?:\\?\/\\?\/([a-z0-9.-]+\.[a-z]{2,})\\?\/e\?[^"'<>\s]*?(?:hls|flv)=/gi;
  let siteHost = '';
  try { siteHost = new URL(GAVANG_BASE_URL).hostname; } catch { /* bỏ qua */ }
  let m;
  while ((m = re.exec(text)) !== null) {
    const host = m[1].toLowerCase();
    if (host !== siteHost) return `https://${host}`;
  }
  return '';
}

// CDN của nguồn này (thấy qua data-cdn="tencent"/"alibaba" trên trang chi
// tiết trận — cùng họ CDN mà Pháo Hoa cũng dùng) — tái dùng đúng cách phân
// loại của phaohoa.service.js cho nhất quán.
function detectCdn(url, hintedCdn) {
  const hint = String(hintedCdn || '').toLowerCase();
  if (hint === 'tencent') return 'TENCENT';
  if (hint === 'alibaba') return 'ALIBABA';
  const u = String(url || '').toLowerCase();
  if (u.includes('tencent') || u.includes('tlivecdn') || u.includes('liveplay')) return 'TENCENT';
  if (u.includes('alibaba') || u.includes('aliyun') || u.includes('alicdn')) return 'ALIBABA';
  if (u.includes('cloudflare')) return 'CLOUDFLARE';
  return 'HLS';
}

function textOf($el) {
  return ($el.first().text() || '').replace(/\s+/g, ' ').trim();
}

/**
 * Parse 1 khối .match-card trên trang chủ (dùng chung cho cả list trận live
 * và trận sắp đá — trang chủ trộn chung, phân biệt qua class
 * bals-live-match/bals-upcoming-match/bals-finished-match trên chính card).
 */
function parseMatchCard($, card) {
  const $card = $(card);
  const matchId = $card.attr('data-match-id') || '';
  if (!matchId) return null;

  const matchTimeSec = parseInt($card.attr('data-match-time') || '0', 10);
  const matchDate = matchTimeSec ? new Date(matchTimeSec * 1000) : new Date();

  const cardClass = $card.attr('class') || '';
  const isLive = /bals-live-match/.test(cardClass);
  const isFinished = /bals-finished-match/.test(cardClass);
  const isUpcoming = !isLive && !isFinished;
  // FIX (23/09/2026 — đối chiếu lại với trang chủ thật): thẻ trận bóng rổ
  // có thêm data-sport="basketball" (thẻ bóng đá không có, mặc định coi là
  // football) — xem CSS chọn theo `[data-sport="basketball"]` trong chính
  // trang, không phải đoán mò.
  const sport = $card.attr('data-sport') === 'basketball' ? 'basketball' : 'football';

  const link = $card.find('> .block a[href*="/truc-tiep/"]').first();
  const detailUrl = link.attr('href') || '';
  const slugMatch = detailUrl.match(/\/truc-tiep\/([^/]+)\/?/);
  const slug = slugMatch ? slugMatch[1] : '';

  const competitionName = textOf($card.find('.bals-competition-name'));
  const competitionLogo = getFullUrl($card.find('.bals-competition-name').prevAll('img').attr('src'));

  const homeTeamName = textOf($card.find('.bals-home-team-name')) || 'Home';
  const awayTeamName = textOf($card.find('.bals-away-team-name')) || 'Away';
  // Logo dùng data-src (lazy-load) — src thật chỉ là ảnh placeholder trong
  // suốt. Logo nằm ở THẺ CHA bọc chung (tên đội + logo là 2 phần tử con
  // ngang hàng của cùng 1 div), không nằm trong chính thẻ tên đội — dùng
  // .parent() (không phải .closest('div'), vì bals-home-team-name/away
  // CHÍNH LÀ 1 thẻ div, .closest('div') sẽ trả về ngay chính nó, .find('img')
  // bên trong nó luôn rỗng vì logo là anh em, không phải con).
  const homeTeamLogo = getFullUrl($card.find('.bals-home-team-name').parent().find('img').attr('data-src'));
  const awayTeamLogo = getFullUrl($card.find('.bals-away-team-name').parent().find('img').attr('data-src'));

  const homeScore = parseInt(textOf($card.find('.bals-home-score')) || '0', 10) || 0;
  const awayScore = parseInt(textOf($card.find('.bals-away-score')) || '0', 10) || 0;
  const statusName = textOf($card.find('.bals-status-name'));
  const elapsedTime = textOf($card.find('.bals-elapsed-time'));
  const halfTimeText = textOf($card.find('.bals-ht-score')) || '0-0';
  const cornersText = textOf($card.find('.bals-corners')) || '0-0';
  const yellowCardsText = textOf($card.find('.bals-yellow-cards')) || '0-0';

  const timeStr = matchDate.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Ho_Chi_Minh'
  });
  const dateStr = matchDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  const dd = String(matchDate.getDate()).padStart(2, '0');
  const mm = String(matchDate.getMonth() + 1).padStart(2, '0');

  return {
    matchId: `gv_${matchId}`,
    originalId: matchId,
    slug,
    detailUrl: detailUrl ? getFullUrl(detailUrl) : '',
    source: 'gavang',
    sport,
    sportName: sport === 'basketball' ? 'BÓNG RỔ' : 'BÓNG ĐÁ',
    sportIcon: sport === 'basketball' ? 'fa-basketball' : 'fa-futbol',
    competition: { name: competitionName, logo: competitionLogo, icon: competitionLogo },
    homeTeam: { name: homeTeamName, logo: homeTeamLogo },
    awayTeam: { name: awayTeamName, logo: awayTeamLogo },
    score: { home: homeScore, away: awayScore },
    status: {
      isLive,
      isFinished,
      isHalfTime: /^HT$/i.test(statusName),
      isUpcoming,
      name: isLive ? (statusName || 'LIVE') : (isFinished ? 'FT' : 'Sắp diễn ra'),
      text: isLive ? (elapsedTime || statusName || 'LIVE') : (isFinished ? 'Kết thúc' : 'Sắp diễn ra'),
      elapsedTime: isLive ? elapsedTime : '',
      minutes: elapsedTime
    },
    stats: {
      halfTimeScore: halfTimeText,
      corners: cornersText,
      yellowCards: yellowCardsText
    },
    matchTime: matchDate.getTime(),
    matchTimeTimestamp: matchDate.getTime(),
    timeFormatted: `${timeStr} - ${dd}/${mm}`,
    dateStr,
    timeStr,
    isHot: false,
    // commentators/streams sẽ được gắn sau (chỉ với trận live, xem
    // attachStreamsForLiveMatches) — để rỗng ở bước parse danh sách này.
    commentators: [],
    streamers: [],
    streamUrl: '',
    stream: {
      // Placeholder khi chưa có link thật — KHÁC RỖNG để không bị loại khỏi
      // playlist tĩnh (xem FIX 23/09/2026 trong phalang.service.js, cùng
      // lỗi, cùng cách sửa).
      liveUrl: detailUrl ? getFullUrl(detailUrl) : `${GAVANG_BASE_URL}/`,
      streamerName: null,
      streamerAvatar: null
    },
    odds: null
  };
}

function parseMatchListPage(html) {
  const $ = load(html);
  const matches = [];
  $('.match-card[data-match-id]').each((_, card) => {
    const m = parseMatchCard($, card);
    if (m) matches.push(m);
  });
  return matches;
}


/**
 * Cứu trận "quên gắn class live": thẻ trận trên trang chủ đôi khi vẫn mang bals-upcoming-match dù bóng đã lăn.
 * Với trận chưa live/chưa kết thúc mà giờ đá nằm trong khoảng [-3h, +5 phút] so với bây giờ, hỏi API match-details;
 * nếu API báo đang đá (1H/2H/HT/...) thì đánh dấu live. Tối đa 12 trận/lần, lỗi thì bỏ qua (không ảnh hưởng gì khác).
 */
async function promoteLiveByApi(all) {
  const now = Date.now();
  const candidates = all
    .filter((m) => !m.status.isLive && !m.status.isFinished && m.originalId)
    .filter((m) => m.matchTime && m.matchTime <= now + 5 * 60 * 1000 && m.matchTime >= now - 3 * 60 * 60 * 1000)
    .slice(0, 12);
  if (!candidates.length) return;
  const details = await Promise.all(candidates.map((m) => fetchMatchDetails(m.originalId)));
  candidates.forEach((m, i) => {
    const d = details[i];
    if (!isLiveByDetails(d)) return;
    const statusName = String(d.status_name || 'LIVE');
    m.status = {
      ...m.status,
      isLive: true,
      isUpcoming: false,
      isHalfTime: /^HT$/i.test(statusName),
      name: statusName,
      text: statusName,
      elapsedTime: '',
      minutes: ''
    };
    if (Array.isArray(d.home_scores) && Array.isArray(d.away_scores)) {
      m.score = { home: Number(d.home_scores[0]) || m.score.home, away: Number(d.away_scores[0]) || m.score.away };
    }
    console.log(`[gavang] trận ${m.slug || m.matchId} trang chủ chưa gắn live nhưng API báo ${statusName} -> coi là LIVE`);
  });
}

/**
 * Lấy link stream (BLV/server) của 1 trận ĐANG LIVE. Thứ tự thử:
 *  1) API match-streams theo uuid (cách trang gavang1.org đang dùng — xem chú thích GAVANG_API_BASE);
 *  2) tải trang chi tiết: dò lại uuid (nếu khác) rồi gọi API lần nữa;
 *  3) cách cũ: #commentators-grid .commentator-card trong HTML;
 *  4) quét chuỗi m3u8/flv bất kỳ trong HTML (iframe ?hls=...).
 * Chỉ gọi cho trận LIVE (trận chưa đá không có gì để lấy).
 */
async function fetchCommentatorsForMatch(match) {
  const sport = match.sport === 'basketball' ? 'basketball' : 'football';
  const tag = match.slug || match.originalId || match.matchId;
  const defaultReferer = `${GAVANG_PLAYER_ORIGIN}/`;
  const reasons = [];

  // 1) API theo uuid lấy từ thẻ trận
  let uuid = match.originalId || '';
  const first = await fetchStreamsFromApi(uuid, sport);
  if (first.streams.length) {
    const referer = `${discoverPlayerOrigin(first.raw) || GAVANG_PLAYER_ORIGIN}/`;
    return toCommentators(first.streams, referer);
  }
  reasons.push(`api(${uuid || '-'}): ${first.note}`);

  // 2-4) tải trang chi tiết
  let html = '';
  if (match.detailUrl) {
    try {
      const res = await client.get(match.detailUrl);
      html = typeof res.data === 'string' ? res.data : '';
    } catch (error) {
      reasons.push(`trang chi tiết: ${error.response?.status || ''} ${error.message}`.trim());
    }
  }
  if (html) {
    const playerReferer = `${discoverPlayerOrigin(html) || GAVANG_PLAYER_ORIGIN}/`;

    // 2) uuid dò từ trang khác với data-match-id -> thử API lại
    const found = discoverUuid(html);
    if (found && found !== uuid) {
      const second = await fetchStreamsFromApi(found, sport);
      if (second.streams.length) return toCommentators(second.streams, playerReferer);
      reasons.push(`api(${found}): ${second.note}`);
    }

    // 3) cách cũ: thẻ BLV trong HTML
    const $ = load(html);
    const raw = [];
    $('#commentators-grid .commentator-card').each((_, el) => {
      const $c = $(el);
      const streamUrl = $c.attr('data-stream-url') || '';
      const flvUrl = $c.attr('data-stream-url-flv') || '';
      if (!streamUrl && !flvUrl) return;
      raw.push({
        id: $c.attr('data-streamer-id') || '',
        name: $c.attr('data-stream-name') || textOf($c.find('span').first()) || '',
        avatar: $c.find('img').attr('data-src') || $c.find('img').attr('src') || '',
        cdn: $c.attr('data-cdn') || '',
        hls: /\.flv(\?|$)/i.test(streamUrl) ? '' : streamUrl,
        flv: flvUrl || (/\.flv(\?|$)/i.test(streamUrl) ? streamUrl : '')
      });
    });
    if (raw.length) return toCommentators(raw, playerReferer);

    // 4) quét chuỗi m3u8/flv trong HTML (iframe player ?hls=..., JSON nhúng...)
    const scanned = extractStreamsFromText(html);
    if (scanned.length) return toCommentators(scanned, playerReferer);
    reasons.push('HTML không có link');
  }

  console.log(`[gavang] không lấy được link trận live ${tag}: ${reasons.join(' | ')}`);
  return [];
}

function applyCommentators(match, commentators) {
  if (!commentators.length) return match;
  const primaryStream = commentators.find((c) => c.streamUrl)?.streamUrl || '';
  return {
    ...match,
    commentators,
    streamers: commentators,
    streamUrl: primaryStream,
    stream: {
      liveUrl: match.stream.liveUrl,
      streamerName: commentators[0]?.name || null,
      streamerAvatar: commentators[0]?.avatar || null
    }
  };
}

function mapStreams(match) {
  const list = [];
  const seen = new Set();
  for (const c of match?.commentators || []) {
    const url = c.streamUrl || '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const isFlv = /\.flv(\?|$)/i.test(url);
    const isM3u8 = /\.m3u8(\?|$)/i.test(url);
    list.push({
      id: c.id,
      streamerId: c.id,
      name: c.name,
      streamerName: c.name,
      avatar: c.avatar,
      streamerAvatar: c.avatar,
      link: url,
      m3u8Url: url,
      playUrl: url,
      format: isFlv ? 'flv' : (isM3u8 ? 'hls' : ''),
      cdn: c.cdn,
      referer: c.referer || null,
      quality: 'HD'
    });
  }
  return list;
}

class GaVangService {
  /** Full scan 1 lần: lấy toàn bộ trận trên trang chủ (live + sắp đá trộn chung). */
  async fetchHomepageMatches() {
    const { data: html } = await client.get('/');
    return parseMatchListPage(html);
  }

  async getAllMatchesByTab(tab, sport = 'all', concurrency = 6) {
    try {
      const all = await this.fetchHomepageMatches();
      if (!all.length) {
        console.log(`[gavang] trang chủ ${GAVANG_BASE_URL} KHÔNG có .match-card nào — domain sai/đổi giao diện? (đặt biến GAVANG_BASE_URL hoặc cập nhật dòng gavang= trong SOURCE_DOMAINS)`);
      }
      await promoteLiveByApi(all);
      let filtered = all;
      if (tab === 'live') filtered = all.filter((m) => m.status.isLive);
      else if (tab === 'upcoming') filtered = all.filter((m) => m.status.isUpcoming);

      if (sport !== 'all') filtered = filtered.filter((m) => m.sport === sport);

      // Chỉ trận LIVE mới cần gọi thêm trang chi tiết để lấy link stream
      // thật — trận sắp đá chưa có gì để lấy (xem fetchCommentatorsForMatch).
      // FIX (24/09/2026 — "có trận lỗi không xem được"): Gà Vàng hay quên
      // cập nhật trạng thái — trận đã đá xong từ lâu vẫn mang class
      // bals-live-match, link stream của nó đã chết -> bấm vào là lỗi.
      // isStaleLiveMatch() (playerGet.js) đã có sẵn nhưng chưa nơi nào gọi:
      // bỏ các trận "live" đã quá thời lượng hợp lý so với giờ bóng lăn.
      const staleLive = filtered.filter((m) => m.status.isLive && isStaleLiveMatch(m));
      if (staleLive.length) {
        console.log(`[gavang] bỏ ${staleLive.length} trận "live" đã quá giờ (nguồn chưa cập nhật trạng thái): ${staleLive.map((m) => m.slug || m.matchId).join(', ')}`);
        filtered = filtered.filter((m) => !staleLive.includes(m));
      }

      const liveMatches = filtered.filter((m) => m.status.isLive);
      const withStreams = new Set();
      if (liveMatches.length) {
        const commentatorsList = await mapPool(liveMatches, concurrency, (m) => fetchCommentatorsForMatch(m));
        liveMatches.forEach((m, i) => {
          const commentators = commentatorsList[i] || [];
          if (commentators.length) {
            const updated = applyCommentators(m, commentators);
            const idx = filtered.indexOf(m);
            if (idx !== -1) filtered[idx] = updated;
            withStreams.add(m.matchId);
          }
        });
        // FIX (24/09/2026 — theo yêu cầu "chỉ lấy các trận có bình luận
        // viên thôi"): trận đang live nhưng CHƯA có BLV nào gán (trang chi
        // tiết trống, #commentators-grid rỗng — thường là trận nhỏ, ít
        // người xem, nguồn chưa phân công ai) trước đây vẫn hiện trong
        // playlist kèm dòng "Chưa có link — chờ cập nhật", giờ BỎ HẲN khỏi
        // danh sách luôn thay vì hiện placeholder không xem được.
        filtered = filtered.filter((m) => !m.status.isLive || withStreams.has(m.matchId));
      }

      if (tab === 'live') {
        console.log(`[gavang] thẻ trận: ${all.length}, live: ${liveMatches.length}, có link: ${withStreams.size}`);
      }
      return { matches: filtered, hasMore: false, totalCount: filtered.length };
    } catch (error) {
      console.error(`Error fetching GaVang tab ${tab}:`, error.message);
      return { matches: [], hasMore: false, totalCount: 0 };
    }
  }

  async getStreamLinks(matchId) {
    try {
      const all = await this.fetchHomepageMatches();
      const cleanId = String(matchId).replace(/^gv_/, '');
      const match = all.find((m) => m.originalId === cleanId || m.matchId === matchId || m.slug === matchId);
      if (!match) return [];
      const commentators = await fetchCommentatorsForMatch(match);
      return mapStreams(applyCommentators(match, commentators));
    } catch (error) {
      console.error('Error fetching GaVang stream links:', error.message);
      return [];
    }
  }
}

const gavangService = new GaVangService();
export default gavangService;
