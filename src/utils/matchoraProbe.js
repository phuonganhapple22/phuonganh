// Kiểm tra link bóng đá matchora (Khán Đài + Ném Biên) lúc tạo playlist, loại link hỏng.
// Dò bằng ĐÚNG header mà VLC gửi được (Referer + User-Agent, KHÔNG có Origin).
//   'alive'        : 200 + #EXTM3U với header của VLC
//   'needs-origin' : chỉ được khi thêm Origin -> VLC không phát được, app gửi được Origin thì có thể được (GIỮ)
//   'dead'         : 401/403/404/410 cả khi có Origin
//   'unknown'      : timeout / lỗi mạng / 5xx / nội dung lạ (GIỮ)
// CHỐT AN TOÀN: chỉ bỏ link 'dead' khi trong 3 giờ qua đã có link matchora khác trả m3u8 từ chính máy này
// (nếu worker chặn IP máy chủ CI thì mọi link đều 403 -> không bỏ gì, tránh mất sạch bóng đá).
// Không import gì để chạy thử trực tiếp bằng node.
const TRUST_TTL_MS = 3 * 60 * 60 * 1000;
const TIMEOUT_MS = 5000;
const DEAD = new Set([401, 403, 404, 410]);
let lastAliveAt = 0;
const logged = new Set();

export function isMatchoraUrl(url) {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)newpee\.workers\.dev$/i.test(host) || /(^|\.)matchora\.[a-z]+$/i.test(host);
  } catch {
    return false;
  }
}

/** Mốc thời gian (giây) nằm trong token ?t=base64("id|mốc|...").chữ_ký ; null nếu không đọc được. */
export function tokenTimestamp(url) {
  try {
    const part = new URL(url).searchParams.get('t').split('.')[0];
    const n = Number(atob(part.replace(/-/g, '+').replace(/_/g, '/')).split('|')[1]);
    return n > 1e9 ? n : null;
  } catch {
    return null;
  }
}

async function request(url, headers, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: ctrl.signal });
    const body = res.status === 200 ? (await res.text()).slice(0, 400) : '';
    return { status: res.status, ok: body.includes('#EXTM3U') };
  } catch {
    return { status: 0, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/** true = nên bỏ link này khỏi playlist. */
export async function isBrokenMatchoraLink(url, { referer, userAgent, fetchImpl = fetch } = {}) {
  if (!isMatchoraUrl(url)) return false;
  const headers = { 'User-Agent': userAgent, Referer: referer, Accept: '*/*' };
  const first = await request(url, headers, fetchImpl);
  let verdict = first.ok ? 'alive' : 'unknown';
  let status = first.status;
  if (!first.ok && DEAD.has(first.status)) {
    const second = await request(url, { ...headers, Origin: new URL(referer).origin }, fetchImpl);
    status = second.status;
    verdict = second.ok ? 'needs-origin' : DEAD.has(second.status) ? 'dead' : 'unknown';
  }
  if (verdict === 'alive' || verdict === 'needs-origin') lastAliveAt = Date.now();
  const drop = verdict === 'dead' && Date.now() - lastAliveAt < TRUST_TTL_MS;

  // Log chẩn đoán: mỗi link+kết quả 1 lần. "mốc token - giờ hiện tại" cho biết token sống bao lâu.
  const ts = tokenTimestamp(url);
  const key = `${url}|${verdict}|${drop}`;
  if (!logged.has(key)) {
    if (logged.size > 2000) logged.clear();
    logged.add(key);
    const id = url.match(/\/hls\/([^/]+)\//)?.[1] || '?';
    console.log(`[matchora] trận ${id}: ${verdict} (HTTP ${status})${drop ? ' -> BỎ khỏi playlist' : ' -> giữ'}`
      + (ts ? `, mốc token - giờ hiện tại = ${ts - Math.floor(Date.now() / 1000)}s` : ''));
  }
  return drop;
}
