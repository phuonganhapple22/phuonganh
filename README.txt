=== Lần 4 (02/12/2026): Xôi Chè vẫn không có danh sách trận — gửi X-Site + bắt WebSocket ===
File đổi : src/utils/browserFetch.js  (captureJsonViaBrowser: thêm tùy chọn pageFetchHeaders, pageFetchCredentials, captureWs — mặc định giữ y như cũ nên các nguồn khác không đổi)
           src/services/xoiche.service.js  (fetch trong trang gửi kèm X-Site/X-Site-Id + cookie cùng origin; bắt cả frame WebSocket JSON)
           scripts/source-diagnostics.mjs  (thăm dò trình duyệt cũng bắt WebSocket)
Căn cứ (capture trang trận): API của site nhận header x-site/x-site-id (+cookie live_services_guest); trang còn dùng wss://sin.khoga.space/ws/live/football/.
Link phát (livecdn321.cdnfastter.xyz/.../index.m3u8?token=...&expires=...) là media playlist hợp lệ, segment .ts tương đối — proxy HLS xử lý được.

=== Lần 3 (02/12/2026): TỰ ĐÓNG GÓI CHẨN ĐOÁN khi nguồn ra 0 trận ===
File mới : scripts/source-diagnostics.mjs
File đổi : scripts/generate-playlists-standalone.mjs  (import + gọi scheduleDiagnostics + flushDiagnostics trước khi thoát)
-> chép đè/thêm vào git, giữ nguyên đường dẫn. KHÔNG cần sửa workflow.

Khi một nguồn có trạng thái "LỖI" (0 trận kèm dòng lỗi cụ thể, hoặc có live nhưng 0 link), tự thăm dò (nguồn "TRỐNG"/"CẢNH BÁO" thì KHÔNG chẩn đoán) rồi ghi vào LOG (nhóm "🩺 Chẩn đoán ..." gập được) và
GITHUB STEP SUMMARY (thẻ <details>): domain đang dùng, HTTP/redirect/header, title, dấu hiệu chặn bot/Cloudflare, khung dữ liệu
(Nuxt/Next: key + kích thước, "không có mục data"...), đường dẫn API tìm thấy trong HTML + 3 file JS, link dạng trận,
đầu HTML, chữ nhìn thấy, trang trận mẫu (nếu live thiếu link). Bạn chỉ cần dán khối đó cho mình.

An toàn với GitHub Actions:
 - Chỉ ghi log + Step Summary; KHÔNG ghi file vào repo/playlist (bước xuất bản chỉ lấy đúng PLAYLIST_PUBLISH_FILES).
 - Hạn mức Step Summary: tối đa 150 KB cho cả tiến trình (giới hạn GitHub là 1 MiB/step), mỗi khối <= 6000 ký tự.
 - Không spam: mỗi nguồn tối thiểu 30 phút/lần, tối đa 2 nguồn/chu kỳ, chạy nền tuần tự, không tạo annotation ::error/::warning.
 - Dữ liệu từ site ngoài là không tin cậy: mọi dòng log thụt lề nên không thể thành "workflow command" (::add-mask::, ::set-env::...);
   nội dung summary nằm trong khối code (ký tự ``` bị thay); token/key/sign/cookie/Bearer và chuỗi dài bị che; không in set-cookie.
 - Mạng nhẹ: 1 GET trang chủ + tối đa 3 file JS cùng domain (timeout 8-12s, giới hạn dung lượng). Trình duyệt thật mặc định TẮT.
Biến tùy chọn (mặc định đã ổn; muốn đặt từ GitHub Variables thì thêm dòng `TÊN: ${{ vars.TÊN }}` vào env của bước chạy generate):
 SOURCE_DIAG=off (tắt hẳn) | DIAG_BROWSER=on (thêm: liệt kê JSON/request API mà trang tự gọi, cần Chromium) |
 DIAG_COOLDOWN_MIN=30 | DIAG_MAX_PER_CYCLE=2 | DIAG_MAX_SUMMARY_KB=150

=== Lần 2 (02/12/2026): Xôi Chè (xoiche) "rawMatches rỗng" ===
File đổi : src/services/xoiche.service.js
Server không còn nhúng danh sách trận vào __NUXT_DATA__ (không có mục data); danh sách do trình duyệt tải sau bằng API (/api).
Lấy trận khi trang chủ rỗng: (1) API /api/matches/?date= bằng axios, (2) trình duyệt bắt JSON dạng danh sách trận (tắt: XOICHE_BROWSER=0),
(3) đọc 14 thẻ "Tâm điểm" trong HTML.

Không đổi domain (luôn theo SOURCE_DOMAINS).
