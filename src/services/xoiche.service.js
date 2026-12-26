import { createHttpClient } from '@/src/utils/httpClient';
import { isStaleLiveMatch } from '@/src/utils/playerGet';
import { filterMinorLeagues } from '@/src/utils/leagueFilter';
import { fetchPageGlobal, captureM3u8ViaBrowser, captureJsonViaBrowser } from '@/src/utils/browserFetch';

// Nguồn Xôi Chè TV (xoiche.live — canonical hiện tại: xoiche1.live).
// Site là Nuxt 3 (SSR). Toàn bộ dữ liệu trang chủ nằm trong
//   <script type="application/json" id="__NUXT_DATA__">[ ... ]</script>
// ở dạng "devalue" (mảng phẳng, giá trị tham chiếu nhau bằng chỉ số). Sau khi giải mã:
//   data['home-initial-data'].rawMatches = [ {...trận}, ... ]   (36 trận, hasApiMore=true -> còn trận ở API phân trang)
// mỗi trận có: id, slug, status ('live' | 'scheduled' | 'finished'), start_time (ISO +07:00),
//   home_score/away_score, match_time ('FT', phút...), home_team_name/away_team_name (+ home_team.logo...),
//   tournament_name, sport_slug (football, volleyball, basketball, tennis, badminton, table-tennis, esports),
//   commentator_streams[] = { stream_url (HLS), flv_stream_url, is_live, commentator{name, slug, avatar} }.
// Link HLS là link CÔNG KHAI dạng https://live.khoga.space/live/livehub<N>/index.m3u8 (không token trong URL).
// KHÔNG dùng backup_stream_url: đó là địa chỉ rtmp:// kèm sign để BLV ĐẨY luồng lên.
//
// CHƯA XÁC NHẬN: CDN khoga.space có đòi Referer hay không (proxy hls.js sẽ thử không Referer rồi tới Referer site).
// CHƯA CÓ: các trận ở trang 2+ (API phân trang của site, chưa bắt được request) — hiện chỉ lấy trận trong trang chủ.
const XOICHE_BASE_URL = String(process.env.XOICHE_DOMAIN || process.env.XOICHE_BASE_URL || 'https://xoiche.live').replace(/\/+$/, '');
const XOICHE_MIRRORS = String(process.env.XOICHE_MIRRORS || '')
  .split(/[,\s]+/)
  .map((u) => u.trim())
  .filter(Boolean)
  .map((u) => (/^https?:\/\//i.test(u) ? u : `https://${u}`).replace(/\/+$/, ''));
const XOICHE_BASES = [...new Set([XOICHE_BASE_URL, ...XOICHE_MIRRORS])];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const client = createHttpClient(
  {
    baseURL: XOICHE_BASE_URL,
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8'
    },
    timeout: 12000
  },
  { maxAttempts: 2 }
);

const MAX_RESOLVE_PER_MATCH = 6;
const HOMEPAGE_TTL_MS = 45000;
const STALE_MAX_MS = 10 * 60 * 1000;

const SPORT_INFO = {
  football: { name: 'BÓNG ĐÁ', icon: 'fa-futbol' },
  volleyball: { name: 'BÓNG CHUYỀN', icon: 'fa-volleyball' },
  basketball: { name: 'BÓNG RỔ', icon: 'fa-basketball' },
  tennis: { name: 'QUẦN VỢT', icon: 'fa-table-tennis-paddle-ball' },
  badminton: { name: 'CẦU LÔNG', icon: 'fa-shuttlecock' },
  'table-tennis': { name: 'BÓNG BÀN', icon: 'fa-table-tennis-paddle-ball' },
  esports: { name: 'ESPORTS', icon: 'fa-gamepad' }
};

function abs(url, base = XOICHE_BASE_URL) {
  if (!url) return '';
  if (/^(https?:)?\/\//i.test(url)) return url.startsWith('//') ? `https:${url}` : url;
  return `${base}${url.startsWith('/') ? '' : '/'}${url}`;
}

/** Giải mã payload Nuxt (devalue) -> object gốc. */
function decodeNuxtData(arr) {
  const memo = new Map();
  const WRAPPERS = new Set(['ShallowReactive', 'Reactive', 'Ref', 'ShallowRef', 'readonly', 'shallowReadonly']);
  const res = (i) => {
    if (typeof i !== 'number') return i;
    if (i < 0) return null; // undefined / null / NaN / Infinity -> null
    if (memo.has(i)) return memo.get(i);
    const v = arr[i];
    let out;
    if (Array.isArray(v)) {
      if (v.length === 2 && typeof v[0] === 'string' && WRAPPERS.has(v[0])) {
        out = res(v[1]);
      } else if (typeof v[0] === 'string' && ['Set', 'Map', 'Date', 'BigInt', 'RegExp', 'null', 'undefined'].includes(v[0])) {
        out = v[0] === 'Date' ? arr[v[1]] : null;
      } else {
        out = [];
        memo.set(i, out);
        for (const x of v) out.push(res(x));
      }
    } else if (v && typeof v === 'object') {
      out = {};
      memo.set(i, out);
      for (const k of Object.keys(v)) out[k] = res(v[k]);
    } else {
      out = v;
    }
    memo.set(i, out);
    return out;
  };
  return res(0);
}

// FIX (02/12/2026 — "không lấy được trận nào — rawMatches rỗng"): trình duyệt đọc được __NUXT_DATA__ nhưng bản cũ chỉ tìm đúng
// data['home-initial-data'].rawMatches rồi lọc theo field `commentator_streams`/`commentators`; site đổi tên key/cấu trúc là ra rỗng.
// Giờ: (1) thử đúng đường dẫn cũ, (2) không có thì QUÉT toàn bộ dữ liệu giải mã để tìm mảng "trông như danh sách trận"
// (có id/slug + status + tên đội), (3) nhận trận có BLV theo bất kỳ field nào có chữ commentator/stream/blv; nếu danh sách có trận
// nhưng không trận nào có field BLV thì vẫn giữ các trận LIVE để bước sau tự lấy link từ trang trận. Lý do rỗng được ghi vào lastParseNote.
let lastParseNote = '';

function looksLikeMatch(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o)
    && (o.slug || o.id) && (o.status || o.match_status)
    && (o.home_team_name || o.home_team || o.home || o.teams || o.away_team_name);
}

function findMatchArrays(root) {
  const out = [];
  const seen = new Set();
  const walk = (v, path, depth) => {
    if (!v || typeof v !== 'object' || depth > 8 || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      const matches = v.filter(looksLikeMatch);
      if (matches.length && matches.length >= Math.ceil(v.length / 2)) { out.push({ path, list: matches }); return; }
      v.slice(0, 50).forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
      return;
    }
    for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1);
  };
  walk(root, '', 0);
  return out;
}

function hasStreamsField(r) {
  if (!r || typeof r !== 'object') return false;
  return Object.entries(r).some(([k, v]) => {
    if (!/(commentator|stream|blv)/i.test(k) || /(backup|rtmp|push|publish|ingest)/i.test(k)) return false;
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === 'object') return Object.keys(v).length > 0;
    return typeof v === 'string' && v.length > 3;
  });
}

/** Lấy mảng trận thô từ chuỗi JSON của <script id="__NUXT_DATA__">. */
function parseNuxtPayload(jsonText) {
  const arr = JSON.parse(jsonText);
  const root = decodeNuxtData(arr);
  const home = root?.data?.['home-initial-data'];
  let list = home?.rawMatches || home?.fetchedMatches || [];
  let via = 'home-initial-data';
  if (!Array.isArray(list) || !list.length) {
    const cands = findMatchArrays(root).sort((a, b) => b.list.length - a.list.length);
    if (cands.length) { list = cands[0].list; via = cands[0].path || '(gốc)'; } else list = [];
  }
  const withBlv = list.filter(hasStreamsField);
  let note = `${via}: ${list.length} trận, ${withBlv.length} có BLV`;
  if (!list.length) {
    // Từ 02/12/2026 payload SSR KHÔNG có mục `data` (chỉ có state/once/_errors...) -> danh sách trận do trình duyệt tải sau bằng API.
    const hasData = !!(root && typeof root === 'object' && root.data && typeof root.data === 'object');
    const rootKeys = root && typeof root === 'object' ? Object.keys(root).slice(0, 12).join(',') : typeof root;
    note += hasData
      ? ` | keys data: [${Object.keys(root.data).slice(0, 12).join(',')}] | home-initial-data: ${home && typeof home === 'object' ? `keys [${Object.keys(home).slice(0, 12).join(',')}]` : String(home)}`
      : ` | payload SSR không có mục data (keys gốc: [${rootKeys}], dài ${String(jsonText).length}) -> danh sách trận tải sau bằng API`;
  }
  lastParseNote = note;
  if (withBlv.length) return withBlv;
  // Không trận nào có field BLV: giữ trận đang LIVE để bước sau thử lấy link từ trang trận.
  const live = list.filter((r) => /live/i.test(String(r?.status || r?.match_status || '')));
  if (list.length) {
    lastParseNote += ` | keys trận mẫu: [${Object.keys(list[0]).slice(0, 40).join(',')}] | giữ ${live.length} trận live`;
    live.forEach((r) => { r.__noBlvField = true; });
  }
  return live;
}

function extractPayloadFromHtml(html) {
  const m = String(html || '').match(/<script[^>]*id=["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  return m ? m[1] : '';
}

const BROWSER_EVAL = `(() => { const s = document.getElementById('__NUXT_DATA__'); return s ? s.textContent : null; })()`;

async function fetchRawMatchesViaBrowser(base) {
  const { data, status, diagnostic } = await fetchPageGlobal(`${base}/`, { evalExpr: BROWSER_EVAL, timeoutMs: 28000, userAgent: UA });
  if (!data || typeof data !== 'string') {
    const d = diagnostic ? ` | title="${diagnostic.title}"` : '';
    throw new Error(`trình duyệt không đọc được __NUXT_DATA__ (HTTP ${status || 'n/a'})${d}`);
  }
  return parseNuxtPayload(data);
}

// FIX (19/11/2026 — "không lấy được link các trận live"): trang trận hiện có bộ chọn chất lượng FHD/HD/SD và nạp luồng SAU khi tải
// ("Đang tải luồng phát..."), nên link không còn chắc nằm ở field `stream_url` như trước. Bản cũ chỉ đọc đúng `stream_url` -> trận live
// không có link -> bị chuyển thành "Chờ BLV" rồi mất khỏi tab live. Giờ quét SÂU mọi field của BLV để tìm link .m3u8/.flv (field nào
// cũng được: hls_url, fhd/hd/sd, urls{...}, streams[...]), ưu tiên FHD > HD > SD, bỏ rtmp/backup/push.
const STREAM_URL_RE = /^(?:https?:)?\/\/[^\s"'<>]+?\.(?:m3u8|flv)(?:\?[^\s"'<>]*)?$|^(?:https?:)?\/\/[^\s"'<>]+\/index\.m3u8(?:\?[^\s"'<>]*)?$/i;
const BAD_KEY_RE = /(backup|rtmp|push|publish|ingest|thumb|avatar|logo|image|poster)/i;
function qualityRank(path) {
  const k = String(path).toLowerCase();
  if (/(fhd|1080|full_?hd)/.test(k)) return 0;
  if (/(^|[^a-z])hd([^a-z]|$)|720/.test(k)) return 1;
  if (/(^|[^a-z])sd([^a-z]|$)|480|360/.test(k)) return 3;
  return 2;
}
function extractStreamUrls(obj, base = XOICHE_BASE_URL, maxDepth = 6) {
  const found = [];
  const walk = (v, path, depth) => {
    if (depth > maxDepth || v === null || v === undefined) return;
    if (typeof v === 'string') {
      const t = v.trim().replace(/\\\//g, '/');
      if (STREAM_URL_RE.test(t) || (/^\/[^\s]*\.m3u8(\?|$)/i.test(t))) found.push({ url: abs(t, base), path });
      return;
    }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1)); return; }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (BAD_KEY_RE.test(k)) continue;
        walk(x, `${path}.${k}`, depth + 1);
      }
    }
  };
  walk(obj, '', 0);
  const seen = new Set();
  return found
    .map((f, i) => ({ ...f, i, rank: qualityRank(f.path) + (/\.m3u8(\?|$)|\/index\.m3u8/i.test(f.url) ? 0 : 0.5) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .filter((f) => (seen.has(f.url) ? false : (seen.add(f.url), true)))
    .map((f) => f.url);
}

// Link đã lấy được riêng cho từng trận (từ API chi tiết / trình duyệt) — nhớ vài phút để khỏi lấy lại mỗi lượt quét.
const resolvedLinks = new Map(); // `${id}` -> { at, urls: [], ok }
const RESOLVED_TTL_MS = 3 * 60 * 1000;
const RESOLVED_FAIL_TTL_MS = 60 * 1000;

function pickStreams(raw, base, { ignoreLiveFlag = false } = {}) {
  const list = [];
  const seen = new Set();
  const push = (c, bio) => {
    const who = c.commentator || c || {};
    const direct = abs(c?.stream_url || '', base);
    const urls = [];
    if (/^https?:\/\//i.test(direct) && /\.(?:m3u8|flv)(?:\?|$)/i.test(direct)) urls.push(direct);
    // stream_url có thể là link không đuôi (token) -> vẫn nhận như bản cũ nếu là http(s).
    else if (/^https?:\/\//i.test(direct)) urls.push(direct);
    for (const u of extractStreamUrls(c, base)) if (!urls.includes(u)) urls.push(u);
    const best = urls.find((u) => /\.m3u8(\?|$)|\/index\.m3u8/i.test(u)) || urls[0];
    if (!best || seen.has(best)) return;
    seen.add(best);
    const flv = c.flv_stream_url || who.flv_stream_url || urls.find((u) => /\.flv(\?|$)/i.test(u)) || '';
    list.push({
      id: `${raw.id}_${who.slug || who.id || list.length}`,
      name: who.name || bio || `BLV ${list.length + 1}`,
      avatar: who.avatar_url || who.avatar ? abs(who.avatar_url || who.avatar, base) : null,
      streamUrl: best,
      flvStreamUrl: flv ? abs(flv, base) : '',
      isLive: true,
      cdn: 'HLS',
      // Player của site đặt referrerpolicy="no-referrer" (xem trang trận) -> KHÔNG ép Referer; m3uPlaylist tự dò ([null, site]).
      referer: null
    });
  };
  for (const cs of raw.commentator_streams || []) {
    // BLV chưa bật phát (is_live=false) thì link chưa có luồng -> bỏ (trừ lượt dự phòng ignoreLiveFlag).
    if (cs?.is_live === false && !ignoreLiveFlag) continue;
    push(cs);
  }
  if (!list.length) {
    for (const c of raw.commentators || []) {
      if (c?.is_live === false && !ignoreLiveFlag) continue;
      push(c);
    }
  }
  // Link đã lấy riêng cho trận này (API chi tiết / trình duyệt) — gắn cho BLV đầu tiên của trận.
  if (!list.length) {
    const r = resolvedLinks.get(String(raw.id));
    if (r?.ok && r.urls.length) {
      const who = raw.commentator_streams?.[0]?.commentator || raw.commentators?.[0] || {};
      const best = r.urls.find((u) => /\.m3u8(\?|$)|\/index\.m3u8/i.test(u)) || r.urls[0];
      list.push({
        id: `${raw.id}_${who.slug || 'blv'}`,
        name: who.name || 'BLV',
        avatar: who.avatar_url || who.avatar ? abs(who.avatar_url || who.avatar, base) : null,
        streamUrl: best,
        flvStreamUrl: r.urls.find((u) => /\.flv(\?|$)/i.test(u)) || '',
        isLive: true,
        cdn: 'HLS',
        referer: null
      });
    }
  }
  return list;
}

function mapStatus(raw) {
  const s = String(raw.status || '').toLowerCase();
  const mt = String(raw.match_time || '').toUpperCase();
  if (s === 'live') return { isLive: true, isFinished: false, isUpcoming: false, isHalfTime: mt === 'HT' };
  if (s === 'finished' || s === 'ended' || s === 'cancelled' || s === 'postponed') return { isLive: false, isFinished: true, isUpcoming: false, isHalfTime: false };
  return { isLive: false, isFinished: false, isUpcoming: true, isHalfTime: false };
}


// Tên giải trên site trùng nhau giữa các nước ("Premier League" của Anh, Nga, Belarus...; "Serie A" của Ý, Brazil...).
// Bộ lọc giải nhỏ so khớp theo TÊN nên sẽ giữ nhầm giải nước khác. Dựa vào id giải (api_football_id của apifootball)
// để đổi tên giải lạ thành "<Nước> <tên giải>" -> bộ lọc loại đúng; giải gốc (Anh/Tây Ban Nha/Ý/Đức/Pháp) giữ nguyên tên.
const TOP5_LEAGUE_IDS = { 'premier league': 152, 'la liga': 302, 'serie a': 207, 'bundesliga': 175, 'ligue 1': 168 };
// FIX (12/12/2026 — "Xôi Chè có Ngoại hạng Anh nhưng thiếu vài trận như Liverpool - Leeds dù trang chủ có"): khi `tournament.api_football_id`
// của trận KHÁC id mong đợi (site có nhiều bản ghi giải trùng tên / import từ feed khác), leagueName trả \"England Premier League\"
// (hoặc \"Premier League (giai khac)\") -> bộ lọc giải (ALLOW chỉ nhận đúng \"Premier League\") loại nhầm trận Ngoại hạng Anh thật.
// Giờ: nếu quốc gia của đội/giải đúng là nước chủ nhà của giải đó (England/Spain/Italy/Germany/France) thì trả đúng tên giải gốc.
// Serie A Brazil, Premier League Ai Cập... (quốc gia khác) vẫn giữ tên có quốc gia để bị lọc như cũ.
const TOP5_LEAGUE_COUNTRY = {
  'premier league': /\b(england|english|united kingdom|uk|anh)\b/i,
  'la liga': /\b(spain|spanish|tay ban nha)\b/i,
  'serie a': /\b(italy|italian|y)\b/i,
  'bundesliga': /\b(germany|german|duc)\b/i,
  'ligue 1': /\b(france|french|phap)\b/i
};
const leagueNameSeen = new Set();
function leagueName(r) {
  const name = String(r.tournament_name || r.tournament?.name || '').trim();
  const want = TOP5_LEAGUE_IDS[name.toLowerCase()];
  const id = Number(r.tournament?.api_football_id);
  if (want && id && id !== want) {
    // FIX (19/11/2026): đội nhà có country='intl' (vd Corinthians) làm `c` = 'intl' nên Serie A của Brazil bị gán nhầm \"(giai khac)\" và
    // trận live bị bộ lọc giải nhỏ loại (tab live = 0 trận). Giờ lấy country KHÁC 'intl' của bất kỳ đội nào; Serie A id 99 = Brazil.
    const countries = [r.home_team?.country, r.away_team?.country, r.tournament?.country, r.tournament?.country_name, r.country]
      .map((x) => String(x || '').trim()).filter((x) => x && x.toLowerCase() !== 'intl');
    const c = countries[0] || '';
    const key = `${name}|${id}|${c}`;
    if (!leagueNameSeen.has(key)) {
      leagueNameSeen.add(key);
      console.log(`[xoiche] giải \"${name}\" có api_football_id=${id} (mong đợi ${want}), quốc gia đội/giải: [${countries.join(', ') || 'không có'}] — ví dụ trận ${r.home_team_name || r.home_team?.name || '?'} - ${r.away_team_name || r.away_team?.name || '?'}`);
    }
    if (name.toLowerCase() === 'serie a' && (/brazil/i.test(c) || id === 99)) return 'Brazilian Serie A';
    const home = TOP5_LEAGUE_COUNTRY[name.toLowerCase()];
    if (home && countries.some((x) => home.test(x))) return name; // đúng nước chủ nhà -> giải thật
    return c ? `${c} ${name}` : `${name} (giai khac)`;
  }
  return name;
}

// FIX (13/11/2026 — "đến giờ live là danh sách trận bị mất"): site đổi status sang 'live' ngay giờ bóng lăn nhưng BLV chưa
// bật phát (commentator_streams[].is_live=false) -> không có link -> bị loại khỏi tab live, mà cũng không còn là
// 'scheduled' nên rơi khỏi tab sắp diễn ra => mất hẳn. Giờ trận live CHƯA có link phát được chuyển thành "chờ BLV"
// (isUpcoming + isWaiting) và tự thành LIVE ở lần quét sau khi BLV bật phát. Giữ tối đa XOICHE_WAIT_MAX_MIN phút (mặc định 180).
const WAIT_MAX_MS = (() => {
  const n = Number(process.env.XOICHE_WAIT_MAX_MIN);
  return (Number.isFinite(n) && n > 0 ? n : 180) * 60 * 1000;
})();

// FIX (02/12/2026 — "có trận đang live mà không bắt được": live 0/0, sắp đá 14, 26 trận có BLV từ API lịch):
// mapStatus chỉ coi là live khi status === 'live'. Danh sách API có thể dùng chữ khác (in_play/playing/2H...), hoặc chỉ bật cờ
// is_live ở BLV. normalizeStatuses đưa các trường hợp đó về 'live' để đi tiếp luồng lấy link; reportListStats ghi phân bố trạng thái
// (và 1 trận mẫu nếu có trận đã qua giờ đá mà vẫn chưa live) để lần sau nhìn log là biết site trả gì.
const LIVE_STATUS_RE = /^(in_?play|inplay|playing|started|ongoing|running|in_?progress|in-progress|1h|2h|ht|half_?time|first_?half|second_?half|extra_?time|et|penalt(?:y|ies)|break|live_?now|đang\s*(?:diễn ra|đá))$/i;
const DONE_STATUS_RE = /^(finished|ended|cancelled|canceled|postponed|ft|abandoned|suspended)$/i;

function blvStreamList(r) {
  return [...(Array.isArray(r?.commentator_streams) ? r.commentator_streams : []), ...(Array.isArray(r?.commentators) ? r.commentators : [])];
}

function streamHasLiveFlag(r) {
  return blvStreamList(r).some((cs) => cs && (cs.is_live === true || cs.live === true));
}

function normalizeStatuses(list) {
  const now = Date.now();
  let promoted = 0;
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const s = String(r.status ?? r.match_status ?? '').trim().toLowerCase();
    if (s === 'live' || DONE_STATUS_RE.test(s)) { if (s === 'live') r.status = 'live'; continue; }
    const start = Date.parse(r.start_time || r.start_at || r.kickoff_time || '') || 0;
    let live = LIVE_STATUS_RE.test(s) || r.is_live === true || r.live === true || r.isLive === true;
    // BLV đã bật phát (is_live) quanh giờ đá -> coi là live dù trạng thái trận ghi chữ khác.
    if (!live && start && streamHasLiveFlag(r) && start <= now + 15 * 60 * 1000 && start >= now - 4 * 3600 * 1000) live = true;
    if (live) { r.status = 'live'; promoted += 1; }
  }
  return promoted;
}

function sampleRaw(r) {
  const cs = blvStreamList(r)[0] || null;
  const o = {
    id: r.id,
    status: r.status ?? r.match_status,
    start_time: r.start_time,
    keys: Object.keys(r).slice(0, 24).join(','),
    blv0: cs ? { keys: Object.keys(cs).slice(0, 12).join(','), is_live: cs.is_live, co_stream_url: !!(cs.stream_url || cs.flv_stream_url) } : null
  };
  return JSON.stringify(o).replace(/token=[^"&]+/g, 'token=***').slice(0, 520);
}

function reportListStats(list, promoted) {
  const by = {};
  for (const r of list) { const k = String(r?.status ?? r?.match_status ?? '(trống)').toLowerCase(); by[k] = (by[k] || 0) + 1; }
  const dist = Object.entries(by).map(([k, v]) => `${k}×${v}`).join(', ') || '(rỗng)';
  const now = Date.now();
  const suspicious = list.find((r) => {
    const st = Date.parse(r?.start_time || '') || 0;
    return st && st <= now && st >= now - 3 * 3600 * 1000 && !/^live$/i.test(String(r?.status || '')) && !DONE_STATUS_RE.test(String(r?.status || ''));
  });
  const msg = `[xoiche] danh sách ${list.length} trận — trạng thái: ${dist}${promoted ? ` (tự nhận ${promoted} trận live theo cờ BLV/trạng thái lạ)` : ''}`;
  if (!by.live && suspicious) console.warn(`${msg} | CÓ trận đã qua giờ đá nhưng chưa live, mẫu: ${sampleRaw(suspicious)}`);
  else console.log(msg);
}

function normalizeAndReport(list) {
  try { reportListStats(list, normalizeStatuses(list)); } catch (error) { console.log(`[xoiche] chuẩn hóa trạng thái lỗi: ${error.message}`); }
}

function buildMatches(rawList, base = XOICHE_BASE_URL) {
  const out = [];
  for (const r of rawList) {
    if (r?.id === undefined || r?.id === null || r?.is_active === false) continue;
    const sport = String(r.sport_slug || r.sport?.slug || 'football').toLowerCase();
    const info = SPORT_INFO[sport] || { name: String(r.sport_name || sport).toUpperCase(), icon: 'fa-futbol' };
    let status = mapStatus(r);
    // Tính link phát sớm: trận live mà chưa có link nào thì coi là "chờ BLV" thay vì vứt.
    let streamsNow = status.isLive ? pickStreams(r, base) : [];
    // Dự phòng: site báo trận 'live' nhưng cờ is_live của BLV sai/đổi nghĩa -> thử lại bỏ qua cờ đó (XOICHE_STRICT_LIVE=on để tắt).
    if (status.isLive && !streamsNow.length && String(process.env.XOICHE_STRICT_LIVE || '').toLowerCase() !== 'on') {
      streamsNow = pickStreams(r, base, { ignoreLiveFlag: true });
    }
    if (status.isLive && !streamsNow.length) {
      status = { isLive: false, isFinished: false, isUpcoming: true, isHalfTime: false, isWaiting: true };
    }

    const d = r.start_time ? new Date(r.start_time) : new Date();
    const ts = Number.isNaN(d.getTime()) ? new Date() : d;
    const timeStr = ts.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });
    const dateStr = ts.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
    const [, mo, da] = dateStr.split('-');

    const commentators = status.isLive ? streamsNow : [];
    const firstBlv = (r.commentators && r.commentators[0]) || r.commentator_streams?.[0]?.commentator;
    const blvSlug = firstBlv?.slug ? `?blv=${firstBlv.slug}` : '';
    const detailUrl = `${base}/truc-tiep/${r.slug}${blvSlug}`;
    const minute = status.isLive ? (status.isHalfTime ? 'HT' : String(r.match_time || '').replace(/'/g, '')) : '';
    const logo = (u) => abs(u, base);

    out.push({
      matchId: `xc_${r.id}`,
      originalId: String(r.id),
      slug: r.slug || '',
      detailUrl,
      source: 'xoiche',
      sport,
      sportName: info.name,
      sportIcon: info.icon,
      competition: { name: leagueName(r), logo: logo(r.tournament?.icon), icon: logo(r.tournament?.icon) },
      homeTeam: { name: r.home_team_name || r.home_team?.name || 'Home', logo: logo(r.home_team_logo || r.home_team?.logo) },
      awayTeam: { name: r.away_team_name || r.away_team?.name || 'Away', logo: logo(r.away_team_logo || r.away_team?.logo) },
      score: { home: Number(r.home_score) || 0, away: Number(r.away_score) || 0 },
      status: {
        ...status,
        name: status.isLive ? (status.isHalfTime ? 'HT' : 'LIVE') : (status.isFinished ? 'FT' : (status.isWaiting ? 'Chờ BLV' : 'Sắp diễn ra')),
        text: status.isLive ? (status.isHalfTime ? 'HT' : (minute ? `${minute}'` : 'LIVE')) : (status.isFinished ? 'Kết thúc' : (status.isWaiting ? 'Chờ BLV phát' : 'Sắp diễn ra')),
        elapsedTime: status.isLive && !status.isHalfTime ? minute : '',
        minutes: minute
      },
      stats: { halfTimeScore: `${Number(r.home_halftime_score) || 0}-${Number(r.away_halftime_score) || 0}`, corners: '0-0', yellowCards: '0-0' },
      matchTime: ts.getTime(),
      matchTimeTimestamp: ts.getTime(),
      timeFormatted: `${timeStr} - ${da}/${mo}`,
      dateStr,
      timeStr,
      isHot: !!r.is_hot,
      commentators,
      streamers: commentators,
      streamUrl: commentators[0] ? commentators[0].streamUrl : '',
      stream: {
        // Khác rỗng để trận chưa có link vẫn nằm trong playlist tĩnh (xem xoigac/phalang).
        liveUrl: detailUrl || base,
        streamerName: commentators[0] ? commentators[0].name : null,
        streamerAvatar: commentators[0] ? commentators[0].avatar : null
      },
      odds: null,
      _liveCommentators: commentators,
      _base: base
    });
  }
  return out;
}

function mapStreams(commentators) {
  return (commentators || []).map((c) => ({
    id: c.id,
    streamerId: c.id,
    name: c.name,
    streamerName: c.name,
    avatar: c.avatar,
    streamerAvatar: c.avatar,
    link: c.streamUrl,
    m3u8Url: c.streamUrl,
    playUrl: c.streamUrl,
    flvUrl: c.flvStreamUrl || undefined,
    format: 'hls',
    cdn: c.cdn,
    quality: 'HD'
  }));
}


// --- Lịch các ngày sau (API JSON của site) -----------------------------------------------------
// GET /api/matches/?date=YYYY-MM-DD  ->  { count, next, previous, results: [ {trận}, ... ] }  (có phân trang,
// ~30 trận/trang; 1 ngày có thể hơn 300 trận vì site liệt kê cả giải nhỏ). Chỉ trận được gán BLV mới có
// commentator_streams[] -> chỉ giữ các trận đó. Trận "scheduled" chưa có luồng nên link phát chỉ có khi trận
// chuyển sang 'live' (lúc đó trang chủ trả về trận đó, trùng id nên được ưu tiên).
// Biến môi trường: XOICHE_DAYS (số ngày tới, mặc định 2; 0 = tắt), XOICHE_MAX_PAGES (trang tối đa / ngày, mặc định 14),
// XOICHE_SCHEDULE_TTL_MIN (phút giữ cache lịch, mặc định 10).
const intEnv = (name, def, min = 0) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : def;
};
const SCHEDULE_DAYS = intEnv('XOICHE_DAYS', 2);
const SCHEDULE_MAX_PAGES = intEnv('XOICHE_MAX_PAGES', 14, 1);
const SCHEDULE_TTL_MS = intEnv('XOICHE_SCHEDULE_TTL_MIN', 10, 1) * 60000;

const apiClient = createHttpClient(
  {
    baseURL: XOICHE_BASE_URL,
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'vi,en-US;q=0.9,en;q=0.8',
      'X-Site': 'xoiche',
      'X-Site-Id': 'xoiche'
    },
    timeout: 12000
  },
  { maxAttempts: 2 }
);

const hasBlv = (r) => (r?.commentator_streams?.length || 0) > 0 || (r?.commentators?.length || 0) > 0;

function vnDate(offsetDays) {
  const t = new Date(Date.now() + offsetDays * 86400000);
  return t.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }); // YYYY-MM-DD
}

async function fetchApiPage(base, date, page) {
  const q = page > 1 ? `&page=${page}` : '';
  const { data } = await apiClient.get(`${base}/api/matches/?date=${date}${q}`, { headers: { Referer: `${base}/lich-truc-tiep` } });
  const body = typeof data === 'string' ? JSON.parse(data) : data;
  if (!body || !Array.isArray(body.results)) throw new Error('response không phải JSON danh sách trận');
  return body;
}

/** Lấy mọi trang của 1 ngày, giữ trận có BLV. Lỗi giữa chừng -> trả phần đã lấy được. */
async function fetchDayRaw(base, date) {
  const out = [];
  try {
    const first = await fetchApiPage(base, date, 1);
    out.push(...first.results.filter(hasBlv));
    const pageSize = first.results.length || 30;
    const totalPages = Math.min(Math.ceil((Number(first.count) || pageSize) / pageSize), SCHEDULE_MAX_PAGES);
    const pages = [];
    for (let p = 2; p <= totalPages; p++) pages.push(p);
    for (let i = 0; i < pages.length; i += 4) {
      const chunk = pages.slice(i, i + 4);
      const res = await Promise.all(chunk.map((p) => fetchApiPage(base, date, p).catch((e) => { console.error(`[xoiche] ${date} trang ${p}: ${e.message}`); return null; })));
      for (const b of res) if (b) out.push(...b.results.filter(hasBlv));
    }
    console.log(`[xoiche] lịch ${date}: ${out.length} trận có BLV / ${first.count} trận (${totalPages} trang)`);
  } catch (error) {
    console.error(`[xoiche] lịch ${date} lỗi: ${error.message}${error?.response?.status ? ` (HTTP ${error.response.status})` : ''}`);
  }
  return out;
}


// FIX (12/12/2026 — "Xôi Chè không hiển thị nhiều trận hôm nay"): trang xoiche.live giờ tự tải danh sách trận bằng
//   GET /api/matches/?ordering=smart&page_size=24&page=1&site=xoiche&has_commentator=true&exclude_finished=true&fields=card
// (xem capture curl). Đây là danh sách ĐẦY ĐỦ trận đang live + sắp đá có BLV (server đã lọc BLV/chưa kết thúc), có phân trang.
// Bản cũ chỉ dùng ?date= (hôm nay/hôm qua, tối đa vài trang, tự lọc BLV) hoặc vài thẻ "Tâm điểm" nên thiếu nhiều trận.
// Giờ lấy hết các trang của endpoint này (theo `next`/`count`), KHÔNG lọc lại theo BLV vì `fields=card` có thể không kèm
// commentator_streams (trận live thiếu link vẫn đi tiếp qua resolveMissingLinks nhờ cờ __noBlvField).
// Env: XOICHE_SMART=0 (tắt), XOICHE_SMART_PAGE_SIZE (mặc định 24), XOICHE_SMART_MAX_PAGES (mặc định 12).
const SMART_ENABLED = process.env.XOICHE_SMART !== '0';
const SMART_PAGE_SIZE = intEnv('XOICHE_SMART_PAGE_SIZE', 24, 1);
const SMART_MAX_PAGES = intEnv('XOICHE_SMART_MAX_PAGES', 12, 1);
const smartPath = (page) => `/api/matches/?ordering=smart&page_size=${SMART_PAGE_SIZE}&page=${page}&site=xoiche&has_commentator=true&exclude_finished=true&fields=card`;

function markSmart(list) {
  return list.map((r) => { if (r && typeof r === 'object' && !hasStreamsField(r)) r.__noBlvField = true; return r; });
}

async function fetchSmartPage(base, page) {
  const { data } = await apiClient.get(`${base}${smartPath(page)}`, { headers: { Referer: `${base}/`, 'Content-Type': 'application/json' } });
  const body = typeof data === 'string' ? JSON.parse(data) : data;
  const results = Array.isArray(body) ? body : body?.results;
  if (!Array.isArray(results)) throw new Error('response không phải JSON danh sách trận');
  return { results, count: Number(body?.count) || 0, next: Array.isArray(body) ? null : body?.next };
}

let smartCache = { at: 0, raw: [], pending: null };

async function fetchSmartRaw(base) {
  if (!SMART_ENABLED) return [];
  if (smartCache.raw.length && Date.now() - smartCache.at < 30000) return smartCache.raw;
  if (smartCache.pending) return smartCache.pending;
  smartCache.pending = (async () => {
    const out = [];
    try {
      const first = await fetchSmartPage(base, 1);
      out.push(...first.results);
      const size = first.results.length || SMART_PAGE_SIZE;
      const totalPages = first.count ? Math.min(Math.ceil(first.count / size), SMART_MAX_PAGES) : (first.next ? SMART_MAX_PAGES : 1);
      const pages = [];
      for (let p = 2; p <= totalPages; p++) pages.push(p);
      for (let i = 0; i < pages.length; i += 4) {
        const res = await Promise.all(pages.slice(i, i + 4).map((p) => fetchSmartPage(base, p).catch((e) => { console.error(`[xoiche] smart trang ${p}: ${e.message}`); return null; })));
        for (const b of res) if (b) out.push(...b.results);
      }
      console.log(`[xoiche] smart (has_commentator, chưa kết thúc): ${out.length} trận / count ${first.count} (${totalPages} trang)`);
    } catch (error) {
      console.error(`[xoiche] smart lỗi: ${error.message}${error?.response?.status ? ` (HTTP ${error.response.status})` : ''}`);
    }
    // Rỗng (site chặn 1 lần) -> giữ cache cũ tối đa 10 phút.
    const keep = out.length ? markSmart(out) : (Date.now() - smartCache.at < 600000 ? smartCache.raw : []);
    smartCache = { at: out.length ? Date.now() : smartCache.at, raw: keep, pending: null };
    return keep;
  })().catch((e) => { smartCache.pending = null; return smartCache.raw; });
  return smartCache.pending;
}

let scheduleCache = { at: 0, raw: [], pending: null };

async function fetchScheduleRaw(base) {
  if (!SCHEDULE_DAYS) return [];
  if (scheduleCache.raw.length && Date.now() - scheduleCache.at < SCHEDULE_TTL_MS) return scheduleCache.raw;
  if (scheduleCache.pending) return scheduleCache.pending;
  scheduleCache.pending = (async () => {
    const days = [];
    for (let d = 1; d <= SCHEDULE_DAYS; d++) days.push(vnDate(d));
    const lists = await Promise.all(days.map((date) => fetchDayRaw(base, date)));
    const raw = lists.flat();
    // Lỗi toàn bộ (rỗng) thì giữ cache cũ thêm một lúc, tránh mất lịch vì 1 lần site chặn.
    const keep = raw.length ? raw : scheduleCache.raw;
    scheduleCache = { at: Date.now(), raw: keep, pending: null };
    return keep;
  })().catch((e) => { scheduleCache.pending = null; console.error(`[xoiche] lịch lỗi: ${e.message}`); return scheduleCache.raw; });
  return scheduleCache.pending;
}

function mergeRaw(primary, extra) {
  const seen = new Set(primary.map((r) => String(r.id)));
  return [...primary, ...extra.filter((r) => !seen.has(String(r.id)))];
}


// --- Lấy link cho trận live mà danh sách KHÔNG có link ----------------------------------------
// (1) Thử vài API JSON chi tiết trận (đoán đường dẫn, quét sâu tìm .m3u8/.flv), (2) mở trang trận bằng trình duyệt thật rồi bắt request
// .m3u8 mà player tự gọi. Có ngân sách thời gian/số trận để không kéo dài lượt quét (builder giới hạn 90s/nguồn).
const RESOLVE_BUDGET_MS = intEnv('XOICHE_RESOLVE_BUDGET_SEC', 55, 5) * 1000;
const BROWSER_MAX = intEnv('XOICHE_BROWSER_MAX', 4, 0);
const BROWSER_API_MAX = intEnv('XOICHE_BROWSER_API_MAX', 12, 0); // số trận live thiếu link lấy link gộp trong 1 phiên trình duyệt
let diagLogged = 0;

function slimForLog(v) {
  try { return JSON.stringify(v, (k, x) => (typeof x === 'string' && x.length > 90 ? `${x.slice(0, 90)}…` : x)).slice(0, 600); } catch { return ''; }
}

// FIX (19/11/2026): trang trận (SSR) CÓ SẴN dữ liệu đầy đủ trong <script id="__NUXT_DATA__"> ->
//   data['match-detail-<slug>'].match.commentator_streams[].stream_url = https://livecdn321.cdnfastter.xyz/live/live_xxx/index.m3u8?token=...&expires=...
// (danh sách trang chủ/lịch không kèm link có token nên trận live bị coi là thiếu link). Chỉ cần GET trang trận bằng axios, KHÔNG cần trình duyệt.
// FIX (06/12/2026 — "không lấy được link các trận live" lại tái diễn): bản cũ chỉ nhận đúng key `match-detail-*` trong __NUXT_DATA__.
// Site đã đổi cấu trúc (02/12 trang chủ không còn nhúng `data`), nên trang trận cũng có thể đổi tên key hoặc nạp link sau bằng API.
// Giờ đọc trang trận theo 4 tầng, tầng nào ra link thì dừng: (1) match-detail-* như cũ, (2) bất kỳ object nào có commentator_streams
// ở đâu đó trong payload, (3) quét sâu mọi chuỗi trong payload tìm .m3u8/.flv, (4) quét thô cả HTML (kể cả dạng \\u002F, \\/).
function findStreamBlocks(root) {
  const out = [];
  const seen = new Set();
  const walk = (v, d) => {
    if (!v || typeof v !== 'object' || d > 10 || seen.has(v)) return;
    seen.add(v);
    if (!Array.isArray(v) && Array.isArray(v.commentator_streams) && v.commentator_streams.length) out.push(v);
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, d + 1);
  };
  walk(root, 0);
  return out;
}

function scanHtmlForStreams(html, base) {
  const text = String(html || '').replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const found = [];
  const re = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|flv)(?:\?[^\s"'<>\\]*)?/gi;
  let m;
  while ((m = re.exec(text)) !== null) found.push(m[0]);
  return extractStreamUrls({ u: [...new Set(found)] }, base);
}

async function tryDetailPage(base, r) {
  const blv = r.commentator_streams?.[0]?.commentator?.slug || r.commentators?.[0]?.slug || '';
  const url = `${base}/truc-tiep/${r.slug}${blv ? `?blv=${blv}` : ''}`;
  const notes = [];
  const okPatch = (patch) => !!patch && pickStreams({ id: r.id, ...patch }, base, { ignoreLiveFlag: true }).length > 0;
  const synth = (urls, via) => ({
    via,
    patch: {
      commentator_streams: [{ stream_url: urls[0], is_live: true, commentator: r.commentator_streams?.[0]?.commentator || r.commentators?.[0] || { slug: blv } }],
      commentators: []
    }
  });
  try {
    const res = await client.get(url, { headers: { Referer: `${base}/` }, timeout: 12000, validateStatus: () => true });
    const html = typeof res.data === 'string' ? res.data : '';
    const payload = extractPayloadFromHtml(html);
    let root = null;
    if (!payload) notes.push(`trang trận HTTP ${res.status}, không có __NUXT_DATA__ (dài ${html.length})`);
    else {
      try { root = decodeNuxtData(JSON.parse(payload)); } catch (e) { notes.push(`giải mã __NUXT_DATA__ lỗi: ${e.message}`); }
    }
    if (root) {
      // (1) đường cũ
      const data = root?.data || {};
      const key = Object.keys(data).find((k) => k.startsWith('match-detail-'));
      const m = key ? (data[key]?.match || data[key]) : null;
      if (m) {
        const patch = { commentator_streams: m.commentator_streams || [], commentators: m.commentators || [] };
        if (okPatch(patch)) return { patch, via: 'match-detail' };
        notes.push(`match-detail có ${patch.commentator_streams.length} BLV nhưng không có link`);
      } else notes.push(`không có match-detail-* (keys data: ${Object.keys(data).slice(0, 6).join(',') || 'không có data'}; keys gốc: ${Object.keys(root).slice(0, 8).join(',')})`);
      // (2) object nào có commentator_streams
      for (const b of findStreamBlocks(root)) {
        const patch = { commentator_streams: b.commentator_streams, commentators: b.commentators || [] };
        if (okPatch(patch)) return { patch, via: 'commentator_streams trong payload' };
      }
      // (3) quét sâu mọi chuỗi
      const deep = extractStreamUrls(root, base, 14);
      if (deep.length) return synth(deep, 'quét sâu payload');
    }
    // (4) quét thô HTML
    const raw = scanHtmlForStreams(html, base);
    if (raw.length) return synth(raw, 'quét thô HTML');
    notes.push('HTML/payload không chứa link .m3u8/.flv (link có thể nạp sau bằng API)');
    return { note: notes.join(' | ') };
  } catch (e) {
    notes.push(`lỗi tải trang trận: ${e.code || e.message}`);
    return { note: notes.join(' | ') };
  }
}

function applyResolvedPatch(r) {
  const hit = resolvedLinks.get(String(r.id));
  if (hit?.ok && hit.patch && Date.now() - hit.at < RESOLVED_TTL_MS) {
    r.commentator_streams = hit.patch.commentator_streams;
    r.commentators = hit.patch.commentators;
    return true;
  }
  return false;
}

async function tryDetailApis(base, r) {
  const id = r.id;
  const slug = r.slug;
  const cands = [
    `/api/matches/${id}/`,
    slug ? `/api/matches/${slug}/` : '',
    `/api/matches/${id}/streams/`,
    `/api/matches/${id}/stream/`,
    `/api/matches/${id}/live/`
  ].filter(Boolean);
  const notes = [];
  for (const path of cands) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await apiClient.get(`${base}${path}`, { headers: { Referer: `${base}/truc-tiep/${slug || ''}` }, timeout: 6000, validateStatus: () => true });
      const body = typeof res.data === 'string' ? (() => { try { return JSON.parse(res.data); } catch { return null; } })() : res.data;
      notes.push(`${res.status} ${path}`);
      if (res.status >= 200 && res.status < 300 && body) {
        const urls = extractStreamUrls(body, base);
        if (urls.length) return { urls, via: `API ${path}`, notes };
      }
    } catch (e) {
      notes.push(`lỗi ${path}: ${e.code || e.message}`);
    }
  }
  return { urls: [], notes };
}

async function resolveOne(base, r, state) {
  const key = String(r.id);
  const hit = resolvedLinks.get(key);
  if (hit && Date.now() - hit.at < (hit.ok ? RESOLVED_TTL_MS : RESOLVED_FAIL_TTL_MS)) return;
  if (Date.now() > state.deadline) return;

  const page = await tryDetailPage(base, r);
  if (page.patch) {
    resolvedLinks.set(key, { at: Date.now(), ok: true, urls: [], patch: page.patch });
    r.commentator_streams = page.patch.commentator_streams;
    r.commentators = page.patch.commentators;
    console.log(`[xoiche] ${r.slug || r.id}: lấy link từ trang trận (${page.via || '__NUXT_DATA__'}), ${page.patch.commentator_streams.length} BLV`);
    return;
  }
  const apiRes = await tryDetailApis(base, r);
  apiRes.notes = [page.note, ...(apiRes.notes || [])].filter(Boolean);
  if (apiRes.urls.length) {
    resolvedLinks.set(key, { at: Date.now(), ok: true, urls: apiRes.urls, referer: `${base}/` });
    console.log(`[xoiche] ${r.slug || r.id}: lấy được ${apiRes.urls.length} link qua ${apiRes.via}`);
    return;
  }

  let browserNote = 'không dùng trình duyệt';
  if (process.env.XOICHE_BROWSER !== '0' && state.browserLeft > 0 && Date.now() < state.deadline) {
    state.browserLeft -= 1;
    const blv = r.commentator_streams?.[0]?.commentator?.slug || r.commentators?.[0]?.slug || '';
    const target = `${base}/truc-tiep/${r.slug}${blv ? `?blv=${blv}` : ''}`;
    try {
      const cap = await captureM3u8ViaBrowser(target, {
        timeoutMs: Math.min(22000, Math.max(6000, state.deadline - Date.now())),
        referer: `${base}/`,
        matchUrl: /^https?:\/\/(?:[^?#]*\.m3u8(?:[?#]|$)|[^?#]*\.flv(?:[?#]|$))/i
      });
      const good = (cap.found || []).filter((f) => f.status == null || f.status < 400).map((f) => f.url);
      if (good.length) {
        let refOrigin = `${base}/`;
        const h = cap.found.find((f) => f.url === good[0])?.headers || {};
        if (h.referer) refOrigin = h.referer;
        resolvedLinks.set(key, { at: Date.now(), ok: true, urls: good, referer: refOrigin });
        console.log(`[xoiche] ${r.slug || r.id}: trình duyệt bắt được ${good.length} link (${good[0].slice(0, 90)})`);
        return;
      }
      browserNote = `trình duyệt không bắt được .m3u8 (tiêu đề "${cap.title}", request thấy: ${(cap.seen || []).slice(0, 6).join(' | ') || 'không'})`;
    } catch (e) {
      browserNote = `trình duyệt lỗi: ${e.message}`;
    }
  }
  if (state.quiet) return; // lượt axios đầu: còn các bước sau (trình duyệt) nên chưa coi là thất bại, chưa cảnh báo
  resolvedLinks.set(key, { at: Date.now(), ok: false, urls: [] });
  if (diagLogged < 3) {
    diagLogged += 1;
    const cs = r.commentator_streams?.[0] || r.commentators?.[0] || null;
    console.warn(`[xoiche] KHÔNG lấy được link trận live ${r.slug || r.id}: API chi tiết [${(apiRes.notes || []).join(', ')}]; ${browserNote}; keys BLV=${cs ? Object.keys(cs).join(',') : 'không có BLV'}; mẫu=${slimForLog(cs)}`);
  }
}

/**
 * Lấy link cho nhiều trận live trong MỘT phiên trình duyệt: mở trang chủ (qua WAF/Cloudflare, có cookie guest) rồi fetch trong trang tới
 * /api/matches/<slug>/ kèm X-Site/X-Site-Id — đúng như trang tự gọi (xem capture). Rẻ hơn nhiều so với mở trình duyệt riêng cho từng trận.
 */
async function resolveViaBrowserApi(base, items, state) {
  if (process.env.XOICHE_BROWSER === '0' || !BROWSER_API_MAX || !items.length) return;
  const left = state.deadline - Date.now();
  if (left < 8000) return;
  const subset = items.filter((r) => r.slug || r.id).slice(0, BROWSER_API_MAX);
  const urlOf = (r) => `${base}/api/matches/${r.slug || r.id}/`;
  const byUrl = new Map(subset.map((r) => [urlOf(r), r]));
  const got = new Map();
  const predicate = (body, url) => {
    const r = byUrl.get(url);
    if (r) {
      const urls = extractStreamUrls(body, base);
      if (urls.length) got.set(String(r.id), urls);
    }
    return false;
  };
  try {
    const { seen } = await captureJsonViaBrowser(`${base}/`, predicate, {
      timeoutMs: Math.max(8000, Math.min(35000, left)),
      captureWaitMs: 2500,
      pageFetchUrls: [...byUrl.keys()],
      pageFetchHeaders: { 'X-Site': 'xoiche', 'X-Site-Id': 'xoiche' },
      pageFetchCredentials: 'same-origin'
    });
    for (const r of subset) {
      const urls = got.get(String(r.id));
      if (urls) resolvedLinks.set(String(r.id), { at: Date.now(), ok: true, urls, referer: `${base}/` });
    }
    const msg = `[xoiche] trình duyệt (API chi tiết trong trang): lấy link ${got.size}/${subset.length} trận live thiếu link`;
    if (got.size) console.log(msg);
    else console.warn(`${msg} — request: ${(seen || []).filter((x) => /api\/matches/.test(x)).slice(0, 3).join(' | ') || (seen || []).slice(0, 3).join(' | ') || 'không thấy'}`);
  } catch (error) {
    console.log(`[xoiche] trình duyệt (API chi tiết) lỗi: ${error.message}`);
  }
}

/** Với trận 'live' mà danh sách không có link phát -> lấy link riêng (gắn vào resolvedLinks, pickStreams sẽ dùng). */
async function resolveMissingLinks(rawList, base) {
  for (const r of rawList) { if (String(r?.status || '').toLowerCase() === 'live' && !pickStreams(r, base, { ignoreLiveFlag: true }).length) applyResolvedPatch(r); }
  const need = rawList.filter((r) => String(r?.status || '').toLowerCase() === 'live'
    && (hasBlv(r) || r.__noBlvField) && !pickStreams(r, base, { ignoreLiveFlag: true }).length && !(resolvedLinks.get(String(r.id))?.ok));
  if (!need.length) return;
  diagLogged = 0;
  const state = { deadline: Date.now() + RESOLVE_BUDGET_MS, browserLeft: BROWSER_MAX };
  console.log(`[xoiche] ${need.length} trận live thiếu link trong danh sách -> thử API chi tiết/trình duyệt (tối đa ${BROWSER_MAX} trận mở trình duyệt)`);
  const pool = async (items, st) => {
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const r = items[next]; next += 1;
        // eslint-disable-next-line no-await-in-loop
        await resolveOne(base, r, st).catch((e) => console.error(`[xoiche] resolve ${r.id}: ${e.message}`));
      }
    };
    await Promise.all([worker(), worker()]);
  };
  const notResolved = (items) => items.filter((r) => !resolvedLinks.get(String(r.id))?.ok);
  // Pha 1: axios (trang trận + API chi tiết) — nhanh, nhưng trên GitHub hay bị WAF chặn.
  await pool(need, { deadline: state.deadline, browserLeft: 0, quiet: true });
  // Pha 2: MỘT phiên trình duyệt gọi API chi tiết cho tất cả trận còn thiếu.
  let still = notResolved(need);
  if (still.length) { await resolveViaBrowserApi(base, still, state); still = notResolved(need); }
  // Pha 3: bắt .m3u8 bằng trình duyệt riêng cho từng trận còn lại (chậm, giới hạn BROWSER_MAX).
  if (still.length) await pool(still, state);
}

// FIX (02/12/2026, có HTML thật): server KHÔNG còn nhúng danh sách trận vào __NUXT_DATA__ — `home-initial-data` = null, payload chỉ ~660 ký tự,
// `$shome-swr-snapshot`/`$sglobal_match_cache` rỗng: danh sách trận do trình duyệt tải SAU bằng API (window.__NUXT__.config.public.apiBase = "/api").
// HTML chỉ còn 14 thẻ "TRẬN ĐẤU TÂM ĐIỂM" (a.match-card-item). Nên khi trang chủ không có trận, thử lần lượt:
//   1) API lịch /api/matches/?date= bằng axios (hôm nay + hôm qua);
//   2) trình duyệt thật: mở trang, GOM mọi JSON mà trang tự gọi có dạng "danh sách trận" (không phụ thuộc đường dẫn API) + gọi
//      fetch() trong trang tới /api/matches/?date=... (qua được WAF chặn axios). Tắt bằng XOICHE_BROWSER=0;
//   3) (chỉ khi có HTML) đọc các thẻ "Tâm điểm" trong HTML — chỉ vài trận, trận LIVE sẽ lấy link từ trang trận.
function pickRawWithBlv(list) {
  const uniq = [];
  const seen = new Set();
  for (const r of list) { const k = String(r?.id ?? r?.slug); if (!seen.has(k)) { seen.add(k); uniq.push(r); } }
  const withBlv = uniq.filter(hasStreamsField);
  if (withBlv.length) return withBlv;
  const live = uniq.filter((r) => /live/i.test(String(r?.status || r?.match_status || '')));
  live.forEach((r) => { r.__noBlvField = true; });
  return live;
}

async function fetchRawViaBrowserCapture(base) {
  const collected = [];
  const predicate = (body, url) => {
    const cands = findMatchArrays(body);
    if (cands.length) collected.push({ url, n: cands.reduce((t, c) => t + c.list.length, 0), list: cands.flatMap((c) => c.list) });
    else if (looksLikeMatch(body)) collected.push({ url, n: 1, list: [body] }); // frame WebSocket / phản hồi chỉ có 1 trận
    else if (looksLikeMatch(body?.data)) collected.push({ url, n: 1, list: [body.data] });
    return false; // luôn false để gom HẾT các JSON dạng danh sách trận, không dừng ở cái đầu tiên
  };
  const pageFetchUrls = [];
  if (SMART_ENABLED) for (let pg = 1; pg <= 4; pg++) pageFetchUrls.push(`${base}${smartPath(pg)}`);
  for (const d of [vnDate(0), vnDate(-1)]) {
    for (const pg of d === vnDate(0) ? [1, 2, 3] : [1]) pageFetchUrls.push(`${base}/api/matches/?date=${d}${pg > 1 ? `&page=${pg}` : ''}`);
  }
  const { seen, title, navStatus } = await captureJsonViaBrowser(`${base}/`, predicate, {
    timeoutMs: 45000,
    captureWaitMs: 9000,
    pageFetchUrls,
    // API của site đòi X-Site/X-Site-Id (như lệnh trang tự gọi: /api/matches/<slug>/) + cookie guest -> cần gửi kèm khi fetch trong trang.
    pageFetchHeaders: { 'X-Site': 'xoiche', 'X-Site-Id': 'xoiche' },
    pageFetchCredentials: 'same-origin',
    // Trang còn nhận dữ liệu qua WebSocket (wss://sin.khoga.space/ws/live/football/) — bắt luôn các frame JSON.
    captureWs: true
  });
  const isSmartUrl = (u) => /has_commentator=true/.test(String(u || '')) && /ordering=smart/.test(String(u || ''));
  const smartRaw = markSmart(collected.filter((c) => isSmartUrl(c.url)).flatMap((c) => c.list));
  const raw = mergeRaw(pickRawWithBlv(collected.filter((c) => !isSmartUrl(c.url)).flatMap((c) => c.list)), smartRaw);
  const apis = [...new Set(collected.map((c) => `${c.n} trận ← ${c.url.replace(base, '').slice(0, 90)}`))].slice(0, 5).join(' ; ');
  const note = `trình duyệt bắt ${collected.length} JSON dạng trận (${apis || 'không có'}) -> ${raw.length} trận có BLV/live; HTTP ${navStatus}, title "${title}"; request thấy: ${(seen || []).slice(0, 6).join(' | ') || 'không'}`;
  return { raw, note };
}

/** Đọc các thẻ "TRẬN ĐẤU TÂM ĐIỂM" (a.match-card-item) trong HTML trang chủ -> raw tối thiểu. */
function parseFeaturedCards(html) {
  const out = [];
  const seen = new Set();
  const re = /<a href="(\/truc-tiep\/[^"]+)" class="match-card-item[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const [pathPart, query = ''] = m[1].replace('/truc-tiep/', '').split('?');
    const slug = pathPart.replace(/\/+$/, '');
    const id = (slug.match(/-(\d+)$/) || [])[1];
    if (!id || seen.has(id)) continue;
    const nodes = [...m[2].matchAll(/>([^<>]+)</g)].map((x) => x[1].replace(/&amp;/g, '&').trim()).filter(Boolean);
    const vs = nodes.findIndex((t) => /^vs$/i.test(t));
    if (vs < 2 || !nodes[vs + 1]) continue;
    const time = nodes.find((t) => /^\d{1,2}:\d{2}$/.test(t)) || '00:00';
    const dm = nodes.find((t) => /^\d{1,2}-\d{1,2}$/.test(t)) || '';
    const year = (slug.match(/-(\d{4})-\d+$/) || [])[1] || String(new Date().getFullYear());
    const [dd, mo] = dm.split('-');
    const statusText = nodes.find((t) => /(sắp diễn ra|đang|live|kết thúc|hoãn)/i.test(t)) || '';
    const status = /kết thúc/i.test(statusText) ? 'finished' : (/(đang|live)/i.test(statusText) ? 'live' : 'scheduled');
    const blvText = nodes.find((t) => /^BLV\s/i.test(t)) || '';
    const blvSlug = (query.match(/(?:^|&)blv=([^&]+)/) || [])[1] || '';
    seen.add(id);
    out.push({
      id,
      slug,
      status,
      start_time: dd && mo ? `${year}-${String(mo).padStart(2, '0')}-${String(dd).padStart(2, '0')}T${time.padStart(5, '0')}:00+07:00` : null,
      tournament_name: nodes[vs - 2] || '',
      home_team_name: nodes[vs - 1],
      away_team_name: nodes[vs + 1],
      sport_slug: 'football',
      commentator_streams: [{ stream_url: '', is_live: false, commentator: { name: blvText.replace(/^BLV\s+/i, ''), slug: blvSlug } }],
      __fromCards: true
    });
  }
  return out;
}

/** Dự phòng khi danh sách trên trang chủ rỗng (xem chú thích FIX 02/12/2026 phía trên). */
async function withApiFallback(base, raw) {
  if (raw && raw.length) return raw;
  try {
    const smart = await fetchSmartRaw(base);
    if (smart.length) {
      lastParseNote += ` | API smart (axios): ${smart.length} trận`;
      return smart;
    }
  } catch (error) {
    lastParseNote += ` | API smart lỗi: ${error.message}`;
  }
  try {
    const lists = await Promise.all([vnDate(0), vnDate(-1)].map((date) => fetchDayRaw(base, date)));
    const merged = pickRawWithBlv(lists.flat());
    if (merged.length) {
      lastParseNote += ` | dự phòng API lịch (axios): ${merged.length} trận`;
      console.warn(`[xoiche] trang chủ không có trận -> dùng API lịch hôm nay/hôm qua (axios): ${merged.length} trận có BLV`);
      return merged;
    }
    lastParseNote += ' | API lịch (axios) không ra trận';
  } catch (error) {
    lastParseNote += ` | API lịch (axios) lỗi: ${error.message}`;
  }
  if (process.env.XOICHE_BROWSER !== '0') {
    try {
      const { raw: viaBrowser, note } = await fetchRawViaBrowserCapture(base);
      lastParseNote += ` | ${note}`;
      if (viaBrowser.length) {
        console.warn(`[xoiche] dùng JSON bắt bằng trình duyệt: ${viaBrowser.length} trận (${note.slice(0, 200)})`);
        return viaBrowser;
      }
    } catch (error) {
      lastParseNote += ` | bắt JSON bằng trình duyệt lỗi: ${error.message}`;
    }
  }
  return raw || [];
}

let preferredBase = '';
let homepageCache = { at: 0, matches: null, pending: null };

class XoicheService {
  async fetchHomepageMatches() {
    const now = Date.now();
    if (homepageCache.matches && now - homepageCache.at < HOMEPAGE_TTL_MS) return homepageCache.matches;
    if (homepageCache.pending) return homepageCache.pending;
    homepageCache.pending = this._fetchUncached()
      .then((matches) => {
        homepageCache = { at: Date.now(), matches, pending: null };
        return matches;
      })
      .catch((error) => {
        const stale = homepageCache.matches;
        const age = Date.now() - homepageCache.at;
        // Lỗi tạm thời (Cloudflare/timeout) -> dùng lại danh sách tốt gần nhất (tối đa 10 phút) thay vì trả rỗng.
        if (stale && age <= STALE_MAX_MS) {
          console.error(`[xoiche] quét lỗi (${error.message}) — dùng lại danh sách cũ ${Math.round(age / 1000)}s`);
          homepageCache = { at: homepageCache.at, matches: stale, pending: null };
          return stale;
        }
        homepageCache.pending = null;
        throw error;
      });
    return homepageCache.pending;
  }

  async _fetchUncached() {
    let lastError = null;
    const allErrors = [];
    const bases = preferredBase ? [preferredBase, ...XOICHE_BASES.filter((b) => b !== preferredBase)] : XOICHE_BASES;
    // Lượt 1: axios (nhanh).
    for (const base of bases) {
      try {
        const { data: html } = await client.get(`${base}/`);
        const payload = extractPayloadFromHtml(html);
        if (!payload) throw new Error('không có __NUXT_DATA__');
        let raw = await withApiFallback(base, parseNuxtPayload(payload));
        if (!raw.length) {
          raw = parseFeaturedCards(html);
          if (raw.length) {
            lastParseNote += ` | chỉ đọc được ${raw.length} thẻ Tâm điểm trong HTML`;
            console.warn(`[xoiche] ${base}: chỉ còn ${raw.length} thẻ "Tâm điểm" trong HTML (danh sách đầy đủ do API tải sau) — ${lastParseNote.slice(0, 300)}`);
          }
        }
        if (!raw.length) throw new Error(`rawMatches rỗng (${lastParseNote})`);
        preferredBase = base;
        const extra = await fetchScheduleRaw(base);
        const smart = await fetchSmartRaw(base);
        console.log(`[xoiche] OK ${base} (axios): ${raw.length} trận trang chủ + ${smart.length} trận smart + ${extra.length} trận lịch các ngày sau`);
        const merged = mergeRaw(mergeRaw(raw, smart), extra);
        normalizeAndReport(merged);
        await resolveMissingLinks(merged, base);
        return buildMatches(merged, base);
      } catch (error) {
        lastError = error;
        allErrors.push(`${base} (axios): ${error.message}`);
        console.error(`[xoiche] ${base} lỗi: ${error.message}`);
      }
    }
    // Lượt 2: trình duyệt thật (nếu bị Cloudflare/WAF chặn). Tắt bằng XOICHE_BROWSER=0.
    if (process.env.XOICHE_BROWSER !== '0') {
      for (const base of bases) {
        try {
          console.warn(`[xoiche] axios lỗi -> thử trình duyệt thật cho ${base}`);
          const raw = await withApiFallback(base, await fetchRawMatchesViaBrowser(base));
          if (!raw.length) throw new Error(`rawMatches rỗng (${lastParseNote})`);
          preferredBase = base;
          const extra = await fetchScheduleRaw(base);
          const smart = await fetchSmartRaw(base);
          const merged = mergeRaw(mergeRaw(raw, smart), extra);
          normalizeAndReport(merged);
          await resolveMissingLinks(merged, base);
          return buildMatches(merged, base);
        } catch (error) {
          lastError = error;
          allErrors.push(`${base} (trình duyệt): ${error.message}`);
          console.error(`[xoiche] trình duyệt ${base} lỗi: ${error.message}`);
        }
      }
    }
    if (allErrors.length > 1) throw new Error(allErrors.join(' || '));
    throw lastError || new Error('không có domain Xôi Chè nào dùng được');
  }

  async getAllMatchesByTab(tab, sport = 'all') {
    try {
      const all = await this.fetchHomepageMatches();
      let filtered = all.filter((m) => !m.status.isFinished);
      if (tab === 'live') filtered = filtered.filter((m) => m.status.isLive);
      else if (tab === 'upcoming') filtered = filtered.filter((m) => m.status.isUpcoming);
      if (sport !== 'all') filtered = filtered.filter((m) => m.sport === sport);

      filtered = filterMinorLeagues(filtered, 'xoiche');
      filtered = filtered.filter((m) => !(m.status.isLive && isStaleLiveMatch(m)));
      // Trận live mà không có BLV nào đang phát/không có link thì bỏ (quy tắc chung của project).
      filtered = filtered.filter((m) => !m.status.isLive || m.commentators.length > 0);
      filtered = filtered.filter((m) => !m.status.isWaiting || Date.now() - m.matchTimeTimestamp <= WAIT_MAX_MS);

      return { matches: filtered.map(({ _liveCommentators, _base, ...rest }) => rest), hasMore: false, totalCount: filtered.length };
    } catch (error) {
      console.error(`Error fetching Xoiche tab ${tab}:`, error.message);
      return { matches: [], hasMore: false, totalCount: 0 };
    }
  }

  async getStreamLinks(matchId) {
    try {
      const all = await this.fetchHomepageMatches();
      const clean = String(matchId).replace(/^xc_/, '');
      const match = all.find((m) => m.originalId === clean || m.matchId === matchId || m.slug === matchId);
      if (!match) return [];
      const list = (match._liveCommentators || []).slice(0, MAX_RESOLVE_PER_MATCH);
      console.log(`[xoiche] ${matchId}: ${list.length} BLV có link HLS`);
      return mapStreams(list);
    } catch (error) {
      console.error('Error fetching Xoiche stream links:', error.message);
      return [];
    }
  }
}

const xoicheService = new XoicheService();
export default xoicheService;
export { parseNuxtPayload, decodeNuxtData, buildMatches };
