import { createHttpClient } from '@/src/utils/httpClient';
import { withPageSession, captureM3u8ViaBrowser } from '@/src/utils/browserFetch';

// THÊM NGUỒN BÁNH ĐA TV (11/12/2026 — theo yêu cầu, bắt DevTools).
// Trang xem là embed: https://sport99.loki888999.com/embed/tran/<roomId>?source=hub
// Các request trình duyệt gọi (cùng origin):
//   GET /api/calendar/v1/live?scope=YYYY-MM-DD[&generation=..&after=..&since=..]  -> lịch/danh sách trận (JSON)
//   GET /api/calendar/v1/rooms/<roomId>/video-status?playback=1                    -> trạng thái video/đường dẫn phát
//   GET /media/calendar/<roomId>/<uuid>/<uuid>/index.m3u8 (+ segment-*.ts)         -> HLS (m3u8 + .ts tương đối)
// CDN media nhận Referer = URL trang embed (xem field `referer` gắn vào từng stream bên dưới).
//
// ĐÃ CÓ MẪU JSON THẬT (11/12/2026, schema calendar-public.v1): mỗi trận là 1 'fixture' gồm planned_match_id, home_name/away_name,
//   kickoff_utc, status/bucket ('live'...), score{home,away}, clock{display}, media{state,playback_path}, commentator_name,
//   competition_name, home_badge_url (đường dẫn tương đối). Phần đọc bên dưới ưu tiên các field này, vẫn giữ dò tổng quát làm dự phòng.
// (cũ) lúc viết chưa có mẫu JSON phản hồi của /live và /video-status (chỉ có log request),
// nên phần đọc dữ liệu viết TỔNG QUÁT (dò nhiều tên field thường gặp, quét đệ quy tìm link .m3u8).
// Khi có mẫu JSON thật, chỉ cần chỉnh pickMatchList() / normalizeMatch() / extractM3u8() bên dưới.
// FIX 11/12/2026 — "Request failed with status code 403": host sport99 chặn request kiểu axios từ IP GitHub Actions (WAF).
// Giống Khán Đài / Gió Vàng: dùng Chromium headless thật (browserFetch.withPageSession) — mở trang 1 lần rồi gọi
// /api/calendar/v1/live và /rooms/<id>/video-status NGAY TRONG TRANG (cùng origin). BANHDATV_FETCH_MODE:
//   auto (mặc định) = thử axios 1 lần, nếu bị chặn thì nhớ 30 phút và chuyển hẳn sang trình duyệt; browser = luôn trình duyệt; axios = chỉ axios.
const FETCH_MODE = String(process.env.BANHDATV_FETCH_MODE || 'auto').toLowerCase();
const AXIOS_BLOCK_MS = 30 * 60 * 1000;
const SNAPSHOT_TTL_MS = 25000;
const MAX_ROOM_RESOLVE = 40;
const BANHDA_BASE_URL = String(process.env.BANHDATV_DOMAIN || process.env.BANHDATV_BASE_URL || 'https://sport99.loki888999.com').replace(/\/+$/, '');
const EMBED_SOURCE = process.env.BANHDATV_EMBED_SOURCE || 'hub';
// FIX 11/12/2026 (lần 2) — trình duyệt vẫn bị "Attention Required! | Cloudflare" HTTP 403 ở trang gốc và /api/calendar/v1/live trả 400:
// host sport99 chỉ dành để NHÚNG iframe trong banhdatv.live nên WAF chặn request không có Referer/Origin của site mẹ.
// Giờ mọi lần mở trang + gọi API đều giả đúng luồng iframe: Referer = https://banhdatv.live/ (đổi bằng BANHDATV_PARENT_URL).
const PARENT_URL = String(process.env.BANHDATV_PARENT_URL || 'https://banhdatv.live/').replace(/\/*$/, '/');
// Trang để trình duyệt "đậu" (cùng origin với API). Thử lần lượt tới khi không bị 403/title Cloudflare. Thêm trang riêng: BANHDATV_ENTRY_PATHS=/a,/b
// Phòng mẫu (bắt DevTools 11/12/2026): mọi request thật của trình duyệt đều gửi Referer = trang embed của MỘT phòng, không phải trang chủ/trang truc-tiep.
// /live trả 400 INVALID_REQUEST khi Referer lệch -> dùng phòng mẫu này làm Referer/trang vào (đổi bằng BANHDATV_SEED_ROOM).
const SEED_ROOM = process.env.BANHDATV_SEED_ROOM || '75533a57-74ff-5b03-a180-37ecac5cf05f';
const ENTRY_PATHS = String(process.env.BANHDATV_ENTRY_PATHS || `/embed/tran/${SEED_ROOM}?source=hub,/embed/truc-tiep?source=hub,/`).split(',').map((x) => x.trim()).filter(Boolean);
const isBlockedPage = (navStatus, title) => navStatus === 403 || navStatus === 429 || /attention required|just a moment|access denied|cloudflare/i.test(String(title || ''));

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

const client = createHttpClient(
  {
    baseURL: BANHDA_BASE_URL,
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache'
    },
    timeout: 10000
  },
  { maxAttempts: 1, retryDelayMs: 500 }
);

const embedUrl = (roomId) => `${BANHDA_BASE_URL}/embed/tran/${roomId}?source=${EMBED_SOURCE}`;

// ---------------------------------------------------------------- tiện ích đọc JSON tổng quát
const first = (obj, keys) => {
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

const textOf = (v) => {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (typeof v === 'object') return String(first(v, ['name', 'title', 'shortName', 'short_name', 'label', 'vi', 'en']) || '');
  return '';
};

const absUrl = (u) => {
  const t = String(u || '').trim();
  if (!t) return '';
  if (/^https?:\/\//i.test(t)) return t;
  if (/^\/\//.test(t)) return `https:${t}`;
  return `${BANHDA_BASE_URL}/${t.replace(/^\/+/, '')}`;
};

const logoOf = (v) => (v && typeof v === 'object' ? absUrl(first(v, ['logo', 'image', 'icon', 'avatar', 'img'])) : '');

function toMs(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
    const n = Number(v);
    return n < 1e12 ? n * 1000 : n; // giây -> ms
  }
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

/** Quét đệ quy mọi chuỗi trong object, trả về các link .m3u8 (tuyệt đối hoặc đường dẫn /media/...). */
function extractM3u8(node, out = [], depth = 0) {
  if (node === null || node === undefined || depth > 8) return out;
  if (typeof node === 'string') {
    const s = node.trim();
    if (/\.m3u8(\?|$)/i.test(s) || /^\/?media\/calendar\//i.test(s)) {
      let url = s;
      if (/^\/\//.test(url)) url = `https:${url}`;
      else if (!/^https?:\/\//i.test(url)) url = `${BANHDA_BASE_URL}/${url.replace(/^\/+/, '')}`;
      out.push(url);
    }
    return out;
  }
  if (Array.isArray(node)) {
    for (const x of node) extractM3u8(x, out, depth + 1);
    return out;
  }
  if (typeof node === 'object') {
    for (const k of Object.keys(node)) extractM3u8(node[k], out, depth + 1);
  }
  return out;
}

const looksLikeMatch = (o) => {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  const hasId = first(o, ['planned_match_id', 'id', 'roomId', 'room_id', 'uuid', 'matchId', 'match_id', 'slug']) !== undefined;
  const hasTeams = !!(first(o, ['home_name', 'homeTeam', 'home_team', 'home', 'teamHome', 'team1', 'homeName']) &&
    first(o, ['away_name', 'awayTeam', 'away_team', 'away', 'teamAway', 'team2', 'awayName']));
  const hasTitle = first(o, ['title', 'name']) !== undefined;
  return hasId && (hasTeams || hasTitle);
};

/** Tìm mảng trận trong JSON bất kể bọc kiểu {data:[..]}, {data:{matches:[..]}}, map id->trận... */
function pickMatchList(payload, depth = 0) {
  if (!payload || depth > 5) return [];
  if (Array.isArray(payload)) {
    if (payload.some(looksLikeMatch)) return payload.filter(looksLikeMatch);
    return payload.flatMap((x) => pickMatchList(x, depth + 1));
  }
  if (typeof payload === 'object') {
    if (looksLikeMatch(payload)) return [payload];
    return Object.values(payload).flatMap((x) => pickMatchList(x, depth + 1));
  }
  return [];
}

// ---------------------------------------------------------------- chuẩn hoá trận
function splitTitle(title) {
  const parts = String(title || '').split(/\s+(?:vs\.?|v|-|–|—)\s+/i);
  return parts.length >= 2 ? [parts[0].trim(), parts.slice(1).join(' - ').trim()] : ['', ''];
}

function detectSport(m) {
  const raw = `${textOf(first(m, ['sport', 'sportName', 'sport_name', 'category', 'type']))}`.toLowerCase();
  if (/bong ?ro|basket/.test(raw)) return ['basketball', 'BÓNG RỔ', 'fa-basketball'];
  if (/tennis/.test(raw)) return ['tennis', 'TENNIS', 'fa-table-tennis-paddle-ball'];
  if (/chuyen|volley/.test(raw)) return ['volleyball', 'BÓNG CHUYỀN', 'fa-volleyball'];
  if (/cau ?long|badminton/.test(raw)) return ['badminton', 'CẦU LÔNG', 'fa-shuttlecock'];
  return ['football', 'BÓNG ĐÁ', 'fa-futbol'];
}

function normalizeMatch(m, todayStr) {
  const roomId = String(first(m, ['planned_match_id', 'roomId', 'room_id', 'id', 'uuid', 'matchId', 'match_id', 'slug']));
  const titled = splitTitle(textOf(first(m, ['title', 'name'])));
  const homeRaw = first(m, ['home_name', 'home_label', 'homeTeam', 'home_team', 'home', 'teamHome', 'team1', 'homeName']);
  const awayRaw = first(m, ['away_name', 'away_label', 'awayTeam', 'away_team', 'away', 'teamAway', 'team2', 'awayName']);
  const matchMs = toMs(first(m, ['kickoff_utc', 'startTime', 'start_time', 'startAt', 'start_at', 'kickoff', 'matchTime', 'match_time', 'time', 'scheduledAt', 'date', 'timestamp']));

  const statusRaw = String(textOf(first(m, ['status', 'bucket', 'matchStatus', 'match_status', 'state'])) || '').toLowerCase();
  const liveFlag = first(m, ['isLive', 'is_live', 'live']);
  // media.state === 'live' mới có link phát; trận chưa/hết live bỏ qua playback_path cũ
  const streams = m.media && typeof m.media === 'object' ? (m.media.state === 'live' ? extractM3u8(m.media) : []) : extractM3u8(m);
  const isFinished = /^(finished|ended|end|ft|closed|done|completed)$/.test(statusRaw);
  const isLive = liveFlag === true || /^(live|playing|inplay|in_play|started|ongoing|1)$/.test(statusRaw) || (!isFinished && streams.length > 0 && !/^(scheduled|upcoming|notstarted|not_started|pending)$/.test(statusRaw));
  const isUpcoming = !isLive && !isFinished;

  const date = new Date(matchMs || Date.now());
  const timeStr = date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });
  const dateStr = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }) || todayStr;
  const [, mm, dd] = dateStr.split('-');
  const [sport, sportName, sportIcon] = detectSport(m);
  const compRaw = first(m, ['competition_name', 'competition', 'league', 'tournament', 'leagueName', 'competitionName']);

  const commentators = isLive ? buildCommentators(m, roomId, streams) : [];
  const liveUrl = embedUrl(roomId);

  return {
    matchId: `bd_${roomId}`,
    originalId: roomId,
    slug: roomId,
    detailUrl: liveUrl,
    source: 'banhdatv',
    sport,
    sportName,
    sportIcon,
    competition: { name: textOf(compRaw), logo: absUrl(m.competition_logo_url) || logoOf(compRaw), icon: absUrl(m.competition_logo_url) || logoOf(compRaw) },
    homeTeam: { name: textOf(homeRaw) || titled[0] || 'Home', logo: absUrl(m.home_badge_url) || logoOf(homeRaw) },
    awayTeam: { name: textOf(awayRaw) || titled[1] || 'Away', logo: absUrl(m.away_badge_url) || logoOf(awayRaw) },
    score: { home: Number(m.score?.home ?? first(m, ['homeScore', 'home_score'])) || 0, away: Number(m.score?.away ?? first(m, ['awayScore', 'away_score'])) || 0 },
    status: {
      isLive,
      isFinished,
      isHalfTime: /^(ht|half ?time)$/i.test(statusRaw) || /^(half_?time|break)$/i.test(String(m.clock?.phase || '')),
      isUpcoming,
      name: isLive ? 'LIVE' : isFinished ? 'FT' : 'Sắp diễn ra',
      text: isLive ? 'LIVE' : isFinished ? 'Kết thúc' : 'Sắp diễn ra',
      elapsedTime: isLive ? String(m.clock?.display || '') : '',
      minutes: isLive ? String(m.clock?.display || '') : ''
    },
    stats: { halfTimeScore: '0-0', corners: '0-0', yellowCards: '0-0' },
    matchTime: date.getTime(),
    matchTimeTimestamp: date.getTime(),
    timeFormatted: `${timeStr} - ${dd}/${mm}`,
    dateStr,
    timeStr,
    isHot: !!first(m, ['hot', 'isHot', 'is_hot', 'pinned']),
    commentators,
    streamers: commentators,
    streamUrl: commentators[0]?.streamUrl || '',
    // Trận chưa live / chưa có link vẫn có liveUrl (trang embed) — cùng lý do với gavang33.service.js.
    stream: { liveUrl, streamerName: commentators[0]?.name || null, streamerAvatar: null },
    odds: null
  };
}

function buildCommentators(m, roomId, urls) {
  const seen = new Set();
  const list = [];
  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    list.push({
      id: `${roomId}_${list.length}`,
      name: list.length ? `Bánh Đa ${list.length + 1}` : (String(m?.commentator_name || '').trim() || 'Bánh Đa TV'),
      avatar: null,
      streamUrl: url,
      isLive: true,
      cdn: 'HLS',
      // CDN media đòi Referer = trang embed (bắt DevTools) — m3uPlaylist.js ghi vào #EXTVLCOPT.
      referer: embedUrl(roomId)
    });
  }
  return list;
}

function mapStreams(match) {
  return (match?.commentators || []).map((c) => ({
    id: c.id,
    streamerId: c.id,
    name: c.name,
    streamerName: c.name,
    avatar: c.avatar,
    streamerAvatar: c.avatar,
    link: c.streamUrl,
    m3u8Url: c.streamUrl,
    playUrl: c.streamUrl,
    format: 'hls',
    cdn: c.cdn,
    quality: 'HD',
    referer: c.referer
  }));
}

// ---------------------------------------------------------------- service
const todayVN = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });

class BanhDaTvService {
  async fetchScope(scope) {
    const { data } = await client.get('/api/calendar/v1/live', {
      params: { scope },
      headers: { Referer: `${BANHDA_BASE_URL}/embed/tran/${SEED_ROOM}?source=${EMBED_SOURCE}` }
    });
    if (typeof data === 'string') throw new Error('phản hồi không phải JSON (trang chặn/challenge)');
    return pickMatchList(data).map((m) => normalizeMatch(m, scope));
  }

  /** Danh sách trận (hôm nay + ngày mai), dùng chung 1 kết quả trong SNAPSHOT_TTL_MS cho cả tab live lẫn upcoming. */
  async fetchAllMatches() {
    if (this.snapshot && Date.now() - this.snapshot.at < SNAPSHOT_TTL_MS) return this.snapshot.matches;
    if (!this.snapshotPromise) {
      this.snapshotPromise = this.loadAll()
        .then((matches) => { this.snapshot = { at: Date.now(), matches }; return matches; })
        .finally(() => { this.snapshotPromise = null; });
    }
    return this.snapshotPromise;
  }

  axiosUsable() {
    return FETCH_MODE === 'axios' || (FETCH_MODE === 'auto' && Date.now() >= (this.axiosBlockedUntil || 0));
  }

  async loadAll() {
    const days = [todayVN(0), todayVN(1)];
    if (this.axiosUsable()) {
      try {
        return await this.loadViaAxios(days);
      } catch (error) {
        if (FETCH_MODE === 'axios') throw error;
        this.axiosBlockedUntil = Date.now() + AXIOS_BLOCK_MS;
        console.log(`[banhdatv] axios bị chặn (${error.message}) -> chuyển sang trình duyệt Chromium (nhớ ${AXIOS_BLOCK_MS / 60000} phút)`);
      }
    }
    return this.loadViaBrowser(days);
  }

  async loadViaAxios(days) {
    // hôm nay + ngày mai (trận sắp đá trong 24h); lỗi 1 ngày không làm mất ngày kia
    const results = await Promise.allSettled(days.map((d) => this.fetchScope(d)));
    const byId = new Map();
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      for (const m of r.value) if (!byId.has(m.matchId)) byId.set(m.matchId, m);
    }
    if (!byId.size && results.every((r) => r.status === 'rejected')) throw results[0].reason;
    return [...byId.values()];
  }

  /**
   * FIX 11/12/2026 (lần 3): API TRẢ 400 {"schema":"calendar-error.v1","code":"INVALID_REQUEST"} — tức request ĐÃ tới được ứng dụng (không phải WAF chặn),
   * nhưng ứng dụng chê tham số. Chưa có mẫu request thật nên thử lần lượt vài dạng tham số/header phổ biến, dạng nào trả JSON thì NHỚ lại
   * (this.liveVariant) cho các lượt sau; dạng nào 400 thì log nguyên thân phản hồi để biết server đòi gì. Có mẫu thật thì chỉ cần sửa LIVE_VARIANTS.
   * Ghi đè bằng BANHDATV_LIVE_QUERY (vd "scope={d}&tz=Asia/Ho_Chi_Minh", {d} = ngày YYYY-MM-DD) — được thử đầu tiên.
   */
  async fetchLiveVariants(ctx, d, entryUrl) {
    const variants = [
      ...(process.env.BANHDATV_LIVE_QUERY ? [{ q: process.env.BANHDATV_LIVE_QUERY }] : []),
      { q: 'scope={d}' },
      { q: 'scope={d}', ref: 'entry' },
      { q: 'scope={d}', plain: true },
      { q: 'scope={d}&after=0' },
      { q: 'scope={d}&since={now}' },
      { q: 'scope={d}&after=0&since={now}' },
      { q: 'scope={d}&generation=0' },
      { q: 'scope={d}&generation=0&after=0&since=0' },
      { q: 'scope={d}&tz=Asia/Ho_Chi_Minh' },
      { q: 'scope={d}&timezone=Asia/Ho_Chi_Minh' },
      { q: 'scope={d}&tz=%2B07:00' },
      { q: 'scope={d}&sport=football' },
      { q: 'scope=today' },
      { q: 'scope=live' },
      { q: 'scope=all' },
      { q: '' }
    ];
    const order = Number.isInteger(this.liveVariant) ? [this.liveVariant, ...variants.map((_, i) => i).filter((i) => i !== this.liveVariant)] : variants.map((_, i) => i);
    let last = { status: 0, json: null, text: '', error: '' };
    for (const i of order) {
      const v = variants[i];
      const url = `/api/calendar/v1/live${v.q ? `?${v.q.replace(/\{d\}/g, d).replace(/\{now\}/g, encodeURIComponent(new Date(Date.now() - 3600000).toISOString()))}` : ''}`;
      // eslint-disable-next-line no-await-in-loop
      const r = await ctx.fetchJson(url, { waitMs: v.plain || last.status === 400 ? 3000 : 20000, referrer: v.ref === 'entry' ? entryUrl : embedUrl(SEED_ROOM), ...(v.plain ? { headers: { Accept: '*/*' } } : {}) });
      if (r.json) {
        if (this.liveVariant !== i) { this.liveVariant = i; console.log(`[banhdatv] /live dùng dạng tham số #${i}: ${url}`); }
        return r;
      }
      console.log(`[banhdatv] /live thử ${url} -> HTTP ${r.status}${r.error ? ` (${r.error})` : ''} ${String(r.text || '').replace(/\s+/g, ' ').slice(0, 300)}`);
      last = r;
    }
    return last;
  }

  /** Chromium: mở trang vào (giả iframe của banhdatv.live), lấy danh sách 2 ngày + video-status các phòng live thiếu link ngay trong trang. */
  async loadViaBrowser(days) {
    const errors = [];
    for (const entry of ENTRY_PATHS) {
      const entryUrl = /^https?:/i.test(entry) ? entry : `${BANHDA_BASE_URL}${entry.startsWith('/') ? '' : '/'}${entry}`;
      try {
        // eslint-disable-next-line no-await-in-loop
        const matches = await this.loadViaBrowserFrom(entryUrl, days);
        if (matches) return matches;
      } catch (error) {
        errors.push(`[${entryUrl}] ${error.message}`);
        console.log(`[banhdatv] trang vào ${entryUrl} thất bại: ${error.message}`);
      }
    }
    throw new Error(errors.join(' || ') || 'không có trang vào nào dùng được');
  }

  async loadViaBrowserFrom(entryUrl, days) {
    return withPageSession(entryUrl, async (ctx) => {
      const apiHeaders = null;
      const fetched = await Promise.all(days.map(async (d) => ({ d, r: await this.fetchLiveVariants(ctx, d, entryUrl) })));
      const byId = new Map();
      for (const { d, r } of fetched) {
        if (!r.json) continue;
        const list = pickMatchList(r.json);
        if (!list.length && r.text.length > 2) console.log(`[banhdatv] trình duyệt: scope ${d} có JSON nhưng không nhận ra trận nào (khoá gốc: ${Object.keys(r.json || {}).slice(0, 8).join(',') || 'mảng'})`);
        for (const m of list.map((x) => normalizeMatch(x, d))) if (!byId.has(m.matchId)) byId.set(m.matchId, m);
      }
      if (!byId.size && fetched.every((f) => !f.r.json)) {
        // In kèm thân phản hồi (400/403...) để biết WAF chặn hay API đòi tham số khác.
        const detail = fetched.map(({ d, r }) => `scope ${d} -> HTTP ${r.status}${r.error ? ` (${r.error})` : ''} body="${String(r.text || '').replace(/\s+/g, ' ').slice(0, 500)}"`).join('; ');
        throw new Error(`trình duyệt ${entryUrl} HTTP ${ctx.navStatus}, title "${ctx.title}"${isBlockedPage(ctx.navStatus, ctx.title) ? ' [bị Cloudflare chặn]' : ''}: ${detail}; request thấy: ${ctx.seen.slice(0, 4).join(' | ') || 'không'}`);
      }
      const matches = [...byId.values()];

      // Trận live mà danh sách chưa kèm link -> hỏi video-status từng phòng ngay trong trang này (4 luồng song song).
      const need = matches.filter((m) => m.status.isLive && !m.commentators.length).slice(0, MAX_ROOM_RESOLVE);
      let next = 0;
      const worker = async () => {
        while (next < need.length) {
          const m = need[next]; next += 1;
          // eslint-disable-next-line no-await-in-loop
          const r = await ctx.fetchJson(`/api/calendar/v1/rooms/${m.originalId}/video-status?playback=1`, { referrer: embedUrl(m.originalId), waitMs: 6000 });
          const urls = [...new Set(extractM3u8(r.json))];
          if (urls.length) {
            m.commentators = buildCommentators({}, m.originalId, urls);
            m.streamers = m.commentators;
            m.streamUrl = m.commentators[0].streamUrl;
            m.stream.streamerName = m.commentators[0].name;
          }
          m.streamsChecked = true;
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      return matches;
    }, { timeoutMs: 30000, referer: PARENT_URL });
  }

  /** Link phát của 1 phòng: video-status?playback=1 (axios nếu chưa bị chặn, không thì trình duyệt mở trang embed). */
  async resolveRoomStreams(roomId) {
    if (this.axiosUsable()) {
      try {
        const { data } = await client.get(`/api/calendar/v1/rooms/${roomId}/video-status`, {
          params: { playback: 1 },
          headers: { Referer: embedUrl(roomId), Origin: BANHDA_BASE_URL }
        });
        const urls = [...new Set(extractM3u8(data))];
        if (urls.length || FETCH_MODE === 'axios') return urls;
      } catch (error) {
        if (FETCH_MODE === 'axios') throw error;
        this.axiosBlockedUntil = Date.now() + AXIOS_BLOCK_MS;
      }
    }
    return withPageSession(embedUrl(roomId), async (ctx) => {
      const r = await ctx.fetchJson(`/api/calendar/v1/rooms/${roomId}/video-status?playback=1`, { referrer: embedUrl(roomId), waitMs: 10000 });
      return [...new Set(extractM3u8(r.json))];
    }, { timeoutMs: 20000, referer: PARENT_URL });
  }

  async getAllMatchesByTab(tab, sport = 'all') {
    try {
      const all = await this.fetchAllMatches();
      let filtered = all;
      if (tab === 'live') filtered = all.filter((m) => m.status.isLive);
      else if (tab === 'upcoming') filtered = all.filter((m) => m.status.isUpcoming);
      if (sport !== 'all') filtered = filtered.filter((m) => m.sport === sport);

      // Trận đang live mà danh sách chưa kèm link -> hỏi video-status từng phòng (tối đa 40).
      if (tab === 'live') {
        const need = filtered.filter((m) => !m.commentators.length && !m.streamsChecked).slice(0, MAX_ROOM_RESOLVE);
        await Promise.all(need.map(async (m) => {
          try {
            const urls = await this.resolveRoomStreams(m.originalId);
            if (urls.length) {
              m.commentators = buildCommentators({}, m.originalId, urls);
              m.streamers = m.commentators;
              m.streamUrl = m.commentators[0].streamUrl;
              m.stream.streamerName = m.commentators[0].name;
            }
          } catch { /* phòng chưa phát — bỏ qua, lọc ở dưới */ }
        }));
        filtered = filtered.filter((m) => m.commentators.length > 0);
      }
      return { matches: filtered, hasMore: false, totalCount: filtered.length };
    } catch (error) {
      console.error(`[banhdatv] Error fetching BanhDaTV tab ${tab}: ${error.message}`);
      return { matches: [], hasMore: false, totalCount: 0 };
    }
  }

  async getStreamLinks(matchId) {
    try {
      const roomId = String(matchId).replace(/^bd_/, '');
      // 1) Đã có link từ lượt quét danh sách vừa rồi -> dùng luôn, khỏi mở thêm trình duyệt.
      if (this.snapshot && Date.now() - this.snapshot.at < 60000) {
        const hit = this.snapshot.matches.find((m) => m.originalId === roomId);
        if (hit?.commentators?.length) return mapStreams(hit);
      }
      // 2) video-status.
      let urls = [];
      try {
        urls = await this.resolveRoomStreams(roomId);
      } catch (e) { console.log(`[banhdatv] video-status ${roomId}: ${e.message}`); }
      // 3) Dự phòng: để player trang embed tự gọi m3u8 rồi bắt request bằng Chromium (như Khán Đài).
      if (!urls.length) {
        try {
          const { found } = await captureM3u8ViaBrowser(embedUrl(roomId), { referer: PARENT_URL, timeoutMs: 14000 });
          urls = [...new Set(found.filter((f) => f.status === null || f.status === undefined || f.status < 400).map((f) => f.url))];
        } catch (e) { console.log(`[banhdatv] bắt m3u8 ${roomId}: ${e.message}`); }
      }
      if (!urls.length) return [];
      return mapStreams({ commentators: buildCommentators({}, roomId, urls) });
    } catch (error) {
      console.error('[banhdatv] Error fetching BanhDaTV stream links:', error.message);
      return [];
    }
  }
}

const banhdatvService = new BanhDaTvService();
export default banhdatvService;
