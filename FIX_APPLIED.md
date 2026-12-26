# FIX THỎ VÀNG KHÔNG XEM ĐƯỢC (link .m3u8 nghi chỉ phát WebRTC) — 23/12/2026

Lỗi: trận Thỏ Vàng (vd Sivasspor vs Samsunspor) vào đúng playlist, đúng `#EXTVLCOPT:http-referrer=https://live.thogoth.pro/`
như đã cài hôm 22/12, nhưng người dùng vẫn KHÔNG xem được.

## Manh mối mới (người dùng gửi file bắt mạng của CHÍNH trang player thật)
- Trang `https://live.thogoth.pro/video.html?id=webrtc://tc-playback.thogoth.pro/live/<guid>` phát bằng **WebRTC**
  (player "TXLivePlayer" của Tencent Cloud) — tự báo cáo chất lượng phát (fps, bitrate, rtt...) về
  `datacenter.live.qcloud.com` mỗi 5 giây. Trong TOÀN BỘ phiên xem bắt được, KHÔNG có bất kỳ request nào gọi tới
  link `.m3u8` cả — trang không hề dùng HLS.
- Link `.m3u8` mà `thovang.service.js` đang phát ra (`resolvePlayUrl()`) chỉ là SUY ĐOÁN theo quy ước đặt tên
  thường gặp của Tencent Cloud CSS (1 luồng có thể phát qua nhiều giao thức `webrtc://`, `.m3u8`, `.flv` trên
  CÙNG 1 domain) — suy đoán này có thể ĐÚNG hoặc KHÔNG tùy luồng đó có bật sẵn giao thức HLS hay không (nhiều
  trang chỉ bật WebRTC để giảm độ trễ, không bật HLS).
- Quan trọng: VLC/TiviMate/GSE/hầu hết app IPTV **KHÔNG hỗ trợ `webrtc://`** — không có Referer/User-Agent nào
  sửa được việc này nếu HLS thật sự không tồn tại cho luồng đó; đây là khác biệt giao thức, không phải lỗi header.

## Đã sửa — `src/services/thovang.service.js` (có bản sao trong `changed-files/`)
- Thêm `probeM3u8Playable()`: trước khi đưa 1 link `.m3u8` vào playlist, GỌI THẬT link đó (đúng Referer/User-Agent
  sẽ ghi ra `.m3u`) và kiểm tra phản hồi có đúng là 1 playlist HLS thật (`#EXTM3U` + có dòng segment) hay không.
  - Phản hồi 200 nhưng KHÔNG phải `#EXTM3U`, hoặc 404/410 -> kết luận khá chắc HLS không tồn tại cho luồng này
    (nhiều khả năng do chỉ bật WebRTC) -> **BỎ link đó** (không đưa trận vào playlist bằng link chắc chắn hỏng).
  - Lỗi mạng/timeout/403 khác -> KHÔNG bỏ link (có thể do CDN chặn IP máy chủ chạy GitHub Actions chứ không
    chặn người xem thật — giữ đúng triết lý chung của dự án, xem `resolveIptvReferer()` trong `m3uPlaylist.js`).
  - Mọi kết quả đều `console.warn`/`console.log` có tiền tố `[thovang]` — bảng tổng kết theo nguồn trong
    `scripts/generate-playlists-standalone.mjs` sẽ tự bắt được các dòng cảnh báo này ở lượt chạy kế tiếp.
  - KHÔNG ghi gì vào file `.m3u`/tên kênh — chỉ ghi log, đúng quy ước `HUONG_DAN_DEPLOY.md`.

## CHƯA làm được / cần bạn kiểm tra thêm
- Sandbox KHÔNG truy cập được `sv1.thexxyz.uk`/`tc-playback.thogoth.pro` (mạng bị chặn ở môi trường này) nên
  CHƯA tự chạy thử được bước probe mới — cần chờ GitHub Actions chạy thật (~2 phút/chu kỳ) rồi xem log
  `[thovang] m3u8 idol=...` để biết kết luận chính xác: nếu toàn bộ trận đều bị "BỎ link" (log có chữ
  "BỎ link này") thì xác nhận đúng là nguồn này hiện KHÔNG có bản HLS, playlist sẽ không còn trận Thỏ Vàng nào
  cho tới khi site bật HLS trở lại (không có cách nào khác sửa bằng code, vì VLC/app IPTV không phát được
  WebRTC) — lúc đó nên cân nhắc tắt hẳn nguồn Thỏ Vàng khỏi playlist cho tới khi xác nhận site có HLS.
- Nếu log cho thấy chỉ TOÀN "vẫn giữ link (có thể do CDN chặn IP máy chủ CI...)" (không có dòng "BỎ link") thì
  vẫn chưa kết luận được gì mới — gửi lại đúng các dòng log `[thovang]` đó để chẩn đoán tiếp.

### Cập nhật 23/12/2026 (lần 2) — log thật từ GitHub Actions: cả 3 trận đều "lỗi mạng (CI): fetch failed"
- Kết quả thật (3 idol PigMan/Tino/Xavi): KHÔNG phải HTTP 403/404 — mà "fetch failed" (Node/undici bọc chung
  mọi lỗi tầng thấp: DNS không phân giải được, bị từ chối kết nối TCP, lỗi bắt tay TLS...) nên CHƯA kết luận
  được gì chắc chắn (đúng theo thiết kế: không bỏ link khi chỉ là lỗi mạng mơ hồ).
- Đã sửa thêm `probeM3u8Playable()`: ghi thêm `e.cause` (vd `ECONNREFUSED`, `ENOTFOUND`, mã lỗi TLS...) vào dòng
  log — lượt chạy KẾ TIẾP sẽ cho biết chính xác hơn là DNS/kết nối/TLS bị chặn (nghiêng về CDN chặn cả dải IP
  trung tâm dữ liệu — rất phổ biến với hạ tầng Trung Quốc như Tencent Cloud) hay lỗi khác.
- **Vì máy chủ GitHub Actions dùng IP trung tâm dữ liệu (rất dễ bị CDN kiểu Tencent Cloud chặn thẳng ở tầng
  mạng, không trả HTTP lỗi) nên việc kiểm tra TỪ ĐÂY sẽ khó cho ra kết quả hoàn toàn chắc chắn.** Cách chắc
  chắn nhất là người dùng tự thử link `.m3u8` TỪ MẠNG NHÀ/4G CỦA MÌNH (không phải mạng trung tâm dữ liệu):
  mở VLC > Media > Open Network Stream > dán URL, bấm "Show more options" để thêm 2 dòng
  `http-referrer=https://live.thogoth.pro/` và `http-user-agent=<UA bất kỳ của Chrome>` — nếu VLC phát được
  thật (có hình/tiếng) thì HLS CÓ hoạt động, lỗi nằm ở chỗ khác (vd app IPTV cụ thể không gửi đúng header);
  nếu VLC báo lỗi/không phát gì thì gần như chắc chắn nguồn chỉ phát WebRTC, không cứu được bằng code.

---

# THEM NGUON THO VANG (sv1.thexxyz.uk) - 22/12/2026

Yeu cau: them nguon moi "tho vang" (file bat mang: tho vang.txt — site https://sv1.thexxyz.uk, player https://live.thogoth.pro,
CDN https://tc-playback.thogoth.pro) vao du an nhu 1 nguon rieng, key `thovang`, day du chuc nang nhu cac nguon co san
(quet LIVE + SAP DA, vao playlist tong hop + playlist rieng nguon + ban -app, co Referer/Origin cho IPTV).

## Du lieu da doi chieu (goi THAT API trong sandbox)
- Dang nhap khach (trang tu goi khi mo, KHONG can tai khoan):
  `POST /bapi/v1/user/login-guest` body `{ time, keyCert, device:"web" }` -> `{ token (uuid), nickName, expiredTime }`.
  Token nay dung lam `Authorization: Bearer <token>` cho MOI request (dung nhu DevTools).
  `keyCert = md5("gUKxyZ43dZ3t9jmJFM" + time)`, `time` = `YYYY-MM-DDTHH:mm:ss` gio VN (lay tu bundle _app).
  (Da thu goi them /api/Authenticate/token-generate lay JWT roi dung JWT: luc dau chay, vai phut sau API tra
  "System error" cho watching-live-by-id -> bo, dung token khach nhu trang.)
- Danh sach tran: `POST /bapi/v1/player/sport-list` body `{ userName, keyword:"", pageSize:50, page, fromDate:null,
  toDate:null, status:[], includeIdol:true, isHighlight:null }` -> `{ dataList, paging:{totalPages} }`.
  Moi tran: id, beginTime (gio VN, khong kem mui gio), status (1 = live, 0 = sap da), mhn/man, league,
  mhnLogoUrl/manLogoUrl/leagueLogoUrl, sportType (id mon), title, idols[]: { id (so, cung la id tren URL /live/...-<id>),
  title, fullName (ten BLV), image }.
- Link phat 1 BLV: `POST /bapi/v1/player/watching-live-by-id` body `{ userName, uuid: String(idol.id), time, keyCert, device }`
  -> `data.liveUrl` = https://tc-playback.thogoth.pro/live/<guid>.m3u8, `data.webRtcUrl`, `data.status` (3 = dang phat;
  0 = tran sap da, liveUrl "mo truoc" nhung chua phat -> curl timeout).
- CDN `tc-playback.thogoth.pro` CHAN THEO REFERER (thu that): khong Referer hoac Referer = sv1.thexxyz.uk -> 403;
  Referer `https://live.thogoth.pro/` -> 200 + .m3u8 chuan. Moi stream gan referer = THOVANG_PLAYER_URL + "/".
- Mon: 1 Bong da, 2 Quan vot, 11 Bong chuyen, 13 Bong ro, 15 Cau long; id khac (WWE/Boxing...) -> sport "other".

## Da them / sua (co ban sao trong folder `changed-files/`)
- MOI `src/services/thovang.service.js`: login khach -> sport-list (phan trang) -> normalize tran (matchId `thv_<id tran>`,
  detailUrl /live/<slug>-<idol.id>, thoi gian +07:00, logo, mon); tran LIVE goi watching-live-by-id cho tung idol de gan
  commentators/stream (chi nhan data.status > 0); cache 20s + dung lai du lieu tot 15 phut khi loi; getStreamLinks(matchId)
  tra link that luc bam xem (tran sap da -> []).
- `src/services/playlistBuilder.service.js`: import + quet live/upcoming `thovang`, nhanh resolveStreams, timeout 15s.
- `src/utils/playerGet.js`: nhan `Thỏ Vàng TV` / `Thỏ Vàng`, SOURCE_GROUP_ORDER, cong tac bat/tat, streamsFromMatchCard.
- `src/utils/m3uPlaylist.js`: REFERER_CANDIDATES_BY_SOURCE.thovang (player live.thogoth.pro) + getKnownHostReferer cho host
  thogoth.pro + Origin cho dinh dang -app.
- `scripts/source-domains.mjs`, `data/source-domains.txt`, `env.example`: khai bao `thovang` (site sv1.thexxyz.uk) +
  `thovang-player` (live.thogoth.pro) + cac bien THOVANG_*.
- `public/playlists/source-thovang.m3u`, `source-thovang-app.m3u`: file giu cho (workflow tu ghi de).

## Da chay thu (sandbox goi duoc mang toi nguon nay)
- service: 1 tran live co link .m3u8 that, 21 tran sap da; getStreamLinks(live) -> 1 link; getStreamLinks(sap da) -> [].
- buildAggregatedMatches(): tong 183 tran, loc `thovang` ra 9 tran trong cua so 24h (1 live co stream, referer dung).
- buildM3uPlaylist(): tran live ra dung group-title "Thỏ Vàng" + #EXTVLCOPT http-referrer https://live.thogoth.pro/;
  ban -app ra `...m3u8|User-Agent=...&Referer=https://live.thogoth.pro/&Origin=https://live.thogoth.pro`.

## CHUA lam duoc / can ban kiem tra
- Zip khong co thu muc `pages/` (khong thay `pages/api/proxy/hls.js`, `pages/index.jsx`) — neu project that co, them `thovang`
  vao REFERER_CANDIDATES_BY_SOURCE trong proxy (cung gia tri `https://live.thogoth.pro/`) va mau/icon nhom "Thỏ Vàng" o index.jsx.
- Chua chay `generate-playlists:standalone` tron chu de ghi de public/playlists (chi test qua bundle rieng) — workflow tren
  GitHub se tu ghi.
- `sport-list` khong tra ti so -> score de 0-0 (giong cac nguon khac khong co du lieu ti so).

---

# THEM NGUON VUA SAN CO / VSC (vscvn.com) - 21/12/2026

Yeu cau: them nguon moi (request curl HEAD toi station1-global.ebaclofen.org/hls/maya-....m3u8, Origin/Referer https://vscvn.com/) vao du an nhu 1 nguon rieng, key `vuasanco`.

## Du lieu da doi chieu (tu file vuasanco.txt = HTML trang chu vscvn.com)
- Trang goi API cung origin: `GET /api/livestream/matches/?sortCompetition=desc&filter=live` va `GET /api/matches/?...&statuses=LIVE&returnList=info&returnList=livestreams`.
- Moi tran co `livestreams.links[]`: `url` (m3u8 sach, chinh la link trong request curl) + `linkHls` (link ky token co han) + `isStreaming`.
- CDN (ebaclofen.org, losartang.org) nhan Origin/Referer `https://vscvn.com/`.

## Da them / sua (co ban sao trong folder `changed-files/`)
- MOI `src/services/vuasanco.service.js`: lay tran LIVE theo 4 tang du phong (API livestream -> API matches -> JSON nhung trong HTML trang chu -> Chromium headless), lay tran SAP DA tu /api/matches/ (loc statusId=1). Link: BLV "Nha Dai" uu tien `url` sach, `linkHls` lam du phong; BLV khac (VSC) uu tien `linkHls` da ky. Bo link `isStreaming=false`.
- `src/services/playlistBuilder.service.js`: import + goi live/upcoming + nhanh resolveStreams + timeout 15s cho `vuasanco`.
- `src/utils/playerGet.js`: nhan, thu tu nhom (SOURCE_GROUP_ORDER), cong tac bat/tat, lối tat streamsFromMatchCard.
- `src/utils/m3uPlaylist.js`: Referer `https://vscvn.com/` cho `vuasanco` + them Origin cho dinh dang -app.
- `scripts/source-domains.mjs`, `data/source-domains.txt`, `env.example`: khai bao domain `VUASANCO_DOMAIN` (workflow Check Domains tu theo doi).
- `public/playlists/source-vuasanco(.m3u|-app.m3u)`: file giu cho (workflow tu ghi de).

## CHUA lam duoc / can ban kiem tra
- Zip khong co thu muc `pages/` (khong thay `pages/api/proxy/hls.js`, `pages/index.jsx`). Neu project that co file proxy do, them `vuasanco` vao REFERER_CANDIDATES_BY_SOURCE trong do (cung gia tri nhu m3uPlaylist.js) — xem `HUONG_DAN_THEM_VUASANCO.md`.
- Sandbox khong truy cap duoc vscvn.com: logic doc du lieu da chay thu tren du lieu THAT trong file HTML (5 tran live, 2 BLV) nhung chua goi mang that. Sap da: da dung request that (statuses=UPCOMING, returnList lap khoa, phan trang 50/trang) do nguoi dung gui — chay thu voi server gia, chua goi mang that.
- Giai nho/hang 2 (Hong Kong D2, Hai Nam...) hien vao playlist. Muon loc: `LEAGUE_FILTER_SOURCES=xoilac,xoigac,xoiche,vuasanco`.

---

# KIEM TRA LINK MATCHORA (bong da Khan Dai / Nem Bien) - 12/12/2026

Loi: bong da Khan Dai, Nem Bien khong phat duoc tren VLC PC.

- Them `src/utils/matchoraProbe.js`: do link matchora bang dung header VLC gui (Referer + User-Agent); bo link 401/403/404/410 (chi khi da co link matchora khac song, tranh mat sach khi CI bi chan).
- `src/utils/m3uPlaylist.js`: goi buoc kiem tra khi tao playlist; dinh dang -app them Origin cho link matchora cua moi nguon (truoc day Khan Dai bi thieu).
- Xem log workflow dong `[matchora]` de biet ly do. CHUA thu voi link that.
- Bo sung: loai link co doan video la anh PNG (VLC khong phat duoc), log ghi `png-segment`.

---

# THEM NGUON KHAN DAI (khandaia.one) — 26/11/2026

Yeu cau: them nguon Khan Dai (https://khandaia.one/, giao dien NemBienTV) vao du an nhu 1 nguon rieng.

## Nguyen nhan chua co
- `src/services/khandaitv.service.js` van con trong project nhung KHONG duoc goi o playlistBuilder / resolve / playerGet nen khong tran nao cua Khan Dai vao playlist; domain mac dinh con la khandai3.link (da chet — data/source-domains.json ghi domain doi khandai3.link -> khandai2.com -> khandaia.one); scripts/source-domains.mjs con danh dau khandaitv la "retired" nen Check Domains bo qua.

## Da sua (de len git, ghi de) — co ban sao trong folder `changed-files/`
- `src/services/khandaitv.service.js`: domain mac dinh -> https://khandaia.one (doi bang KHANDAITV_DOMAIN hoac `khandaitv=...` trong SOURCE_DOMAINS).
- `src/services/playlistBuilder.service.js`: import khandaitvService; quet tab live + upcoming (24h) cung cac nguon khac; them nhanh khandaitv trong resolveStreams; timeout resolve rieng 18s (du lieu lay qua trinh duyet headless, cache dung chung 20s).
- `src/utils/playerGet.js`: them 'khandaitv' vao SOURCE_LABELS, SOURCE_SHORT ("Khán Đài"), SOURCE_GROUP_ORDER, SOURCE_TOGGLE_LIST; streamsFromMatchCard doc link tu commentators cua khandaitv.
- `pages/api/playlist/resolve.js`: them nhanh source=khandaitv (tran sap da -> lay link luc bam xem).
- `pages/index.jsx`: mau/icon nhom Khan Dai tren web.
- `scripts/source-domains.mjs`: go khandaitv khoi RETIRED_SOURCE_NAMES, khai bao nguon khandaitv (site, autoFix) de workflow Check Domains theo doi/tu sua domain.
- `data/source-domains.txt`, `env.example`: them dong khandaitv=https://khandaia.one va khoi bien KHANDAITV_*.

## Luu y
- Da chay thu pipeline (service -> playerGet -> m3uPlaylist) bang esbuild + du lieu gia dung schema Khan Dai: tran live ra link .m3u8 dung group-title "Khán Đài", tran sap da ra link /api/playlist/resolve. CHUA test voi du lieu that (sandbox khong truy cap duoc khandaia.one).
- Khan Dai bi Cloudflare chan HTTP thuong nen lay du lieu bang trinh duyet headless (doc window.__NUXT__). Neu log Generate Playlists bao "0 tran" cho [khandaitv], dong chan doan trong log se chi ro: ket Cloudflare, domain sai, hay site doi schema (khong con window.__NUXT__).
- Khong xoa file nao. Nhip tao playlist giu nguyen 2 phut/chu ky.

---

# FIX SPORTLINKTV KHONG GHI DUOC LINK TRAN VAO PLAYLIST — 22/11/2026

Loi: tran SportlinkTV tra ra sai form so voi cac nguon khac nen bi rot o playlistBuilder/m3uPlaylist.

## Nguyen nhan
- `homeTeam`/`awayTeam` la chuoi (cac nguon khac la `{ name, logo }`) -> ten tran thanh "Home", logo/loc giai hong.
- Thieu `matchTimeTimestamp`/`dateStr`/`timeStr` -> tran sap da bi loai khoi cua so 24h, gio trong, sort sai.
- Stream DASH (.mpd) khong co field `link` va .mpd khong nam trong `isPlayableStreamUrl` -> bi loc het, tran khong co link.
- Phan `|Referer=...&User-Agent=...` sau link bi cat bo roi vut -> CDN chan hotlink.
- Goi `buildMatchSlug` sai chu ky (3 tham so thay vi 1 object) -> slug sai.

## Da sua (de len git, ghi de) — co ban sao trong folder `changed-files/`
- `src/services/sportlinktv.service.js`: dung form tran chung (homeTeam/awayTeam object, matchTimeTimestamp, dateStr, timeStr, competition, status.isFinished); giu Referer/Origin tu link; link DASH xep truoc HLS; ho tro timestamp epoch; gom code stream thanh 1 ham dung chung cho danh sach + getStreamLinks; khong ghi kenh gia khi tran khong co link.
- `src/utils/playerGet.js`: them `isMpdUrl`, `isPlayableStreamUrl` nhan .mpd, `normalizeStreamList` nhan `playUrl` va dat format `dash`.
- `src/utils/m3uPlaylist.js`: link DASH kem ClearKey ghi them `#KODIPROP` (manifest_type/license_type/license_key); SportlinkTV uu tien DASH neu tran co ca DASH lan HLS.

- Cap nhat 22/11 (lan 2): uu tien DASH hon HLS; tran SAP DA chua co link van duoc ghi vao playlist (set `stream.liveUrl` cho tran chua live + chua co link — truoc do bi loai vi thieu liveUrl).

- Cap nhat 22/11 (lan 3): cua so tran SAP DA cua SportlinkTV 36h (sportlinktv.service.js + playlistBuilder.service.js; doi bang bien moi truong SPORTLINKTV_UPCOMING_HOURS).

- Cap nhat 22/11 (lan 4, CHI ap dung SportlinkTV): tran chua co link hien nhan dem nguoc `⏳ Con N phut` / `⏳ Dang cho link` thay cho "Chua co link — cho cap nhat"; tran vua bong lan ma link chua ve duoc GIU trong playlist toi da 30 phut sau gio da (doi bang SPORTLINKTV_WAIT_MINUTES) roi moi bo. Sua o m3uPlaylist.js (sportlinktvWaitLabel) + sportlinktv.service.js (liveUrl). Nguon khac khong doi.

## Luu y
- Da chay thu pipeline (service -> playlistBuilder util -> m3uPlaylist) bang esbuild + du lieu gia, ca file vlc lan -app: ghi du tran live/sap da. Chua test voi JSON that (sandbox khong truy cap duoc sonujson-v6.pages.dev).
- Khong xoa file nao.
- Nhip tao playlist giu nguyen 2 phut/chu ky (khong quet day hon de tranh pham gioi han cron/commit cua GitHub Actions); link tran SportlinkTV vao playlist o chu ky ke tiep sau khi nguon co link.

---

# GO NGUON RERACE — 21/11/2026

Yeu cau: go bo hoan toan nguon Rerace (rerace.net / weelo / strmfree) khoi project.

## Da sua (de len git, ghi de)
- `src/services/playlistBuilder.service.js`: bo import + goi reraceService (live / upcoming / getStreamLinks), cua so upcoming rieng cua Rerace, timeout resolve, log rieng.
- `src/utils/m3uPlaylist.js`: bo Referer ung vien rerace, che do Origin-only (indianservers), loc link /secure/, gioi han server Rerace, nhanh debug Origin.
- `src/utils/playerGet.js`: bo ten nguon, SOURCE_GROUP_ORDER, cong tac bat/tat nguon, knownCdn weelo.live, nhanh `match.source === 'rerace'`.
- `src/utils/streamDebug.js`: bo che do mac dinh bat debug rieng cho Rerace.
- `src/utils/browserFetch.js`: bo regex bat link weelo.live/<token>/index.html (chi con .m3u8).
- `pages/api/proxy/hls.js`: bo REFERER_BY_SOURCE.rerace, ung vien Referer, uu tien Referer weellz, xoa Referer cho indianservers, nhan dien playlist weelo (index.html / style.css).
- `pages/api/playlist/resolve.js`: bo nhanh `source === 'rerace'`.
- `pages/index.jsx`: bo mau/icon Rerace trong SOURCE_META.
- `pages/api/static-playlist/[file].js`, `scripts/generate-playlists.js`: bo 'rerace' khoi SOURCE_KEYS (khong con source-rerace.m3u).
- `scripts/source-domains.mjs`, `source-domains.example.txt`: bo 5 domain Rerace (rerace, weelo, weellz, taifood-blog, api.ppv.st).
- `env.example`: bo toan bo bien RERACE_*.

## Da XOA (phai xoa tay tren git — xem DELETE_ON_GIT.txt)
- `pages/api/rerace/live.js`, `stream.js`, `debug.js`
- `src/services/rerace.service.js`
- `README_RERACE_FIX.txt`, `README_DEPLOY.txt` (ghi chu rieng cua Rerace)

## Luu y
- Chua chay `next build` / test tren site that (sandbox khong co node_modules, khong co mang). Da kiem tra cu phap (`node --check`) tat ca file .js/.mjs va grep: khong con tham chieu rerace/weelo/weellz/taifood/strmfree/indianservers trong code.
- Bien RERACE_* neu dang dat trong Vercel/Render/GitHub Variables thi co the xoa (khong con tac dung).
- Neu repo con file `public/playlists/source-rerace*.m3u` thi xoa di (project ban dau khong co file nay).
- Cac muc FIX cu ben duoi nhac toi Rerace chi la lich su, khong con dung.

---

# FIX 21/11/2026 — Rerace: "live 0/4 có link" + "events.json 404"

- Từ file curl (HAR): bóng đá giờ phát qua https://strmfree.st/embed/soccer/<slug><res> -> /api/v1/sources/<slug> -> /live-externalcdn/<slug><res>/index.m3u8?_t&_ta&_e&_s&_sa (Referer = trang embed, không Origin).
- `rerace.service.js`: thêm resolveStrmfree() (đọc embed + sources API + script cùng site, tự ghép URL nếu API chỉ trả token rời); referer trả về = URL embed; bật trình duyệt dự phòng cho iframe strmfree.st dù RERACE_KEEP_SECURE không bật.
- events.json 404 (weelo.live gỡ feed F1) không còn báo lỗi; đổi URL mới bằng RERACE_EVENTS_URL.
- `m3uPlaylist.js` + `pages/api/proxy/hls.js`: thêm strmfree.st vào Referer ứng viên (không gửi Origin cho host này).
- CHƯA test trên site thật (sandbox chặn mạng). Nếu vẫn 0 link: GET /api/rerace/debug?id=rr_<id> và gửi trace "strmfree".
# FIX 16/11/2026 (lần 2) — Gà Vàng đổi domain sang https://gavang13.live

- Đổi domain mặc định trong `gavang.service.js`, `scripts/source-domains.mjs`, danh sách Referer ở `m3uPlaylist.js`.
- Thêm log "[gavang] trang chủ ... KHÔNG có .match-card nào ..." để biết nếu domain mới đổi cấu trúc / là SPA render bằng JS.

# FIX 16/11/2026 — Gà Vàng: trận đang live mất link (trước giờ đá vẫn hiện danh sách)

- Triệu chứng khớp code: danh sách trận (trang chủ / API) vẫn đọc được, nhưng trận live không lấy được link thì BỊ BỎ HẲN khỏi playlist.
- `gavang.service.js` (gavangz.net, đọc HTML): (1) href trận tuyệt đối trỏ domain cũ -> dựng lại trên domain đang dùng; (2) đọc link trang chi tiết
  nhiều tầng: cấu trúc cũ -> mọi thuộc tính data-* chứa .m3u8/.flv -> quét regex cả trang (giải mã &quot; \u0026 \/); (3) vẫn không có -> mở bằng
  trình duyệt headless (tối đa GAVANG_BROWSER_MAX=8 trận/lần chạy; tắt GAVANG_BROWSER_FALLBACK=off); (4) log "[gavang] trận live: N, lấy được link: M"
  và "[gavang] KHÔNG lấy được link trận live ..." (HTTP status, tiêu đề, có grid không, số lần thấy m3u8/flv). Domain mặc định gavang13.live (domain mới theo SOURCE_DOMAINS trên git; trước đó gavangz.net).
- `gavang33.service.js`: KHÔNG thay đổi (người dùng xác nhận Gà Vàng 33 vẫn chạy tốt).
- Chỉ sửa file, không xóa file nào.

# FIX 15/11/2026 (lần 7) — Giờ Vàng: đọc BLV trong trang bị hỏng + bỏ luồng của trận khác

- Log "[chọn-link] ... BLV trong trang: (không đọc được)": JSON trong trang viết bằng &quot; nên regex đọc BLV (cả nhãn "Giovang 1 - <BLV>") chưa từng khớp.
  Giờ đọc trên bản đã giải mã. Trận gán BLV X mà trang chỉ có luồng BLV khác (vd trận cũ đã hết giờ, BLV chuyển sang phát môn khác nhưng
  danh sách vẫn ghi tên trận cũ) -> BỎ trận (không ghi kênh phát nhầm). Tắt: GIOVANG_STRICT_BLV=off.
- Môn 'bongchay' (bóng chày) có icon ⚾ thay vì ⚽.

# FIX 15/11/2026 (lần 6) — Giờ Vàng: thêm dòng log chẩn đoán "[giovang][chọn-link]"

- Mỗi trận in 1 dòng: môn, BLV được gán (từ live.json/all.json), danh sách BLV=id luồng có trong trang, link số 1 được chọn, URL trang trận.
  "BLV gán=[TRỐNG]" nghĩa là danh sách trận không có field "blv" -> cần cách khác để biết BLV của trận.

# FIX 15/11/2026 (lần 5) — fixture-detail KHÔNG có link phát

- JSON thật của /api/fixture-detail/<id> chỉ gồm thông tin trận (đội, tỷ số, giải, trạng thái), không có .m3u8/BLV -> bước lần 4 tắt mặc định
  (bật lại: GIOVANG_FIXTURE_API=on). Link phát vẫn nằm trong HTML trang trận (khối blv-xxx / pc_stream_url).

# FIX 15/11/2026 (lần 4) — Giờ Vàng: lấy link từ API fixture-detail

- DevTools: trang trận gọi GET https://live-api.keonhacaitp.one/api/fixture-detail/<id> (id chuỗi, vd en7upowohmwm; Origin/Referer giovang.cam).
  Link trong HTML có thể là bản cache cũ -> `giovang.service.js` gọi thêm API này, ưu tiên link tươi của ĐÚNG BLV được gán, link HTML làm dự phòng.
  Cấu trúc JSON chưa biết chắc nên đọc tổng quát; log "[giovang] fixture-detail <id>: HTTP ..., N link .m3u8, BLV: ...; trường: ..." để chỉnh tiếp.

# FIX 15/11/2026 (lần 3) — Giờ Vàng: tắt mặc định bước trình duyệt bắt link bóng đá

- Log thật: "mở trang bằng trình duyệt xong nhưng không bắt được request .m3u8 nào" -> headless không bắt được link player của trang này, chỉ tốn ~14s/trận.
  Mặc định TẮT (bật lại: GIOVANG_FOOTBALL_BROWSER=on). Bản sửa chính là chọn link theo BLV được gán cho trận (lần 2).

# FIX 15/11/2026 (lần 2) — Giờ Vàng: chọn đúng link theo BLV được gán cho trận

- Log thật: trang trận liệt kê link của NHIỀU BLV (blv-cay, blv-sun, blv-can, blv-mason...), mỗi BLV 1 id luồng. Trước đây code lấy link
  mới nhất/chất lượng cao nhất trong cả trang => trận bóng đá dễ lấy nhầm link của BLV khác (BLV đó không phát trận này) -> lỗi.
- `giovang.service.js`: đọc cặp {key BLV -> link} trong trang, lấy key BLV của trận từ live.json/all.json (field "blv", vd ["blv-can"]) và
  đặt link của ĐÚNG BLV đó lên đầu (trước cả link trình duyệt bắt được). Không tìm thấy BLV trong trang thì giữ thứ tự cũ.
- Log: "[giovang] ...: BLV được gán blv-can -> ưu tiên link ..." hoặc "BLV được gán (...) không có trong trang (trang có: ...)".

# FIX 15/11/2026 — Giờ Vàng: bóng đá không xem được, bóng rổ/bóng chuyền vẫn xem bình thường

- Nguyên nhân (suy ra từ code + playlist, CHƯA test được trên site thật): cùng CDN vcdn.cloud, cùng Referer https://giovang.cam/, chỉ bóng đá hỏng
  => không phải lỗi Referer/domain mà là LINK bóng đá đọc từ HTML trang trận không phải link player thật đang phát.
- `giovang.service.js`: bóng đá mở trang trận bằng trình duyệt, bấm Play, bắt link .m3u8 thật (kèm Referer thật + status); link mở được (status < 400)
  lên đầu (Giovang 1), link đọc từ HTML làm server dự phòng (Giovang 2, 3). Môn khác giữ nguyên cách cũ.
  Domain mặc định giovang.love -> giovang.cam. Tắt: GIOVANG_FOOTBALL_BROWSER=off; chỉnh: GIOVANG_BROWSER_CAPTURE_MS, GIOVANG_FOOTBALL_MAX_SERVERS.
- `m3uPlaylist.js`: bóng đá giữ tới 3 server/trận (môn khác 1); thêm giovang.cam vào danh sách Referer.
- `playlistBuilder.service.js`: timeout resolve Giờ Vàng 18s -> 45s. `scripts/source-domains.mjs`: default giovang.cam.
- Cách đọc log: tìm dòng "[giovang] ... trình duyệt bắt được N link thật" hoặc "KHÔNG bắt được link .m3u8 mở được".
- Chỉ sửa file, không xóa file nào.

# FIX 14/11/2026 (lần 3) — Rerace bóng đá: KẾT LUẬN sau test thực tế

- Trình duyệt Chrome của người dùng: 200. curl từ CÙNG máy/IP, token mới, đủ header (Origin, UA, Sec-Fetch-*): nginx 403 (cả khi bỏ/đủ Origin).
  Token lấy bằng trình duyệt trên Actions: 404 ngay từ IP Actions. => link /secure/ chỉ sống trong phiên trình duyệt thật; không dùng được trong playlist tĩnh.
- Mặc định giờ: ẨN các link /secure/ (RERACE_KEEP_SECURE=1 để ghi lại) và không mở Chromium cho trận bóng đá (đỡ tốn thời gian Actions).
  F1 Rerace (weelo.live) không đổi. Bóng đá xem ở các nguồn khác (Xoilac, Giờ Vàng, Phá Làng...).
- Chưa kiểm chứng được: có phải do HTTP/2 hay dấu vân tay TLS (curl Windows của người dùng chỉ có HTTP/1.1); app IPTV dùng HTTP/2 có thể khác.

# FIX 14/11/2026 — Rerace: debug báo "⚠️404(CI)" (Kosovo vs Israel, cả Server 1 và 2)

- 404 xảy ra NGAY TỪ IP máy chạy Actions (chính máy lấy token) => KHÔNG phải token gắn IP người xem. Nghĩa là CDN không có luồng đó
  (chưa phát / token bị thu hồi sau khi trình duyệt đóng trang / phiên phát đã đóng). Gợi ý debug cũ "nghi gắn IP" chỉ còn áp dụng cho 401/403.
- `browserFetch.js`: trình duyệt giờ ghi lại HTTP status thật của request m3u8 và chờ tới khi có link mở được (2xx/3xx).
- `rerace.service.js`: link mà CHÍNH trình duyệt nhận 4xx/5xx bị bỏ (không ghi ra playlist), thử server kế tiếp; ghi chú vào kênh "🔧 DEBUG Rerace"
  (vd "trình duyệt nhận HTTP 404 từ netanyahu.indianservers.st", "trình duyệt bắt ... status=200 header=[origin,...]").
- `streamDebug.js`: 404 trên link /secure/ cũng dò biến thể header; thêm đoạn đầu nội dung lỗi (body="...") vào dòng "# [debug]".
- Cách đọc: nếu trình duyệt status=200 nhưng CI thử lại sau đó 404 => token chỉ sống khi trang player còn mở (phiên gắn trình duyệt) -> không dùng được trong playlist tĩnh.
  Nếu trình duyệt cũng 404 => luồng chưa có trên CDN lúc đó (thử lại ở chu kỳ sau).

# FIX 13/11/2026 (lần 2) — Rerace: trận live bóng đá (/secure/<token>/) không xem được

- Nghi vấn (CHƯA kiểm chứng): token `*.indianservers.st/secure/<token>/...` gắn IP máy chạy GitHub Actions -> IP khác bị từ chối.
- Vì playlist tĩnh không đổi được token theo IP người xem, cách làm được chỉ bằng file Git là CHO NHIỀU SERVER / TRẬN:
  `rerace.service.js`: RERACE_MAX_SERVERS_OTHER mặc định 1 -> 3, RERACE_BROWSER_TRIES 2 -> 3 (lượt 3 mở embed của server kế tiếp);
  `playlistBuilder.service.js`: timeout resolve rerace 40s -> 60s. Người xem thử "Server 1/2/3" để chọn server chạy được.
- `m3uPlaylist.js`: link /secure/ VẪN được ghi (RERACE_KEEP_SECURE mặc định bật; đặt 0 để ẩn các link này).
- Nếu cả 3 server vẫn lỗi => token đúng là gắn IP; cần server lấy link lúc bấm xem (api/playlist/resolve), không làm được chỉ với Git.
- DEBUG Rerace (mặc định BẬT, tắt: RERACE_DEBUG=off hoặc PLAYLIST_DEBUG=off): mỗi kênh Rerace được thử mở từ máy chạy Actions
  đúng như app (chỉ Origin taifood-blog.asia, không Referer) rồi gắn vào TÊN KÊNH + dòng "# [debug]" trong file .m3u:
    ✅                         mở được từ IP máy chạy Actions (kèm IP-CI=<ip>) -> nếu bạn vẫn không xem được: token gắn IP, hoặc app của bạn không gửi header Origin
    ⚠️403(CI)·mọi-header-đều-chặn   CDN chặn mọi kiểu header -> token hết hạn/bị thu hồi/chặn IP
    ⚠️403(CI)·đổi-header-được(X)    lỗi do header; X là kiểu header mở được
    ⚠️token-hết-hạn(CI) / ⚠️timeout(CI) / ⚠️không-phải-video(CI)  tương ứng
  Mở file all.m3u trên GitHub (dạng text) để đọc các dòng "# [debug]"; cuối mỗi nguồn có kênh "🔧 DEBUG Rerace: ..." tóm tắt.
- Chỉ sửa file, không xóa file nào. Không cần sửa .github/workflows.

# ✅ FIX ĐÃ ÁP DỤNG - Chuối Chiên Override Referer

## 🎯 Fix Được Áp Dụng

Project này **ĐÃ CÓ FIX** cho lỗi Chuối Chiên không xem được trên app IPTV.

### **3 File Đã Sửa:**

1. ✅ **src/utils/m3uPlaylist.js**
   - Thêm hàm `getOverrideReferer()`
   - Call hàm trong `resolveIptvReferer()`
   - Thêm log warning khi fallback

2. ✅ **.github/workflows/validate-and-generate.yml**
   - Thêm 2 env var:
     - `CHUOICHIENTV_IPTV_REFERER`
     - `CHUOICHIENTV_PLAYER_DOMAIN`

3. ✅ **env.example**
   - Thêm hướng dẫn + biến referer override

---

## 🚀 Quick Deploy (2 Bước)

### **Bước 1: Install Dependencies**
```bash
npm install
# hoặc
npm ci
```

### **Bước 2: Set GitHub Secrets**

**Settings** → **Secrets and variables** → **Actions** → **New repository secret**

Thêm **2 secrets:**

| Name | Value |
|------|-------|
| `CHUOICHIENTV_IPTV_REFERER` | `https://live.chuoichien.tv/` |
| `CHUOICHIENTV_PLAYER_DOMAIN` | `https://live.chuoichien.tv/` |

---

### **Bước 3: Push & Trigger**

```bash
git add .
git commit -m "Deploy: Fixed Chuối Chiên referer"
git push
```

Sau đó:
- GitHub → **Actions** → **Generate Playlists** → **Run workflow**
- Chờ 2-5 phút

---

## ✅ Kiểm Tra Fix Hoạt Động

**Log workflow:**
- Actions > workflow > step "Generate playlists"
- Tìm: `[m3uPlaylist] Dùng override referer từ CHUOICHIENTV_IPTV_REFERER`

**File .m3u8:**
```bash
curl -s https://raw.githubusercontent.com/.../all.m3u | grep -B2 -A2 "Chuối Chiên"
```

Expected:
```
#EXTVLCOPT:http-referrer=https://live.chuoichien.tv/
#EXTVLCOPT:http-user-agent=Mozilla/5.0...
https://gckc0525.edgemaxcdn.org/live/chuoichao/playlist.m3u8
```

**Test app IPTV:**
- Import file .m3u8
- Play trận Chuối Chiên
- Nên phát được ✅

---

## ⚠️ Lưu Ý (cập nhật 26/09/2026 — QUAN TRỌNG)

- **Referer nguồn Chuối Chiên KHÔNG cố định, đổi theo TỪNG PHIÊN** (đã xác
  nhận 2 lần bằng DevTools ra 2 domain khác hẳn nhau: `live.chuoichien.tv`
  và `fhd-01.cctvsignal.xyz`) — vì link CDN thật đi qua 1 domain wrapper
  ngẫu nhiên (`*.100ycdn.com`), domain player nhúng phát sinh token cũng
  đổi theo. **Set cứng 1 giá trị vào `CHUOICHIENTV_IPTV_REFERER` chỉ đúng
  cho phiên lúc bạn lấy DevTools, phiên sau rất dễ lại lỗi y hệt.**
- **Khuyến nghị: KHÔNG set `CHUOICHIENTV_IPTV_REFERER`/`CHUOICHIENTV_PLAYER_DOMAIN`
  nữa — xoá 2 secret này đi.** Code đã tự dò Referer thật bằng trình duyệt
  headless mỗi lần workflow chạy (mỗi 2 phút), đúng theo phiên hiện tại,
  đáng tin hơn hẳn 1 giá trị hardcode. Nếu tự dò thất bại (site chặn IP CI),
  code tự rơi về thử lần lượt danh sách ứng viên đã biết (gồm cả 2 domain
  nêu trên) — xem `REFERER_CANDIDATES_BY_SOURCE` trong
  `src/utils/m3uPlaylist.js` và `pages/api/proxy/hls.js`.
- Chỉ nên set override 2 biến này khi cần ép tạm 1 giá trị để debug, và nhớ
  xoá lại sau khi xong.

---

## 📝 Các File Gốc (Tham Khảo)

Nếu muốn hiểu chi tiết:
- `QUICK_START.md` - Giải pháp nhanh gọn
- `PATCH_INSTRUCTIONS.md` - Chi tiết code từng chỗ

---

## 🎉 Chúc Bạn Thành Công!

Nếu vẫn có lỗi:
1. Kiểm tra GitHub Secrets đã set đúng chưa
2. Kiểm tra workflow log có message override referer chưa
3. Kiểm tra referer mới từ DevTools (có thể đã đổi)


---

## 27/10/2026 — Phá Làng: trận live (lilive1.eu.cc / pull.digitalcdn.net) không xem được

- `src/services/phalang.service.js`: Referer mặc định của link = `https://phalang.live/` (đúng thứ trình duyệt gửi cho CDN khác domain), không dùng URL trang xem trận tự ghép nữa. Với link không phải digitalcdn (vd lilive1.eu.cc) xuất thêm bản dự phòng `Server N-B` KHÔNG gửi Referer/Origin (chỉ User-Agent) để 1 trong 2 kiểu chắc chắn khớp CDN. Tắt bằng `PHALANG_NOREFERER_VARIANT=off`.
- `src/utils/m3uPlaylist.js`: bản `noReferer` thật sự không ghi Referer/Origin (bỏ qua cả override/dò); số server tối đa/trận Phá Làng mặc định 3 -> 5 (`PHALANG_MAX_SERVERS`).
- Không xoá file nào.

### Cập nhật 27/10/2026 (lần 2)
- lilive1.eu.cc trả `{"error":"Stream not found"}` -> link chết, không phải lỗi header. Bỏ bản `Server N-B` (mặc định tắt, bật lại bằng `PHALANG_NOREFERER_VARIANT=on`).
- `phalang.service.js`: dò link (trừ digitalcdn) và bỏ link chắc chắn chết (404 / không phải m3u8); lỗi mạng/403/5xx thì giữ. Tắt: `PHALANG_PROBE_ALIVE=off`.
- `playlistBuilder.service.js`: trận Phá Làng live không còn link sống thì không rơi về link chết trong danh sách.

### Cập nhật 27/10/2026 (lần 3)
- Curl DevTools thật: Referer = URL đầy đủ trang xem trận + Origin phalang2.live -> `phalang.service.js` dùng lại URL trang xem trận làm Referer (không còn dùng `https://phalang2.live/`).

### Cập nhật 27/10/2026 (lần 4)
- Mỗi trận Phá Làng chỉ xuất tối đa 2 server (Server 1, Server 2) — `PHALANG_MAX_SERVERS` mặc định 2 (đặt 1 nếu chỉ muốn 1 kênh/trận).

### Cập nhật 27/10/2026 (lần 5)
- Mỗi trận Phá Làng chỉ xuất 1 kênh — `PHALANG_MAX_SERVERS` mặc định 1 (đặt 2 nếu muốn Server 1 + Server 2).

### Cập nhật 27/10/2026 (lần 6)
- `m3uPlaylist.js`: tên kênh Phá Làng bỏ đuôi "Server N" khi chỉ xuất 1 kênh/trận (không còn ngoặc trống nếu không có tên BLV).

---

## 31/10/2026 — Domain cũ đã chuyển hướng/bị 403 nhưng Generate vẫn quét domain cũ (Xôi Lạc mất trận live)
- Log: `[xoilac] lỗi mở trang nhúng https://xl365.domainkqt.cc/... (Referer https://xoilacvbx.tv): ... 403`.
- Gốc lỗi: domain Xôi Lạc chỉ đọc 1 lần lúc khởi động + Referer cứng domain cũ; Check Domains không đổi khi domain cũ "còn sống"/403.
- `src/utils/liveDomains.js` (MỚI): nhớ domain thật học lúc chạy, đọc lịch sử domain, nhờ Check Domains dò lại.
- `src/services/xoilac.service.js`: theo redirect + domain dự phòng, Referer/Origin = domain đang sống, bỏ domain cũ cứng, tự dò khi trang nhúng 403.
- `src/utils/m3uPlaylist.js`, `pages/api/proxy/hls.js`: bỏ `xoilacxcw.tv` cứng.
- `scripts/resolve-redirects.mjs`, `scripts/expand-source-domains.mjs`, `scripts/source-domains.mjs`: báo `unhealthy_keys` (cờ `plainHttp`).
- `scripts/check-domains.mjs`: `FORCE_DISCOVER`, `EXCLUDE_DOMAINS`, `BLOCKED_AUTO_SWITCH`; ứng viên phải xác minh đủ.
- `.github/workflows/validate-and-generate.yml`: gọi Check Domains cả khi domain bị lỗi/403 (restart_generator=true).
- `.github/workflows/check-domains.yml`: thêm ô `force_discover`, `exclude_domains`.
- Chi tiết: CHECK_DOMAINS.md mục 0g. Không xoá file nào.


---
## 08/11/2026 — Thêm nguồn Rerace F1 (rerace.net)
- MỚI: `src/services/rerace.service.js`, `pages/api/rerace/live.js`, `pages/api/rerace/stream.js`.
- Đăng ký thêm (chỉ thêm dòng, không xoá): `playerGet.js`, `playlistBuilder.service.js`, `pages/api/playlist/resolve.js`, `pages/api/proxy/hls.js`, `m3uPlaylist.js`, `env.example`, `source-domains.example.txt`, `scripts/source-domains.mjs`.
- Parser trang chủ đã test trên file `nguon_F1.txt` thật (6 session F1 + thẻ trận).
- ĐÃ XÁC NHẬN schema (mẫu user gửi 08/11/2026): `weelo.live/feed/events.json` (events[].sessions[startsAt,endsAt], streams[]), `api.ppv.st/api/streams` (iframe + substreams, embed taifood-blog.asia). Mặc định chỉ series f1 (RERACE_SERIES).
- Header thật (curl DevTools): feed/ppv gửi Origin+Referer rerace.net; trang player weelo.live/<hash>/index.html gửi Origin+Referer weellz.live (RERACE_PLAYER_ORIGIN). Có thêm https://www.rerace.net/data/f1-schedule.json (chưa dùng).
- CHƯA XÁC NHẬN: phần tử của `events[].streams[]` (mẫu đều rỗng), `players/state.json` và Referer CDN. Link m3u8 được quét chịu lỗi; không thấy thì trả rỗng.
- (08/11/2026, theo app JS của rerace) Luồng phát: events[].streams[] = {id:"...-srcNNN", label, language, url:<iframe weellz.live>, kind:"iframe"} -> iframe gọi weelo.live/<token a-p>/index.html (Origin/Referer weellz.live), nhiều khả năng là playlist HLS đặt tên .html.
- Rerace xuất TẤT CẢ server của 1 trận (RERACE_MAX_SERVERS, mặc định 24), mỗi server 1 kênh "Server N - <label>". Chỉ áp dụng cho nguồn rerace, các nguồn khác giữ nguyên.
- Thêm: playerGet.knownCdn 'weelo.live'; proxy HLS nhận diện weelo.live/<token>/index.html là playlist.
- CHƯA XÁC NHẬN: token có xuất hiện trong HTML iframe hay do JS sinh động (nếu JS sinh thì cần thêm bước), và Referer CDN của segment .ts.
- (08/11/2026) Rerace lấy thêm BÓNG ĐÁ từ api.ppv.st/api/streams: mỗi trận = [chính, ...substreams] (iframe taifood-blog.asia/embed/...), nhãn server = source_tag ("HD | Movistar"), sắp xếp 4K/FHD/HD/SD. Mặc định RERACE_SPORTS=f1,motor-sports,football; bỏ bóng rổ + kênh 24/7; môn ngoài F1 chỉ lấy trận trong RERACE_UPCOMING_HOURS=24h tới.
- CHƯA XÁC NHẬN: trang embed taifood-blog.asia có để lộ .m3u8 trong HTML hay phải chạy JS/đòi header riêng.
- (08/11/2026) Bóng đá/môn khác trên rerace: mỗi trận chỉ 1 link chất lượng tốt nhất (RERACE_MAX_SERVERS_OTHER=1); F1 vẫn lấy tất cả server.
- (08/11/2026) Link bóng đá thật có dạng bharat.indianservers.st/secure/<token>/<start>/<end>/.../mono.ts.m3u8 (token ký sẵn). stream.referer = origin trang iframe của từng server.
- (08/11/2026) XÁC NHẬN bằng DevTools: m3u8 bóng đá (bharat.indianservers.st) gửi Origin=https://taifood-blog.asia, Referer=https://taifood-blog.asia/ -> thêm RERACE_EMBED_ORIGIN vào danh sách Referer. Còn mở: token /secure/ có gắn IP không; link có nằm sẵn trong HTML embed không.
- (08/11/2026) ppv cũng có F1 (category Motorsports, tag "Formula 1", ~16 server theo ngôn ngữ, uri f1/2026/brazil/race): server ppv được gộp vào session weelo cùng giờ (±45 phút), bỏ bản trùng. Embed bóng đá dạng https://taifood-blog.asia/embed/<league>/<yyyy-mm-dd>/<home>-<away> (+ _540p là bản SD).

---

# Rerace (08/11/2026) — hoàn thiện nguồn bóng đá

- `src/services/rerace.service.js`: thêm `extractM3u8()` + `scanEmbed()` quét trang embed `taifood-blog.asia/embed/<giải>/<ngày>/<nhà>-<khách>`:
  m3u8 tuyệt đối / `\/` / tương đối, base64 (`atob(...)`, `"aHR0c..."`), `<iframe src>`, `<script src>` cùng site, endpoint `fetch()`/api trong script;
  thử lần lượt Referer rerace.net -> taifood-blog.asia -> weellz.live. Luồng F1 (weelo.live/<token>/index.html) giữ nguyên.
- `pages/api/rerace/debug.js` (MỚI): `GET /api/rerace/debug?id=<matchId>` trả trace từng bước (HTTP status, số byte, m3u8 tìm được).
  Nếu trận bóng đá vẫn ra 0 link, mở endpoint này để biết trang embed trả 403 (chặn Referer), trang trống, hay link nằm trong JS/API khác.
- Chưa xác nhận được mã nguồn thật của trang embed (site chặn bot) -> nếu cần, dán kết quả `/api/rerace/debug` để chỉnh tiếp.

---

# Rerace F1 (08/11/2026) — hoàn thiện luồng weelo.live (từ DevTools)

Chuỗi thật: `events.json -> streams[].url = https://weellz.live/beta?stream=<token>&r=1`
-> master `https://weelo.live/<token>/index.html` (#EXTM3U, không có đuôi .m3u8)
-> playlist con/âm thanh đặt tên giả `<token>/tracks-v3a1|v2a1|a1/style.css`
-> segment đặt tên giả `https://weelo.live/ingest/<uuid>/IMG_xxxx.jpg|png|webp`
-> key AES `https://rewnd.live/k/<token>-<time>?t=...`. Mọi request mang Origin/Referer = https://weellz.live.

- `src/services/rerace.service.js`: `weeloTokenOf()` lấy token ngay từ `?stream=` của iframe, tự dựng `weelo.live/<token>/index.html`, kiểm tra `#EXTM3U`
  (404/410 = chưa phát -> bỏ; lỗi mạng/403 vẫn giữ link). Không cần đọc HTML trang iframe nữa. Bước quét embed/bóng đá giữ nguyên làm dự phòng.
- `pages/api/proxy/hls.js`:
  1. nhận diện playlist đặt tên `*/tracks-*/style.css` (trước đây bị coi là CSS nhị phân -> hls.js lỗi);
  2. segment `/ingest/<uuid>/IMG_*.jpg|png|webp` trả `Content-Type: video/mp2t` + cắt "header ảnh" nếu có trước dữ liệu TS (không có/đã mã hoá AES -> giữ nguyên);
  3. host weelo.live / weellz.live / rewnd.live (kể cả key AES) ưu tiên Referer+Origin = weellz.live.

---

# Rerace — theo dõi domain (09/11/2026)

- `scripts/source-domains.mjs`: thêm 4 domain phụ vào danh sách quét (chỉ quét + báo cáo, không tự đổi): `rerace-weelo` (weelo.live), `rerace-player` (weellz.live), `rerace-embed` (taifood-blog.asia), `rerace-ppv-api` (api.ppv.st). Trang `rerace` đã có từ trước.
- `source-domains.example.txt`: thêm 4 dòng tương ứng. Dán vào biến GitHub SOURCE_DOMAINS để workflow Check Domains báo cáo 4 domain này.
- KHÔNG cần sửa `.github/workflows`: `expand-source-domains.mjs` mở mọi nguồn trong SOURCES thành biến môi trường chung.

---

# Rerace — cho bằng các nguồn cũ (09/11/2026)

- `scripts/source-domains.mjs`: bật `autoFix` cho `rerace` (candidates: www.rerace.net, rerace.net). Domain đổi/chuyển hướng sang domain đúng nguồn (nội dung có "rerace" hoặc tên miền chứa "rerace") thì Generate Playlists tự dùng ngay, Check Domains tự ghi vào SOURCE_DOMAINS. Trang đỗ tên miền/rao bán/cá cược bị từ chối. Không đặt `plainHttp` nên 403 Cloudflare từ IP runner KHÔNG bị coi là hỏng.
- `pages/api/static-playlist/[file].js` + `scripts/generate-playlists.js`: thêm `rerace` vào SOURCE_KEYS -> link tĩnh `source-rerace.m3u` dùng được qua route này.
- `pages/index.jsx`: thêm màu/biểu tượng riêng cho Rerace trong SOURCE_META.

---

# Rerace — ít trận "sắp diễn ra" trong playlist (09/11/2026)

Log: `rerace:upcoming: 19 trận` nhưng playlist chỉ có 1. Nguyên nhân: `rerace.service.js` trả TẤT CẢ session F1 còn lại của mùa (không giới hạn thời gian),
còn `playlistBuilder.service.js` chỉ giữ trận bắt đầu trong 72h tới -> các session chặng xa bị lọc (đúng thiết kế, nhưng cửa sổ cứng và không có log lý do).
- `src/services/playlistBuilder.service.js`: cửa sổ tách theo môn — F1 `RERACE_F1_UPCOMING_HOURS` (mặc định 168h), môn khác `RERACE_UPCOMING_HOURS` (mặc định 24h); thêm log
  `[playlist-builder] rerace upcoming: giữ X/Y (ngoài cửa sổ..., loại môn..., loại giải..., trùng...)` kèm trận sớm nhất nằm ngoài cửa sổ.
- `env.example`: thêm `RERACE_F1_UPCOMING_HOURS`.

## 09/11/2026 — Rerace: playlist chỉ còn 1 trận dù quét được 19 trận upcoming
- Nguyên nhân: `playlistBuilder.service.js` cắt session F1 ở 168h (7 ngày) -> chặng F1 kế tiếp cách >7 ngày bị loại hết, chỉ sót 1 trận bóng đá.
- Sửa: `RERACE_F1_UPCOMING_HOURS` mặc định 168h (đặt vd 2160 nếu muốn lấy hết session F1 còn lại); bóng đá giữ `RERACE_UPCOMING_HOURS` (mặc định 24h).
- Đổi tên nhóm/nhãn nguồn từ "Rerace F1" -> "Rerace" (`playerGet.js` SOURCE_LABELS/SOURCE_SHORT/SOURCE_TOGGLE_LIST, `scripts/source-domains.mjs`).

## 09/11/2026 — Xôi Chè: quét OK 36+10 trận nhưng playlist 0 trận
- Log: bộ lọc giải bỏ 11/13 trận bóng đá upcoming (Friendlies, giải nữ, J-League Cup...), còn 2 trận (AFCON Qualification, UEFA Nations League); rồi `playlistBuilder.service.js` loại nốt 2 trận này vì cửa sổ 48h + yêu cầu giờ bóng lăn phải ở tương lai.
- Sửa: cửa sổ xoiche mặc định 72h (`XOICHE_UPCOMING_HOURS`), giữ trận quá giờ tối đa 180 phút mà site còn "scheduled" (`XOICHE_UPCOMING_GRACE_MIN`).
- Thêm log `[playlist-builder] <nguồn> upcoming: giữ x/y (ngoài cửa sổ, loại môn, loại giải, trùng) + trận sớm nhất ngoài cửa sổ` cho MỌI nguồn để lần sau thấy ngay trận bị loại ở bước nào.
- Muốn giữ cả "Friendlies" (giao hữu): đặt `LEAGUE_ALLOW=friendlies` (hoặc thêm `,friendlies` nếu đã có giá trị).

## FIX 16/11/2026 — Gà Vàng không hiện trận live (domain gavang13.live)
- Nguyên nhân: trang chi tiết trận đổi cấu trúc. Link phát không còn nằm trong `#commentators-grid .commentator-card[data-stream-url]`
  mà nằm trong iframe `https://playyyz4.cc/e?hls=<m3u8 đã mã hóa %3A%2F>&flv=<flv>&cdn=tencent...`. Regex cũ tìm `.m3u8` thô nên không thấy
  => trận live không có link bị loại hết.
- Sửa `src/services/gavang.service.js`: đọc hls/flv từ iframe (giải mã %), quét thêm chuỗi đã giải mã %, lấy thêm các server BLV ở
  `/truc-tiep/<slug>/link/N/`, nhận cả link `/basketball/`, đổi selector của trình duyệt headless.
- Log gọn: chỉ in 1 dòng "[gavang] N trận chưa có BLV (bị bỏ), X/Y trận live có link". Muốn xem chi tiết từng trận: đặt GAVANG_DEBUG=on.
- Giảm tải (log timeout 8000ms / "quá 90s không phản hồi"): chỉ vào trang chi tiết các trận live ĐÃ có BLV trên trang chủ, bỏ trận trùng lặp,
  tối đa 4 trang /link/N/ mỗi trận, headless tối đa 3 trận/lần (GAVANG_BROWSER_MAX), hết 60s thì dừng và giữ kết quả đã lấy.

## FIX 16/11/2026 (lần 3) — Gà Vàng (gavang13.live) vẫn không hiện link trận đang live
(Chỉ Gà Vàng — KHÔNG đụng Gà Vàng 33 / gavang33.service.js.)
- API `seo.alpro-api-service.com/v1/match-details?uuid=...` chỉ trả tỉ số/odds/thống kê, KHÔNG chứa link phát. Link nằm ở iframe player
  `https://playyyz4.cc/e?hls=<m3u8>&flv=<flv>` -> CDN `playback.livetl004.com/live/<id>.m3u8|.flv`.
- `gavang.service.js`:
  1. Quét link: giải mã TỪNG token `%3A%2F` (bản cũ decodeURIComponent cả trang, gặp "%" lẻ là hỏng -> không bắt được link mã hóa), bỏ URL trang player.
  2. Trang chi tiết gửi kèm Referer; nếu iframe player không kèm hls=/flv= thì mở thẳng iframe và quét link trong đó.
  3. Không còn bỏ qua trận live không có ảnh BLV trên thẻ (trước đây có 1 trận có BLV là các trận kia bị bỏ hẳn). `GAVANG_ONLY_BLV=on` để quay lại kiểu cũ.
  4. Nhận trận live rộng hơn (class có "live", trạng thái 1H/2H/HT/ET..., có phút thi đấu).
  5. `getStreamLinks()` (builder gọi sau) đặt lại hạn 25s + ngân sách headless và dùng cache 3 phút (trước đây scanDeadline cũ đã hết hạn nên trả rỗng).
  6. Log chẩn đoán mặc định BẬT cho tối đa 3 trận không lấy được link (kèm URL iframe).
- Referer/Origin phát link: thêm `https://playyyz4.cc/` (origin iframe thật, đổi bằng `GAVANG_PLAYER_DOMAIN`) lên đầu ở `m3uPlaylist.js` và `pages/api/proxy/hls.js`;
  link lấy từ iframe còn gắn sẵn `referer` đúng origin iframe.
- `playlistBuilder.service.js`: timeout resolve cho gavang 25s (mặc định 4,5s không đủ khi phải tải lại trang chi tiết).

## FIX 19/11/2026 — Xôi Chè (xoiche.live) không lấy được link các trận live
- Trang trận hiện có bộ chọn chất lượng FHD/HD/SD và nạp luồng SAU khi tải ("Đang tải luồng phát..."), nên link không còn chắc nằm ở field `stream_url`.
  Bản cũ chỉ đọc `stream_url` -> trận live không có link bị chuyển thành "Chờ BLV" rồi mất khỏi tab live.
- Sửa `src/services/xoiche.service.js`:
  1. Quét SÂU mọi field của BLV tìm link .m3u8/.flv (hls_url, fhd/hd/sd, object/mảng lồng nhau...), ưu tiên FHD > HD > SD, bỏ rtmp/backup/push.
  2. Cờ `is_live=false` của BLV: nếu trận site báo 'live' mà không còn link nào thì thử lại bỏ qua cờ (đặt `XOICHE_STRICT_LIVE=on` để tắt).
  3. Trận live mà danh sách không có link: thử vài API chi tiết `/api/matches/<id>/...` (quét sâu), rồi mở trang trận bằng trình duyệt headless
     (kèm `?blv=`) và bắt request .m3u8 player gọi. Giới hạn: `XOICHE_BROWSER_MAX` (mặc định 4 trận/lượt), `XOICHE_RESOLVE_BUDGET_SEC` (mặc định 55s),
     `XOICHE_BROWSER=0` để tắt trình duyệt. Kết quả nhớ 3 phút (thất bại nhớ 1 phút).
  4. Log chẩn đoán "[xoiche] KHÔNG lấy được link trận live ..." (HTTP của từng API đã thử, keys + mẫu field BLV) tối đa 3 trận/lượt.
- (19/11/2026, bổ sung sau khi có HTML trang trận thật) Link nằm trong `__NUXT_DATA__` của TRANG TRẬN: `data['match-detail-<slug>'].match.commentator_streams[].stream_url`
  = `https://livecdn321.cdnfastter.xyz/live/live_xxx/index.m3u8?token=...&expires=...` (CDN mới cdnfastter.xyz, có token). Danh sách trang chủ/lịch không kèm link này.
  -> `xoiche.service.js` giờ GET thẳng trang trận (axios, không cần trình duyệt), giải mã `__NUXT_DATA__` và lấy link; API đoán + trình duyệt chỉ còn là dự phòng.
  Player của site đặt `referrerpolicy="no-referrer"` nên link xoiche KHÔNG còn bị ép Referer cứng (m3uPlaylist tự dò [không Referer, site]).
- (19/11/2026) Log "Quét nguồn xoiche:live: 0 trận" dù có trận live: `leagueName()` lấy country của đội nhà = 'intl' (Corinthians) nên Serie A Brazil bị đổi thành
  "Serie A (giai khac)" và bị bộ lọc giải nhỏ loại. Sửa: lấy country KHÁC 'intl' của bất kỳ đội nào; Serie A id 99 = "Brazilian Serie A" (được giữ).

## 19/11/2026 — Tổng kết trạng thái từng nguồn khi generate (CHỈ log, không đụng playlist)
- `scripts/generate-playlists-standalone.mjs`: cuối mỗi lượt quét in bảng từng nguồn: ✅ OK / ⚠️ CẢNH BÁO / ❌ LỖI / ⚪ TRỐNG, kèm số trận live có link/tổng, sắp đá và LÝ DO
  (lấy từ chính các dòng log lỗi của nguồn đó, vd "0 trận live có link", "quá 90s không phản hồi", "KHÔNG lấy được link trận live ...").
- Hiện cả trong GitHub Step Summary (ghi khi số liệu đổi) và annotation ::error/::warning trên trang chạy workflow (chỉ khi trạng thái ĐỔI, không spam mỗi 2 phút).
- KHÔNG ghi bất cứ thông báo nào vào file .m3u / tên kênh / link trận — app IPTV không thấy gì thêm.

## 19/11/2026 — Ghi chú quy tắc (FILE MỚI)
- `HUONG_DAN_DEPLOY.md` (file mới): ghi chú ngắn — mỗi lần fix xong tự tạo folder `changed-files/` chứa file sửa + file mới (giữ nguyên đường dẫn), không xóa file, đóng gói zip.
- (19/11/2026) Bảng tổng kết: giữ tới 600 ký tự mỗi dòng lỗi (trước 220) để không cắt mất phần chẩn đoán như "HTTP 200...".

## FIX 19/11/2026 — Xôi Chè bị lọc mất trận ASEAN Club Championship (vd Công an Hà Nội vs Johor DT)
- `src/utils/leagueFilter.js`: tên giải có chữ "championship" dính BLOCK_LEAGUE (để chặn English Championship = hạng 2 Anh) nên bị loại
  TRƯỚC khi tới bước ALLOW ("bỏ N trận giải nhỏ: ASEAN Club Championship"). Thêm `FORCE_ALLOW` (ASEAN Club Championship / Shopee Cup / ASEAN Championship):
  bỏ qua bước chặn giải nhưng VẪN áp bước chặn đội nữ/trẻ (U21, B, II...). English Championship vẫn bị chặn như cũ; bản nữ của ASEAN Club vẫn bị loại.
- Áp dụng chung cho các nguồn đang bật lọc giải (mặc định xoilac, xoigac, xoiche).

## FIX 19/11/2026 (lần 3) — Gà Vàng bị lọc mất trận Công an Hà Nội vs Johor DT (gavangz.link/truc-tiep/cong-an-ha-noi-fc-vs-johor-darul-tazim-fc-ngay-19-11-2026)
- Bộ lọc giải (`src/utils/leagueFilter.js`) áp cho Gà Vàng khi `LEAGUE_FILTER_SOURCES` có `gavang` hoặc `all`. Gà Vàng đặt tên giải khác Xôi Chè
  (vd \"AFC Champions League Two\" dính luật `league two`, tên có \"Championship\"...) nên trận bị loại ở bước CHẶN trước khi tới ALLOW.
- Mở rộng `FORCE_ALLOW`: ASEAN Club*/ACCC/AFF Club/Cúp C1-C2 Đông Nam Á/Cúp C1-C2 châu Á/AFC Champions League Two|2|Elite/ACL2/AFC Cup/Cúp CLB châu Á.
- Sửa thêm: FORCE_ALLOW trước đây bỏ qua cả luật nữ/trẻ trong tên giải (\"... Women\" lọt) -> thêm `BLOCK_ALWAYS` luôn loại nữ/trẻ/futsal/esports.
- English Championship, League Two, Hạng 2, Serie C... vẫn bị chặn như cũ (đã chạy thử).
- Nếu vẫn mất trận: xem log `[leagueFilter:gavang] bỏ N trận giải nhỏ: <tên giải> [lý do]`, rồi thêm tên giải vào biến `LEAGUE_ALLOW` (không cần sửa code).

## 19/11/2026 (lần 4) — Gà Vàng: loại cả trận sắp đá chưa có BLV (theo yêu cầu)
- `src/services/gavang.service.js`: trận live không có BLV/link vốn đã bị bỏ; giờ trận SẮP ĐÁ mà thẻ trận chưa có ảnh BLV cũng bị bỏ.
  Nếu không trận sắp đá nào có ảnh BLV thì giữ nguyên + log cảnh báo (tránh mất sạch khi site đổi giao diện). Tắt: `GAVANG_UPCOMING_NEED_BLV=off`.
- Lưu ý: tên giải \"Asean Club Championship Shopee Cup\" đã test -> bộ lọc giải GIỮ (FORCE_ALLOW). Nếu trận Công an Hà Nội vs Johor DT vẫn mất, nguyên nhân
  không phải bộ lọc giải: xem log `[gavang] ... trận chưa có BLV (bị bỏ)` / `bỏ ... trận \"live\" đã quá giờ` / `KHÔNG lấy được link trận live`.

---

# THEM NGUON NEMBIENTV (nembientv.com) — 09/12/2026

Cung engine/CMS voi Khan Dai (cms-schedule.json, /api/cms-match-live, /truc-tiep/<id>?kd_source=1 -> streamUrl, CDN play.saigon8386.live) nen them lam nguon RIENG 'nembientv' (group-title "Ném Biên").
- `src/services/nembientv.service.js` (MOI): ban sao khandaitv.service.js, doi domain mac dinh https://nembientv.com (NEMBIENTV_DOMAIN), source 'nembientv', tien to id `nb_`.
- `src/services/playlistBuilder.service.js`, `src/utils/playerGet.js`, `pages/api/playlist/resolve.js`, `pages/index.jsx`: noi nguon moi (live + upcoming + resolve + nhan/nhom).
- `scripts/source-domains.mjs`, `data/source-domains.txt`, `env.example`: khai bao domain; bo tu khoa 'nembien' khoi khandaitv de Check Domains khong nham 2 nguon.
- CHUA test voi du lieu that (sandbox khong truy cap duoc nembientv.com). Neu log bao "0 tran" cho [nembientv] thi xem dong chan doan (Cloudflare / schema).
- 1 tran co the xuat hien ca o Khan Dai va Ném Biên (cung CMS) -> hai kenh trung noi dung trong all.m3u.
- Them Referer ung vien nembientv trong pages/api/proxy/hls.js + src/utils/m3uPlaylist.js (CDN nhan Origin/Referer https://nembientv.com/).

---

# GO PHAN SERVER/VPS — 09/12/2026 (chi deploy len GitHub, khong VPS/Vercel)

Pipeline thuc te chi can scripts/ + src/ + data/ (da kiem tra chuoi import cua generate-playlists-standalone.mjs: khong file nao thieu).
- Da XOA: pages/ (web + toan bo pages/api/*, ke ca proxy HLS), lib/, styles/, next.config.js, tailwind.config.js, postcss.config.js,
  HUONG_DAN_DEPLOY.md, HUONG_DAN.txt, scripts/generate-playlists.js (ban cu goi server), src/utils/proxyUrl.js, src/services/playlistCache.service.js.
- `scripts/generate-playlists-standalone.mjs`: bo PROXY_BASE_URL + sinh "-proxy.m3u" + ghi "<nguon>-referer.json" (chi dung cho proxy HLS).
- `.github/workflows/validate-and-generate.yml`: bo bien PROXY_BASE_URL. `env.example`: bo huong dan Vercel/VPS/Docker. `package.json`: bo scripts dev/build/start/generate-playlists.
- Referer ung vien trong src/utils/m3uPlaylist.js GIU NGUYEN (playlist tinh van dung).

---

# GO NGUON BANH DA TV — 12/12/2026
- Da xoa banhdatv.service.js va moi tham chieu (playlistBuilder, playerGet, m3uPlaylist, source-domains, env.example). Ly do: khong lay duoc danh sach tran (/live chi tra delta).

# FIX XOI GAC — 12/12/2026 (site doi sang Coichua TV)
- Loi: "trinh duyet khong doc duoc focusMatchesData" (title Coichua TV). Trang moi la Nuxt 3, khong con focusMatchesData.
- Sua: `xoigac.service.js` thay bang ban dung engine Xoi Che (doc __NUXT_DATA__ / API /api/matches/?date=..., id xg_). Ban cu giu o `xoigac.service.legacy.js` (khong import). Mac dinh domain https://xoigac.top, header X-Site = xoigac (doi bang XOIGAC_SITE_ID).
- Chua test voi host that. Neu log [xoigac] bao 0 tran/401/403, gui log cho minh.
- (12/12/2026, sau curl that) CDN link phat: dah1.flyzjg.com/live/<id>.m3u8 can Referer + Origin https://xoigac.top -> `m3uPlaylist.js`: xoigac thu Referer site truoc, them Origin cho xoigac.
- (12/12/2026, lan 2 — sau mau JSON API that) `xoigac.service.js` VIET LAI (khong con dua tren Xoi Che): du lieu o api.coichua.live/v1/schedules/match/<match_id>/<broadcasterId>?language=vi. Chua co mau API DANH SACH tran nen service mo xoigac.top bang Chromium, ghi lai moi JSON trang tu goi, quet sau tim doi tuong tran (home/away), tran live thieu link thi hoi chi tiet trong cung phien. Da test ham dung tran bang mau chi tiet that.
- Neu log [xoigac] bao 0 tran: gui dong "Request trang da goi" va "mau ..." (co san trong log). Tuy chon: XOIGAC_API_BASE, XOIGAC_LIST_PATHS (cac duong dan danh sach thu them).
- (12/12/2026, lan 3) Co mau API danh sach: collections.broadcasts[] (chi tran dang co BLV phat). Sua: id BLV = broadcasters.profile_id; trang thai theo status_id tung mon (bong da 4 = H2; bong ro 5 = nghi giua tran, 6 = Q3); ti so bong ro = cong quarter1..4+OT; nhan hiep Q1..Q4/HT/OT. Test voi 3 tran mau: dung.

---

# GO NGUON SPORTLINKTV — 12/12/2026

Yeu cau: xoa nguon SportlinkTV khoi du an.

- Xoa `src/services/sportlinktv.service.js`.
- `src/services/playlistBuilder.service.js`: bo import, cua so sap da SPORTLINKTV_*, va nhanh live/upcoming cua sportlinktv.
- `src/utils/playerGet.js`: bo sportlinktv khoi SOURCE_LABELS, SOURCE_SHORT, SOURCE_GROUP_ORDER, SOURCE_TOGGLE_LIST.
- `scripts/source-domains.mjs`, `data/source-domains.txt`, `data/source-domains.json`: bo muc `sportlinktv-data`.
- Co the xoa bien SPORTLINKTV_* trong secrets/env neu da dat.

---

# FIX XOI CHE THIEU TRAN HOM NAY — 12/12/2026

Loi: nguon Xoi Che khong hien nhieu tran thi dau hom nay.

## Nguyen nhan
- Trang xoiche.live gio tu tai danh sach tran bang
  `GET /api/matches/?ordering=smart&page_size=24&page=N&site=xoiche&has_commentator=true&exclude_finished=true&fields=card`
  (xem capture curl) — day la danh sach day du tran dang live + sap da co BLV, co phan trang.
- Code cu khong dung endpoint nay: chi dung `?date=` (hom nay/hom qua, loc BLV phia client, trinh duyet chi lay 3 trang) hoac vai the "Tam diem" trong HTML nen thieu nhieu tran.

## Da sua — `src/services/xoiche.service.js`
- Them `fetchSmartRaw()` lay het cac trang cua endpoint tren (theo `count`/`next`, 4 trang song song, cache 30s, giu cache cu toi da 10 phut neu site chan 1 lan). Khong loc lai theo BLV vi `fields=card` co the khong kem commentator_streams; tran live thieu link duoc danh dau `__noBlvField` de `resolveMissingLinks` tu lay link.
- Gop ket qua smart vao ca luot axios lan luot trinh duyet (`mergeRaw(trang chu, smart, lich cac ngay sau)`); trinh duyet cung fetch 4 trang smart ngay trong trang.
- `withApiFallback`: khi trang chu rong thi thu smart truoc, roi moi toi `?date=`.
- Bien moi (tuy chon): `XOICHE_SMART=0` (tat), `XOICHE_SMART_PAGE_SIZE` (mac dinh 24), `XOICHE_SMART_MAX_PAGES` (mac dinh 12).

## Luu y
- CHUA test voi du lieu that (sandbox khong truy cap duoc xoiche.live). Xem log workflow dong `[xoiche] smart ...` de biet lay duoc bao nhieu tran / count.
- Neu van thieu tran, xem dong `[leagueFilter:xoiche] bo N tran giai nho` — bo loc giai nho (leagueFilter) co the dang loai bot tran; chinh bang LEAGUE_ALLOW.

---

# FIX XOI GAC "xoigac:upcoming failed: qua 90s khong phan hoi" (live 0/0, sap da 0) — 12/12/2026

## Nguyen nhan
- `scrapeViaBrowser()` chay NOI TIEP: cho trang chu ~30s + vao trang lich ~25s + lay lich match-list tuan tu (4 mon x 2 ngay x toi 30 trang, moi trang cho toi 5s, co them lan thu lai limit=10) + hoi chi tiet tran live tuan tu -> vuot 90s cua builder (SOURCE_FETCH_TIMEOUT_MS).
- Builder bo cuoc o 90s va VUT HET du lieu da lay nen ca live lan sap da deu ra 0 (khong con du lieu cu de dung lai).

## Da sua — `src/services/xoigac.service.js`
- Ngan sach thoi gian chung `XOIGAC_SCRAPE_BUDGET_SEC` (mac dinh 70s < 90s): het gio thi tra PHAN DA LAY DUOC thay vi mat sach (log ghi "het gio, lay do" cho tung mon/ngay).
- Lich match-list goi SONG SONG theo cap mon/ngay (`XOIGAC_SCHEDULE_CONCURRENCY`, mac dinh 4); hom nay + bong da lam truoc; co han chot rieng (ngan sach - 12s) de con thoi gian hoi chi tiet.
- Bo buoc mo trang "Tran Dau" bang trinh duyet (tiet kiem ~25s; da tu goi thang API lich). Bat lai bang `XOIGAC_VISIT_SCHEDULE=1` hoac dat `XOIGAC_SCHEDULE_URL`.
- Cac duong dan list phu (EXTRA_LIST_PATHS) va hoi chi tiet tran live chay song song, dung han chot.
- Them log `[xoigac] scrape xong sau Xs / ngan sach Ys` de chinh ngan sach.

## Luu y
- CHUA test voi du lieu that (sandbox khong truy cap duoc xoigac). Neu van tre, ha `XOIGAC_SCHEDULE_DAYS` (mac dinh 2) hoac `XOIGAC_SPORTS=football` de chi lay bong da.
- Neu moi mon van cham, co the tang `SOURCE_FETCH_TIMEOUT_MS` (vd 120000) cho builder — nhung nen giu ngan sach xoigac nho hon no.

---

# FIX XOI CHE THIEU MOT SO TRAN NGOAI HANG ANH (vd Liverpool - Leeds) — 12/12/2026

Loi: Xoi Che da co nhieu tran Ngoai hang Anh nhung van thieu vai tran (Liverpool - Leeds) du trang chu co.

## Nguyen nhan (kha nang cao nhat, chua co du lieu that de xac nhan 100%)
- `leagueName()` trong xoiche.service.js: neu `tournament.api_football_id` cua tran KHAC id mong doi (152 cho Premier League) thi tra ten kem quoc gia ("England Premier League") hoac "Premier League (giai khac)" khi khong co quoc gia.
- Bo loc giai (`leagueFilter.js`, ALLOW) chi nhan dung "Premier League" -> tran bi loai "khong thuoc danh sach giai lon". Vi vay chi MOT SO tran EPL bi mat (tran nao co id khac).

## Da sua
- `src/services/xoiche.service.js`: `leagueName()` lay quoc gia tu ca doi nha/doi khach/giai (`tournament.country`...); neu dung nuoc chu nha cua giai (England/Spain/Italy/Germany/France) thi tra ten giai goc ("Premier League", "La Liga"...). Premier League Ai Cap, Serie A Brazil... van giu ten co quoc gia nhu cu.
- Them log 1 lan / to hop (giai, id, quoc gia): `[xoiche] giai "Premier League" co api_football_id=... (mong doi 152), quoc gia doi/giai: [...] — vi du tran A - B` de biet site tra gi.
- `src/utils/leagueFilter.js`: ALLOW nhan them "England/Spain/Italy/Germany/France + ten giai" (lop an toan thu hai).

## Neu van thieu
- Xem log workflow dong `[leagueFilter:xoiche] bo N tran giai nho: <ten giai> xN [ly do]` — co ten giai + ly do bi loai cua Liverpool - Leeds. Neu la "(giai khac)" thi them `LEAGUE_ALLOW=premier league (giai khac)` tam thoi.
- Neu KHONG thay tran do trong ca log smart lan leagueFilter thi tran khong co trong API (khong gan BLV) -> khong phai loi loc.

---

# FIX XOI GAC THIEU TRAN NGOAI HANG ANH HOM NAY (chi co ngay mai) — 12/12/2026

## Nguyen nhan
- Bong da hom nay co hang chuc trang lich match-list (10 tran/trang). Ban sua truoc (ngan sach thoi gian) van lat TUAN TU tung trang va chi con ~22s cho phan lich -> bi cat o han chot, trang chua tran Ngoai hang Anh hom nay khong kip tai ("het gio, lay do" trong log). Ngay mai it tran hon nen du trang som.
- Ngoai ra bo lich uu tien theo ngay (hom nay -> cac mon) nen bong da ngay mai phai cho cac mon khac.

## Da sua — `src/services/xoigac.service.js`
- Moi cap mon/ngay tai `XOIGAC_PAGE_BATCH` trang cung luc (mac dinh 5); trang 1 chay rieng de chot `limit`; dung o trang dau tien trong/ngan/loi. (Da chay thu voi du lieu gia: 4 trang bong da + 404 o trang 5-6 -> dung dung, 80/80 tran.)
- Thu tu lay: theo MON truoc (bong da hom nay + ngay mai di truoc cac mon khac), `XOIGAC_SCHEDULE_CONCURRENCY` mac dinh 2 cap cung luc (toi da ~10 request song song).
- Trang chu: cho toi khi trang tu goi xong API danh sach (toi da 9s) thay vi ngu cung 9s -> du them thoi gian cho lich.

## Luu y
- CHUA test voi du lieu that. Xem log `[xoigac] lich match-list: ... football 2026-12-12: N tran/M trang` — neu con "het gio, lay do" thi tang `XOIGAC_SCRAPE_BUDGET_SEC` (toi da nen < 85) hoac dat `XOIGAC_SPORTS=football`.
- Tran DANG da (da qua gio bong lan) ma khong co BLV phat thi bi bo co chu y (khong co link, tranh "Cho BLV" hang loat) — nen tran EPL hom nay da bat dau ma chua co BLV se khong hien; tran chua da van hien.

---

# FIX XOI GAC: TRANG /d/Matches CO TRAN NHUNG DANH SACH SAP DA KHONG CO — 12/12/2026

Bat DevTools trang /d/Matches cho thay ngoai `match-list/football/<ngay>/<trang>?limit=10` trang con goi:
- `GET api.coichua.live/v1/schedules/get_options/?date=<ngay>&language=vi` -> danh sach GIAI co tran trong ngay (kem id giai, vd `jednm9whz0ryox8`).
- `GET .../match-list/football/<ngay>/1?limit=10&league=<id>&language=vi` -> chi tran cua 1 giai.
Bong da 1 ngay co hang tram tran nen lat het trang rat lau/bi cat -> tran giai lon (Ngoai hang Anh...) co the khong kip vao.

## Da sua
- `src/services/xoigac.service.js`:
  - Moi ngay goi `get_options`, GIU cac giai lon (cung bo loc giai `shouldDropMatch` cua project), roi goi thang tung giai voi `&league=<id>` TRUOC, sau do moi lat trang chung (cach cu) bang thoi gian con lai. Khong doc duoc get_options / khong co giai nao dung -> tu chay cach cu. Tran trung giua 2 cach duoc loai theo match_id.
  - Env: `XOIGAC_LEAGUE_TARGET=0` (tat), `XOIGAC_LEAGUE_MAX` (toi da giai/ngay, mac dinh 40); `XOIGAC_SCHEDULE_CONCURRENCY` mac dinh 3.
  - Log phieu loc: `[xoigac] tab upcoming: tong N -> chua ket thuc -> dung tab -> qua loc giai -> con M`, va `get_options <ngay>: X giai -> giu Y: <ten giai>` trong dong `lich match-list`.
- `src/services/playlistBuilder.service.js`: cua so "sap da" rieng cho Xoi Gac `XOIGAC_UPCOMING_HOURS` mac dinh 36h (truoc dung chung 24h nen tran chieu/toi ngay mai bi loai khi xem buoi toi).

## Luu y
- Schema `get_options` chua biet (chi co URL) nen code quet sau tim object co id giai (chuoi chu-so 10-24 ky tu) + ten; da test voi du lieu gia, CHUA test voi du lieu that. Xem dong log `get_options ...` de biet no doc duoc bao nhieu giai.

---

# FIX XOI GAC — DANH SACH TRAN TRONG NGAY BI THIEU — 12/12/2026

Nguyen nhan co the: khi lat trang lich (match-list), 1 trang loi tam thoi (429/5xx/timeout) lam DUNG ca chuoi -> mat het cac trang sau (vd trang co tran Ngoai hang Anh); API co `pagination.total_page` nhung code khong dung; khi het gio, cac cap ngay mai co the chen truoc cap hom nay.

## Da sua — `src/services/xoigac.service.js` (khong xoa file nao)
- Moi trang lich thu lai toi 3 lan (tru 404/400); trang loi chi bi bo qua khi da biet tong so trang, khong dung ca chuoi.
- Doc `pagination.total_page` de lat dung den trang cuoi (khong dua vao "trang ngan hon limit").
- Sap xep lai cac cap mon/ngay: HOM NAY truoc, ngay sau sau -> neu het gio thi chi mat phan ngay mai.
- Log `[xoigac] lich match-list: ... (HTTP xxx)` cho thay tung giai/ngay lay duoc bao nhieu tran / bao nhieu trang. Neu van thieu, gui dong log nay.
- CHUA test voi API that (sandbox khong truy cap duoc coichua.live).

## Bo sung (12/12/2026) — tran dang live (vd Liverpool - Leeds) khong hien
- Nguyen nhan: tran chi co trong API lich (khong o trang chu) + chua co link `stream_pull` bi XOA ngay truoc buoc hoi API chi tiet; ngoai ra link nam o `broadcasters[].live_stream` (chuoi) khong duoc doc, `is_live=false` cua danh sach lam bo link.
- Sua `xoigac.service.js`: doc them `live_stream`; coi broadcaster la live theo trang thai tran; hoi API chi tiet de lay link CDN (dah1.flyzjg.com) TRUOC, chi xoa tran sau khi hoi chi tiet van khong co link; bo qua giai co/minor khi hoi chi tiet de khong het luot (MAX_DETAIL=25).
