import crypto from 'crypto';
import { createHttpClient } from '@/src/utils/httpClient';
import { mapPool } from '@/src/utils/playerGet';
import { probeUrlViaBrowser } from '@/src/utils/browserFetch';

// THÊM NGUỒN MỚI (22/12/2026 — theo yêu cầu): Thỏ Vàng ("thỏ vàng") — https://sv1.thexxyz.uk
//
// Đã đối chiếu với file bắt mạng người dùng gửi (thỏ vàng.txt) + gọi thật API trong sandbox:
//   - Site là Next.js, mọi dữ liệu đi qua API CÙNG ORIGIN. Xác thực: gọi
//       POST /bapi/v1/user/login-guest  (body { time, keyCert, device }) -> { token (uuid), nickName, expiredTime }
//     (token "khách" — trang web tự gọi khi mở, KHÔNG cần đăng nhập/tài khoản). Token này dùng làm
//     Authorization: Bearer cho mọi request tiếp theo (đúng như request bắt được trong DevTools).
//     keyCert = md5("gUKxyZ43dZ3t9jmJFM" + time), time = "YYYY-MM-DDTHH:mm:ss" (giờ địa phương, UTC+7) —
//     bắt được từ bundle _app (hàm f() cạnh "gUKxyZ43dZ3t9jmJFM").
//   - Danh sách trận: POST /bapi/v1/player/sport-list (Bearer JWT)
//       body { userName, keyword:"", pageSize:50, page, fromDate:null, toDate:null, status:[], includeIdol:true, isHighlight:null }
//       -> { dataList: [...], paging: { totalCount, totalPages } }
//       Mỗi trận: id, beginTime ("YYYY-MM-DDTHH:mm:ss" giờ VN), status (1 = đang live, 0 = sắp đá),
//       mhn/man (tên 2 đội), league, mhnLogoUrl/manLogoUrl/leagueLogoUrl, sportType (id bảng môn), title,
//       idols: [ { id (số, cũng chính là id trên URL /live/...-<id>), title, fullName (tên BLV), image, uuid } ].
//   - Link phát của 1 BLV đang live: POST /bapi/v1/player/watching-live-by-id (Bearer JWT)
//       body { userName, uuid: String(idol.id), time, keyCert, device } (uuid ở đây là ID số của idol —
//       đúng như request bắt được trong DevTools, KHÔNG phải trường uuid dạng GUID của idol)
//       -> data.liveUrl = https://tc-playback.thogoth.pro/live/<guid>.m3u8 (HLS), data.webRtcUrl = webrtc://...
//     Trận sắp đá gọi endpoint này trả data:null (chưa có luồng) — bỏ qua.
//   - CDN tc-playback.thogoth.pro CHẶN THEO REFERER (đã thử thật): thiếu Referer hoặc Referer = domain site (sv1.thexxyz.uk)
//     -> 403; Referer https://live.thogoth.pro/ (trang player nhúng, mở bằng liveUrl trong app) -> 200 + playlist .m3u8 chuẩn.
//     Vì vậy mọi stream gắn referer = THOVANG_PLAYER_URL + "/" (mặc định https://live.thogoth.pro/), đổi bằng
//     THOVANG_PLAYER_DOMAIN khi player đổi domain. Cũng thêm nguồn vào REFERER_CANDIDATES_BY_SOURCE trong m3uPlaylist.js.
//   - id 1 = Bóng đá, 2 = Quần vợt, 11 = Bóng chuyền, 13 = Bóng rổ, 15 = Cầu lông (lấy từ /bapi/v1/sport/get-list-sport-type);
//     các id còn lại (WWE, Boxing...) -> sport 'other' (vẫn vào playlist "all" như mọi nguồn khác).
const THOVANG_BASE_URL = (process.env.THOVANG_DOMAIN || process.env.THOVANG_BASE_URL || 'https://sv1.thexxyz.uk').replace(/\/+$/, '');
// Trang player nhúng (domain cấp Referer cho CDN thogoth.pro) — khác domain site.
const THOVANG_PLAYER_URL = (process.env.THOVANG_PLAYER_DOMAIN || 'https://live.thogoth.pro').replace(/\/+$/, '');
const THOVANG_REFERER = `${THOVANG_PLAYER_URL}/`;
const THOVANG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
// Muối ký keyCert của site (lấy từ bundle JS, xem chú thích đầu file).
const KEY_CERT_SALT = 'gUKxyZ43dZ3t9jmJFM';

const THOVANG_DEBUG = String(process.env.THOVANG_DEBUG || '').toLowerCase() === 'on';

const CACHE_TTL_MS = (() => {
  const n = Number(process.env.THOVANG_CACHE_TTL_MS);
  return Number.isFinite(n) && n >= 0 ? n : 20 * 1000;
})();
const STALE_MAX_MS = (() => {
  const n = Number(process.env.THOVANG_STALE_MAX_MS);
  return Number.isFinite(n) && n >= 0 ? n : 15 * 60 * 1000;
})();
const STREAM_CONCURRENCY = 6;

const client = createHttpClient(
  {
    baseURL: THOVANG_BASE_URL,
    headers: {
      'User-Agent': THOVANG_UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.6,en;q=0.5',
      'Content-Type': 'application/json',
      Origin: THOVANG_BASE_URL,
      Referer: `${THOVANG_BASE_URL}/`
    },
    timeout: 8000
  },
  { maxAttempts: 2, retryDelayMs: 600 }
);

// ---- keyCert / thời gian ----------------------------------------------------
function vnNowString() {
  // Giờ Việt Nam (UTC+7) dạng YYYY-MM-DDTHH:mm:ss — giống moment().format("YYYY-MM-DDTHH:mm:ss") của trang.
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 19);
}

function certParams() {
  const time = vnNowString();
  const keyCert = crypto.createHash('md5').update(`${KEY_CERT_SALT}${time}`).digest('hex');
  return { time, keyCert };
}

// ---- Đăng nhập khách (1 bước) -------------------------------------------------
// Đã thử thật: Bearer cho MỌI API là token (uuid) do login-guest trả về — ĐÚNG như
// request bắt được trong DevTools (Authorization: Bearer 5caaae79-... ở tất cả request,
// kể cả token-generate). Bản đầu gọi thêm /api/Authenticate/token-generate để lấy JWT rồi
// dùng JWT đó làm Bearer — lúc mới thử vẫn chạy, nhưng vài phút sau server trả
// "System error" cho watching-live-by-id khi gửi JWT; gửi token khách thì bình thường.
// Giờ bỏ hẳn bước token-generate, chỉ login-guest rồi dùng luôn token đó.
let auth = { token: '', name: '', expiresAt: 0 };
let authPending = null;

/** Ngày giờ server trả về (kiểu .NET, có thể 7 chữ số phần giây) -> ms. Lỗi -> 0. */
function parseServerDate(s) {
  if (!s) return 0;
  const norm = String(s).replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(norm);
  return Number.isFinite(t) ? t : 0;
}

async function ensureAuth(force = false) {
  const now = Date.now();
  if (!force && auth.token && now < auth.expiresAt - 60 * 1000) return auth;
  if (authPending) return authPending;
  authPending = (async () => {
    try {
      const res = await client.post('/bapi/v1/user/login-guest', { ...certParams(), device: 'web' });
      const d = res?.data || {};
      if (!d.token) throw new Error('login-guest không trả token');
      auth = {
        token: String(d.token),
        name: String(d.nickName || d.fullName || 'Guest'),
        expiresAt: parseServerDate(d.expiredTime) || now + 12 * 3600 * 1000
      };
      return auth;
    } finally {
      authPending = null;
    }
  })();
  return authPending;
}

/** POST API có token khách làm Bearer; gặp 401/403 thì login-guest lại rồi thử lại 1 lần. */
async function apiPost(path, payload = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const st = await ensureAuth(attempt > 0);
    const body = { userName: st.name, ...payload, ...certParams(), device: 'web' };
    try {
      const res = await client.post(path, body, { headers: { Authorization: `Bearer ${st.token}` } });
      return res?.data ?? res;
    } catch (e) {
      lastErr = e;
      const status = e?.response?.status;
      if (attempt === 0 && (status === 401 || status === 403)) continue;
      throw e;
    }
  }
  throw lastErr || new Error('apiPost thất bại');
}

// ---- Chuẩn hoá dữ liệu trận ---------------------------------------------------
// id môn (bảng /bapi/v1/sport/get-list-sport-type) -> [sport, nhãn, icon]
const SPORT_BY_TYPE_ID = {
  1: ['football', 'BÓNG ĐÁ', 'fa-futbol'],
  2: ['tennis', 'TENNIS', 'fa-table-tennis'],
  11: ['volleyball', 'BÓNG CHUYỀN', 'fa-volleyball'],
  13: ['basketball', 'BÓNG RỔ', 'fa-basketball'],
  15: ['badminton', 'CẦU LÔNG', 'fa-feather-alt']
};

function sportOf(sportType) {
  return SPORT_BY_TYPE_ID[Number(sportType)] || ['other', 'THỂ THAO', 'fa-running'];
}

/** Slug giống site: bỏ dấu, "đ" -> "dj", ký tự lạ -> "-" (vd "Trực tiếp bóng đá: Persebaya..." -> "Truc-tiep-bong-dja-Persebaya..."). */
function slugifyTitle(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'dj')
    .replace(/Đ/g, 'Dj')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** beginTime của site là giờ VN không kèm múi giờ -> gắn +07:00 để đổi ra ms đúng. */
function parseBeginTime(s) {
  const raw = String(s || '').trim();
  if (!raw) return 0;
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}+07:00`;
  const t = Date.parse(iso);
  if (Number.isFinite(t)) return t;
  const t2 = Date.parse(`${raw}Z`);
  return Number.isFinite(t2) ? t2 : 0;
}

function buildDetailUrl(title, idolId) {
  if (!idolId) return `${THOVANG_BASE_URL}/`;
  const slug = slugifyTitle(title);
  return `${THOVANG_BASE_URL}/live/${slug ? `${slug}-` : ''}${idolId}`;
}

function normalizeMatch(m) {
  const statusNum = Number(m?.status);
  const isLive = statusNum === 1;
  const isUpcoming = statusNum === 0;
  const isFinished = !isLive && !isUpcoming;

  const ts = parseBeginTime(m?.beginTime);
  const d = ts ? new Date(ts) : null;
  const timeStr = d
    ? d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' })
    : '';
  const dateStr = d ? d.toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }) : '';
  const dd = d ? String(d.getDate()).padStart(2, '0') : '';
  const mm = d ? String(d.getMonth() + 1).padStart(2, '0') : '';

  const [sport, sportName, sportIcon] = sportOf(m?.sportType);
  const idols = Array.isArray(m?.idols) ? m.idols.filter((x) => x && x.id) : [];
  const firstIdol = idols[0] || null;
  const title = String(m?.title || '').trim();
  const homeName = String(m?.mhn || '').trim() || 'Home';
  const awayName = String(m?.man || '').trim() || 'Away';
  const detailUrl = buildDetailUrl(firstIdol?.title || title, firstIdol?.id);
  const slug = slugifyTitle(firstIdol?.title || title || `${homeName}-vs-${awayName}`);

  const match = {
    matchId: `thv_${m?.id}`,
    originalId: m?.id,
    slug,
    detailUrl,
    source: 'thovang',
    sport,
    sportName,
    sportIcon,
    competition: {
      name: String(m?.league || '').trim(),
      logo: String(m?.leagueLogoUrl || '').trim(),
      icon: String(m?.leagueLogoUrl || '').trim()
    },
    homeTeam: { name: homeName, logo: String(m?.mhnLogoUrl || '').trim() },
    awayTeam: { name: awayName, logo: String(m?.manLogoUrl || '').trim() },
    // sport-list của Thỏ Vàng không trả tỉ số -> để 0-0 như các nguồn không có dữ liệu tỉ số.
    score: { home: 0, away: 0 },
    status: {
      isLive,
      isFinished,
      isHalfTime: false,
      isUpcoming,
      name: isLive ? 'LIVE' : isFinished ? 'FT' : 'Sắp diễn ra',
      text: isLive ? 'LIVE' : isFinished ? 'Kết thúc' : 'Sắp diễn ra',
      elapsedTime: isLive ? 'LIVE' : '',
      minutes: isLive ? 'LIVE' : ''
    },
    stats: { halfTimeScore: '0-0', corners: '0-0', yellowCards: '0-0' },
    matchTime: ts,
    matchTimeTimestamp: ts,
    timeFormatted: ts ? `${timeStr} - ${dd}/${mm}` : '',
    dateStr,
    timeStr,
    isHot: false,
    commentators: [],
    streamers: [],
    streamUrl: '',
    stream: {
      // Trận chưa live/chưa có link vẫn trỏ trang chi tiết (giống gavang33/vuasanco).
      liveUrl: detailUrl,
      streamerName: firstIdol?.fullName || null,
      streamerAvatar: null
    },
    odds: null,
    _idols: idols // dùng nội bộ để lấy link từng BLV (bị loại khỏi dữ liệu trả cho pipeline sau khi gắn commentators)
  };

  return match;
}

// ---- Link phát theo từng BLV (idol) -------------------------------------------
// Nhớ link vừa lấy theo idolId trong thời gian ngắn để tránh gọi lại liên tục
// giữa getStreamLinks() và lượt quét kế tiếp.
const streamCache = new Map(); // idolId -> { data, at }
const STREAM_CACHE_TTL_MS = 20 * 1000;

/** liveUrl là https; nếu API chỉ trả webRtcUrl (webrtc://host/live/<guid>) thì ghép HLS cùng guid: https://host/live/<guid>.m3u8. */
function resolvePlayUrl(data) {
  const direct = String(data?.liveUrl || '').trim();
  if (/^https?:\/\//i.test(direct)) return direct;
  const rtc = String(data?.webRtcUrl || '').trim();
  const m = rtc.match(/^webrtc:\/\/([^/]+)\/live\/([^/?#]+)/i);
  if (m) return `https://${m[1]}/live/${m[2]}.m3u8`;
  return '';
}

// FIX (26/12/2026 — "vẫn không xem được", bắt được curl THẬT từ DevTools): Referer CDN
// tc-playback.thogoth.pro chấp nhận KHÔNG phải domain gốc (THOVANG_REFERER = https://live.thogoth.pro/)
// mà PHẢI là đúng trang player nhúng của TỪNG luồng — https://live.thogoth.pro/video.html?id=webrtc://
// <host>/live/<guid> (giữ nguyên link webrtc:// gốc làm query ?id=, không mã hoá — đúng như request thật
// trình duyệt gửi). Trước đây gắn cứng domain gốc cho MỌI luồng -> CDN từ chối phát thật dù lúc dò bằng
// Chromium vẫn "lọt" (có thể Chromium không bị soi theo cách CDN soi request phát thật). Hàm này dùng
// chung cho cả referer gắn vào stream (ghi #EXTVLCOPT) VÀ referer lúc dò (probeM3u8Playable) để 2 nơi
// luôn khớp nhau — xem thêm getKnownHostReferer() trong m3uPlaylist.js (ưu tiên cao hơn field này, đã
// sửa dựng lại đúng y hệt cách này từ chính url .m3u8, phòng khi field referer bị thiếu/đè).
function buildThovangReferer(playUrl) {
  try {
    const u = new URL(playUrl);
    const m = u.pathname.match(/\/live\/([^/]+?)(?:\.(?:m3u8|flv))?$/i);
    if (m) return `${THOVANG_REFERER}video.html?id=webrtc://${u.hostname}/live/${m[1]}`;
  } catch { /* URL lỗi -> dùng fallback domain gốc bên dưới */ }
  return THOVANG_REFERER;
}

function mapIdolStream(idol, data) {
  const liveUrl = resolvePlayUrl(data);
  if (!liveUrl) return null;
  const isFlv = /\.flv(\?|$)/i.test(liveUrl);
  const name = String(idol?.fullName || '').trim() || 'BLV';
  return {
    id: String(idol.id),
    streamerId: String(idol.id),
    name,
    streamerName: name,
    avatar: null,
    streamerAvatar: null,
    link: liveUrl,
    m3u8Url: liveUrl,
    playUrl: liveUrl,
    format: isFlv ? 'flv' : 'hls',
    cdn: 'HLS',
    referer: buildThovangReferer(liveUrl),
    quality: 'HD',
    isLive: true
  };
}

// ---- Kiểm tra link .m3u8 THẬT CÓ PHÁT ĐƯỢC HAY KHÔNG (thêm 23/12/2026) --------
// Lý do thêm: người dùng gửi file bắt mạng (DevTools) của CHÍNH trang player thật
// (live.thogoth.pro/video.html?id=webrtc://...) — trang đó phát bằng WEBRTC (player
// "TXLivePlayer" của Tencent Cloud, tự báo cáo chất lượng phát về
// datacenter.live.qcloud.com), KHÔNG hề gọi tới link .m3u8 nào trong suốt phiên xem.
// Link .m3u8 mà resolvePlayUrl() ở trên tạo ra chỉ là SUY ĐOÁN theo quy ước đặt tên
// thường gặp của Tencent Cloud CSS (cùng 1 luồng có thể phát qua nhiều giao thức:
// webrtc://, .m3u8, .flv trên CÙNG 1 domain) — suy đoán này ĐÃ từng xác nhận đúng 1
// lần lúc code mới viết (xem FIX_APPLIED.md 22/12/2026: "Referer .../ -> 200 + playlist
// .m3u8 chuẩn"), nhưng:
//   - VLC/TiviMate/GSE/hầu hết app IPTV KHÔNG đọc được "webrtc://" (không hỗ trợ giao
//     thức này) — nên BẮT BUỘC phải có bản .m3u8/.flv thật mới xem được qua playlist
//     tĩnh; không có cách nào "chuyển" webrtc sang phát được trong các app đó chỉ bằng
//     cách đổi header.
//   - KHÔNG CHẮC CDN có luôn bật sẵn giao thức HLS cho MỌI trận/MỌI BLV — có thể server
//     chỉ bật WebRTC cho một số luồng để giảm độ trễ; nếu vậy .m3u8 sẽ LUÔN lỗi dù
//     Referer/User-Agent đúng, và không Referer/UA nào sửa được việc này.
// Hàm dưới đây GỌI THẬT link .m3u8 (đúng Referer/User-Agent sẽ ghi vào playlist) mỗi
// khi lấy được 1 link MỚI, để biết chắc link có thật sự là 1 playlist HLS hay không,
// và GHI LOG rõ ràng (có tiền tố "thovang" + từ khoá lỗi để bảng tổng kết nguồn trong
// generate-playlists-standalone.mjs bắt được) thay vì chỉ đoán.
// KHÔNG bỏ link chỉ vì lỗi mạng/403/timeout (CDN có thể đang chặn IP máy chủ chạy
// GitHub Actions chứ không chặn người xem thật — xem triết lý chung ở
// resolveIptvReferer() trong m3uPlaylist.js). CHỈ bỏ khi phản hồi rõ ràng KHÔNG PHẢI
// một playlist HLS thật (200 nhưng không phải #EXTM3U, hoặc 404/410) — đó là bằng
// chứng khá chắc giao thức HLS không tồn tại cho đúng luồng này.
const M3U8_PROBE_TIMEOUT_MS = 10000;
const m3u8ProbeCache = new Map(); // url -> { at, result }
const M3U8_PROBE_CACHE_MS = 90 * 1000;

// FIX (23/12/2026 — log "KHÔNG xác nhận phát được — lỗi mạng (CI): fetch failed | nguyên nhân:
// UNABLE_TO_VERIFY_LEAF_SIGNATURE"): bản đầu dò bằng fetch() thẳng của Node (undici) — lỗi này
// nghĩa là chứng chỉ TLS của CDN tc-playback.thogoth.pro thiếu chứng chỉ trung gian trong
// handshake; TRÌNH DUYỆT THẬT (Chrome) tự tải bù chứng chỉ trung gian còn thiếu qua AIA
// (Authority Information Access) nên vẫn xác thực được, còn Node không tự làm việc này nên báo
// lỗi dù link vẫn phát được bình thường cho người xem thật. Đổi sang dò bằng CHROMIUM dùng chung
// (probeUrlViaBrowser(), xem src/utils/browserFetch.js) — đúng cách Khán Đài/Giờ Vàng đang dùng
// Chromium để dò/bắt link — thay vì fetch() của Node, để không còn gặp lỗi xác thực chứng chỉ
// kiểu này nữa.
async function probeM3u8Playable(url, referer = THOVANG_REFERER) {
  const cacheKey = `${referer}\u0000${url}`;
  const cached = m3u8ProbeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < M3U8_PROBE_CACHE_MS) return cached.result;
  const result = await (async () => {
    try {
      const res = await probeUrlViaBrowser(url, {
        referer,
        userAgent: THOVANG_UA,
        timeoutMs: M3U8_PROBE_TIMEOUT_MS
      });
      if (!res) {
        // Chromium không điều hướng được tới link (DNS/kết nối chết hẳn...) -> không kết luận
        // được gì (có thể do CDN chặn IP máy chủ CI, chưa chắc lỗi thật) -> vẫn giữ link.
        return { ok: false, drop: false, reason: 'Chromium không mở được link (không rõ nguyên nhân cụ thể)' };
      }
      const { status, text } = res;
      if (status === 200 && /^#EXTM3U/.test(text.trim())) {
        const hasSegments = /\.(ts|m3u8)(\?|$)/im.test(text);
        if (hasSegments) {
          return { ok: true, drop: false, reason: 'HLS hợp lệ, có dòng segment (xác nhận qua Chromium)' };
        }
        // FIX (26/12/2026 — "nguồn thỏ vàng các trận live không xem được" dù log vẫn ghi "xác nhận phát
        // được"): manifest #EXTM3U hợp lệ nhưng KHÔNG có bất kỳ dòng segment/variant nào (playlist rỗng)
        // CHẮC CHẮN không phát được trong bất kỳ player thật nào — đây chính là trường hợp đã ghi chú ở
        // trên (CDN chỉ bật WebRTC cho luồng này, .m3u8 chỉ là suy đoán tên miền trùng, không có dữ liệu
        // HLS thật). Trước đây case này vẫn trả ok:true + drop:false nên link rỗng vẫn bị giữ lại trong
        // playlist. Đổi thành drop:true để loại hẳn link này (không ghi vào playlist) thay vì đưa cho
        // người xem 1 link mở lên không phát được gì.
        return {
          ok: false,
          drop: true,
          reason: 'HLS trả về NHƯNG không có dòng segment/variant nào (playlist rỗng) -> BỎ link (stream này chỉ có WebRTC, không có bản HLS thật)'
        };
      }
      // Có phản hồi rõ ràng từ server (không phải lỗi mạng) nhưng KHÔNG phải playlist
      // HLS thật -> khá chắc là lỗi THẬT (không phải do IP máy chủ CI bị chặn).
      const looksLikeRealDenial = status === 404 || status === 410 || (status >= 200 && status < 300);
      return {
        ok: false,
        drop: looksLikeRealDenial,
        reason: `HTTP ${status} (qua Chromium) | body="${text.replace(/\s+/g, ' ').trim().slice(0, 150)}"`
      };
    } catch (e) {
      // Lỗi mở Chromium/điều hướng -> KHÔNG kết luận link chết (có thể do CDN chặn IP máy chủ CI).
      return { ok: false, drop: false, reason: `lỗi Chromium (CI): ${e?.message || e}` };
    }
  })();
  m3u8ProbeCache.set(cacheKey, { at: Date.now(), result });
  return result;
}

async function fetchIdolStream(idol) {
  const id = String(idol?.id || '');
  if (!id) return null;
  const cached = streamCache.get(id);
  if (cached && Date.now() - cached.at < STREAM_CACHE_TTL_MS) return cached.data;
  try {
    const res = await apiPost('/bapi/v1/player/watching-live-by-id', { uuid: id });
    const data = res?.data;
    // data null = chưa có luồng. Với trận SẮP ĐÁ, API vẫn trả sẵn liveUrl "mở trước" nhưng
    // data.status = 0 và URL đó chưa phát (curl timeout/không có playlist) -> chỉ nhận khi
    // data.status > 0 (trận đang live trả status = 3). Không cache -> trận vừa live sẽ lấy link ngay.
    if (!data || !(Number(data.status) > 0) || !resolvePlayUrl(data)) return null;
    let stream = mapIdolStream(idol, data);
    if (stream && stream.format === 'hls') {
      const probe = await probeM3u8Playable(stream.playUrl, stream.referer);
      if (!probe.ok) {
        console.warn(
          `[thovang] m3u8 idol=${id} (${idol?.fullName || ''}) KHÔNG xác nhận phát được — ${probe.reason}` +
            (probe.drop ? ' -> BỎ link này (có vẻ HLS không tồn tại cho luồng này, chỉ phát được WebRTC)' : ' -> vẫn giữ link (có thể do CDN chặn IP máy chủ CI, chưa chắc lỗi thật)')
        );
        if (probe.drop) stream = null;
      } else if (THOVANG_DEBUG) {
        console.log(`[thovang] m3u8 idol=${id} xác nhận phát được — ${probe.reason}`);
      }
    }
    if (stream) streamCache.set(id, { data: stream, at: Date.now() });
    return stream;
  } catch (e) {
    if (THOVANG_DEBUG) console.warn(`[thovang] watching-live-by-id idol=${id} lỗi:`, e?.message || e);
    return null;
  }
}

/** Gắn commentators (BLV + link) cho từng trận LIVE bằng watching-live-by-id. */
async function attachLiveStreams(matches) {
  if (!Array.isArray(matches) || !matches.length) return matches;
  return mapPool(matches, STREAM_CONCURRENCY, async (match) => {
    const idols = match._idols || [];
    if (!idols.length) return match;
    const streams = (await Promise.all(idols.map((idol) => fetchIdolStream(idol)))).filter(Boolean);
    if (!streams.length) return match;
    return {
      ...match,
      commentators: streams,
      streamers: streams,
      streamUrl: streams[0]?.playUrl || '',
      stream: {
        ...match.stream,
        liveUrl: match.stream?.liveUrl || match.detailUrl,
        streamerName: streams[0]?.streamerName || match.stream?.streamerName || null,
        streamerAvatar: streams[0]?.streamerAvatar || null
      }
    };
  });
}

function stripInternal(match) {
  if (!match || typeof match !== 'object') return match;
  const { _idols, ...rest } = match;
  return rest;
}

// ---- Quét danh sách trận + cache ----------------------------------------------
async function fetchMatchList() {
  const all = [];
  const maxPages = 10;
  for (let page = 1; page <= maxPages; page++) {
    const res = await apiPost('/bapi/v1/player/sport-list', {
      keyword: '',
      pageSize: 50,
      page,
      fromDate: null,
      toDate: null,
      status: [],
      includeIdol: true,
      isHighlight: null
    });
    const list = Array.isArray(res?.dataList) ? res.dataList : [];
    if (!list.length) break;
    all.push(...list);
    const totalPages = Number(res?.paging?.totalPages) || 1;
    if (page >= totalPages) break;
  }
  return all;
}

let cache = { live: null, upcoming: null, at: 0, pending: null };
let lastGoodLive = { data: null, at: 0 };

async function loadAll(force = false) {
  if (!force && cache.live && Date.now() - cache.at < CACHE_TTL_MS) return cache;
  if (cache.pending) return cache.pending;
  cache.pending = (async () => {
    let live = null;
    let upcoming = [];
    let error = null;
    try {
      const raw = await fetchMatchList();
      if (!raw.length) throw new Error('sport-list rỗng (domain sai / API đổi / không có trận nào)');
      const normalized = raw.map(normalizeMatch);
      const liveMatches = normalized.filter((m) => m.status.isLive && m._idols.length > 0);
      live = (await attachLiveStreams(liveMatches)).filter((m) => m.commentators.length > 0);
      upcoming = normalized.filter((m) => m.status.isUpcoming && m._idols.length > 0);
      if (THOVANG_DEBUG) {
        console.log(`[thovang] quét ${raw.length} trận: live có link ${live.length}, sắp đá ${upcoming.length}`);
      }
    } catch (e) {
      error = e;
    }

    let liveList = live;
    if (error) {
      console.error(`[thovang] quét lỗi: ${error?.message || error}`);
      liveList = lastGoodLive.data && Date.now() - lastGoodLive.at <= STALE_MAX_MS ? lastGoodLive.data : [];
    } else {
      lastGoodLive = { data: live, at: Date.now() };
    }
    const liveIds = new Set((liveList || []).map((m) => m.originalId));
    const upcomingList = (upcoming || []).filter((m) => !liveIds.has(m.originalId));
    cache = { live: liveList || [], upcoming: upcomingList, at: Date.now(), pending: null };
    return cache;
  })().catch((e) => {
    cache.pending = null;
    throw e;
  });
  return cache.pending;
}

class ThoVangService {
  async getAllMatchesByTab(tab, sport = 'all') {
    try {
      const { live, upcoming } = await loadAll();
      let list = tab === 'upcoming' ? upcoming : tab === 'live' ? live : [...live, ...upcoming];
      if (sport && sport !== 'all') list = list.filter((m) => m.sport === sport);
      const out = list.map(stripInternal);
      return { matches: out, hasMore: false, totalCount: out.length };
    } catch (error) {
      console.error(`Error fetching ThoVang tab ${tab}:`, error?.message || error);
      return { matches: [], hasMore: false, totalCount: 0 };
    }
  }

  async getStreamLinks(matchId) {
    try {
      const clean = String(matchId || '').replace(/^thv_/, '');
      if (!clean) return [];
      // Tìm trận trong cache trước; không có (hoặc vừa chuyển live) thì quét lại danh sách.
      let { live, upcoming } = await loadAll();
      let match = [...(live || []), ...(upcoming || [])].find(
        (m) => String(m.originalId) === clean || m.matchId === matchId
      );
      if (!match) {
        await loadAll(true);
        ({ live, upcoming } = cache);
        match = [...(live || []), ...(upcoming || [])].find(
          (m) => String(m.originalId) === clean || m.matchId === matchId
        );
      }
      if (!match) return [];
      const idols = match._idols && match._idols.length ? match._idols : [];
      if (!idols.length) return [];
      const streams = (await Promise.all(idols.map((idol) => fetchIdolStream(idol)))).filter(Boolean);
      return streams;
    } catch (error) {
      console.error('Error fetching ThoVang stream links:', error?.message || error);
      return [];
    }
  }
}

const thovangService = new ThoVangService();
export default thovangService;
