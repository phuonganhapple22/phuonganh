// Theo redirect của domain trang web nguồn: nếu domain đang khai báo (hoặc mặc định) chuyển hướng sang
// domain khác (vd giovang.city -> giovang.blog), dùng domain mới NGAY trong lần chạy này — không cần ai sửa biến.
// Dùng bởi scripts/expand-source-domains.mjs (bước đầu của workflow Generate Playlists).
//
// Chỉ TIN domain mới khi chắc đúng là nguồn đó, tránh bị chuyển sang trang lạ/rao bán:
//   - không phải trang đỗ tên miền / rao bán / hết hạn, VÀ
//   - (HTTP < 400 và [nội dung có tên nguồn HOẶC tên miền mới chứa "brand" của nguồn
//     HOẶC (xem FIX 24/12/2026 dưới) đủ cấu trúc trang thật / lịch thi đấu thật])
//     hoặc (bị Cloudflare chặn nhưng tên miền mới chứa "brand" — SPA/Cloudflare không đọc được chữ)
//
// FIX (24/12/2026 — "xoilactv-tructiepbongda.net chuyển hướng sang euroclimaplus.org nhưng tên miền đích
// không chứa tên nguồn — KHÔNG dùng"): giống hệt vấn đề đã sửa ở verifyRedirectTarget() trong
// check-domains.mjs — domain đích KHÔNG chứa tên nguồn trước đây bị loại NGAY dù có thể là domain thật.
// Giờ dùng CHUNG logic: chấp nhận khi còn 1 trong 2 bằng chứng khác dù tên miền không chứa tên nguồn:
// (a) nguồn khai báo `structure` riêng và trang khớp đủ, hoặc (b) nguồn không khai báo `structure` và
// nội dung có đủ dòng "giờ:phút ... vs" + nhắc ngày hôm nay/ngày mai (lịch thi đấu thật). Script này
// chạy MỖI LẦN tạo playlist (mỗi vài phút) và KHÔNG gọi lại lần 2 để xác minh thêm như check-domains.mjs
// (để không làm chậm playlist) — nhưng vì chạy liên tục, domain giả/chập chờn sẽ sớm lộ ra ở các lần sau.
import { UA, PARKED_RE, CF_CHALLENGE_RE, stripSlash, normHost, hostOf, originOf, looksLikeGamblingPage, isUntrustedRedirectHost, hostHasBrand, hasStructure, structureCheck, structureLabelOf, countMatchRows, hasTodayOrTomorrowDate } from './domain-utils.mjs';

const MIN_MATCH_ROWS_NO_BRAND = (() => {
  const n = Number(process.env.MIN_MATCH_ROWS_NO_BRAND);
  return Number.isFinite(n) && n > 0 ? n : 3;
})();

export async function resolveRedirect(entry, currentUrl, { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const curHost = normHost(hostOf(currentUrl));
  let res;
  try {
    res = await fetchImpl(`${stripSlash(currentUrl)}/`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': UA, Accept: 'text/html,*/*;q=0.8', 'Accept-Language': 'vi,en;q=0.8' }
    });
  } catch (err) {
    const code = err?.cause?.code || err?.code || (err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'ETIMEDOUT' : 'UNKNOWN');
    // Chỉ lỗi DNS/kết nối/chứng chỉ mới là domain chết thật; timeout có thể chỉ là mạng chậm -> không kết luận.
    const dead = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CERT_|ERR_TLS|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_SSL)/i.test(String(code));
    return { moved: false, unhealthy: dead, reason: `không truy cập được (${code})` };
  }
  const finalHost = normHost(hostOf(res.url || ''));
  if (!finalHost || finalHost === curHost) {
    // FIX (31/10/2026): domain cũ trả 403/Cloudflare/5xx mà KHÔNG redirect (bot bị chặn) trước đây bị coi là "không có gì để làm"
    // nên Generate cứ dùng mãi domain cũ. Giờ báo `unhealthy` để workflow nhờ Check Domains dò domain mới.
    if (res.status >= 400) {
      try { await res.text(); } catch { /* bỏ qua */ }
      // 404/410 = domain không còn là trang nguồn (unhealthy). 401/403/429 = bị chặn bot (blockedStatus): chỉ nguồn plainHttp
      // mới coi là hỏng (xem expand-source-domains.mjs). 5xx = có thể tạm thời -> không kết luận.
      return {
        moved: false,
        unhealthy: res.status === 404 || res.status === 410,
        blockedStatus: [401, 403, 429].includes(res.status) ? res.status : 0,
        reason: `HTTP ${res.status} ở domain đang dùng (không chuyển hướng)`
      };
    }
    return { moved: false };
  }

  let body = '';
  try { body = String(await res.text()).slice(0, 300000); } catch { /* bỏ qua */ }
  const lower = body.toLowerCase();
  const h = (n) => (res.headers && typeof res.headers.get === 'function' ? res.headers.get(n) || '' : '');
  const newUrl = originOf(res.url);
  const brandHit = !!entry.brand && hostHasBrand(finalHost, entry.brand);
  const keywordHit = (entry.keywords || []).some((k) => lower.includes(k.toLowerCase()));
  const cfBlocked = [401, 403, 429, 503].includes(res.status)
    && (h('cf-ray') || /cloudflare/i.test(h('server')) || h('cf-mitigated') || CF_CHALLENGE_RE.test(body));
  // Bằng chứng thay thế khi domain không chứa tên nguồn (xem FIX 24/12/2026 ở trên).
  const structOk = hasStructure(entry) ? structureCheck(entry, lower) : undefined;
  const matchRows = countMatchRows(body);
  const hasRecentDate = hasTodayOrTomorrowDate(body);
  const structStrong = hasStructure(entry) && structOk === true;
  const contentProof = !brandHit && !hasStructure(entry) && matchRows >= MIN_MATCH_ROWS_NO_BRAND && hasRecentDate;

  if (isUntrustedRedirectHost(finalHost)) return { moved: true, accepted: false, newUrl, reason: 'tên miền đích không tin cậy (mạng xã hội/rút gọn link/trang dựng sẵn/IP)' };
  if (PARKED_RE.test(body)) return { moved: true, accepted: false, newUrl, reason: 'trang đích là trang đỗ tên miền / rao bán' };
  if (looksLikeGamblingPage(body)) return { moved: true, accepted: false, newUrl, reason: 'trang đích là trang cá cược/nhà cái, không phải trang xem bóng đá' };
  if (hasStructure(entry) && structOk === false) return { moved: true, accepted: false, newUrl, reason: `thiếu cấu trúc trang ${entry.label} thật (${structureLabelOf(entry)}) — nghi trang nhái` };
  if (entry.brand && !brandHit && !structStrong && !contentProof) {
    return { moved: true, accepted: false, newUrl, reason: `tên miền đích không chứa tên nguồn và chưa đủ bằng chứng khác (thấy ${matchRows}/${MIN_MATCH_ROWS_NO_BRAND} dòng "giờ:phút ... vs", ${hasRecentDate ? 'có' : 'KHÔNG thấy'} ngày hôm nay/ngày mai)` };
  }
  if (res.status < 400 && (keywordHit || brandHit || structStrong || contentProof)) {
    const reason = keywordHit ? 'nội dung trang đích đúng nguồn'
      : brandHit ? 'tên miền mới chứa tên nguồn'
      : structStrong ? 'đủ cấu trúc trang thật'
      : 'nội dung có lịch thi đấu thật (đủ dòng "giờ:phút ... vs" và có ngày hôm nay/ngày mai)';
    return { moved: true, accepted: true, newUrl, reason };
  }
  if (cfBlocked && brandHit) return { moved: true, accepted: true, newUrl, reason: 'tên miền mới chứa tên nguồn (trang đích bị Cloudflare chặn nên không đọc được nội dung)' };
  return { moved: true, accepted: false, newUrl, reason: `trang đích không giống nguồn này (HTTP ${res.status})` };
}
