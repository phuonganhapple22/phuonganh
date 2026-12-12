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
    const body = res.status === 200 ? await res.text() : '';
    return { status: res.status, ok: body.includes('#EXTM3U'), body };
  } catch {
    return { status: 0, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * true = đoạn video đầu tiên là ảnh PNG (VLC báo "Failed to create demuxer", không phát được).
 * Chỉ đọc 8 byte đầu để nhận dạng. Lỗi mạng / không đọc được -> false (giữ link).
 */
async function hasPngSegment(url, body, headers, fetchImpl, depth = 0) {
  const first = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  if (!first) return false;
  const next = new URL(first, url).href;
  if (/#EXT-X-STREAM-INF/.test(body)) { // master playlist -> xem tiếp playlist con
    if (depth > 1) return false;
    const child = await request(next, headers, fetchImpl);
    return child.ok ? hasPngSegment(next, child.body, headers, fetchImpl, depth + 1) : false;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(next, { headers: { ...headers, Range: 'bytes=0-7' }, signal: ctrl.signal });
    if (res.status !== 200 && res.status !== 206) return false;
    const reader = res.body.getReader();
    const head = [];
    while (head.length < 4) {
      const { value, done } = await reader.read();
      if (done) break;
      head.push(...value.slice(0, 4 - head.length));
    }
    reader.cancel().catch(() => {});
    return head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  } catch {
    return false;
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
  let body = first.body || '';
  if (!first.ok && DEAD.has(first.status)) {
    const second = await request(url, { ...headers, Origin: new URL(referer).origin }, fetchImpl);
    status = second.status;
    body = second.body || '';
    verdict = second.ok ? 'needs-origin' : DEAD.has(second.status) ? 'dead' : 'unknown';
  }
  if (verdict === 'alive' || verdict === 'needs-origin') lastAliveAt = Date.now();
  let drop = verdict === 'dead' && Date.now() - lastAliveAt < TRUST_TTL_MS;
  if ((verdict === 'alive' || verdict === 'needs-origin') && await hasPngSegment(url, body, headers, fetchImpl)) {
    verdict = 'png-segment';
    drop = true;
  }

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
