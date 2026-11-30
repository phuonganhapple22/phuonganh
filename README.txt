Fix Gà Vàng không có link trận live (29/11/2026)
File đổi: src/services/gavang.service.js  -> chép đè lên git (giữ nguyên đường dẫn).
Không đổi domain: vẫn lấy theo biến SOURCE_DOMAINS (dòng gavang=...).
Cần bật log chi tiết khi API đổi: đặt biến GAVANG_DEBUG=on (tùy chọn); đổi host API: GAVANG_API_BASE (tùy chọn).
