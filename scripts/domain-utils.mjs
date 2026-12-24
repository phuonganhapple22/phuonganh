// Hàm/hằng số dùng chung cho các script kiểm tra domain (check-domains.mjs, resolve-redirects.mjs).

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Trang đỗ tên miền / rao bán / hết hạn -> coi như CHẾT dù trả HTTP 200.
export const PARKED_RE =
  /(domain (is )?for sale|buy this domain|this domain (may be|is) (for sale|parked|available)|domain (name )?(has )?expired|parked (free|domain)|sedo\.com\/search|dan\.com\/buy|afternic|parkingcrew|hugedomains|bodis\.com|tên miền (này )?(đã )?hết hạn|domain registration|renew your domain)/i;
export const CF_CHALLENGE_RE = /(just a moment|attention required|cf-browser-verification|challenge-platform|enable javascript and cookies)/i;

export const stripSlash = (u) => String(u || '').trim().replace(/\/+$/, '');
export const normHost = (h) => String(h || '').toLowerCase().replace(/^www\./, '');

// Tên nguồn phải nằm trong TÊN MIỀN CHÍNH (xoilac365xk.co: đạt; lawupdates.com, xoilac.lawupdates.com: loại).
// Nguồn không khai báo brand thì không áp dụng.
export function hostHasBrand(host, brand) {
  if (!brand) return true;
  const h = normHost(host);
  const parts = h.split('.').filter(Boolean);
  const tldParts = /\.(com|net|org|info|biz|edu|gov|co)\.[a-z]{2}$/.test(h) ? 2 : 1;
  return String(parts[parts.length - tldParts - 1] || '').includes(brand);
}

export function hostOf(url) {
  try { return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname; } catch { return ''; }
}
export function originOf(url) {
  try { return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).origin; } catch { return ''; }
}

// FIX (08/10/2026 — khandai2.com là trang quảng cáo cá cược "Khandai2 – Cá Cược Trực Tuyến Uy Tín", không phải
// trang xem bóng đá nhưng lại có chữ "khandai" + nhắc "bóng đá/kèo" nên bị nhận nhầm là Khán Đài).
// FIX (08/10/2026, lần 2 — giovang.rent là trang XEM BÓNG ĐÁ thật bị báo nhầm là nhà cái): trang xem bóng đá
// cũng hay có quảng cáo nhà cái / chữ "kèo", "nạp tiền" nên KHÔNG thể chỉ đếm từ khoá cá cược. Quyết định dựa trên
// so sánh với từ khoá XEM TRỰC TIẾP: trang xem bóng đá thật nhắc "trực tiếp / xem bóng đá / lịch thi đấu / BLV"
// RẤT nhiều lần, trang quảng cáo nhà cái thì gần như không. Chỉ coi là trang cá cược khi:
//   - tiêu đề KHÔNG có "trực tiếp/xem bóng đá", VÀ
//   - (tiêu đề có từ khoá cá cược rõ ràng, hoặc nội dung có từ 4 từ khoá cá cược khác nhau trở lên), VÀ
//   - từ khoá xem trực tiếp xuất hiện ít (<= 3 lần trong toàn bộ chữ hiển thị).
const GAMBLING_TERMS = [
  'cá cược', 'ca cuoc', 'nhà cái', 'nha cai', 'casino', 'nổ hũ', 'no hu', 'bắn cá', 'ban ca', 'đá gà', 'da ga',
  'lô đề', 'lo de', 'xổ số', 'xo so', 'slots', 'tài xỉu', 'tai xiu', 'baccarat', 'nạp tiền', 'nap tien',
  'rút tiền', 'rut tien', 'khuyến mãi', 'khuyen mai', 'đăng ký tài khoản', 'dang ky tai khoan', 'hoàn trả'
];
const GAMBLING_TITLE_RE = /(cá cược|ca cuoc|nhà cái|nha cai|casino|nổ hũ|đá gà|lô đề|\bslots?\b)/i;
export const STREAM_TERMS_RE = /(trực tiếp|truc tiep|xem bóng|xem bong|lịch thi đấu|lich thi dau|bình luận viên|\bblv\b|livestream|live stream|link xem|kênh xem)/gi;
const STREAM_TITLE_RE = /(trực tiếp|truc tiep|xem bóng|xem bong|livestream|live stream)/i;

/** Số từ khoá xem-trực-tiếp trong 1 đoạn chữ. */
export function countStreamTerms(text) {
  return (String(text || '').match(STREAM_TERMS_RE) || []).length;
}

export function looksLikeGamblingPage(html) {
  const body = String(html || '');
  const title = (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  if (STREAM_TITLE_RE.test(title)) return false; // tiêu đề nói về xem trực tiếp -> trang thể thao
  const text = body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').toLowerCase();
  const streamMentions = countStreamTerms(text);
  if (streamMentions > 3) return false; // nhắc xem trực tiếp nhiều lần -> trang xem bóng đá (quảng cáo nhà cái chỉ là phụ)
  let hits = 0;
  for (const t of GAMBLING_TERMS) if (text.includes(t)) hits += 1;
  if (GAMBLING_TITLE_RE.test(title)) return hits >= 2; // tiêu đề cá cược NHƯNG nội dung cũng phải có >= 2 từ khoá cá cược
  return hits >= 4;
}

// FIX (24/10/2026): tên miền đích KHÔNG được tin khi domain cũ chuyển hướng tới đó (mạng xã hội, rút gọn link, trang
// dựng sẵn/blog miễn phí, nhà bán tên miền, IP trần) — domain nguồn thật luôn là tên miền riêng. Dùng cho cả
// check-domains.mjs (tự ghi biến) lẫn resolve-redirects.mjs (theo redirect lúc chạy).
export const UNTRUSTED_REDIRECT_HOSTS = [
  'google.com', 'google.com.vn', 'bing.com', 'yahoo.com', 'facebook.com', 'fb.com', 'fb.me', 'fb.watch', 'instagram.com', 'youtube.com', 'youtu.be',
  'tiktok.com', 'twitter.com', 'x.com', 't.me', 'telegram.me', 'telegram.org', 'zalo.me', 'zaloapp.com', 'bit.ly', 'tinyurl.com', 'cutt.ly',
  'rebrand.ly', 'is.gd', 't.co', 'linktr.ee', 'lnk.bio', 'shopee.vn', 'lazada.vn', 'tiki.vn', 'wikipedia.org', 'github.io', 'github.com',
  'blogspot.com', 'wordpress.com', 'wixsite.com', 'weebly.com', 'carrd.co', 'godaddy.com', 'namecheap.com', 'sedo.com', 'hugedomains.com',
  'dan.com', 'afternic.com', 'parkingcrew.net', 'bodis.com'
];
export function isUntrustedRedirectHost(host) {
  const h = normHost(host);
  if (!h || h === 'localhost' || !h.includes('.')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return true; // IP trần
  return UNTRUSTED_REDIRECT_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
}

// THÊM (24/12/2026 — domain đích chuyển hướng tới KHÔNG chứa tên nguồn trong tên miền (vd xoilac ->
// euroclimaplus.org) từng bị loại NGAY dù đó có thể là domain thật: trang chỉ đổi hẳn sang tên miền
// không liên quan vẫn xảy ra, không chỉ domain giả). Hai hàm dưới đây CÀO NỘI DUNG trang để tìm bằng
// chứng đó THẬT SỰ có LỊCH THI ĐẤU đang diễn ra (không phải chỉ nhắc tên/từ khoá — trang nhái tĩnh khó
// giả được lịch cập nhật đúng ngày hiện tại liên tục):
//   - countMatchRows(): đếm số chỗ có "giờ:phút" đứng gần chữ "vs" (dấu hiệu 1 dòng lịch trận thật,
//     kiểu "19:30 ... Việt Nam vs Thái Lan" hoặc "Việt Nam vs Thái Lan ... 19:30").
//   - hasTodayOrTomorrowDate(): trang có nhắc ngày HÔM NAY hoặc NGÀY MAI (giờ Việt Nam, dạng DD/MM,
//     DD-MM, DD.MM) hay không — lịch thi đấu THẬT luôn có trận hôm nay/ngày mai, trang tĩnh/demo thường
//     không (hoặc ngày cũ/ngày giả).
// Dùng làm bằng chứng THAY THẾ khi domain không chứa tên nguồn và nguồn không khai báo `structure`
// riêng — xem verifyRedirectTarget() trong check-domains.mjs.
export function countMatchRows(text) {
  const t = String(text || '');
  const timeThenVs = t.match(/\d{1,2}:\d{2}\s*[^<>\n]{0,50}?\bvs\b/gi) || [];
  const vsThenTime = t.match(/\bvs\b\s*[^<>\n]{0,50}?\d{1,2}:\d{2}/gi) || [];
  // Lấy max thay vì cộng dồn để không đếm trùng 1 dòng theo cả 2 hướng quét (ước lượng đơn giản, đủ dùng để so ngưỡng).
  return Math.max(timeThenVs.length, vsThenTime.length);
}

// Kiểm tra cấu trúc trang thật của nguồn (vd Xôi Lạc): `structureOk(lower)` (hàm) hoặc `structure` (mảng
// chuỗi phải có đủ). Tách ra đây (từ check-domains.mjs) để resolve-redirects.mjs cũng dùng được — xem
// FIX (24/12/2026) ở trên: cả 2 nơi theo dõi redirect (quét định kỳ VÀ theo redirect lúc chạy playlist)
// đều cần cùng 1 cách xét domain đích không chứa tên nguồn.
export const hasStructure = (e) => typeof e?.structureOk === 'function' || Array.isArray(e?.structure);
export const structureLabelOf = (e) => e.structureLabel || (Array.isArray(e.structure) ? e.structure.join(', ') : '');
export const structureCheck = (e, lower) => (typeof e.structureOk === 'function' ? !!e.structureOk(lower) : e.structure.every((k) => lower.includes(String(k).toLowerCase())));

export function hasTodayOrTomorrowDate(text) {
  const t = String(text || '');
  if (!t) return false;
  const two = (n) => String(n).padStart(2, '0');
  const pairsFor = (d) => {
    const dd = two(d.getUTCDate());
    const mm = two(d.getUTCMonth() + 1);
    return [`${dd}/${mm}`, `${dd}-${mm}`, `${dd}.${mm}`];
  };
  const vnNow = new Date(Date.now() + 7 * 3600 * 1000); // giờ Việt Nam (UTC+7)
  const vnTomorrow = new Date(vnNow.getTime() + 24 * 3600 * 1000);
  const candidates = [...pairsFor(vnNow), ...pairsFor(vnTomorrow)];
  return candidates.some((d) => t.includes(d));
}
