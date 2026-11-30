Fix Gà Vàng không có link trận live (30/11/2026)
File đổi: src/services/gavang.service.js  -> chép đè lên git (giữ nguyên đường dẫn).
Không đổi domain: vẫn lấy theo biến SOURCE_DOMAINS (dòng gavang=...).
API match-streams chỉ trả streamId -> code tự ghép link https://playback.livetl005.com/live/<streamId>.m3u8 (+ .flv).
Biến tùy chọn: GAVANG_PLAYBACK_BASE (host CDN phát, mặc định https://playback.livetl005.com),
GAVANG_API_BASE (host API), GAVANG_PLAYER_DOMAIN (domain trang player, mặc định https://playyyz5.cc),
GAVANG_DEBUG=on (log mẫu phản hồi API khi không ra link).
