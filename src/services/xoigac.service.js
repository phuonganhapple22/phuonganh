import { isStaleLiveMatch } from '@/src/utils/playerGet';
import { filterMinorLeagues } from '@/src/utils/leagueFilter';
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
const isStreamUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u) && /\.(m3u8|flv)(\?|$)/i.test(u);

function teamName(o, side) {
  const t = o?.[side] || o?.[`${side}_team`] || o?.[`${side}Team`];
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
    const urls = [...(Array.isArray(b.stream_pull) ? b.stream_pull : []), b.stream_url, b.play_url, b.hls_url].filter(isStreamUrl);
    for (const u of urls) {
      found.push({
        id: String(b.profile_id || b.profile?.id || b.user_name || u),
        name: b.nickname || b.profile?.nickname || 'BLV',
        avatar: b.profile?.avatar || '',
        streamUrl: u,
        isLive: b.is_live !== false
      });
    }
  }
  for (const l of Array.isArray(o.live_streams) ? o.live_streams : []) {
    const u = typeof l === 'string' ? l : l?.link;
    if (isStreamUrl(u) && !found.some((f) => f.streamUrl === u)) found.push({ id: u, name: 'BLV', avatar: '', streamUrl: u, isLive: true });
  }
  const seen = new Set();
  return found.filter((f) => (seen.has(f.streamUrl) ? false : seen.add(f.streamUrl)));
}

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

/** Mở trang bằng Chromium, ghi JSON trang tự gọi + gọi thêm chi tiết các trận live thiếu link. */
async function scrapeViaBrowser() {
  return withPageSession(`${SITE}/`, async ({ page, fetchJson, title, navStatus }) => {
    const bodies = [];
    const urls = [];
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
      await sleep(9000);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await sleep(2500);
    } finally {
      page.off('response', onResponse);
    }
    for (const p of EXTRA_LIST_PATHS) {
      const r = await fetchJson(`${API}${p}`, { waitMs: 4000, intervalMs: 1000, credentials: 'omit' }).catch(() => null);
      if (r?.json) bodies.push({ url: `${API}${p}`, json: r.json, text: r.text });
    }

    const raw = [];
    for (const b of bodies) collectMatchObjects(b.json, raw);
    const byId = new Map();
    for (const o of raw) {
      const id = String(o.match_id || o.id);
      byId.set(id, { ...(byId.get(id) || {}), ...o });
    }

    // Trận live/đang chờ mà danh sách chưa có link -> hỏi chi tiết trong CÙNG phiên trình duyệt.
    let detailed = 0;
    for (const [id, o] of byId) {
      if (detailed >= MAX_DETAIL) break;
      const st = mapStatus(o);
      if (st.off || st.isFinished || streamsOf(o).length) continue;
      const bid = broadcasterId(o);
      if (!bid || !st.isLive) continue;
      detailed += 1;
      const r = await fetchJson(`${API}/v1/schedules/match/${id}/${bid}?language=vi`, { waitMs: 6000, intervalMs: 1500, credentials: 'omit' }).catch(() => null);
      const detail = r?.json?.result;
      if (detail && typeof detail === 'object') byId.set(id, { ...o, ...detail });
    }
    return { list: [...byId.values()], bodies, urls, title, navStatus, detailed };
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
        const list = r.list.map(buildMatch).filter(Boolean);
        console.log(`[xoigac] trình duyệt: ${r.bodies.length} JSON từ API, ${r.list.length} bản ghi trận -> ${list.length} trận (hỏi chi tiết ${r.detailed} trận live thiếu link)`);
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
      if (tab === 'live') filtered = filtered.filter((m) => m.status.isLive);
      else if (tab === 'upcoming') filtered = filtered.filter((m) => m.status.isUpcoming);
      if (sport !== 'all') filtered = filtered.filter((m) => m.sport === sport);
      filtered = filterMinorLeagues(filtered, 'xoigac');
      filtered = filtered.filter((m) => !(m.status.isLive && isStaleLiveMatch(m)));
      filtered = filtered.filter((m) => !m.status.isLive || m.commentators.length > 0);
      filtered = filtered.filter((m) => !m.status.isWaiting || Date.now() - m.matchTimeTimestamp <= WAIT_MAX_MS);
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
