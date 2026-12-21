import { createHttpClient } from '@/src/utils/httpClient';

// THÊM NGUỒN MỚI (21/12/2026 — theo yêu cầu): VuaSanCo (VSC) — https://vscvn.com
//
// Đã đối chiếu với bản HTML trang chủ người dùng gửi (vuasanco.txt) + request .m3u8 bắt từ DevTools:
//   - Trang là WordPress, plugin "gwd-livestream" gọi API CÙNG ORIGIN (đường dẫn tương đối, khai báo sẵn trong
//     thuộc tính data-gwd-contract / data-gwd-state của HTML):
//       GET /api/livestream/matches/?sortCompetition=desc&filter=live     -> các trận đang có luồng (đã kèm link)
//       GET /api/matches/?page=1&limit=50&lang=vi&fromDate=..&toDate=..&statuses=LIVE|UPCOMING|FINISHED
//           &returnList=info&returnList=livestreams&isIncludedRelation=true&sortMatchTime=asc   (đã xác nhận bằng request DevTools)
//   - Hình dạng trả về của cả 2: { success, data: { total, matches: [{ id, info, livestreams }], relation: { teams, competitions, ... } } }
//   - Mỗi trận: livestreams = { available, links: [{ liveId, commentatorId, commentator, avatar, commentatorSource,
//       url, linkHls, linkFlv, isStreaming }] }.
//       `url`     = link .m3u8 SẠCH (vd https://station1-global.ebaclofen.org/hls/maya-xxxx.m3u8) — chính là link mà
//                   trình duyệt gọi trong request curl người dùng gửi (Origin/Referer https://vscvn.com/).
//       `linkHls` = link ký token có hạn (broadcaster-station.ebaclofen.org/...?token=..&time=..) hoặc đường dẫn ký
//                   (wncdnhls-global.losartang.org/<token>:1/<time>/live/vsc-channel-2.m3u8) cho kênh BLV "VSC".
//   - CDN kiểm tra Origin/Referer = https://vscvn.com/ (xem REFERER_CANDIDATES_BY_SOURCE.vuasanco trong m3uPlaylist.js).
//   - info.statusId theo chuẩn TheSports: 1 chưa đá | 2 hiệp 1 | 3 nghỉ giữa hiệp | 4 hiệp 2 | 5/6 hiệp phụ | 7 penalty | 8+ kết thúc/hoãn.
//   - homeScores/awayScores = [tỉ số, tỉ số HT, thẻ đỏ, thẻ vàng, phạt góc, hiệp phụ, penalty] (đối chiếu với bảng trận
//     trong HTML: Hong Kong Rangers 1-0, HT 1-0 khớp mảng [1,1,0,0,2,0,0] / [0,0,0,0,1,0,0]).
//
// LƯU Ý: sandbox lúc viết KHÔNG truy cập được vscvn.com nên phần gọi mạng chưa chạy thử thật; cấu trúc dữ liệu thì đã
// kiểm tra trên dữ liệu thật trong file HTML. Nếu endpoint "sắp đá" trả lỗi, service tự bỏ qua (chỉ mất mục sắp đá,
// trận LIVE vẫn chạy). Có 3 tầng dự phòng cho trận LIVE: API livestream -> API matches -> đọc JSON nhúng sẵn trong HTML
// trang chủ -> (cuối cùng) Chromium headless nếu bị Cloudflare chặn.
const VUASANCO_BASE_URL = (process.env.VUASANCO_DOMAIN || process.env.VUASANCO_BASE_URL || 'https://vscvn.com').replace(/\/+$/, '');
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

const client = createHttpClient(
  {
    baseURL: VUASANCO_BASE_URL,
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
      Origin: VUASANCO_BASE_URL,
      Referer: `${VUASANCO_BASE_URL}/`
    },
    timeout: 8000
  },
  { maxAttempts: 2, retryDelayMs: 800 }
);

const UPCOMING_FETCH_HOURS = (() => {
  const n = Number(process.env.VUASANCO_UPCOMING_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 24;
})();
const STALE_MAX_MS = (() => {
  const raw = String(process.env.VUASANCO_STALE_MAX_MS ?? '').trim();
  return raw !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : 15 * 60 * 1000;
})();
const CACHE_TTL_MS = 20 * 1000;

const LIVE_STATUS_IDS = new Set([2, 3, 4, 5, 6, 7]);
const STATUS_TEXT = { 2: 'Hiệp 1', 3: 'HT', 4: 'Hiệp 2', 5: 'Hiệp phụ', 6: 'Hiệp phụ', 7: 'Penalty' };

function slugifyVi(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function htmlUnescape(s) {
  return String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#0?38;|&amp;/g, '&');
}

/** Lỗi mạng thuần (DNS/timeout/reset — không có response HTTP). Dò thêm đường dẫn khác trên cùng host cũng vô ích. */
const isNetworkError = (e) => !e?.response;
/** DNS không phân giải được -> Chromium cũng không vào được, bỏ luôn tầng trình duyệt. */
const isDnsError = (e) => /ENOTFOUND|EAI_AGAIN/i.test(String(e?.code || e?.message || ''));

const isHlsUrl = (u) => /^https?:\/\/.+\.m3u8(\?|$)/i.test(String(u || '')) || /^https?:\/\/.+\.m3u8/i.test(String(u || ''));

/** Dạng payload hợp lệ của 2 API: { data: { matches: [...] } }. */
function extractPayload(body) {
  const d = body?.data;
  if (!d || !Array.isArray(d.matches)) return null;
  return { matches: d.matches, relation: d.relation || {} };
}

function indexById(list) {
  const map = new Map();
  for (const x of Array.isArray(list) ? list : []) if (x?.id) map.set(x.id, x);
  return map;
}

/**
 * 1 link của 1 BLV -> danh sách URL ứng viên theo thứ tự ưu tiên.
 * - BLV "Nhà Đài" (ebaclofen.org): `url` sạch là link trình duyệt thật gọi (đúng request curl) -> ưu tiên trước,
 *   `linkHls` (token có hạn) làm dự phòng.
 * - BLV khác (vd "VSC" trên losartang.org): `url` trần thường không có chữ ký -> ưu tiên `linkHls` đã ký.
 */
function candidateUrls(link) {
  const clean = isHlsUrl(link?.url) ? String(link.url) : '';
  const signed = isHlsUrl(link?.linkHls) ? String(link.linkHls) : '';
  const cleanFirst = /ebaclofen\.org/i.test(clean) || String(link?.commentatorSource || '').toUpperCase() === 'NHADAI';
  const ordered = cleanFirst ? [clean, signed] : [signed, clean];
  return [...new Set(ordered.filter(Boolean))];
}

function buildCommentators(livestreams) {
  const out = [];
  const seen = new Set();
  for (const l of Array.isArray(livestreams?.links) ? livestreams.links : []) {
    // Link báo chưa phát (isStreaming === false) -> bỏ, tránh link chết trong playlist.
    if (l?.isStreaming === false) continue;
    const urls = candidateUrls(l);
    urls.forEach((url, idx) => {
      if (seen.has(url)) return;
      seen.add(url);
      const baseName = l?.commentator || 'BLV';
      out.push({
        id: `${l?.liveId || l?.commentatorId || out.length}${idx ? `_b${idx}` : ''}`,
        // Luồng phụ (link ký token) đánh số 2, KHÔNG ghi chú lạ vào tên kênh (app IPTV sẽ hiện).
        name: idx ? `${baseName} ${idx + 1}` : baseName,
        avatar: l?.avatar || null,
        streamUrl: url,
        isLive: true,
        cdn: 'HLS',
        referer: `${VUASANCO_BASE_URL}/`
      });
    });
  }
  return out;
}

function mapStreams(match) {
  const list = [];
  const seen = new Set();
  for (const c of match?.commentators || []) {
    const url = c.streamUrl || '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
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
      format: 'hls',
      cdn: c.cdn,
      quality: 'HD',
      referer: c.referer || `${VUASANCO_BASE_URL}/`
    });
  }
  return list;
}

function normalizeMatch(m, relation) {
  const info = m?.info || {};
  const teams = relation._teams;
  const comps = relation._comps;
  const home = teams.get(info.homeTeamId) || {};
  const away = teams.get(info.awayTeamId) || {};
  const comp = comps.get(info.competitionId) || {};

  const statusId = Number(info.statusId) || 0;
  const isLive = LIVE_STATUS_IDS.has(statusId);
  const isUpcoming = statusId === 1;
  const isFinished = !isLive && !isUpcoming;

  const ts = Date.parse(info.matchTime || '') || 0;
  const matchDate = new Date(ts);
  const timeStr = ts
    ? matchDate.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' })
    : '';
  const dateStr = ts ? matchDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }) : '';
  const [yy, mm, dd] = dateStr ? dateStr.split('-') : ['', '', ''];

  const hs = Array.isArray(info.homeScores) ? info.homeScores : [];
  const as = Array.isArray(info.awayScores) ? info.awayScores : [];
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  const homeName = home.name || 'Home';
  const awayName = away.name || 'Away';
  const slug = `${slugifyVi(homeName)}-vs-${slugifyVi(awayName)}-${m.id}`;
  const detailUrl = `${VUASANCO_BASE_URL}/truc-tiep/${slug}/`;
  const commentators = isLive ? buildCommentators(m?.livestreams) : [];
  const statusLabel = STATUS_TEXT[statusId] || 'LIVE';

  return {
    matchId: `vsc_${m.id}`,
    originalId: m.id,
    slug,
    detailUrl,
    source: 'vuasanco',
    sport: 'football',
    sportName: 'BÓNG ĐÁ',
    sportIcon: 'fa-futbol',
    competition: { name: comp.name || comp.shortName || '', logo: comp.logo || '', icon: comp.logo || '' },
    homeTeam: { name: homeName, logo: home.logo || '' },
    awayTeam: { name: awayName, logo: away.logo || '' },
    score: { home: n(hs[0]), away: n(as[0]) },
    status: {
      isLive,
      isFinished,
      isHalfTime: statusId === 3,
      isUpcoming,
      name: isLive ? statusLabel : isFinished ? 'FT' : 'Sắp diễn ra',
      text: isLive ? statusLabel : isFinished ? 'Kết thúc' : 'Sắp diễn ra',
      elapsedTime: isLive ? statusLabel : '',
      minutes: isLive ? statusLabel : ''
    },
    stats: {
      halfTimeScore: `${n(hs[1])}-${n(as[1])}`,
      corners: `${n(hs[4])}-${n(as[4])}`,
      yellowCards: `${n(hs[3])}-${n(as[3])}`
    },
    matchTime: ts,
    matchTimeTimestamp: ts,
    timeFormatted: ts ? `${timeStr} - ${dd}/${mm}` : '',
    dateStr,
    timeStr,
    isHot: false,
    commentators,
    streamers: commentators,
    streamUrl: commentators[0]?.streamUrl || '',
    stream: {
      // Trận chưa live / chưa có BLV vẫn trỏ trang chi tiết (xem chú thích tương ứng trong gavang33.service.js).
      liveUrl: detailUrl,
      streamerName: commentators[0]?.name || null,
      streamerAvatar: commentators[0]?.avatar || null
    },
    odds: null
  };
}

function normalizePayload(payload) {
  if (!payload) return [];
  const relation = {
    _teams: indexById(payload.relation?.teams),
    _comps: indexById(payload.relation?.competitions)
  };
  return payload.matches.filter((m) => m?.id && m?.info).map((m) => normalizeMatch(m, relation));
}

// ---------------------------------------------------------------------------------------------------------------
// Tầng gọi mạng
// ---------------------------------------------------------------------------------------------------------------
async function getJson(path, qs) {
  const url = qs ? `${path}?${qs}` : path;
  const { data } = await client.get(url);
  return data;
}

/** Tầng 1: /api/livestream/matches/ — đúng endpoint plugin gọi cho tab "Đang diễn ra". */
async function fetchLiveViaLivestreamApi() {
  const body = await getJson('/api/livestream/matches/', 'sortCompetition=desc&filter=live');
  return extractPayload(body);
}

/** Tham số /api/matches/ đúng như trang gọi (bắt DevTools 21/12/2026): statuses + returnList lặp khoá, phân trang page/limit=50. */
const isoVN = (ms) => encodeURIComponent(new Date(ms + 7 * 3600000).toISOString().replace(/\.\d+Z$/, '+07:00'));
const matchesQs = (status, page, fromMs, toMs, sort = 'asc') =>
  `page=${page}&limit=50&lang=vi&fromDate=${isoVN(fromMs)}&toDate=${isoVN(toMs)}&statuses=${status}` +
  `&returnList=info&returnList=livestreams&isIncludedRelation=true&sortMatchTime=${sort}`;

/** Tầng 2: /api/matches/ với statuses=LIVE (đúng request tab "Đang diễn ra"). */
async function fetchLiveViaMatchesApi() {
  const now = Date.now();
  return extractPayload(await getJson('/api/matches/', matchesQs('LIVE', 1, now - 12 * 3600000, now + 12 * 3600000)));
}

/** Tầng 3: JSON nhúng sẵn trong HTML trang chủ (data-gwd-state + <script data-gwd-livestream-snapshot>). */
async function fetchLiveViaHomepageHtml() {
  const { data: html } = await client.get('/', {
    headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    responseType: 'text',
    transformResponse: (x) => x
  });
  const text = String(html || '');
  if (/Just a moment|cf-browser-verification|cf_chl_opt/i.test(text) && !/data-gwd-/.test(text)) throw new Error('Cloudflare challenge');

  const merged = new Map();
  let relation = { teams: [], competitions: [] };
  const take = (payload) => {
    if (!payload) return;
    for (const m of payload.matches) {
      const old = merged.get(m.id);
      // Giữ bản có livestreams.links (snapshot đầy đủ link hơn state).
      if (!old || (m.livestreams?.links?.length || 0) > (old.livestreams?.links?.length || 0)) merged.set(m.id, m);
    }
    relation = {
      teams: [...(relation.teams || []), ...(payload.relation?.teams || [])],
      competitions: [...(relation.competitions || []), ...(payload.relation?.competitions || [])]
    };
  };

  const snap = text.match(/<script[^>]*data-gwd-livestream-snapshot[^>]*>([\s\S]*?)<\/script>/i);
  if (snap) {
    try { take(extractPayload(JSON.parse(htmlUnescape(snap[1])))); } catch { /* bỏ qua */ }
  }
  const st = text.match(/data-gwd-state=(["'])(\{[\s\S]*?)\1/);
  if (st) {
    try { take(extractPayload(JSON.parse(htmlUnescape(st[2]))?.data)); } catch { /* bỏ qua */ }
  }
  if (!merged.size) return null;
  return { matches: [...merged.values()], relation };
}

/** Tầng 4: Chromium headless (qua được Cloudflare), fetch() ngay trong trang. */
async function fetchLiveViaBrowser() {
  if (/^(off|0|false|no)$/i.test(String(process.env.VUASANCO_BROWSER || ''))) return null;
  const { captureJsonViaBrowser } = await import('@/src/utils/browserFetch');
  const res = await captureJsonViaBrowser(`${VUASANCO_BASE_URL}/`, (body) => !!extractPayload(body), {
    timeoutMs: 40000,
    captureWaitMs: 8000,
    pageFetchUrls: [`${VUASANCO_BASE_URL}/api/livestream/matches/?sortCompetition=desc&filter=live`],
    pageFetchCredentials: 'same-origin'
  });
  return res?.found ? extractPayload(res.found.body) : null;
}

async function fetchLiveMatches() {
  const tiers = [fetchLiveViaLivestreamApi, fetchLiveViaMatchesApi, fetchLiveViaHomepageHtml, fetchLiveViaBrowser];
  let lastErr = null;
  let networkDown = false;
  for (const tier of tiers) {
    // Lỗi mạng thuần (không có phản hồi HTTP) ở tầng HTTP -> bỏ qua các tầng HTTP còn lại, chỉ còn trình duyệt có thể cứu
    // (khi bị reset/timeout do chặn TLS); DNS chết thì bỏ luôn.
    if (networkDown && tier !== fetchLiveViaBrowser) continue;
    if (networkDown && isDnsError(lastErr)) break;
    try {
      const payload = await tier();
      if (payload) return normalizePayload(payload);
    } catch (e) {
      lastErr = e;
      if (isNetworkError(e)) networkDown = true;
    }
  }
  if (lastErr) console.error('VuaSanCo: mọi tầng lấy trận LIVE đều lỗi —', lastErr.message);
  return null; // null = lỗi (khác [] = quét OK nhưng không có trận)
}

/** Trận SẮP ĐÁ: statuses=UPCOMING (tên enum lấy từ request thật của tab "Chưa bắt đầu"), phân trang tối đa 4 trang x 50. Lỗi -> []. */
async function fetchUpcomingMatches() {
  const now = Date.now();
  const out = [];
  try {
    for (let page = 1; page <= 4; page++) {
      const p = extractPayload(await getJson('/api/matches/', matchesQs('UPCOMING', page, now - 30 * 60000, now + UPCOMING_FETCH_HOURS * 3600000)));
      if (!p) break;
      out.push(...normalizePayload(p).filter((m) => m.status.isUpcoming));
      if (p.matches.length < 50) break;
    }
  } catch { /* lỗi/mạng: trả phần đã lấy được */ }
  return out;
}

let cache = { live: null, upcoming: null, at: 0, pending: null };
let lastGoodLive = { data: null, at: 0 };

async function loadAll() {
  if (cache.live && Date.now() - cache.at < CACHE_TTL_MS) return cache;
  if (cache.pending) return cache.pending;
  cache.pending = (async () => {
    const [live, upcoming] = await Promise.all([fetchLiveMatches(), fetchUpcomingMatches()]);
    let liveList = live;
    if (live === null) {
      // Lỗi toàn bộ -> dùng lại dữ liệu tốt gần nhất (tối đa STALE_MAX_MS) thay vì trả rỗng.
      liveList = lastGoodLive.data && Date.now() - lastGoodLive.at <= STALE_MAX_MS ? lastGoodLive.data : [];
    } else {
      lastGoodLive = { data: live, at: Date.now() };
    }
    // Trận sắp đá trùng id với trận đã live thì bỏ bản sắp đá.
    const liveIds = new Set(liveList.map((m) => m.originalId));
    cache = { live: liveList, upcoming: upcoming.filter((m) => !liveIds.has(m.originalId)), at: Date.now(), pending: null };
    return cache;
  })().catch((e) => {
    cache.pending = null;
    throw e;
  });
  return cache.pending;
}

class VuaSanCoService {
  async getAllMatchesByTab(tab, sport = 'all') {
    try {
      const { live, upcoming } = await loadAll();
      let list = tab === 'upcoming' ? upcoming : tab === 'live' ? live : [...live, ...upcoming];
      if (sport !== 'all') list = list.filter((m) => m.sport === sport);
      // Trận LIVE chỉ lấy khi có ít nhất 1 link — cùng quy tắc với các nguồn khác.
      list = list.filter((m) => !m.status.isLive || m.commentators.length > 0);
      return { matches: list, hasMore: false, totalCount: list.length };
    } catch (error) {
      console.error(`Error fetching VuaSanCo tab ${tab}:`, error.message);
      return { matches: [], hasMore: false, totalCount: 0 };
    }
  }

  async getStreamLinks(matchId) {
    try {
      const { live } = await loadAll();
      const clean = String(matchId).replace(/^vsc_/, '');
      const match = live.find((m) => m.originalId === clean || m.matchId === matchId || m.slug === matchId);
      return match ? mapStreams(match) : [];
    } catch (error) {
      console.error('Error fetching VuaSanCo stream links:', error.message);
      return [];
    }
  }
}

const vuasancoService = new VuaSanCoService();
export default vuasancoService;
