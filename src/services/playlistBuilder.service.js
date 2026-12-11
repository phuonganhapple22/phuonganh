// FIX (20/09/2026 — "Pháo Hoa bị chết domain, loại bỏ nguồn Pháo Hoa"):
// không import/gọi phaohoaService nữa — domain nguồn (phaohoa1.live) đã
// ngừng hoạt động hẳn, mọi request gửi tới chỉ tốn thời gian chờ rồi lỗi
// (DNS not found), không mang lại trận nào. Giữ nguyên file
// src/services/phaohoa.service.js (không xoá — phòng khi domain khác của
// Pháo Hoa hoạt động lại sau này, chỉ cần import lại + thêm lại các dòng
// gọi bên dưới là dùng lại được ngay).
import giovangService from '@/src/services/giovang.service';
import chuoichientvService from '@/src/services/chuoichientv.service';
import phalangService from '@/src/services/phalang.service';
import gavangService from '@/src/services/gavang.service';
import saokeService from '@/src/services/saoke.service';
import gavang33Service from '@/src/services/gavang33.service';
import bonglauService from '@/src/services/bonglau.service';
import xoilacService from '@/src/services/xoilac.service';
import xoigacService from '@/src/services/xoigac.service';
import xoicheService from '@/src/services/xoiche.service';
import sportlinktvService from '@/src/services/sportlinktv.service';
import khandaitvService from '@/src/services/khandaitv.service';
import nembientvService from '@/src/services/nembientv.service';
import banhdatvService from '@/src/services/banhdatv.service';
import { shouldDropMatch } from '@/src/utils/leagueFilter';
import {
  isWithinNextHours,
  mapPool,
  matchCacheKey,
  sleep,
  streamsFromMatchCard,
  tagMatchSource,
  toMatchTimeMs
} from '@/src/utils/playerGet';

// Trận "sắp đá" chỉ lấy trong khoảng này để biết lịch thi đấu sắp tới —
// xa hơn thì lịch hay thay đổi (đổi giờ, hủy...), không đáng tin.
const UPCOMING_WINDOW_HOURS = 24;
// FIX (24/09/2026 — "cập nhật các trận đấu trong vòng 15h thôi cho đỡ bị nhiều
// trận"): riêng Phá Làng có rất nhiều trận (141/240 trận trong playlist) nên chỉ
// lấy trận SẮP ĐÁ trong 15h tới; trận đang live vẫn lấy đủ. Các nguồn khác giữ
// 24h. Đổi số giờ bằng biến môi trường PHALANG_UPCOMING_HOURS (vd 12, 15, 24).
const PHALANG_UPCOMING_WINDOW_HOURS = (() => {
  const n = Number(process.env.PHALANG_UPCOMING_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 15;
})();
// Xôi Chè (18/10/2026): có lịch BLV nhiều ngày tới (xem xoiche.service.js) -> đổi bằng XOICHE_UPCOMING_HOURS.
// FIX (09/11/2026 — "xoiche quét OK 36+10 trận nhưng playlist 0 trận"): sau bộ lọc giải chỉ còn 2 trận upcoming, mà cửa sổ 48h
// + điều kiện "giờ bóng lăn phải ở TƯƠNG LAI" loại nốt cả 2 (trận ngoài 48h, hoặc đã quá giờ bóng lăn nhưng site chưa chuyển
// sang live). Giờ: mặc định 72h, và giữ trận quá giờ tối đa XOICHE_UPCOMING_GRACE_MIN phút (mặc định 180) mà site vẫn "scheduled".
const XOICHE_UPCOMING_WINDOW_HOURS = (() => {
  const n = Number(process.env.XOICHE_UPCOMING_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 72;
})();
const XOICHE_UPCOMING_GRACE_MS = (() => {
  const n = Number(process.env.XOICHE_UPCOMING_GRACE_MIN);
  return (Number.isFinite(n) && n >= 0 ? n : 180) * 60 * 1000;
})();
const XOIGAC_UPCOMING_GRACE_MS = (() => {
  const n = Number(process.env.XOIGAC_UPCOMING_GRACE_MIN);
  return (Number.isFinite(n) && n >= 0 ? n : 180) * 60 * 1000;
})();
// SportlinkTV (22/11/2026): trận sắp đá trong 36h tới (SPORTLINKTV_UPCOMING_HOURS).
const SPORTLINKTV_UPCOMING_WINDOW_HOURS = (() => {
  const n = Number(process.env.SPORTLINKTV_UPCOMING_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 36;
})();
const UPCOMING_WINDOW_HOURS_BY_SOURCE = { phalang: PHALANG_UPCOMING_WINDOW_HOURS, xoiche: XOICHE_UPCOMING_WINDOW_HOURS, sportlinktv: SPORTLINKTV_UPCOMING_WINDOW_HOURS };
// Do not let a slow streamer detail page delay the complete match list.
// FIX (20/09/2026 — "Giờ Vàng đều bị 'chưa có link'"): mốc 4500ms này ban
// đầu hợp lý cho những nguồn gọi thẳng 1 API JSON (chuoichientv, phalang).
// Nhưng Giờ Vàng (và Khán Đài) phải MỞ CẢ 1 TRÌNH DUYỆT THẬT (Puppeteer) để
// tải trang, đọc DOM sau khi chạy JS xong — vốn đã chậm hơn hẳn 1 lệnh gọi
// API, cộng thêm chạy trên máy chủ GitHub Actions (CPU/mạng yếu hơn hẳn máy
// cá nhân, lại chạy tới 12 tab song song cạnh tranh tài nguyên, xem
// STREAM_RESOLVE_CONCURRENCY) — 4.5 giây gần như KHÔNG BAO GIỜ đủ, dẫn tới
// toàn bộ trận Giờ Vàng rơi vào nhánh "chưa có link" dù trận đang live thật.
// Trước đây (còn 1 server sống) hậu quả nhẹ — chỉ chậm 1 nhịp, người xem
// bấm lại /api/playlist/resolve sẽ tự thử lại. Giờ (chế độ tĩnh, không
// server) KHÔNG còn cơ hội thử lại giữa 2 lần GitHub Actions chạy (5 phút),
// nên phải đủ thời gian NGAY TRONG LẦN CHẠY NÀY. Tách riêng mốc thời gian
// theo loại nguồn: nguồn cần trình duyệt được rộng rãi hơn hẳn.
const STREAM_RESOLVE_TIMEOUT_MS = 4500;
const STREAM_RESOLVE_TIMEOUT_MS_BROWSER = 18000;
// Xôi Gấc: tải trang chủ (dùng chung, cache 30s) + gọi /api/stream/info/ cho từng BLV
// -> 4,5s không đủ (quá hạn là mất link, rơi về nhánh "chưa có link").
// FIX (21/10/2026): xoilac trước đây rơi vào mốc mặc định 4,5s — nhánh dự phòng getStreamLinks() phải tải lại
// trang chủ + trang trận + trang nhúng nên thường vượt 4,5s -> mất link ở chu kỳ đó. Cho 20s (≥ timeout trang nhúng).
const STREAM_RESOLVE_TIMEOUT_MS_BY_SOURCE = { gavang: 25000, xoigac: 15000, xoiche: 10000, xoilac: 20000, giovang: 45000, khandaitv: 18000, nembientv: 18000, banhdatv: 15000 }; // giovang 45s (15/11/2026): bóng đá mở thêm trình duyệt bắt link thật
const BROWSER_BASED_SOURCES = new Set(['giovang']);
const STREAM_RESOLVE_CONCURRENCY = 12;
// Riêng nguồn cần trình duyệt: giảm số tab mở song song — 12 tab Chrome
// cùng lúc trên máy chủ CI 2 nhân rất dễ khiến MỌI tab đều chậm/timeout dây
// chuyền thay vì vài tab chậm riêng lẻ.
const STREAM_RESOLVE_CONCURRENCY_BROWSER = 4;

const MULTI_SPORTS = ['football', 'basketball', 'tennis', 'badminton', 'volleyball'];

// FIX (25/08/2026 — theo yêu cầu "chỉ giữ Pháo Hoa + Giờ Vàng"): đã xoá hẳn
// Gà Vàng, Xôi Lạc, VSC9, 90 Phút, AFF Cup, Custom Sources khỏi file này —
// chỉ còn 2 nguồn phaohoaService/giovangService. Toàn bộ logic riêng cho
// các nguồn cũ (whitelist giải chuyên nghiệp isJunkMatch, xác minh
// m3u8Url/flvUrl riêng cho Gà Vàng, dò lại nhiều lần cho Xôi Lạc...) đã bị
// xoá theo — 2 nguồn còn lại vốn không cần các bước đó (dữ liệu ổn định,
// luôn trả sẵn .m3u8 hợp lệ).
//
// FIX (09/09/2026 — theo yêu cầu): thêm khandaitvService (nguồn Khán Đài
// TV, domain khandai3.link — ĐỘC LẬP với domain Pháo Hoa, không ăn theo
// phaohoa.live) — cùng schema/cách gọi API với phaohoaService (cùng
// backend, khác domain) nên mọi chỗ gọi phaohoaService bên dưới đều được
// nhân đôi cho khandaitvService, KHÔNG cần bộ lọc riêng gì thêm.
// LƯU Ý: Khán Đài hiện KHÔNG lấy được dữ liệu (Cloudflare chặn IP máy chủ
// Vercel) — code vẫn giữ nguyên, sẽ tự hoạt động lại nếu sau này qua được.
//
// FIX (17/09/2026 — theo yêu cầu): thêm chuoichientvService (nguồn Chuối
// Chiên TV, API riêng api-v2.chuoichientv.net) — KHÁC HẲN backend/schema
// với Pháo Hoa/Khán Đài, có hàm getAllMatchesByTab(tab) RIÊNG (chỉ 1 tham
// số, không cần tách sport/pageSize như 2 nguồn kia vì API đã trả gộp mọi
// môn thể thao trong 1 lần gọi) — nên gọi đơn giản hơn, không nhân đôi theo
// basketball như phaohoa/khandaitv bên dưới.
//
// FIX RUNTIME (26/08/2026 — "cả 2 nguồn lỗi không quét được trận nào"):
// đợt dọn code ở trên lỡ tay XOÁ LUÔN isMinorLeagueMatch() khỏi
// playerGet.js (hàm đó thuộc bộ lọc giải cỏ chỉ dành riêng cho Gà Vàng/Xôi
// Lạc) NHƯNG file này vẫn còn IMPORT và GỌI nó ở 2 chỗ bên dưới — import 1
// tên không tồn tại khiến cả module lỗi ngay khi load, kéo theo toàn bộ
// quét trận (cả Pháo Hoa lẫn Giờ Vàng) chết theo dù bản thân 2 nguồn này
// không hề có vấn đề gì. Bỏ hẳn import + 2 lời gọi đó — Pháo Hoa/Giờ Vàng
// vốn là dữ liệu có cấu trúc rõ ràng từ API riêng, không cần bộ lọc "giải
// cỏ" kiểu quét-trang-HTML như Gà Vàng/Xôi Lạc trước đây.

// FIX (18/09/2026 — theo yêu cầu): thêm phalangService (nguồn Phá Làng TV,
// API riêng api.plapi202624081158.com) — có getAllMatchesByTab(tab) RIÊNG
// giống chuoichientv (1 tham số, API trả gộp sẵn is_live boolean), nên gọi
// đơn giản, không nhân đôi theo basketball như phaohoa/khandaitv bên dưới.

// FIX (03/10/2026 — theo yêu cầu): thêm xoilacService (nguồn Xôi Lạc TV,
// domain xoilacxc.tv/xoilacxcw.tv). Giống gavangService: danh sách trận render
// sẵn trong HTML tĩnh (cheerio, không cần trình duyệt), link .m3u8 lấy từ
// từng trang BLV /truc-tiep/<slug>/link/<N> — xem xoilac.service.js.

// FIX (23/09/2026 — theo yêu cầu): thêm gavangService (nguồn Gà Vàng TV,
// domain gavanglinkp.tv — cũng đổi domain thường xuyên như các nguồn khác,
// override qua GAVANG_DOMAIN). KHÁC HẲN mọi nguồn trên: không gọi API JSON
// hay cần Puppeteer — trang chủ render SẴN toàn bộ danh sách trận ngay
// trong HTML tĩnh, chỉ cần fetch HTML + cheerio (xem gavang.service.js) —
// nhẹ và nhanh hơn cả API-based lẫn browser-based. Có getAllMatchesByTab(tab)
// RIÊNG giống chuoichientv/phalang (1 tham số), nên gọi đơn giản.

// FIX (27/09/2026 — theo yêu cầu): thêm gavang33Service (nguồn GaVang33TV,
// domain gavang33.me — API riêng gavangtv-api.adviceme.io, TÁCH BIỆT hoàn
// toàn với gavangService ở trên dù trùng tên thương hiệu). Có
// getAllMatchesByTab(tab) RIÊNG giống chuoichientv/phalang/gavang (1 tham
// số, API trả sẵn link .m3u8 theo từng BLV ngay trong danh sách, không cần
// gọi thêm request nào khác) — không cần Referer/trình duyệt headless gì.

// FIX (27/09/2026 — theo yêu cầu): thêm bonglauService (nguồn Bông Lau TV,
// domain bonglautv1.pro/.org) — ĐÃ BÁO TRƯỚC dùng chung API/CDN/pool trận
// với chuoichientvService (xem chú thích trong bonglau.service.js), nhưng
// vẫn tách nguồn riêng theo yêu cầu. Cùng interface getAllMatchesByTab(tab)
// 1 tham số như chuoichientv.

// FIX (06/10/2026 — "generate-playlists hàng chục phút mới lưu file"): trước đây 1 nguồn bị treo
// (trình duyệt headless kẹt Cloudflare, API không phản hồi) làm Promise.all chờ mãi -> cả chu kỳ
// đứng theo. Giờ mỗi nguồn có giới hạn thời gian riêng (SOURCE_FETCH_TIMEOUT_MS, mặc định 90 giây);
// quá hạn hoặc lỗi thì dùng LẠI danh sách tốt gần nhất của chính nguồn đó (tối đa
// SOURCE_STALE_MAX_MS, mặc định 10 phút) để kênh không biến mất khỏi playlist vì 1 lượt lỗi.
const SOURCE_FETCH_TIMEOUT_MS = Number(process.env.SOURCE_FETCH_TIMEOUT_MS) > 0 ? Number(process.env.SOURCE_FETCH_TIMEOUT_MS) : 90 * 1000;
const SOURCE_STALE_MAX_MS = Number(process.env.SOURCE_STALE_MAX_MS) >= 0 && process.env.SOURCE_STALE_MAX_MS !== undefined && process.env.SOURCE_STALE_MAX_MS !== ''
  ? Number(process.env.SOURCE_STALE_MAX_MS) : 10 * 60 * 1000;
const lastGoodBySource = new Map(); // label -> { data, at }

async function safe(promise, label) {
  let timer;
  const startedAt = Date.now();
  const TIMED_OUT = Symbol('timeout');
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), SOURCE_FETCH_TIMEOUT_MS);
    });
    const res = await Promise.race([promise, timeout]);
    if (res === TIMED_OUT) {
      // promise gốc vẫn chạy ngầm — chặn lỗi của nó để không thành unhandledRejection
      Promise.resolve(promise).catch(() => {});
      throw new Error(`quá ${Math.round(SOURCE_FETCH_TIMEOUT_MS / 1000)}s không phản hồi`);
    }
    lastGoodBySource.set(label, { data: res, at: Date.now() });
    // FIX (19/10/2026 — "khong thay dong quet nguon xoilac"): truoc day chi in log khi nguon LOI,
    // nguon chay tot thi im lang nen khong biet nguon nao da duoc quet. Gio moi nguon quet xong
    // deu in 1 dong: ten nguon:tab, so tran, thoi gian.
    const count = Array.isArray(res) ? res.length : (res?.matches?.length ?? res?.data?.length ?? 0);
    console.log(`[playlist-builder] Quét nguồn ${label}: ${count} trận (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
    return res;
  } catch (err) {
    const prev = lastGoodBySource.get(label);
    const age = prev ? Date.now() - prev.at : Infinity;
    if (prev && age <= SOURCE_STALE_MAX_MS) {
      console.error(`[playlist-builder] ${label} failed: ${err.message} — dùng lại dữ liệu tốt cách đây ${Math.round(age / 1000)}s`);
      return prev.data;
    }
    console.error(`[playlist-builder] ${label} failed:`, err.message);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function resolveWithinDeadline(match) {
  const timeoutMs = STREAM_RESOLVE_TIMEOUT_MS_BY_SOURCE[match?.source]
    || (BROWSER_BASED_SOURCES.has(match?.source)
      ? STREAM_RESOLVE_TIMEOUT_MS_BROWSER
      : STREAM_RESOLVE_TIMEOUT_MS);
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve([]), timeoutMs);
  });
  try {
    return await Promise.race([resolveStreams(match), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Mirror fetchLiveLists() from pages/index.jsx but calling services in-process. */
async function fetchLiveLists() {
  const [giovangLive, chuoichientvLive, phalangLive, gavangLive, saokeLive, gavang33Live, bonglauLive, xoilacLive, xoigacLive, xoicheLive, sportlinktvLive, khandaitvLive, nembientvLive, banhdatvLive] = await Promise.all([
    safe(giovangService.getAllMatchesByTab('live'), 'giovang:live'),
    safe(chuoichientvService.getAllMatchesByTab('live'), 'chuoichientv:live'),
    safe(phalangService.getAllMatchesByTab('live'), 'phalang:live'),
    safe(gavangService.getAllMatchesByTab('live'), 'gavang:live'),
    safe(saokeService.getAllMatchesByTab('live'), 'saoke:live'),
    safe(gavang33Service.getAllMatchesByTab('live'), 'gavang33:live'),
    safe(bonglauService.getAllMatchesByTab('live'), 'bonglau:live'),
    safe(xoilacService.getAllMatchesByTab('live'), 'xoilac:live'),
    safe(xoigacService.getAllMatchesByTab('live', 'all', { prefetchIvs: true }), 'xoigac:live'),
    safe(xoicheService.getAllMatchesByTab('live'), 'xoiche:live'),
    safe(sportlinktvService.getAllMatchesByTab('live'), 'sportlinktv:live'),
    safe(khandaitvService.getAllMatchesByTab('live'), 'khandaitv:live'),
    safe(nembientvService.getAllMatchesByTab('live'), 'nembientv:live'),
    safe(banhdatvService.getAllMatchesByTab('live'), 'banhdatv:live')
  ]);

  const normalize = (res) => (Array.isArray(res) ? res : (res?.matches || res?.data || []));
  const isExcludedSport = (m) => /^(esports?|lol|dota2|csgo)$/i.test(String(m?.sport || m?.sportCategory || ''));

  const tagged = [];
  const seen = new Set();

  const pushListNoFilter = (list, source) => {
    for (const m of normalize(list)) {
      if (isExcludedSport(m)) continue;
      if (shouldDropMatch(m, source)) continue; // giải cỏ/hạng 2/nữ/trẻ (LEAGUE_FILTER_SOURCES)
      if (!m?.status?.isLive) continue;
      const key = m.matchId || m.stream?.liveUrl;
      if (!key || seen.has(`${source}:${key}`)) continue;
      seen.add(`${source}:${key}`);
      tagged.push(tagMatchSource(m, source));
    }
  };

  pushListNoFilter(giovangLive, 'giovang');
  pushListNoFilter(chuoichientvLive, 'chuoichientv');
  pushListNoFilter(phalangLive, 'phalang');
  pushListNoFilter(gavangLive, 'gavang');
  pushListNoFilter(saokeLive, 'saoke');
  pushListNoFilter(gavang33Live, 'gavang33');
  pushListNoFilter(bonglauLive, 'bonglau');
  pushListNoFilter(xoilacLive, 'xoilac');
  pushListNoFilter(xoigacLive, 'xoigac');
  pushListNoFilter(xoicheLive, 'xoiche');
  pushListNoFilter(sportlinktvLive, 'sportlinktv');
  pushListNoFilter(khandaitvLive, 'khandaitv');
  pushListNoFilter(nembientvLive, 'nembientv');
  pushListNoFilter(banhdatvLive, 'banhdatv');

  return tagged;
}

/**
 * Same shape as fetchLiveLists() but for matches that haven't kicked off
 * yet — used to show the upcoming-24h schedule in the playlist. These
 * don't get a resolved stream (nothing to play yet); the .m3u entry links
 * to /api/playlist/resolve instead, which looks up the real link the
 * moment the player actually opens the channel.
 */
async function fetchUpcomingLists() {
  const [giovangUpcoming, chuoichientvUpcoming, phalangUpcoming, gavangUpcoming, saokeUpcoming, gavang33Upcoming, bonglauUpcoming, xoilacUpcoming, xoigacUpcoming, xoicheUpcoming, sportlinktvUpcoming, khandaitvUpcoming, nembientvUpcoming, banhdatvUpcoming] = await Promise.all([
    safe(giovangService.getAllMatchesByTab('upcoming'), 'giovang:upcoming'),
    safe(chuoichientvService.getAllMatchesByTab('upcoming'), 'chuoichientv:upcoming'),
    safe(phalangService.getAllMatchesByTab('upcoming'), 'phalang:upcoming'),
    safe(gavangService.getAllMatchesByTab('upcoming'), 'gavang:upcoming'),
    safe(saokeService.getAllMatchesByTab('upcoming'), 'saoke:upcoming'),
    safe(gavang33Service.getAllMatchesByTab('upcoming'), 'gavang33:upcoming'),
    safe(bonglauService.getAllMatchesByTab('upcoming'), 'bonglau:upcoming'),
    safe(xoilacService.getAllMatchesByTab('upcoming'), 'xoilac:upcoming'),
    safe(xoigacService.getAllMatchesByTab('upcoming'), 'xoigac:upcoming'),
    safe(xoicheService.getAllMatchesByTab('upcoming'), 'xoiche:upcoming'),
    safe(sportlinktvService.getAllMatchesByTab('upcoming'), 'sportlinktv:upcoming'),
    safe(khandaitvService.getAllMatchesByTab('upcoming'), 'khandaitv:upcoming'),
    safe(nembientvService.getAllMatchesByTab('upcoming'), 'nembientv:upcoming'),
    safe(banhdatvService.getAllMatchesByTab('upcoming'), 'banhdatv:upcoming')
  ]);

  const normalize = (res) => (Array.isArray(res) ? res : (res?.matches || res?.data || []));
  const isExcludedSport = (m) => /^(esports?|lol|dota2|csgo)$/i.test(String(m?.sport || m?.sportCategory || ''));

  const tagged = [];
  const seen = new Set();

  const withinWindow = (m, source) => {
    if (source === 'xoiche') {
      const ms = toMatchTimeMs(m?.matchTimeTimestamp);
      const now = Date.now();
      return !!ms && ms > now - XOICHE_UPCOMING_GRACE_MS && ms <= now + XOICHE_UPCOMING_WINDOW_HOURS * 3600000;
    }
    // FIX (13/11/2026): trận Xôi Gấc "chờ BLV" đã quá giờ bóng lăn -> isWithinNextHours (chỉ nhận giờ ở TƯƠNG LAI) loại mất,
    // làm trận biến khỏi playlist đúng lúc đến giờ live. Cho phép quá giờ tối đa XOIGAC_UPCOMING_GRACE_MIN phút (mặc định 180).
    if (source === 'xoigac') {
      const ms = toMatchTimeMs(m?.matchTimeTimestamp);
      const now = Date.now();
      return !!ms && ms > now - XOIGAC_UPCOMING_GRACE_MS && ms <= now + UPCOMING_WINDOW_HOURS * 3600000;
    }
    return withinWindowDefault(m, source);
  };
  const withinWindowDefault = (m, source) => isWithinNextHours(m, UPCOMING_WINDOW_HOURS_BY_SOURCE[source] || UPCOMING_WINDOW_HOURS);

  const pushListNoFilter = (list, source) => {
    const stat = { total: 0, kept: 0, sport: 0, league: 0, window: 0, dup: 0 };
    let nextOut = null; // trận gần nhất nằm NGOÀI cửa sổ (để log lý do)
    for (const m of normalize(list)) {
      stat.total += 1;
      if (isExcludedSport(m)) { stat.sport += 1; continue; }
      if (shouldDropMatch(m, source)) { stat.league += 1; continue; } // giải cỏ/hạng 2/nữ/trẻ (LEAGUE_FILTER_SOURCES)
      if (!withinWindow(m, source)) {
        stat.window += 1;
        const t = toMatchTimeMs(m?.matchTimeTimestamp);
        if (t > Date.now() && (!nextOut || t < nextOut.t)) nextOut = { t, m };
        continue;
      }
      const key = m.matchId || m.stream?.liveUrl;
      if (!key || seen.has(`${source}:${key}`)) { stat.dup += 1; continue; }
      seen.add(`${source}:${key}`);
      tagged.push(tagMatchSource(m, source));
      stat.kept += 1;
    }
    if (stat.total) {
      const nx2 = nextOut ? `; trận sớm nhất ngoài cửa sổ: "${nextOut.m.homeTeam?.name || ''} - ${nextOut.m.awayTeam?.name || ''}" lúc ${new Date(nextOut.t).toISOString()}` : '';
      console.log(`[playlist-builder] ${source} upcoming: giữ ${stat.kept}/${stat.total} (ngoài cửa sổ: ${stat.window}, loại môn: ${stat.sport}, loại giải: ${stat.league}, trùng: ${stat.dup})${nx2}`);
    }
  };

  pushListNoFilter(giovangUpcoming, 'giovang');
  pushListNoFilter(chuoichientvUpcoming, 'chuoichientv');
  pushListNoFilter(phalangUpcoming, 'phalang');
  pushListNoFilter(gavangUpcoming, 'gavang');
  pushListNoFilter(saokeUpcoming, 'saoke');
  pushListNoFilter(gavang33Upcoming, 'gavang33');
  pushListNoFilter(bonglauUpcoming, 'bonglau');
  pushListNoFilter(xoilacUpcoming, 'xoilac');
  pushListNoFilter(xoigacUpcoming, 'xoigac');
  pushListNoFilter(xoicheUpcoming, 'xoiche');
  pushListNoFilter(sportlinktvUpcoming, 'sportlinktv');
  pushListNoFilter(khandaitvUpcoming, 'khandaitv');
  pushListNoFilter(nembientvUpcoming, 'nembientv');
  pushListNoFilter(banhdatvUpcoming, 'banhdatv');

  return tagged;
}

/** Mirror resolveStreams() from pages/index.jsx but calling services in-process. */
async function resolveStreams(match) {
  const fromCard = streamsFromMatchCard(match);

  // FIX (27/10/2026 — "các trận live nguồn Phá Làng lỗi không xem được"): với Phá Làng, link
  // `source_live` trong DANH SÁCH trận (đi qua streamsFromMatchCard) thường là 1 CDN khác
  // (vd lilive1.eu.cc) KHÔNG phải link mà trang web thật sự phát — trình duyệt phát link ở
  // /match/{id}/live (pull.digitalcdn.net, được CDN 302 sang link có token cho IP người xem).
  // Trước đây có source_live là DỪNG NGAY ở đây, không bao giờ gọi /live nên playlist chỉ có
  // đúng link không phát được. Giờ trận Phá Làng ĐANG LIVE bỏ qua lối tắt này, gọi /live trước
  // (getStreamLinks vẫn giữ source_live làm server dự phòng); chỉ khi /live không trả gì mới
  // dùng lại link từ danh sách như cũ.
  const preferDetail = match?.source === 'phalang' && !!match?.status?.isLive;
  if (fromCard?.length && !preferDetail) return fromCard;
  const cardFallback = fromCard?.length ? fromCard : [];

  const matchId = match.matchId;
  const liveUrl = match.stream?.liveUrl;
  if (!matchId && !liveUrl) return cardFallback;

  const source = match.source;
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      let raw = [];
      if (source === 'chuoichientv') {
        if (!matchId) return [];
        raw = await chuoichientvService.getStreamLinks(matchId);
      } else if (source === 'phalang') {
        if (!matchId) return cardFallback;
        raw = await phalangService.getStreamLinks(matchId, match.stream?.streamerName, match);
        // FIX (27/10/2026): trận live mà mọi link đã bị loại vì chết (lilive1 "Stream not found") thì KHÔNG
        // quay về source_live trong danh sách (cũng chính là link chết đó).
        if (!raw?.length && preferDetail) return [];
      } else if (source === 'gavang') {
        if (!matchId) return [];
        raw = await gavangService.getStreamLinks(matchId);
      } else if (source === 'saoke') {
        if (!matchId) return [];
        raw = await saokeService.getStreamLinks(matchId);
      } else if (source === 'gavang33') {
        if (!matchId) return [];
        raw = await gavang33Service.getStreamLinks(matchId);
      } else if (source === 'bonglau') {
        if (!matchId) return [];
        raw = await bonglauService.getStreamLinks(matchId);
      } else if (source === 'xoilac') {
        if (!matchId) return [];
        raw = await xoilacService.getStreamLinks(matchId);
      } else if (source === 'xoigac') {
        if (!matchId) return [];
        raw = await xoigacService.getStreamLinks(matchId);
      } else if (source === 'xoiche') {
        if (!matchId) return [];
        raw = await xoicheService.getStreamLinks(matchId);
      } else if (source === 'khandaitv') {
        if (!matchId) return [];
        raw = await khandaitvService.getStreamLinks(matchId);
      } else if (source === 'nembientv') {
        if (!matchId) return [];
        raw = await nembientvService.getStreamLinks(matchId);
      } else if (source === 'banhdatv') {
        if (!matchId) return [];
        raw = await banhdatvService.getStreamLinks(matchId);
      } else if (source === 'giovang') {
        if (!liveUrl && !matchId) return [];
        const detail = await giovangService.getMatchDetail(liveUrl || matchId);
        raw = detail?.streams || [];
      } else {
        return [];
      }

      if (raw?.length) return raw;
      if (attempt < maxAttempts) await sleep(500 * attempt);
    } catch {
      if (attempt < maxAttempts) await sleep(500 * attempt);
    }
  }

  return cardFallback;
}

function sortPlayable(list) {
  // Thiếu matchTimeTimestamp (dữ liệu nguồn không có) -> đẩy XUỐNG CUỐI
  // thay vì coi như 0 (tức "năm 1970", tự động nhảy lên đầu danh sách) —
  // tránh lặp lại kiểu lỗi timestamp sai đơn vị/thiếu field từng làm cả
  // danh sách trận trên nhiều nguồn bị lộn xộn.
  const fallback = Number.MAX_SAFE_INTEGER;
  return [...list].sort((a, b) => (a.matchTimeTimestamp || fallback) - (b.matchTimeTimestamp || fallback));
}

function dedupeByKey(list) {
  const seenKey = new Set();
  return list.filter((m) => {
    const key = `${m.source}:${matchCacheKey(m)}`;
    if (!matchCacheKey(m) || seenKey.has(key)) return false;
    seenKey.add(key);
    return true;
  });
}

/**
 * Full scan: pull live + upcoming (next 24h) matches from every source,
 * resolve a playable stream for each live one, and return the ready-to-serve
 * list (already deduped + sorted). This is the "expensive" operation the
 * cache exists to shield callers from.
 */
export async function buildAggregatedMatches() {
  const [liveRaw, upcomingRaw] = await Promise.all([
    fetchLiveLists(),
    fetchUpcomingLists()
  ]);

  const liveMatches = dedupeByKey(liveRaw);

  // FIX (20/09/2026): trước đây gộp chung TẤT CẢ nguồn vào 1 mapPool với
  // 1 mức độ song song duy nhất (12) — hợp lý cho nguồn gọi API tức thời,
  // nhưng nguồn cần trình duyệt (giovang/khandaitv) mở 12 tab Chrome cùng
  // lúc trên máy CI (2 nhân) làm MỌI tab đều chậm dây chuyền, dễ vượt cả
  // mốc thời gian đã nới rộng (xem STREAM_RESOLVE_TIMEOUT_MS_BROWSER). Tách
  // riêng 2 nhóm, mỗi nhóm 1 mức song song phù hợp, quét đồng thời với
  // nhau (không phải tuần tự — không mất thêm thời gian tổng thể).
  const browserMatches = [];
  const otherMatches = [];
  liveMatches.forEach((match, index) => {
    (BROWSER_BASED_SOURCES.has(match?.source) ? browserMatches : otherMatches).push({ match, index });
  });

  const resolveEntry = async ({ match }) => {
    const streams = await resolveWithinDeadline(match);
    return streams.length ? { ...match, streams } : null;
  };

  const [browserResolved, otherResolved] = await Promise.all([
    mapPool(browserMatches, STREAM_RESOLVE_CONCURRENCY_BROWSER, resolveEntry),
    mapPool(otherMatches, STREAM_RESOLVE_CONCURRENCY, resolveEntry)
  ]);

  const resolved = new Array(liveMatches.length);
  browserMatches.forEach(({ index }, i) => { resolved[index] = browserResolved[i]; });
  otherMatches.forEach(({ index }, i) => { resolved[index] = otherResolved[i]; });

  // Keep every live card for the website. A temporary streamer lookup failure
  // must not make a source disappear from the UI.
  const liveReady = resolved.map((resolvedMatch, index) => resolvedMatch || liveMatches[index]);

  // Upcoming matches don't get streams resolved here (nothing to play yet —
  // the .m3u entry points at /api/playlist/resolve instead), but still need
  // to be deduped against each other AND against anything that's already
  // live (a source can list the same fixture under both tabs briefly).
  const liveKeys = new Set(liveReady.map((m) => `${m.source}:${matchCacheKey(m)}`));
  const upcomingReady = dedupeByKey(upcomingRaw)
    .filter((m) => !liveKeys.has(`${m.source}:${matchCacheKey(m)}`));

  return sortPlayable([...liveReady, ...upcomingReady]);
}
