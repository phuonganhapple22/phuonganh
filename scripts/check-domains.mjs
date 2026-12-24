#!/usr/bin/env node
// Quét xem domain của từng nguồn còn sống không. Domain nào chết/đã chuyển
// hướng -> tự tìm domain mới, kiểm tra kỹ, rồi GHI VÀO biến GitHub SOURCE_DOMAINS
// (MỘT biến chứa domain của tất cả nguồn — xem scripts/source-domains.mjs) để
// workflow "Generate Playlists" dùng ngay lần chạy sau.
//
// Chạy tay:  tab Actions -> "Check Domains" -> Run workflow
// Không cần cài thư viện (Node >= 18, dùng fetch/dns có sẵn).
//
// Biến môi trường:
//   AUTO_FIX            1/true (mặc định) = ghi biến khi tìm được domain mới; 0/false = chỉ quét
//   SOURCES             "all" (mặc định) hoặc danh sách key cách nhau dấu phẩy, vd "giovang,saoke"
//   EXTRA_CANDIDATES    domain bạn BIẾT là mới (cách nhau dấu phẩy) — thử đầu tiên cho mọi nguồn chết
//   DISCOVER_BUDGET_MS  thời gian tối đa tìm domain mới cho MỖI nguồn, mặc định 150000 (150 giây)
//   EXTRA_TLDS          đuôi tên miền muốn thử thêm, vd "lat,wiki,bz" (thử đầu tiên, trước danh sách có sẵn)
//   <BIẾN>_CANDIDATES   ứng viên riêng cho 1 nguồn, vd GIOVANG_DOMAIN_CANDIDATES=giovang.cv,giovang.tv
//   PINNED_SOURCES      nguồn GHIM, không bao giờ tự đổi domain (vd "giovang,saoke"); hoặc thêm "# pin" cuối dòng trong SOURCE_DOMAINS
//   CHECK_CONCURRENCY   số nguồn quét SONG SONG, mặc định 3 (trước đây quét tuần tự từng nguồn)
//   CONFIRM_MOVE_DELAY_MS  domain cũ CHUYỂN HƯỚNG: gọi lại domain đích 2 lần cách nhau khoảng này (mặc định 5000) trước khi tin để tự ghi biến
//   CONFIRM_DOWN_DELAY_MS  nguồn báo CHẾT sẽ được kiểm tra lại sau khoảng này (mặc định 15000) để loại lỗi thoáng qua rồi mới đi tìm domain mới
//   GH_VARIABLES_TOKEN  PAT có quyền ghi Variables của repo (GITHUB_TOKEN mặc định KHÔNG ghi được biến)
//   GITHUB_REPOSITORY   owner/repo (GitHub Actions tự có)

import fs from 'node:fs';
import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import { SOURCES, parseSourceDomains, updateSourceDomainsText, parsePinnedKeys } from './source-domains.mjs';
import { UA, PARKED_RE, CF_CHALLENGE_RE, stripSlash, normHost, hostOf, originOf, looksLikeGamblingPage, isUntrustedRedirectHost, hostHasBrand, countMatchRows, hasTodayOrTomorrowDate } from './domain-utils.mjs';

export { hostOf, originOf };

export { SOURCES };

// Đuôi tên miền thử khi đổi đuôi (giữ tên). Xếp theo mức phổ biến của trang xem bóng đá/IPTV Việt Nam: các đuôi
// đứng trước được thử trước. Thêm đuôi riêng bằng ô extra_tlds của workflow (hoặc env EXTRA_TLDS).
export const TLDS = [
  'com', 'net', 'tv', 'live', 'link', 'cc', 'xyz', 'top', 'vip', 'me', 'site', 'online', 'club', 'pro', 'info', 'app',
  'blog', 'city', 'one', 'cv', 'co', 'io', 'fun', 'win', 'bet', 'org', 'digital',
  'asia', 'vn', 'com.vn', 'net.vn', 'store', 'today', 'news', 'sport', 'sports', 'football', 'cam', 'lol', 'wiki',
  'life', 'world', 'pw', 'ws', 'is', 'to', 'in', 'gg', 'ai', 'dev', 'page', 'shop', 'space', 'website', 'tech',
  'work', 'zone', 'run', 'studio', 'media', 'network', 'press', 'social', 'plus', 'mobi', 'biz', 'name', 'buzz',
  'click', 'cyou', 'icu', 'sbs', 'rest', 'bar', 'best', 'group', 'team', 'fan', 'wtf', 'ink', 'stream', 'watch',
  'video', 'tube', 'moe', 'ooo', 'pics', 'red', 'blue', 'gold', 'casa', 'center', 'chat', 'fyi', 'guru', 'host',
  'agency', 'art', 'company', 'email', 'bio', 'cloud', 'codes', 'eu', 'us', 'uk', 'de', 'fr', 'ru', 'jp', 'kr', 'th',
  'id', 'tw', 'hk', 'sg', 'my', 'ph'
];
const COMBO_TLDS = ['com', 'net', 'tv', 'live', 'link', 'cc', 'me', 'vip', 'xyz', 'pro', 'top', 'site', 'online', 'club'];
// Hậu tố hay gặp khi nguồn đổi tên nhẹ: giovang -> giovangtv / giovanglive / giovang2 ...
const AFFIXES = ['tv', 'live', 'vip', 'hd', 'vn', 'plus', 'online', '1', '2', '3'];
const AFFIX_TLDS = ['com', 'net', 'tv', 'live', 'link', 'cc', 'xyz', 'vip', 'top', 'me', 'site', 'online', 'club'];
// Đuôi 2 tầng cần tách đúng (phalang.com.vn -> nhãn "phalang", đuôi "com.vn").
const MULTI_TLDS = ['com.vn', 'net.vn', 'org.vn', 'info.vn', 'biz.vn', 'edu.vn', 'gov.vn', 'co.uk', 'com.au', 'co.jp', 'co.kr', 'com.sg', 'com.my', 'com.hk', 'com.tw', 'co.th', 'co.id', 'com.br', 'co.in'];
const MAX_VARIANTS = 420;

// Trang thể thao thật có hàng loạt từ khoá này; trang lạ nhiều chữ mà không có -> không phải nguồn bóng đá.
const SPORTS_RE = /(trực tiếp|truc tiep|bóng đá|bong da|xem bóng|lịch thi đấu|lich thi dau|kèo|bình luận viên|\bblv\b|livestream|live stream|football|soccer|sports?|đá bóng|vòng đấu|giải đấu|ngoại hạng|premier league|champions league|v-league|match)/i;
function visibleText(html) {
  return String(html || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ').trim();
}

export function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Kiểm tra cấu trúc trang thật của nguồn: `structureOk(lowerBody)` (hàm) hoặc `structure` (mảng chuỗi phải có đủ).
const hasStructure = (e) => typeof e?.structureOk === 'function' || Array.isArray(e?.structure);
const structureLabelOf = (e) => e.structureLabel || (Array.isArray(e.structure) ? e.structure.join(', ') : '');
const structureCheck = (e, lower) => (typeof e.structureOk === 'function' ? !!e.structureOk(lower) : e.structure.every((k) => lower.includes(String(k).toLowerCase())));
const SOURCE_DOMAINS_VAR = 'SOURCE_DOMAINS';

// --------------------------- tạo ứng viên domain ---------------------------
export function splitHost(host) {
  const h = String(host || '').toLowerCase();
  const multi = MULTI_TLDS.find((m) => h.endsWith(`.${m}`));
  if (multi) return { labels: h.slice(0, -(multi.length + 1)).split('.').filter(Boolean), tld: multi };
  const parts = h.split('.').filter(Boolean);
  return { labels: parts.slice(0, -1), tld: parts[parts.length - 1] || '' };
}

export function generateVariants(host, { brand = '', extraTlds = [] } = {}) {
  const { labels, tld } = splitHost(host);
  if (!labels.length || !tld) return [];
  const own = `${labels.join('.')}.${tld}`;
  const out = [];
  const add = (ls, t) => out.push(`${ls.join('.')}.${t}`);
  const tlds = [...new Set([...extraTlds.map((t) => String(t).trim().toLowerCase().replace(/^\./, '')).filter(Boolean), ...TLDS])];

  // Các nguồn hay xoay SỐ trong tên (khandai3 -> khandai4, lau05 -> lau06, saoketv40 -> saoketv41).
  const digitVariants = (label) => {
    const m = label.match(/^(.*?)(\d+)(\D*)$/);
    if (!m) return [];
    const [, pre, num, post] = m;
    const keepWidth = num.length > 1 && num[0] === '0';
    const n = parseInt(num, 10);
    const vals = [];
    for (const d of [1, -1, 2, -2, 3, -3, 4, 5, 10, -10]) {
      const v = n + d;
      if (v < 0) continue;
      vals.push(`${pre}${keepWidth ? String(v).padStart(num.length, '0') : String(v)}${post}`);
    }
    return vals;
  };

  const digitSets = [];
  labels.forEach((label, i) => {
    for (const v of digitVariants(label)) {
      const ls = [...labels]; ls[i] = v;
      digitSets.push(ls);
    }
  });
  if (!digitSets.length) {
    // không có số nào trong tên: thử gắn số vào nhãn domain chính
    const i = labels.length - 1;
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 24, 25, 26]) { const ls = [...labels]; ls[i] = `${labels[i]}${n}`; digitSets.push(ls); }
  }
  for (const ls of digitSets) add(ls, tld);                                              // 1) đổi số, giữ đuôi
  for (const t of tlds) if (t !== tld) add(labels, t);                                   // 2) đổi đuôi, giữ tên
  for (const ls of digitSets.slice(0, 4)) for (const t of COMBO_TLDS) if (t !== tld) add(ls, t); // 3) cả hai
  // 4) ghép tên nguồn với hậu tố (tv/live/vip/...) trên các đuôi phổ biến
  const root = String(brand || '').toLowerCase() || labels[labels.length - 1].replace(/\d+/g, '');
  if (root) {
    for (const t of [tld, ...AFFIX_TLDS]) for (const a of AFFIXES) add([`${root}${a}`], t);
  }

  return [...new Set(out)].filter((h) => h !== own).slice(0, MAX_VARIANTS);
}

/**
 * Sinh domain kiểu "<prefix> + n chữ cái" (vd xoilacx + br -> xoilacxbr.tv) cho nguồn hay ĐỔI CHỮ CÁI trong tên
 * (Xôi Lạc: xoilacxc -> xoilacxcw -> xoilacxyc -> xoilacxbn -> xoilacxbr). Đuôi đứng ngoài cùng để đuôi phổ biến
 * (đầu mảng tlds) được thử trước.
 */
export function generateLetterVariants({ prefixes = [], minLen = 1, maxLen = 2, tlds = [] } = {}) {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const combos = (n) => {
    let acc = [''];
    for (let i = 0; i < n; i++) {
      const next = [];
      for (const a of acc) for (const c of letters) next.push(a + c);
      acc = next;
    }
    return acc;
  };
  const out = [];
  for (let n = Math.max(1, minLen); n <= maxLen; n++) {
    const cs = combos(n);
    for (const t of tlds) for (const p of prefixes) for (const c of cs) out.push(`${p}${c}.${t}`);
  }
  return out;
}

// ------------------------------- thăm dò HTTP -------------------------------
export function createProber({ fetchImpl = globalThis.fetch, lookupImpl = (h) => dns.lookup(h), sleep = defaultSleep, timeoutMs = 12000, retryDelayMs = 4000 } = {}) {
  async function httpProbe(url) {
    try {
      const res = await fetchImpl(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'vi,en;q=0.8' }
      });
      let body = '';
      try { body = String(await res.text()).slice(0, 800000); } catch { /* bỏ qua */ }
      const h = (n) => (res.headers && typeof res.headers.get === 'function' ? res.headers.get(n) || '' : '');
      return { ok: true, status: res.status, finalUrl: res.url || url, body, server: h('server'), cfRay: h('cf-ray'), cfMitigated: h('cf-mitigated') };
    } catch (err) {
      const code = err?.cause?.code || err?.code || (err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'ETIMEDOUT' : 'UNKNOWN');
      return { ok: false, code: String(code), message: String(err?.message || err) };
    }
  }

  // Lỗi mạng/5xx/timeout có thể chỉ thoáng qua -> thử lại 1 lần trước khi kết luận.
  async function probeWithRetry(url) {
    let r = await httpProbe(url);
    const transient = (x) => !x.ok || (x.status >= 500 && x.status < 600);
    if (transient(r)) {
      await sleep(retryDelayMs);
      r = await httpProbe(url);
    }
    return r;
  }

  function classify(r, entry, currentHost) {
    if (!r.ok) return { state: 'down', reason: r.code };
    const body = r.body || '';
    const lower = body.toLowerCase();
    const cf = (r.cfRay || /cloudflare/i.test(r.server) || r.cfMitigated) && true;
    const challenge = CF_CHALLENGE_RE.test(body) || /challenge/i.test(r.cfMitigated || '');
    if ([401, 403, 429, 503].includes(r.status) && (cf || challenge)) {
      return { state: 'blocked', reason: `HTTP ${r.status} (Cloudflare/WAF chặn IP máy chủ — không kết luận được)` };
    }
    if (r.status >= 200 && r.status < 400) {
      if (PARKED_RE.test(body)) return { state: 'down', reason: 'trang đỗ tên miền / rao bán / hết hạn' };
      if (entry.role !== 'site') return { state: 'alive', reason: `HTTP ${r.status}` };
      // FIX (08/10/2026): trang nhà cái/casino mạo danh tên nguồn (vd khandai2.com) -> không phải nguồn thật.
      if (looksLikeGamblingPage(body)) return { state: 'suspect', reason: 'trang cá cược/nhà cái, không phải trang xem bóng đá (domain mạo danh hoặc bị đổi chủ)' };
      const hit = (entry.keywords || []).some((k) => lower.includes(k.toLowerCase()));
      const finalHost = hostOf(r.finalUrl);
      const moved = finalHost && normHost(finalHost) !== normHost(currentHost);
      // Trang có NHIỀU chữ mà không chứa bất kỳ từ khoá thể thao nào (trực tiếp, bóng đá, kèo, ...) thì chắc chắn
      // không phải trang xem bóng đá dù có nhắc tên nguồn (vd domain bị người khác mua lại). SPA rỗng thì bỏ qua kiểm tra này.
      const text = visibleText(body);
      const notSports = text.length > 3000 && !SPORTS_RE.test(text);
      if (moved) {
        if (!hit) return { state: 'suspect', reason: `chuyển hướng sang ${originOf(r.finalUrl)} nhưng nội dung không giống nguồn` };
        if (notSports) return { state: 'suspect', reason: `chuyển hướng sang ${originOf(r.finalUrl)} nhưng đó không phải trang thể thao` };
        return { state: 'moved', reason: `chuyển hướng sang ${originOf(r.finalUrl)}`, newOrigin: originOf(r.finalUrl) };
      }
      if (!hit) return { state: 'suspect', reason: `HTTP ${r.status} nhưng nội dung không thấy tên nguồn (trang bị đổi nội dung?)` };
      if (notSports) return { state: 'suspect', reason: `HTTP ${r.status} nhưng nội dung không phải trang thể thao (domain bị đổi chủ?)` };
      return { state: 'alive', reason: `HTTP ${r.status}` };
    }
    if (r.status >= 500) return { state: 'degraded', reason: `HTTP ${r.status} (lỗi máy chủ — có thể tạm thời)` };
    if (entry.role !== 'site') return { state: 'alive', reason: `HTTP ${r.status} (có phản hồi)` };
    if (r.status === 404 || r.status === 410) {
      const hit = (entry.keywords || []).some((k) => lower.includes(k.toLowerCase()));
      return hit ? { state: 'alive', reason: `HTTP ${r.status}` } : { state: 'down', reason: `HTTP ${r.status} ở trang chủ` };
    }
    return { state: 'blocked', reason: `HTTP ${r.status} (không kết luận được)` };
  }

  // retry:false dùng cho ứng viên sinh tự động (hàng trăm domain) để không tốn thêm thời gian chờ thử lại.
  async function check(entry, url, { retry = true } = {}) {
    const r = retry ? await probeWithRetry(url) : await httpProbe(url);
    // structOk: trang có đủ dấu hiệu cấu trúc của nguồn thật (entry.structure) hay không — chỉ dùng để chọn ỨNG VIÊN mới
    // trong discover(); KHÔNG ảnh hưởng việc kết luận domain đang chạy sống/chết.
    const lowerBody = r.ok ? String(r.body || '').toLowerCase() : '';
    const structOk = r.ok && hasStructure(entry) ? structureCheck(entry, lowerBody) : undefined;
    // matchRows/hasRecentDate (THÊM 24/12/2026): bằng chứng NỘI DUNG có lịch thi đấu THẬT (giờ+"vs" + ngày
    // hôm nay/ngày mai) — dùng khi domain đích không chứa tên nguồn và nguồn không khai báo `structure`
    // riêng, xem verifyRedirectTarget().
    const matchRows = r.ok ? countMatchRows(r.body) : 0;
    const hasRecentDate = r.ok ? hasTodayOrTomorrowDate(r.body) : false;
    return { ...classify(r, entry, hostOf(url)), status: r.ok ? r.status : null, finalUrl: r.ok ? r.finalUrl : null, title: r.ok ? extractTitle(r.body) : '', structOk, matchRows, hasRecentDate };
  }

  async function resolvesDns(host) {
    try {
      await Promise.race([lookupImpl(host), new Promise((_, rej) => setTimeout(() => rej(new Error('dns-timeout')), 4000))]);
      return true;
    } catch { return false; }
  }

  return { httpProbe, probeWithRetry, classify, check, resolvesDns };
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

const splitList = (s) => String(s || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);

// ---------------- xác minh domain đích khi domain cũ CHUYỂN HƯỚNG ----------------
// FIX (24/10/2026): trước đây trạng thái "moved" chỉ cần 1 lần gọi thấy từ khoá nguồn là TỰ GHI biến. Giờ phải qua đủ:
//   1) https, không phải IP trần, không thuộc danh sách host không tin cậy (mạng xã hội, rút gọn link, blog miễn phí, nhà bán tên miền);
//   2) tên miền đích phân giải DNS;
//   3) gọi LẠI domain đích độc lập (TLS hợp lệ vì fetch kiểm chứng chứng chỉ): 2xx, không đỗ tên miền, không trang cá cược,
//      có từ khoá nguồn + từ khoá thể thao, và nếu nguồn khai báo `structure` (Xôi Lạc) thì phải đủ cấu trúc trang thật;
//   4) đích không tiếp tục chuyển hướng sang host khác (không phải chuỗi redirect chưa ổn định);
//   5) bằng chứng MẠNH: tên miền đích chứa tên nguồn, HOẶC tiêu đề trang nhắc tên nguồn, HOẶC (xem FIX 24/12/2026 dưới)
//      nội dung có LỊCH THI ĐẤU THẬT;
//   6) gọi lại lần 2 sau vài giây (CONFIRM_MOVE_DELAY_MS, mặc định 5000) vẫn đạt y như lần 1 -> loại trang chập chờn.
// Bị Cloudflare chặn khi gọi lại thì KHÔNG kết luận được -> không tự ghi (chỉ báo cáo để bạn xem).
//
// FIX (24/12/2026 — "xoilac chuyển hướng sang euroclimaplus.org nhưng CHƯA đủ tin cậy vì tên miền đích
// không chứa tên nguồn"): trước đây domain đích KHÔNG chứa tên nguồn bị LOẠI NGAY, không xét gì thêm —
// kể cả khi đó là domain thật (nguồn đổi hẳn sang tên miền không liên quan, không chỉ domain giả mới làm
// vậy). Giờ KHÔNG loại ngay nữa mà CÀO NỘI DUNG trang xem có đủ 1 trong các bằng chứng mạnh:
//   a) tên miền chứa tên nguồn (như cũ), hoặc
//   b) nguồn có khai báo `structure` riêng (vd Xôi Lạc) và trang khớp ĐỦ cấu trúc đó — bằng chứng này vốn
//      đã mạnh (cấu trúc HTML/URL rất đặc thù, bản thân pattern của Xôi Lạc còn đòi hỏi đúng định dạng
//      ngày giờ trận đấu thật), nên không cần đòi thêm gì, hoặc
//   c) nguồn KHÔNG khai báo `structure` -> đòi NỘI DUNG có lịch thi đấu thật: đủ MIN_MATCH_ROWS_NO_BRAND
//      dòng "giờ:phút ... vs ..." trở lên VÀ có nhắc ngày hôm nay/ngày mai (giờ VN) — trang nhái/demo tĩnh
//      khó giả được 1 lịch luôn khớp đúng ngày hiện tại.
// Bằng chứng (b)/(c) vẫn phải qua đủ gọi lại lần 2 (delayMs) như trước; không hề làm yếu đi phần kiểm tra
// cho domain CÓ chứa tên nguồn.
const MIN_MATCH_ROWS_NO_BRAND = 3;
export async function verifyRedirectTarget(entry, targetUrl, prober, { sleep = defaultSleep, delayMs = 5000, minMatchRows = MIN_MATCH_ROWS_NO_BRAND } = {}) {
  const origin = originOf(targetUrl);
  const host = normHost(hostOf(origin));
  const fail = (reason) => ({ ok: false, reason });
  if (!origin || !/^https:\/\//i.test(origin)) return fail('địa chỉ đích không phải https');
  if (isUntrustedRedirectHost(host)) return fail(`tên miền đích (${host}) thuộc nhóm không tin cậy (mạng xã hội / rút gọn link / blog miễn phí / nhà bán tên miền / IP trần)`);
  if (!(await prober.resolvesDns(host))) return fail('tên miền đích không phân giải được DNS');
  // brandMissing: nguồn CÓ khai báo tên nguồn (brand) nhưng domain đích KHÔNG chứa — trường hợp cần bằng
  // chứng nội dung thay thế (b)/(c) ở trên. Nguồn không khai báo brand thì vẫn như cũ (dựa vào titleHit).
  const brandMissing = !!entry.brand && !hostHasBrand(host, entry.brand);
  const brandInHost = !!entry.brand && !brandMissing;
  const contentProofOk = (r) => r.matchRows >= minMatchRows && r.hasRecentDate;
  const evalProbe = (r) => {
    if (r.state === 'moved') return `đích lại chuyển hướng tiếp sang ${r.newOrigin} (chuỗi chuyển hướng chưa ổn định)`;
    if (r.state === 'blocked') return `đích bị Cloudflare/WAF chặn nên không xác minh được nội dung (${r.reason})`;
    if (r.state !== 'alive') return `đích không đạt: ${r.state} (${r.reason})`;
    const fin = normHost(hostOf(r.finalUrl));
    if (fin && fin !== host) return `đích chuyển sang ${fin} khi gọi lại`;
    if (hasStructure(entry) && r.structOk === false) return `thiếu cấu trúc trang ${entry.label} thật (${structureLabelOf(entry)}) — nghi trang nhái`;
    if (brandMissing && !hasStructure(entry) && !contentProofOk(r)) {
      return `tên miền không chứa tên nguồn "${entry.brand}" và nguồn này không có cấu trúc riêng để đối chiếu — cần nội dung có lịch thi đấu thật (thấy ${r.matchRows}/${minMatchRows} dòng "giờ:phút ... vs", ${r.hasRecentDate ? 'có' : 'KHÔNG thấy'} ngày hôm nay/ngày mai)`;
    }
    return '';
  };
  const first = await prober.check(entry, origin);
  let bad = evalProbe(first);
  if (bad) return fail(bad);
  const titleHit = (entry.keywords || []).some((k) => String(first.title || '').toLowerCase().includes(String(k).toLowerCase()));
  const structStrong = hasStructure(entry) && first.structOk === true;
  const contentProof = brandMissing && !hasStructure(entry) && contentProofOk(first);
  if (!brandInHost && !titleHit && !structStrong && !contentProof) {
    return fail('tên miền đích không chứa tên nguồn, tiêu đề trang cũng không nhắc tên nguồn, và chưa đủ bằng chứng khác (cấu trúc/lịch thi đấu) — bằng chứng yếu');
  }
  if (delayMs > 0) await sleep(delayMs);
  const second = await prober.check(entry, origin);
  bad = evalProbe(second);
  if (bad) return fail(`lần kiểm tra lại: ${bad}`);
  const evidence = [
    brandInHost ? 'tên miền chứa tên nguồn' : null,
    titleHit ? 'tiêu đề nhắc tên nguồn' : null,
    hasStructure(entry) ? 'đủ cấu trúc trang thật' : null,
    contentProof ? `nội dung có lịch thi đấu thật (${second.matchRows} dòng "giờ:phút ... vs", có ngày hôm nay/ngày mai)` : null
  ].filter(Boolean).join(', ');
  return { ok: true, url: origin, title: first.title || '', evidence };
}

// ------------------------- tìm domain thay thế -------------------------
// Thử theo nhóm ưu tiên, nhóm nào có kết quả HỢP LỆ thì dừng. Domain mới phải: phân giải được DNS,
// trả 2xx/3xx, KHÔNG phải trang đỗ tên miền, và nội dung có tên nguồn (chống domain bị người khác mua).
const LETTER_SHORT = 'đổi chữ cái trong tên (1-2 ký tự)';
const LETTER_LONG = 'đổi chữ cái trong tên (3 ký tự)';
export async function discover(entry, currentUrl, prober, { extra = [], previous = [], extraTlds = [], exclude = [], env = process.env } = {}) {
  const curHost = normHost(hostOf(currentUrl));
  const budgetRaw = Number(env.DISCOVER_BUDGET_MS);
  const budgetMs = Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : (entry.discoverBudgetMs || 150000); // mặc định 150 giây/nguồn (nguồn có letterSwap như Xôi Lạc: 240 giây)
  const deadline = Date.now() + budgetMs;
  const expired = () => Date.now() > deadline;
  const groups = [
    ['extra', extra],
    ['từng dùng trước đây', previous.filter((u) => hostHasBrand(hostOf(u), entry.brand))], // lịch sử có thể còn domain rác từng nhận nhầm // domain hay xoay vòng quay lại: thử các domain từng ghi trong lịch sử trước khi dò biến thể
    ['biến ứng viên', splitList(env[`${entry.envVar}_CANDIDATES`])],
    ['mirror đã biết', entry.candidates || []],
    // Nguồn đổi CHỮ CÁI trong tên (Xôi Lạc): thử trước các biến thể chung vì đây mới là quy luật thật của nó.
    ...(entry.letterSwap ? [[LETTER_SHORT, generateLetterVariants({ prefixes: entry.letterSwap.prefixes, minLen: 1, maxLen: 2, tlds: entry.letterSwap.tlds })]] : []),
    ['biến thể tên/đuôi', generateVariants(curHost, { brand: entry.brand, extraTlds })],
    // 3 chữ cái (~35 nghìn tên trên đuôi tv/io): nặng nhất nên để cuối, chỉ chạy khi các nhóm trên không ra kết quả.
    ...(entry.letterSwap ? [[LETTER_LONG, generateLetterVariants({ prefixes: entry.letterSwap.prefixes, minLen: 3, maxLen: 3, tlds: entry.letterSwap.longTlds || entry.letterSwap.tlds.slice(0, 2) })]] : [])
  ];
  const unverified = [];
  const rejected = []; // ứng viên có phản hồi nhưng bị LOẠI (trang cá cược, đỗ tên miền, nội dung lạ...) — để báo cáo
  let fallback = ''; // domain bị Cloudflare chặn bot NHƯNG phân giải DNS và tên miền chứa tên nguồn (dùng khi không còn cách nào khác)
  const seen = new Set([curHost, ...exclude.map((d) => normHost(hostOf(d))).filter(Boolean)]); // exclude: domain đã bị trang nhúng/API từ chối -> không chọn lại
  let tried = 0;
  let timedOut = false;
  for (const [via, list] of groups) {
    const hosts = [];
    for (const item of list) {
      const h = normHost(hostOf(item));
      if (h && !seen.has(h)) { seen.add(h); hosts.push(h); }
    }
    if (!hosts.length) continue;
    if (expired()) { timedOut = true; break; }
    const isSwap = via === LETTER_SHORT || via === LETTER_LONG;
    const many = via === 'biến thể tên/đuôi' || isSwap; // hàng trăm/nghìn ứng viên: không thử lại khi lỗi mạng
    let pool = hosts;
    if (isSwap) {
      // Đuôi nào có DNS "wildcard" (tên ngẫu nhiên cũng phân giải được) thì mọi ứng viên trên đuôi đó đều giả -> bỏ cả đuôi.
      const tldOf = (h) => h.split('.').slice(1).join('.');
      const wild = new Set();
      await Promise.all([...new Set(hosts.map(tldOf))].map(async (t) => {
        if (await prober.resolvesDns(`zq${Math.random().toString(36).slice(2, 10)}k.${t}`)) wild.add(t);
      }));
      if (wild.size) pool = hosts.filter((h) => !wild.has(tldOf(h)));
    }
    // Vài nghìn tên: giảm nhẹ song song để không vượt giới hạn truy vấn DNS của máy chạy (rớt truy vấn = bỏ sót domain).
    const dnsConcurrency = pool.length > 500 ? 24 : 16;
    const resolvable = (await mapPool(pool, dnsConcurrency, async (h) => (expired() ? null : (await prober.resolvesDns(h)) ? h : null))).filter(Boolean);
    const results = await mapPool(resolvable, 6, async (h) => {
      if (expired()) { timedOut = true; return { host: h, state: 'skipped' }; }
      tried += 1;
      const res = await prober.check(entry, `https://${h}`, { retry: !many });
      return { host: h, ...res };
    });
    // Ứng viên mới (trừ domain bạn tự nhập ở extra_candidates) phải có đủ cấu trúc trang của nguồn thật nếu nguồn khai báo `structure`.
    const needStruct = via !== 'extra' && hasStructure(entry);
    for (const r of results) {
      if (needStruct && (r.state === 'alive' || r.state === 'moved') && r.structOk === false && rejected.length < 8) {
        rejected.push(`${r.host}${r.title ? ` ("${r.title.slice(0, 50)}")` : ''}: có chữ ${entry.label} nhưng thiếu cấu trúc trang thật (${structureLabelOf(entry)}) — nghi trang nhái`);
      }
      if (r.state === 'suspect' && rejected.length < 8) rejected.push(`${r.host}${r.title ? ` ("${r.title.slice(0, 50)}")` : ''}: ${r.reason}`);
      if (r.state !== 'blocked') continue;
      unverified.push(r.host);
      // Domain tự sinh kiểu đổi chữ cái (hàng chục nghìn tên) bị Cloudflare chặn thì quá dễ là trang nhái -> không dùng làm phương án dự phòng.
      if (!fallback && !isSwap && entry.brand && r.host.includes(entry.brand)) fallback = r.host;
    }
    // Ứng viên chuyển hướng sang domain không mang tên nguồn -> loại (trừ domain bạn tự nhập).
    const good = results.find((r) => (r.state === 'alive' || r.state === 'moved') && (!needStruct || r.structOk !== false)
      && (via === 'extra' || r.state !== 'moved' || hostHasBrand(hostOf(r.newOrigin), entry.brand)));
    if (good) {
      const url = good.state === 'moved' ? good.newOrigin : `https://${good.host}`;
      return { url, via, unverified, rejected, tried, timedOut, fallback };
    }
  }
  return { url: null, via: null, unverified, rejected, tried, timedOut, fallback };
}

// ------------------------- ghi GitHub Variables -------------------------
function ghContext({ token, repo }) {
  const base = `https://api.github.com/repos/${repo}/actions/variables`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'check-domains', 'Content-Type': 'application/json' };
  return { base, headers };
}
const snippet = async (r) => { try { return String(await r.text()).slice(0, 160); } catch { return ''; } };

/** Đọc 1 biến repo: { status: 'ok'|'missing'|'error', value?, reason? } */
export async function getRepoVariable(name, { token, repo, fetchImpl = globalThis.fetch }) {
  if (!token) return { status: 'error', reason: 'thiếu secret GH_VARIABLES_TOKEN' };
  if (!repo) return { status: 'error', reason: 'thiếu GITHUB_REPOSITORY' };
  const { base, headers } = ghContext({ token, repo });
  try {
    const r = await fetchImpl(`${base}/${encodeURIComponent(name)}`, { headers });
    if (r.status === 404) return { status: 'missing' };
    if (r.status !== 200) return { status: 'error', reason: `GET HTTP ${r.status} ${await snippet(r)} (token thiếu quyền Variables?)` };
    let value = '';
    try { value = String(JSON.parse(await r.text())?.value ?? ''); } catch { /* giữ rỗng */ }
    return { status: 'ok', value };
  } catch (err) {
    return { status: 'error', reason: `lỗi mạng: ${err.message}` };
  }
}

/** Ghi 1 biến repo (PATCH nếu đã có, POST nếu chưa). `exists` lấy từ getRepoVariable. */
export async function writeRepoVariable(name, value, exists, { token, repo, fetchImpl = globalThis.fetch }) {
  if (!token) return { applied: false, reason: 'thiếu secret GH_VARIABLES_TOKEN' };
  if (!repo) return { applied: false, reason: 'thiếu GITHUB_REPOSITORY' };
  const { base, headers } = ghContext({ token, repo });
  try {
    if (exists) {
      const r = await fetchImpl(`${base}/${encodeURIComponent(name)}`, { method: 'PATCH', headers, body: JSON.stringify({ name, value }) });
      return r.status === 204 ? { applied: true, mode: 'cập nhật' } : { applied: false, reason: `PATCH HTTP ${r.status} ${await snippet(r)}` };
    }
    const r = await fetchImpl(base, { method: 'POST', headers, body: JSON.stringify({ name, value }) });
    return r.status === 201 ? { applied: true, mode: 'tạo mới' } : { applied: false, reason: `POST HTTP ${r.status} ${await snippet(r)}` };
  } catch (err) {
    return { applied: false, reason: `lỗi mạng: ${err.message}` };
  }
}

export async function setRepoVariable(name, value, ctx) {
  const got = await getRepoVariable(name, ctx);
  if (got.status === 'error') return { applied: false, reason: got.reason };
  return writeRepoVariable(name, value, got.status === 'ok', ctx);
}

// ------------------------------- chạy chính -------------------------------
// Cùng thứ tự ưu tiên với scripts/expand-source-domains.mjs (nơi workflow chính dùng):
// dòng trong SOURCE_DOMAINS > biến riêng lẻ cũ > domain mặc định trong code.
export function currentUrlOf(entry, env = process.env) {
  const combined = parseSourceDomains(env[SOURCE_DOMAINS_VAR]).map[entry.envVar];
  return combined || stripSlash(env[entry.envVar]) || entry.defaultUrl;
}

// Nội dung khởi tạo cho biến SOURCE_DOMAINS khi biến đang trống: liệt kê ĐỦ domain hiện tại của mọi nguồn,
// để lúc bạn bấm sửa biến trên GitHub là thấy sẵn từng dòng, khỏi phải gõ lại.
export function seedSourceDomainsText(env = process.env) {
  const lines = [
    '# Mỗi dòng: tên=domain. Dòng bắt đầu bằng # là ghi chú. Xoá 1 dòng = nguồn đó dùng domain mặc định trong code.',
    '# Workflow "Check Domains" tự sửa dòng nào có domain chết; bạn cũng sửa tay được.'
  ];
  for (const e of SOURCES) {
    if (e.key === 'chuoichientv' && currentUrlOf(e, env) === e.defaultUrl) {
      lines.push(`# ${e.key}=${e.defaultUrl}   # tuỳ chọn: bỏ # sẽ ÉP cố định domain này (mặc định code tự dò liveNN.chuoichientv.me)`);
    } else lines.push(`${e.key}=${currentUrlOf(e, env)}`);
  }
  return lines.join('\n') + '\n';
}

export async function run({ env = process.env, prober = createProber(), fetchImpl = globalThis.fetch, log = console.log } = {}) {
  const autoFix = !/^(0|false|no|off)$/i.test(String(env.AUTO_FIX ?? '1').trim() || '1');
  const only = splitList(env.SOURCES).map((s) => s.toLowerCase());
  const filter = only.length && !only.includes('all') ? (e) => only.some((k) => e.key === k || e.key.startsWith(`${k}-`)) : () => true;
  const extra = splitList(env.EXTRA_CANDIDATES);
  const extraTlds = splitList(env.EXTRA_TLDS);
  // FIX (31/10/2026): FORCE_DISCOVER=<key,...> BẮT BUỘC dò domain mới dù domain hiện tại nhìn "sống" (domain cũ vẫn mở được trang chủ
  // nhưng trang nhúng/API từ chối -> Check Domains trước đây coi là sống nên không bao giờ đổi). EXCLUDE_DOMAINS=<d1,d2> = domain không được chọn.
  const forceKeys = new Set(splitList(env.FORCE_DISCOVER).map((k) => k.toLowerCase()));
  const excludeHosts = splitList(env.EXCLUDE_DOMAINS).map((d) => normHost(hostOf(d))).filter(Boolean);
  // BLOCKED_AUTO_SWITCH: nguồn bị Cloudflare/WAF chặn (403) có tự tìm domain thay thế ĐÃ XÁC MINH không?
  //   plain (mặc định) = chỉ nguồn gọi HTTP thuần (plainHttp: xoilac, gavang, gavang33) — nguồn khác có trình duyệt headless vượt Cloudflare
  //   nên 403 khi gọi thẳng không có nghĩa là hỏng; all = mọi nguồn; off = tắt.
  const blockedMode = String(env.BLOCKED_AUTO_SWITCH ?? 'plain').trim().toLowerCase() || 'plain';
  const token = env.GH_VARIABLES_TOKEN || '';
  const repo = env.GITHUB_REPOSITORY || '';

  const cache = new Map(); // cùng 1 URL chỉ quét 1 lần/lượt (lưu Promise để các nguồn chạy song song dùng chung)
  const changed = [];
  const confirmDelayRaw = Number(env.CONFIRM_DOWN_DELAY_MS);
  const confirmDelayMs = Number.isFinite(confirmDelayRaw) && confirmDelayRaw >= 0 && String(env.CONFIRM_DOWN_DELAY_MS ?? '').trim() !== '' ? confirmDelayRaw : 15000;
  // Khoảng chờ giữa 2 lần gọi lại domain đích khi domain cũ chuyển hướng (xem verifyRedirectTarget). Đặt 0 để tắt chờ (dùng khi test).
  const moveDelayRaw = Number(env.CONFIRM_MOVE_DELAY_MS);
  const moveDelayMs = Number.isFinite(moveDelayRaw) && moveDelayRaw >= 0 && String(env.CONFIRM_MOVE_DELAY_MS ?? '').trim() !== '' ? moveDelayRaw : 5000;
  // Số dòng "giờ:phút ... vs" tối thiểu coi là lịch thi đấu thật khi domain đích không chứa tên nguồn
  // (xem FIX 24/12/2026 trong verifyRedirectTarget). Mặc định 3, chỉnh bằng MIN_MATCH_ROWS_NO_BRAND.
  const minMatchRowsRaw = Number(env.MIN_MATCH_ROWS_NO_BRAND);
  const minMatchRows = Number.isFinite(minMatchRowsRaw) && minMatchRowsRaw > 0 ? minMatchRowsRaw : MIN_MATCH_ROWS_NO_BRAND;
  const concRaw = Number(env.CHECK_CONCURRENCY);
  const concurrency = Number.isFinite(concRaw) && concRaw >= 1 ? Math.floor(concRaw) : 3;

  // Domain từng dùng (lịch sử trong data/source-domains.json) — làm ứng viên "quay lại" cho nguồn đó, mới nhất trước.
  let prevSnapshot = null;
  try { prevSnapshot = JSON.parse(fs.readFileSync(`${env.SNAPSHOT_DIR || 'data'}/source-domains.json`, 'utf8')); } catch { /* chưa có */ }
  const previousFor = (key) => {
    const hist = Array.isArray(prevSnapshot?.history) ? prevSnapshot.history : [];
    const out = [];
    for (const h of [...hist].reverse()) {
      if (h?.source !== key) continue;
      for (const u of [h.to, h.from]) if (u && !out.includes(u)) out.push(u);
    }
    return out.slice(0, 12);
  };

  const pinnedKeys = parsePinnedKeys(env[SOURCE_DOMAINS_VAR], env.PINNED_SOURCES);

  const processEntry = async (entry) => {
    const cur = currentUrlOf(entry, env);
    const key = `${entry.role}|${cur}`;
    if (!cache.has(key)) cache.set(key, prober.check(entry, cur));
    let res = await cache.get(key);
    // Báo CHẾT có thể chỉ là lỗi mạng thoáng qua của runner -> chờ rồi kiểm tra lại 1 lần trước khi đi tìm domain mới
    // (đổi nhầm domain còn sống sang domain khác nguy hiểm hơn là chậm vài giây).
    if (res.state === 'down' && entry.role === 'site') {
      log(`[${entry.key}] ${cur} -> down (${res.reason}) — kiểm tra lại sau ${Math.round(confirmDelayMs / 1000)}s để loại lỗi thoáng qua...`);
      if (confirmDelayMs > 0) await defaultSleep(confirmDelayMs);
      const again = await prober.check(entry, cur);
      if (again.state !== 'down') log(`[${entry.key}] lần kiểm tra lại: ${again.state} — chỉ là lỗi thoáng qua`);
      res = again;
    }
    const row = { entry, cur, from: domainOrigin(entry, env), state: res.state, reason: res.reason, title: res.title || '', newUrl: '', action: '' };
    let pendingItem = null;
    log(`[${entry.key}] ${cur} -> ${res.state} (${res.reason})${res.title ? ` · tiêu đề: "${res.title}"` : ''}`);

    // FIX (05/10/2026): 'suspect' (domain còn trả HTTP 200 nhưng nội dung KHÔNG còn là nguồn — bị bán/đổi chủ/đổi nội dung)
    // cũng là domain chết đối với playlist, trước đây không tìm domain mới nên bị kẹt mãi ở domain cũ.
    const siteAuto = entry.role === 'site' && entry.autoFix;
    const forced = siteAuto && forceKeys.has(entry.key);
    const blockedSwitch = siteAuto && res.state === 'blocked' && (blockedMode === 'all' || (blockedMode === 'plain' && !!entry.plainHttp));
    // softMode: domain hiện tại chưa chết hẳn (sống/bị chặn/lỗi tạm) nhưng cần tìm domain tốt hơn -> CHỈ nhận ứng viên đã xác minh đầy đủ.
    const softMode = (forced || blockedSwitch) && !['down', 'moved', 'suspect'].includes(res.state);
    const needsNew = ((res.state === 'down' || res.state === 'moved' || res.state === 'suspect') && entry.role === 'site') || forced || blockedSwitch;
    if (needsNew && pinnedKeys.has(entry.key)) {
      // FIX (08/10/2026 — giovang.rent từng bị báo nhầm rồi bị TỰ ĐỔI sang giovang.io): nguồn đã ghim thì tuyệt đối không tự đổi.
      row.action = `📌 đã ghim — chỉ báo cáo (${res.state}), KHÔNG tự đổi domain. Bỏ \`# pin\` / bỏ khỏi PINNED_SOURCES nếu muốn tự sửa lại`;
      log(`[${entry.key}] ${row.action}`);
    } else if (needsNew) {
      let found;
      if (res.state === 'moved' && excludeHosts.includes(normHost(hostOf(res.newOrigin)))) {
        found = { url: null, rejectedRedirect: 'domain đích nằm trong exclude_domains (đã bị trang nhúng/API từ chối)', unverified: [] };
      } else if (res.state === 'moved') {
        const v = await verifyRedirectTarget(entry, res.newOrigin, prober, { delayMs: moveDelayMs, minMatchRows });
        if (v.ok) {
          found = { url: v.url, via: `chuyển hướng của chính trang (đã xác minh 2 lần: ${v.evidence})`, unverified: [] };
          log(`[${entry.key}] xác minh domain đích ${v.url}: ĐẠT (${v.evidence}${v.title ? ` · tiêu đề: "${v.title.slice(0, 60)}"` : ''})`);
        } else {
          found = { url: null, rejectedRedirect: v.reason, unverified: [] };
          log(`[${entry.key}] xác minh domain đích ${res.newOrigin}: KHÔNG ĐẠT — ${v.reason}`);
        }
      } else found = await discover(entry, cur, prober, { extra, previous: previousFor(entry.key), extraTlds, exclude: excludeHosts, env });
      // Không xác minh được nội dung (Cloudflare chặn IP GitHub) nhưng có domain mang tên nguồn đang sống DNS -> dùng tạm.
      // FIX (08/10/2026): domain CHƯA xác minh nội dung (bị Cloudflare chặn) chỉ được dùng khi domain hiện tại đã CHẾT HẲN.
      // Domain hiện tại còn trả nội dung (suspect/moved) mà đổi sang domain chưa xác minh thì quá rủi ro — từng đổi nhầm
      // giovang.rent -> giovang.io. Muốn nới thì đặt DISCOVER_ACCEPT_BLOCKED=always.
      const acceptBlocked = String(env.DISCOVER_ACCEPT_BLOCKED ?? '1').trim().toLowerCase() || '1';
      const blockedOk = acceptBlocked === 'always' || (!/^(0|false|no|off)$/.test(acceptBlocked) && res.state === 'down');
      if (!found.url && found.fallback && blockedOk && !softMode) {
        found = { ...found, url: `https://${found.fallback}`, via: 'tên miền chứa tên nguồn, bị Cloudflare chặn bot nên CHƯA xác minh nội dung' };
      }
      if (softMode && found.url) {
        // Domain hiện tại chưa chết hẳn -> ứng viên phải qua đủ kiểm tra như khi domain cũ redirect (gọi lại 2 lần, bằng chứng mạnh...).
        const v = await verifyRedirectTarget(entry, found.url, prober, { delayMs: moveDelayMs, minMatchRows });
        if (v.ok) {
          found = { ...found, url: v.url, via: `${found.via} (đã xác minh 2 lần: ${v.evidence})` };
          log(`[${entry.key}] xác minh domain thay thế ${v.url}: ĐẠT (${v.evidence})`);
        } else {
          log(`[${entry.key}] xác minh domain thay thế ${found.url}: KHÔNG ĐẠT — ${v.reason}`);
          found = { ...found, url: null, softReject: `${found.url}: ${v.reason}` };
        }
      }
      if (found.url) {
        row.newUrl = found.url;
        row.via = found.via;
        const line = `${entry.key}=${found.url}`;
        if (!entry.autoFix) {
          row.action = entry.selfHealing
            ? `ℹ️ code TỰ DÒ ${entry.selfHealing} nên không cần ghi domain mới (đã tìm thấy ${found.url}). Nếu dòng \`${entry.key}=...\` đang bật trong biến ${SOURCE_DOMAINS_VAR}, hãy xoá hoặc comment (#) dòng đó để code luôn tự dò`
            : `đề xuất: thêm dòng \`${line}\` vào biến ${SOURCE_DOMAINS_VAR} (nguồn này không tự ghi — xem CHECK_DOMAINS.md)`;
        } else if (!autoFix) {
          row.action = `tìm thấy (${found.via}) — CHƯA áp dụng vì auto_fix=false. Thêm dòng \`${line}\` vào biến ${SOURCE_DOMAINS_VAR} nếu muốn dùng`;
        } else {
          pendingItem = { row, url: found.url, via: found.via };
        }
        log(`[${entry.key}] domain mới: ${found.url} (${found.via})`);
      } else if (softMode) {
        row.action = `⚠️ ${forced ? 'được yêu cầu dò lại (force_discover)' : `domain đang ${res.state}`} nhưng CHƯA tìm được domain thay thế ĐÃ XÁC MINH — giữ nguyên ${cur}${found.softReject ? ` (ứng viên bị loại: ${found.softReject})` : ''}${found.rejected?.length ? ` (đã LOẠI: ${found.rejected.slice(0, 3).join('; ')})` : ''}${found.timedOut ? ' (hết thời gian tìm)' : ''}`;
        log(`[${entry.key}] ${row.action}`);
      } else {
        row.action = found.rejectedRedirect
          ? `⚠️ ${cur} chuyển hướng sang ${res.newOrigin} nhưng CHƯA đủ tin cậy để tự ghi biến: ${found.rejectedRedirect}. Nếu bạn chắc đó là domain mới, thêm dòng \`${entry.key}=${res.newOrigin}\` vào biến ${SOURCE_DOMAINS_VAR}`
          : `❌ không tìm được domain thay thế${found.timedOut ? ' (hết thời gian tìm, mới thử ' + found.tried + ' ứng viên có phân giải DNS)' : ''}${found.unverified?.length ? ` (domain bị chặn bot, chưa xác minh được: ${found.unverified.slice(0, 5).join(', ')})` : ''}${found.rejected?.length ? ` (đã LOẠI vì không phải nguồn thật: ${found.rejected.slice(0, 4).join('; ')})` : ''} — hãy chạy lại với ô extra_candidates hoặc extra_tlds`;
        log(`[${entry.key}] ${row.action}`);
      }
    } else if (res.state === 'down') {
      row.action = `❌ không phản hồi — kiểm tra/sửa dòng tương ứng trong biến ${SOURCE_DOMAINS_VAR}`;
    } else if (res.state === 'suspect' || res.state === 'degraded' || res.state === 'blocked') {
      row.action = '⚠️ cần theo dõi (không tự đổi)';
    }
    return { row, pendingItem };
  };

  // Quét SONG SONG (mặc định 3 nguồn cùng lúc) — trước đây tuần tự nên nhiều nguồn chết có thể mất cả chục phút.
  const results = await mapPool(SOURCES.filter(filter), concurrency, processEntry);
  const rows = results.map((r) => r.row);
  const pending = results.map((r) => r.pendingItem).filter(Boolean); // domain mới cần ghi vào SOURCE_DOMAINS (ghi MỘT lần ở cuối)

  // Ghi gộp MỘT lần vào SOURCE_DOMAINS: lấy giá trị MỚI NHẤT từ GitHub (tránh ghi đè chỉnh sửa tay
  // vừa làm), thêm/sửa đúng các dòng cần đổi, GIỮ NGUYÊN định dạng (JSON/dòng), ghi chú, dòng khác.
  if (pending.length) {
    const ctx = { token, repo, fetchImpl };
    let base = String(env[SOURCE_DOMAINS_VAR] ?? '');
    let exists = base.trim() !== '';
    let failReason = '';
    if (!token) failReason = 'thiếu secret GH_VARIABLES_TOKEN';
    else if (!repo) failReason = 'thiếu GITHUB_REPOSITORY';
    else {
      const got = await getRepoVariable(SOURCE_DOMAINS_VAR, ctx);
      if (got.status === 'ok') { base = got.value; exists = true; }
      else if (got.status === 'missing') { base = ''; exists = false; }
      else failReason = got.reason;
    }
    if (!failReason && base.trim() === '') base = seedSourceDomainsText(env);
    let text = base;
    if (!failReason) {
      for (const p of pending) {
        const next = updateSourceDomainsText(text, p.row.entry, p.url);
        if (next === null) { failReason = `${SOURCE_DOMAINS_VAR} đang là JSON hỏng nên không gộp tự động được — hãy sửa tay`; break; }
        text = next;
      }
    }
    const result = failReason ? { applied: false, reason: failReason } : await writeRepoVariable(SOURCE_DOMAINS_VAR, text, exists, ctx);
    for (const p of pending) {
      const line = `${p.row.entry.key}=${p.url}`;
      p.row.action = result.applied
        ? `✅ đã ${result.mode} biến ${SOURCE_DOMAINS_VAR}: ${line}`
        : `⚠️ tìm thấy ${p.url} nhưng KHÔNG ghi được biến ${SOURCE_DOMAINS_VAR}: ${result.reason}. Tự thêm/sửa dòng \`${line}\` trong biến ${SOURCE_DOMAINS_VAR}`;
      log(`[${p.row.entry.key}] ${p.row.action}`);
    }
    if (result.applied) changed.push(SOURCE_DOMAINS_VAR);
  }

  // Biến SOURCE_DOMAINS chưa có / đang trống -> điền sẵn đủ domain hiện tại của mọi nguồn (chỉ khi cho phép tự ghi).
  if (!pending.length && autoFix && token && repo) {
    const ctx = { token, repo, fetchImpl };
    const got = await getRepoVariable(SOURCE_DOMAINS_VAR, ctx);
    if (got.status === 'missing' || (got.status === 'ok' && String(got.value).trim() === '')) {
      const res = await writeRepoVariable(SOURCE_DOMAINS_VAR, seedSourceDomainsText(env), got.status === 'ok', ctx);
      log(res.applied ? `Đã điền sẵn danh sách domain vào biến ${SOURCE_DOMAINS_VAR}` : `Không điền sẵn được biến ${SOURCE_DOMAINS_VAR}: ${res.reason}`);
    }
  }

  const unresolved = rows.filter((r) => r.state === 'down' && !r.action.startsWith('✅') && !r.action.startsWith('ℹ️')).length
    + rows.filter((r) => r.state === 'moved' && !r.action.startsWith('✅') && r.entry.autoFix && autoFix).length;
  const parsedVar = parseSourceDomains(env[SOURCE_DOMAINS_VAR]);
  const warnings = [...parsedVar.warnings];
  if (parsedVar.format === 'empty') warnings.push(`biến ${SOURCE_DOMAINS_VAR} đang TRỐNG hoặc workflow không đọc được (biến phải nằm ở tab Variables chứ không phải Secrets, và cùng repo/nhánh đang chạy) — mọi nguồn dùng domain mặc định trong code`);
  return { rows, changed, unresolved, autoFix, warnings };
}

// ----------------- lưu danh sách domain hiện tại vào file (để commit lên git) -----------------
// data/source-domains.txt  : cùng định dạng biến SOURCE_DOMAINS — dán nguyên vào biến để KHÔI PHỤC/khai báo lại
// data/source-domains.json : domain hiện tại + trạng thái lần quét gần nhất + LỊCH SỬ đổi domain (200 mục gần nhất)
// Chỉ ghi khi domain thật sự THAY ĐỔI so với lần lưu trước (hoặc lần đầu chưa có file) -> không tạo commit thừa.
const HISTORY_LIMIT = 200;

function domainOrigin(entry, env) {
  if (parseSourceDomains(env[SOURCE_DOMAINS_VAR]).map[entry.envVar]) return 'SOURCE_DOMAINS';
  if (stripSlash(env[entry.envVar])) return 'biến riêng lẻ';
  return 'mặc định';
}

export function computeSnapshot({ rows, env = process.env, prev = null, now = new Date() }) {
  const rowByKey = new Map(rows.map((r) => [r.entry.key, r]));
  const iso = now.toISOString();
  const domains = {};
  for (const e of SOURCES) {
    const row = rowByKey.get(e.key);
    const applied = !!row && row.action.startsWith('✅') && !!row.newUrl;
    domains[e.key] = {
      url: applied ? row.newUrl : row ? row.cur : currentUrlOf(e, env),
      envVar: e.envVar,
      role: e.role,
      status: row ? row.state : prev?.domains?.[e.key]?.status || 'chưa quét',
      from: applied ? 'SOURCE_DOMAINS' : domainOrigin(e, env)
    };
    // Tìm thấy domain mới nhưng CHƯA áp dụng được (thiếu token ghi biến / auto_fix tắt / nguồn không tự ghi)
    // -> vẫn lưu vào file để không mất kết quả quét.
    if (row && row.newUrl && !applied) domains[e.key].found = row.newUrl;
  }
  const prevUrls = prev?.domains ? Object.fromEntries(Object.entries(prev.domains).map(([k, v]) => [k, v?.url])) : null;
  const prevFound = prev?.domains ? Object.fromEntries(Object.entries(prev.domains).map(([k, v]) => [k, v?.found || ''])) : {};
  const changedKeys = SOURCES.map((e) => e.key).filter((k) => !prevUrls || prevUrls[k] !== domains[k].url || (prevFound[k] || '') !== (domains[k].found || ''));
  if (!changedKeys.length) return { changed: false, changedKeys: [], json: null, txt: null };

  const history = Array.isArray(prev?.history) ? [...prev.history] : [];
  if (!prevUrls) {
    history.push({ at: iso, source: '(tất cả)', from: null, to: null, via: 'tạo bản lưu đầu tiên' });
  } else {
    for (const k of changedKeys) {
      history.push({ at: iso, source: k, from: prevUrls[k] ?? null, to: domains[k].url, via: rowByKey.get(k)?.via || 'sửa tay biến SOURCE_DOMAINS hoặc nguồn khác' });
    }
  }
  const json = { version: 1, updatedAt: iso, domains, history: history.slice(-HISTORY_LIMIT) };

  const lines = [
    `# Domain các nguồn hiện tại — workflow "Check Domains" tự cập nhật lúc ${iso}`,
    '# Dán nguyên nội dung này vào biến GitHub SOURCE_DOMAINS để khôi phục/khai báo lại. Lịch sử: data/source-domains.json'
  ];
  for (const e of SOURCES) {
    const d = domains[e.key];
    // Trang xem Chuối Chiên: nếu chưa ghim thì để ghi chú (code tự dò liveNN.chuoichientv.me; ghim sẽ ÉP cố định)
    const pinned = !(e.key === 'chuoichientv' && d.from === 'mặc định');
    lines.push(`${pinned ? '' : '# '}${e.key}=${d.url}`);
    if (d.found) lines.push(`# TÌM THẤY domain mới (CHƯA áp dụng — bỏ dấu # rồi dán vào biến SOURCE_DOMAINS để dùng): ${e.key}=${d.found}`);
  }
  return { changed: true, changedKeys, json, txt: lines.join('\n') + '\n' };
}

export function saveSnapshotIfChanged({ dir = 'data', rows, env = process.env, now = new Date() }) {
  const jsonPath = `${dir}/source-domains.json`;
  const txtPath = `${dir}/source-domains.txt`;
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch { /* chưa có file / hỏng -> coi như lần đầu */ }
  const snap = computeSnapshot({ rows, env, prev, now });
  if (snap.changed) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(snap.json, null, 2) + '\n');
    fs.writeFileSync(txtPath, snap.txt);
  }
  return { changed: snap.changed, changedKeys: snap.changedKeys, files: [txtPath, jsonPath] };
}

const ICON = { alive: '🟢 sống', moved: '🟠 đã chuyển', blocked: '🟡 bị chặn bot', suspect: '🟡 nghi ngờ', degraded: '🟡 lỗi tạm', down: '🔴 chết' };

export function renderSummary({ rows, changed, unresolved, autoFix, snapshot = null, warnings = [] }) {
  const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');
  const lines = [
    '## Kết quả quét domain',
    '',
    `Chế độ: ${autoFix ? 'tự sửa (auto_fix)' : 'chỉ quét'} · Biến đã ghi: ${changed.length ? changed.join(', ') : 'không'} · Chưa xử lý được: ${unresolved}`,
    ...(snapshot ? [`Bản lưu domain trong git: ${snapshot.changed ? `đã cập nhật ${snapshot.files.join(' + ')} (${snapshot.changedKeys.join(', ')})` : 'không đổi'}`] : []),
    '',
    '| Nguồn | Tên trong biến | Domain hiện tại | Lấy từ | Trạng thái | Domain mới | Hành động |',
    '|---|---|---|---|---|---|---|'
  ];
  for (const r of rows) {
    lines.push(`| ${esc(r.entry.label)} | \`${r.entry.key}\` | ${esc(r.cur)} | ${esc(r.from || '')} | ${ICON[r.state] || r.state} — ${esc(r.reason)}${r.title ? ` · tiêu đề: “${esc(r.title)}”` : ''} | ${esc(r.newUrl)} | ${esc(r.action)} |`);
  }
  if (warnings.length) lines.push('', '**Cảnh báo đọc biến SOURCE_DOMAINS:**', ...warnings.map((w) => `- ${esc(w)}`));
  return lines.join('\n') + '\n';
}

async function main() {
  const out = await run();
  const saveOn = !/^(0|false|no|off)$/i.test(String(process.env.SAVE_SNAPSHOT ?? '1').trim() || '1');
  let snapshot = null;
  if (saveOn) {
    try {
      snapshot = saveSnapshotIfChanged({ dir: process.env.SNAPSHOT_DIR || 'data', rows: out.rows });
    } catch (err) {
      console.error('Không lưu được bản domain vào file:', err.message); // không làm hỏng kết quả quét
    }
  }
  for (const w of out.warnings || []) console.log(`::warning title=SOURCE_DOMAINS::${w}`);
  const md = renderSummary({ ...out, snapshot });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log('\n' + md);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${out.changed.length ? 'true' : 'false'}\nchanged_vars=${out.changed.join(',')}\nunresolved=${out.unresolved}\nsnapshot_changed=${snapshot?.changed ? 'true' : 'false'}\n`
    );
  }
  process.exit(out.unresolved > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(2); });
}
