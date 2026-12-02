// Tự chẩn đoán nguồn (02/12/2026 — "nguồn ra 0 trận thì tự ghi vào Step Summary key dữ liệu, request API, đầu HTML
// để chỉ cần dán đoạn đó, khỏi phải F12").
//
// Được gọi từ scripts/generate-playlists-standalone.mjs (logSourceSummary) khi một nguồn:
//   - có trạng thái "LỖI": ra 0 trận KÈM dòng lỗi cụ thể, hoặc có trận live nhưng 0 link phát được.
//   (Nguồn "TRỐNG" — 0 trận nhưng không có dòng lỗi — và "CẢNH BÁO" KHÔNG được chẩn đoán.)
// CHỈ ghi vào (1) log của lượt chạy, trong nhóm ::group:: gập được, và (2) GitHub Step Summary (thẻ <details> gập được).
// TUYỆT ĐỐI KHÔNG ghi file nào vào repo/public/playlists và không ghi gì vào file .m3u — bước xuất bản chỉ lấy đúng danh sách
// PLAYLIST_PUBLISH_FILES nên chẩn đoán không thể bị commit.
//
// AN TOÀN VỚI GITHUB ACTIONS (giới hạn + quy tắc):
//   * Step Summary tối đa 1 MiB/step  -> hạn mức riêng DIAG_MAX_SUMMARY_KB (mặc định 150 KB cho cả tiến trình), mỗi khối <= 6000 ký tự.
//   * Không spam: mỗi nguồn chẩn đoán lại sau tối thiểu DIAG_COOLDOWN_MIN (mặc định 30 phút), tối đa DIAG_MAX_PER_CYCLE (mặc định 2)
//     nguồn mỗi chu kỳ, chạy NỀN tuần tự (không chặn việc ghi playlist), không tạo annotation (::error/::warning) nào.
//   * Dữ liệu lấy từ site ngoài là KHÔNG TIN CẬY: mọi dòng đưa vào log đều thụt lề 2 khoảng trắng để không thể bị GitHub hiểu thành
//     "workflow command" (::add-mask::, ::set-env::...) — lệnh chỉ nhận khi dòng BẮT ĐẦU bằng "::"; nội dung trong summary nằm trong
//     khối code nên không render HTML; ký tự ``` bị thay để không thoát khỏi khối code.
//   * Không in token/cookie: query token/key/sign/... trong URL bị che (***), chuỗi base64/hex dài bị rút gọn, KHÔNG in header
//     set-cookie/authorization, chỉ in vài header chẩn đoán (server, cf-ray, content-type...).
//   * Mạng lịch sự: mỗi lượt chỉ 1 GET trang chủ + tối đa 3 file JS cùng domain (đều có timeout, giới hạn dung lượng).
//     Trình duyệt thật (bắt request API) mặc định TẮT — bật bằng DIAG_BROWSER=on.
//   * Công tắc tắt hẳn: SOURCE_DIAG=off.
import fs from 'fs';
import { SOURCES } from './source-domains.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
const COOLDOWN_MS = num(process.env.DIAG_COOLDOWN_MIN, 30) * 60 * 1000;
const MAX_PER_CYCLE = num(process.env.DIAG_MAX_PER_CYCLE, 2);
const MAX_SUMMARY_BYTES = num(process.env.DIAG_MAX_SUMMARY_KB, 150) * 1024;
const BLOCK_MAX_CHARS = 6000;
const HTML_MAX = 1_500_000;
const JS_MAX = 600_000;

const lastDiagAt = new Map();
let summaryBytesWritten = 0;
let running = false;
let pending = Promise.resolve();

// ---------------------------------------------------------------------------------------------------------------------
// Lọc dữ liệu nhạy cảm / không tin cậy
// ---------------------------------------------------------------------------------------------------------------------
export function redact(text) {
  return String(text ?? '')
    .replace(/([?&;](?:token|access_token|key|apikey|api_key|sign|signature|sig|auth|secret|sid|session|sess|code|expires?|hash|pass(?:word)?|cookie|jwt)=)[^&\s"'<>;]+/gi, '$1***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/[A-Za-z0-9+/_=-]{70,}/g, (m) => `${m.slice(0, 12)}…(${m.length} ký tự)`);
}

/** Làm sạch 1 dòng để đưa vào log: bỏ ký tự điều khiển, thụt lề để không bao giờ bắt đầu bằng "::". */
function safeLine(line) {
  return `  ${redact(line).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')}`;
}

function oneLine(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

// ---------------------------------------------------------------------------------------------------------------------
// Mạng
// ---------------------------------------------------------------------------------------------------------------------
async function httpGet(url, timeoutMs, maxChars) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctl.signal,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.5' }
    });
    const text = (await res.text()).slice(0, maxChars);
    const h = (n) => res.headers.get(n) || '';
    return {
      status: res.status,
      finalUrl: res.url,
      ms: Date.now() - started,
      type: h('content-type'),
      server: h('server'),
      cfRay: h('cf-ray'),
      cfMitigated: h('cf-mitigated'),
      text
    };
  } catch (error) {
    return { error: error?.name === 'AbortError' ? `quá ${Math.round(timeoutMs / 1000)}s không phản hồi` : (error?.cause?.code || error?.message || 'lỗi mạng') };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Phân tích HTML
// ---------------------------------------------------------------------------------------------------------------------
const BLOCK_RE = /(just a moment|cf-chl|attention required|access denied|captcha|enable javascript|checking your browser|ddos protection)/i;

function describeValue(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `mảng(${v.length})`;
  if (typeof v === 'object') return `object(${Object.keys(v).length} key)`;
  if (typeof v === 'string') return `chuỗi(${v.length})`;
  return String(v);
}

/** Giải mã tối thiểu định dạng "devalue" của Nuxt để liệt kê key + kích thước (không cần thư viện). */
function summarizeNuxtData(jsonText) {
  const out = [];
  let arr;
  try { arr = JSON.parse(jsonText); } catch (error) { return [`__NUXT_DATA__ không parse được JSON: ${error.message}`]; }
  if (!Array.isArray(arr) || typeof arr[0] !== 'object' || !arr[0]) return ['__NUXT_DATA__ có dạng lạ (không phải mảng devalue)'];
  const ref = (i) => {
    if (typeof i !== 'number' || i < 0) return null;
    let v = arr[i];
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && /^(Reactive|ShallowReactive|Ref|ShallowRef|EmptyRef|NuxtError)$/.test(v[0])) v = arr[v[1]];
    return v;
  };
  const root = arr[0];
  out.push(`gốc: [${Object.keys(root).join(', ')}]`);
  if (!('data' in root)) out.push('=> KHÔNG có mục "data": server không nạp dữ liệu trang khi render (danh sách thường tải sau bằng API từ trình duyệt)');
  const data = ref(root.data);
  if (data && typeof data === 'object') {
    for (const [k, i] of Object.entries(data).slice(0, 14)) {
      const v = ref(i);
      let size = describeValue(v);
      if (v && typeof v === 'object' && !Array.isArray(v)) size += ` [${Object.keys(v).slice(0, 8).join(', ')}]`;
      out.push(`data.${k}: ${size}`);
    }
  }
  const errs = ref(root._errors);
  if (errs && typeof errs === 'object' && Object.keys(errs).length) out.push(`_errors (khóa dữ liệu trang yêu cầu): [${Object.keys(errs).slice(0, 10).join(', ')}]`);
  out.push(`payload dài ${jsonText.length} ký tự`);
  return out;
}

function findApiHints(text) {
  const found = new Set();
  const add = (s) => { if (s && found.size < 40) found.add(oneLine(s, 120)); };
  for (const m of text.matchAll(/["'`](\/api\/[A-Za-z0-9_\-./?=&{}$:%]{2,90})["'`]/g)) add(m[1]);
  for (const m of text.matchAll(/(?:apiBase|api_base|apiUrl|baseURL|API_URL|apiHost)["']?\s*[:=]\s*["'`]([^"'`\s]{2,120})["'`]/g)) add(`${m[0].split(/[:=]/)[0].replace(/["'\s]/g, '')} = ${m[1]}`);
  for (const m of text.matchAll(/https?:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_\-./]*(?:api|graphql|\/v\d\/)[A-Za-z0-9_\-./?=&%]{0,80}/gi)) add(m[0]);
  return [...found];
}

function analyzeHtml(html, baseUrl) {
  const lines = [];
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  lines.push(`title: ${oneLine(title || '(không có)', 120)}`);
  if (BLOCK_RE.test(html)) lines.push(`⚠ Giống trang CHẶN BOT/Cloudflare: khớp "${(html.match(BLOCK_RE) || [])[1]}"`);

  // Khung dữ liệu
  const nuxtTag = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (nuxtTag) {
    const tag = (nuxtTag[0].match(/<script[^>]*>/) || [''])[0];
    lines.push(`Nuxt: có __NUXT_DATA__${/data-src=/.test(tag) ? ' (payload NGOÀI qua data-src)' : ''}`);
    summarizeNuxtData(nuxtTag[1]).forEach((l) => lines.push(`  ${l}`));
  }
  const nuxtCfg = html.match(/window\.__NUXT__\s*=\s*\{[\s\S]{0,60}?config\s*:\s*(\{[\s\S]{0,500})/);
  if (nuxtCfg) lines.push(`Nuxt config: ${oneLine(nuxtCfg[1], 300)}`);
  const nextTag = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (nextTag) {
    try {
      const nd = JSON.parse(nextTag[1]);
      const pp = nd?.props?.pageProps || {};
      lines.push(`Next: __NEXT_DATA__ page=${nd?.page || '?'} pageProps: ${Object.entries(pp).slice(0, 12).map(([k, v]) => `${k}=${describeValue(v)}`).join(', ') || '(rỗng)'}`);
    } catch { lines.push('Next: có __NEXT_DATA__ nhưng không parse được'); }
  }
  for (const [label, re] of [['__INITIAL_STATE__', /__INITIAL_STATE__/], ['__APOLLO_STATE__', /__APOLLO_STATE__/], ['ld+json', /application\/ld\+json/]]) {
    if (re.test(html)) lines.push(`có ${label}`);
  }
  if (!nuxtTag && !nextTag && /<div id="(app|root|__nuxt)"[^>]*>\s*<\/div>/i.test(html)) lines.push('Giống SPA rỗng (div#app/#root trống): dữ liệu do JS tải sau');

  // Dấu hiệu có dữ liệu trận / link phát
  const hrefs = [...html.matchAll(/href="([^"#]+)"/g)].map((m) => m[1]);
  const matchLinks = hrefs.filter((h) => /(truc-tiep|\/live\/|\/match|\/xem|\/tran-dau)/i.test(h));
  lines.push(`link dạng trận/xem: ${matchLinks.length}${matchLinks.length ? ` (vd ${matchLinks.slice(0, 3).map((h) => oneLine(h, 90)).join(' ; ')})` : ''}`);
  lines.push(`chuỗi .m3u8/.flv trong HTML: ${(html.match(/\.(?:m3u8|flv)\b/g) || []).length}`);

  // Script
  const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
  lines.push(`script src (${srcs.length}): ${srcs.slice(0, 6).map((s) => oneLine(s, 80)).join(' ; ') || '(không)'}`);

  // Đầu HTML + chữ nhìn thấy
  lines.push(`đầu HTML: ${oneLine(html.slice(0, 500), 500)}`);
  const visible = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ').replace(/<[^>]+>/g, ' ');
  lines.push(`chữ nhìn thấy: ${oneLine(visible, 350) || '(rỗng)'}`);

  return { lines, scripts: srcs, apiHints: findApiHints(html) };
}

async function scanBundles(scripts, baseUrl) {
  let origin = '';
  try { origin = new URL(baseUrl).origin; } catch { return []; }
  const urls = [];
  for (const s of scripts) {
    try {
      const u = new URL(s, baseUrl);
      if (u.origin === origin && /\.m?js(\?|$)/i.test(u.pathname) && !urls.includes(u.href)) urls.push(u.href);
    } catch { /* bỏ qua */ }
    if (urls.length >= 3) break;
  }
  const hints = [];
  const results = await Promise.all(urls.map((u) => httpGet(u, 8000, JS_MAX)));
  results.forEach((r) => { if (r.text) hints.push(...findApiHints(r.text)); });
  return [...new Set(hints)];
}

// ---------------------------------------------------------------------------------------------------------------------
// Trình duyệt thật (tùy chọn): liệt kê request JSON mà trang tự gọi
// ---------------------------------------------------------------------------------------------------------------------
function shapeOf(body) {
  if (Array.isArray(body)) return `mảng(${body.length})${body[0] && typeof body[0] === 'object' ? ` phần tử mẫu: [${Object.keys(body[0]).slice(0, 10).join(', ')}]` : ''}`;
  if (body && typeof body === 'object') {
    return `object: ${Object.entries(body).slice(0, 8).map(([k, v]) => `${k}=${describeValue(v)}`).join(', ')}`;
  }
  return typeof body;
}

async function browserProbe(captureJsonViaBrowser, base) {
  const records = [];
  const predicate = (body, url) => {
    if (records.length < 14) records.push(`${oneLine(url, 150)} -> ${shapeOf(body)}`);
    return false; // gom hết, không dừng ở JSON đầu tiên
  };
  const { seen, title, navStatus } = await captureJsonViaBrowser(`${base}/`, predicate, { timeoutMs: 40000, captureWaitMs: 8000, captureWs: true });
  const lines = [`trình duyệt: HTTP ${navStatus}, title "${oneLine(title || '', 100)}"`];
  lines.push(`JSON trang tự gọi (${records.length}):`);
  (records.length ? records : ['(không bắt được JSON nào)']).forEach((r) => lines.push(`  ${r}`));
  if (Array.isArray(seen) && seen.length) lines.push(`request thấy: ${seen.slice(0, 10).map((s) => oneLine(s, 110)).join(' | ')}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// Chẩn đoán 1 nguồn
// ---------------------------------------------------------------------------------------------------------------------
function resolveBase(key) {
  const entry = SOURCES.find((e) => e.key === key && e.role === 'site')
    || SOURCES.find((e) => e.key.startsWith(`${key}-`) && e.role === 'api')
    || SOURCES.find((e) => e.key === key);
  if (!entry) return { base: '', envVar: '' };
  const alt = process.env[`${key.toUpperCase().replace(/-/g, '_')}_DOMAIN`];
  let v = String(process.env[entry.envVar] || alt || entry.defaultUrl || '').trim().replace(/\/+$/, '');
  if (v && !/^https?:\/\//i.test(v)) v = `https://${v}`;
  return { base: v, envVar: entry.envVar };
}

export async function diagnoseOne(row, deps = {}) {
  const { key, label, st, status, notes } = row;
  const { base, envVar } = resolveBase(key);
  const reason = st.total === 0 ? '0 trận' : `${st.live} trận live nhưng 0 link phát`;
  const lines = [];
  lines.push(`Nguồn: ${label} (${key}) — ${reason} — trạng thái ${status}`);
  lines.push(`Giờ VN: ${new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false })}`);
  lines.push(`Domain đang dùng (${envVar || 'không rõ biến'}): ${base || '(không xác định)'}`);
  if (notes?.length) lines.push(`Ghi chú của bảng tổng kết: ${oneLine(notes.join(' | '), 700)}`);

  if (!base) {
    lines.push('Không xác định được domain nguồn nên không thể thăm dò.');
    return { title: `${label} (${key}) — ${reason}`, lines };
  }

  const home = await httpGet(`${base}/`, 12000, HTML_MAX);
  if (home.error) {
    lines.push(`GET ${base}/ -> LỖI: ${home.error}  (domain chết/chặn IP máy chủ GitHub/DNS?)`);
  } else {
    lines.push(`GET ${base}/ -> HTTP ${home.status} trong ${home.ms}ms, ${home.text.length} ký tự, type "${home.type}"`);
    if (home.finalUrl && home.finalUrl.replace(/\/+$/, '') !== `${base}`) lines.push(`đã chuyển hướng tới: ${home.finalUrl}  (domain MỚI? kiểm tra dòng ${key}= trong SOURCE_DOMAINS)`);
    const hdr = [home.server && `server=${home.server}`, home.cfRay && `cf-ray=${home.cfRay}`, home.cfMitigated && `cf-mitigated=${home.cfMitigated}`].filter(Boolean).join(', ');
    if (hdr) lines.push(`header: ${hdr}`);
    if (/json/i.test(home.type)) {
      lines.push(`phản hồi dạng JSON: ${oneLine(home.text, 600)}`);
    } else {
      const an = analyzeHtml(home.text, home.finalUrl || base);
      an.lines.forEach((l) => lines.push(l));
      const bundleHints = await scanBundles(an.scripts, home.finalUrl || base).catch(() => []);
      const hints = [...new Set([...an.apiHints, ...bundleHints])].slice(0, 12);
      lines.push(`đường dẫn API tìm thấy trong HTML/JS (${hints.length}): ${hints.join(' ; ') || '(không thấy)'}`);
    }
  }

  // Trận live thiếu link: thăm dò thêm 1 trang trận mẫu.
  if (st.sampleUrl) {
    const det = await httpGet(st.sampleUrl, 12000, HTML_MAX);
    lines.push(`--- trang trận mẫu: ${oneLine(st.sampleUrl, 140)}`);
    if (det.error) lines.push(`GET -> LỖI: ${det.error}`);
    else {
      lines.push(`GET -> HTTP ${det.status}, ${det.text.length} ký tự`);
      const an = analyzeHtml(det.text, det.finalUrl || st.sampleUrl);
      an.lines.slice(0, 14).forEach((l) => lines.push(`  ${l}`));
      if (an.apiHints.length) lines.push(`  API trong trang trận: ${an.apiHints.slice(0, 8).join(' ; ')}`);
    }
  }

  if (process.env.DIAG_BROWSER === 'on' && deps.captureJsonViaBrowser) {
    try { (await browserProbe(deps.captureJsonViaBrowser, base)).forEach((l) => lines.push(l)); } catch (error) { lines.push(`thăm dò bằng trình duyệt lỗi: ${error.message}`); }
  } else {
    lines.push('(muốn ghi thêm các request API mà trang gọi: đặt biến DIAG_BROWSER=on — cần Chromium, chậm hơn)');
  }

  return { title: `${label} (${key}) — ${reason}`, lines };
}

// ---------------------------------------------------------------------------------------------------------------------
// Ghi kết quả (log + Step Summary) với hạn mức
// ---------------------------------------------------------------------------------------------------------------------
function emit({ title, lines }) {
  let body = lines.map((l) => redact(l)).join('\n');
  if (body.length > BLOCK_MAX_CHARS) body = `${body.slice(0, BLOCK_MAX_CHARS)}\n…(cắt bớt, vượt ${BLOCK_MAX_CHARS} ký tự)`;

  // 1) Log: nhóm gập được; mọi dòng thụt lề -> không thể thành workflow command.
  console.log(`::group::🩺 Chẩn đoán ${redact(title).replace(/[\r\n:]/g, ' ')}`);
  body.split('\n').forEach((l) => console.log(safeLine(l)));
  console.log('::endgroup::');

  // 2) Step Summary (nếu có), có hạn mức tổng.
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const fence = body.replace(/```/g, "'''");
  const md = `\n<details><summary>🩺 Chẩn đoán ${redact(title).replace(/[<>&]/g, ' ')}</summary>\n\n\`\`\`text\n${fence}\n\`\`\`\n\n</details>\n`;
  if (summaryBytesWritten + Buffer.byteLength(md) > MAX_SUMMARY_BYTES) {
    console.log(`  (Step Summary: đã đạt hạn mức chẩn đoán ${Math.round(MAX_SUMMARY_BYTES / 1024)} KB — chỉ ghi ở log, không ghi thêm vào summary)`);
    return;
  }
  try {
    fs.appendFileSync(summaryPath, md);
    summaryBytesWritten += Buffer.byteLength(md);
  } catch (error) {
    console.log(`  (không ghi được Step Summary: ${error.message})`);
  }
}

/**
 * Gọi sau mỗi lần in bảng tổng kết. Không chặn: việc thăm dò chạy nền, tuần tự, có cooldown + hạn mức.
 * @param rows  mảng { key, label, st:{total,live,liveLink,upcoming,sampleUrl?}, status, notes } (xem logSourceSummary)
 * @param deps  { captureJsonViaBrowser? }
 */
export function scheduleDiagnostics(rows, deps = {}) {
  try {
    if (String(process.env.SOURCE_DIAG || '').toLowerCase() === 'off') return;
    if (running) return;
    const now = Date.now();
    const need = rows
      // CHỈ nguồn trạng thái "LỖI" (0 trận KÈM dòng lỗi cụ thể, hoặc có live nhưng 0 link). Nguồn "TRỐNG" (0 trận, không có dòng lỗi —
      // thường là nguồn đang nghỉ/ban đêm) và "CẢNH BÁO" KHÔNG chẩn đoán để khỏi thêm khối thừa vào log.
      .filter((r) => r.status === 'LỖI' && (r.st.total === 0 || (r.st.live > 0 && r.st.liveLink === 0)))
      .filter((r) => now - (lastDiagAt.get(r.key) || 0) >= COOLDOWN_MS)
      .slice(0, MAX_PER_CYCLE);
    if (!need.length) return;
    need.forEach((r) => lastDiagAt.set(r.key, now));
    running = true;
    pending = (async () => {
      for (const row of need) {
        try {
          emit(await diagnoseOne(row, deps));
        } catch (error) {
          console.log(`  (chẩn đoán ${row.key} lỗi: ${error.message})`);
        }
      }
    })().finally(() => { running = false; });
  } catch { /* chẩn đoán không bao giờ được làm hỏng luồng chính */ }
}

/** Gọi trước process.exit: chờ chẩn đoán đang chạy nền xong (tối đa maxMs) để không bị cắt ngang. Không bao giờ ném lỗi. */
export async function flushDiagnostics(maxMs = 45000) {
  try {
    await Promise.race([pending.catch(() => {}), new Promise((resolve) => setTimeout(resolve, maxMs).unref?.())]);
  } catch { /* bỏ qua */ }
}
