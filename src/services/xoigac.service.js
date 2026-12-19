import { isStaleLiveMatch } from '@/src/utils/playerGet';
import { filterMinorLeagues, shouldDropMatch } from '@/src/utils/leagueFilter';
import { withPageSession } from '@/src/utils/browserFetch';

// Nguồn Xôi Gác TV (xoigac.top) — viết lại 12/12/2026 theo dữ liệu thật.
// Site đã đổi sang nền tảng Coichua TV (Nuxt SPA, HTML trống). Dữ liệu nằm ở API ngoài:
//   https://api.coichua.live/v1/schedules/match/<match_id>/<broadcasterId>?language=vi
//   (gọi với Origin/Referer https://xoigac.top). Mẫu thật (chi tiết 1 trận):
//   { status:1, result:{ match_id, home{name,logo,score{full_time}}, away{...}, league{name,logo}, sports,
//       match_date_time:"2026-12-12 08:00:00" (giờ VN), game_time:"45", status{status_id,short_name},
//       broadcasters{ profile{id,nickname,avatar}, is_live, stream_pull:["https://dah1.flyzjg.com/live/<id>.m3u8"] },
//       live_streams:[{source,link}], all_broadcasters:{} } }
// Link HLS (dah1.flyzjg.com) công khai, cần Referer + Origin https://xoigac.top (xem m3uPlaylist.js).
// Mẫu API DANH SÁCH (12/12/2026): { status, collections:{ broadcasts:[ {match_id, home, away, league, sports, status{status_id,short_name Việt hóa}, game_time,
//   broadcasters{profile_id,nickname,is_live,stream_pull[]}, live_streams[] } ], highlights, replays } } — chỉ gồm trận ĐANG có BLV phát.
// Không biết URL gọi danh sách -> bản này tự BẮT: mở xoigac.top bằng Chromium, ghi lại mọi JSON mà trang tự gọi tới
// api.coichua.live, rồi quét sâu tìm các đối tượng trận (có home/away). Log chẩn đoán in ra các URL + mẫu JSON nếu ra 0 trận.
const SITE = String(process.env.XOIGAC_DOMAIN || process.env.XOIGAC_BASE_URL || 'https://xoigac.top').replace(/\/+$/, '');
const API = String(process.env.XOIGAC_API_BASE || 'https://api.coichua.live').replace(/\/+$/, '');
const EXTRA_LIST_PATHS = String(process.env.XOIGAC_LIST_PATHS || '/v1/schedules?language=vi,/v1/schedules/live?language=vi,/v1/schedules/home?language=vi')
  .split(',').map((x) => x.trim()).filter(Boolean);
// FIX (12/12/2026 — không lấy được trận CHƯA thi đấu): trang xoigac.top/d/Matches tự gọi API lịch (bắt DevTools):
//   GET {API}/v2/schedules/match-list/<sport>/<YYYY-MM-DD 00:00:00>/<YYYY-MM-DD 23:59:59>/<trang>?limit=10&language=vi
// Trang chỉ gọi trang 1 / 10 trận bóng đá nên cách cũ (chờ trang tự gọi) không bao giờ đủ -> giờ TỰ GỌI thẳng API này
// cho từng môn x từng ngày (hôm nay..+N ngày, giờ VN) x lật hết các trang. Đổi bằng XOIGAC_SPORTS / XOIGAC_SCHEDULE_DAYS / XOIGAC_SCHEDULE_LIMIT.
const SCHEDULE_SPORTS = String(process.env.XOIGAC_SPORTS || 'football,volleyball,tennis,badminton')
  .split(',').map((x) => x.trim()).filter(Boolean);
const SCHEDULE_DAYS = (() => { const n = Number(process.env.XOIGAC_SCHEDULE_DAYS); return Number.isFinite(n) && n >= 1 ? Math.min(n, 4) : 2; })();
const SCHEDULE_LIMIT = (() => { const n = Number(process.env.XOIGAC_SCHEDULE_LIMIT); return Number.isFinite(n) && n >= 1 ? Math.min(n, 100) : 10; })();
const SCHEDULE_MAX_PAGES = 30;
// FIX (12/12/2026 — "xoigac:upcoming failed: quá 90s không phản hồi, live 0/0, sắp đá 0"): scrapeViaBrowser chạy NỐI TIẾP
// (chờ trang chủ ~30s + vào trang lịch ~25s + 4 môn x 2 ngày x tới 30 trang lịch tuần tự + hỏi chi tiết) nên vượt 90s của builder
// (SOURCE_FETCH_TIMEOUT_MS) -> builder bỏ cuộc, VỨT HẾT dữ liệu đã lấy (cả live lẫn sắp đá đều 0).
// Giờ: có NGÂN SÁCH THỜI GIAN chung (XOIGAC_SCRAPE_BUDGET_SEC, mặc định 70s < 90s) — hết hạn thì trả phần đã lấy được thay vì mất sạch;
// lịch match-list gọi SONG SONG (XOIGAC_SCHEDULE_CONCURRENCY, mặc định 4), ngày hôm nay + bóng đá làm trước; bỏ bước mở trang lịch
// bằng trình duyệt (đã tự gọi thẳng API lịch; bật lại bằng XOIGAC_VISIT_SCHEDULE=1); hỏi chi tiết trận live cũng song song.
const intEnvX = (name, def, min = 1) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= min ? Math.floor(n) : def; };
const SCRAPE_BUDGET_MS = intEnvX('XOIGAC_SCRAPE_BUDGET_SEC', 70, 20) * 1000;
const SCHEDULE_CONCURRENCY = intEnvX('XOIGAC_SCHEDULE_CONCURRENCY', 3, 1); // số cặp môn/ngày chạy cùng lúc
const PAGE_BATCH = intEnvX('XOIGAC_PAGE_BATCH', 5, 1); // số TRANG của 1 cặp môn/ngày tải song song
const VISIT_SCHEDULE_PAGE = process.env.XOIGAC_VISIT_SCHEDULE === '1';
// Bỏ hẳn các môn này khỏi nguồn xoigac (mặc định: bóng rổ). Đổi bằng XOIGAC_EXCLUDE_SPORTS=basketball,tennis hoặc để trống để lấy hết.
const EXCLUDE_SPORTS = new Set(String(process.env.XOIGAC_EXCLUDE_SPORTS ?? 'basketball').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const TTL_MS = 45000;
const STALE_MAX_MS = 10 * 60 * 1000;
const MAX_DETAIL = 25;
const MAX_STREAMS_PER_MATCH = 6;
const WAIT_MAX_MS = (() => {
  const n = Number(process.env.XOIGAC_WAIT_MAX_MIN);
  return (Number.isFinite(n) && n > 0 ? n : 180) * 60 * 1000;
})();

const SPORT_INFO = {
  football: { name: 'BÓNG ĐÁ', icon: 'fa-futbol' },
  basketball: { name: 'BÓNG RỔ', icon: 'fa-basketball' },
  volleyball: { name: 'BÓNG CHUYỀN', icon: 'fa-volleyball' },
  tennis: { name: 'QUẦN VỢT', icon: 'fa-table-tennis-paddle-ball' },
  badminton: { name: 'CẦU LÔNG', icon: 'fa-shuttlecock' },
  esports: { name: 'ESPORTS', icon: 'fa-gamepad' }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// FIX (12/12/2026 — link pull9.douxunyx.com/live/<stream_key>.m3u8?txSecret=... trả 404): đó là địa chỉ ORIGIN của BLV, không phát được từ ngoài.
// Link xem thật (trình duyệt dùng, bắt DevTools) là CDN dah1.flyzjg.com/live/<id>.m3u8 -> bỏ host origin khi còn link khác. Thêm host bẩn: XOIGAC_BAD_HOSTS=a.com,b.com
const BAD_HOST_RE = new RegExp(`(douxunyx${String(process.env.XOIGAC_BAD_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean).map((h) => `|${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).join('')})`, 'i');
const isBadHost = (u) => BAD_HOST_RE.test(String(u || ''));
const isStreamUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u) && /\.(m3u8|flv)(\?|$)/i.test(u);

function teamName(o, side) {
  const t = o?.[side] || o?.[`${side}_team`] || o?.[`${side}Team`] || o?.teams?.[side];
  return (t && typeof t === 'object' ? t.name || t.short_name : '') || o?.[`${side}_name`] || o?.[`${side}_team_name`] || '';
}

/** Quét sâu mọi JSON, lấy các đối tượng giống 1 trận (có tên 2 đội + id trận). */
function collectMatchObjects(node, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 9) return;
  if (Array.isArray(node)) { for (const x of node) collectMatchObjects(x, out, depth + 1); return; }
  const id = node.match_id || node.id;
  if (id && teamName(node, 'home') && teamName(node, 'away')) { out.push(node); return; }
  for (const v of Object.values(node)) collectMatchObjects(v, out, depth + 1);
}

function broadcasterList(o) {
  const out = [];
  const add = (b) => { if (b && typeof b === 'object') out.push(b); };
  if (o.broadcasters && !Array.isArray(o.broadcasters)) add(o.broadcasters); else (o.broadcasters || []).forEach(add);
  const all = o.all_broadcasters;
  if (Array.isArray(all)) all.forEach(add); else if (all && typeof all === 'object') Object.values(all).forEach(add);
  return out;
}

function streamsOf(o) {
  const found = [];
  for (const b of broadcasterList(o)) {
    // FIX (12/12/2026 — "Liverpool-Leeds đang đá mà không có"): API lịch đặt link ở broadcasters[].live_stream (chuỗi, hoặc {pull}) — trước không đọc.
    const ls = b.live_stream;
    const urls = [...(Array.isArray(b.stream_pull) ? b.stream_pull : []), b.stream_url, b.play_url, b.hls_url,
      ...(typeof ls === 'string' ? [ls] : [ls?.pull, ls?.url, ls?.hls])].filter(isStreamUrl);
    for (const u of urls) {
      found.push({
        id: String(b.profile_id || b.profile?.id || b.user_name || u),
        name: b.nickname || b.profile?.nickname || 'BLV',
        avatar: b.profile?.avatar || '',
        streamUrl: u,
        isLive: true
      });
    }
  }
  for (const l of Array.isArray(o.live_streams) ? o.live_streams : []) {
    const u = typeof l === 'string' ? l : l?.link;
    if (isStreamUrl(u) && !found.some((f) => f.streamUrl === u)) found.push({ id: u, name: 'BLV', avatar: '', streamUrl: u, isLive: true });
  }
  const seen = new Set();
  const uniq = found.filter((f) => (seen.has(f.streamUrl) ? false : seen.add(f.streamUrl)));
  const good = uniq.filter((f) => !isBadHost(f.streamUrl));
  return good.length ? good : uniq;
}

/** Trận chỉ có link origin (douxunyx) -> cần hỏi API chi tiết để lấy link CDN. */
const onlyBadStreams = (o) => { const st = streamsOf(o); return st.length > 0 && st.every((f) => isBadHost(f.streamUrl)); };

function broadcasterId(o) {
  for (const b of broadcasterList(o)) {
    const id = b.profile_id || b.profile?.id || b.id;
    if (id) return String(id);
  }
  return '';
}

/** thesports status_id (mẫu thật 12/12/2026: short_name đã Việt hóa, vd "Hiệp 2", "Kết thúc quý thứ hai" -> dựa vào status_id theo môn).
 *  Bóng đá: 1 chưa đá, 2 H1, 3 HT, 4 H2, 5 hiệp phụ, 7 penalty, 8 kết thúc, 9-13 hoãn/hủy.
 *  Bóng rổ & môn chia hiệp khác: 1 chưa đá, 2 Q1, 3 hết Q1, 4 Q2, 5 hết Q2 (nghỉ giữa trận), 6 Q3, 7 hết Q3, 8 Q4, 9 OT, 10 kết thúc, >=11 hoãn/hủy. */
const BASKET_LABEL = { 2: 'Q1', 3: 'Q1', 4: 'Q2', 5: 'HT', 6: 'Q3', 7: 'Q3', 8: 'Q4', 9: 'OT' };
function mapStatus(o) {
  const code = String(o.status?.short_name || '').toUpperCase();
  const sid = Number(o.status?.status_id);
  const football = String(o.sports || o.sport || 'football').toLowerCase() === 'football';
  const live = (halfTime = false) => ({ isLive: true, isFinished: false, isUpcoming: false, isHalfTime: halfTime });
  if (['FT', 'AET', 'PEN', 'AWD', 'WO'].includes(code)) return { isLive: false, isFinished: true, isUpcoming: false, isHalfTime: false };
  if (['PST', 'CANC', 'ABD', 'SUSP', 'INT'].includes(code)) return { off: true };
  if (Number.isFinite(sid) && sid > 0) {
    if (football) {
      if (sid === 8) return { isLive: false, isFinished: true, isUpcoming: false, isHalfTime: false };
      if (sid >= 9) return { off: true };
      if (sid === 3) return live(true);
      if ([2, 4, 5, 7].includes(sid)) return live();
    } else {
      if (sid === 10) return { isLive: false, isFinished: true, isUpcoming: false, isHalfTime: false };
      if (sid >= 11) return { off: true };
      if (sid === 5) return live(true);
      if (sid >= 2 && sid <= 9) return live();
    }
  }
  if (code === 'HT') return live(true);
  if (['1H', '2H', 'ET', 'BT', 'P', 'LIVE', 'Q1', 'Q2', 'Q3', 'Q4', 'OT'].includes(code)) return live();
  return { isLive: false, isFinished: false, isUpcoming: true, isHalfTime: false };
}

/** Tỉ số: bóng đá có full_time; bóng rổ chỉ có quarter1..4 + overtime -> cộng lại. */
function scoreOf(t) {
  const sc = t?.score;
  if (typeof sc === 'number') return sc;
  if (!sc || typeof sc !== 'object') return 0;
  if (Number.isFinite(Number(sc.full_time)) && sc.full_time !== null && sc.full_time !== '') return Number(sc.full_time) || 0;
  let sum = 0;
  for (const [k, v] of Object.entries(sc)) if (/^quarter\d$/.test(k)) sum += Number(v) || 0;
  sum += Math.max(Number(sc.over_time) || 0, Number(sc.overtime) || 0);
  return sum;
}

function parseTime(o) {
  const s = String(o.match_date_time || '').trim();
  if (s) {
    const d = new Date(`${s.replace(' ', 'T')}+07:00`);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const ts = Number(o.match_time || o.timestamp);
  if (Number.isFinite(ts) && ts > 1e9) return new Date(ts < 1e12 ? ts * 1000 : ts);
  return new Date();
}

function buildMatch(o) {
  const id = String(o.match_id || o.id);
  let status = mapStatus(o);
  if (status.off) return null;
  const sport = String(o.sports || o.sport || 'football').toLowerCase();
  const info = SPORT_INFO[sport] || { name: sport.toUpperCase(), icon: 'fa-futbol' };
  const streams = streamsOf(o).filter((s) => s.isLive);
  if (status.isLive && !streams.length) status = { isLive: false, isFinished: false, isUpcoming: true, isHalfTime: false, isWaiting: true };
  const ts = parseTime(o);
  const timeStr = ts.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });
  const dateStr = ts.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  const [, mo, da] = dateStr.split('-');
  const bid = broadcasterId(o);
  const detailUrl = bid ? `${SITE}/d/Room/${id}/${bid}` : SITE;
  // Bóng đá: game_time = phút. Bóng rổ: game_time là giây còn lại -> hiện nhãn hiệp (Q1..Q4/OT).
  const sid = Number(o.status?.status_id);
  const minute = status.isLive
    ? (status.isHalfTime ? 'HT' : (sport === 'football' ? String(o.game_time || '').replace(/'/g, '') : (BASKET_LABEL[sid] || '')))
    : '';
  const commentators = status.isLive ? streams.slice(0, MAX_STREAMS_PER_MATCH) : [];
  const score = scoreOf;
  return {
    matchId: `xg_${id}`,
    originalId: id,
    slug: id,
    detailUrl,
    source: 'xoigac',
    sport,
    sportName: info.name,
    sportIcon: info.icon,
    competition: { name: o.league?.name || o.league?.short_name || '', logo: o.league?.logo || '', icon: o.league?.logo || '' },
    homeTeam: { name: teamName(o, 'home') || 'Home', logo: o.home?.logo || o.home_team?.logo || '' },
    awayTeam: { name: teamName(o, 'away') || 'Away', logo: o.away?.logo || o.away_team?.logo || '' },
    score: { home: score(o.home), away: score(o.away) },
    status: {
      ...status,
      name: status.isLive ? (status.isHalfTime ? 'HT' : 'LIVE') : (status.isFinished ? 'FT' : (status.isWaiting ? 'Chờ BLV' : 'Sắp diễn ra')),
      text: status.isLive ? (status.isHalfTime ? 'HT' : (minute ? (sport === 'football' ? `${minute}'` : minute) : 'LIVE')) : (status.isFinished ? 'Kết thúc' : (status.isWaiting ? 'Chờ BLV phát' : 'Sắp diễn ra')),
      elapsedTime: status.isLive && !status.isHalfTime ? minute : '',
      minutes: minute
    },
    stats: { halfTimeScore: `${Number(o.home?.score?.half_time) || 0}-${Number(o.away?.score?.half_time) || 0}`, corners: '0-0', yellowCards: '0-0' },
    matchTime: ts.getTime(),
    matchTimeTimestamp: ts.getTime(),
    timeFormatted: `${timeStr} - ${da}/${mo}`,
    dateStr,
    timeStr,
    isHot: !!o.is_hot,
    commentators,
    streamers: commentators,
    streamUrl: commentators[0] ? commentators[0].streamUrl : '',
    stream: {
      liveUrl: detailUrl,
      streamerName: commentators[0] ? commentators[0].name : null,
      streamerAvatar: commentators[0] ? commentators[0].avatar : null
    },
    odds: null,
    _liveCommentators: commentators,
    _bid: bid
  };
}

function mapStreams(list) {
  return (list || []).map((c) => ({
    id: c.id,
    streamerId: c.id,
    name: c.name,
    streamerName: c.name,
    avatar: c.avatar,
    streamerAvatar: c.avatar,
    link: c.streamUrl,
    m3u8Url: c.streamUrl,
    playUrl: c.streamUrl,
    format: /\.flv(\?|$)/i.test(c.streamUrl) ? 'flv' : 'hls',
    quality: 'HD'
  }));
}


const isEmptyVal = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
/** Gộp 2 bản ghi cùng trận: giá trị rỗng của bản sau KHÔNG đè giá trị có sẵn (vd broadcasters/stream_pull của trang chủ). */
function mergeMatch(prev, o) {
  const out = { ...(prev || {}) };
  for (const [k, v] of Object.entries(o)) if (!isEmptyVal(v) || isEmptyVal(out[k])) out[k] = v;
  return out;
}

/** Ngày giờ VN (YYYY-MM-DD) cách hôm nay `plus` ngày. */
function vnDate(plus) {
  return new Date(Date.now() + 7 * 3600000 + plus * 86400000).toISOString().slice(0, 10);
}

// FIX (12/12/2026 — "trang /d/Matches có trận mà danh sách sắp đá không có"): bắt DevTools trang /d/Matches cho thấy ngoài
//   GET {API}/v2/schedules/match-list/football/<ngày 00:00:00>/<ngày 23:59:59>/<trang>?limit=10&language=vi
// trang còn gọi:
//   GET {API}/v1/schedules/get_options/?date=<YYYY-MM-DD>&language=vi            -> danh sách GIẢI có trận trong ngày (kèm id giải)
//   GET {API}/v2/schedules/match-list/football/.../1?limit=10&league=<id giải>&language=vi   -> chỉ trận của 1 giải
// Bóng đá 1 ngày có hàng trăm trận nên lật hết trang rất lâu; giờ lấy danh sách giải, GIỮ các giải lớn (cùng bộ lọc giải của project)
// rồi gọi thẳng từng giải với `&league=<id>` (vài trang/giải) TRƯỚC, sau đó mới lật trang chung phần thời gian còn lại.
// Không biết schema get_options -> quét sâu tìm các object vừa có id giải (chuỗi chữ-số 10-24 ký tự như "jednm9whz0ryox8") vừa có tên;
// không nhận ra gì thì bỏ qua và chạy cách cũ. Tắt bằng XOIGAC_LEAGUE_TARGET=0; tối đa XOIGAC_LEAGUE_MAX giải/ngày (mặc định 40).
const LEAGUE_TARGET = process.env.XOIGAC_LEAGUE_TARGET !== '0';
const LEAGUE_MAX = intEnvX('XOIGAC_LEAGUE_MAX', 40, 1);

function extractLeagueOptions(json) {
  const found = new Map();
  const idKeys = ['league_id', 'leagueId', 'competition_id', 'id', 'value', 'key', 'code', 'slug'];
  const nameKeys = ['league_name', 'name', 'short_name', 'label', 'title', 'text'];
  const walk = (n, depth) => {
    if (!n || typeof n !== 'object' || depth > 8) return;
    if (Array.isArray(n)) { for (const x of n) walk(x, depth + 1); return; }
    let id = '';
    for (const k of idKeys) { const v = n[k]; if (typeof v === 'string' && /^[a-z0-9]{10,24}$/i.test(v)) { id = v; break; } }
    let name = '';
    for (const k of nameKeys) { const v = n[k]; if (typeof v === 'string' && v.trim() && v.trim() !== id) { name = v.trim(); break; } }
    if (id && name && !found.has(id)) found.set(id, name);
    for (const v of Object.values(n)) walk(v, depth + 1);
  };
  walk(json, 0);
  return [...found].map(([id, name]) => ({ id, name }));
}

/** Gọi API lịch của trang cho từng môn x từng ngày x từng trang (song song theo cặp môn/ngày, có hạn chót); trả về { objs, stats, sample }. */
async function fetchScheduleLists(fetchJson, deadline = Infinity) {
  const pairs = [];
  const optStats = [];
  // (A) Bóng đá: lấy danh sách giải của từng ngày (get_options), giữ giải lớn, gọi thẳng từng giải với &league=<id>.
  if (LEAGUE_TARGET && SCHEDULE_SPORTS.includes('football')) {
    const days = Array.from({ length: SCHEDULE_DAYS }, (_, d) => vnDate(d));
    const optResults = await Promise.all(days.map(async (day) => {
      if (Date.now() >= deadline) return { day, leagues: [], note: 'bỏ qua (hết giờ)' };
      const r = await fetchJson(`${API}/v1/schedules/get_options/?date=${day}&language=vi`, { waitMs: 5000, intervalMs: 1200, credentials: 'omit' }).catch(() => null);
      if (!r?.json) return { day, leagues: [], note: `không đọc được (HTTP ${r?.status || 0})` };
      const all = extractLeagueOptions(r.json);
      const keep = all.filter((o) => !shouldDropMatch({ sport: 'football', competition: { name: o.name } }, 'xoigac'));
      // Bộ lọc giải tắt / giữ hết -> không có gì để tiết kiệm, để cách lật trang chung lo.
      const useful = keep.length > 0 && keep.length < all.length ? keep.slice(0, LEAGUE_MAX) : [];
      return { day, leagues: useful, note: `${all.length} giải -> giữ ${keep.length}${useful.length ? '' : ' (không dùng gọi theo giải)'}${keep.length ? `: ${keep.slice(0, 6).map((o) => o.name).join(', ')}${keep.length > 6 ? ', ...' : ''}` : ''}` };
    }));
    for (const o of optResults) {
      optStats.push(`get_options ${o.day}: ${o.note}`);
      for (const lg of o.leagues) pairs.push({ sport: 'football', day: o.day, league: lg.id, leagueName: lg.name });
    }
  }
  // (B) Lật trang chung: theo môn trước (bóng đá đứng đầu SCHEDULE_SPORTS), trong 1 môn thì hôm nay rồi tới các ngày sau.
  for (const sport of SCHEDULE_SPORTS) for (let d = 0; d < SCHEDULE_DAYS; d += 1) pairs.push({ sport, day: vnDate(d) });
  // FIX (12/12/2026): hết giờ thì các cặp xếp SAU bị bỏ -> trận ngày mai chen lên trước trận HÔM NAY. Xếp lại: hôm nay trước, ngày sau sau (giữ thứ tự cũ trong cùng ngày).
  pairs.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const results = new Array(pairs.length).fill(null);
  let sample = '';

  // FIX (12/12/2026 — "Xôi Gấc không có các trận Ngoại hạng Anh HÔM NAY, chỉ có ngày mai"): bóng đá hôm nay có hàng chục trang (10 trận/trang)
  // mà bản trước lật TUẦN TỰ từng trang rồi bị cắt ở hạn chót -> trang chứa trận Ngoại hạng Anh hôm nay không kịp tải.
  // Giờ tải PAGE_BATCH trang cùng lúc (XOIGAC_PAGE_BATCH, mặc định 5), dừng ở trang đầu tiên trống/ngắn/lỗi.
  const runPair = async ({ sport, day, league, leagueName }) => {
    const objs = [];
    const seenIds = new Set();
    let pagesDone = 0;
    let lastStatus = 0;
    let limit = SCHEDULE_LIMIT;
    let cut = false;
    let totalPages = 0; // lấy từ pagination.total_page của API
    const urlOf = (pg, lim) => `${API}/v2/schedules/match-list/${sport}/${day}%2000:00:00/${day}%2023:59:59/${pg}?limit=${lim}${league ? `&league=${league}` : ''}&language=vi`;
    const label = `${sport} ${day}${league ? ` [${leagueName || league}]` : ''}`;
    // FIX (12/12/2026 — "danh sách trận trong ngày bị thiếu"): 1 trang lỗi tạm thời (429/5xx/timeout) làm DỪNG lật trang -> mất hết các trang sau
    // (vd trang có trận Ngoại hạng Anh). Giờ mỗi trang thử lại tới 3 lần (trừ 404/400) và chỉ bỏ trang đó, không dừng cả chuỗi.
    const getPage = async (pg, lim) => {
      let r = null;
      for (let a = 0; a < 3; a += 1) {
        // eslint-disable-next-line no-await-in-loop
        r = await fetchJson(urlOf(pg, lim), { waitMs: 5000, intervalMs: 1200, credentials: 'omit' }).catch(() => null);
        if (r?.json || r?.status === 404 || r?.status === 400 || Date.now() >= deadline) break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(600 * (a + 1));
      }
      return r;
    };
    // Trả true khi PHẢI dừng (trang cuối / trống / lỗi).
    const consume = (r, pg, lim) => {
      lastStatus = r?.status || 0;
      if (!sample && r?.text && !r?.json) sample = `${urlOf(pg, lim).slice(0, 130)} -> HTTP ${lastStatus}: ${String(r.text).slice(0, 300)}`;
      if (!r?.json) return true;
      const tp = Number(r.json?.pagination?.total_page ?? r.json?.result?.pagination?.total_page);
      if (Number.isFinite(tp) && tp >= 1) totalPages = Math.min(tp, SCHEDULE_MAX_PAGES);
      const found = [];
      collectMatchObjects(r.json, found);
      if (!found.length && !sample) {
        const top = Object.keys(r.json || {}).join(',');
        const res = r.json?.result && typeof r.json.result === 'object' ? Object.keys(r.json.result).join(',') : '';
        sample = `${urlOf(pg, lim).slice(0, 130)} -> HTTP ${lastStatus} keys[${top}] result[${res}]: ${String(r.text).slice(0, 500)}`;
      }
      const fresh = found.filter((o) => { const id = String(o.match_id || o.id); if (seenIds.has(id)) return false; seenIds.add(id); return true; });
      for (const o of fresh) objs.push({ ...o, __sched: true });
      pagesDone += 1;
      if (totalPages) return pg >= totalPages; // API cho biết tổng số trang -> dừng đúng ở trang cuối
      if (!fresh.length) return true; // trang trống hoặc toàn trận đã có -> hết
      if (found.length < lim) return true; // trang cuối
      return false;
    };

    // Trang 1 chạy riêng để chốt `limit` (server có thể từ chối limit khác 10 -> thử lại đúng như trang).
    let r1 = await getPage(1, limit);
    if (!r1?.json && limit !== 10) { limit = 10; r1 = await getPage(1, limit); }
    if (consume(r1, 1, limit)) return { objs, stat: `${label}: ${seenIds.size} trận/${pagesDone} trang${lastStatus && lastStatus !== 200 ? ` (HTTP ${lastStatus})` : ''}` };

    let page = 2;
    let stop = false;
    const lastPage = () => (totalPages || SCHEDULE_MAX_PAGES);
    while (!stop && page <= lastPage()) {
      if (Date.now() >= deadline) { cut = true; break; }
      const pgs = [];
      for (let k = 0; k < PAGE_BATCH && page + k <= lastPage(); k += 1) pgs.push(page + k);
      // eslint-disable-next-line no-await-in-loop
      const rs = await Promise.all(pgs.map((pg) => getPage(pg, limit)));
      for (let k = 0; k < rs.length; k += 1) {
        // Biết chắc còn trang sau (total_page) thì 1 trang lỗi chỉ bị bỏ qua, KHÔNG dừng cả chuỗi.
        if (totalPages && !rs[k]?.json) { lastStatus = rs[k]?.status || lastStatus; continue; }
        if (consume(rs[k], pgs[k], limit)) { stop = true; break; }
      }
      page += pgs.length;
    }
    return { objs, stat: `${label}: ${seenIds.size} trận/${pagesDone} trang${lastStatus && lastStatus !== 200 ? ` (HTTP ${lastStatus})` : ''}${cut ? ' (hết giờ, lấy dở)' : ''}` };
  };

  let next = 0;
  const worker = async () => {
    while (next < pairs.length) {
      const i = next; next += 1;
      if (Date.now() >= deadline) { results[i] = { objs: [], stat: `${pairs[i].sport} ${pairs[i].day}${pairs[i].league ? ` [${pairs[i].leagueName || pairs[i].league}]` : ''}: bỏ qua (hết giờ)` }; continue; }
      // eslint-disable-next-line no-await-in-loop
      results[i] = await runPair(pairs[i]).catch((e) => ({ objs: [], stat: `${pairs[i].sport} ${pairs[i].day}: lỗi ${e.message}` }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCHEDULE_CONCURRENCY, pairs.length) }, worker));

  const seenObj = new Set();
  const objs = results.flatMap((r) => (r ? r.objs : [])).filter((o) => { const id = String(o.match_id || o.id); if (seenObj.has(id)) return false; seenObj.add(id); return true; });
  const stats = [...optStats, ...results.map((r) => (r ? r.stat : '')).filter(Boolean)];
  return { objs, stats, sample };
}

/** Mở trang bằng Chromium, ghi JSON trang tự gọi + gọi thêm chi tiết các trận live thiếu link. */
async function scrapeViaBrowser() {
  return withPageSession(`${SITE}/`, async ({ page, fetchJson, title, navStatus }) => {
    const startedAt = Date.now();
    const deadline = startedAt + SCRAPE_BUDGET_MS; // sau mốc này trả phần đã lấy được (builder bỏ cuộc ở 90s)
    const bodies = [];
    const urls = [];
    let scheduleHref = '';
    const onResponse = async (res) => {
      try {
        const t = res.request().resourceType();
        if (t !== 'xhr' && t !== 'fetch') return;
        const u = res.url();
        urls.push(`${res.status()} ${u.slice(0, 150)}`);
        if (!/coichua|xoigac/i.test(u)) return;
        const text = await res.text();
        bodies.push({ url: u, json: JSON.parse(text), text });
      } catch { /* không phải JSON */ }
    };
    page.on('response', onResponse);
    try {
      await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      // Chờ tới khi trang tự gọi xong API danh sách (tối đa 9s) thay vì ngủ cứng 9s -> dành thêm thời gian cho lịch.
      for (let w = 0; w < 18 && !bodies.length; w += 1) await sleep(500);
      await sleep(1500);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await sleep(2000);
      // Danh sách trận ĐANG phát nằm ở trang chủ; trận CHƯA đá (lịch) nằm ở trang \"Trận Đấu\" -> vào đó để trang tự gọi API lịch.
      const href = await page.evaluate(() => {
        const a = Array.from(document.querySelectorAll('a[href]')).find((x) => /^\s*(trận đấu|lịch thi đấu|lịch)\s*$/i.test((x.textContent || '').trim()));
        return a ? a.href : '';
      }).catch(() => '');
      scheduleHref = href || '';
      const target = process.env.XOIGAC_SCHEDULE_URL || (VISIT_SCHEDULE_PAGE ? href : '');
      if (target) {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        await sleep(7000);
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
        await sleep(2500);
      }
    } finally {
      page.off('response', onResponse);
    }
    await Promise.all(EXTRA_LIST_PATHS.map(async (p) => {
      if (Date.now() >= deadline) return;
      const r = await fetchJson(`${API}${p}`, { waitMs: 4000, intervalMs: 1000, credentials: 'omit' }).catch(() => null);
      if (r?.json) bodies.push({ url: `${API}${p}`, json: r.json, text: r.text });
    }));

    const raw = [];
    for (const b of bodies) collectMatchObjects(b.json, raw);
    const byId = new Map();
    for (const o of raw) {
      const id = String(o.match_id || o.id);
      byId.set(id, mergeMatch(byId.get(id), { ...o, __page: true }));
    }
    // Lịch thi đấu đầy đủ (trận CHƯA đá + trận chưa có BLV) lấy thẳng từ API match-list.
    const sched = await fetchScheduleLists(fetchJson, deadline - 12000).catch((e) => ({ objs: [], stats: [`lỗi: ${e.message}`], sample: '' }));
    for (const o of sched.objs) {
      const id = String(o.match_id || o.id);
      byId.set(id, mergeMatch(byId.get(id), o));
    }
    // Trận chỉ có trong lịch (không BLV phát) mà trạng thái đang live -> bỏ (không có link, tránh hiện \"Chờ BLV\" hàng loạt); trận sắp đá giữ nguyên.

    // Trận live/đang chờ mà danh sách chưa có link -> hỏi chi tiết trong CÙNG phiên trình duyệt.
    let detailed = 0;
    const needDetail = [];
    for (const [id, o] of byId) {
      if (needDetail.length >= MAX_DETAIL) break;
      const st = mapStatus(o);
      if (st.off || st.isFinished || (streamsOf(o).length && !onlyBadStreams(o))) continue;
      const bid = broadcasterId(o);
      if (!bid || !st.isLive) continue;
      if (shouldDropMatch({ sport: String(o.sports || o.sport || 'football').toLowerCase(), competition: { name: o.league?.name || '' } }, 'xoigac')) continue;
      needDetail.push({ id, o, bid });
    }
    let nd = 0;
    const detailWorker = async () => {
      while (nd < needDetail.length && Date.now() < deadline) {
        const { id, o, bid } = needDetail[nd]; nd += 1;
        detailed += 1;
        // eslint-disable-next-line no-await-in-loop
        const r = await fetchJson(`${API}/v1/schedules/match/${id}/${bid}?language=vi`, { waitMs: 6000, intervalMs: 1500, credentials: 'omit' }).catch(() => null);
        const detail = r?.json?.result;
        if (detail && typeof detail === 'object') byId.set(id, { ...o, ...detail });
      }
    };
    await Promise.all([detailWorker(), detailWorker(), detailWorker()]);
    // Trận chỉ có trong lịch, đang live mà SAU KHI hỏi chi tiết vẫn không có link -> bỏ (tránh \"Chờ BLV\" hàng loạt). Trận có link thì giữ.
    for (const [id, o] of byId) {
      if (o.__sched && !o.__page && !streamsOf(o).length && mapStatus(o).isLive) byId.delete(id);
    }
    console.log(`[xoigac] scrape xong sau ${((Date.now() - startedAt) / 1000).toFixed(1)}s / ngân sách ${Math.round(SCRAPE_BUDGET_MS / 1000)}s`);
    return { list: [...byId.values()], bodies, urls, title, navStatus, detailed, scheduleHref, sched };
  }, { timeoutMs: 25000 });
}

class XoigacService {
  constructor() { this.cache = { at: 0, list: null, pending: null }; }

  async fetchMatches() {
    const c = this.cache;
    if (c.list && Date.now() - c.at < TTL_MS) return c.list;
    if (c.pending) return c.pending;
    c.pending = (async () => {
      try {
        const r = await scrapeViaBrowser();
        const list = r.list.map(buildMatch).filter((m) => m && !EXCLUDE_SPORTS.has(m.sport));
        console.log(`[xoigac] trình duyệt: ${r.bodies.length} JSON từ API, ${r.list.length} bản ghi trận -> ${list.length} trận (hỏi chi tiết ${r.detailed} trận live thiếu link; trang lịch: ${r.scheduleHref || 'không tìm thấy'})`);
        const upc = list.filter((m) => m.status.isUpcoming && !m.status.isWaiting).length;
        console.log(`[xoigac] lịch match-list: ${r.sched.objs.length} trận (${r.sched.stats.join(' | ') || 'không gọi'}) -> sắp đá ${upc} trận`);
        if (!r.sched.objs.length) console.warn(`[xoigac] API lịch không trả trận nào. Mẫu: ${r.sched.sample || 'không có phản hồi'}`);
        console.log(`[xoigac] API trang đã gọi: ${r.urls.filter((u) => /coichua/i.test(u)).slice(0, 14).join(' | ') || 'không có'}`);
        if (!list.length) {
          console.warn(`[xoigac] 0 trận (HTTP ${r.navStatus || 'n/a'}, title="${r.title}"). Request trang đã gọi: ${r.urls.slice(0, 15).join(' | ') || 'không có'}`);
          for (const b of r.bodies.slice(0, 4)) console.warn(`[xoigac] mẫu ${b.url.slice(0, 100)}: ${String(b.text).slice(0, 700)}`);
        }
        c.list = list; c.at = Date.now();
        return list;
      } catch (error) {
        const age = c.list ? Date.now() - c.at : Infinity;
        if (c.list && age < STALE_MAX_MS) {
          console.error(`[xoigac] quét lỗi (${error.message}) — dùng lại danh sách cũ ${Math.round(age / 1000)}s`);
          return c.list;
        }
        throw error;
      } finally { c.pending = null; }
    })();
    return c.pending;
  }

  async getAllMatchesByTab(tab, sport = 'all') {
    try {
      const all = await this.fetchMatches();
      let filtered = all.filter((m) => !m.status.isFinished);
      const nNotFinished = filtered.length;
      if (tab === 'live') filtered = filtered.filter((m) => m.status.isLive);
      else if (tab === 'upcoming') filtered = filtered.filter((m) => m.status.isUpcoming);
      if (sport !== 'all') filtered = filtered.filter((m) => m.sport === sport);
      const nTab = filtered.length;
      filtered = filterMinorLeagues(filtered, 'xoigac');
      const nLeague = filtered.length;
      filtered = filtered.filter((m) => !(m.status.isLive && isStaleLiveMatch(m)));
      filtered = filtered.filter((m) => !m.status.isLive || m.commentators.length > 0);
      filtered = filtered.filter((m) => !m.status.isWaiting || Date.now() - m.matchTimeTimestamp <= WAIT_MAX_MS);
      // Phễu lọc để biết trận rớt ở bước nào (khi trang có trận mà playlist không có).
      console.log(`[xoigac] tab ${tab}: tổng ${all.length} -> chưa kết thúc ${nNotFinished} -> đúng tab ${nTab} -> qua lọc giải ${nLeague} -> còn ${filtered.length}`);
      return { matches: filtered.map(({ _liveCommentators, _bid, ...rest }) => rest), hasMore: false, totalCount: filtered.length };
    } catch (error) {
      console.error(`Error fetching Xoigac tab ${tab}:`, error.message);
      return { matches: [], hasMore: false, totalCount: 0 };
    }
  }

  async getStreamLinks(matchId) {
    try {
      const all = await this.fetchMatches();
      const clean = String(matchId).replace(/^xg_/, '');
      const match = all.find((m) => m.originalId === clean || m.matchId === matchId);
      if (!match) return [];
      console.log(`[xoigac] ${matchId}: ${match._liveCommentators.length} BLV có link HLS`);
      return mapStreams(match._liveCommentators);
    } catch (error) {
      console.error('Error fetching Xoigac stream links:', error.message);
      return [];
    }
  }
}

const xoigacService = new XoigacService();
export default xoigacService;
export { buildMatch, collectMatchObjects, streamsOf, mapStatus };
