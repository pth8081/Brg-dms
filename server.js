require('dotenv').config();

// (L6 - whole-app) Trước đây không có "lưới an toàn" ở cấp tiến trình — 1
// throw đồng bộ ngoài mọi khối try/catch (hiếm nhưng có thể xảy ra, VD lỗi
// trong 1 callback không được bọc) hoặc 1 Promise bị reject mà không ai
// .catch() sẽ làm CẢ tiến trình Node dừng đột ngột, gây gián đoạn cho MỌI
// người dùng đang dùng chung tiến trình đó — không chỉ request gây lỗi.
// unhandledRejection chỉ ghi log (không chắc chắn dữ liệu trong bộ nhớ đã
// hỏng, không cần dừng ngay); uncaughtException ghi log rồi thoát có kiểm
// soát để hệ thống khởi động lại tiến trình (cluster tự hồi sinh worker khi
// bật WEB_CONCURRENCY — xem cluster.on('exit') bên dưới; hoặc systemd/PM2
// khi chạy 1 tiến trình) thay vì tiếp tục chạy ở trạng thái không xác định.
process.on('unhandledRejection', (reason) => {
    console.error('❌ Unhandled Promise rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught exception — tiến trình sẽ thoát để khởi động lại:', err);
    process.exit(1);
});

// --- CLUSTER: chạy nhiều worker (đa lõi CPU) trên cùng 1 máy ---
// Bật bằng biến môi trường WEB_CONCURRENCY (số nguyên > 1). Mặc định
// (không đặt, hoặc đặt = 1) chạy 1 tiến trình duy nhất như trước giờ —
// không đổi hành vi mặc định, tránh phá vỡ các môi trường đang chạy.
//
// Tiến trình CHÍNH (primary) vẫn load toàn bộ file này như các worker
// (không return sớm) — chỉ KHÔNG tự app.listen() ở cuối file — để có thể
// tự chạy tác vụ định kỳ (đồng bộ AD, nhắc hạn CNTT) ngay tại chính nó.
// Sở dĩ KHÔNG gán việc này cho "worker #1" như một bản nháp trước đó: ID
// worker do cluster cấp tăng dần vĩnh viễn, worker #1 chết (crash) sẽ được
// thay bằng worker mang ID mới (VD #4) — không ai còn giữ ID #1 nữa, tác
// vụ định kỳ sẽ NGỪNG CHẠY HẲN cho tới khi restart toàn bộ tiến trình.
// Tiến trình CHÍNH thì khác: luôn là đúng 1 tiến trình duy nhất suốt vòng
// đời ứng dụng (không tự hồi sinh theo kiểu worker), nên gán trách nhiệm
// này cho primary là an toàn và ổn định ở mọi thời điểm.
const cluster = require('cluster');
const WEB_CONCURRENCY = parseInt(process.env.WEB_CONCURRENCY, 10) || 1;
const isClusterMode = WEB_CONCURRENCY > 1;
// (F11) Chạy nhiều tiến trình (Node cluster qua WEB_CONCURRENCY, HOẶC PM2
// cluster mode — luôn set NODE_APP_INSTANCE cho mọi instance nó sinh ra, xem
// isScheduledJobOwner bên dưới) mà chưa cấu hình JWT_SECRET khiến MỖI tiến
// trình tự sinh 1 secret ngẫu nhiên KHÁC NHAU (xem giải thích đầy đủ ở chỗ
// JWT_SECRET được sinh phía dưới) — dừng khởi động NGAY TỪ ĐÂY, TRƯỚC KHI
// fork() bất kỳ worker nào, để tránh vòng lặp crash-respawn vô hạn nếu kiểm
// tra này chỉ đặt ở mỗi worker riêng lẻ (worker exit sẽ bị cluster.on('exit')
// bên dưới tự động fork lại ngay).
if ((isClusterMode || process.env.NODE_APP_INSTANCE !== undefined) && !process.env.JWT_SECRET) {
    console.error('❌ Chạy nhiều tiến trình (cluster) nhưng chưa cấu hình JWT_SECRET — mỗi tiến trình sẽ tự sinh 1 secret khác nhau, gây văng đăng nhập ngẫu nhiên giữa các tiến trình. Vui lòng đặt JWT_SECRET cố định trong .env trước khi chạy cluster mode.');
    process.exit(1);
}
if (isClusterMode && cluster.isPrimary) {
    console.log(`🧵 Tiến trình chính (PID ${process.pid}) đang khởi động ${WEB_CONCURRENCY} worker...`);
    for (let i = 0; i < WEB_CONCURRENCY; i++) cluster.fork();
    cluster.on('exit', (worker, code, signal) => {
        console.error(`⚠️  Worker PID ${worker.process.pid} đã thoát (mã lỗi ${code}, tín hiệu ${signal}) — khởi động lại worker thay thế.`);
        cluster.fork();
    });
}
// Nếu chạy bằng PM2 ở chế độ cluster riêng của PM2 (`pm2 start ... -i N`,
// KHÔNG dùng WEB_CONCURRENCY ở trên), PM2 tự đóng vai trò tiến trình chính
// bên ngoài Node — với chính module `cluster` của Node thì MỌI instance
// do PM2 sinh ra đều là worker (cluster.isPrimary luôn false), nên nếu chỉ
// xét cluster.isPrimary thì không tiến trình nào nhận tác vụ định kỳ khi
// chạy qua PM2 cluster mode. PM2 luôn set biến NODE_APP_INSTANCE ('0', '1',
// ...) cho từng instance — dùng instance '0' làm nơi phụ trách trong
// trường hợp này.
const isScheduledJobOwner = process.env.NODE_APP_INSTANCE !== undefined
    ? process.env.NODE_APP_INSTANCE === '0'
    : cluster.isPrimary;

const crypto = require('crypto');
const express = require('express');
const compression = require('compression');
const mysql = require('mysql2/promise');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
// (BUILD-VERSION) Dùng để phát hiện lệch phiên bản giữa server (nguồn sự
// thật, luôn đúng theo mã đang chạy) và bundle JS client (public/app.min.js)
// — file build sẵn commit trong git, PHẢI được build lại (npm run build) mỗi
// khi public/app.js đổi. Nếu quên (hoặc trình duyệt/CDN cache bản cũ), client
// gọi API theo hợp đồng cũ trong khi server đã đổi, gây lỗi khó hiểu (VD
// thiếu field mới ở request) mà không rõ nguyên nhân là do bundle lỗi thời.
const APP_VERSION = require('./package.json').version;
const { PDFDocument, rgb, degrees } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const multer = require('multer');
const { Client: LdapClient } = require('ldapts');
const nodemailer = require('nodemailer');
const { Jimp } = require('jimp');
const { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } = require('@simplewebauthn/server');
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
// Mặc định otplib KHÔNG cho sai lệch thời gian nào cả (window: 0) — mã chỉ
// đúng trong ĐÚNG 30 giây hiện tại theo đồng hồ server, không chấp nhận cả
// bước liền trước/sau. Trên thực tế, đồng hồ điện thoại lệch vài giây với
// server (rất phổ biến, kể cả khi cả 2 đều đồng bộ NTP) CỘNG với thời gian
// đọc mã + gõ 6 số + bấm nút hoàn toàn có thể vượt qua ranh giới 30 giây —
// khiến người dùng nhập ĐÚNG mã hiển thị nhưng vẫn bị từ chối liên tục,
// không có cách nào tự sửa được (đã xác nhận qua báo cáo Admin bị kẹt hoàn
// toàn ở màn đăng ký 2FA). window: 1 chấp nhận thêm 1 bước liền trước/sau
// (tổng dung sai ~30-60 giây tùy thời điểm), vẫn đủ chặt về bảo mật (thực tế
// GitHub/Google cũng dùng dung sai tương đương) nhưng chịu được sai lệch
// đồng hồ + độ trễ thao tác thực tế.
authenticator.options = { window: 1 };

const app = express();
const isProd = process.env.NODE_ENV === 'production';

// --- LƯU FILE TÀI LIỆU: ổ đĩa server, KHÔNG lưu trong CSDL nữa ---
// Đặt ngoài thư mục public/ để không bị express.static phục vụ trực tiếp
// không qua xác thực — chỉ truy cập được qua API có kiểm tra quyền.
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Dung lượng file PDF tối đa cho phép upload, cấu hình qua .env (MB).
const MAX_PDF_SIZE_MB = parseInt(process.env.MAX_PDF_SIZE_MB, 10) || 20;
const MAX_PDF_SIZE_BYTES = MAX_PDF_SIZE_MB * 1024 * 1024;

// (F17) Ngưỡng dung lượng trống tối thiểu còn lại trên ổ đĩa chứa UPLOAD_DIR,
// cấu hình qua .env (MB). Trước đây không có kiểm tra nào — 1 tài khoản chỉ
// cần quyền upload 1 phòng ban vẫn có thể tải file liên tục làm đầy ổ đĩa
// server. Chặn SỚM (trước khi ghi file) nếu dung lượng trống sắp không đủ.
const MIN_FREE_DISK_MB = parseInt(process.env.MIN_FREE_DISK_MB, 10) || 500;

if (process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
}

// --- HIỆU NĂNG: nén response (gzip/brotli theo Accept-Encoding của client) ---
// Đặt sớm nhất trong chuỗi middleware để áp dụng cho mọi response phía sau
// (JSON API lẫn file tĩnh qua express.static) — giảm băng thông đáng kể cho
// các response lớn (bootstrap data, danh sách nhiều dòng, app.js/index.html).
app.use(compression());

// --- BẢO MẬT: HTTP Security Headers ---
// Toàn bộ JS đã tách ra file riêng (public/app.js, nạp qua <script src>) và
// 315 thuộc tính onclick=/onchange=/oninput=/onsubmit= nội tuyến đã chuyển
// sang cơ chế điều phối sự kiện (data-evt-*, xem app.js) — nên script-src và
// script-src-attr KHÔNG còn cần 'unsafe-inline': mọi <script> tiêm được qua
// lỗ XSS (nếu có) hoặc thuộc tính onclick= tiêm được đều bị CSP chặn thẳng,
// không cần dựa hoàn toàn vào lớp escape ở tầng ứng dụng nữa.
// style-src VẪN giữ 'unsafe-inline' — còn 8 chỗ style="..." nội tuyến thuần
// CSS (không có mã JS chạy được), rủi ro thấp hơn hẳn script-src nên chấp
// nhận giữ lại thay vì viết lại code sinh biểu đồ SVG đang hoạt động tốt.
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            scriptSrcAttr: ["'none'"],
            // Font trang đăng nhập (Literata, Be Vietnam Pro) tải từ Google Fonts —
            // styleSrc cho stylesheet @font-face, fontSrc riêng cho file font nhị phân.
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            imgSrc: ["'self'", "data:", "blob:"],
            frameSrc: ["'self'", "data:", "blob:"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            formAction: ["'self'"]
        }
    }
}));

// (L9 - whole-app) helmet v8 không còn tự thêm header Permissions-Policy như
// các bản cũ — ứng dụng không dùng camera/micro/định vị/thanh toán/USB, nên
// khai báo tắt hẳn các quyền này làm lớp phòng thủ bổ sung: nếu có XSS hoặc
// iframe độc hại nào chèn được vào trang, script đó cũng không xin được các
// quyền trình duyệt này.
app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    next();
});

// --- BẢO MẬT: CORS giới hạn theo whitelist (mặc định không cho cross-origin) ---
// Lưu ý: trình duyệt vẫn gửi header Origin cho các request fetch() same-origin
// (không chỉ request thật sự cross-origin), nên phải tự so sánh Origin với
// chính origin đang phục vụ request để không chặn nhầm request hợp lệ.
const allowedOrigins = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => {
    const selfOrigin = `${req.protocol}://${req.get('host')}`;
    cors({
        origin(origin, callback) {
            if (!origin || origin === selfOrigin || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(new Error('CORS: origin không được phép'));
        },
        credentials: true
    })(req, res, next);
});

app.use(cookieParser());
// 100MB trước đây áp dụng cho MỌI request JSON/urlencoded kể cả đăng nhập,
// ghi log, sync... vốn chỉ cần vài KB — 1 request JSON dung lượng lớn giả
// mạo có thể ăn nhiều bộ nhớ tiến trình Node cùng lúc. Bulk import lớn nhất
// (5000 dòng, xem MAX_SYNC_ROWS) chỉ cỡ vài MB, nên 10MB vẫn đủ rộng rãi.
// Upload file PDF dùng multipart/form-data (multer, giới hạn riêng theo
// MAX_PDF_SIZE_MB), không đi qua middleware này nên không bị ảnh hưởng.
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
// Mọi response JSON của API đều là dữ liệu riêng theo phiên đăng nhập (tài
// liệu, người dùng, báo cáo...) — không được để proxy/trình duyệt cache lại,
// tránh dữ liệu của người dùng trước lộ ra cho người dùng sau trên cùng máy.
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.static(path.join(__dirname, 'public')));

// Cấu hình kết nối MySQL hỗ trợ Biến Môi Trường (Environment Variables)
const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'dms_db',
    port: process.env.DB_PORT || 3306,
    waitForConnections: true,
    // Tăng lên để đáp ứng nhiều người dùng đồng thời (khoảng 200-300 người);
    // các truy vấn ở đây đa số ngắn nên pool lớn hơn giúp giảm thời gian chờ
    // giờ cao điểm mà không tốn nhiều tài nguyên CSDL.
    connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT, 10) || 60,
    queueLimit: 0
};

// (Tự chữa lệch schema) schema.sql chỉ được CHẠY THỦ CÔNG lúc deploy (không
// có bước CI/CD nào tự áp dụng) — nếu quên chạy lại sau khi merge 1 PR có
// thêm cột mới, mọi request ghi liên quan tới cột đó lập tức lỗi 500 "Unknown
// column" mà không có dấu hiệu rõ ràng nào khác cho người dùng cuối (chỉ thấy
// "báo lỗi, không ghi được"). Tự kiểm tra + thêm các cột quan trọng thêm gần
// đây ngay khi khởi động, độc lập với việc deploy có nhớ chạy schema.sql hay
// không — mỗi cột chỉ tốn đúng 1 câu SELECT information_schema nếu đã có sẵn.
async function ensureColumnExists(table, column, definition) {
    try {
        const [rows] = await pool.query(
            'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
            [table, column]
        );
        if (rows[0].cnt === 0) {
            await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
            console.log(`✅ Tự động thêm cột còn thiếu: ${table}.${column} (schema.sql chưa được chạy thủ công trên CSDL này).`);
        }
    } catch (err) {
        console.error(`❌ Lỗi tự kiểm tra/thêm cột ${table}.${column}:`, err.message);
    }
}
async function ensureSchemaMigrations() {
    await ensureColumnExists('lic_employees', 'email_locked', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureColumnExists('lic_license_batches', 'registration_quantity_applied', 'INT NULL DEFAULT NULL');
    await ensureColumnExists('budget2_lines', 'software_id', 'BIGINT NULL DEFAULT NULL');
    await ensureColumnExists('lic_purchase_registrations', 'correction_unit_price', 'DECIMAL(18,2) NULL DEFAULT NULL');
    await ensureColumnExists('lic_purchase_registrations', 'correction_requested_quantity', 'INT NULL DEFAULT NULL');
    await ensureColumnExists('lic_purchase_registrations', 'correction_reason', 'VARCHAR(500) NULL DEFAULT NULL');
    await ensureColumnExists('lic_purchase_registrations', 'correction_requested_by', 'VARCHAR(100) NULL DEFAULT NULL');
    await ensureColumnExists('lic_purchase_registrations', 'correction_requested_at', 'VARCHAR(100) NULL DEFAULT NULL');
    // "Phát hành" tài liệu — bước RIÊNG sau khi đã Duyệt xong, để phòng ban
    // khác chỉ xem được khi tài liệu ĐƯỢC CHỦ ĐỘNG phát hành (không tự động
    // mở ngay khi duyệt xong), xem quyền viewPublishedAll/viewPublishedDepts.
    await ensureColumnExists('docs', 'published', 'TINYINT(1) NOT NULL DEFAULT 0');
    await ensureColumnExists('docs', 'published_by', 'VARCHAR(100) NULL DEFAULT NULL');
    await ensureColumnExists('docs', 'published_at', 'VARCHAR(100) NULL DEFAULT NULL');
    // Bảng cấu hình mới (docUploadConfig/contractUploadConfig) BẮT BUỘC phải
    // có sẵn dòng version trong sync_versions TRƯỚC lần lưu đầu tiên — nếu
    // không, baseVersion phía client sẽ là "chưa có" (undefined) trong khi
    // checkAndBumpSyncVersion() mặc định current=1 khi chưa có dòng, khiến
    // lần lưu đầu tiên luôn báo nhầm "dữ liệu vừa bị người khác cập nhật"
    // (409) dù chưa ai từng lưu. Seed sẵn version=1, cùng lý do/cơ chế với
    // ensureColumnExists ở trên (schema.sql không tự chạy lại mỗi lần deploy).
    await pool.query(
        "INSERT INTO sync_versions (table_name, version) VALUES ('docUploadConfig', 1), ('contractUploadConfig', 1) ON DUPLICATE KEY UPDATE table_name = table_name"
    ).catch(err => console.error('❌ Lỗi tự khởi tạo sync_versions cho cấu hình loại file tải lên:', err.message));
}

let pool;
async function initPool() {
    try {
        pool = mysql.createPool(dbConfig);
        await pool.query('SELECT 1');
        console.log('✅ Kết nối CSDL MySQL Production thành công!');
        await ensureSchemaMigrations();
    } catch (err) {
        console.error('❌ Lỗi kết nối CSDL MySQL:', err.message);
    }
}
initPool();

// --- JWT ---
// (F11) Trường hợp chạy nhiều tiến trình mà chưa cấu hình JWT_SECRET đã bị
// chặn dừng khởi động ngay từ đầu file (xem kiểm tra TRƯỚC vòng lặp
// cluster.fork() ở trên) — tới được đây nghĩa là chỉ có ĐÚNG 1 tiến trình,
// nên tự sinh secret ngẫu nhiên tạm thời vẫn an toàn (nhất quán trong chính
// tiến trình đó), chỉ mất hiệu lực khi khởi động lại như cảnh báo bên dưới.
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    JWT_SECRET = crypto.randomBytes(48).toString('hex');
    console.warn('⚠️  Chưa cấu hình JWT_SECRET trong biến môi trường — đã sinh secret ngẫu nhiên tạm thời.');
    console.warn('⚠️  Phiên đăng nhập sẽ mất hiệu lực mỗi khi khởi động lại server. Vui lòng đặt JWT_SECRET cố định trong .env cho môi trường production.');
} else if (JWT_SECRET.length < 32) {
    // Secret có cấu hình nhưng quá ngắn/yếu (VD "changeme") trước đây được chấp
    // nhận âm thầm không cảnh báo gì — chỉ cảnh báo (không chặn khởi động, vì
    // đây có thể là secret cũ đang chạy thật) để Admin biết mà đổi.
    console.warn('⚠️  JWT_SECRET đang cấu hình quá ngắn (dưới 32 ký tự) — nên đổi sang 1 chuỗi ngẫu nhiên dài hơn để an toàn hơn.');
}
const TOKEN_COOKIE = 'dms_token';
// (Timeout phiên đăng nhập) Cấu hình được qua biến môi trường
// SESSION_TIMEOUT_MINUTES (đơn vị PHÚT) — để trống dùng mặc định 480 phút
// (8 giờ, giữ nguyên hành vi cũ). Dùng chung cho CẢ thời hạn JWT (TOKEN_TTL)
// lẫn maxAge của cookie chứa token (setAuthCookie bên dưới) — phải luôn
// khớp nhau, nếu không JWT hết hạn trước cookie sẽ khiến request vẫn gửi
// kèm cookie nhưng bị 401 (requireAuth xử lý đúng, chỉ là sớm hơn cần
// thiết), còn cookie hết hạn trước JWT thì trình duyệt tự xóa cookie sớm
// hơn JWT thật sự hết hạn — cả 2 đều vô hại nhưng dễ gây hiểu nhầm nên
// luôn đặt bằng nhau tuyệt đối.
const SESSION_TIMEOUT_MINUTES = (() => {
    const parsed = parseInt(process.env.SESSION_TIMEOUT_MINUTES, 10);
    if (!parsed || parsed <= 0) return 480;
    if (parsed < 5) {
        console.warn('⚠️  SESSION_TIMEOUT_MINUTES đang đặt quá ngắn (dưới 5 phút) — dùng tạm 5 phút để tránh đăng xuất liên tục ngoài ý muốn.');
        return 5;
    }
    return parsed;
})();
const TOKEN_TTL = `${SESSION_TIMEOUT_MINUTES}m`;
// Xác thực hai yếu tố (2FA/TOTP) — chỉ bắt buộc với Admin (xem POST
// /api/auth/login). dms_mfa là JWT NGẮN HẠN riêng, tách khỏi dms_token thật
// (chưa cấp phiên đăng nhập thật cho tới khi qua được bước này), mang theo
// user id + "mục đích" (mfa_pending: đã có 2FA, chỉ cần nhập mã; mfa_setup:
// CHƯA có 2FA, bắt đăng ký lần đầu — bí mật TOTP nằm ngay trong token này,
// chỉ ghi vào DB sau khi xác minh đúng mã đầu tiên, tránh treo 1 bí mật nửa
// vời trong DB nếu người dùng bỏ dở giữa chừng).
const MFA_COOKIE = 'dms_mfa';
const MFA_TOKEN_TTL_MIN = 5;
const TOTP_ISSUER = 'DMS';

function signToken(user) {
    return jwt.sign(
        { id: user.id, username: user.username, v: user.token_version || 1 },
        JWT_SECRET,
        { expiresIn: TOKEN_TTL }
    );
}

function setAuthCookie(res, token) {
    res.cookie(TOKEN_COOKIE, token, {
        httpOnly: true,
        secure: isProd,
        sameSite: 'strict',
        maxAge: SESSION_TIMEOUT_MINUTES * 60 * 1000
    });
}

// Mốc thời gian (ms, epoch) phiên đăng nhập sẽ hết hạn — dùng NGAY sau khi
// signToken()+setAuthCookie() để trả về cho client, vì token nằm trong cookie
// httpOnly (JS không đọc được exp bên trong) — client cần biết mốc này để tự
// gia hạn phiên (POST /api/auth/refresh) trước khi hết hạn nếu người dùng vẫn
// đang thao tác (xem thêm ở app.js, theo dõi hoạt động + gọi refresh định kỳ).
function newSessionExpiresAt() {
    return Date.now() + SESSION_TIMEOUT_MINUTES * 60 * 1000;
}

function setMfaCookie(res, payload) {
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: `${MFA_TOKEN_TTL_MIN}m` });
    res.cookie(MFA_COOKIE, token, {
        httpOnly: true,
        secure: isProd,
        sameSite: 'strict',
        maxAge: MFA_TOKEN_TTL_MIN * 60 * 1000
    });
}

function clearMfaCookie(res) {
    res.clearCookie(MFA_COOKIE, { httpOnly: true, secure: isProd, sameSite: 'strict' });
}

function sanitizeUser(u) {
    if (!u) return u;
    const { pass, failed_login_count, locked_until, token_version, totp_secret, totp_last_used_step, failed_2fa_count, totp_locked_until, ...rest } = u;
    return rest;
}

// --- NHÓM QUYỀN (Permission Groups) — quyền HIỆU LỰC của 1 user luôn được
// tính lại từ DB ở MỌI request (không cache trong JWT — nhất quán với cách
// requireAuth() đã đối chiếu token_version từ trước), nên đổi quyền của 1
// nhóm có hiệu lực NGAY với mọi thành viên, không cần đăng nhập lại. Nếu user
// có permission_group_id, quyền của NHÓM ghi đè hoàn toàn quyền riêng (cột
// users.perms) của user đó — không merge 2 nguồn. Mọi nơi trong code đọc
// quyền để QUYẾT ĐỊNH hành vi (gate 2FA bắt buộc, requireAuth, danh sách
// email thông báo cho Admin/Người quản lý License...) đều phải qua các hàm
// này thay vì đọc thẳng cột users.perms — nếu không, user được cấp quyền qua
// nhóm sẽ bị bỏ sót (VD: admin qua nhóm né được 2FA bắt buộc).
function parsePerms(raw) {
    return typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
}
// Quyền Admin là cờ "siêu người dùng" riêng của CHÍNH tài khoản — không phải
// 1 quyền do Nhóm quyền cấp hay thu hồi. Gán 1 user vốn đã là Admin (perms.
// admin lưu riêng ở bản ghi user) vào bất kỳ Nhóm quyền nào (kể cả nhóm
// không hề có Admin) KHÔNG được làm mất quyền Admin của họ — trước đây quyền
// hiệu lực lấy NGUYÊN của nhóm, lỡ ghi đè mất Admin (phản hồi người dùng).
async function resolveUserPerms(rawUser) {
    const ownPerms = parsePerms(rawUser && rawUser.perms);
    if (rawUser && rawUser.permission_group_id) {
        const [rows] = await pool.query('SELECT perms FROM permission_groups WHERE id = ?', [rawUser.permission_group_id]);
        if (rows[0]) {
            const groupPerms = parsePerms(rows[0].perms);
            return ownPerms.admin ? { ...groupPerms, admin: true } : groupPerms;
        }
    }
    return ownPerms;
}
async function loadPermissionGroupPermsMap() {
    const [rows] = await pool.query('SELECT id, perms FROM permission_groups');
    const map = new Map();
    rows.forEach(r => map.set(r.id, parsePerms(r.perms)));
    return map;
}
function resolvePermsWithMap(rawUser, groupPermsMap) {
    const ownPerms = parsePerms(rawUser && rawUser.perms);
    if (rawUser && rawUser.permission_group_id && groupPermsMap.has(rawUser.permission_group_id)) {
        const groupPerms = groupPermsMap.get(rawUser.permission_group_id);
        return ownPerms.admin ? { ...groupPerms, admin: true } : groupPerms;
    }
    return ownPerms;
}

// --- AUDIT LOG TỰ ĐỘNG Ở SERVER ---
// Dùng cho các hành động nhạy cảm (đăng nhập/đăng xuất, xóa tài liệu...) —
// ghi trực tiếp từ server, không phụ thuộc client có chủ động gửi log lên
// hay không, đảm bảo không thể bỏ sót khi audit.
let serverLogIdSeq = 0;
async function writeAuditLog({ module, actionType, targetObject = '', description, status = 'SUCCESS', username, fullName, ip }) {
    const id = Date.now() * 1000 + (serverLogIdSeq++ % 1000);
    const timestamp = new Date().toLocaleString('vi-VN');
    try {
        await pool.query(
            'INSERT INTO system_logs (id, timestamp, username, fullName, ipAddress, module, actionType, targetObject, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [id, timestamp, username || 'system', fullName || 'Hệ Thống', ip || '', module, actionType, targetObject, description, status]
        );
    } catch (e) {
        console.error('❌ Lỗi ghi audit log:', e.message);
    }
}

// --- KIỂM TRA QUYỀN XEM/TẢI TÀI LIỆU (áp dụng cho dòng dữ liệu thô từ DB) ---
function canViewDocRow(user, doc, deptWorkflows) {
    if (user.perms.admin) return true;
    if (doc.status === 'APPROVED') {
        if (user.perms.viewApprovedAll) return true;
        if (user.perms.viewApprovedDepts && user.perms.viewApprovedDepts.includes(doc.dept)) return true;
        // "Phát hành" — quyền RIÊNG, tách biệt hoàn toàn với "Xem Đã Duyệt" ở
        // trên. CỐ Ý chỉ áp dụng khi tài liệu ĐÃ ĐƯỢC CHỦ ĐỘNG phát hành
        // (doc.published) — Đã Duyệt xong KHÔNG tự động mở quyền xem này,
        // phải có người bấm "Phát hành" riêng (xem publishDoc ở app.js/route
        // POST /api/docs/:id/publish) mới tính. Chỉ CỘNG THÊM phạm vi xem
        // (OR với viewApprovedAll/Depts phía trên), không thay thế/thu hẹp
        // quyền đã cấp từ trước.
        if (doc.published) {
            if (user.perms.viewPublishedAll) return true;
            if (user.perms.viewPublishedDepts && user.perms.viewPublishedDepts.includes(doc.dept)) return true;
        }
    } else {
        if (user.perms.viewDraftAll) return true;
        if (user.perms.viewDraftDepts && user.perms.viewDraftDepts.includes(doc.dept)) return true;
        if (doc.creator_username === user.username) return true;
    }
    const cfg = deptWorkflows[doc.dept];
    if (cfg && cfg.approvers && cfg.approvers[doc.current_step_order] === user.username) return true;
    return false;
}

function canDownloadDocRow(user, doc) {
    if (user.perms.admin) return true;
    if (user.perms.downloadAll) return true;
    if (user.perms.downloadDepts && user.perms.downloadDepts.includes(doc.dept)) return true;
    return false;
}

// --- MIDDLEWARE XÁC THỰC / PHÂN QUYỀN ---
async function requireAuth(req, res, next) {
    try {
        const token = req.cookies[TOKEN_COOKIE];
        if (!token) return res.status(401).json({ error: 'Chưa đăng nhập.' });

        const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
        const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [payload.id]);
        const dbUser = rows[0];
        if (!dbUser) return res.status(401).json({ error: 'Tài khoản không tồn tại.' });
        if (!dbUser.active) return res.status(401).json({ error: 'Tài khoản đã bị khóa, vui lòng liên hệ quản trị viên.' });
        // Token mang theo "phiên bản" tại thời điểm đăng nhập — nếu mật khẩu đã
        // bị đổi sau đó (token_version tăng lên), token cũ (kể cả chưa hết hạn
        // 8h, kể cả bị đánh cắp trước khi đổi mật khẩu) lập tức bị từ chối.
        if ((payload.v || 1) !== (dbUser.token_version || 1)) {
            return res.status(401).json({ error: 'Phiên đăng nhập đã hết hiệu lực do mật khẩu vừa được thay đổi, vui lòng đăng nhập lại.' });
        }

        req.user = dbUser;
        req.user.perms = await resolveUserPerms(dbUser);
        // payload.exp tính bằng GIÂY (chuẩn JWT) — client cần mốc mili-giây để
        // tự tính còn bao lâu thì hết phiên (xem newSessionExpiresAt() và
        // POST /api/auth/refresh).
        req.tokenExpiresAtMs = payload.exp * 1000;
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
    }
}

function requireAdmin(req, res, next) {
    if (!req.user || !req.user.perms || !req.user.perms.admin) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên.' });
    }
    // Quyền Admin bắt buộc phải có 2FA. Quyền admin được tính lại "sống" từ CSDL
    // ở mỗi request (để đổi quyền/nhóm quyền có hiệu lực ngay không cần đăng nhập
    // lại) — nhưng điều đó cũng có nghĩa 1 phiên đang mở của user KHÔNG-admin có
    // thể đột ngột trở thành admin giữa chừng (do được cấp quyền hoặc đổi nhóm
    // quyền) mà chưa từng làm 2FA. Chặn ở đây để buộc phiên đó đăng nhập lại và
    // đi qua luồng bắt buộc thiết lập 2FA trước khi được dùng quyền Admin.
    if (!req.user.totp_enabled) {
        return res.status(401).json({ error: 'Tài khoản Admin bắt buộc xác thực hai yếu tố. Vui lòng đăng nhập lại để thiết lập 2FA.' });
    }
    next();
}

// Dành riêng cho các route /api/license/* — cho phép Admin HOẶC tài khoản có
// quyền "Người quản lý License" (perms.licenseManager, toàn quyền trong module
// Bản quyền nhưng KHÔNG có quyền Admin ở các module khác) — không dùng
// requireAdmin thẳng cho các route này nữa để không khóa License Manager ra.
function requireLicenseOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.licenseManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người quản lý License.' });
    }
    next();
}

// (Quyền Chỉ xem) Dùng riêng cho các route ĐỌC (GET) của module License —
// cho phép thêm cả perms.licenseViewer (chỉ xem toàn bộ dữ liệu module,
// không có quyền tạo/sửa/xóa/duyệt gì) — mọi route GHI vẫn giữ nguyên
// requireLicenseOrAdmin ở trên, KHÔNG thêm licenseViewer vào đó.
function requireLicenseViewOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.licenseManager && !req.user.perms.licenseViewer && !req.user.perms.licenseApprover && !req.user.perms.licenseSelfApprove)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý License, Người xem License, hoặc Người duyệt License.' });
    }
    next();
}

// (Quyền Người duyệt — tách riêng khỏi quyền Quản lý) Dùng CHỈ cho các route
// duyệt/từ chối/yêu cầu bổ sung của module License — Admin luôn được, nhưng
// licenseManager (tạo/sửa/gửi) KHÔNG còn tự động có quyền duyệt hồ sơ của
// người khác nữa; phải được cấp thêm perms.licenseApprover riêng.
function requireLicenseApproveOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.licenseApprover)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người duyệt License.' });
    }
    next();
}

// (Quyền "Tự phê duyệt đính chính License" — licenseSelfApprove) Dùng RIÊNG
// cho route duyệt đính chính đăng ký mua (approve-correction) — mirror y hệt
// requireBudgetApproveOrSelfOrAdmin (budget2_lines). Chỉ mở cổng vào route
// (để người CHỈ có licenseSelfApprove, không có Admin/licenseApprover, còn
// gọi được route); bên trong handler còn 1 lớp kiểm tra nữa đảm bảo quyền
// này CHỈ tự duyệt được đính chính do chính mình đề xuất, không mở rộng ra
// duyệt đính chính của người khác.
function requireLicenseApproveOrSelfOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.licenseApprover || p.licenseSelfApprove)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người duyệt License, hoặc Quyền tự phê duyệt đính chính License.' });
    }
    next();
}

// Lưu ý: mặc định express-rate-limit tính theo địa chỉ IP (req.ip). Nếu nhiều
// người dùng cùng ra internet qua 1 địa chỉ IP chung (NAT văn phòng — rất phổ
// biến), TẤT CẢ sẽ dùng chung 1 hạn mức bên dưới. Hạn mức được đặt đủ rộng để
// chịu tải khoảng 200-300 người dùng đồng thời sau chung 1 IP mà vẫn chặn
// được dò mật khẩu hàng loạt.
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true, // chỉ đếm số lần đăng nhập THẤT BẠI, không tính lần thành công
    message: { error: 'Quá nhiều lần đăng nhập thất bại. Vui lòng thử lại sau ít phút.' }
});

// Khóa tạm theo TÀI KHOẢN, bổ sung cho loginLimiter (chỉ đếm theo IP) — chặn
// kiểu tấn công dò 1 tài khoản cụ thể phân tán qua nhiều IP khác nhau.
const MAX_FAILED_LOGIN_ATTEMPTS = 10;
const ACCOUNT_LOCKOUT_MINUTES = 15;
// (F6) Khóa tạm riêng cho bước xác thực mã 2FA — ngưỡng thấp hơn mật khẩu vì
// không gian mã 2FA nhỏ hơn nhiều (6 chữ số) nên phải chặn dò sớm hơn.
const MAX_FAILED_2FA_ATTEMPTS = 5;
const TOTP_LOCKOUT_MINUTES = 15;
// (L3 - whole-app) Hash bcrypt "giả" cố định, không ứng với mật khẩu thật nào
// — chỉ dùng để so sánh mất thời gian tương đương bcrypt.compare() thật khi
// username không tồn tại, chống dò username qua đo thời gian phản hồi.
const DUMMY_BCRYPT_HASH_FOR_TIMING = '$2b$12$ElWz5RF3pIdO4qNwh8yg5uFBTXomcGUs9zwRjCnKg61LvNHOvR2XW';

const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 6000,
    standardHeaders: true,
    legacyHeaders: false
});
app.use('/api', apiLimiter);

// Giới hạn chặt hơn cho các endpoint tốn tài nguyên hoặc dễ bị lạm dụng để
// phình dữ liệu/CPU dù đã đăng nhập hợp lệ — apiLimiter dùng chung 6000
// req/15 phút/IP quá rộng để chặn riêng các trường hợp này.
const logsWriteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Ghi nhật ký quá nhiều lần trong thời gian ngắn, vui lòng thử lại sau.' }
});
const captchaLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Yêu cầu mã xác nhận quá nhiều lần, vui lòng thử lại sau ít phút.' }
});
const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Tải lên quá nhiều lần trong thời gian ngắn, vui lòng thử lại sau.' }
});
// (L2) notify-next-approver gửi email thật — giới hạn riêng để không bị lợi
// dụng làm công cụ "dội bom" email tới người duyệt kế tiếp.
const notifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Gửi thông báo quá nhiều lần trong thời gian ngắn, vui lòng thử lại sau.' }
});

// --- ĐĂNG NHẬP QUA LDAP / ACTIVE DIRECTORY (tùy chọn, cấu hình trong Quản trị) ---
// Chỉ dùng kiểu "Direct Bind": ghép username với domain (UPN dạng
// user@domain hoặc NetBIOS dạng DOMAIN\user) rồi bind thẳng bằng chính mật
// khẩu người dùng nhập — không cần tài khoản dịch vụ (service account) để
// tra cứu AD trước. Dùng làm phương án dự phòng: chỉ thử LDAP khi mật khẩu
// local không khớp (xem route /api/auth/login bên dưới).
const LDAP_USERNAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

function buildLdapBindDn(username, ldapConfig) {
    if (ldapConfig.bindFormat === 'netbios') {
        return `${ldapConfig.domain}\\${username}`;
    }
    return `${username}@${ldapConfig.domain}`;
}

async function getLdapConfig() {
    const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'ldapConfig'");
    if (!cfgRows[0]) return null;
    return typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value;
}

async function ldapAuthenticate(username, password, ldapConfig) {
    // Chặn ký tự lạ trước khi ghép vào chuỗi bind DN — không phải vì đây là bộ
    // lọc LDAP search (không có nguy cơ LDAP injection kiểu filter ở đây do
    // dùng bind trực tiếp), mà để tránh username dị dạng gây lỗi khó hiểu hoặc
    // hành vi không mong muốn phía server AD.
    if (!LDAP_USERNAME_RE.test(username)) return false;
    // Lưu ý: thư viện ldapts coi kết nối là TLS bất cứ khi nào có truyền
    // tlsOptions, BẤT KỂ giao thức trong URL — nếu luôn truyền tlsOptions,
    // kết nối ldap:// (không mã hoá) sẽ bị ép thành ldaps:// và không bao giờ
    // kết nối được. Chỉ truyền tlsOptions khi URL thật sự là ldaps://.
    const isSecure = /^ldaps:\/\//i.test(String(ldapConfig.url || ''));
    const client = new LdapClient({
        url: ldapConfig.url,
        timeout: 5000,
        connectTimeout: 5000,
        ...(isSecure ? { tlsOptions: { rejectUnauthorized: ldapConfig.tlsRejectUnauthorized !== false } } : {})
    });
    try {
        await client.bind(buildLdapBindDn(username, ldapConfig), password);
        return true;
    } catch (e) {
        return false;
    } finally {
        try { await client.unbind(); } catch (e) { /* bỏ qua lỗi khi đóng kết nối */ }
    }
}

// --- Đồng bộ tài khoản Active Directory (module AD) ---
// Độc lập với ldapAuthenticate ở trên (dùng để đăng nhập) — bind bằng 1 tài
// khoản DỊCH VỤ có quyền duyệt thư mục, tìm toàn bộ user trong searchBaseDn,
// lưu snapshot vào ad_accounts. AD không lưu sẵn "ngày disable" nên hệ thống
// tự ghi nhận: chỉ đặt disabled_at = hôm nay ở đúng lần đồng bộ ĐẦU TIÊN phát
// hiện tài khoản chuyển từ active sang disable (so với lần đồng bộ trước).
async function ldapSyncAccounts() {
    const ldapConfig = await getLdapConfig();
    if (!ldapConfig || !ldapConfig.adSyncEnabled || !ldapConfig.url || !ldapConfig.serviceBindDn || !ldapConfig.searchBaseDn) {
        throw new Error('Chưa cấu hình đủ thông tin để đồng bộ AD (URL/Bind DN/Base DN).');
    }
    const isSecure = /^ldaps:\/\//i.test(String(ldapConfig.url || ''));
    const client = new LdapClient({
        url: ldapConfig.url,
        timeout: 20000,
        connectTimeout: 5000,
        ...(isSecure ? { tlsOptions: { rejectUnauthorized: ldapConfig.tlsRejectUnauthorized !== false } } : {})
    });
    let entries;
    try {
        await client.bind(ldapConfig.serviceBindDn, ldapConfig.servicePassword || '');
        const attributes = ['sAMAccountName', 'displayName', 'mail', 'userAccountControl'];
        if (ldapConfig.companyAttr) attributes.push(ldapConfig.companyAttr);
        if (ldapConfig.orgUnitAttr) attributes.push(ldapConfig.orgUnitAttr);
        // AD mặc định giới hạn ~1000 kết quả/lượt tìm kiếm (LDAP code 0x4 —
        // sizeLimitExceeded) nếu không bật phân trang; bật paged để client tự
        // lấy hết nhiều trang, không phụ thuộc quy mô OU tìm kiếm.
        const result = await client.search(ldapConfig.searchBaseDn, {
            scope: 'sub',
            filter: '(&(objectClass=user)(objectCategory=person))',
            attributes,
            paged: { pageSize: 1000 }
        });
        entries = result.searchEntries;
    } finally {
        try { await client.unbind(); } catch (e) { /* bỏ qua lỗi khi đóng kết nối */ }
    }

    const [existingRows] = await pool.query('SELECT username, active FROM ad_accounts');
    const wasActiveByUsername = new Map(existingRows.map(r => [r.username, !!r.active]));
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();

    let created = 0, updated = 0;
    for (const entry of entries) {
        const username = String(entry.sAMAccountName || '').trim();
        if (!username) continue;
        const fullName = String(entry.displayName || '').trim() || null;
        const email = String(entry.mail || '').trim() || null;
        const uac = Number(entry.userAccountControl) || 0;
        const active = (uac & 2) === 0; // bit ACCOUNTDISABLE
        const company = ldapConfig.companyAttr ? (String(entry[ldapConfig.companyAttr] || '').trim() || null) : null;
        const orgUnit = ldapConfig.orgUnitAttr ? (String(entry[ldapConfig.orgUnitAttr] || '').trim() || null) : null;

        if (!wasActiveByUsername.has(username)) {
            // Lần đầu thấy tài khoản này — nếu đã disable ngay từ lần đầu thì
            // không biết chính xác ngày disable thật, để trống thay vì đoán.
            await pool.query(
                'INSERT INTO ad_accounts (username, full_name, email, active, company, org_unit, disabled_at, last_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [username, fullName, email, active, company, orgUnit, null, nowIso]
            );
            created++;
        } else {
            const wasActive = wasActiveByUsername.get(username);
            const justDisabled = wasActive && !active;
            if (justDisabled) {
                await pool.query(
                    'UPDATE ad_accounts SET full_name=?, email=?, active=?, company=?, org_unit=?, disabled_at=?, last_synced_at=? WHERE username=?',
                    [fullName, email, active, company, orgUnit, today, nowIso, username]
                );
            } else if (active) {
                await pool.query(
                    'UPDATE ad_accounts SET full_name=?, email=?, active=?, company=?, org_unit=?, disabled_at=NULL, last_synced_at=? WHERE username=?',
                    [fullName, email, active, company, orgUnit, nowIso, username]
                );
            } else {
                await pool.query(
                    'UPDATE ad_accounts SET full_name=?, email=?, active=?, company=?, org_unit=?, last_synced_at=? WHERE username=?',
                    [fullName, email, active, company, orgUnit, nowIso, username]
                );
            }
            updated++;
        }
    }

    // Trước đây chỉ INSERT/UPDATE các tài khoản còn xuất hiện trong kết quả
    // tìm kiếm AD lần này — không đối chiếu để phát hiện tài khoản đã bị XÓA
    // HẲN khỏi AD (không chỉ disable). Báo cáo "Kiểm soát" dùng đúng bảng này
    // để cảnh báo nhân viên nghỉ việc còn giữ license (điều kiện active=0) —
    // nếu IT xóa hẳn tài khoản AD thay vì disable, dòng ad_accounts tương ứng
    // giữ active=1 mãi mãi, cảnh báo kiểm soát sẽ bỏ sót trường hợp này. Đánh
    // dấu inactive các tài khoản có last_synced_at CŨ HƠN lần đồng bộ này.
    const syncedUsernames = new Set(entries.map(e => String(e.sAMAccountName || '').trim()).filter(Boolean));
    const removedUsernames = existingRows.filter(r => r.active && !syncedUsernames.has(r.username)).map(r => r.username);
    let removed = 0;
    if (removedUsernames.length > 0) {
        await pool.query(
            `UPDATE ad_accounts SET active = FALSE, disabled_at = ?, last_synced_at = ? WHERE username IN (${removedUsernames.map(() => '?').join(',')})`,
            [today, nowIso, ...removedUsernames]
        );
        removed = removedUsernames.length;
    }

    // (Đồng bộ Email nhân viên từ AD) Mã NV (lic_employees.employee_code) quy
    // ước trùng với Username đăng nhập Windows (ad_accounts.username, tức
    // sAMAccountName) — khớp được thì luôn ghi đè Email nhân viên bằng đúng
    // Email AD mới nhất (nguồn đáng tin cậy hơn nhập tay, luôn cập nhật theo
    // thực tế). Nhân viên không khớp AD nào (VD cộng tác viên không có tài
    // khoản AD) giữ nguyên Email đã nhập tay, không đụng tới. Nhân viên đã bật
    // cờ email_locked (Admin chủ động chặn, xem PUT .../employees/:id và bulk
    // .../employees/bulk-email-lock) cũng được bỏ qua — cho phép giữ 1 Email
    // nhập tay khác hẳn AD mà không bị đồng bộ ghi đè lại ở lần chạy kế tiếp.
    await pool.query(`
        UPDATE lic_employees e
        JOIN ad_accounts ad ON LOWER(TRIM(e.employee_code)) = LOWER(ad.username)
        SET e.email = ad.email
        WHERE e.employee_code IS NOT NULL AND e.employee_code <> ''
          AND ad.email IS NOT NULL AND ad.email <> ''
          AND (e.email IS NULL OR e.email <> ad.email)
          AND e.email_locked = 0
    `);

    return { total: entries.length, created, updated, removed };
}

async function getAdLastSyncAt() {
    const [rows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'adLastSyncAt'");
    if (!rows[0]) return 0;
    const v = typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value;
    return v && v.at ? new Date(v.at).getTime() : 0;
}
async function setAdLastSyncAt() {
    const payload = JSON.stringify({ at: new Date().toISOString() });
    await pool.query(
        'INSERT INTO app_configs (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = ?',
        ['adLastSyncAt', payload, payload]
    );
}
// Đồng bộ AD theo lịch hàng ngày: kiểm tra mỗi giờ xem đã quá 24h kể từ lần
// đồng bộ gần nhất chưa, thay vì dùng cron riêng — đơn giản, không cần thêm
// hạ tầng, phù hợp với 1 tiến trình Node duy nhất của ứng dụng này.
async function maybeRunScheduledAdSync() {
    try {
        const ldapConfig = await getLdapConfig();
        if (!ldapConfig || !ldapConfig.adSyncEnabled) return;
        const lastSyncAt = await getAdLastSyncAt();
        if (Date.now() - lastSyncAt < 24 * 60 * 60 * 1000) return;
        const result = await ldapSyncAccounts();
        await setAdLastSyncAt();
        console.log(`🔄 Đồng bộ AD tự động theo lịch: ${result.created} mới, ${result.updated} cập nhật (tổng ${result.total}).`);
    } catch (e) {
        console.error('❌ Lỗi đồng bộ AD theo lịch:', e.message);
    }
}
if (isScheduledJobOwner) {
    setInterval(maybeRunScheduledAdSync, 60 * 60 * 1000);
    setTimeout(maybeRunScheduledAdSync, 10000);
}

// --- Module Quản lý CNTT: cấu hình email SMTP thật + engine nhắc hết hạn ---
// Đọc cấu hình SMTP thật (kể cả tài khoản/mật khẩu) — CHỈ dùng nội bộ server,
// khác với bootstrap trả về client (phải che mật khẩu, xem route bên dưới).
async function getEmailConfig() {
    const [rows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'emailConfig'");
    if (!rows[0]) return null;
    return typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value;
}

function buildMailTransporter(emailConfig) {
    return nodemailer.createTransport({
        host: emailConfig.smtpHost,
        port: Number(emailConfig.smtpPort) || 587,
        secure: !!emailConfig.smtpSecure,
        auth: (emailConfig.smtpUser && emailConfig.smtpPass) ? { user: emailConfig.smtpUser, pass: emailConfig.smtpPass } : undefined,
        // (Gateway nội bộ dùng chứng chỉ tự ký/CA nội bộ — VD Postfix công ty)
        // Mặc định vẫn xác thực chứng chỉ TLS như Node.js thường làm
        // (rejectUnauthorized: true) — chỉ tắt khi Admin chủ động chọn "Không"
        // ở mục Xác thực chứng chỉ TLS, giống hệt cơ chế tlsRejectUnauthorized
        // đã có sẵn cho LDAPS. Áp dụng cho cả 2 kiểu kết nối (secure=true tức
        // TLS ngay từ đầu kết nối — cổng 465/SMTPS, lẫn secure=false nhưng
        // server nâng cấp lên TLS giữa chừng qua STARTTLS — cổng 587/25).
        tls: { rejectUnauthorized: emailConfig.smtpTlsRejectUnauthorized !== false },
        // (Bỏ qua STARTTLS hoàn toàn) Mặc định khi secure:false, nodemailer vẫn
        // tự ý nâng cấp lên TLS giữa chừng (STARTTLS) nếu server quảng cáo hỗ
        // trợ trong phản hồi EHLO — đúng/cần thiết cho đa số máy chủ chuẩn
        // (Gmail, Office365, SMTP công ty qua port 587 thường BẮT BUỘC
        // STARTTLS). Nhưng 1 số máy chủ SMTP nội bộ hoàn toàn không mã hoá (VD
        // Postfix LAN) có thể quảng cáo STARTTLS dù cấu hình/chứng chỉ TLS
        // phía đó bị lỗi, khiến nâng cấp ngầm thất bại dù Admin đã chọn
        // "Không" cho SSL — từ ngoài nhìn vào giống hệt "SSL vẫn bị ép bật".
        // Chỉ bật cờ này khi Admin CHỦ ĐỘNG tick "Bỏ qua STARTTLS" (mặc định
        // tắt, không ảnh hưởng mọi cấu hình STARTTLS chuẩn đang chạy tốt).
        ignoreTLS: !!emailConfig.smtpIgnoreStartTls,
        // Không để 1 SMTP không phản hồi (sai host/mạng chặn) làm treo request
        // lâu — báo lỗi sớm để Admin biết cấu hình sai thay vì chờ vô thời hạn.
        // 10s cũ QUÁ NGẮN cho 1 số gateway chống spam (VD Proxmox Mail Gateway)
        // cố ý "trì hoãn lời chào" (greeting delay) vài chục giây để lọc bot —
        // gặp đúng gateway dạng này sẽ LUÔN báo lỗi "Timeout" dù cấu hình
        // SSL/STARTTLS đúng 100%, dễ hiểu lầm là lỗi cấu hình. Nới lên 30s để
        // đủ chờ qua bước trì hoãn này, vẫn đủ ngắn để báo lỗi sớm nếu thật sự
        // sai host/mạng chặn (lúc đó là connectionTimeout 30s báo ngay, không
        // phải chờ vô thời hạn).
        connectionTimeout: 30000,
        greetingTimeout: 30000,
        socketTimeout: 30000
    });
}

// Gửi email THẬT qua SMTP đã cấu hình — dùng chung cho mọi nơi cần gửi email
// thật trong hệ thống (nhắc hết hạn module CNTT, thông báo chuyển duyệt tài
// liệu...). Luôn ghi audit log kết quả (thành công/thất bại/bỏ qua) để Admin
// tra cứu trong Log Hệ Thống — module ghi log theo đúng nơi gọi (mặc định
// IT_ASSETS để tương thích ngược) chứ không cố định, để Admin lọc log đúng
// tính năng khi tra cứu (L7: trước đây mọi lời gọi đều bị gắn nhãn IT_ASSETS
// kể cả email thông báo duyệt tài liệu của module Docs).
// (L4c) Chuỗi mô tả chi tiết lỗi SMTP dùng CHUNG cho cả gửi email thật
// (sendRealEmail, ghi vào Log Hệ Thống) lẫn "Gửi Email Thử" (chỉ hiện ngay
// trên form, xem /api/system/email-config/test) — trước đây Log Hệ Thống
// chỉ ghi đúng 1 chữ err.message (VD "Timeout") nên không tự chẩn đoán được
// y hệt vấn đề gặp phải khi dò qua "Gửi Email Thử"; nay cả 2 nơi đều cho
// cùng 1 mức chi tiết: thời gian xử lý, mã lỗi, bước SMTP (command) đang dở,
// phản hồi thô từ server nếu có.
function emailErrorDetail(err, elapsedMs) {
    const parts = [`${elapsedMs}ms`];
    if (err.code) parts.push(`code=${err.code}`);
    if (err.command) parts.push(`command=${err.command}`);
    if (err.responseCode || err.response) parts.push(`response=${err.responseCode || ''} ${err.response || ''}`.trim());
    return parts.join(', ');
}
async function sendRealEmail(to, subject, html, { module = 'IT_ASSETS', actionPrefix = 'SEND_EMAIL' } = {}) {
    if (!to) return { skipped: true };
    const emailConfig = await getEmailConfig();
    if (!emailConfig || !emailConfig.enabled) {
        await writeAuditLog({ module, actionType: `${actionPrefix}_SKIPPED`, status: 'FAILED', targetObject: to, description: `Email "${subject}" tới ${to} bị bỏ qua vì cấu hình SMTP đang tắt.` });
        return { skipped: true };
    }
    const startedAt = Date.now();
    try {
        const transporter = buildMailTransporter(emailConfig);
        await transporter.sendMail({ from: emailConfig.senderEmail || 'dms-noreply@company.com', to, subject, html });
        await writeAuditLog({ module, actionType: `${actionPrefix}_SUCCESS`, status: 'SUCCESS', targetObject: to, description: `Đã gửi email "${subject}" tới ${to} (${Date.now() - startedAt}ms).` });
        return { success: true };
    } catch (err) {
        const elapsedMs = Date.now() - startedAt;
        console.error(`❌ Lỗi gửi email tới ${to}:`, err.message, { code: err.code, command: err.command, response: err.response, elapsedMs });
        await writeAuditLog({ module, actionType: `${actionPrefix}_FAILED`, status: 'FAILED', targetObject: to, description: `Gửi email "${subject}" tới ${to} thất bại qua ${emailConfig.smtpHost}:${emailConfig.smtpPort} (SSL=${emailConfig.smtpSecure ? 'Có' : 'Không'}): ${err.message} [${emailErrorDetail(err, elapsedMs)}]` });
        return { success: false, error: err.message };
    }
}

// Gửi thử 1 email bằng CHÍNH cấu hình đang gõ trên form (chưa bắt buộc phải
// lưu trước) — giúp Admin tự chẩn đoán lỗi kết nối SMTP (VD gateway Postfix
// nội bộ dùng cổng 465/SSL với chứng chỉ tự ký) ngay trên giao diện, thay vì
// phải đoán qua 1 dòng SEND_EMAIL_FAILED ẩn trong System Logs ở lần gửi thật
// kế tiếp. KHÔNG dùng sendRealEmail() ở trên vì hàm đó luôn đọc cấu hình đã
// LƯU trong CSDL — ở đây cần test với giá trị đang gõ dở, có thể khác hẳn.
app.post('/api/system/email-config/test', requireAuth, requireAdmin, async (req, res) => {
    const body = req.body || {};
    const to = String(body.to || '').trim();
    if (!to || !EMAIL_RE.test(to)) {
        return res.status(400).json({ error: 'Vui lòng nhập đúng 1 địa chỉ email để gửi thử.' });
    }
    if (!body.smtpHost || !String(body.smtpHost).trim()) {
        return res.status(400).json({ error: 'Thiếu địa chỉ máy chủ SMTP.' });
    }
    const port = Number(body.smtpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return res.status(400).json({ error: 'Cổng SMTP không hợp lệ (phải từ 1 đến 65535).' });
    }
    // Mật khẩu để trống hoặc gửi lại chuỗi che '••••••••' (form chưa đổi) ->
    // test với mật khẩu THẬT đã lưu, giống hệt quy ước ở PUT lưu cấu hình.
    let smtpPass = body.smtpPass;
    if (!smtpPass || !String(smtpPass).trim() || smtpPass === '••••••••') {
        const existing = await getEmailConfig();
        smtpPass = (existing && existing.smtpPass) || '';
    }
    const testConfig = {
        smtpHost: String(body.smtpHost).trim(),
        smtpPort: port,
        smtpSecure: !!body.smtpSecure,
        smtpUser: body.smtpUser ? String(body.smtpUser).trim() : '',
        smtpPass,
        smtpTlsRejectUnauthorized: body.smtpTlsRejectUnauthorized !== false,
        smtpIgnoreStartTls: !!body.smtpIgnoreStartTls,
        senderEmail: body.senderEmail ? String(body.senderEmail).trim() : 'dms-noreply@company.com'
    };
    // (L4b) Báo cáo lỗi chi tiết — chỉ 1 dòng err.message không đủ để tự chẩn
    // đoán gateway nội bộ khó tính (VD Proxmox Mail Gateway: cùng 1 câu
    // "Timeout" nhưng có thể là connectionTimeout/greetingTimeout/socketTimeout
    // khác nhau tuỳ đã kết nối TCP được chưa). Trả thêm: elapsedMs (phân biệt
    // "chết ngay" vs "chờ hết giờ" — tự suy ra đang timeout ở bước nào dựa vào
    // mốc connectionTimeout 30s hiện tại), err.command (lệnh SMTP cuối cùng
    // đang chờ phản hồi lúc lỗi — 'CONN' nghĩa là còn ở bước kết nối/bắt tay,
    // chưa tới cả EHLO), err.response/responseCode (nguyên văn dòng phản hồi
    // SMTP thật nếu server có trả lời), và chính cấu hình đã test để đối chiếu.
    const startedAt = Date.now();
    try {
        const transporter = buildMailTransporter(testConfig);
        await transporter.verify();
        await transporter.sendMail({
            from: testConfig.senderEmail,
            to,
            subject: '[DMS] Email thử nghiệm cấu hình SMTP',
            html: `Đây là email thử nghiệm xác nhận cấu hình SMTP (${escapeHtmlServer(testConfig.smtpHost)}:${testConfig.smtpPort}${testConfig.smtpSecure ? ', SSL' : ''}) hoạt động đúng — gửi lúc ${new Date().toLocaleString('vi-VN')} bởi ${escapeHtmlServer(req.user.username)}.`
        });
        await writeAuditLog({ module: 'SYSTEM_CONFIG', actionType: 'TEST_EMAIL_CONFIG', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: to, description: `Gửi email thử thành công qua ${testConfig.smtpHost}:${testConfig.smtpPort} tới ${to}.` });
        res.json({ success: true, elapsedMs: Date.now() - startedAt });
    } catch (err) {
        const elapsedMs = Date.now() - startedAt;
        console.error('❌ Lỗi gửi email thử:', err.message, { code: err.code, command: err.command, response: err.response, elapsedMs });
        await writeAuditLog({ module: 'SYSTEM_CONFIG', actionType: 'TEST_EMAIL_CONFIG', status: 'FAILED', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: to, description: `Gửi email thử thất bại qua ${testConfig.smtpHost}:${testConfig.smtpPort} (SSL=${testConfig.smtpSecure ? 'Có' : 'Không'}): ${err.message} [${emailErrorDetail(err, elapsedMs)}]` });
        // Trả thẳng err.message (nodemailer) cho Admin — các lỗi thường gặp với
        // gateway nội bộ: "self signed certificate"/"unable to verify the first
        // certificate" (chứng chỉ tự ký, tắt Xác thực chứng chỉ TLS để qua),
        // "ECONNREFUSED"/"ETIMEDOUT" (sai host/port hoặc firewall chặn),
        // "Invalid login"/"535" (sai tài khoản/mật khẩu SMTP).
        res.status(400).json({
            error: err.message,
            code: err.code || null,
            command: err.command || null,
            response: err.response || null,
            responseCode: err.responseCode || null,
            elapsedMs,
            tested: { host: testConfig.smtpHost, port: testConfig.smtpPort, secure: testConfig.smtpSecure, ignoreTLS: testConfig.smtpIgnoreStartTls, tlsRejectUnauthorized: testConfig.smtpTlsRejectUnauthorized }
        });
    }
});

// (L4 - whole-app) Trước đây chỉ bắt buộc tối thiểu 6 ký tự, không yêu cầu độ
// phức tạp nào — nâng lên 8 ký tự + ít nhất 2 trong 3 nhóm (chữ/số/ký tự đặc
// biệt) để giảm rủi ro mật khẩu quá đơn giản (VD "123456", "aaaaaaaa"), áp
// dụng thống nhất cho cả 2 nơi đặt mật khẩu (tự đổi ở /api/profile và Admin
// đặt hàng loạt qua sync users).
function weakPasswordError(pw) {
    const s = String(pw);
    if (s.length < 8) return 'Mật khẩu phải có ít nhất 8 ký tự.';
    let groups = 0;
    if (/[a-zA-Z]/.test(s)) groups++;
    if (/[0-9]/.test(s)) groups++;
    if (/[^a-zA-Z0-9]/.test(s)) groups++;
    if (groups < 2) return 'Mật khẩu phải kết hợp ít nhất 2 trong 3 loại: chữ cái, chữ số, ký tự đặc biệt.';
    return null;
}

function escapeHtmlServer(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// (FIX) So sánh sâu, KHÔNG phụ thuộc thứ tự thuộc tính object — dùng thay cho
// JSON.stringify(a) !== JSON.stringify(b) ở MỌI chỗ đối chiếu 1 giá trị gửi
// từ client với 1 giá trị vừa đọc lại từ cột kiểu JSON thật của MySQL (VD
// docs.history). MySQL (khác MariaDB) KHÔNG đảm bảo giữ nguyên thứ tự khóa
// object khi lưu/đọc lại cột JSON — document hoàn toàn giống hệt về nội dung
// có thể đọc lại với thứ tự khóa khác thứ tự lúc client gửi lên, khiến
// JSON.stringify(a) !== JSON.stringify(b) dù a và b có nghĩa y hệt nhau.
// Bug thật đã gặp: duyệt 1 tài liệu PENDING bị báo "Dữ liệu duyệt tài liệu
// [...] không hợp lệ" cho một tài liệu KHÁC đã Đã Duyệt từ trước, hoàn toàn
// không bị đụng tới trong cùng lượt đồng bộ — vì lịch sử (history) của tài
// liệu đó đọc lại từ MySQL có thứ tự khóa khác bản client đang giữ, bị chấm
// là "đã đổi" (workflowChanged) một cách sai lệch. Mảng vẫn so sánh ĐÚNG thứ
// tự phần tử (thứ tự các lượt duyệt trong history có ý nghĩa, không được đảo).
function deepEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    const keysA = Object.keys(a), keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
}

async function getItReminderConfig() {
    const [rows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'itReminderConfig'");
    const raw = rows[0] ? (typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value) : {};
    const days = Array.isArray(raw.daysBeforeList) ? raw.daysBeforeList.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 365) : [];
    return {
        enabled: raw.enabled !== false,
        daysBeforeList: days.length ? [...new Set(days)].sort((a, b) => b - a) : [30, 15, 7]
    };
}

// Quét toàn bộ đầu mục CNTT còn theo dõi (active=1), gửi email nhắc tới người
// phụ trách + toàn bộ Admin khi hôm nay khớp đúng 1 trong các mốc đã cấu hình
// (VD 30/15/7 ngày trước hạn) HOẶC đúng ngày hết hạn (mốc 0 — LUÔN kiểm tra,
// không phụ thuộc cấu hình, để không bao giờ bỏ sót thông báo ngày hết hạn
// thật sự). it_reminder_sent khoá theo (item, ngày hết hạn, mốc) để 1 mốc chỉ
// gửi đúng 1 lần cho mỗi chu kỳ hạn — nếu đầu mục được gia hạn sang ngày hết
// hạn mới, khoá đổi theo nên sẽ được nhắc lại từ đầu, đúng như mong đợi.
async function runExpiryReminderCheck() {
    const reminderConfig = await getItReminderConfig();
    if (!reminderConfig.enabled) return { checked: 0, sent: 0, disabled: true };
    const thresholds = [...new Set([...reminderConfig.daysBeforeList, 0])];

    const [items] = await pool.query(
        'SELECT i.*, c.name AS category_name FROM it_items i JOIN it_categories c ON c.id = i.category_id WHERE i.active = 1 AND i.deleted_at IS NULL'
    );
    const [allUsers] = await pool.query('SELECT id, email, active, perms, permission_group_id FROM users');
    const itGroupPermsMap = await loadPermissionGroupPermsMap();
    const adminEmails = allUsers
        .filter(u => u.active && resolvePermsWithMap(u, itGroupPermsMap).admin)
        .map(u => u.email).filter(Boolean);
    // Chỉ lấy email của user còn active — trước đây lấy cả user đã bị khóa,
    // khiến hệ thống tiếp tục gửi email nhắc hạn tới người phụ trách đã nghỉ
    // việc/bị khóa tài khoản khi đầu mục chưa kịp đổi người phụ trách mới.
    const emailById = new Map(allUsers.filter(u => u.active).map(u => [u.id, u.email]));

    const todayStr = fmtDate(new Date());
    let sentCount = 0;
    for (const item of items) {
        const expiryStr = fmtDate(item.expiry_date);
        const daysLeft = Math.round((new Date(`${expiryStr}T00:00:00`) - new Date(`${todayStr}T00:00:00`)) / 86400000);
        for (const daysBefore of thresholds) {
            // Trước đây chỉ khớp CHÍNH XÁC 1 ngày (daysLeft === daysBefore) — nếu
            // server ngừng chạy (downtime) đúng vào ngày đó, hoặc cấu hình nhắc
            // hẹn vừa được bật lại sau khi đã qua mốc, mốc đó KHÔNG BAO GIỜ được
            // gửi lại (daysLeft chỉ giảm dần, không bao giờ bằng lại giá trị cũ).
            // Đổi thành "còn <= daysBefore ngày" để tự động bắt kịp các mốc đã bị
            // bỏ lỡ — bảng it_reminder_sent (khóa theo item+expiry+daysBefore) vẫn
            // đảm bảo mỗi mốc chỉ gửi đúng 1 lần, không gửi lặp lại mỗi ngày.
            if (daysLeft > daysBefore) continue;
            // Giành "quyền gửi" TRƯỚC khi gửi email (không phải SELECT-rồi-gửi-
            // rồi-mới-INSERT như trước) — INSERT IGNORE dựa vào UNIQUE KEY
            // (item_id, expiry_date, days_before) nên atomic ở tầng CSDL: nếu 2
            // lượt quét chạy gần như đồng thời (nút "Kiểm tra ngay" + job lịch
            // trùng giờ), chỉ đúng 1 lượt insert thành công (affectedRows=1) và
            // được phép gửi — tránh gửi trùng email nhắc hạn cho cùng 1 mốc.
            const [claim] = await pool.query(
                'INSERT IGNORE INTO it_reminder_sent (item_id, expiry_date, days_before, sent_at) VALUES (?, ?, ?, ?)',
                [item.id, expiryStr, daysBefore, new Date().toISOString()]
            );
            if (claim.affectedRows === 0) continue; // lượt quét khác đã giành và đang/đã gửi

            const recipients = new Set(adminEmails);
            if (item.owner_user_id && emailById.get(item.owner_user_id)) recipients.add(emailById.get(item.owner_user_id));
            if (item.owner_email) recipients.add(item.owner_email);
            const toList = [...recipients].filter(Boolean);

            if (toList.length) {
                // Nội dung email PHẢI dùng daysLeft (số ngày còn lại THẬT của
                // item), không dùng daysBefore (chỉ là ngưỡng nội bộ để quyết
                // định có gửi hay không) — do cơ chế "bắt kịp mốc đã bị bỏ lỡ"
                // ở trên (daysLeft > daysBefore continue) có thể khớp NHIỀU
                // ngưỡng cùng lúc trong 1 lượt quét (VD item mới tạo đã hết
                // hạn sau 7 ngày sẽ khớp cả 3 ngưỡng 30/15/7), dùng daysBefore
                // sẽ gửi tới 3 email với nội dung sai sự thật khác nhau (VD
                // "sẽ hết hạn sau 30 ngày" cho 1 item chỉ còn 7 ngày, thậm chí
                // đã hết hạn) — xác nhận qua kiểm thử thật.
                const daysLeftDesc = daysLeft > 0
                    ? `sẽ hết hạn sau <b>${daysLeft} ngày</b> nữa`
                    : (daysLeft === 0 ? 'đã đến ngày hết hạn hôm nay' : `đã hết hạn được <b>${-daysLeft} ngày</b>`);
                const subjectDesc = daysLeft > 0 ? `sẽ hết hạn sau ${daysLeft} ngày` : (daysLeft === 0 ? 'đã đến hạn hôm nay' : `đã hết hạn được ${-daysLeft} ngày`);
                const subject = `[DMS] "${item.name}" ${subjectDesc} (${expiryStr})`;
                const html = `<p>Đầu mục <b>${escapeHtmlServer(item.name)}</b> (${escapeHtmlServer(item.category_name)})`
                    + `${item.provider ? ` — nhà cung cấp <b>${escapeHtmlServer(item.provider)}</b>` : ''} `
                    + `${daysLeftDesc} `
                    + `(ngày hết hạn: <b>${expiryStr}</b>).</p>`
                    + `<p>Vui lòng kiểm tra và gia hạn kịp thời để tránh gián đoạn dịch vụ.</p>`;
                for (const to of toList) {
                    await sendRealEmail(to, subject, html);
                }
                sentCount++;
            }
        }
    }
    return { checked: items.length, sent: sentCount };
}

async function getItExpiryLastCheckAt() {
    const [rows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'itExpiryLastCheckAt'");
    if (!rows[0]) return 0;
    const v = typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value;
    return v && v.at ? new Date(v.at).getTime() : 0;
}
async function setItExpiryLastCheckAt() {
    const payload = JSON.stringify({ at: new Date().toISOString() });
    await pool.query(
        'INSERT INTO app_configs (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = ?',
        ['itExpiryLastCheckAt', payload, payload]
    );
}
// Kiểm tra hạn CNTT theo lịch hàng ngày — cùng cơ chế với đồng bộ AD ở trên
// (kiểm tra mỗi giờ xem đã quá 24h kể từ lần chạy gần nhất chưa), không cần
// thêm hạ tầng cron riêng.
async function maybeRunScheduledExpiryCheck() {
    try {
        const lastCheckAt = await getItExpiryLastCheckAt();
        if (Date.now() - lastCheckAt < 24 * 60 * 60 * 1000) return;
        const result = await runExpiryReminderCheck();
        await setItExpiryLastCheckAt();
        console.log(`🔔 Kiểm tra hạn CNTT theo lịch: ${result.checked} đầu mục, ${result.sent} email nhắc đã gửi.`);
    } catch (e) {
        console.error('❌ Lỗi kiểm tra hạn CNTT theo lịch:', e.message);
    }
}
if (isScheduledJobOwner) {
    setInterval(maybeRunScheduledExpiryCheck, 60 * 60 * 1000);
    setTimeout(maybeRunScheduledExpiryCheck, 15000);
}

// --- Tự động chuyển Hợp đồng/Phụ lục/Bảo lãnh "Đã duyệt" quá Ngày hết hạn
// sang trạng thái "Hết hạn" (EXPIRED) — quét mỗi giờ, chỉ là UPDATE điều
// kiện đơn giản nên không cần cơ chế throttle qua app_configs như job nhắc
// hạn CNTT (gửi email) ở trên. Bảo lãnh "Vô thời hạn" (has_term = 0) không
// bao giờ hết hạn nên không nằm trong điều kiện quét. Sửa 1 bản ghi đang
// EXPIRED (xem PUT .../:id) sẽ tự đưa status về PENDING để chờ duyệt lại —
// không xung đột với job này (job chỉ đụng tới status đang APPROVED).
async function runContractExpiryCheck() {
    const [r1] = await pool.query(`UPDATE ctr_contracts SET status = 'EXPIRED' WHERE status = 'APPROVED' AND expiry_date IS NOT NULL AND expiry_date < CURDATE()`);
    const [r2] = await pool.query(`UPDATE ctr_addendums SET status = 'EXPIRED' WHERE status = 'APPROVED' AND expiry_date IS NOT NULL AND expiry_date < CURDATE()`);
    const [r3] = await pool.query(`UPDATE ctr_guarantees SET status = 'EXPIRED' WHERE status = 'APPROVED' AND has_term = 1 AND expiry_date IS NOT NULL AND expiry_date < CURDATE()`);
    return { contracts: r1.affectedRows, addendums: r2.affectedRows, guarantees: r3.affectedRows };
}
async function maybeRunScheduledContractExpiryCheck() {
    try {
        const r = await runContractExpiryCheck();
        if (r.contracts || r.addendums || r.guarantees) {
            console.log(`⏰ Tự động chuyển "Hết hạn": ${r.contracts} hợp đồng, ${r.addendums} phụ lục, ${r.guarantees} bảo lãnh.`);
        }
    } catch (e) {
        console.error('❌ Lỗi kiểm tra Hợp đồng/Phụ lục/Bảo lãnh hết hạn:', e.message);
    }
}
if (isScheduledJobOwner) {
    setInterval(maybeRunScheduledContractExpiryCheck, 60 * 60 * 1000);
    setTimeout(maybeRunScheduledContractExpiryCheck, 15000);
}

// --- Kiểm soát License tự động: đối chiếu nhân viên đang giữ license với
// tài khoản AD đã bị disable (đúng logic báo cáo "Kiểm soát" thủ công ở tab
// Phân bổ, nay tính ở server để job tự động và nút bấm thủ công dùng chung 1
// nguồn sự thật), tùy cấu hình mà tự động thu hồi license, rồi LUÔN gửi email
// báo cáo cho Người quản lý License + Admin (kể cả khi không có vi phạm nào —
// để biết job đã thực sự chạy, không phải im lặng vì lỗi). Lịch chạy N
// lần/ngày theo giờ tự cấu hình (mặc định 8h/20h) — dùng cơ chế "kiểm tra mỗi
// giờ, tự bắt kịp giờ đã lỡ" giống hệt đồng bộ AD + nhắc hạn CNTT ở trên,
// không cần thêm hạ tầng cron riêng; state lưu (ngày, các giờ đã chạy trong
// ngày) để mỗi giờ cấu hình chỉ chạy đúng 1 lần/ngày dù tick mỗi giờ.
async function getLicenseControlConfig() {
    const [rows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'licenseControlConfig'");
    const raw = rows[0] ? (typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value) : {};
    const hours = Array.isArray(raw.runHours) ? raw.runHours.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 23) : [];
    const extraEmails = Array.isArray(raw.extraRecipientEmails)
        ? raw.extraRecipientEmails.map(e => String(e || '').trim()).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)).slice(0, 20)
        : [];
    return {
        enabled: raw.enabled === true,
        // Mặc định TẮT tự động thu hồi — job vẫn chạy và gửi email cảnh báo
        // đầy đủ, nhưng chỉ thực sự xóa phân bổ license khi Admin chủ động
        // bật, tránh thu hồi nhầm hàng loạt trước khi xác nhận đối chiếu
        // email AD/nhân viên đang khớp đúng dữ liệu thật của công ty.
        autoRevoke: raw.autoRevoke === true,
        runHours: hours.length ? [...new Set(hours)].sort((a, b) => a - b) : [8, 20],
        extraRecipientEmails: extraEmails
    };
}
async function saveLicenseControlConfig(value) {
    const payload = JSON.stringify(value);
    await pool.query('INSERT INTO app_configs (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = ?', ['licenseControlConfig', payload, payload]);
}
async function getLicenseControlRunState() {
    const [rows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'licenseControlRunState'");
    if (!rows[0]) return { date: '', ranHours: [], lastResult: null };
    const v = typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value;
    return { date: v.date || '', ranHours: Array.isArray(v.ranHours) ? v.ranHours : [], lastResult: v.lastResult || null };
}
async function setLicenseControlRunState(state) {
    const payload = JSON.stringify(state);
    await pool.query('INSERT INTO app_configs (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = ?', ['licenseControlRunState', payload, payload]);
}
async function computeLicenseControlCases() {
    const [rows] = await pool.query(`
        SELECT a.code_id AS codeId, a.employee_id AS employeeId, e.full_name AS employeeName, e.email AS employeeEmail,
               c.code AS licenseCode, sw.name AS softwareName, co.name AS companyName,
               ad.username AS adUsername, ad.disabled_at AS disabledAt
        FROM lic_license_code_assignments a
        JOIN lic_employees e ON e.id = a.employee_id
        JOIN lic_license_codes c ON c.id = a.code_id
        JOIN lic_software_catalog sw ON sw.id = c.software_id
        JOIN lic_companies co ON co.id = c.company_id
        JOIN ad_accounts ad ON LOWER(ad.email) = LOWER(e.email)
        WHERE ad.active = 0 AND e.email IS NOT NULL AND e.email <> ''
        ORDER BY e.full_name, sw.name
    `);
    return rows;
}
async function getLicenseManagerEmails() {
    const [rows] = await pool.query('SELECT email, perms, permission_group_id FROM users WHERE active = 1');
    const groupPermsMap = await loadPermissionGroupPermsMap();
    const emails = rows
        .filter(u => {
            const p = resolvePermsWithMap(u, groupPermsMap);
            return p.admin || p.licenseManager;
        })
        .map(u => u.email)
        .filter(Boolean);
    return [...new Set(emails)];
}
async function runLicenseControlCheck() {
    const config = await getLicenseControlConfig();
    // Đồng bộ AD ngay trước khi đối chiếu để có dữ liệu disable mới nhất —
    // không chặn cả lượt kiểm soát nếu AD sync chưa cấu hình/lỗi tạm thời,
    // vẫn dùng tạm dữ liệu ad_accounts hiện có (đã đồng bộ theo lịch 24h riêng).
    try { await ldapSyncAccounts(); } catch (e) { /* chưa cấu hình AD sync hoặc lỗi tạm thời — dùng dữ liệu ad_accounts hiện có */ }

    const cases = await computeLicenseControlCases();
    let revokedCount = 0;
    if (config.autoRevoke && cases.length) {
        const pairs = cases.map(c => [c.codeId, c.employeeId]);
        const placeholders = pairs.map(() => '(a.code_id = ? AND a.employee_id = ?)').join(' OR ');
        const [delResult] = await pool.query(`DELETE a FROM lic_license_code_assignments a WHERE ${placeholders}`, pairs.flat());
        revokedCount = delResult.affectedRows;
        await writeAuditLog({
            module: 'LICENSE', actionType: 'AUTO_REVOKE_DISABLED_AD', status: 'SUCCESS', username: 'system', fullName: 'Hệ Thống (Kiểm soát License tự động)', ip: '',
            targetObject: `${revokedCount} lượt phân bổ`,
            description: `Tự động thu hồi ${revokedCount} lượt phân bổ license của nhân viên có tài khoản AD đã bị vô hiệu hóa: ${cases.map(c => `${c.employeeName} (${c.softwareName})`).join(', ')}.`
        });
    }

    const recipients = new Set([...(await getLicenseManagerEmails()), ...config.extraRecipientEmails]);
    const toList = [...recipients].filter(Boolean);
    if (toList.length) {
        const subject = cases.length
            ? `[DMS] Kiểm soát License: ${cases.length} trường hợp tài khoản AD đã bị vô hiệu hóa${config.autoRevoke ? ` (đã tự động thu hồi ${revokedCount})` : ''}`
            : '[DMS] Kiểm soát License: không phát hiện trường hợp nào';
        const html = cases.length
            ? `<p>Phát hiện <b>${cases.length}</b> trường hợp nhân viên đang giữ license nhưng tài khoản AD đã bị vô hiệu hóa`
                + `${config.autoRevoke ? `, hệ thống đã <b>tự động thu hồi ${revokedCount}</b> lượt phân bổ:` : ', hiện CHƯA tự động thu hồi (đang ở chế độ chỉ cảnh báo):'}</p>`
                + `<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px">`
                + `<tr style="background:#f3f4f6"><th>Nhân viên</th><th>Email</th><th>Phần mềm</th><th>Công ty</th><th>Tài khoản AD</th><th>Ngày disable</th></tr>`
                + cases.map(c => `<tr><td>${escapeHtmlServer(c.employeeName)}</td><td>${escapeHtmlServer(c.employeeEmail)}</td><td>${escapeHtmlServer(c.softwareName)}</td><td>${escapeHtmlServer(c.companyName)}</td><td>${escapeHtmlServer(c.adUsername)}</td><td>${c.disabledAt ? fmtDate(c.disabledAt) : '—'}</td></tr>`).join('')
                + `</table>`
            : `<p>Lượt kiểm soát License tự động vừa chạy không phát hiện nhân viên nào đang giữ license mà tài khoản AD đã bị vô hiệu hóa.</p>`;
        for (const to of toList) {
            await sendRealEmail(to, subject, html, { module: 'LICENSE', actionPrefix: 'LICENSE_CONTROL_EMAIL' });
        }
    }
    return { checked: cases.length, revoked: revokedCount, emailsSent: toList.length, at: new Date().toISOString() };
}
async function maybeRunScheduledLicenseControl() {
    try {
        const config = await getLicenseControlConfig();
        if (!config.enabled) return;
        const now = new Date();
        const todayStr = fmtDate(now);
        const currentHour = now.getHours();
        let state = await getLicenseControlRunState();
        if (state.date !== todayStr) state = { date: todayStr, ranHours: [], lastResult: state.lastResult };
        const dueHours = config.runHours.filter(h => currentHour >= h && !state.ranHours.includes(h));
        for (const h of dueHours) {
            const result = await runLicenseControlCheck();
            state.ranHours.push(h);
            state.lastResult = result;
            await setLicenseControlRunState(state);
            console.log(`🔍 Kiểm soát License tự động (mốc ${h}h): ${result.checked} trường hợp, thu hồi ${result.revoked}, gửi ${result.emailsSent} email.`);
        }
    } catch (e) {
        console.error('❌ Lỗi kiểm soát License theo lịch:', e.message);
    }
}
if (isScheduledJobOwner) {
    setInterval(maybeRunScheduledLicenseControl, 60 * 60 * 1000);
    setTimeout(maybeRunScheduledLicenseControl, 20000);
}

// --- API AUTH ---
const CAPTCHA_COOKIE = 'dms_captcha';

// Ảnh CAPTCHA PHẢI là ảnh raster thật (pixel), KHÔNG được dùng SVG <text> —
// phần tử <text> trong SVG chứa nguyên văn chữ số dưới dạng text node, nên
// một script tự động chỉ cần đọc thẳng nội dung XML (không cần OCR) để lấy
// mã, khiến captcha vô tác dụng trước brute-force script hoá. Font bitmap
// 5x7 tự vẽ bên dưới + nhiễu điểm/đường random buộc phải nhận dạng ảnh thật
// (OCR) mới đọc được, nâng đáng kể độ khó so với việc parse text thuần.
const CAPTCHA_DIGIT_FONT = {
    '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
    '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
    '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
    '3': ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
    '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
    '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
    '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
    '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
    '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
    '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100']
};
const CAPTCHA_COLORS = [0x2563ebff, 0xdc2626ff, 0x16a34aff, 0x7c3aedff, 0xea580cff];

async function renderCaptchaImage(code) {
    const width = 140, height = 50, scale = 3;
    const img = new Jimp({ width, height, color: 0xf1f5f9ff });

    // Nhiễu đường (Bresenham thủ công) — vẽ trước chữ số để chữ luôn ở lớp trên.
    for (let i = 0; i < 6; i++) {
        let x0 = crypto.randomInt(0, width), y0 = crypto.randomInt(0, height);
        const x1 = crypto.randomInt(0, width), y1 = crypto.randomInt(0, height);
        const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
        const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
        let err = dx + dy;
        for (let guard = 0; guard < width + height; guard++) {
            if (x0 >= 0 && x0 < width && y0 >= 0 && y0 < height) img.setPixelColor(0x94a3b880, x0, y0);
            if (x0 === x1 && y0 === y1) break;
            const e2 = 2 * err;
            if (e2 >= dy) { err += dy; x0 += sx; }
            if (e2 <= dx) { err += dx; y0 += sy; }
        }
    }

    // Vẽ từng chữ số bằng font bitmap 5x7, phóng to theo `scale`, mỗi chữ
    // lệch ngẫu nhiên vị trí/màu để tránh mẫu cố định dễ đoán.
    for (let i = 0; i < code.length; i++) {
        const glyph = CAPTCHA_DIGIT_FONT[code[i]];
        const color = CAPTCHA_COLORS[crypto.randomInt(0, CAPTCHA_COLORS.length)];
        const baseX = 12 + i * 30 + crypto.randomInt(-3, 4);
        const baseY = 8 + crypto.randomInt(-3, 4);
        for (let row = 0; row < glyph.length; row++) {
            for (let col = 0; col < glyph[row].length; col++) {
                if (glyph[row][col] !== '1') continue;
                for (let sy = 0; sy < scale; sy++) {
                    for (let sx = 0; sx < scale; sx++) {
                        const px = baseX + col * scale + sx;
                        const py = baseY + row * scale + sy;
                        if (px >= 0 && px < width && py >= 0 && py < height) img.setPixelColor(color, px, py);
                    }
                }
            }
        }
    }

    // Nhiễu điểm rải rác phủ lên trên cùng.
    for (let i = 0; i < 60; i++) {
        img.setPixelColor(0x64748b60, crypto.randomInt(0, width), crypto.randomInt(0, height));
    }

    return img.getBuffer('image/png');
}

// (BUILD-VERSION) Không yêu cầu đăng nhập — client gọi ngay từ màn hình đăng
// nhập lẫn sau khi vào app để tự phát hiện bundle JS (public/app.min.js) của
// mình có khớp phiên bản server đang chạy hay không (xem APP_VERSION ở đầu
// file + CLIENT_BUILD_VERSION trong public/app.js).
app.get('/api/version', (req, res) => {
    res.json({ version: APP_VERSION });
});

app.get('/api/auth/captcha', captchaLimiter, async (req, res) => {
    try {
        const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
        const token = jwt.sign({ captcha: code }, JWT_SECRET, { expiresIn: '5m' });
        res.cookie(CAPTCHA_COOKIE, token, {
            httpOnly: true,
            secure: isProd,
            sameSite: 'strict',
            maxAge: 5 * 60 * 1000
        });
        const buffer = await renderCaptchaImage(code);
        res.set('Content-Type', 'image/png');
        res.set('Cache-Control', 'no-store');
        res.send(buffer);
    } catch (err) {
        console.error('❌ Lỗi sinh ảnh captcha:', err.message);
        res.status(500).json({ error: 'Không thể sinh mã xác nhận, vui lòng thử lại.' });
    }
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
    try {
        const { username, password, captcha } = req.body || {};
        if (!username || !password) {
            return res.status(400).json({ error: 'Vui lòng nhập tên đăng nhập và mật khẩu.' });
        }

        const captchaTokenCookie = req.cookies[CAPTCHA_COOKIE];
        res.clearCookie(CAPTCHA_COOKIE, { httpOnly: true, secure: isProd, sameSite: 'strict' });
        let captchaOk = false;
        if (captchaTokenCookie && captcha) {
            try {
                const payload = jwt.verify(captchaTokenCookie, JWT_SECRET, { algorithms: ['HS256'] });
                captchaOk = String(payload.captcha) === String(captcha).trim();
            } catch (e) { captchaOk = false; }
        }
        if (!captchaOk) {
            return res.status(400).json({ error: 'Mã xác nhận không đúng hoặc đã hết hạn, vui lòng thử lại.' });
        }

        const [rows] = await pool.query('SELECT * FROM users WHERE username = ?', [username]);
        const user = rows[0];
        if (!user) {
            // (L3 - whole-app) Nếu trả lỗi ngay khi không tìm thấy username, thời
            // gian phản hồi rõ ràng nhanh hơn hẳn nhánh có user (phải chờ
            // bcrypt.compare cost=12, ~100ms+) — kẻ tấn công có thể đo thời gian
            // phản hồi để dò xem 1 username có tồn tại hay không mà không cần
            // thông báo lỗi khác nhau. So sánh với 1 hash "giả" cố định để 2
            // nhánh mất thời gian tương đương nhau.
            await bcrypt.compare(password, DUMMY_BCRYPT_HASH_FOR_TIMING);
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_FAILED', status: 'FAILED', username, fullName: username, ip: req.ip, targetObject: username, description: `Đăng nhập thất bại: tài khoản [${username}] không tồn tại.` });
            return res.status(401).json({ error: 'Tài khoản hoặc mật khẩu không chính xác!' });
        }

        // Khóa tạm theo TÀI KHOẢN (không chỉ theo IP) — loginLimiter chỉ đếm
        // theo IP nên không chặn được kiểu tấn công dò 1 tài khoản cụ thể từ
        // nhiều IP khác nhau (botnet/proxy pool). Khóa tự hết hạn sau
        // ACCOUNT_LOCKOUT_MINUTES, không khóa vĩnh viễn, tránh bị lợi dụng
        // để khóa tài khoản người khác vô thời hạn.
        if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
            const minutesLeft = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000);
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: `Đăng nhập thất bại: tài khoản đang bị khóa tạm do đăng nhập sai nhiều lần (còn ${minutesLeft} phút).` });
            return res.status(429).json({ error: `Tài khoản tạm khóa do đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${minutesLeft} phút.` });
        }

        // Xác thực: thử mật khẩu local trước; nếu sai VÀ LDAP/AD đang được bật,
        // thử xác thực qua LDAP với đúng username/password vừa nhập (không tạo
        // tài khoản mới — username phải đã tồn tại sẵn trong DMS). Tài khoản
        // local luôn được thử trước nên không phụ thuộc hoàn toàn vào AD (nếu
        // AD lỗi, ai còn nhớ mật khẩu local vẫn đăng nhập được bình thường).
        let authOk = await bcrypt.compare(password, user.pass);
        let authSource = 'LOCAL';

        if (!authOk) {
            const ldapConfig = await getLdapConfig();
            if (ldapConfig && ldapConfig.enabled && ldapConfig.url && ldapConfig.domain) {
                authOk = await ldapAuthenticate(username, password, ldapConfig);
                if (authOk) authSource = 'LDAP';
            }
        }

        if (!authOk) {
            const failedCount = (user.failed_login_count || 0) + 1;
            if (failedCount >= MAX_FAILED_LOGIN_ATTEMPTS) {
                const lockedUntil = new Date(Date.now() + ACCOUNT_LOCKOUT_MINUTES * 60000).toISOString();
                await pool.query('UPDATE users SET failed_login_count = 0, locked_until = ? WHERE id = ?', [lockedUntil, user.id]);
                await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: `Đăng nhập thất bại: sai mật khẩu ${failedCount} lần liên tiếp — tài khoản bị khóa tạm ${ACCOUNT_LOCKOUT_MINUTES} phút.` });
                return res.status(429).json({ error: `Sai mật khẩu quá nhiều lần. Tài khoản tạm khóa ${ACCOUNT_LOCKOUT_MINUTES} phút.` });
            }
            await pool.query('UPDATE users SET failed_login_count = ? WHERE id = ?', [failedCount, user.id]);
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: `Đăng nhập thất bại: sai mật khẩu.` });
            return res.status(401).json({ error: 'Tài khoản hoặc mật khẩu không chính xác!' });
        }

        if (!user.active) {
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: `Đăng nhập thất bại: tài khoản đã bị khóa.` });
            return res.status(401).json({ error: 'Tài khoản đã bị khóa, vui lòng liên hệ quản trị viên.' });
        }

        if (user.failed_login_count || user.locked_until) {
            await pool.query('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?', [user.id]);
        }

        const perms = await resolveUserPerms(user);

        // Xác thực hai yếu tố (2FA) — BẮT BUỘC với Admin, không áp dụng tài
        // khoản thường. Chưa cấp phiên đăng nhập thật (chưa setAuthCookie) ở
        // đây — chỉ cấp 1 token tạm (dms_mfa, 5 phút) để hoàn tất bước 2.
        if (perms.admin) {
            if (user.totp_enabled) {
                setMfaCookie(res, { id: user.id, purpose: 'mfa_pending' });
                await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_MFA_PENDING', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đăng nhập đúng mật khẩu — đang chờ nhập mã xác thực hai yếu tố.' });
                return res.json({ mfaRequired: true, username: user.username });
            }
            // Admin nhưng CHƯA bật 2FA — bắt đăng ký ngay, không cho vào hệ
            // thống cho tới khi hoàn tất (xem POST /api/auth/2fa/setup/verify).
            const secret = authenticator.generateSecret();
            setMfaCookie(res, { id: user.id, purpose: 'mfa_setup', secret });
            const otpauthUrl = authenticator.keyuri(user.username, TOTP_ISSUER, secret);
            const qrDataUrl = await QRCode.toDataURL(otpauthUrl);
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_MFA_SETUP_REQUIRED', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đăng nhập đúng mật khẩu — tài khoản Admin bắt buộc thiết lập xác thực hai yếu tố trước khi vào hệ thống.' });
            return res.json({ mfaSetupRequired: true, username: user.username, secret, qrDataUrl });
        }

        const token = signToken(user);
        setAuthCookie(res, token);

        await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_SUCCESS', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: authSource === 'LDAP' ? 'Đăng nhập hệ thống thành công qua LDAP/Active Directory.' : 'Đăng nhập hệ thống thành công.' });

        res.json({ user: sanitizeUser({ ...user, perms }), sessionExpiresAt: newSessionExpiresAt() });
    } catch (err) {
        console.error('❌ Lỗi đăng nhập:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Bước 2 đăng nhập: nhập mã 2FA (tài khoản Admin đã bật xác thực hai yếu
// tố từ trước) — đọc token tạm dms_mfa (đặt bởi /api/auth/login), xác minh mã
// TOTP 6 số, rồi mới cấp phiên đăng nhập thật. loginLimiter (đếm theo IP) áp
// dụng chung để chống dò mã hàng loạt, ngoài ra còn khoá theo state tự nhiên
// của token tạm (chỉ sống 5 phút).
app.post('/api/auth/2fa/verify', loginLimiter, async (req, res) => {
    try {
        const code = String((req.body && req.body.code) || '').trim();
        const mfaToken = req.cookies[MFA_COOKIE];
        if (!mfaToken) return res.status(401).json({ error: 'Phiên xác thực hai yếu tố đã hết hạn, vui lòng đăng nhập lại.' });
        let payload;
        try {
            payload = jwt.verify(mfaToken, JWT_SECRET, { algorithms: ['HS256'] });
        } catch (e) {
            return res.status(401).json({ error: 'Phiên xác thực hai yếu tố đã hết hạn, vui lòng đăng nhập lại.' });
        }
        if (payload.purpose !== 'mfa_pending') {
            return res.status(401).json({ error: 'Phiên xác thực hai yếu tố không hợp lệ, vui lòng đăng nhập lại.' });
        }
        if (!code) return res.status(400).json({ error: 'Vui lòng nhập mã xác thực.' });

        const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [payload.id]);
        const user = rows[0];
        if (!user || !user.active || !user.totp_enabled || !user.totp_secret) {
            clearMfaCookie(res);
            return res.status(401).json({ error: 'Không thể xác thực, vui lòng đăng nhập lại.' });
        }

        // (F6) Khóa tạm riêng theo tài khoản cho bước 2FA — độc lập với
        // loginLimiter (chỉ đếm theo IP, dùng chung cho cả bước mật khẩu), để
        // chặn kẻ đã biết mật khẩu dò mã 6 số bằng nhiều IP xoay vòng.
        if (user.totp_locked_until && new Date(user.totp_locked_until).getTime() > Date.now()) {
            const minutesLeft = Math.ceil((new Date(user.totp_locked_until).getTime() - Date.now()) / 60000);
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_MFA_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: `Xác thực hai yếu tố thất bại: tài khoản đang bị khóa tạm do nhập sai mã nhiều lần (còn ${minutesLeft} phút).` });
            return res.status(429).json({ error: `Nhập sai mã xác thực quá nhiều lần. Vui lòng thử lại sau ${minutesLeft} phút.` });
        }

        // (F5) checkDelta trả về số bước lệch (-1/0/1 với window:1) so với bước
        // thời gian hiện tại nếu mã hợp lệ, null nếu không — dùng để tính ra
        // đúng bước thời gian TUYỆT ĐỐI mà mã này thuộc về, rồi chặn dùng lại
        // (replay) cùng 1 mã cho các lần xác thực sau trong cùng cửa sổ ~90s.
        const delta = authenticator.checkDelta(code, user.totp_secret);
        const currentStep = Math.floor(Date.now() / 1000 / 30);
        const usedStep = delta === null ? null : currentStep + delta;
        const isReplay = usedStep !== null && user.totp_last_used_step != null && usedStep <= user.totp_last_used_step;

        if (delta === null || isReplay) {
            const failedCount = (user.failed_2fa_count || 0) + 1;
            if (failedCount >= MAX_FAILED_2FA_ATTEMPTS) {
                const lockedUntil = new Date(Date.now() + TOTP_LOCKOUT_MINUTES * 60000).toISOString();
                await pool.query('UPDATE users SET failed_2fa_count = 0, totp_locked_until = ? WHERE id = ?', [lockedUntil, user.id]);
                await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_MFA_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: `Xác thực hai yếu tố thất bại ${failedCount} lần liên tiếp — tài khoản bị khóa tạm ${TOTP_LOCKOUT_MINUTES} phút.` });
                return res.status(429).json({ error: `Nhập sai mã xác thực quá nhiều lần. Tài khoản tạm khóa ${TOTP_LOCKOUT_MINUTES} phút.` });
            }
            await pool.query('UPDATE users SET failed_2fa_count = ? WHERE id = ?', [failedCount, user.id]);
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_MFA_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: isReplay ? 'Xác thực hai yếu tố thất bại: mã đã được dùng trước đó (chặn dùng lại).' : 'Xác thực hai yếu tố thất bại: mã không đúng hoặc đã hết hạn.' });
            return res.status(400).json({ error: 'Mã xác thực không đúng hoặc đã hết hạn — hãy dùng mã hiện tại trên ứng dụng Authenticator.' });
        }

        await pool.query('UPDATE users SET totp_last_used_step = ?, failed_2fa_count = 0, totp_locked_until = NULL WHERE id = ?', [usedStep, user.id]);
        clearMfaCookie(res);
        const token = signToken(user);
        setAuthCookie(res, token);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_SUCCESS', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đăng nhập hệ thống thành công (đã xác thực hai yếu tố).' });

        const perms = await resolveUserPerms(user);
        res.json({ user: sanitizeUser({ ...user, perms }), sessionExpiresAt: newSessionExpiresAt() });
    } catch (err) {
        console.error('❌ Lỗi xác thực hai yếu tố:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Hoàn tất thiết lập 2FA lần đầu (bắt buộc với Admin) — bí mật TOTP nằm
// trong chính token tạm dms_mfa (mfa_setup), CHỈ ghi vào DB sau khi xác minh
// đúng mã đầu tiên, để không bao giờ có 1 bí mật "treo lửng lơ" trong DB nếu
// người dùng bỏ dở giữa chừng (đóng tab, mất mạng...).
app.post('/api/auth/2fa/setup/verify', loginLimiter, async (req, res) => {
    try {
        const code = String((req.body && req.body.code) || '').trim();
        const mfaToken = req.cookies[MFA_COOKIE];
        if (!mfaToken) return res.status(401).json({ error: 'Phiên thiết lập xác thực hai yếu tố đã hết hạn, vui lòng đăng nhập lại.' });
        let payload;
        try {
            payload = jwt.verify(mfaToken, JWT_SECRET, { algorithms: ['HS256'] });
        } catch (e) {
            return res.status(401).json({ error: 'Phiên thiết lập xác thực hai yếu tố đã hết hạn, vui lòng đăng nhập lại.' });
        }
        if (payload.purpose !== 'mfa_setup' || !payload.secret) {
            return res.status(401).json({ error: 'Phiên thiết lập xác thực hai yếu tố không hợp lệ, vui lòng đăng nhập lại.' });
        }
        if (!code) return res.status(400).json({ error: 'Vui lòng nhập mã xác thực.' });

        const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [payload.id]);
        const user = rows[0];
        if (!user || !user.active) {
            clearMfaCookie(res);
            return res.status(401).json({ error: 'Không thể xác thực, vui lòng đăng nhập lại.' });
        }

        // (F5) Áp dụng cùng cơ chế chặn dùng lại mã như bước xác thực đăng nhập —
        // trong 5 phút hiệu lực của token thiết lập, cùng 1 mã lẽ ra không nên
        // được chấp nhận 2 lần (VD do người dùng bấm gửi 2 lần vì mạng chậm).
        const delta = authenticator.checkDelta(code, payload.secret);
        const currentStep = Math.floor(Date.now() / 1000 / 30);
        const usedStep = delta === null ? null : currentStep + delta;
        const isReplay = usedStep !== null && user.totp_last_used_step != null && usedStep <= user.totp_last_used_step;
        if (delta === null || isReplay) {
            return res.status(400).json({ error: 'Mã xác thực không đúng — hãy đảm bảo đã quét đúng mã QR và nhập mã hiện tại trên ứng dụng Authenticator.' });
        }

        const enrolledAt = new Date().toISOString();
        await pool.query('UPDATE users SET totp_secret = ?, totp_enabled = 1, totp_enrolled_at = ?, totp_last_used_step = ? WHERE id = ?', [payload.secret, enrolledAt, usedStep, user.id]);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'MFA_ENROLLED', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đã hoàn tất thiết lập xác thực hai yếu tố (bắt buộc với Admin).' });

        clearMfaCookie(res);
        const token = signToken({ ...user, token_version: user.token_version });
        setAuthCookie(res, token);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_SUCCESS', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đăng nhập hệ thống thành công (vừa thiết lập xác thực hai yếu tố).' });

        const perms = await resolveUserPerms(user);
        res.json({ user: sanitizeUser({ ...user, perms, totp_enabled: 1, totp_enrolled_at: enrolledAt }), sessionExpiresAt: newSessionExpiresAt() });
    } catch (err) {
        console.error('❌ Lỗi thiết lập xác thực hai yếu tố:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/auth/logout', async (req, res) => {
    try {
        const token = req.cookies[TOKEN_COOKIE];
        if (token) {
            const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
            const [rows] = await pool.query('SELECT username, name FROM users WHERE id = ?', [payload.id]);
            if (rows[0]) {
                // (L2 - whole-app) Trước đây logout chỉ xoá cookie ở trình duyệt —
                // token JWT (hạn 8h) vẫn còn hiệu lực với server nếu bị sao chép
                // trước đó (XSS, log proxy, đồng bộ lịch sử trình duyệt...). Tăng
                // token_version để vô hiệu hoá ngay, cùng cơ chế đã dùng khi đổi
                // mật khẩu. Đánh đổi: đăng xuất ở 1 thiết bị sẽ đăng xuất luôn các
                // phiên khác của cùng tài khoản (chấp nhận được với hệ thống nội
                // bộ ít người dùng đồng thời nhiều thiết bị của dự án này).
                await pool.query('UPDATE users SET token_version = token_version + 1 WHERE id = ?', [payload.id]);
                await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGOUT', status: 'SUCCESS', username: rows[0].username, fullName: rows[0].name, ip: req.ip, targetObject: rows[0].username, description: 'Đăng xuất khỏi hệ thống.' });
            }
        }
    } catch (e) { /* token không hợp lệ/hết hạn — vẫn cho đăng xuất bình thường, không chặn */ }

    res.clearCookie(TOKEN_COOKIE, { httpOnly: true, secure: isProd, sameSite: 'strict' });
    res.json({ success: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: sanitizeUser(req.user), sessionExpiresAt: req.tokenExpiresAtMs });
});

// Gia hạn phiên đăng nhập (không đổi mật khẩu/quyền, chỉ ký lại token với hạn
// mới) — client tự gọi định kỳ NẾU người dùng vẫn còn thao tác trên trang và
// phiên sắp hết hạn (xem app.js), để tránh bị tự đăng xuất giữa chừng khi
// đang làm việc dở, nhưng KHÔNG gia hạn vô thời hạn nếu người dùng đã rời đi
// (client ngừng gọi khi không phát hiện thao tác nào gần đây).
app.post('/api/auth/refresh', requireAuth, (req, res) => {
    const token = signToken(req.user);
    setAuthCookie(res, token);
    res.json({ success: true, sessionExpiresAt: newSessionExpiresAt() });
});

// --- ĐĂNG NHẬP VÂN TAY / FACE ID (WebAuthn/passkey) — LỐI VÀO NHANH bổ sung,
// KHÔNG thay thế mật khẩu (mật khẩu vẫn dùng bình thường, ví dụ thiết bị lạ
// hoặc quên sinh trắc học). Challenge tạm lưu trong cookie ký JWT (giống cơ
// chế CAPTCHA ở trên) thay vì session server-side vì toàn app đã thiết kế
// stateless (JWT-only, không có session store). Không dùng discoverable/
// usernameless credential — vẫn cần biết TRƯỚC username (client tự nhớ
// username đăng nhập gần nhất) để giữ đúng UI "tài khoản đã nhớ". ---
const WEBAUTHN_CHALLENGE_COOKIE = 'dms_webauthn_challenge';
const WEBAUTHN_RP_NAME = 'DMS - Hệ thống Quản lý Tài liệu';
function webauthnRpId(req) { return process.env.WEBAUTHN_RP_ID || req.hostname; }
function webauthnOrigin(req) { return process.env.WEBAUTHN_ORIGIN || `${req.protocol}://${req.get('host')}`; }

app.post('/api/webauthn/register/options', requireAuth, async (req, res) => {
    try {
        const [existing] = await pool.query('SELECT credential_id, transports FROM webauthn_credentials WHERE username = ?', [req.user.username]);
        const options = await generateRegistrationOptions({
            rpName: WEBAUTHN_RP_NAME,
            rpID: webauthnRpId(req),
            userName: req.user.username,
            userDisplayName: req.user.name,
            attestationType: 'none',
            excludeCredentials: existing.map(c => ({ id: c.credential_id, transports: c.transports ? c.transports.split(',') : undefined })),
            authenticatorSelection: { residentKey: 'preferred', userVerification: 'required', authenticatorAttachment: 'platform' }
        });
        const challengeToken = jwt.sign({ challenge: options.challenge, username: req.user.username }, JWT_SECRET, { expiresIn: '5m' });
        res.cookie(WEBAUTHN_CHALLENGE_COOKIE, challengeToken, { httpOnly: true, secure: isProd, sameSite: 'strict', maxAge: 5 * 60 * 1000 });
        res.json(options);
    } catch (err) {
        console.error('❌ Lỗi sinh tùy chọn đăng ký vân tay/Face ID:', err.message);
        res.status(500).json({ error: 'Không thể khởi tạo đăng ký sinh trắc học, vui lòng thử lại.' });
    }
});

app.post('/api/webauthn/register/verify', requireAuth, async (req, res) => {
    try {
        const challengeTokenCookie = req.cookies[WEBAUTHN_CHALLENGE_COOKIE];
        res.clearCookie(WEBAUTHN_CHALLENGE_COOKIE, { httpOnly: true, secure: isProd, sameSite: 'strict' });
        if (!challengeTokenCookie) return res.status(400).json({ error: 'Phiên đăng ký đã hết hạn, vui lòng thử lại.' });
        let challengePayload;
        try { challengePayload = jwt.verify(challengeTokenCookie, JWT_SECRET, { algorithms: ['HS256'] }); }
        catch (e) { return res.status(400).json({ error: 'Phiên đăng ký đã hết hạn, vui lòng thử lại.' }); }
        if (challengePayload.username !== req.user.username) return res.status(400).json({ error: 'Phiên đăng ký không hợp lệ.' });

        const verification = await verifyRegistrationResponse({
            response: req.body.credential,
            expectedChallenge: challengePayload.challenge,
            expectedOrigin: webauthnOrigin(req),
            expectedRPID: webauthnRpId(req)
        });
        if (!verification.verified || !verification.registrationInfo) {
            return res.status(400).json({ error: 'Không xác thực được thiết bị, vui lòng thử lại.' });
        }
        const { credential } = verification.registrationInfo;
        const deviceLabel = String((req.body && req.body.deviceLabel) || '').trim().slice(0, 255) || 'Thiết bị chưa đặt tên';
        const now = new Date().toISOString();
        await pool.query(
            'INSERT INTO webauthn_credentials (username, credential_id, public_key, counter, device_label, transports, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [req.user.username, credential.id, Buffer.from(credential.publicKey).toString('base64url'), credential.counter, deviceLabel, (credential.transports || []).join(','), now]
        );
        await writeAuditLog({ module: 'USER_MGM', actionType: 'WEBAUTHN_REGISTER', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: req.user.username, description: `Đăng ký vân tay/Face ID cho thiết bị [${deviceLabel}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xác thực đăng ký vân tay/Face ID:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.get('/api/webauthn/credentials', requireAuth, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT id, device_label, created_at, last_used_at FROM webauthn_credentials WHERE username = ? ORDER BY created_at DESC', [req.user.username]);
        res.json({ credentials: rows.map(r => ({ id: r.id, deviceLabel: r.device_label, createdAt: r.created_at, lastUsedAt: r.last_used_at })) });
    } catch (err) {
        console.error('❌ Lỗi tải danh sách thiết bị vân tay/Face ID:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/webauthn/credentials/:id', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT id FROM webauthn_credentials WHERE id = ? AND username = ?', [id, req.user.username]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy thiết bị.' });
        await pool.query('DELETE FROM webauthn_credentials WHERE id = ?', [id]);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'WEBAUTHN_DELETE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: req.user.username, description: `Gỡ đăng ký vân tay/Face ID (ID thiết bị nội bộ #${id}).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa thiết bị vân tay/Face ID:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/webauthn/login/options', loginLimiter, async (req, res) => {
    try {
        const { username } = req.body || {};
        if (!username) return res.status(400).json({ error: 'Thiếu tên đăng nhập.' });
        const [userRows] = await pool.query('SELECT id, active FROM users WHERE username = ?', [username]);
        const user = userRows[0];
        // Không tiết lộ tài khoản có tồn tại/có đăng ký sinh trắc học hay không
        // qua thông báo lỗi khác nhau — luôn trả về 1 bộ options hợp lệ (dù
        // allowCredentials rỗng) để tránh dò quét username, giống nguyên tắc
        // timing đã áp dụng ở /api/auth/login.
        let allowCredentials = [];
        if (user && user.active) {
            const [credRows] = await pool.query('SELECT credential_id, transports FROM webauthn_credentials WHERE username = ?', [username]);
            allowCredentials = credRows.map(c => ({ id: c.credential_id, transports: c.transports ? c.transports.split(',') : undefined }));
        }
        const options = await generateAuthenticationOptions({
            rpID: webauthnRpId(req),
            userVerification: 'required',
            allowCredentials
        });
        const challengeToken = jwt.sign({ challenge: options.challenge, username }, JWT_SECRET, { expiresIn: '5m' });
        res.cookie(WEBAUTHN_CHALLENGE_COOKIE, challengeToken, { httpOnly: true, secure: isProd, sameSite: 'strict', maxAge: 5 * 60 * 1000 });
        res.json(options);
    } catch (err) {
        console.error('❌ Lỗi sinh tùy chọn đăng nhập vân tay/Face ID:', err.message);
        res.status(500).json({ error: 'Không thể khởi tạo đăng nhập sinh trắc học, vui lòng thử lại.' });
    }
});

app.post('/api/webauthn/login/verify', loginLimiter, async (req, res) => {
    try {
        const challengeTokenCookie = req.cookies[WEBAUTHN_CHALLENGE_COOKIE];
        res.clearCookie(WEBAUTHN_CHALLENGE_COOKIE, { httpOnly: true, secure: isProd, sameSite: 'strict' });
        if (!challengeTokenCookie) return res.status(400).json({ error: 'Phiên đăng nhập đã hết hạn, vui lòng thử lại bằng mật khẩu.' });
        let challengePayload;
        try { challengePayload = jwt.verify(challengeTokenCookie, JWT_SECRET, { algorithms: ['HS256'] }); }
        catch (e) { return res.status(400).json({ error: 'Phiên đăng nhập đã hết hạn, vui lòng thử lại bằng mật khẩu.' }); }

        const { username } = challengePayload;
        const [userRows] = await pool.query('SELECT * FROM users WHERE username = ?', [username]);
        const user = userRows[0];
        if (!user || !user.active) return res.status(401).json({ error: 'Không xác thực được, vui lòng đăng nhập bằng mật khẩu.' });

        const credentialResponse = req.body && req.body.credential;
        const credentialId = credentialResponse && credentialResponse.id;
        if (!credentialId) return res.status(400).json({ error: 'Yêu cầu không hợp lệ.' });
        const [credRows] = await pool.query('SELECT * FROM webauthn_credentials WHERE credential_id = ? AND username = ?', [credentialId, username]);
        const cred = credRows[0];
        if (!cred) return res.status(401).json({ error: 'Không xác thực được, vui lòng đăng nhập bằng mật khẩu.' });

        const verification = await verifyAuthenticationResponse({
            response: credentialResponse,
            expectedChallenge: challengePayload.challenge,
            expectedOrigin: webauthnOrigin(req),
            expectedRPID: webauthnRpId(req),
            credential: {
                id: cred.credential_id,
                publicKey: Buffer.from(cred.public_key, 'base64url'),
                counter: Number(cred.counter),
                transports: cred.transports ? cred.transports.split(',') : undefined
            }
        });
        if (!verification.verified) {
            await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_FAILED', status: 'FAILED', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đăng nhập vân tay/Face ID thất bại: không xác thực được.' });
            return res.status(401).json({ error: 'Không xác thực được, vui lòng đăng nhập bằng mật khẩu.' });
        }

        const now = new Date().toISOString();
        await pool.query('UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ?', [verification.authenticationInfo.newCounter, now, cred.id]);

        const perms = await resolveUserPerms(user);

        // (Quyết định người dùng — xem lịch sử trao đổi) Vân tay/Face ID nay
        // thay thế luôn cho bước nhập mã 2FA/TOTP của Admin, kể cả khi tài
        // khoản đã bật 2FA — trước đây route này bắt Admin nhập thêm mã TOTP
        // sau khi quét vân tay/Face ID thành công (coi vân tay/Face ID chỉ
        // thay cho mật khẩu, không thay cho lớp 2FA) để tránh WebAuthn thành
        // đường vòng qua mặt 2FA bắt buộc. Đã đổi theo yêu cầu rõ ràng của
        // người dùng: chấp nhận đánh đổi — nếu 1 thiết bị đã đăng ký vân
        // tay/Face ID bị người khác mở khóa được (vân tay người khác cũng
        // đăng ký, thiết bị bị bẻ khóa...), họ vào thẳng được tài khoản Admin
        // mà không cần qua lớp bảo vệ thứ 2 nào khác. Đăng ký vân tay/Face ID
        // lần đầu (POST /api/webauthn/register/*) vẫn đòi hỏi phiên đăng nhập
        // đã qua đủ mật khẩu + 2FA từ trước (yêu cầu requireAuth), nên đây
        // không phải đường vòng bỏ qua bước THIẾT LẬP 2FA ban đầu — chỉ bỏ
        // qua việc phải NHẬP LẠI mã TOTP ở MỖI lần đăng nhập sau đó bằng vân
        // tay/Face ID.
        const token = signToken(user);
        setAuthCookie(res, token);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'LOGIN_SUCCESS', status: 'SUCCESS', username: user.username, fullName: user.name, ip: req.ip, targetObject: user.username, description: 'Đăng nhập hệ thống thành công qua vân tay/Face ID.' });
        res.json({ user: sanitizeUser({ ...user, perms }), sessionExpiresAt: newSessionExpiresAt() });
    } catch (err) {
        console.error('❌ Lỗi xác thực đăng nhập vân tay/Face ID:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Tra cứu nhanh 1 tài khoản trong snapshot ad_accounts (đã đồng bộ từ AD) để
// tự điền Họ tên/Email khi Admin tạo tài khoản DMS xác thực bằng LDAP/AD —
// không tự tạo user, chỉ hỗ trợ điền sẵn thông tin cho Admin xác nhận lại.
app.get('/api/users/ad-lookup', requireAuth, requireAdmin, async (req, res) => {
    const username = String(req.query.username || '').trim();
    if (!username) return res.status(400).json({ error: 'Thiếu tên đăng nhập cần tra cứu.' });
    const [rows] = await pool.query('SELECT username, full_name, email, company, org_unit, active FROM ad_accounts WHERE username = ?', [username]);
    const acc = rows[0];
    if (!acc) return res.json({ found: false });
    res.json({ found: true, username: acc.username, fullName: acc.full_name, email: acc.email, company: acc.company, orgUnit: acc.org_unit, active: !!acc.active });
});

// --- API CẬP NHẬT HỒ SƠ CÁ NHÂN (tự phục vụ, không cần quyền admin) ---
app.post('/api/profile', requireAuth, async (req, res) => {
    try {
        const { name, email, phone, currentPassword, newPassword } = req.body || {};
        if (!name || !email) {
            return res.status(400).json({ error: 'Họ tên và Email là bắt buộc.' });
        }
        if (String(name).length > 255 || String(email).length > 255 || (phone && String(phone).length > 50)) {
            return res.status(400).json({ error: 'Họ tên/Email/Số điện thoại vượt quá độ dài cho phép.' });
        }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
            return res.status(400).json({ error: 'Email không đúng định dạng.' });
        }
        if (newPassword) {
            const pwErr = weakPasswordError(newPassword);
            if (pwErr) return res.status(400).json({ error: pwErr });
        }

        let passHash = req.user.pass;
        let bumpTokenVersion = false;
        if (newPassword) {
            // Bảo mật: bắt buộc xác thực lại mật khẩu HIỆN TẠI trước khi cho phép
            // đặt mật khẩu mới — trước đây chỉ cần cookie phiên hợp lệ là đổi được
            // ngay, nghĩa là 1 phiên bị đánh cắp tạm thời (XSS, thiết bị dùng
            // chung) có thể tự đổi mật khẩu để chiếm tài khoản vĩnh viễn.
            if (!currentPassword) {
                return res.status(400).json({ error: 'Vui lòng nhập mật khẩu hiện tại để xác nhận đổi mật khẩu.' });
            }
            const currentOk = await bcrypt.compare(String(currentPassword), req.user.pass);
            if (!currentOk) {
                // (chú thích) 400 chứ không phải 401 — apiFetch ở client coi MỌI
                // 401 là "phiên hết hạn" và tự đưa thẳng về màn đăng nhập
                // (showLoginScreen()), trong khi đây chỉ là gõ sai mật khẩu xác
                // nhận, phiên đăng nhập hiện tại vẫn còn nguyên hiệu lực.
                return res.status(400).json({ error: 'Mật khẩu hiện tại không chính xác.' });
            }
            passHash = await bcrypt.hash(newPassword, 12);
            bumpTokenVersion = true;
        }

        await pool.query(
            `UPDATE users SET name = ?, email = ?, phone = ?, pass = ?${bumpTokenVersion ? ', token_version = token_version + 1' : ''} WHERE id = ?`,
            [name, email, phone || '', passHash, req.user.id]
        );

        const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
        const updated = rows[0];
        const perms = await resolveUserPerms(updated);
        // Nếu vừa đổi mật khẩu (token_version tăng), token hiện tại của chính
        // phiên này cũng đã bị token_version-check ở requireAuth làm mất hiệu
        // lực ở request kế tiếp — ký lại token mới ngay để người dùng không bị
        // tự đăng xuất ngay sau khi đổi mật khẩu của chính mình.
        if (bumpTokenVersion) {
            const freshToken = signToken(updated);
            setAuthCookie(res, freshToken);
        }
        // (F14) Tự đổi hồ sơ/mật khẩu cá nhân trước đây không được ghi audit log —
        // trong khi Admin đặt lại mật khẩu người khác và toàn bộ luồng đăng
        // nhập/2FA đều được ghi đầy đủ. Không ghi lại mật khẩu vào log.
        await writeAuditLog({
            module: 'AUTH', actionType: bumpTokenVersion ? 'SELF_CHANGE_PASSWORD' : 'SELF_UPDATE_PROFILE', status: 'SUCCESS',
            username: req.user.username, fullName: name, ip: req.ip, targetObject: req.user.username,
            description: bumpTokenVersion ? 'Tự đổi mật khẩu cá nhân.' : 'Tự cập nhật thông tin hồ sơ cá nhân.'
        });
        res.json({ user: sanitizeUser({ ...updated, perms }), ...(bumpTokenVersion ? { sessionExpiresAt: newSessionExpiresAt() } : {}) });
    } catch (err) {
        console.error('❌ Lỗi cập nhật hồ sơ:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Tự đăng ký thêm thiết bị Authenticator (hiện lại QR/khóa bí mật hiện
// có) — KHÔNG sinh bí mật mới: TOTP dùng chung 1 bí mật cho mọi thiết bị,
// quét cùng 1 mã QR trên nhiều điện thoại thì cả 2 đều sinh đúng mã 6 số như
// nhau, nên chỉ cần hiện lại để quét thêm, không ảnh hưởng thiết bị đang
// dùng. Bắt buộc nhập lại mật khẩu hiện tại trước khi hiện bí mật — cùng mức
// bảo vệ với đổi mật khẩu (POST /api/profile) — vì phiên đăng nhập đang có
// sẵn đã tự chứng minh qua đủ 2 lớp lúc đăng nhập (2FA bắt buộc với Admin),
// nên không cần bắt nhập lại mã TOTP ở đây.
app.post('/api/profile/2fa/reveal', requireAuth, async (req, res) => {
    try {
        if (!req.user.totp_enabled || !req.user.totp_secret) {
            return res.status(400).json({ error: 'Tài khoản chưa bật xác thực hai yếu tố.' });
        }
        const password = String((req.body && req.body.password) || '');
        if (!password) return res.status(400).json({ error: 'Vui lòng nhập mật khẩu để xác nhận.' });
        const ok = await bcrypt.compare(password, req.user.pass);
        if (!ok) return res.status(400).json({ error: 'Mật khẩu không chính xác.' });

        const otpauthUrl = authenticator.keyuri(req.user.username, TOTP_ISSUER, req.user.totp_secret);
        const qrDataUrl = await QRCode.toDataURL(otpauthUrl);
        await writeAuditLog({
            module: 'AUTH', actionType: 'SELF_2FA_REVEAL_QR', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: req.user.username,
            description: 'Tự xem lại mã QR xác thực hai yếu tố để đăng ký thêm thiết bị Authenticator.'
        });
        res.json({ qrDataUrl, secret: req.user.totp_secret });
    } catch (err) {
        console.error('❌ Lỗi hiện lại mã QR 2FA:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Tự gỡ xác thực hai yếu tố của chính mình (VD: mất điện thoại, cần thiết
// lập lại từ đầu) — khác với /api/users/:id/2fa/reset (chỉ Admin KHÁC gỡ hộ
// được, xem chú thích ở route đó), route này cho tự phục vụ nhưng bắt buộc
// nhập đúng mật khẩu hiện tại (cùng mức bảo vệ với đổi mật khẩu) + tăng
// token_version để đăng xuất phiên hiện tại ngay lập tức. Do 2FA vẫn bắt buộc
// với Admin, lần đăng nhập kế tiếp sẽ tự đưa thẳng vào màn thiết lập TOTP
// mới — không tạo khoảng trống bảo mật nào, chỉ đỡ phải nhờ Admin khác hỗ trợ.
app.post('/api/profile/2fa/disable', requireAuth, async (req, res) => {
    try {
        if (!req.user.totp_enabled) {
            return res.status(400).json({ error: 'Tài khoản chưa bật xác thực hai yếu tố.' });
        }
        const password = String((req.body && req.body.password) || '');
        if (!password) return res.status(400).json({ error: 'Vui lòng nhập mật khẩu để xác nhận.' });
        const ok = await bcrypt.compare(password, req.user.pass);
        if (!ok) return res.status(400).json({ error: 'Mật khẩu không chính xác.' });

        await pool.query('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_enrolled_at = NULL, totp_last_used_step = NULL, failed_2fa_count = 0, totp_locked_until = NULL, token_version = token_version + 1 WHERE id = ?', [req.user.id]);
        await writeAuditLog({
            module: 'USER_MGM', actionType: 'SELF_2FA_DISABLE', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: req.user.username,
            description: 'Tự gỡ xác thực hai yếu tố của chính mình — sẽ phải thiết lập lại ở lần đăng nhập kế tiếp.'
        });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi tự gỡ 2FA:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- API BOOTSTRAP (Lấy toàn bộ dữ liệu khởi tạo cho 4 Module) ---
app.get('/api/bootstrap', requireAuth, async (req, res) => {
    try {
        const [depts] = await pool.query('SELECT id, name, abbr, org_unit_id FROM depts');
        const [cats] = await pool.query('SELECT id, name, abbr FROM cats');
        const [users] = await pool.query('SELECT * FROM users');
        // Không lấy cột file_data (nội dung PDF dạng base64) ở đây — với nhiều
        // tài liệu/phiên bản và nhiều người dùng cùng đăng nhập, việc tải cả nội
        // dung file mọi tài liệu về ngay từ đầu rất nặng (băng thông + bộ nhớ).
        // Nội dung file chỉ tải riêng khi người dùng thực sự bấm Xem/Tải, qua
        // GET /api/docs/:id/file.
        const [docs] = await pool.query(
            `SELECT id, code, title, ver, dept, cat, summary, file_name, file_type, created_by,
                    creator_username, created_at, workflow_id, current_step_order, status, history,
                    doc_group_id, version_no, published, published_by, published_at
             FROM docs WHERE deleted_at IS NULL ORDER BY id DESC`
        );
        const [workflows] = await pool.query('SELECT * FROM workflows');
        const [configs] = await pool.query('SELECT * FROM app_configs');
        // (CONCURRENCY-01) Phiên bản hiện tại của từng bảng đồng bộ theo snapshot
        // toàn bộ — client phải đọc và gửi lại đúng giá trị này (baseVersion) mỗi
        // lần POST /api/sync/:table để server phát hiện ai đó khác đã ghi trước.
        const [syncVersionRows] = await pool.query('SELECT table_name, version FROM sync_versions');
        const syncVersions = {};
        syncVersionRows.forEach(r => { syncVersions[r.table_name] = Number(r.version); });
        // Bảo mật: Nhật ký hệ thống (IP, hành vi chi tiết của MỌI nhân sự khác,
        // kể cả admin/license/ngân sách) trước đây trả cho bất kỳ user đã đăng
        // nhập nào, không chỉ Admin. Chỉ truy vấn khi thật sự cần (admin) để
        // vừa đúng phân quyền vừa đỡ tải 1 query không cần thiết cho user thường.
        // Nhóm quyền — chỉ Admin cần (để quản lý + hiển thị badge quyền hiệu
        // lực của user khác trong danh sách), giống lý do chỉ Admin mới thấy
        // đầy đủ users.perms bên dưới.
        const permissionGroups = req.user.perms.admin
            ? (await pool.query('SELECT * FROM permission_groups ORDER BY name'))[0]
            : [];
        const logs = req.user.perms.admin
            ? (await pool.query('SELECT * FROM system_logs ORDER BY id DESC LIMIT 300'))[0]
            : [];

        let configMap = {};
        configs.forEach(c => configMap[c.config_key] = c.config_value);
        const deptWorkflows = configMap.deptWorkflows
            ? (typeof configMap.deptWorkflows === 'string' ? JSON.parse(configMap.deptWorkflows) : configMap.deptWorkflows)
            : {};

        // Bảo mật: trước đây trả TOÀN BỘ metadata tài liệu (kể cả nội dung,
        // phòng ban, lịch sử duyệt/lý do từ chối) cho MỌI user đã đăng nhập,
        // chỉ ẩn ở giao diện (canUserViewDoc phía client) — một user tùy biến
        // gọi thẳng API vẫn đọc được dữ liệu ngoài quyền xem. Lọc lại ngay ở
        // server, dùng canViewDocRow() (đúng hàm đã dùng cho /api/docs/:id/file
        // để nhất quán 1 nguồn sự thật duy nhất) MỞ RỘNG thêm quyền
        // uploadAll/uploadDepts — vì giao diện "Cập nhật phiên bản" (app.js) cho
        // phép người có quyền Upload ở 1 phòng ban chọn tài liệu CŨ trong đúng
        // phòng ban đó để tải lên bản mới, dù họ không có quyền Xem — giữ đúng
        // hành vi này, chỉ chặn user hoàn toàn không có quyền gì liên quan.
        const visibleDocs = docs.filter(d =>
            canViewDocRow(req.user, d, deptWorkflows) ||
            req.user.perms.uploadAll ||
            (req.user.perms.uploadDepts && req.user.perms.uploadDepts.includes(d.dept))
        );

        // Bảo mật: tương tự, trước đây trả toàn bộ bảng users (kèm object
        // `perms` đầy đủ — ai là admin, ai xem/duyệt được phòng ban nào) cho
        // BẤT KỲ user nào đã đăng nhập, không chỉ Admin. Chỉ Admin (người có
        // quyền quản lý người dùng) mới cần thấy đầy đủ; user thường chỉ cần
        // tên/username để hiển thị "người duyệt kế tiếp" — không cần perms,
        // email, số điện thoại, phòng ban của người khác.
        const visibleUsers = req.user.perms.admin
            ? users.map(u => sanitizeUser({ ...u, perms: typeof u.perms === 'string' ? JSON.parse(u.perms || '{}') : u.perms, permissionGroupId: u.permission_group_id || null }))
            : users.map(u => ({ id: u.id, username: u.username, name: u.name, active: !!u.active }));

        res.json({
            depts: depts.map(d => ({ id: d.id, name: d.name, abbr: d.abbr, orgUnitId: d.org_unit_id })),
            cats: cats.map(c => ({ id: c.id, name: c.name, abbr: c.abbr })),
            users: visibleUsers,
            permissionGroups: permissionGroups.map(g => ({ id: g.id, name: g.name, perms: parsePerms(g.perms) })),
            // Bảng docs lưu cột dạng snake_case (file_name, current_step_order...) nhưng
            // toàn bộ frontend dùng camelCase (fileName, currentStepOrder...) — phải ánh
            // xạ lại đây, nếu không mọi thao tác xem/tải/duyệt tài liệu cũ (đã qua
            // bootstrap) sẽ nhận giá trị undefined ngay sau khi tải lại trang.
            docs: visibleDocs.map(d => ({
                id: d.id,
                code: d.code,
                title: d.title,
                ver: d.ver,
                dept: d.dept,
                cat: d.cat,
                summary: d.summary,
                fileName: d.file_name,
                fileType: d.file_type,
                createdBy: d.created_by,
                creatorUsername: d.creator_username,
                createdAt: d.created_at,
                workflowId: d.workflow_id,
                currentStepOrder: d.current_step_order,
                status: d.status,
                history: typeof d.history === 'string' ? JSON.parse(d.history || '[]') : d.history,
                docGroupId: d.doc_group_id,
                versionNo: d.version_no,
                published: !!d.published,
                publishedBy: d.published_by,
                publishedAt: d.published_at
            })),
            workflows: workflows.map(w => ({ ...w, steps: typeof w.steps === 'string' ? JSON.parse(w.steps || '[]') : w.steps })),
            deptWorkflows: configMap.deptWorkflows || {},
            // Bảo mật (L1): thông tin hạ tầng nội bộ (host/port SMTP, URL LDAP,
            // Bind DN + search base của tài khoản dịch vụ AD...) trước đây trả
            // cho MỌI user đã đăng nhập — chỉ giao diện Admin mới dùng tới các
            // trường này (xem app.js), nên chỉ Admin mới cần nhận đủ; user
            // thường chỉ cần biết tính năng có bật hay không (nếu cần).
            emailConfig: req.user.perms.admin ? (() => {
                const raw = configMap.emailConfig
                    ? (typeof configMap.emailConfig === 'string' ? JSON.parse(configMap.emailConfig) : configMap.emailConfig)
                    : {};
                return {
                    enabled: raw.enabled !== false,
                    smtpHost: raw.smtpHost || 'smtp.gmail.com',
                    smtpPort: raw.smtpPort || 587,
                    smtpSecure: raw.smtpSecure || false,
                    smtpTlsRejectUnauthorized: raw.smtpTlsRejectUnauthorized !== false,
                    smtpIgnoreStartTls: !!raw.smtpIgnoreStartTls,
                    senderEmail: raw.senderEmail || 'dms-noreply@company.com',
                    smtpUser: raw.smtpUser || '',
                    // Bảo mật: mật khẩu SMTP thật không bao giờ trả về cho client, chỉ
                    // báo đã có cấu hình hay chưa — giống hệt mật khẩu tài khoản dịch
                    // vụ AD ở ldapConfig bên dưới.
                    smtpPass: raw.smtpPass ? '••••••••' : ''
                };
            })() : {},
            ldapConfig: req.user.perms.admin ? (() => {
                const raw = configMap.ldapConfig
                    ? (typeof configMap.ldapConfig === 'string' ? JSON.parse(configMap.ldapConfig) : configMap.ldapConfig)
                    : {};
                return {
                    enabled: raw.enabled || false,
                    url: raw.url || '',
                    bindFormat: raw.bindFormat || 'upn',
                    domain: raw.domain || '',
                    tlsRejectUnauthorized: raw.tlsRejectUnauthorized !== false,
                    // Đồng bộ tài khoản AD (module AD) — mật khẩu tài khoản dịch vụ
                    // KHÔNG bao giờ trả về thật cho client, chỉ báo đã có cấu hình hay
                    // chưa (giống hệt cách xử lý mật khẩu user ở bootstrap).
                    adSyncEnabled: raw.adSyncEnabled || false,
                    serviceBindDn: raw.serviceBindDn || '',
                    servicePassword: raw.servicePassword ? '••••••••' : '',
                    searchBaseDn: raw.searchBaseDn || '',
                    companyAttr: raw.companyAttr || '',
                    orgUnitAttr: raw.orgUnitAttr || ''
                };
            })() : {},
            // Khác với emailConfig/ldapConfig (chỉ Admin cần, chứa thông tin hạ
            // tầng nhạy cảm) — danh sách loại file được phép tải lên không nhạy
            // cảm và MỌI user đăng nhập đều cần biết (để hiển thị "accept" đúng
            // ở ô chọn file + thông báo lỗi rõ ràng khi họ tự tải lên, không chỉ
            // riêng Admin xem màn cấu hình).
            docUploadConfig: {
                allowedExt: (() => {
                    const raw = configMap.docUploadConfig
                        ? (typeof configMap.docUploadConfig === 'string' ? JSON.parse(configMap.docUploadConfig) : configMap.docUploadConfig)
                        : {};
                    return Array.isArray(raw.allowedExt) ? raw.allowedExt : ['pdf'];
                })()
            },
            contractUploadConfig: {
                allowedExt: (() => {
                    const raw = configMap.contractUploadConfig
                        ? (typeof configMap.contractUploadConfig === 'string' ? JSON.parse(configMap.contractUploadConfig) : configMap.contractUploadConfig)
                        : {};
                    return Array.isArray(raw.allowedExt) ? raw.allowedExt : [];
                })()
            },
            systemLogs: logs,
            syncVersions,
            maxPdfSizeMB: MAX_PDF_SIZE_MB
        });
    } catch (err) {
        console.error('❌ Lỗi tải dữ liệu bootstrap:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Các bảng cấu hình hệ thống chỉ Admin mới được ghi
const ADMIN_ONLY_TABLES = new Set(['users', 'workflows', 'depts', 'cats', 'deptWorkflows', 'emailConfig', 'ldapConfig', 'docUploadConfig', 'contractUploadConfig']);
// system_logs KHÔNG còn nằm trong danh sách này — bảng log dùng route riêng
// (POST/DELETE /api/logs) thay vì cơ chế sync-theo-mảng chung, vì kiểu sync
// "so sánh ID để suy luận có xoá hay không" vốn dùng cho các bảng nhỏ/toàn bộ
// dữ liệu tải hết 1 lần sẽ PHÁ HUỶ log khi bảng thật đã vượt quá 300 dòng
// (bootstrap chỉ tải 300 log mới nhất) — xem route mới bên dưới để biết lý do.
const KNOWN_TABLES = new Set(['docs', 'users', 'depts', 'cats', 'workflows', 'deptWorkflows', 'emailConfig', 'ldapConfig', 'docUploadConfig', 'contractUploadConfig']);
const MAX_SYNC_ROWS = 5000;

// (CONCURRENCY-01) Các bảng "xóa-chèn-lại/ghi đè toàn bộ theo snapshot client
// đọc lúc bootstrap" (users/depts/cats/workflows/deptWorkflows/emailConfig/
// ldapConfig) trước đây KHÔNG có bất kỳ kiểm tra xung đột nào — 2 admin (hoặc
// cùng 1 admin mở 2 tab) sửa gần như đồng thời sẽ khiến người ghi SAU âm thầm
// ghi đè mất thay đổi của người ghi TRƯỚC (kể cả khi thay đổi đó có ý nghĩa an
// ninh, VD khóa 1 tài khoản) mà cả 2 đều nhận phản hồi "thành công". `docs` đã
// tự có cơ chế đúng (FOR UPDATE + đối chiếu trạng thái kỳ vọng trước khi ghi,
// xem nhánh `table === 'docs'` bên dưới) — áp dụng nguyên tắc tương tự nhưng ở
// mức "phiên bản nguyên" cho các bảng còn lại, vì các bảng này ghi đè theo toàn
// bộ snapshot chứ không theo từng dòng riêng lẻ như docs.
const SYNC_VERSIONED_TABLES = new Set(['users', 'depts', 'cats', 'workflows', 'deptWorkflows', 'emailConfig', 'ldapConfig', 'docUploadConfig', 'contractUploadConfig']);
class SyncVersionConflictError extends Error {
    constructor(message) { super(message); this.syncConflict = true; }
}
// Phải gọi bên trong transaction của chính bảng đang ghi (dùng chung connection
// `conn`, không phải `pool`) — khóa FOR UPDATE đúng dòng version rồi mới ghi dữ
// liệu thật ngay sau đó trong CÙNG transaction, để 2 request gần như đồng thời
// không thể cùng đọc thấy version cũ trước khi cái nào ghi trước kịp tăng nó.
async function checkAndBumpSyncVersion(conn, table, baseVersion) {
    const [rows] = await conn.query('SELECT version FROM sync_versions WHERE table_name = ? FOR UPDATE', [table]);
    const current = rows[0] ? Number(rows[0].version) : 1;
    if (!Number.isInteger(baseVersion) || baseVersion !== current) {
        throw new SyncVersionConflictError('Dữ liệu này vừa được người khác cập nhật — vui lòng tải lại trang trước khi lưu tiếp để tránh ghi đè mất thay đổi của nhau.');
    }
    const newVersion = current + 1;
    await conn.query('INSERT INTO sync_versions (table_name, version) VALUES (?, ?) ON DUPLICATE KEY UPDATE version = ?', [table, newVersion, newVersion]);
    return newVersion;
}

// --- API LẤY NỘI DUNG FILE THEO YÊU CẦU (không còn gửi kèm trong bootstrap) ---
// Kiểm tra quyền xem/tải Zero Trust ngay tại đây — không tin việc client chỉ
// hiển thị nút Xem/Tải là đã đủ, vì trước đây bootstrap gửi file_data của MỌI
// tài liệu cho MỌI người dùng đã đăng nhập (chỉ ẩn ở giao diện), nay đã khắc
// phục luôn cùng lúc với việc giảm tải bootstrap.
app.get('/api/docs/:id/file', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const mode = req.query.mode === 'download' ? 'download' : 'view';

        const [rows] = await pool.query('SELECT * FROM docs WHERE id = ? AND deleted_at IS NULL', [id]);
        const doc = rows[0];
        if (!doc) return res.status(404).json({ error: 'Không tìm thấy tài liệu.' });

        const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
        const deptWorkflows = cfgRows[0]
            ? (typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value)
            : {};

        const allowed = mode === 'download' ? canDownloadDocRow(req.user, doc) : canViewDocRow(req.user, doc, deptWorkflows);
        if (!allowed) return res.status(403).json({ error: 'Bạn không có quyền truy cập tài liệu này.' });

        // (L1 - whole-app) Trước đây chỉ client tự ghi log xem/tải (POST
        // /api/logs) — 1 request gọi thẳng route này (curl/script với cookie
        // hợp lệ) không để lại dấu vết nào phía server, trong khi đây là hành
        // vi đọc nhạy cảm nhất trong hệ thống DMS. Ghi log ngay tại server,
        // không phụ thuộc client có gửi log hay không.
        writeAuditLog({
            module: 'INTERACTION', actionType: mode === 'download' ? 'DOWNLOAD_DOC' : 'VIEW_DOC', status: 'SUCCESS',
            targetObject: doc.code, description: `${req.user.name} đã ${mode === 'download' ? 'tải xuống' : 'xem'} tài liệu [${doc.code}].`,
            username: req.user.username, fullName: req.user.name, ip: req.ip
        }).catch(() => {});

        // Tài liệu mới: file nằm trên đĩa (file_path), stream thẳng ra — không
        // còn phải nạp cả file vào bộ nhớ / mã hoá base64 qua JSON như trước.
        // Tài liệu cũ (upload trước khi chuyển sang lưu đĩa) vẫn còn base64 ở
        // cột file_data — giữ lại đường phục vụ cũ cho tới khi chạy migration.
        if (doc.file_path) {
            const absPath = path.join(UPLOAD_DIR, doc.file_path);
            // (L8 - whole-app) startsWith trên chuỗi thô không an toàn tuyệt đối
            // (VD UPLOAD_DIR="/srv/uploads" vẫn khớp "/srv/uploads-other/x") —
            // dùng path.relative để chỉ chấp nhận đường dẫn thực sự nằm trong
            // UPLOAD_DIR. Hiện tại doc.file_path luôn do server tự sinh
            // (`${id}.pdf`) nên chưa khai thác được, nhưng vá cho chắc trước
            // khi có tính năng nào khác lỡ tin đường dẫn từ client.
            const relPath = path.relative(UPLOAD_DIR, absPath);
            if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
                return res.status(400).json({ error: 'Đường dẫn file không hợp lệ.' });
            }
            if (!fs.existsSync(absPath)) return res.status(404).json({ error: 'Không tìm thấy file trên máy chủ.' });
            const safeName = String(doc.file_name || 'document.pdf').replace(/["\r\n]/g, '');
            const disposition = mode === 'download' ? 'attachment' : 'inline';
            res.setHeader('Content-Type', doc.file_type || 'application/pdf');
            res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
            return res.sendFile(absPath, (err) => {
                if (err && !res.headersSent) res.status(404).json({ error: 'Không tìm thấy file trên máy chủ.' });
            });
        }

        if (doc.file_data) {
            return res.json({ fileName: doc.file_name, fileType: doc.file_type, fileData: doc.file_data });
        }

        return res.status(404).json({ error: 'Tài liệu không có file đính kèm.' });
    } catch (err) {
        console.error('❌ Lỗi lấy nội dung file:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Thông báo email cho người duyệt kế tiếp sau khi 1 bước duyệt hoàn tất.
// Trước đây client chỉ console.log() giả lập rồi tự ghi log "đã gửi thành
// công" — không hề gửi mail thật, trong khi hệ thống đã có sẵn cơ chế gửi
// SMTP thật (sendRealEmail, dùng cho nhắc hạn CNTT). Người phụ trách được
// server TỰ TÍNH LẠI từ trạng thái tài liệu + cấu hình quy trình hiện tại
// trong CSDL — không nhận email/nội dung tuỳ ý từ client — để endpoint này
// không thể bị lợi dụng làm công cụ gửi mail tuỳ ý tới bất kỳ địa chỉ nào.
app.post('/api/docs/:id/notify-next-approver', requireAuth, notifyLimiter, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM docs WHERE id = ? AND deleted_at IS NULL', [id]);
        const doc = rows[0];
        if (!doc) return res.json({ success: true, notified: false });

        const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
        const deptWorkflows = cfgRows[0]
            ? (typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value)
            : {};

        // (L2) Trước đây bất kỳ user đã đăng nhập nào cũng gọi được route này
        // với id tài liệu bất kỳ — dùng lại đúng hàm phân quyền xem tài liệu
        // (admin/người tạo/người có quyền xem nháp/đúng người duyệt bước hiện
        // tại) để chặn dùng route này làm công cụ dội email hoặc dò trạng thái
        // tài liệu ngoài phạm vi được xem. Kiểm tra quyền xem này phải đứng
        // TRƯỚC kiểm tra status!=='PENDING' bên dưới — nếu không, 1 user không
        // có quyền xem vẫn suy luận được "tài liệu X hiện có đang PENDING hay
        // không" qua việc phân biệt 200 (không PENDING) và 403 (không có quyền,
        // nhưng chỉ khi PENDING) — một oracle rò rỉ trạng thái nhẹ dù không lộ
        // dữ liệu/gửi email thật.
        if (!canViewDocRow(req.user, doc, deptWorkflows)) {
            return res.status(403).json({ error: 'Bạn không có quyền thao tác trên tài liệu này.' });
        }
        if (doc.status !== 'PENDING') return res.json({ success: true, notified: false });

        const cfg = deptWorkflows[doc.dept];
        const nextApproverUsername = cfg && cfg.approvers ? cfg.approvers[doc.current_step_order] : null;
        if (!nextApproverUsername) return res.json({ success: true, notified: false });

        const [userRows] = await pool.query('SELECT name, email, active FROM users WHERE username = ?', [nextApproverUsername]);
        const nextUser = userRows[0];
        if (!nextUser || !nextUser.active || !nextUser.email) return res.json({ success: true, notified: false });

        const subject = `[DMS] Chuyển duyệt tài liệu: ${doc.code}`;
        const html = `Tài liệu <b>${escapeHtmlServer(doc.title)}</b> (${escapeHtmlServer(doc.code)}) đã được thông qua bước trước và cần bạn duyệt bước tiếp theo.`;
        // (L7) Gắn nhãn log đúng module INTERACTION (Docs) thay vì mặc định
        // IT_ASSETS — để Admin lọc System Logs theo module tìm đúng log.
        const result = await sendRealEmail(nextUser.email, subject, html, { module: 'INTERACTION', actionPrefix: 'SEND_APPROVAL_NOTIFY' });
        res.json({ success: true, notified: !!result.success });
    } catch (err) {
        console.error('❌ Lỗi gửi email thông báo duyệt tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- "Phát hành" tài liệu — bước RIÊNG sau khi Đã Duyệt xong, để phòng ban
// KHÁC chỉ xem được tài liệu khi nó được CHỦ ĐỘNG phát hành (không tự động
// mở ngay khi duyệt xong — khác hẳn quyền "Xem Đã Duyệt" vốn xem được MỌI
// tài liệu Đã Duyệt của phòng ban được cấp, bất kể đã phát hành hay chưa).
// Xem quyền viewPublishedAll/viewPublishedDepts ở canViewDocRow().
// Ai được phát hành: Admin, hoặc bất kỳ ai nằm trong danh sách người duyệt
// của quy trình đúng phòng ban tài liệu đó (coi cả chuỗi duyệt cùng chịu
// trách nhiệm phát hành, không giới hạn cứng đúng người duyệt bước cuối).
function canPublishDoc(user, doc, deptWorkflows) {
    if (user.perms.admin) return true;
    const cfg = deptWorkflows[doc.dept];
    if (!cfg || !cfg.approvers) return false;
    return Object.values(cfg.approvers).includes(user.username);
}
app.post('/api/docs/:id/publish', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM docs WHERE id = ? AND deleted_at IS NULL', [id]);
        const doc = rows[0];
        if (!doc) return res.status(404).json({ error: 'Không tìm thấy tài liệu.' });
        const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
        const deptWorkflows = cfgRows[0]
            ? (typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value)
            : {};
        if (!canPublishDoc(req.user, doc, deptWorkflows)) {
            return res.status(403).json({ error: 'Bạn không có quyền phát hành tài liệu này.' });
        }
        if (doc.status !== 'APPROVED') {
            return res.status(400).json({ error: 'Chỉ phát hành được tài liệu đã duyệt xong.' });
        }
        if (doc.published) return res.status(400).json({ error: 'Tài liệu này đã được phát hành rồi.' });
        const now = new Date().toLocaleString('vi-VN');
        await pool.query('UPDATE docs SET published = 1, published_by = ?, published_at = ? WHERE id = ?', [req.user.username, now, doc.id]);
        await writeAuditLog({ module: 'INTERACTION', actionType: 'PUBLISH_DOC', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: doc.code, description: `Phát hành tài liệu ${doc.code} — ${doc.title}, phòng ban khác có quyền "Xem Phát hành" nay xem được.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi phát hành tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
// Thu hồi phát hành — chỉ Admin, dùng khi phát hành nhầm/cần rút lại; tài
// liệu quay về đúng hiện trạng "Đã Duyệt" như trước khi phát hành.
app.post('/api/docs/:id/unpublish', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM docs WHERE id = ? AND deleted_at IS NULL', [id]);
        const doc = rows[0];
        if (!doc) return res.status(404).json({ error: 'Không tìm thấy tài liệu.' });
        if (!doc.published) return res.status(400).json({ error: 'Tài liệu này chưa được phát hành.' });
        await pool.query('UPDATE docs SET published = 0, published_by = NULL, published_at = NULL WHERE id = ?', [doc.id]);
        await writeAuditLog({ module: 'INTERACTION', actionType: 'UNPUBLISH_DOC', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: doc.code, description: `Thu hồi phát hành tài liệu ${doc.code} — ${doc.title}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi thu hồi phát hành tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- API THÙNG RÁC / XÓA MỀM TÀI LIỆU (chỉ Admin) ---
app.get('/api/docs/trash', requireAuth, requireAdmin, async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT id, code, title, ver, dept, cat, created_by, creator_username, created_at,
                    doc_group_id, version_no, deleted_at, deleted_by
             FROM docs WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`
        );
        res.json({
            docs: rows.map(d => ({
                id: d.id, code: d.code, title: d.title, ver: d.ver, dept: d.dept, cat: d.cat,
                createdBy: d.created_by, creatorUsername: d.creator_username, createdAt: d.created_at,
                docGroupId: d.doc_group_id, versionNo: d.version_no,
                deletedAt: d.deleted_at, deletedBy: d.deleted_by
            }))
        });
    } catch (err) {
        console.error('❌ Lỗi tải thùng rác:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

function parseGroupIds(body) {
    const groupIds = Array.isArray(body.groupIds) ? body.groupIds : [];
    return groupIds.filter(v => v !== null && v !== undefined && String(v).trim() !== '').slice(0, MAX_SYNC_ROWS);
}

app.post('/api/docs/delete', requireAuth, requireAdmin, async (req, res) => {
    try {
        const groupIds = parseGroupIds(req.body);
        if (groupIds.length === 0) return res.status(400).json({ error: 'Chưa chọn tài liệu nào để xóa.' });

        const placeholders = groupIds.map(() => '?').join(',');
        const [rows] = await pool.query(
            `SELECT id, code, doc_group_id FROM docs WHERE doc_group_id IN (${placeholders}) AND deleted_at IS NULL`,
            groupIds
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy tài liệu để xóa (có thể đã bị xóa trước đó).' });

        await pool.query(
            `UPDATE docs SET deleted_at = NOW(), deleted_by = ? WHERE doc_group_id IN (${placeholders}) AND deleted_at IS NULL`,
            [req.user.username, ...groupIds]
        );

        const codes = [...new Set(rows.map(r => r.code))];
        await writeAuditLog({
            module: 'INTERACTION', actionType: 'DELETE_DOC', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: codes.join(', '),
            description: `Xóa mềm ${rows.length} phiên bản tài liệu (${codes.length} nhóm): ${codes.join(', ')}`
        });

        res.json({ success: true, deletedCount: rows.length });
    } catch (err) {
        console.error('❌ Lỗi xóa tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/docs/restore', requireAuth, requireAdmin, async (req, res) => {
    try {
        const groupIds = parseGroupIds(req.body);
        if (groupIds.length === 0) return res.status(400).json({ error: 'Chưa chọn tài liệu nào để khôi phục.' });

        const placeholders = groupIds.map(() => '?').join(',');
        const [rows] = await pool.query(
            `SELECT id, code, doc_group_id FROM docs WHERE doc_group_id IN (${placeholders}) AND deleted_at IS NOT NULL`,
            groupIds
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy tài liệu trong thùng rác.' });

        await pool.query(
            `UPDATE docs SET deleted_at = NULL, deleted_by = NULL WHERE doc_group_id IN (${placeholders}) AND deleted_at IS NOT NULL`,
            groupIds
        );

        const codes = [...new Set(rows.map(r => r.code))];
        await writeAuditLog({
            module: 'INTERACTION', actionType: 'RESTORE_DOC', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: codes.join(', '),
            description: `Khôi phục ${rows.length} phiên bản tài liệu (${codes.length} nhóm): ${codes.join(', ')}`
        });

        res.json({ success: true, restoredCount: rows.length });
    } catch (err) {
        console.error('❌ Lỗi khôi phục tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/docs/purge', requireAuth, requireAdmin, async (req, res) => {
    try {
        const groupIds = parseGroupIds(req.body);
        if (groupIds.length === 0) return res.status(400).json({ error: 'Chưa chọn tài liệu nào để xóa vĩnh viễn.' });

        const placeholders = groupIds.map(() => '?').join(',');
        const [rows] = await pool.query(
            `SELECT id, code, doc_group_id, file_path FROM docs WHERE doc_group_id IN (${placeholders}) AND deleted_at IS NOT NULL`,
            groupIds
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy tài liệu trong thùng rác để xóa vĩnh viễn.' });

        await pool.query(
            `DELETE FROM docs WHERE doc_group_id IN (${placeholders}) AND deleted_at IS NOT NULL`,
            groupIds
        );

        // Dọn file vật lý trên đĩa — cố gắng hết sức (best-effort), không chặn
        // việc xóa bản ghi CSDL nếu file đã không còn tồn tại.
        for (const r of rows) {
            if (r.file_path) fs.unlink(path.join(UPLOAD_DIR, r.file_path), () => {});
        }

        const codes = [...new Set(rows.map(r => r.code))];
        await writeAuditLog({
            module: 'INTERACTION', actionType: 'PURGE_DOC', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: codes.join(', '),
            description: `Xóa VĨNH VIỄN ${rows.length} phiên bản tài liệu (${codes.length} nhóm): ${codes.join(', ')}`
        });

        res.json({ success: true, purgedCount: rows.length });
    } catch (err) {
        console.error('❌ Lỗi xóa vĩnh viễn tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- BẢO MẬT: Zero Trust cho file upload — không tin định dạng client khai báo.
// Chỉ chấp nhận PDF, xác thực bằng magic bytes thật của file (%PDF- ở đầu file),
// không chỉ dựa vào đuôi file hay MIME type (dễ giả mạo).
const PDF_MAGIC_BYTES = Buffer.from('%PDF-', 'ascii');

function validatePdfUpload(fileName, fileType, buffer) {
    if (fileType !== 'application/pdf') {
        return 'Chỉ chấp nhận file PDF (định dạng application/pdf).';
    }
    if (!fileName || !/\.pdf$/i.test(String(fileName))) {
        return 'Tên file phải có đuôi .pdf.';
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return 'File rỗng hoặc không hợp lệ.';
    }
    if (buffer.length > MAX_PDF_SIZE_BYTES) {
        return `Kích thước file vượt quá giới hạn cho phép (${MAX_PDF_SIZE_MB}MB).`;
    }
    if (!buffer.subarray(0, PDF_MAGIC_BYTES.length).equals(PDF_MAGIC_BYTES)) {
        return 'Nội dung file không phải PDF hợp lệ (sai magic bytes ở đầu file).';
    }
    return null; // hợp lệ
}

// --- Cấu hình loại file được phép tải lên (Quản lý Tài liệu /
// Hợp đồng & Bảo lãnh — mỗi module 1 danh sách riêng, Admin tự cấu hình ở
// màn Hệ thống). Lưu dạng { allowedExt: ['pdf', 'docx', ...] } trong
// app_configs — allowedExt RỖNG nghĩa là KHÔNG giới hạn (cho phép mọi loại
// file), giữ đúng hành vi hiện tại của module Hợp đồng & Bảo lãnh cho tới khi
// Admin chủ động cấu hình. Vẫn giữ zero-trust: so khớp magic bytes thật ở đầu
// file với đuôi file khai báo cho các loại phổ biến đã biết chữ ký — loại nào
// Admin tự thêm vào (không có trong danh sách chữ ký dưới đây) chỉ kiểm tra
// theo đuôi file, không chặn được hẳn nội dung giả mạo nhưng vẫn tốt hơn hiện
// trạng (module Hợp đồng & Bảo lãnh trước đây không kiểm tra gì cả).
const EXT_MAGIC_SIGNATURES = {
    pdf: [Buffer.from('%PDF-', 'ascii')],
    docx: [Buffer.from([0x50, 0x4B, 0x03, 0x04])],
    xlsx: [Buffer.from([0x50, 0x4B, 0x03, 0x04])],
    pptx: [Buffer.from([0x50, 0x4B, 0x03, 0x04])],
    zip: [Buffer.from([0x50, 0x4B, 0x03, 0x04])],
    doc: [Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])],
    xls: [Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])],
    ppt: [Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])],
    jpg: [Buffer.from([0xFF, 0xD8, 0xFF])],
    jpeg: [Buffer.from([0xFF, 0xD8, 0xFF])],
    png: [Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])],
    gif: [Buffer.from('GIF8', 'ascii')],
    rar: [Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1A, 0x07])]
};

function getFileExt(fileName) {
    const m = /\.([a-zA-Z0-9]+)$/.exec(String(fileName || '').trim());
    return m ? m[1].toLowerCase() : '';
}

// Kiểm tra 1 file (không phải PDF — PDF luôn đi qua validatePdfUpload +
// watermark riêng) theo danh sách đuôi được phép + chữ ký magic bytes (nếu
// biết). Trả về null nếu hợp lệ, hoặc chuỗi lỗi tiếng Việt nếu không.
function validateUploadExtAndMagicBytes(fileName, buffer, allowedExt) {
    const ext = getFileExt(fileName);
    if (!ext) return 'Tên file phải có đuôi mở rộng.';
    if (Array.isArray(allowedExt) && allowedExt.length > 0 && !allowedExt.includes(ext)) {
        return `Định dạng file ".${ext}" không được phép tải lên (chỉ nhận: ${allowedExt.map(e => '.' + e).join(', ')}).`;
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return 'File rỗng hoặc không hợp lệ.';
    const sigs = EXT_MAGIC_SIGNATURES[ext];
    if (sigs && !sigs.some(sig => buffer.subarray(0, sig.length).equals(sig))) {
        return `Nội dung file không khớp với định dạng ".${ext}" đã khai báo (sai magic bytes ở đầu file).`;
    }
    return null;
}

async function getUploadAllowedExt(configKey, defaultExt) {
    const [rows] = await pool.query('SELECT config_value FROM app_configs WHERE config_key = ?', [configKey]);
    if (!rows[0]) return defaultExt;
    const raw = typeof rows[0].config_value === 'string' ? JSON.parse(rows[0].config_value) : rows[0].config_value;
    return Array.isArray(raw.allowedExt) ? raw.allowedExt : defaultExt;
}

// --- Đóng dấu bản quyền lên mọi tài liệu PDF ngay khi upload ---
// Watermark chéo (kiểu "CONFIDENTIAL" quen thuộc) được nhúng vĩnh viễn vào file
// trước khi lưu ra đĩa, nên luôn xuất hiện dù xem trực tiếp hay tải file về.
const COPYRIGHT_WATERMARK_TEXT = 'Tài liệu thuộc bản quyền của Trung tâm CNTT';
const WATERMARK_FONT_PATH = path.join(__dirname, 'assets', 'fonts', 'DejaVuSans-Bold.ttf');
let watermarkFontBytesCache = null;
function loadWatermarkFontBytes() {
    if (!watermarkFontBytesCache) {
        watermarkFontBytesCache = fs.readFileSync(WATERMARK_FONT_PATH);
    }
    return watermarkFontBytesCache;
}

// (F16) Trần số trang tối đa trước khi đóng dấu — không có trần này, 1 file
// PDF vẫn nhỏ hơn giới hạn dung lượng (MAX_PDF_SIZE_BYTES) nhưng cố tình có
// rất nhiều trang (nén lặp/nhúng lặp) vẫn có thể khiến bước lặp qua từng
// trang để vẽ watermark bên dưới tốn CPU/RAM đáng kể mỗi lần upload — 1 dạng
// "PDF bomb" đơn giản. 2000 trang đã vượt xa mọi tài liệu hành chính thật.
const MAX_WATERMARK_PAGES = 2000;

async function stampCopyrightWatermark(originalBuffer) {
    const pdfDoc = await PDFDocument.load(originalBuffer);
    const pageCount = pdfDoc.getPageCount();
    if (pageCount > MAX_WATERMARK_PAGES) {
        throw new Error(`File PDF có quá nhiều trang (${pageCount}), vượt quá giới hạn cho phép (${MAX_WATERMARK_PAGES} trang).`);
    }
    pdfDoc.registerFontkit(fontkit);
    const font = await pdfDoc.embedFont(loadWatermarkFontBytes(), { subset: true });

    const angleDeg = 45;
    const angleRad = (angleDeg * Math.PI) / 180;

    for (const page of pdfDoc.getPages()) {
        const { width, height } = page.getSize();
        const fontSize = Math.max(18, Math.min(48, Math.min(width, height) / 12));
        const textWidth = font.widthOfTextAtSize(COPYRIGHT_WATERMARK_TEXT, fontSize);
        const x = width / 2 - (textWidth / 2) * Math.cos(angleRad);
        const y = height / 2 - (textWidth / 2) * Math.sin(angleRad);
        page.drawText(COPYRIGHT_WATERMARK_TEXT, {
            x, y,
            size: fontSize,
            font,
            color: rgb(0.6, 0.6, 0.6),
            opacity: 0.35,
            rotate: degrees(angleDeg)
        });
    }

    const stampedBytes = await pdfDoc.save();
    return Buffer.from(stampedBytes);
}

const DOC_FIELD_LIMITS = { code: 100, title: 500, ver: 50, summary: 5000, fileName: 255 };
function validateDocFieldLengths(d) {
    for (const [field, max] of Object.entries(DOC_FIELD_LIMITS)) {
        const val = d[field];
        if (val != null && String(val).length > max) {
            return `Trường [${field}] vượt quá ${max} ký tự cho phép.`;
        }
    }
    if (!d.code || !String(d.code).trim()) return 'Thiếu mã tài liệu.';
    if (!d.title || !String(d.title).trim()) return 'Thiếu tiêu đề tài liệu.';
    return null;
}

// --- API TẢI LÊN TÀI LIỆU (multipart/form-data thật — file stream thẳng vào
// RAM tạm rồi ghi ra đĩa, không còn nhồi base64 vào JSON như trước) ---
let docIdSeq = 0;
function nextDocId() {
    return Date.now() * 1000 + (docIdSeq++ % 1000);
}

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PDF_SIZE_BYTES }
});

app.post('/api/docs/upload', requireAuth, uploadLimiter, (req, res, next) => {
    upload.array('files', 50)(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: `Kích thước file vượt quá giới hạn cho phép (${MAX_PDF_SIZE_MB}MB).` });
            }
            // (F21) Không nối err.message (nguyên văn từ thư viện Multer) thẳng vào
            // JSON trả về client — đây là điểm duy nhất trong toàn bộ server làm vậy
            // (mọi err.message khác chỉ ghi log nội bộ), không nhất quán và có thể lộ
            // chi tiết nội bộ không cần thiết. Vẫn log đầy đủ ở console để debug.
            console.error('❌ Lỗi Multer khi tải file lên:', err.message);
            return res.status(400).json({ error: 'Lỗi khi tải file lên, vui lòng kiểm tra lại file và thử lại.' });
        }
        next();
    });
}, async (req, res) => {
    try {
        const files = req.files || [];
        if (files.length === 0) {
            return res.status(400).json({ error: 'Chưa chọn file nào để tải lên.' });
        }

        // (F17) Kiểm tra ổ đĩa còn đủ chỗ trước khi ghi file — ước tính theo tổng
        // dung lượng các file trong lượt upload này cộng thêm ngưỡng an toàn.
        try {
            const stat = await fs.promises.statfs(UPLOAD_DIR);
            const freeBytes = stat.bavail * stat.bsize;
            const totalIncomingBytes = files.reduce((sum, f) => sum + (f.buffer ? f.buffer.length : 0), 0);
            if (freeBytes - totalIncomingBytes < MIN_FREE_DISK_MB * 1024 * 1024) {
                console.error(`❌ Ổ đĩa chứa UPLOAD_DIR sắp đầy (còn trống ~${Math.round(freeBytes / 1024 / 1024)}MB).`);
                return res.status(507).json({ error: 'Máy chủ tạm thời không đủ dung lượng lưu trữ, vui lòng liên hệ quản trị viên.' });
            }
        } catch (e) {
            // Không chặn upload nếu chính bước kiểm tra dung lượng gặp lỗi (VD hệ
            // điều hành/filesystem không hỗ trợ statfs) — chỉ ghi log để biết.
            console.error('⚠️ Không kiểm tra được dung lượng ổ đĩa còn trống:', e.message);
        }

        const mode = req.body.mode === 'update' ? 'update' : 'new';
        const dept = req.body.dept;
        const cat = req.body.cat;
        const summary = req.body.summary || '';
        const targetGroupId = req.body.targetGroupId;
        const customTitle = (req.body.title || '').trim();

        if (mode === 'update' && files.length > 1) {
            return res.status(400).json({ error: 'Chế độ Cập nhật chỉ được chọn 1 file.' });
        }
        if (mode === 'new' && files.length === 1 && !customTitle) {
            return res.status(400).json({ error: 'Thiếu tiêu đề tài liệu.' });
        }

        // (L8) Chỉ lấy đúng các cột thực sự cần để tính mã/version/quyền ở dưới
        // — trước đây SELECT * kéo theo cả history (JSON) và file_data (base64
        // PDF của tài liệu cũ chưa migrate ra đĩa) cho TOÀN BỘ tài liệu, trên
        // MỌI lượt upload, dù không dùng tới, rất tốn băng thông/bộ nhớ khi
        // bảng docs lớn dần.
        const docAllowedExt = await getUploadAllowedExt('docUploadConfig', ['pdf']);
        const [existingRows] = await pool.query(
            'SELECT id, code, title, dept, cat, status, doc_group_id, version_no, deleted_at FROM docs'
        );
        const [deptAbbrRows] = await pool.query('SELECT name, abbr FROM depts');
        const [catAbbrRows] = await pool.query('SELECT name, abbr FROM cats');
        const deptAbbrMap = new Map(deptAbbrRows.map(r => [r.name, r.abbr]));
        const catAbbrMap = new Map(catAbbrRows.map(r => [r.name, r.abbr]));
        const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
        const deptWorkflows = cfgRows[0]
            ? (typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value)
            : {};

        const codeSeqCache = new Map();
        // Số thứ tự tiếp theo PHẢI tính từ số hậu tố LỚN NHẤT đang thực sự tồn
        // tại trong các mã hiện có (không phải đếm số lượng mã) — nếu dùng
        // COUNT, xoá vĩnh viễn (Purge) 1 tài liệu ở giữa dãy số làm count giảm
        // đi, sinh lại đúng số của 1 mã còn tồn tại phía sau -> ER_DUP_ENTRY lặp
        // lại vô hạn (không tự phục hồi) cho MỌI upload mới của phòng ban/phân
        // loại đó. Dùng MAX số hậu tố thì mã mới luôn lớn hơn mọi mã hiện có.
        async function nextCodeForPrefix(prefix) {
            if (!codeSeqCache.has(prefix)) {
                const [rows] = await pool.query('SELECT code FROM docs WHERE code LIKE ?', [`${prefix}%`]);
                let maxSeq = 0;
                for (const r of rows) {
                    const n = parseInt(r.code.slice(prefix.length), 10);
                    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
                }
                codeSeqCache.set(prefix, maxSeq + 1);
            }
            const seq = codeSeqCache.get(prefix);
            codeSeqCache.set(prefix, seq + 1);
            return seq;
        }

        // Lỗi nghiệp vụ (validate/permission/xử lý PDF) mang theo status HTTP —
        // luôn throw thay vì res.status(...) trực tiếp trong vòng lặp, để catch
        // bên dưới CHẮC CHẮN chạy dọn dẹp (file đã ghi ra đĩa + dòng CSDL đã
        // insert của các file TRƯỚC ĐÓ trong cùng lượt) trước khi trả lỗi —
        // tránh để lại "tài liệu mồ côi" khi 1 file giữa chừng trong lượt
        // upload nhiều file bị lỗi.
        class UploadError extends Error {
            constructor(status, message) { super(message); this.status = status; }
        }

        const savedFilePaths = [];
        const createdDocs = [];
        const createdIds = [];

        try {
            for (const file of files) {
                let finalDept = dept, finalCat = cat, finalTitle = customTitle;
                let docGroupId, versionNo, code, ver, workflowId, prefix;

                if (mode === 'update') {
                    const groupRows = existingRows.filter(r => String(r.doc_group_id) === String(targetGroupId) && !r.deleted_at);
                    if (groupRows.length === 0) {
                        throw new UploadError(400, `Không tìm thấy tài liệu gốc để cập nhật (nhóm: ${targetGroupId}).`);
                    }
                    const latest = groupRows.reduce((a, b) => (a.version_no > b.version_no ? a : b));
                    if (groupRows.some(r => r.status === 'PENDING')) {
                        throw new UploadError(400, `Tài liệu [${latest.code}] còn phiên bản đang chờ duyệt, chưa thể nộp phiên bản mới.`);
                    }
                    finalDept = latest.dept;
                    finalCat = latest.cat;
                    finalTitle = latest.title;
                    const canUploadTarget = req.user.perms.admin || req.user.perms.uploadAll ||
                        (req.user.perms.uploadDepts || []).includes(finalDept);
                    if (!canUploadTarget) {
                        throw new UploadError(403, `Bạn không có quyền cập nhật tài liệu cho phòng ban [${finalDept}].`);
                    }
                    docGroupId = latest.doc_group_id;
                    versionNo = latest.version_no + 1;
                    ver = `v${versionNo}.0`;
                    code = latest.code;
                } else {
                    const canUpload = req.user.perms.admin || req.user.perms.uploadAll ||
                        (req.user.perms.uploadDepts || []).includes(finalDept);
                    if (!canUpload) {
                        throw new UploadError(403, `Bạn không có quyền tải lên tài liệu cho phòng ban [${finalDept}].`);
                    }
                    const deptAbbr = deptAbbrMap.get(finalDept);
                    const catAbbr = catAbbrMap.get(finalCat);
                    if (!deptAbbr || !catAbbr) {
                        throw new UploadError(400, `Phòng ban [${finalDept}] hoặc Phân loại [${finalCat}] chưa được cấu hình viết tắt — không thể tự sinh mã tài liệu.`);
                    }
                    if (files.length > 1) {
                        finalTitle = file.originalname.replace(/\.[a-zA-Z0-9]+$/, '');
                    }
                    // Mã tài liệu: BRG-{Viết tắt Phòng ban}-{Viết tắt Phân loại}-{STT tăng dần
                    // theo các mã có cùng tiền tố}. VD: BRG-IT-QT-001, BRG-IT-QT-002...
                    prefix = `BRG-${deptAbbr}-${catAbbr}-`;
                    const seq = await nextCodeForPrefix(prefix);
                    code = `${prefix}${String(seq).padStart(3, '0')}`;
                    docGroupId = nextDocId();
                    versionNo = 1;
                    ver = 'v1.0';
                }

                workflowId = (deptWorkflows[finalDept] && deptWorkflows[finalDept].workflowId) || 'WF_1STEP';
                const id = mode === 'update' ? nextDocId() : docGroupId;

                const fieldError = validateDocFieldLengths({ code, title: finalTitle, ver, summary, fileName: file.originalname });
                if (fieldError) {
                    throw new UploadError(400, fieldError);
                }
                const fileExt = getFileExt(file.originalname);
                // Đóng dấu bản quyền + kiểm tra magic bytes chuyên biệt chỉ áp dụng
                // được cho PDF (thư viện pdf-lib không xử lý được các định dạng
                // khác) — các loại file khác Admin cho phép thêm (docx/xlsx/ảnh...)
                // chỉ kiểm tra đuôi file + magic bytes chung, lưu nguyên văn, không
                // đóng dấu bản quyền.
                let finalBuffer = file.buffer;
                let fileMimeType = 'application/pdf';
                if (fileExt === 'pdf') {
                    if (Array.isArray(docAllowedExt) && docAllowedExt.length > 0 && !docAllowedExt.includes('pdf')) {
                        throw new UploadError(400, `Tài liệu [${code}]: Định dạng file ".pdf" không được phép tải lên (chỉ nhận: ${docAllowedExt.map(e => '.' + e).join(', ')}).`);
                    }
                    const pdfError = validatePdfUpload(file.originalname, file.mimetype, file.buffer);
                    if (pdfError) {
                        throw new UploadError(400, `Tài liệu [${code}]: ${pdfError}`);
                    }
                    try {
                        finalBuffer = await stampCopyrightWatermark(file.buffer);
                    } catch (e) {
                        throw new UploadError(400, `Tài liệu [${code}]: không thể xử lý file PDF để đóng dấu bản quyền.`);
                    }
                } else {
                    const extError = validateUploadExtAndMagicBytes(file.originalname, file.buffer, docAllowedExt);
                    if (extError) {
                        throw new UploadError(400, `Tài liệu [${code}]: ${extError}`);
                    }
                    fileMimeType = file.mimetype || 'application/octet-stream';
                }

                const filePath = `${id}.${fileExt}`;
                fs.writeFileSync(path.join(UPLOAD_DIR, filePath), finalBuffer);
                savedFilePaths.push(filePath);

                // Mã tài liệu mới sinh ra từ bộ đếm trong bộ nhớ (không atomic) có thể
                // trùng với 1 request khác vừa insert xong gần như cùng lúc — ràng buộc
                // UNIQUE (code, version_no) ở CSDL sẽ chặn insert đó lại; khi gặp đúng
                // lỗi này (chỉ với tài liệu MỚI, chưa từng insert code cũ nào), làm mới
                // bộ đếm từ CSDL thực tế rồi sinh mã khác và thử lại (tối đa vài lần).
                let insertAttempts = 0;
                while (true) {
                    try {
                        await pool.query(
                            `INSERT INTO docs (id, code, title, ver, dept, cat, summary, file_name, file_type, file_path, created_by, creator_username, created_at, workflow_id, current_step_order, status, history, doc_group_id, version_no)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                            [id, code, finalTitle, ver, finalDept, finalCat, summary, file.originalname, fileMimeType, filePath,
                                req.user.name, req.user.username, new Date().toISOString(), workflowId, 1, 'PENDING', JSON.stringify([]),
                                docGroupId, versionNo]
                        );
                        break;
                    } catch (insertErr) {
                        const isDupVersionKey = insertErr.code === 'ER_DUP_ENTRY' &&
                            /uq_docs_code_version/.test(insertErr.sqlMessage || '');
                        // (L6) Ở chế độ "Cập nhật phiên bản", đụng độ khóa duy nhất nghĩa
                        // là 1 người khác vừa nộp phiên bản mới cho đúng nhóm tài liệu
                        // này gần như cùng lúc — không thử sinh mã khác (không hợp lý
                        // với version tăng dần), trả 409 rõ ràng thay vì rơi xuống lỗi
                        // hệ thống 500 chung chung khó hiểu.
                        if (mode === 'update' && isDupVersionKey) {
                            throw new UploadError(409, `Tài liệu [${code}]: đã có người khác vừa nộp phiên bản mới hơn cho tài liệu này, vui lòng tải lại trang và thử lại.`);
                        }
                        const isCodeConflict = mode !== 'update' && isDupVersionKey;
                        insertAttempts++;
                        if (!isCodeConflict || insertAttempts >= 5) throw insertErr;
                        codeSeqCache.delete(prefix);
                        code = `${prefix}${String(await nextCodeForPrefix(prefix)).padStart(3, '0')}`;
                    }
                }

                createdDocs.push({ id, code, ver, title: finalTitle });
                createdIds.push(id);
                // Nếu upload nhiều file 1 lượt, các file sau tính "đã tồn tại" để mã tự sinh không trùng nhau.
                existingRows.push({ doc_group_id: docGroupId, version_no: versionNo, status: 'PENDING', dept: finalDept, cat: finalCat, code });
            }
        } catch (e) {
            // Dọn các file đã ghi ra đĩa VÀ các dòng CSDL đã insert trong lượt
            // upload này nếu có lỗi giữa chừng — tránh để lại tài liệu/file mồ
            // côi khi 1 trong nhiều file bị lỗi (toàn bộ lượt upload là 1 đơn vị,
            // không được để lại kết quả nửa vời).
            for (const fp of savedFilePaths) {
                fs.unlink(path.join(UPLOAD_DIR, fp), () => {});
            }
            if (createdIds.length > 0) {
                const placeholders = createdIds.map(() => '?').join(',');
                await pool.query(`DELETE FROM docs WHERE id IN (${placeholders})`, createdIds).catch(() => {});
            }
            if (e instanceof UploadError) {
                return res.status(e.status).json({ error: e.message });
            }
            throw e;
        }

        // (F13) Đây là hành động cốt lõi nhất của hệ thống (tạo tài liệu/phiên bản
        // mới) nhưng trước đây không được ghi audit log server-side, khác hẳn các
        // hành động xóa/khôi phục/xóa vĩnh viễn tài liệu đã có log đầy đủ ngay bên
        // dưới route này.
        for (const d of createdDocs) {
            await writeAuditLog({
                module: 'INTERACTION', actionType: mode === 'update' ? 'UPLOAD_DOC_VERSION' : 'UPLOAD_DOC', status: 'SUCCESS',
                username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: d.code,
                description: `${mode === 'update' ? 'Nộp phiên bản mới' : 'Tải lên tài liệu mới'} [${d.code}] (${d.title}, ${d.ver}).`
            });
        }
        res.json({ success: true, docs: createdDocs });
    } catch (err) {
        console.error('❌ Lỗi tải lên tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Admin hỗ trợ gỡ 2FA cho Admin KHÁC (không tự gỡ được — xem chú thích
// trong app.js phần switchAdminSubTab/renderUsers). Chỉ đổi đúng 3 cột 2FA
// bằng UPDATE trực tiếp, KHÔNG đi qua /api/sync/users (xóa-chèn-lại toàn
// bảng) để không đụng tới bất kỳ dữ liệu nào khác của user đó. Sau khi gỡ,
// tăng token_version để buộc phiên đăng nhập hiện tại (nếu có) phải đăng
// nhập lại — do totp_enabled đã về 0, lần đăng nhập kế tiếp sẽ tự bắt đăng ký
// 2FA lại ngay (đúng luồng mfaSetupRequired ở /api/auth/login).
app.post('/api/users/:id/2fa/reset', requireAuth, requireAdmin, async (req, res) => {
    try {
        const targetId = Number(req.params.id);
        if (!targetId) return res.status(400).json({ error: 'Thiếu người dùng cần gỡ 2FA.' });
        if (targetId === req.user.id) {
            return res.status(400).json({ error: 'Không thể tự gỡ xác thực hai yếu tố của chính mình — hãy nhờ một Quản trị viên khác thực hiện.' });
        }
        const [rows] = await pool.query('SELECT username, name, totp_enabled FROM users WHERE id = ?', [targetId]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
        if (!rows[0].totp_enabled) return res.status(400).json({ error: 'Tài khoản này chưa bật xác thực hai yếu tố.' });

        await pool.query('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_enrolled_at = NULL, totp_last_used_step = NULL, failed_2fa_count = 0, totp_locked_until = NULL, token_version = token_version + 1 WHERE id = ?', [targetId]);
        await writeAuditLog({
            module: 'USER_MGM', actionType: 'MFA_RESET_BY_ADMIN', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].username,
            description: `Gỡ xác thực hai yếu tố cho tài khoản Admin [${rows[0].username}] theo yêu cầu hỗ trợ — tài khoản này sẽ phải đăng ký lại ở lần đăng nhập kế tiếp.`
        });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi gỡ xác thực hai yếu tố:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- NHÓM QUYỀN (Permission Groups) — CRUD riêng (không qua /api/sync/:table
// như bảng users) vì đây là danh mục quản trị đơn giản, không cần cơ chế
// xóa-chèn-lại toàn bảng. Chỉ Admin quản lý được — xem resolveUserPerms() ở
// đầu file để biết cách quyền của nhóm áp dụng cho user thành viên.
app.post('/api/permission-groups', requireAuth, requireAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên nhóm quyền không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên nhóm quyền quá dài (tối đa 255 ký tự).' });
        const perms = (req.body && req.body.perms && typeof req.body.perms === 'object') ? req.body.perms : {};
        const [result] = await pool.query('INSERT INTO permission_groups (name, perms, created_at) VALUES (?, ?, ?)', [name, JSON.stringify(perms), new Date().toISOString()]);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'CREATE_PERMISSION_GROUP', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm nhóm quyền [${name}].` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên nhóm quyền đã tồn tại.' });
        console.error('❌ Lỗi thêm nhóm quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.put('/api/permission-groups/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên nhóm quyền không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên nhóm quyền quá dài (tối đa 255 ký tự).' });
        const perms = (req.body && req.body.perms && typeof req.body.perms === 'object') ? req.body.perms : {};
        // (F7) An toàn giống hasActiveAdmin của /api/sync/users: nếu nhóm này
        // đang bị bỏ quyền Admin, phải đảm bảo hệ thống vẫn còn ít nhất 1 Admin
        // khác (user độc lập hoặc thành viên nhóm khác) đang hoạt động — nếu
        // không, sửa xong không còn ai đủ quyền khôi phục lại. Trước đây kiểm
        // tra này chỉ là 1 SELECT thường không khóa/transaction — 2 request sửa
        // 2 NHÓM QUYỀN khác nhau gần như đồng thời (mỗi nhóm đang là nguồn Admin
        // duy nhất còn lại) có thể cùng lúc đọc thấy "còn admin khác" (nhóm kia)
        // rồi cùng bỏ quyền Admin, khiến hệ thống mất sạch Admin. Khóa
        // (FOR UPDATE) toàn bộ bảng permission_groups trong 1 transaction để
        // buộc 2 request sửa nhóm quyền tuần tự hoá với nhau, request sau luôn
        // đọc được perms MỚI NHẤT (đã áp dụng bởi request trước) khi tính toán.
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const [groupRows] = await conn.query('SELECT id, perms FROM permission_groups FOR UPDATE');
            const groupPermsMap = new Map(groupRows.map(r => [r.id, parsePerms(r.perms)]));
            if (!perms.admin) {
                const [allUsers] = await conn.query('SELECT active, perms, permission_group_id FROM users');
                const stillHasAdmin = allUsers.some(u => {
                    if (!u.active) return false;
                    if (u.permission_group_id && Number(u.permission_group_id) === Number(id)) return false; // chính nhóm đang sửa, không tính
                    return resolvePermsWithMap(u, groupPermsMap).admin === true;
                });
                if (!stillHasAdmin) {
                    await conn.rollback();
                    conn.release();
                    return res.status(400).json({ error: 'Không thể bỏ quyền Admin của nhóm này — hệ thống sẽ không còn Admin nào khác đang hoạt động.' });
                }
            }
            const [result] = await conn.query('UPDATE permission_groups SET name = ?, perms = ? WHERE id = ?', [name, JSON.stringify(perms), id]);
            if (result.affectedRows === 0) {
                await conn.rollback();
                conn.release();
                return res.status(404).json({ error: 'Không tìm thấy nhóm quyền.' });
            }
            await conn.commit();
            conn.release();
        } catch (e) {
            await conn.rollback();
            conn.release();
            throw e;
        }
        await writeAuditLog({ module: 'USER_MGM', actionType: 'UPDATE_PERMISSION_GROUP', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật nhóm quyền [${name}] — áp dụng ngay cho mọi thành viên.` });
        res.json({ success: true });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên nhóm quyền đã tồn tại.' });
        console.error('❌ Lỗi cập nhật nhóm quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.delete('/api/permission-groups/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM permission_groups WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy nhóm quyền.' });
        const [[{ cnt }]] = await pool.query('SELECT COUNT(*) AS cnt FROM users WHERE permission_group_id = ?', [id]);
        if (cnt > 0) return res.status(400).json({ error: `Không thể xóa — nhóm này vẫn còn ${cnt} người dùng. Hãy chuyển họ sang nhóm khác hoặc bỏ gán nhóm trước.` });
        await pool.query('DELETE FROM permission_groups WHERE id = ?', [id]);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'DELETE_PERMISSION_GROUP', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa nhóm quyền [${rows[0].name}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa nhóm quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- API SYNC / LƯU DỮ LIỆU ĐỒNG BỘ ---
app.post('/api/sync/:table', requireAuth, async (req, res, next) => {
    if (ADMIN_ONLY_TABLES.has(req.params.table)) return requireAdmin(req, res, next);
    next();
}, async (req, res) => {
    const { table } = req.params;
    const data = req.body.data;
    // (CONCURRENCY-01) baseVersion = version của bảng này mà client đã đọc lúc
    // bootstrap/lần đồng bộ trước — bắt buộc với mọi bảng trong
    // SYNC_VERSIONED_TABLES, đối chiếu+tăng bên trong transaction ghi thật của
    // từng nhánh bên dưới (xem checkAndBumpSyncVersion).
    const baseVersion = req.body.baseVersion !== undefined ? Number(req.body.baseVersion) : NaN;
    let responseVersion;

    if (!KNOWN_TABLES.has(table)) {
        return res.status(400).json({ error: `Bảng dữ liệu không hợp lệ: ${table}` });
    }
    if (['docs', 'users', 'depts', 'cats', 'workflows'].includes(table)) {
        if (!Array.isArray(data)) return res.status(400).json({ error: 'Dữ liệu gửi lên phải là một mảng.' });
        if (data.length > MAX_SYNC_ROWS) return res.status(400).json({ error: 'Số lượng bản ghi vượt giới hạn cho phép.' });
    }
    if (SYNC_VERSIONED_TABLES.has(table) && !Number.isInteger(baseVersion)) {
        return res.status(400).json({ error: 'Thiếu thông tin phiên bản dữ liệu (baseVersion) — vui lòng tải lại trang và thử lại.' });
    }

    try {
        if (table === 'docs') {
            // Bảo mật: không xoá-chèn-lại toàn bảng nữa (tránh 2 người dùng ghi đè
            // mất tài liệu của nhau). Chỉ ghi (thêm mới / cập nhật) đúng những dòng
            // thực sự thay đổi, và kiểm tra quyền ở server thay vì tin client:
            //  - Tài liệu mới: kiểm tra quyền upload theo phòng ban, ép trạng thái
            //    khởi tạo (PENDING, bước 1, không lịch sử) và người tạo do server
            //    xác định — client không thể tự tạo tài liệu "đã duyệt sẵn".
            //  - Tài liệu đã có: không cho sửa nội dung/metadata (không có tính
            //    năng sửa tài liệu trên UI); chỉ cho đổi trạng thái/bước duyệt nếu
            //    người dùng là admin hoặc đúng người duyệt của bước hiện tại.
            // (L8) Không lấy cột file_data (base64 PDF của tài liệu cũ chưa
            // migrate ra đĩa, có thể rất lớn) — logic bên dưới chỉ so sánh
            // metadata/trạng thái, chưa từng dùng tới nội dung file ở đây; việc
            // ghi dữ liệu vẫn luôn khoá lại đúng dòng qua FOR UPDATE trước khi
            // cập nhật (xem docsConn bên dưới), không phụ thuộc bản chụp này.
            const [existingRows] = await pool.query(
                `SELECT id, code, title, ver, dept, cat, summary, file_name, file_type, file_path,
                        created_by, creator_username, created_at, workflow_id, current_step_order,
                        status, history, doc_group_id, version_no, deleted_at, deleted_by
                 FROM docs`
            );
            const existingMap = new Map(existingRows.map(r => [String(r.id), r]));

            const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
            const deptWorkflows = cfgRows[0]
                ? (typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value)
                : {};
            const [workflowRows] = await pool.query('SELECT id, steps FROM workflows');
            const totalStepsById = new Map(workflowRows.map(w => {
                const steps = typeof w.steps === 'string' ? JSON.parse(w.steps || '[]') : (w.steps || []);
                return [w.id, steps.length || 1];
            }));

            function canApproveStep(existingDoc) {
                if (req.user.perms.admin) return true;
                const cfg = deptWorkflows[existingDoc.dept];
                if (!cfg || !cfg.approvers) return false;
                return cfg.approvers[existingDoc.current_step_order] === req.user.username;
            }
            // Server tự tính transition hợp lệ duy nhất cho 1 lượt duyệt/từ chối —
            // KHÔNG tin currentStepOrder/status/history client gửi lên nguyên vẹn
            // (trước đây chỉ kiểm tra người dùng có phải người duyệt bước hiện tại
            // hay không, rồi ghi thẳng toàn bộ 3 giá trị này từ client — cho phép
            // người duyệt bước 1 tự ý gửi thẳng status=APPROVED/currentStepOrder ở
            // bước cuối kèm history bịa để "nhảy cóc" qua các bước duyệt sau).
            // Trả về { ok: true } nếu hợp lệ, hoặc { ok: false, error } nếu không.
            function validateWorkflowTransition(existingDoc, newStatus, newStepOrder, newHistory, existingHistory) {
                if (existingDoc.status !== 'PENDING') {
                    return { ok: false, error: `Tài liệu [${existingDoc.code}] đã được xử lý xong (${existingDoc.status}), không thể sửa lại.` };
                }
                if (!Array.isArray(newHistory) || newHistory.length !== existingHistory.length + 1) {
                    return { ok: false, error: `Dữ liệu duyệt tài liệu [${existingDoc.code}] không hợp lệ.` };
                }
                for (let i = 0; i < existingHistory.length; i++) {
                    if (!deepEqual(newHistory[i], existingHistory[i])) {
                        return { ok: false, error: `Không được sửa lịch sử duyệt đã có của tài liệu [${existingDoc.code}].` };
                    }
                }
                const entry = newHistory[newHistory.length - 1] || {};
                if (entry.username !== req.user.username) {
                    return { ok: false, error: `Dữ liệu duyệt tài liệu [${existingDoc.code}] không hợp lệ (sai người thực hiện).` };
                }
                if (entry.stepOrder !== existingDoc.current_step_order) {
                    return { ok: false, error: `Dữ liệu duyệt tài liệu [${existingDoc.code}] không hợp lệ (sai bước duyệt).` };
                }
                const totalSteps = totalStepsById.get(existingDoc.workflow_id) || 1;
                if (entry.action === 'REJECTED') {
                    if (newStatus !== 'REJECTED' || newStepOrder !== existingDoc.current_step_order) {
                        return { ok: false, error: `Dữ liệu từ chối tài liệu [${existingDoc.code}] không hợp lệ.` };
                    }
                    // (L3) Giao diện đã bắt buộc nhập lý do khi Trả về, nhưng client
                    // có thể bị bỏ qua/gọi API trực tiếp — chặn thêm ở server để
                    // luôn có lý do trong lịch sử duyệt cho người tạo tài liệu tham
                    // khảo, tránh trường hợp "trả về" mà không rõ vì sao.
                    if (!String(entry.reason || '').trim()) {
                        return { ok: false, error: `Vui lòng nhập lý do khi trả về tài liệu [${existingDoc.code}].` };
                    }
                    if (String(entry.reason).length > 1000) {
                        return { ok: false, error: `Lý do trả về tài liệu [${existingDoc.code}] quá dài (tối đa 1000 ký tự).` };
                    }
                    return { ok: true };
                }
                if (entry.action === 'APPROVED') {
                    const isFinalStep = existingDoc.current_step_order >= totalSteps;
                    const expectedStatus = isFinalStep ? 'APPROVED' : 'PENDING';
                    const expectedStepOrder = isFinalStep ? existingDoc.current_step_order : existingDoc.current_step_order + 1;
                    if (newStatus !== expectedStatus || newStepOrder !== expectedStepOrder) {
                        return { ok: false, error: `Dữ liệu phê duyệt tài liệu [${existingDoc.code}] không hợp lệ.` };
                    }
                    return { ok: true };
                }
                return { ok: false, error: `Hành động duyệt tài liệu [${existingDoc.code}] không hợp lệ.` };
            }

            const toUpsert = [];
            const adminWorkflowOverrides = [];
            for (const d of data) {
                const existing = existingMap.get(String(d.id));
                if (existing && existing.deleted_at) {
                    return res.status(400).json({ error: `Tài liệu [${existing.code}] đã bị xóa, không thể thao tác. Vui lòng khôi phục trước nếu cần.` });
                }

                // Tài liệu mới không còn được tạo qua kênh sync này nữa — phải qua
                // POST /api/docs/upload (multipart thật, file ghi ra đĩa thay vì
                // nhồi base64 vào JSON). Nếu id không khớp tài liệu nào đã có, coi
                // là lỗi thay vì âm thầm tạo mới.
                if (!existing) {
                    return res.status(400).json({ error: 'Tài liệu mới phải được tạo qua chức năng tải lên file, không qua đồng bộ dữ liệu.' });
                }

                const existingHistory = typeof existing.history === 'string' ? JSON.parse(existing.history || '[]') : (existing.history || []);
                // Không so sánh file_data ở đây — từ khi bootstrap không còn gửi kèm
                // nội dung file cho client (giảm tải), d.fileData luôn undefined phía
                // client dù tài liệu không hề bị sửa. Việc ghi dữ liệu bên dưới vẫn
                // luôn dùng existing.file_data (giá trị thật trên server), không bao
                // giờ tin d.fileData, nên bỏ so sánh này không làm giảm an toàn.
                const metadataChanged = existing.code !== d.code || existing.title !== d.title || existing.ver !== d.ver ||
                    existing.dept !== d.dept || existing.cat !== d.cat || existing.summary !== d.summary ||
                    existing.file_name !== d.fileName || existing.file_type !== d.fileType;
                const workflowChanged = existing.status !== d.status || existing.current_step_order !== d.currentStepOrder ||
                    !deepEqual(existingHistory, d.history || []);

                if (!metadataChanged && !workflowChanged) continue; // không đổi gì, bỏ qua

                if (metadataChanged) {
                    return res.status(400).json({ error: `Không được phép sửa thông tin tài liệu đã tồn tại [${d.code}].` });
                }
                if (!canApproveStep(existing)) {
                    return res.status(403).json({ error: `Bạn không có quyền duyệt/từ chối tài liệu [${d.code}] ở bước hiện tại.` });
                }
                // Người duyệt không được tự duyệt/từ chối chính tài liệu mình tạo —
                // trước đây canApproveStep() cho Admin duyệt được BẤT KỲ tài liệu nào
                // (kể cả do chính Admin đó tạo), và 1 người vừa là tác giả vừa là
                // người duyệt bước 1 của phòng ban mình cũng lọt qua. Áp dụng cho MỌI
                // người kể cả Admin, nhất quán với 4 chỗ chặn tự duyệt khác trong
                // module License/Ngân sách.
                if (existing.creator_username === req.user.username) {
                    return res.status(403).json({ error: `Không thể tự duyệt/từ chối tài liệu [${d.code}] do chính mình tạo — cần người khác trong quy trình duyệt xử lý.` });
                }
                // Dù là admin hay không, lịch sử duyệt cũ (existingHistory) không bao
                // giờ được phép sửa/xóa — chỉ được GHI THÊM đúng 1 mục mới vào cuối.
                // Trước đây admin bị bỏ qua toàn bộ kiểm tra bên dưới nên có thể gửi
                // thẳng 1 history bịa đè lên lịch sử duyệt thật, xóa dấu vết ai đã
                // duyệt/từ chối trước đó — nay bắt buộc kiểm tra "chỉ nối thêm" này
                // cho MỌI người dùng trước khi xét tiếp.
                const newHistoryRawInput = d.history || [];
                if (!Array.isArray(newHistoryRawInput) || newHistoryRawInput.length !== existingHistory.length + 1) {
                    return res.status(400).json({ error: `Dữ liệu duyệt tài liệu [${d.code}] không hợp lệ.` });
                }
                for (let i = 0; i < existingHistory.length; i++) {
                    if (!deepEqual(newHistoryRawInput[i], existingHistory[i])) {
                        return res.status(400).json({ error: `Không được sửa lịch sử duyệt đã có của tài liệu [${d.code}].` });
                    }
                }
                // Bảo mật: username (người thực hiện)/by (tên hiển thị)/at (thời gian)
                // của MỌI lượt duyệt/từ chối luôn do SERVER tự sinh từ phiên đăng nhập
                // thật, không bao giờ tin 3 trường này từ client — kể cả ở luồng
                // thường (trước đây chỉ username được đối chiếu với người đăng nhập,
                // "by"/"at" thì không, nên 1 người duyệt hợp lệ vẫn có thể tự đặt tên
                // hiển thị/giờ duyệt khác thực tế), và đặc biệt ở nhánh admin "ghi đè"
                // bên dưới — nếu không ép lại ở đây, admin có thể gán lịch sử duyệt
                // cho một người dùng khác hoàn toàn (giả mạo ai đã duyệt tài liệu).
                const lastEntryInput = newHistoryRawInput[newHistoryRawInput.length - 1] || {};
                const newHistoryRaw = newHistoryRawInput.slice(0, -1).concat([{
                    ...lastEntryInput,
                    username: req.user.username,
                    by: req.user.name,
                    at: new Date().toLocaleString('vi-VN')
                }]);
                // Admin được bỏ qua kiểm tra transition CHẶT CHẼ (bước/trạng thái kế
                // tiếp phải đúng logic quy trình chuẩn) — có thể cần sửa tay 1 tài
                // liệu bị kẹt. Người duyệt thường thì bắt buộc đúng transition hợp lệ
                // duy nhất, không tự ý nhảy bước. Mọi lần admin dùng đường tắt này
                // (transition không khớp logic chuẩn) đều ghi lại 1 dòng log riêng để
                // có dấu vết, vì đây là hành động có khả năng phá vỡ quy trình duyệt.
                if (!req.user.perms.admin) {
                    const transitionCheck = validateWorkflowTransition(existing, d.status, d.currentStepOrder, newHistoryRaw, existingHistory);
                    if (!transitionCheck.ok) return res.status(400).json({ error: transitionCheck.error });
                } else {
                    const transitionCheck = validateWorkflowTransition(existing, d.status, d.currentStepOrder, newHistoryRaw, existingHistory);
                    if (!transitionCheck.ok) {
                        adminWorkflowOverrides.push({
                            code: existing.code, oldStatus: existing.status, newStatus: d.status,
                            oldStepOrder: existing.current_step_order, newStepOrder: d.currentStepOrder
                        });
                    }
                }
                toUpsert.push({
                    id: d.id, currentStepOrder: d.currentStepOrder, status: d.status, historyJson: JSON.stringify(newHistoryRaw),
                    // Trạng thái mong đợi TẠI THỜI ĐIỂM đọc/validate ở trên — dùng để
                    // khóa dòng và đối chiếu lại ngay trước khi ghi (xem transaction
                    // bên dưới), chống 2 người duyệt/từ chối cùng 1 tài liệu gần như
                    // đồng thời ghi đè mất lượt duyệt của nhau.
                    expectedStatus: existing.status, expectedStepOrder: existing.current_step_order, expectedHistoryJson: JSON.stringify(existingHistory)
                });
            }

            // Bảo mật/toàn vẹn dữ liệu: trước đây đọc toàn bộ docs 1 lần rồi ghi
            // bằng INSERT...ON DUPLICATE KEY UPDATE không transaction, không khóa
            // dòng — 2 request duyệt/từ chối gần như đồng thời cùng đọc y hệt
            // trạng thái PENDING gốc trước khi cái nào ghi trước, khiến request ghi
            // sau âm thầm ghi đè mất lượt duyệt của request ghi trước (cả 2 đều
            // nhận phản hồi "thành công"). Nay khóa từng dòng (FOR UPDATE) và đối
            // chiếu lại đúng trạng thái đã validate trước khi ghi — nếu đã đổi
            // (do 1 request khác vừa ghi trước), từ chối rõ ràng thay vì ghi đè.
            const docsConn = await pool.getConnection();
            try {
                await docsConn.beginTransaction();
                for (const item of toUpsert) {
                    const [lockRows] = await docsConn.query('SELECT code, status, current_step_order, history FROM docs WHERE id = ? FOR UPDATE', [item.id]);
                    const locked = lockRows[0];
                    const lockedHistoryJson = JSON.stringify(typeof locked.history === 'string' ? JSON.parse(locked.history || '[]') : (locked.history || []));
                    if (!locked || locked.status !== item.expectedStatus || locked.current_step_order !== item.expectedStepOrder || lockedHistoryJson !== item.expectedHistoryJson) {
                        await docsConn.rollback();
                        return res.status(409).json({ error: `Tài liệu [${locked ? locked.code : item.id}] vừa được xử lý bởi người khác, vui lòng tải lại trang và thử lại.` });
                    }
                    await docsConn.query(
                        'UPDATE docs SET current_step_order = ?, status = ?, history = ? WHERE id = ?',
                        [item.currentStepOrder, item.status, item.historyJson, item.id]
                    );
                }
                await docsConn.commit();
            } catch (e) {
                await docsConn.rollback();
                throw e;
            } finally {
                docsConn.release();
            }
            for (const ov of adminWorkflowOverrides) {
                await writeAuditLog({
                    module: 'INTERACTION', actionType: 'ADMIN_WORKFLOW_OVERRIDE', status: 'SUCCESS',
                    username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: ov.code,
                    description: `Admin ghi đè trực tiếp trạng thái duyệt tài liệu [${ov.code}]: ${ov.oldStatus} (bước ${ov.oldStepOrder}) → ${ov.newStatus} (bước ${ov.newStepOrder}), bỏ qua kiểm tra transition duyệt chuẩn.`
                });
            }
        } else if (table === 'users') {
            // Bảo mật: mật khẩu không bao giờ được client gửi dạng đã biết trước (bootstrap không trả field `pass`).
            // Nếu client không gửi mật khẩu mới (trống) cho một user đã tồn tại, giữ nguyên hash cũ trong DB.
            // Tương tự, 2FA (totp_secret/totp_enabled/totp_enrolled_at) KHÔNG BAO GIỜ
            // được sửa qua đường lưu danh sách người dùng này (form Users hoàn toàn
            // không có trường nào cho 2FA) — phải giữ nguyên nếu không, mỗi lần sửa
            // BẤT KỲ user nào (kể cả không liên quan) sẽ vô tình xóa sạch 2FA của mọi
            // Admin do cơ chế xóa-chèn-lại toàn bảng bên dưới, phá vỡ yêu cầu "2FA bắt
            // buộc, Admin không tự gỡ được" — chỉ gỡ được qua route riêng
            // POST /api/users/:id/2fa/reset.
            const [existingRows] = await pool.query('SELECT username, pass, token_version, totp_secret, totp_enabled, totp_enrolled_at, active, perms, permission_group_id FROM users');
            const existingPassMap = {};
            const existingTokenVersionMap = {};
            const existingTotpMap = {};
            const existingUserMap = new Map();
            existingRows.forEach(r => {
                existingPassMap[r.username] = r.pass;
                existingTokenVersionMap[r.username] = r.token_version || 1;
                existingTotpMap[r.username] = { secret: r.totp_secret || null, enabled: r.totp_enabled || 0, enrolledAt: r.totp_enrolled_at || null };
                existingUserMap.set(r.username, r);
            });
            // (F4) Danh sách các thay đổi nhạy cảm để ghi audit log sau khi transaction
            // ghi thành công — đây là điểm duy nhất tạo/sửa/xóa tài khoản, cấp/thu
            // quyền Admin, đặt lại mật khẩu người khác, khóa/mở tài khoản, nên trước
            // đây hoàn toàn "vô hình" với system_logs dù là hành động nhạy cảm nhất hệ thống.
            const usersAuditEntries = [];
            const [deptRows] = await pool.query('SELECT name FROM depts');
            const validDeptNames = new Set(deptRows.map(d => d.name));
            const groupPermsMap = await loadPermissionGroupPermsMap();

            const rowsToInsert = [];
            for (let u of data) {
                const username = String(u.username || '').trim();
                const name = String(u.name || '').trim();
                const email = String(u.email || '').trim();
                const phone = String(u.phone || '').trim();
                // Xác thực input: trước đây khối này không kiểm tra định dạng/độ dài
                // gì cả (khác hẳn khối depts/cats bên dưới) — dữ liệu rác có thể lưu
                // thẳng vào CSDL, hoặc vượt độ dài cột gây lỗi 500 khó hiểu.
                if (!LDAP_USERNAME_RE.test(username)) {
                    return res.status(400).json({ error: `Tên đăng nhập [${username || u.username}] không hợp lệ (chỉ chữ/số không dấu, dấu chấm/gạch dưới/gạch ngang, tối đa 100 ký tự).` });
                }
                if (!name || name.length > 255) {
                    return res.status(400).json({ error: `Họ tên cho user [${username}] không được để trống và tối đa 255 ký tự.` });
                }
                if (email && (!EMAIL_RE.test(email) || email.length > 255)) {
                    return res.status(400).json({ error: `Email [${email}] cho user [${username}] không hợp lệ.` });
                }
                if (phone.length > 50) {
                    return res.status(400).json({ error: `Số điện thoại cho user [${username}] quá dài (tối đa 50 ký tự).` });
                }
                if (u.dept && !validDeptNames.has(u.dept)) {
                    return res.status(400).json({ error: `Phòng ban [${u.dept}] của user [${username}] không tồn tại.` });
                }
                const groupId = u.permissionGroupId ? Number(u.permissionGroupId) : null;
                if (groupId && !groupPermsMap.has(groupId)) {
                    return res.status(400).json({ error: `Nhóm quyền của user [${username}] không tồn tại.` });
                }

                let passHash;
                let tokenVersion = existingTokenVersionMap[username] || 1;
                if (u.pass && String(u.pass).trim()) {
                    const pwErr = weakPasswordError(String(u.pass).trim());
                    if (pwErr) return res.status(400).json({ error: `Mật khẩu cho user [${username}]: ${pwErr}` });
                    passHash = await bcrypt.hash(String(u.pass).trim(), 12);
                    // Admin đặt lại mật khẩu cho user khác — vô hiệu hóa mọi phiên đăng
                    // nhập cũ của user đó ngay (giống hệt lý do khi tự đổi mật khẩu ở
                    // /api/profile), tránh 1 phiên bị đánh cắp tiếp tục dùng được token
                    // cũ sau khi Admin đã chủ động đặt lại mật khẩu.
                    if (existingPassMap[username] !== undefined) tokenVersion += 1;
                } else if (existingPassMap[username] !== undefined) {
                    passHash = existingPassMap[username];
                } else {
                    return res.status(400).json({ error: `Thiếu mật khẩu cho tài khoản mới: ${username}` });
                }

                const active = !(u.active === false || u.active === 0 || u.active === '0');
                if (!active && username === 'admin') {
                    return res.status(400).json({ error: 'Không thể khóa tài khoản Admin gốc!' });
                }
                if (!active && String(u.id) === String(req.user.id)) {
                    return res.status(400).json({ error: 'Không thể tự khóa chính tài khoản đang đăng nhập!' });
                }

                const existingTotp = existingTotpMap[username] || { secret: null, enabled: 0, enrolledAt: null };
                rowsToInsert.push([u.id, username, passHash, name, email, phone, u.dept, JSON.stringify(u.perms || {}), active, tokenVersion, existingTotp.secret, existingTotp.enabled, existingTotp.enrolledAt, groupId]);

                // (F4) Ghi nhận các thay đổi nhạy cảm để audit log sau khi commit.
                const existingUserRow = existingUserMap.get(username);
                if (!existingUserRow) {
                    usersAuditEntries.push({ actionType: 'CREATE_USER', targetObject: username, description: `Tạo tài khoản mới [${username}] (${name}).` });
                } else {
                    if (existingPassMap[username] !== undefined && String(u.pass || '').trim()) {
                        usersAuditEntries.push({ actionType: 'RESET_PASSWORD', targetObject: username, description: `Đặt lại mật khẩu cho tài khoản [${username}].` });
                    }
                    if (!!existingUserRow.active !== active) {
                        usersAuditEntries.push({ actionType: active ? 'UNLOCK_USER' : 'LOCK_USER', targetObject: username, description: `${active ? 'Mở khóa' : 'Khóa'} tài khoản [${username}].` });
                    }
                    const oldGroupId = existingUserRow.permission_group_id || null;
                    if (oldGroupId !== groupId) {
                        usersAuditEntries.push({ actionType: 'CHANGE_PERMISSION_GROUP', targetObject: username, description: `Đổi Nhóm quyền của tài khoản [${username}]: ${oldGroupId || '(không có)'} → ${groupId || '(không có)'}.` });
                    }
                    const oldPermsJson = typeof existingUserRow.perms === 'string' ? existingUserRow.perms : JSON.stringify(existingUserRow.perms || {});
                    const newPermsJson = JSON.stringify(u.perms || {});
                    if (oldGroupId === groupId && oldPermsJson !== newPermsJson) {
                        usersAuditEntries.push({ actionType: 'CHANGE_PERMISSIONS', targetObject: username, description: `Đổi quyền riêng của tài khoản [${username}].` });
                    }
                }
            }
            const newUsernameSet = new Set(data.map(u => String(u.username || '').trim()));
            for (const oldUsername of existingUserMap.keys()) {
                if (!newUsernameSet.has(oldUsername)) {
                    usersAuditEntries.push({ actionType: 'DELETE_USER', targetObject: oldUsername, description: `Xóa tài khoản [${oldUsername}].` });
                }
            }

            // Bảo mật: bảng users bị xóa-chèn-lại toàn bộ (không có id ổn định phía
            // client cho user mới), nên bắt buộc phải còn ÍT NHẤT 1 tài khoản admin
            // đang hoạt động trong chính payload gửi lên — nếu không, một request
            // sync bị lỗi dữ liệu (hoặc cố tình) có thể xóa sạch mọi quyền admin
            // khỏi hệ thống, không còn ai đăng nhập được để khắc phục. Phải tính qua
            // NHÓM QUYỀN nếu user được gán nhóm (đúng quyền hiệu lực thật sự), không
            // chỉ nhìn cột perms riêng — nếu không, xóa nhầm user Admin gán qua nhóm
            // cuối cùng vẫn có thể lọt qua kiểm tra này.
            const hasActiveAdmin = data.some(u => {
                if (u.active === false) return false;
                const groupId = u.permissionGroupId ? Number(u.permissionGroupId) : null;
                const perms = groupId && groupPermsMap.has(groupId) ? groupPermsMap.get(groupId) : (u && u.perms ? u.perms : {});
                return perms.admin === true;
            });
            if (!hasActiveAdmin) {
                return res.status(400).json({ error: 'Phải còn ít nhất 1 tài khoản Admin đang hoạt động. Không thể lưu danh sách người dùng không có Admin.' });
            }

            // Toàn bộ xóa-chèn-lại phải nằm trong 1 transaction — trước đây nếu
            // lỗi giữa chừng vòng lặp INSERT (VD: mất kết nối DB), bảng users đã bị
            // DELETE sạch nhưng chưa insert lại kịp, khiến không ai đăng nhập được.
            const usersConn = await pool.getConnection();
            try {
                await usersConn.beginTransaction();
                responseVersion = await checkAndBumpSyncVersion(usersConn, 'users', baseVersion);
                await usersConn.query('DELETE FROM users');
                for (let row of rowsToInsert) {
                    await usersConn.query(
                        'INSERT INTO users (id, username, pass, name, email, phone, dept, perms, active, token_version, totp_secret, totp_enabled, totp_enrolled_at, permission_group_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        row
                    );
                }
                await usersConn.commit();
            } catch (e) {
                await usersConn.rollback();
                throw e;
            } finally {
                usersConn.release();
            }
            for (const entry of usersAuditEntries) {
                await writeAuditLog({
                    module: 'USER_MANAGEMENT', actionType: entry.actionType, status: 'SUCCESS',
                    username: req.user.username, fullName: req.user.name, ip: req.ip,
                    targetObject: entry.targetObject, description: entry.description
                });
            }
        } else if (table === 'depts' || table === 'cats') {
            // Viết tắt (abbr) dùng để sinh mã tài liệu tự động (VD: HD-IT-2026-001)
            // nên bắt buộc, chỉ chữ/số không dấu, và không được trùng giữa các
            // phòng ban/phân loại khác nhau (tránh sinh mã gây nhầm lẫn).
            //
            // Đổi TÊN được coi là "rename" (không phải xóa+tạo mới) khi client gửi
            // kèm đúng `id` của dòng đang sửa — lúc đó server cập nhật lại toàn bộ
            // nơi đang tham chiếu tên cũ (tài liệu, phân quyền user theo phòng ban,
            // cấu hình gán quy trình theo phòng ban) để dữ liệu luôn nhất quán,
            // trong 1 transaction để tránh nửa vời nếu có lỗi giữa chừng.
            const label = table === 'depts' ? 'phòng ban' : 'phân loại';
            const [existingRows] = await pool.query(`SELECT id, name, abbr FROM ${table}`);
            const existingById = new Map(existingRows.map(r => [String(r.id), r]));
            // depts (chỉ depts, cats không có khái niệm này) có thể liên kết TÙY
            // CHỌN sang 1 đơn vị tổ chức thật trong lic_org_units — chỉ để đối
            // chiếu/báo cáo, không bắt buộc, không gộp 2 danh mục (xem schema.sql).
            const validOrgUnitIds = table === 'depts'
                ? new Set((await pool.query('SELECT id FROM lic_org_units'))[0].map(r => String(r.id)))
                : null;

            const names = new Set();
            const abbrs = new Set();
            const toUpdate = []; // { id, name, abbr, oldName, orgUnitId }
            const toInsert = []; // { name, abbr, orgUnitId }
            for (const item of data) {
                const name = String((item && item.name) || '').trim();
                const abbr = String((item && item.abbr) || '').trim().toUpperCase();
                const id = item && item.id != null ? String(item.id) : null;
                if (!name) return res.status(400).json({ error: `Tên ${label} không được để trống.` });
                if (!/^[A-Z0-9]{1,10}$/.test(abbr)) {
                    return res.status(400).json({ error: `Viết tắt của ${label} [${name}] không hợp lệ (chỉ chữ/số không dấu, tối đa 10 ký tự, không được để trống).` });
                }
                if (names.has(name)) return res.status(400).json({ error: `Tên ${label} [${name}] bị trùng.` });
                if (abbrs.has(abbr)) return res.status(400).json({ error: `Viết tắt [${abbr}] bị trùng giữa các ${label}.` });
                names.add(name);
                abbrs.add(abbr);

                let orgUnitId = null;
                if (table === 'depts' && item && item.orgUnitId != null && item.orgUnitId !== '') {
                    orgUnitId = String(item.orgUnitId);
                    if (!validOrgUnitIds.has(orgUnitId)) {
                        return res.status(400).json({ error: `Đơn vị tổ chức được gán cho phòng ban [${name}] không tồn tại.` });
                    }
                }

                const existing = id ? existingById.get(id) : null;
                if (existing) {
                    toUpdate.push({ id: existing.id, name, abbr, oldName: existing.name, orgUnitId });
                } else {
                    toInsert.push({ name, abbr, orgUnitId });
                }
            }

            const keptIds = new Set(toUpdate.map(u => String(u.id)));
            const toDelete = existingRows.filter(r => !keptIds.has(String(r.id)));
            const toDeleteIds = toDelete.map(r => r.id);
            const renames = toUpdate.filter(u => u.oldName !== u.name);

            // Bảo mật/toàn vẹn dữ liệu: trước đây xóa thẳng ngay khi 1 dòng bị bỏ
            // khỏi payload, không kiểm tra còn tài liệu/người dùng/quy trình nào
            // đang tham chiếu tên đó hay không — xóa nhầm để lại tài liệu/quyền
            // "mồ côi" theo 1 tên phòng ban/phân loại không còn tồn tại.
            if (toDelete.length > 0) {
                const toDeleteNames = toDelete.map(r => r.name);
                const namePlaceholders = toDeleteNames.map(() => '?').join(',');
                const docsColumn = table === 'depts' ? 'dept' : 'cat';
                const [refDocs] = await pool.query(`SELECT DISTINCT ${docsColumn} AS name FROM docs WHERE ${docsColumn} IN (${namePlaceholders}) AND deleted_at IS NULL`, toDeleteNames);
                if (refDocs.length > 0) {
                    return res.status(400).json({ error: `Không thể xóa ${label} [${refDocs.map(r => r.name).join(', ')}] vì vẫn còn tài liệu đang thuộc ${label} này.` });
                }
                if (table === 'depts') {
                    const [refUsers] = await pool.query(`SELECT DISTINCT dept AS name FROM users WHERE dept IN (${namePlaceholders})`, toDeleteNames);
                    if (refUsers.length > 0) {
                        return res.status(400).json({ error: `Không thể xóa phòng ban [${refUsers.map(r => r.name).join(', ')}] vì vẫn còn người dùng thuộc phòng ban này.` });
                    }
                    const [allUserRows] = await pool.query('SELECT username, perms FROM users');
                    const deleteNameSet = new Set(toDeleteNames);
                    const permReferenced = allUserRows.some(u => {
                        const perms = typeof u.perms === 'string' ? JSON.parse(u.perms || '{}') : (u.perms || {});
                        return ['uploadDepts', 'viewDraftDepts', 'viewApprovedDepts', 'downloadDepts'].some(key =>
                            Array.isArray(perms[key]) && perms[key].some(d => deleteNameSet.has(d))
                        );
                    });
                    if (permReferenced) {
                        return res.status(400).json({ error: `Không thể xóa phòng ban [${toDeleteNames.join(', ')}] vì vẫn đang được gán trong phân quyền của người dùng nào đó.` });
                    }
                    // (F18) Cùng kiểm tra như trên nhưng cho quyền phòng ban lưu trong
                    // Nhóm quyền (permission_groups.perms) — trước đây guard này chỉ nhìn
                    // users.perms nên xóa 1 phòng ban đang được gán qua Nhóm quyền vẫn lọt.
                    const [allGroupRows] = await pool.query('SELECT id, perms FROM permission_groups');
                    const groupPermReferenced = allGroupRows.some(g => {
                        const perms = typeof g.perms === 'string' ? JSON.parse(g.perms || '{}') : (g.perms || {});
                        return ['uploadDepts', 'viewDraftDepts', 'viewApprovedDepts', 'downloadDepts'].some(key =>
                            Array.isArray(perms[key]) && perms[key].some(d => deleteNameSet.has(d))
                        );
                    });
                    if (groupPermReferenced) {
                        return res.status(400).json({ error: `Không thể xóa phòng ban [${toDeleteNames.join(', ')}] vì vẫn đang được gán trong 1 Nhóm quyền.` });
                    }
                    const [cfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
                    const deptWorkflows = cfgRows[0] ? (typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value) : {};
                    const wfReferenced = toDeleteNames.some(n => Object.prototype.hasOwnProperty.call(deptWorkflows || {}, n));
                    if (wfReferenced) {
                        return res.status(400).json({ error: `Không thể xóa phòng ban [${toDeleteNames.join(', ')}] vì vẫn đang được gán quy trình duyệt.` });
                    }
                }
            }

            const conn = await pool.getConnection();
            try {
                await conn.beginTransaction();
                responseVersion = await checkAndBumpSyncVersion(conn, table, baseVersion);

                for (const u of toUpdate) {
                    if (table === 'depts') {
                        await conn.query('UPDATE depts SET name = ?, abbr = ?, org_unit_id = ? WHERE id = ?', [u.name, u.abbr, u.orgUnitId, u.id]);
                    } else {
                        await conn.query(`UPDATE ${table} SET name = ?, abbr = ? WHERE id = ?`, [u.name, u.abbr, u.id]);
                    }
                }
                for (const ins of toInsert) {
                    if (table === 'depts') {
                        await conn.query('INSERT INTO depts (name, abbr, org_unit_id) VALUES (?, ?, ?)', [ins.name, ins.abbr, ins.orgUnitId]);
                    } else {
                        await conn.query(`INSERT INTO ${table} (name, abbr) VALUES (?, ?)`, [ins.name, ins.abbr]);
                    }
                }
                if (toDeleteIds.length > 0) {
                    await conn.query(`DELETE FROM ${table} WHERE id IN (${toDeleteIds.map(() => '?').join(',')})`, toDeleteIds);
                }

                for (const { oldName, name } of renames) {
                    if (table === 'depts') {
                        await conn.query('UPDATE docs SET dept = ? WHERE dept = ?', [name, oldName]);

                        const [userRows] = await conn.query('SELECT id, perms FROM users');
                        for (const u of userRows) {
                            const perms = typeof u.perms === 'string' ? JSON.parse(u.perms || '{}') : (u.perms || {});
                            let changed = false;
                            for (const key of ['uploadDepts', 'viewDraftDepts', 'viewApprovedDepts', 'downloadDepts']) {
                                if (Array.isArray(perms[key]) && perms[key].includes(oldName)) {
                                    perms[key] = perms[key].map(d => d === oldName ? name : d);
                                    changed = true;
                                }
                            }
                            if (perms.dept === oldName) { perms.dept = name; changed = true; }
                            if (changed) {
                                await conn.query('UPDATE users SET perms = ? WHERE id = ?', [JSON.stringify(perms), u.id]);
                            }
                        }
                        await conn.query('UPDATE users SET dept = ? WHERE dept = ?', [name, oldName]);

                        const [cfgRows] = await conn.query("SELECT config_value FROM app_configs WHERE config_key = 'deptWorkflows'");
                        if (cfgRows[0]) {
                            const deptWorkflows = typeof cfgRows[0].config_value === 'string' ? JSON.parse(cfgRows[0].config_value) : cfgRows[0].config_value;
                            if (deptWorkflows && Object.prototype.hasOwnProperty.call(deptWorkflows, oldName)) {
                                deptWorkflows[name] = deptWorkflows[oldName];
                                delete deptWorkflows[oldName];
                                await conn.query('UPDATE app_configs SET config_value = ? WHERE config_key = ?', [JSON.stringify(deptWorkflows), 'deptWorkflows']);
                            }
                        }
                        // (F18) Áp dụng cùng bước di chuyển tên cũ→mới cho quyền phòng ban
                        // lưu trong Nhóm quyền (permission_groups.perms) — trước đây chỉ
                        // users.perms được migrate ở trên, nên thành viên của 1 Nhóm quyền
                        // sẽ âm thầm mất quyền xem/tải/duyệt tài liệu phòng ban đó ngay sau
                        // khi đổi tên (tên cũ trong nhóm không còn khớp tên mới của tài liệu).
                        const [groupRows] = await conn.query('SELECT id, perms FROM permission_groups');
                        for (const g of groupRows) {
                            const perms = typeof g.perms === 'string' ? JSON.parse(g.perms || '{}') : (g.perms || {});
                            let groupChanged = false;
                            for (const key of ['uploadDepts', 'viewDraftDepts', 'viewApprovedDepts', 'downloadDepts']) {
                                if (Array.isArray(perms[key]) && perms[key].includes(oldName)) {
                                    perms[key] = perms[key].map(d => d === oldName ? name : d);
                                    groupChanged = true;
                                }
                            }
                            if (groupChanged) {
                                await conn.query('UPDATE permission_groups SET perms = ? WHERE id = ?', [JSON.stringify(perms), g.id]);
                            }
                        }
                    } else {
                        await conn.query('UPDATE docs SET cat = ? WHERE cat = ?', [name, oldName]);
                    }
                }

                await conn.commit();
            } catch (e) {
                await conn.rollback();
                throw e;
            } finally {
                conn.release();
            }
            if (toInsert.length || toUpdate.length || toDeleteIds.length) {
                await writeAuditLog({
                    module: 'SYSTEM_CONFIG', actionType: table === 'depts' ? 'UPDATE_DEPTS' : 'UPDATE_CATS', status: 'SUCCESS',
                    username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: table,
                    description: `Cập nhật danh sách ${label}: ${toInsert.length} thêm mới, ${renames.length} đổi tên, ${toDeleteIds.length} xóa.`
                });
            }
        } else if (table === 'workflows') {
            // (L5) Trước đây không kiểm tra gì nội dung mẫu quy trình (khác hẳn
            // depts/cats validate abbr ngay phía trên) — 1 payload lỗi (thiếu
            // order, order trùng/không liên tục, quá số bước UI cho phép...) vẫn
            // lưu "thành công", khiến canApproveStep()/validateWorkflowTransition
            // không bao giờ khớp bước nào, tài liệu kẹt PENDING vô thời hạn.
            for (const w of data) {
                if (!w.name || !String(w.name).trim() || String(w.name).length > 255) {
                    return res.status(400).json({ error: 'Tên quy trình không hợp lệ (không được để trống, tối đa 255 ký tự).' });
                }
                const steps = Array.isArray(w.steps) ? w.steps : [];
                if (steps.length < 1 || steps.length > 5) {
                    return res.status(400).json({ error: `Quy trình [${w.name}] phải có từ 1 đến 5 bước duyệt.` });
                }
                const orders = steps.map(s => s.order);
                const uniqueOrders = new Set(orders);
                if (uniqueOrders.size !== orders.length || steps.some(s => !s.name || !String(s.name).trim())) {
                    return res.status(400).json({ error: `Danh sách bước duyệt của quy trình [${w.name}] không hợp lệ (thiếu tên bước hoặc trùng thứ tự).` });
                }
                const sortedOrders = [...orders].sort((a, b) => a - b);
                if (sortedOrders.some((o, i) => o !== i + 1)) {
                    return res.status(400).json({ error: `Thứ tự các bước duyệt của quy trình [${w.name}] phải liên tục từ 1.` });
                }
            }
            // Cũng xóa-chèn-lại toàn bộ bảng như users ở trên nên cần transaction
            // tương tự — lỗi giữa chừng trước đây có thể xóa sạch mọi mẫu quy trình
            // mà không insert lại kịp, khiến tài liệu không còn quy trình để duyệt.
            const wfConn = await pool.getConnection();
            try {
                await wfConn.beginTransaction();
                responseVersion = await checkAndBumpSyncVersion(wfConn, 'workflows', baseVersion);
                await wfConn.query('DELETE FROM workflows');
                for (let w of data) {
                    await wfConn.query('INSERT INTO workflows (id, name, steps) VALUES (?, ?, ?)', [w.id, w.name, JSON.stringify(w.steps || [])]);
                }
                await wfConn.commit();
            } catch (e) {
                await wfConn.rollback();
                throw e;
            } finally {
                wfConn.release();
            }
            await writeAuditLog({
                module: 'SYSTEM_CONFIG', actionType: 'UPDATE_WORKFLOWS', status: 'SUCCESS',
                username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'workflows',
                description: `Cập nhật danh sách mẫu quy trình duyệt (${data.length} mẫu).`
            });
        } else if (['deptWorkflows', 'emailConfig', 'ldapConfig', 'docUploadConfig', 'contractUploadConfig'].includes(table)) {
            if ((table === 'docUploadConfig' || table === 'contractUploadConfig')) {
                const rawList = Array.isArray(data && data.allowedExt) ? data.allowedExt : [];
                const cleaned = [...new Set(
                    rawList.map(e => String(e || '').trim().toLowerCase().replace(/^\./, '')).filter(e => /^[a-z0-9]{1,10}$/.test(e))
                )];
                if (cleaned.length > 30) return res.status(400).json({ error: 'Danh sách đuôi file được phép tối đa 30 loại.' });
                data.allowedExt = cleaned;
            }
            // (L5) Khi gán người duyệt cho từng bước theo phòng ban, chưa từng
            // kiểm tra username được gán có thực sự tồn tại/đang hoạt động hay
            // không — nếu không, canApproveStep() không bao giờ khớp và tài liệu
            // kẹt PENDING vô thời hạn mà không có cảnh báo nào khi lưu cấu hình.
            if (table === 'deptWorkflows' && data && typeof data === 'object') {
                const allApproverUsernames = new Set();
                for (const dept of Object.keys(data)) {
                    const approvers = data[dept] && data[dept].approvers;
                    if (approvers && typeof approvers === 'object') {
                        Object.values(approvers).forEach(u => { if (u) allApproverUsernames.add(u); });
                    }
                }
                if (allApproverUsernames.size > 0) {
                    const [approverRows] = await pool.query(
                        'SELECT username, active FROM users WHERE username IN (?)',
                        [[...allApproverUsernames]]
                    );
                    const activeByUsername = new Map(approverRows.map(r => [r.username, !!r.active]));
                    for (const u of allApproverUsernames) {
                        if (!activeByUsername.has(u)) {
                            return res.status(400).json({ error: `Người duyệt "${u}" không tồn tại trong hệ thống.` });
                        }
                        if (!activeByUsername.get(u)) {
                            return res.status(400).json({ error: `Người duyệt "${u}" đã bị khóa tài khoản, vui lòng chọn người khác hoặc mở khóa trước.` });
                        }
                    }
                }
            }
            // (L4) emailConfig trước đây không kiểm tra gì (khác hẳn ldapConfig
            // ngay bên dưới) — cấu hình sai (host rỗng, port ngoài khoảng, email
            // người gửi sai định dạng) lưu "thành công" âm thầm, chỉ lộ ra qua 1
            // dòng SEND_EMAIL_FAILED trong System Logs lần gửi kế tiếp.
            if (table === 'emailConfig' && data && data.enabled) {
                if (!data.smtpHost || !String(data.smtpHost).trim()) {
                    return res.status(400).json({ error: 'Thiếu địa chỉ máy chủ SMTP.' });
                }
                const port = Number(data.smtpPort);
                if (!Number.isInteger(port) || port < 1 || port > 65535) {
                    return res.status(400).json({ error: 'Cổng SMTP không hợp lệ (phải từ 1 đến 65535).' });
                }
                if (data.senderEmail && !EMAIL_RE.test(String(data.senderEmail))) {
                    return res.status(400).json({ error: 'Địa chỉ email người gửi không hợp lệ.' });
                }
            }
            if (table === 'ldapConfig' && data && data.enabled) {
                if (!data.url || !/^ldaps?:\/\//i.test(String(data.url))) {
                    return res.status(400).json({ error: 'URL máy chủ LDAP không hợp lệ (phải bắt đầu bằng ldap:// hoặc ldaps://).' });
                }
                if (!data.domain || !String(data.domain).trim()) {
                    return res.status(400).json({ error: 'Thiếu Domain (hoặc tên NetBIOS) cho cấu hình LDAP.' });
                }
                if (!['upn', 'netbios'].includes(data.bindFormat)) {
                    return res.status(400).json({ error: 'Định dạng đăng nhập LDAP không hợp lệ.' });
                }
            }
            // Đồng bộ tài khoản AD (module AD, độc lập với việc dùng LDAP để đăng
            // nhập ở trên) cần thêm tài khoản dịch vụ có quyền duyệt thư mục.
            if (table === 'ldapConfig' && data && data.adSyncEnabled) {
                if (!data.url || !/^ldaps?:\/\//i.test(String(data.url))) {
                    return res.status(400).json({ error: 'URL máy chủ LDAP không hợp lệ (phải bắt đầu bằng ldap:// hoặc ldaps://).' });
                }
                if (!data.serviceBindDn || !String(data.serviceBindDn).trim()) {
                    return res.status(400).json({ error: 'Thiếu Bind DN của tài khoản dịch vụ để đồng bộ AD.' });
                }
                if (!data.searchBaseDn || !String(data.searchBaseDn).trim()) {
                    return res.status(400).json({ error: 'Thiếu Base DN để tìm kiếm tài khoản trong AD.' });
                }
            }
            // Bảo mật: mật khẩu tài khoản dịch vụ AD không bao giờ trả về cho
            // client (bootstrap che đi) — nếu client không gửi mật khẩu mới (trống)
            // thì giữ nguyên mật khẩu cũ đã lưu, giống hệt cách xử lý mật khẩu user.
            if (table === 'ldapConfig') {
                const [existingCfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'ldapConfig'");
                const existingCfg = existingCfgRows[0]
                    ? (typeof existingCfgRows[0].config_value === 'string' ? JSON.parse(existingCfgRows[0].config_value) : existingCfgRows[0].config_value)
                    : {};
                if (!data.servicePassword || !String(data.servicePassword).trim()) {
                    data.servicePassword = existingCfg.servicePassword || '';
                }
            }
            // Mật khẩu SMTP thật cũng che ở bootstrap giống mật khẩu AD ở trên —
            // nếu client không gửi mật khẩu mới (trống, hoặc gửi lại chuỗi che
            // '••••••••' vì form không đổi) thì giữ nguyên mật khẩu cũ đã lưu.
            if (table === 'emailConfig') {
                const [existingCfgRows] = await pool.query("SELECT config_value FROM app_configs WHERE config_key = 'emailConfig'");
                const existingCfg = existingCfgRows[0]
                    ? (typeof existingCfgRows[0].config_value === 'string' ? JSON.parse(existingCfgRows[0].config_value) : existingCfgRows[0].config_value)
                    : {};
                if (!data.smtpPass || !String(data.smtpPass).trim() || data.smtpPass === '••••••••') {
                    data.smtpPass = existingCfg.smtpPass || '';
                }
            }
            const cfgConn = await pool.getConnection();
            try {
                await cfgConn.beginTransaction();
                responseVersion = await checkAndBumpSyncVersion(cfgConn, table, baseVersion);
                await cfgConn.query(
                    'INSERT INTO app_configs (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = ?',
                    [table, JSON.stringify(data), JSON.stringify(data)]
                );
                await cfgConn.commit();
            } catch (e) {
                await cfgConn.rollback();
                throw e;
            } finally {
                cfgConn.release();
            }
            // (F4) Ghi log việc cấu hình đã bị đổi — KHÔNG BAO GIỜ ghi lại mật khẩu/bí
            // mật thật (servicePassword/smtpPass) vào system_logs, chỉ ghi nhận sự kiện.
            const cfgActionType = table === 'deptWorkflows' ? 'UPDATE_DEPT_WORKFLOWS'
                : table === 'emailConfig' ? 'UPDATE_EMAIL_CONFIG'
                : table === 'ldapConfig' ? 'UPDATE_LDAP_CONFIG'
                : table === 'docUploadConfig' ? 'UPDATE_DOC_UPLOAD_CONFIG'
                : 'UPDATE_CONTRACT_UPLOAD_CONFIG';
            const cfgDescription = table === 'deptWorkflows'
                ? 'Cập nhật cấu hình quy trình duyệt theo phòng ban.'
                : table === 'emailConfig'
                    ? `Cập nhật cấu hình gửi email hệ thống (SMTP host: ${data.smtpHost || '(trống)'}).`
                    : table === 'ldapConfig'
                        ? `Cập nhật cấu hình đăng nhập/đồng bộ LDAP-AD (URL: ${data.url || '(trống)'}).`
                        : table === 'docUploadConfig'
                            ? `Cập nhật danh sách loại file được phép tải lên — Quản lý Tài liệu (${data.allowedExt.length > 0 ? data.allowedExt.map(e => '.' + e).join(', ') : 'không giới hạn'}).`
                            : `Cập nhật danh sách loại file được phép tải lên — Hợp đồng & Bảo lãnh (${data.allowedExt.length > 0 ? data.allowedExt.map(e => '.' + e).join(', ') : 'không giới hạn'}).`;
            await writeAuditLog({
                module: 'SYSTEM_CONFIG', actionType: cfgActionType, status: 'SUCCESS',
                username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: table,
                description: cfgDescription
            });
        }
        res.json({ success: true, ...(responseVersion !== undefined ? { version: responseVersion } : {}) });
    } catch (err) {
        if (err.syncConflict) return res.status(409).json({ error: err.message });
        console.error('❌ Lỗi đồng bộ dữ liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- API GHI/XOÁ NHẬT KÝ HỆ THỐNG ---
// Thay cho cơ chế sync-theo-mảng cũ (đã bỏ) — mỗi hành động ghi ĐÚNG 1 dòng
// log mới (không gửi/so sánh toàn bộ mảng), nên không thể vô tình bị hiểu
// nhầm là "xoá bớt" chỉ vì client chỉ giữ 300 log gần nhất trong bộ nhớ.
// Danh tính (username/fullName) và IP do server tự xác định từ phiên đăng
// nhập thật, không tin giá trị client gửi lên — dùng lại writeAuditLog().
// (LOG-04) Bootstrap chỉ tải đúng 300 dòng log mới nhất (để không kéo cả 1
// bảng log khổng lồ mỗi lần tải trang) — nhưng trước đây KHÔNG có cách nào
// khác để xem log cũ hơn dòng #300, dù giao diện có phân trang thì cũng chỉ
// đang phân trang lại trên đúng 300 dòng đã có sẵn trong bộ nhớ. Route này bổ
// sung phân trang THẬT ở tầng CSDL (kiểu keyset, dùng `beforeId` thay vì
// OFFSET để vẫn nhanh khi bảng log đã rất lớn) để xem tiếp các trang cũ hơn.
app.get('/api/logs', requireAuth, requireAdmin, async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
        const beforeId = req.query.beforeId ? Number(req.query.beforeId) : null;
        const [rows] = beforeId
            ? await pool.query('SELECT * FROM system_logs WHERE id < ? ORDER BY id DESC LIMIT ?', [beforeId, limit])
            : await pool.query('SELECT * FROM system_logs ORDER BY id DESC LIMIT ?', [limit]);
        res.json({ logs: rows, hasMore: rows.length === limit });
    } catch (err) {
        console.error('❌ Lỗi tải thêm nhật ký hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/logs', requireAuth, logsWriteLimiter, async (req, res) => {
    try {
        const module = String((req.body && req.body.module) || '').trim();
        const actionType = String((req.body && req.body.actionType) || '').trim();
        const description = String((req.body && req.body.description) || '').trim();
        const status = String((req.body && req.body.status) || 'SUCCESS').trim();
        const targetObject = String((req.body && req.body.targetObject) || '').trim();
        if (!module || !actionType || !description) {
            return res.status(400).json({ error: 'Thiếu thông tin bắt buộc (module/actionType/description) để ghi log.' });
        }
        // Trước đây không giới hạn độ dài các trường client tự gửi — cho phép
        // 1 user thường (không chỉ admin) ghi log nội dung tùy ý dài tùy thích.
        if (module.length > 50 || actionType.length > 100 || description.length > 500 || targetObject.length > 255 || status.length > 50) {
            return res.status(400).json({ error: 'Nội dung ghi log vượt quá độ dài cho phép.' });
        }
        await writeAuditLog({ module, actionType, targetObject, description, status, username: req.user.username, fullName: req.user.name, ip: req.ip });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi ghi nhật ký hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Xoá toàn bộ nhật ký hệ thống — hành động tường minh (nút "Xóa Log"), không
// còn suy luận từ so sánh mảng. Chỉ Admin. Tự ghi lại 1 dòng log cho chính
// hành động xoá này ngay sau khi xoá xong, để vẫn còn dấu vết ai đã xoá.
app.delete('/api/logs', requireAuth, requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM system_logs');
        await writeAuditLog({ module: 'CONFIG', actionType: 'CLEAR_SYSTEM_LOGS', targetObject: 'ALL', description: 'Xoá toàn bộ nhật ký hệ thống.', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xoá nhật ký hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// ============================================================
// MODULE QUẢN LÝ BẢN QUYỀN PHẦN MỀM — GIAI ĐOẠN 1 (NỀN TẢNG)
// Công ty / Cây đơn vị tổ chức (N cấp) / Nhân viên / Danh mục phần mềm.
// Độc lập hoàn toàn với depts/users của module Quản lý Tài liệu (quyết định
// đã thống nhất với người dùng). Toàn bộ module chỉ Admin được truy cập.
// ============================================================
function mapCompany(c) { return { id: c.id, name: c.name, code: c.code, active: !!c.active, companyType: c.company_type || 'KHAC' }; }
const VALID_COMPANY_TYPES = ['BRGGROUP', 'CTTV', 'KHAC'];
function parseCompanyType(raw) {
    const v = String(raw || 'KHAC').trim().toUpperCase();
    return VALID_COMPANY_TYPES.includes(v) ? v : null;
}
function mapOrgUnit(u) { return { id: u.id, companyId: u.company_id, parentId: u.parent_id, name: u.name, level: u.level_label, sortOrder: u.sort_order }; }
// (Nhân viên trực thuộc công ty, không chọn Đơn vị) companyId gửi thẳng cho
// client — trước đây client tự suy company qua orgUnitId (tra licenseDB.orgUnits),
// cách này không còn dùng được khi orgUnitId là NULL (không có đơn vị nào để tra).
// adActive: null = không khớp Mã NV với tài khoản AD nào (không kết luận được
// tình trạng) — true/false = có khớp, đúng trạng thái active của tài khoản AD
// đó (xem LEFT JOIN ad_accounts ở GET /api/license/bootstrap).
function mapEmployee(e) { return { id: e.id, orgUnitId: e.org_unit_id, companyId: e.company_id, fullName: e.full_name, title: e.title, employeeCode: e.employee_code, email: e.email, emailLocked: !!e.email_locked, active: !!e.active, adActive: e.ad_active === null || e.ad_active === undefined ? null : !!e.ad_active, adEmail: e.ad_email || null }; }
const LICENSE_TYPES = ['PERPETUAL', 'TERM', 'MAINTENANCE'];
function mapSoftware(s) {
    return {
        id: s.id, name: s.name, code: s.code,
        defaultDurationMonths: s.default_duration_months,
        maxAssignees: s.max_assignees,
        allowCrossCompanyShare: !!s.allow_cross_company_share,
        licenseType: s.license_type
    };
}
// Trả về số tháng hợp lệ (1-120), hoặc null nếu không cấu hình. Ném lỗi rõ
// ràng nếu client gửi giá trị không hợp lệ (không phải số nguyên dương).
function parseDurationMonths(raw) {
    if (raw === undefined || raw === null || raw === '') return { value: null };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 120) return { error: 'Thời hạn mặc định phải là số nguyên từ 1 đến 120 tháng, hoặc để trống nếu không cấu hình.' };
    return { value: n };
}
// Số người tối đa được phép dùng chung 1 mã license (mặc định 1 = hành vi cũ).
function parseMaxAssignees(raw) {
    if (raw === undefined || raw === null || raw === '') return { value: 1 };
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 100) return { error: 'Số người tối đa/mã phải là số nguyên từ 1 đến 100.' };
    return { value: n };
}
function parseLicenseType(raw) {
    const v = String(raw || 'TERM').trim().toUpperCase();
    if (!LICENSE_TYPES.includes(v)) return { error: 'Loại license không hợp lệ.' };
    return { value: v };
}
function validCode(code, maxLen) {
    return typeof code === 'string' && new RegExp(`^[A-Z0-9]{1,${maxLen}}$`).test(code);
}
// Cột kiểu DATE trả về dạng đối tượng Date (giờ local) — quy về chuỗi
// YYYY-MM-DD bằng getFullYear/getMonth/getDate, KHÔNG dùng toISOString() vì
// nó quy đổi sang UTC và có thể lệch ngày.
function fmtDate(d) {
    if (!d) return null;
    if (typeof d === 'string') return d.slice(0, 10);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function validDateStr(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }
// Chuẩn hóa ngày nhập từ file Excel về đúng định dạng YYYY-MM-DD server yêu
// cầu — chấp nhận cả 2 dạng: ô ngày thật của Excel (client đã tự quy về ISO
// qua xlsxCellToText trước khi gửi lên) LẪN người dùng gõ tay kiểu dd/mm/yyyy
// quen thuộc (ô văn bản thường, không phải ô ngày). Trả về null nếu không
// nhận diện được hoặc chuỗi rỗng.
function parseImportDateToIso(s) {
    const str = String(s || '').trim();
    if (!str) return null;
    if (validDateStr(str)) return str;
    const m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    return validDateStr(iso) ? iso : null;
}
function mapBatch(b) { return { id: b.id, companyId: b.company_id, softwareId: b.software_id, totalQuantity: b.total_quantity, codesGenerated: b.codes_generated, issuedDate: fmtDate(b.issued_date), expiryDate: fmtDate(b.expiry_date), note: b.note, registrationId: b.registration_id }; }
function mapCode(c) { return { id: c.id, batchId: c.batch_id, companyId: c.company_id, softwareId: c.software_id, code: c.code, expiryDate: fmtDate(c.expiry_date) }; }
function mapCodeAssignment(a) { return { id: a.id, codeId: a.code_id, employeeId: a.employee_id, assignedAt: fmtDate(a.assigned_at) }; }
function mapAdAccount(a) { return { id: a.id, username: a.username, fullName: a.full_name, email: a.email, active: !!a.active, company: a.company, orgUnit: a.org_unit, disabledAt: fmtDate(a.disabled_at), lastSyncedAt: a.last_synced_at }; }
function mapRound(r) { return { id: r.id, name: r.name, note: r.note, status: r.status, createdAt: r.created_at, budgetRoundId: r.budget_round_id, scopeType: r.scope_type, scopeId: r.scope_id, roundType: r.round_type }; }
function mapRoundItem(i) { return { id: i.id, roundId: i.round_id, softwareId: i.software_id, unitPrice: Number(i.unit_price), expiryDate: fmtDate(i.expiry_date) }; }
function mapRegistration(r) { return { id: r.id, roundId: r.round_id, roundItemId: r.round_item_id, companyId: r.company_id, currentQuantity: r.current_quantity, requestedQuantity: r.requested_quantity, budgetQuantity: r.budget_quantity === null || r.budget_quantity === undefined ? null : Number(r.budget_quantity), unitPrice: Number(r.unit_price), totalAmount: Number(r.total_amount), expiryDate: fmtDate(r.expiry_date), status: r.status, note: r.note, createdAt: r.created_at, createdBy: r.created_by, decidedBy: r.decided_by, decidedAt: r.decided_at, issuedBatchId: r.issued_batch_id, issuedQuantity: r.issued_quantity, issuedAt: r.issued_at, editRequested: !!r.edit_requested, correctionUnitPrice: r.correction_unit_price === null || r.correction_unit_price === undefined ? null : Number(r.correction_unit_price), correctionRequestedQuantity: r.correction_requested_quantity, correctionReason: r.correction_reason, correctionRequestedBy: r.correction_requested_by, correctionRequestedAt: r.correction_requested_at }; }
function mapBudgetRound(r) { return { id: r.id, name: r.name, note: r.note, status: r.status, createdAt: r.created_at, scopeType: r.scope_type, scopeId: r.scope_id }; }
function mapBudgetRoundItem(i) { return { id: i.id, roundId: i.round_id, softwareId: i.software_id, itemType: i.item_type || 'SOFTWARE', itemName: i.item_name, catalogItemId: i.catalog_item_id, capexOpex: i.capex_opex || 'OPEX', unitPrice: Number(i.unit_price), description: i.description }; }
function mapBudgetItemCatalog(c) { return { id: c.id, itemType: c.item_type, name: c.name, unit: c.unit, active: !!c.active, systemCategoryCode: c.system_category_code || null }; }
function mapBudgetActual(a) { return { id: a.id, roundItemId: a.round_item_id, companyId: a.company_id, purchaseDate: fmtDate(a.purchase_date), vendor: a.vendor, quantity: Number(a.quantity), unitPrice: Number(a.unit_price), amount: Number(a.amount), note: a.note, createdBy: a.created_by, createdAt: a.created_at }; }
function mapBudgetRegistration(r) { return { id: r.id, roundId: r.round_id, roundItemId: r.round_item_id, orgUnitId: r.org_unit_id, currentQuantity: r.current_quantity, requestedQuantity: r.requested_quantity, unitPrice: Number(r.unit_price), totalAmount: Number(r.total_amount), status: r.status, note: r.note, createdAt: r.created_at, createdBy: r.created_by, decidedBy: r.decided_by, decidedAt: r.decided_at, editRequested: !!r.edit_requested }; }
function mapBulkAllocationRequest(r) { return { id: r.id, companyId: r.company_id, orgUnitId: r.org_unit_id, softwareId: r.software_id, issuedDate: fmtDate(r.issued_date), expiryDate: fmtDate(r.expiry_date), note: r.note, status: r.status, requestedBy: r.requested_by, requestedAt: r.requested_at, approvedBy: r.approved_by, approvedAt: r.approved_at, rejectReason: r.reject_reason }; }
function mapBulkAllocationItem(i) { return { id: i.id, requestId: i.request_id, employeeCode: i.employee_code, fullName: i.full_name, deptLabel: i.dept_label, orgUnitId: i.org_unit_id, email: i.email, employeeId: i.employee_id, conflictType: i.conflict_type, resolution: i.resolution }; }
function mapItCategory(c) { return { id: c.id, name: c.name, active: !!c.active, sortOrder: c.sort_order }; }
function mapItItem(i) { return { id: i.id, categoryId: i.category_id, name: i.name, provider: i.provider, description: i.description, startDate: fmtDate(i.start_date), expiryDate: fmtDate(i.expiry_date), cost: i.cost === null || i.cost === undefined ? null : Number(i.cost), ownerUserId: i.owner_user_id, ownerEmail: i.owner_email, active: !!i.active, createdBy: i.created_by, createdAt: i.created_at, updatedAt: i.updated_at }; }
// Trả về [orgUnitId, ...toàn bộ id đơn vị con cháu] — dùng để tính số license
// đang dùng cho 1 đơn vị trực thuộc (gồm cả nhân viên ở các đơn vị con bên
// dưới), vd chọn "Khối Kinh doanh" thì tính luôn nhân viên ở "Phòng Bán hàng"
// nằm dưới khối đó.
function orgUnitSubtreeIds(allOrgUnits, rootId) {
    const childrenByParent = new Map();
    allOrgUnits.forEach(u => {
        const key = u.parent_id || 0;
        if (!childrenByParent.has(key)) childrenByParent.set(key, []);
        childrenByParent.get(key).push(u.id);
    });
    const result = [rootId];
    const queue = [rootId];
    while (queue.length > 0) {
        const cur = queue.shift();
        const children = childrenByParent.get(cur) || [];
        for (const childId of children) { result.push(childId); queue.push(childId); }
    }
    return result;
}

// Đọc phạm vi tự phục vụ của user (nếu có) từ perms.licenseScopeType/licenseScopeId.
function getUserLicenseScope(user) {
    const perms = user && user.perms;
    if (!perms || !perms.licenseScopeType || !perms.licenseScopeId) return null;
    if (perms.licenseScopeType !== 'COMPANY' && perms.licenseScopeType !== 'ORG_UNIT') return null;
    return { type: perms.licenseScopeType, id: Number(perms.licenseScopeId) };
}

// (Phạm vi Ngân sách) Đọc phạm vi Công ty/Đơn vị (nếu có) từ
// perms.budgetScopeType/budgetScopeId — áp dụng cho CẢ budgetManager lẫn
// budgetViewer. null = không giới hạn (mặc định, giữ đúng hành vi cũ: toàn
// quyền quản lý/xem mọi công ty/đơn vị). Cùng cấu trúc {type, id} và tái sử
// dụng scopeContainsTarget()/orgUnitSubtreeIds() y hệt phạm vi tự phục vụ
// License ở trên — 2 khái niệm hoàn toàn độc lập (dùng 2 cột perms khác
// nhau), 1 user có thể có cả 2 phạm vi khác nhau cùng lúc.
function getUserBudgetScope(user) {
    const perms = user && user.perms;
    if (!perms || !perms.budgetScopeType || !perms.budgetScopeId) return null;
    if (perms.budgetScopeType !== 'COMPANY' && perms.budgetScopeType !== 'ORG_UNIT') return null;
    return { type: perms.budgetScopeType, id: Number(perms.budgetScopeId) };
}

// scope = null nghĩa là không giới hạn (dữ liệu cũ / chưa gán phạm vi) -> luôn
// coi là chứa target. scope COMPANY chứa mọi đơn vị/công ty thuộc công ty đó.
// scope ORG_UNIT chứa chính đơn vị đó và mọi đơn vị con cháu (subtree).
function scopeContainsTarget(scope, allOrgUnits, targetCompanyId, targetOrgUnitId) {
    if (!scope) return true;
    if (scope.type === 'COMPANY') {
        if (targetCompanyId != null) return Number(targetCompanyId) === scope.id;
        if (targetOrgUnitId != null) {
            const unit = allOrgUnits.find(u => u.id === targetOrgUnitId);
            return !!unit && Number(unit.company_id) === scope.id;
        }
        return false;
    }
    // scope.type === 'ORG_UNIT'
    if (targetOrgUnitId != null) {
        return orgUnitSubtreeIds(allOrgUnits, scope.id).includes(Number(targetOrgUnitId));
    }
    if (targetCompanyId != null) {
        const scopeUnit = allOrgUnits.find(u => u.id === scope.id);
        return !!scopeUnit && Number(scopeUnit.company_id) === Number(targetCompanyId);
    }
    return false;
}

// Có cho phép user (không phải Admin) thao tác (dự trù/đăng ký) lên
// target (company/org-unit) hay không: user phải có phạm vi, phạm vi user
// phải bao trùm target, VÀ Kỳ đang thao tác phải có phạm vi rõ ràng (Kỳ
// chưa gán phạm vi = dữ liệu cũ, chỉ Admin thao tác được).
function userCanActOnTarget({ isAdmin, userScope, roundScope, allOrgUnits, targetCompanyId, targetOrgUnitId }) {
    if (isAdmin) return true;
    if (!userScope) return false;
    // Kỳ chưa gán phạm vi (dữ liệu cũ) chỉ Admin thao tác được — tài khoản tự
    // phục vụ không được coi là "khớp" một Kỳ không có phạm vi xác định.
    if (!roundScope) return false;
    if (!scopeContainsTarget(userScope, allOrgUnits, targetCompanyId, targetOrgUnitId)) return false;
    if (!scopeContainsTarget(roundScope, allOrgUnits, targetCompanyId, targetOrgUnitId)) return false;
    // Khi target không mang theo org_unit_id cụ thể (VD: đăng ký mua License —
    // lic_purchase_registrations chỉ có company_id, không có cột org_unit_id
    // riêng), 2 kiểm tra ở trên chỉ xác nhận "cùng công ty" cho cả user lẫn Kỳ —
    // không đủ để phát hiện user thuộc đơn vị X thao tác nhầm vào Kỳ giới hạn
    // đúng đơn vị Y (khác nhánh, cùng công ty) — đây là lỗ hổng scope xác nhận
    // qua kiểm thử thật. Khi cả 2 đều giới hạn ở mức ORG_UNIT, phải kiểm tra
    // thêm: đơn vị của user phải nằm trong chính subtree của đơn vị mà Kỳ giới hạn.
    if (targetOrgUnitId == null && userScope.type === 'ORG_UNIT' && roundScope.type === 'ORG_UNIT') {
        return orgUnitSubtreeIds(allOrgUnits, roundScope.id).includes(Number(userScope.id));
    }
    return true;
}

// Đọc + validate scopeType/scopeId từ body khi Admin tạo Kỳ mua/Kỳ ngân sách.
// Không truyền (hoặc để trống) -> Kỳ không gán phạm vi, hoạt động như trước
// (bất kỳ ai có quyền Admin cũng thao tác được, không có tài khoản tự phục vụ
// nào khớp phạm vi cả vì phạm vi = null).
async function resolveRoundScope(body) {
    const scopeTypeRaw = body && body.scopeType ? String(body.scopeType).trim().toUpperCase() : '';
    if (!scopeTypeRaw) return { scopeType: null, scopeId: null };
    if (!['COMPANY', 'ORG_UNIT'].includes(scopeTypeRaw)) return { error: 'Phạm vi không hợp lệ.' };
    const scopeId = Number(body.scopeId);
    if (!scopeId) return { error: 'Vui lòng chọn công ty/đơn vị cho phạm vi.' };
    if (scopeTypeRaw === 'COMPANY') {
        const [rows] = await pool.query('SELECT id FROM lic_companies WHERE id = ?', [scopeId]);
        if (!rows[0]) return { error: 'Công ty được chọn cho phạm vi không tồn tại.' };
    } else {
        const [rows] = await pool.query('SELECT id FROM lic_org_units WHERE id = ?', [scopeId]);
        if (!rows[0]) return { error: 'Đơn vị được chọn cho phạm vi không tồn tại.' };
    }
    return { scopeType: scopeTypeRaw, scopeId };
}

// Chuẩn hóa + kiểm tra 1 hạng mục ngân sách (dùng chung cho tạo Kỳ ngân sách
// kèm items[] và thêm hạng mục lẻ) — itemType/capexOpex BẮT BUỘC chọn, không
// suy đoán mặc định; SOFTWARE cần softwareId hợp lệ trong lic_software_catalog,
// HARDWARE/SERVICE/OTHER cần catalogItemId hợp lệ trong lic_budget_item_catalog
// (không còn cho nhập tên tự do — tránh dữ liệu rác/trùng lặp không đồng nhất).
// Chỉ kiểm tra định dạng số ở đây; việc catalogItemId có TỒN TẠI, ĐÚNG LOẠI và
// ĐANG ACTIVE hay không do nơi gọi tự truy vấn (khác nhau giữa tạo hàng loạt
// và thêm lẻ 1 dòng nên không tiện gộp DB query vào hàm thuần này).
function normalizeBudgetItem(raw, label) {
    const itemType = String((raw && raw.itemType) || '').trim().toUpperCase();
    if (!['SOFTWARE', 'HARDWARE', 'SERVICE', 'OTHER'].includes(itemType)) return { error: `${label}: vui lòng chọn Loại hạng mục.` };
    const capexOpex = String((raw && raw.capexOpex) || '').trim().toUpperCase();
    if (!['CAPEX', 'OPEX'].includes(capexOpex)) return { error: `${label}: vui lòng chọn CAPEX hoặc OPEX.` };
    const unitPrice = Number(raw && raw.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) return { error: `${label}: Đơn giá không hợp lệ.` };
    const descriptionRaw = String((raw && raw.description) || '').trim();
    if (descriptionRaw.length > 500) return { error: `${label}: Mô tả quá dài (tối đa 500 ký tự).` };
    const description = descriptionRaw || null;
    if (itemType === 'SOFTWARE') {
        const softwareId = Number(raw && raw.softwareId);
        if (!softwareId) return { error: `${label}: vui lòng chọn Phần mềm.` };
        return { itemType, capexOpex, unitPrice, softwareId, catalogItemId: null, description };
    }
    const catalogItemId = Number(raw && raw.catalogItemId);
    if (!catalogItemId) return { error: `${label}: vui lòng chọn hạng mục trong danh mục.` };
    return { itemType, capexOpex, unitPrice, softwareId: null, catalogItemId, description };
}

app.get('/api/license/bootstrap', requireAuth, requireLicenseViewOrAdmin, async (req, res) => {
    try {
        const [companies] = await pool.query('SELECT * FROM lic_companies ORDER BY name');
        const [orgUnits] = await pool.query('SELECT * FROM lic_org_units ORDER BY sort_order, name');
        // (Trạng thái AD) LEFT JOIN để biết nhân viên nào khớp Mã NV với 1 tài
        // khoản AD (ad.active NULL = không khớp, xem mapEmployee).
        const [employees] = await pool.query(`
            SELECT e.*, ad.active AS ad_active, ad.email AS ad_email
            FROM lic_employees e
            LEFT JOIN ad_accounts ad ON LOWER(TRIM(e.employee_code)) = LOWER(ad.username)
            ORDER BY e.full_name
        `);
        const [software] = await pool.query('SELECT * FROM lic_software_catalog ORDER BY name');
        const [batches] = await pool.query('SELECT * FROM lic_license_batches ORDER BY id DESC');
        const [codes] = await pool.query('SELECT * FROM lic_license_codes ORDER BY code');
        const [codeAssignments] = await pool.query('SELECT * FROM lic_license_code_assignments ORDER BY id');
        const [rounds] = await pool.query('SELECT * FROM lic_purchase_rounds ORDER BY id DESC');
        const [roundItems] = await pool.query('SELECT * FROM lic_purchase_round_items ORDER BY id');
        const [registrations] = await pool.query('SELECT * FROM lic_purchase_registrations ORDER BY id DESC');
        const [budgetRounds] = await pool.query('SELECT * FROM lic_budget_rounds ORDER BY id DESC');
        const [budgetRoundItems] = await pool.query('SELECT * FROM lic_budget_round_items ORDER BY id');
        const [budgetRegistrations] = await pool.query('SELECT * FROM lic_budget_registrations ORDER BY id DESC');
        const [budgetActuals] = await pool.query('SELECT * FROM lic_budget_actuals ORDER BY purchase_date DESC, id DESC');
        const [budgetItemCatalog] = await pool.query('SELECT * FROM lic_budget_item_catalog ORDER BY item_type, name');
        const [adAccounts] = await pool.query('SELECT * FROM ad_accounts ORDER BY username');
        const adLastSyncAt = await getAdLastSyncAt();
        const [bulkAllocRequests] = await pool.query('SELECT * FROM lic_bulk_allocation_requests ORDER BY id DESC');
        const [bulkAllocItems] = await pool.query('SELECT * FROM lic_bulk_allocation_items ORDER BY id');
        const licenseControlConfig = await getLicenseControlConfig();
        const licenseControlRunState = await getLicenseControlRunState();
        res.json({
            companies: companies.map(mapCompany),
            orgUnits: orgUnits.map(mapOrgUnit),
            employees: employees.map(mapEmployee),
            softwareCatalog: software.map(mapSoftware),
            licenseBatches: batches.map(mapBatch),
            licenseCodes: codes.map(mapCode),
            licenseCodeAssignments: codeAssignments.map(mapCodeAssignment),
            purchaseRounds: rounds.map(mapRound),
            purchaseRoundItems: roundItems.map(mapRoundItem),
            purchaseRegistrations: registrations.map(mapRegistration),
            budgetRounds: budgetRounds.map(mapBudgetRound),
            budgetRoundItems: budgetRoundItems.map(mapBudgetRoundItem),
            budgetRegistrations: budgetRegistrations.map(mapBudgetRegistration),
            budgetActuals: budgetActuals.map(mapBudgetActual),
            budgetItemCatalog: budgetItemCatalog.map(mapBudgetItemCatalog),
            adAccounts: adAccounts.map(mapAdAccount),
            adLastSyncAt: adLastSyncAt || null,
            bulkAllocationRequests: bulkAllocRequests.map(mapBulkAllocationRequest),
            bulkAllocationItems: bulkAllocItems.map(mapBulkAllocationItem),
            licenseControlConfig,
            licenseControlRunState
        });
    } catch (err) {
        console.error('❌ Lỗi tải dữ liệu module Bản quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Cổng tự phục vụ (Ngân sách + Kỳ mua) cho tài khoản có phạm vi công
// ty/đơn vị — CHỈ trả về đúng phần dữ liệu nằm trong phạm vi của user, không
// lộ công ty/đơn vị khác. Khác hẳn /api/license/bootstrap (dành cho Admin,
// trả về toàn bộ dữ liệu module). Yêu cầu user phải có phạm vi hợp lệ (không
// cần quyền Admin) — tài khoản chỉ dùng module Tài liệu bị từ chối ở đây.
app.get('/api/license/portal/bootstrap', requireAuth, async (req, res) => {
    try {
        const userScope = getUserLicenseScope(req.user);
        if (!userScope) return res.status(403).json({ error: 'Tài khoản này chưa được cấp phạm vi tự phục vụ Bản quyền.' });

        const [allOrgUnits] = await pool.query('SELECT * FROM lic_org_units ORDER BY sort_order, name');
        const [allCompanies] = await pool.query('SELECT * FROM lic_companies ORDER BY name');

        let reachableOrgUnitIds, reachableCompanyIds;
        if (userScope.type === 'COMPANY') {
            reachableOrgUnitIds = allOrgUnits.filter(u => u.company_id === userScope.id).map(u => u.id);
            reachableCompanyIds = [userScope.id];
        } else {
            reachableOrgUnitIds = orgUnitSubtreeIds(allOrgUnits, userScope.id);
            const scopeUnit = allOrgUnits.find(u => u.id === userScope.id);
            reachableCompanyIds = scopeUnit ? [scopeUnit.company_id] : [];
        }
        const reachableOrgUnitSet = new Set(reachableOrgUnitIds);
        const reachableCompanySet = new Set(reachableCompanyIds);

        const [software] = await pool.query('SELECT * FROM lic_software_catalog ORDER BY name');

        const [allBudgetRounds] = await pool.query('SELECT * FROM lic_budget_rounds ORDER BY id DESC');
        const visibleBudgetRounds = allBudgetRounds.filter(r => {
            if (!r.scope_type) return false;
            const roundScope = { type: r.scope_type, id: r.scope_id };
            return userScope.type === 'COMPANY'
                ? scopeContainsTarget(roundScope, allOrgUnits, userScope.id, null)
                : scopeContainsTarget(roundScope, allOrgUnits, null, userScope.id);
        });
        const visibleBudgetRoundIds = new Set(visibleBudgetRounds.map(r => r.id));
        const [allBudgetRoundItems] = await pool.query('SELECT * FROM lic_budget_round_items ORDER BY id');
        const visibleBudgetRoundItems = allBudgetRoundItems.filter(i => visibleBudgetRoundIds.has(i.round_id));
        const [allBudgetRegistrations] = await pool.query('SELECT * FROM lic_budget_registrations ORDER BY id DESC');
        const visibleBudgetRegistrations = allBudgetRegistrations.filter(r => reachableOrgUnitSet.has(r.org_unit_id));

        const [allPurchaseRounds] = await pool.query('SELECT * FROM lic_purchase_rounds ORDER BY id DESC');
        const visiblePurchaseRounds = allPurchaseRounds.filter(r => {
            if (!r.scope_type) return false;
            const roundScope = { type: r.scope_type, id: r.scope_id };
            return userScope.type === 'COMPANY'
                ? scopeContainsTarget(roundScope, allOrgUnits, userScope.id, null)
                : scopeContainsTarget(roundScope, allOrgUnits, null, userScope.id);
        });
        const visiblePurchaseRoundIds = new Set(visiblePurchaseRounds.map(r => r.id));
        const [allPurchaseRoundItems] = await pool.query('SELECT * FROM lic_purchase_round_items ORDER BY id');
        const visiblePurchaseRoundItems = allPurchaseRoundItems.filter(i => visiblePurchaseRoundIds.has(i.round_id));
        const [allPurchaseRegistrations] = await pool.query('SELECT * FROM lic_purchase_registrations ORDER BY id DESC');
        const visiblePurchaseRegistrations = allPurchaseRegistrations.filter(r => reachableCompanySet.has(r.company_id));

        // Chỉ trả về SỐ LƯỢNG mã đang có theo công ty+phần mềm (không trả mã
        // thật) — để Cổng tự phục vụ hiện cột "Đang dùng" khi đăng ký, giống
        // phía Admin, mà không lộ danh sách mã license thật ra ngoài.
        let licenseUsage = [];
        if (reachableCompanyIds.length > 0) {
            const [usageRows] = await pool.query(
                `SELECT company_id, software_id, COUNT(*) AS cnt FROM lic_license_codes
                 WHERE company_id IN (${reachableCompanyIds.map(() => '?').join(',')})
                 GROUP BY company_id, software_id`,
                reachableCompanyIds
            );
            licenseUsage = usageRows.map(r => ({ companyId: r.company_id, softwareId: r.software_id, count: Number(r.cnt) }));
        }

        const scopeLabel = userScope.type === 'COMPANY'
            ? (allCompanies.find(c => c.id === userScope.id)?.name || '—')
            : (allOrgUnits.find(u => u.id === userScope.id)?.name || '—');

        const [budgetItemCatalog] = await pool.query('SELECT * FROM lic_budget_item_catalog ORDER BY item_type, name');

        res.json({
            scope: { type: userScope.type, id: userScope.id, label: scopeLabel },
            companies: allCompanies.filter(c => reachableCompanySet.has(c.id)).map(mapCompany),
            orgUnits: allOrgUnits.filter(u => reachableOrgUnitSet.has(u.id)).map(mapOrgUnit),
            softwareCatalog: software.map(mapSoftware),
            purchaseRounds: visiblePurchaseRounds.map(mapRound),
            purchaseRoundItems: visiblePurchaseRoundItems.map(mapRoundItem),
            purchaseRegistrations: visiblePurchaseRegistrations.map(mapRegistration),
            budgetRounds: visibleBudgetRounds.map(mapBudgetRound),
            budgetRoundItems: visibleBudgetRoundItems.map(mapBudgetRoundItem),
            budgetRegistrations: visibleBudgetRegistrations.map(mapBudgetRegistration),
            budgetItemCatalog: budgetItemCatalog.map(mapBudgetItemCatalog),
            licenseUsage
        });
    } catch (err) {
        console.error('❌ Lỗi tải dữ liệu Cổng tự phục vụ Bản quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Module Báo cáo — tổng hợp số liệu cho 2 phân hệ nghiệp vụ (Tài liệu,
// Bản quyền). Chỉ đọc, không có tham số lọc phức tạp ở bản đầu tiên này.
app.get('/api/reports/docs', requireAuth, requireLicenseOrBudgetOrAdmin, async (req, res) => {
    try {
        const [allRows] = await pool.query('SELECT dept, status, created_at, history, doc_group_id, version_no FROM docs WHERE deleted_at IS NULL');
        // Tài liệu hỗ trợ nhiều phiên bản cùng doc_group_id (nộp lại/tạo version
        // mới không xóa/đổi trạng thái bản cũ) — trước đây tổng hợp báo cáo trên
        // TOÀN BỘ các dòng, đếm trùng nhiều lần cho cùng 1 tài liệu có nhiều
        // version. Chỉ giữ đúng 1 dòng (bản mới nhất) cho mỗi doc_group_id.
        const latestByGroup = new Map();
        for (const d of allRows) {
            const key = d.doc_group_id;
            const existing = latestByGroup.get(key);
            if (!existing || (d.version_no || 0) > (existing.version_no || 0)) latestByGroup.set(key, d);
        }
        const rows = [...latestByGroup.values()];
        const totals = { total: rows.length, pending: 0, approved: 0, rejected: 0 };
        const byDeptMap = new Map();
        // Thời gian "nằm ở bước X" = khoảng cách từ mốc trước đó (ngày tạo hoặc
        // lượt duyệt trước) đến lúc bước X được xử lý — ước lượng bước nào đang
        // là điểm nghẽn trong quy trình duyệt.
        const stepDurations = new Map();
        rows.forEach(d => {
            if (d.status === 'PENDING') totals.pending++;
            else if (d.status === 'APPROVED') totals.approved++;
            else if (d.status === 'REJECTED') totals.rejected++;
            const deptKey = d.dept || 'Chưa phân loại';
            byDeptMap.set(deptKey, (byDeptMap.get(deptKey) || 0) + 1);
            let history = d.history;
            if (typeof history === 'string') { try { history = JSON.parse(history); } catch { history = []; } }
            if (Array.isArray(history) && history.length > 0) {
                let prevTime = new Date(d.created_at);
                for (const h of history) {
                    const at = new Date(h.at);
                    if (isNaN(prevTime.getTime()) || isNaN(at.getTime())) { prevTime = at; continue; }
                    const days = (at - prevTime) / 86400000;
                    if (days >= 0 && Number.isInteger(h.stepOrder)) {
                        if (!stepDurations.has(h.stepOrder)) stepDurations.set(h.stepOrder, []);
                        stepDurations.get(h.stepOrder).push(days);
                    }
                    prevTime = at;
                }
            }
        });
        const byDept = [...byDeptMap.entries()].map(([dept, count]) => ({ dept, count })).sort((a, b) => b.count - a.count);
        const avgDaysByStep = [...stepDurations.entries()]
            .map(([stepOrder, arr]) => ({ stepOrder, avgDays: Math.round((arr.reduce((s, x) => s + x, 0) / arr.length) * 10) / 10 }))
            .sort((a, b) => a.stepOrder - b.stepOrder);
        res.json({ totals, byDept, avgDaysByStep });
    } catch (err) {
        console.error('❌ Lỗi tải báo cáo tài liệu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Trước đây chỉ Admin xem được báo cáo này — trong khi Người quản lý License
// và Người quản lý Ngân sách (đã có toàn quyền tạo/duyệt dữ liệu License/
// Ngân sách qua requireLicenseOrAdmin/requireBudgetOrAdmin ở các route khác)
// lại không xem được chính báo cáo tổng hợp của module mình phụ trách, phải
// nhờ Admin xem hộ.
function requireLicenseOrBudgetOrAdmin(req, res, next) {
    const perms = req.user && req.user.perms;
    if (!perms || (!perms.admin && !perms.licenseManager && !perms.budgetManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý License hoặc Người quản lý Ngân sách.' });
    }
    next();
}

// (Quyền Chỉ xem) Bản ĐỌC của middleware trên — thêm licenseViewer/budgetViewer
// và licenseApprover/budgetApprover (người duyệt cũng cần xem báo cáo tổng hợp).
function requireLicenseOrBudgetViewOrAdmin(req, res, next) {
    const perms = req.user && req.user.perms;
    if (!perms || (!perms.admin && !perms.licenseManager && !perms.budgetManager && !perms.licenseViewer && !perms.budgetViewer && !perms.licenseApprover && !perms.budgetApprover)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý/Người xem License hoặc Người quản lý/Người xem Ngân sách.' });
    }
    next();
}
app.get('/api/reports/license', requireAuth, requireLicenseOrBudgetViewOrAdmin, async (req, res) => {
    try {
        // (RPT-04) companyId lọc theo 1 công ty cụ thể — trước đây tham số này
        // hoàn toàn bị bỏ qua (không có nơi nào đọc req.query.companyId), báo
        // cáo luôn trả số liệu TOÀN HỆ THỐNG dù client có lọc hay không.
        const companyIdFilter = req.query.companyId ? Number(req.query.companyId) : null;
        const [[{ totalCodes }]] = await pool.query(
            companyIdFilter ? 'SELECT COUNT(*) AS totalCodes FROM lic_license_codes WHERE company_id = ?' : 'SELECT COUNT(*) AS totalCodes FROM lic_license_codes',
            companyIdFilter ? [companyIdFilter] : []
        );
        const [[{ assignedCodes }]] = await pool.query(
            companyIdFilter
                ? 'SELECT COUNT(DISTINCT a.code_id) AS assignedCodes FROM lic_license_code_assignments a JOIN lic_license_codes c ON c.id = a.code_id WHERE c.company_id = ?'
                : 'SELECT COUNT(DISTINCT code_id) AS assignedCodes FROM lic_license_code_assignments',
            companyIdFilter ? [companyIdFilter] : []
        );
        const today = new Date().toISOString().slice(0, 10);
        const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
        const [[expiryCounts]] = await pool.query(
            `SELECT
               SUM(expiry_date IS NULL) AS perpetualCnt,
               SUM(expiry_date IS NOT NULL AND expiry_date < ?) AS expiredCnt,
               SUM(expiry_date IS NOT NULL AND expiry_date >= ? AND expiry_date <= ?) AS expiringSoonCnt,
               SUM(expiry_date IS NOT NULL AND expiry_date > ?) AS validCnt
             FROM lic_license_codes${companyIdFilter ? ' WHERE company_id = ?' : ''}`,
            companyIdFilter ? [today, today, in30, in30, companyIdFilter] : [today, today, in30, in30]
        );
        const [byCompanyRows] = await pool.query(
            `SELECT co.name AS companyName, COUNT(*) AS cnt
             FROM lic_license_codes c JOIN lic_companies co ON co.id = c.company_id
             ${companyIdFilter ? 'WHERE co.id = ?' : ''}
             GROUP BY co.id, co.name ORDER BY cnt DESC LIMIT 6`,
            companyIdFilter ? [companyIdFilter] : []
        );
        const [latestRoundRows] = await pool.query('SELECT id, name FROM lic_budget_rounds ORDER BY id DESC LIMIT 1');
        let budgetVsUsage = [];
        if (latestRoundRows[0]) {
            // Chỉ tính dự trù ĐÃ DUYỆT — trước đây không lọc status, cộng cả
            // PENDING/REJECTED vào cột "Dự trù mới", sai lệch so với 2 khối tổng
            // hợp khác cùng endpoint (budgetItemComparison, budgetCapexOpexSummary)
            // vốn đều chỉ tính APPROVED.
            const [regRows] = await pool.query(
                `SELECT r.current_quantity, r.requested_quantity, u.name AS unitName, COALESCE(sw.name, bi.item_name) AS softwareName
                 FROM lic_budget_registrations r
                 JOIN lic_org_units u ON u.id = r.org_unit_id
                 JOIN lic_budget_round_items bi ON bi.id = r.round_item_id
                 LEFT JOIN lic_software_catalog sw ON sw.id = bi.software_id
                 WHERE r.round_id = ? AND r.status = 'APPROVED' ${companyIdFilter ? 'AND u.company_id = ?' : ''} ORDER BY r.id`,
                companyIdFilter ? [latestRoundRows[0].id, companyIdFilter] : [latestRoundRows[0].id]
            );
            budgetVsUsage = regRows.map(r => ({ unitName: r.unitName, softwareName: r.softwareName, currentQuantity: r.current_quantity, requestedQuantity: r.requested_quantity }));
        }
        // So sánh Kế hoạch (dự trù đã duyệt) vs Thực tế (sổ mua thực tế) theo
        // từng hạng mục ngân sách có ít nhất 1 trong 2 số liệu > 0, gộp lại theo
        // CAPEX/OPEX ở tầng JS bên dưới. Khi có companyIdFilter, cả 2 vế Kế
        // hoạch (qua org_unit.company_id của dự trù) và Thực tế (qua company_id
        // trực tiếp trên sổ mua thực tế) đều chỉ tính riêng công ty đó.
        const [budgetItemComparisonRows] = await pool.query(
            `SELECT bi.id AS itemId, bi.item_type AS itemType, bi.capex_opex AS capexOpex, br.name AS roundName,
                    COALESCE(sw.name, bi.item_name) AS itemLabel,
                    COALESCE(planned.total, 0) AS planned, COALESCE(actual.total, 0) AS actual
             FROM lic_budget_round_items bi
             JOIN lic_budget_rounds br ON br.id = bi.round_id
             LEFT JOIN lic_software_catalog sw ON sw.id = bi.software_id
             LEFT JOIN (
               SELECT r.round_item_id, SUM(r.total_amount) AS total
               FROM lic_budget_registrations r JOIN lic_org_units u ON u.id = r.org_unit_id
               WHERE r.status = 'APPROVED' ${companyIdFilter ? 'AND u.company_id = ?' : ''}
               GROUP BY r.round_item_id
             ) planned ON planned.round_item_id = bi.id
             LEFT JOIN (
               SELECT round_item_id, SUM(amount) AS total FROM lic_budget_actuals
               ${companyIdFilter ? 'WHERE company_id = ?' : ''}
               GROUP BY round_item_id
             ) actual ON actual.round_item_id = bi.id
             WHERE COALESCE(planned.total, 0) > 0 OR COALESCE(actual.total, 0) > 0
             ORDER BY br.id DESC, bi.id`,
            companyIdFilter ? [companyIdFilter, companyIdFilter] : []
        );
        const budgetItemComparison = budgetItemComparisonRows.map(r => ({ itemId: r.itemId, itemType: r.itemType, capexOpex: r.capexOpex, roundName: r.roundName, itemLabel: r.itemLabel, planned: Number(r.planned) || 0, actual: Number(r.actual) || 0 }));
        const budgetCapexOpexSummary = ['CAPEX', 'OPEX'].map(kind => {
            const rows = budgetItemComparison.filter(r => r.capexOpex === kind);
            return { capexOpex: kind, planned: rows.reduce((s, r) => s + r.planned, 0), actual: rows.reduce((s, r) => s + r.actual, 0) };
        });
        // Theo dõi ngân sách theo Công ty — "Kế hoạch" suy ra qua đơn vị trực
        // thuộc (org_unit.company_id) của dự trù đã duyệt; "Thực tế" lấy trực
        // tiếp từ company_id (tùy chọn) trên sổ mua thực tế — dòng nào không gán
        // công ty cụ thể (mua chung) gộp vào nhóm "Chưa phân bổ" riêng.
        const [plannedByCompanyRows] = await pool.query(
            `SELECT co.id AS companyId, co.name AS companyName, SUM(r.total_amount) AS total
             FROM lic_budget_registrations r
             JOIN lic_org_units u ON u.id = r.org_unit_id
             JOIN lic_companies co ON co.id = u.company_id
             WHERE r.status = 'APPROVED' ${companyIdFilter ? 'AND co.id = ?' : ''}
             GROUP BY co.id, co.name`,
            companyIdFilter ? [companyIdFilter] : []
        );
        const [actualByCompanyRows] = await pool.query(
            `SELECT company_id AS companyId, SUM(amount) AS total FROM lic_budget_actuals ${companyIdFilter ? 'WHERE company_id = ?' : ''} GROUP BY company_id`,
            companyIdFilter ? [companyIdFilter] : []
        );
        const companyNameMap = new Map(plannedByCompanyRows.map(r => [r.companyId, r.companyName]));
        const unnamedCompanyIds = actualByCompanyRows.filter(r => r.companyId != null && !companyNameMap.has(r.companyId)).map(r => r.companyId);
        if (unnamedCompanyIds.length > 0) {
            const [extraCompanyRows] = await pool.query(`SELECT id, name FROM lic_companies WHERE id IN (${unnamedCompanyIds.map(() => '?').join(',')})`, unnamedCompanyIds);
            extraCompanyRows.forEach(c => companyNameMap.set(c.id, c.name));
        }
        const budgetByCompanyMap = new Map();
        plannedByCompanyRows.forEach(r => budgetByCompanyMap.set(r.companyId, { companyId: r.companyId, companyName: r.companyName, planned: Number(r.total) || 0, actual: 0 }));
        actualByCompanyRows.forEach(r => {
            const key = r.companyId;
            if (!budgetByCompanyMap.has(key)) {
                budgetByCompanyMap.set(key, { companyId: key, companyName: key === null ? 'Chưa phân bổ' : (companyNameMap.get(key) || `#${key}`), planned: 0, actual: 0 });
            }
            budgetByCompanyMap.get(key).actual = Number(r.total) || 0;
        });
        const budgetByCompany = Array.from(budgetByCompanyMap.values()).sort((a, b) => (b.planned + b.actual) - (a.planned + a.actual));
        const [spendRows] = await pool.query(
            `SELECT ro.id AS roundId, ro.name AS roundName, SUM(reg.total_amount) AS total
             FROM lic_purchase_registrations reg JOIN lic_purchase_rounds ro ON ro.id = reg.round_id
             WHERE reg.status IN ('APPROVED', 'ISSUED') ${companyIdFilter ? 'AND reg.company_id = ?' : ''}
             GROUP BY ro.id, ro.name ORDER BY ro.id DESC LIMIT 6`,
            companyIdFilter ? [companyIdFilter] : []
        );
        const [controlRows] = await pool.query(
            `SELECT COUNT(DISTINCT e.id) AS cnt
             FROM ad_accounts a
             JOIN lic_employees e ON LOWER(e.email) = LOWER(a.email)
             JOIN lic_license_code_assignments asg ON asg.employee_id = e.id
             WHERE a.active = 0 AND a.email IS NOT NULL AND a.email != '' ${companyIdFilter ? 'AND e.company_id = ?' : ''}`,
            companyIdFilter ? [companyIdFilter] : []
        );
        res.json({
            totals: {
                totalCodes,
                assignedCodes,
                freeCodes: totalCodes - assignedCodes,
                expiringSoon: Number(expiryCounts.expiringSoonCnt) || 0
            },
            byCompany: byCompanyRows.map(r => ({ companyName: r.companyName, count: r.cnt })),
            expiryBreakdown: [
                { label: 'Còn hạn', count: Number(expiryCounts.validCnt) || 0 },
                { label: 'Sắp hết hạn (≤30 ngày)', count: Number(expiryCounts.expiringSoonCnt) || 0 },
                { label: 'Đã hết hạn', count: Number(expiryCounts.expiredCnt) || 0 },
                { label: 'Vĩnh viễn', count: Number(expiryCounts.perpetualCnt) || 0 }
            ],
            budgetVsUsage,
            spendByRound: spendRows.reverse().map(r => ({ roundName: r.roundName, total: Number(r.total) || 0 })),
            budgetItemComparison,
            budgetCapexOpexSummary,
            budgetByCompany,
            controlAlertCount: controlRows[0].cnt
        });
    } catch (err) {
        console.error('❌ Lỗi tải báo cáo bản quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/ad/sync', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const ldapConfig = await getLdapConfig();
        if (!ldapConfig || !ldapConfig.adSyncEnabled) {
            return res.status(400).json({ error: 'Chưa bật đồng bộ tài khoản AD trong cấu hình LDAP (mục Quản trị).' });
        }
        const result = await ldapSyncAccounts();
        await setAdLastSyncAt();
        await writeAuditLog({ module: 'LICENSE', actionType: 'AD_SYNC', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'Đồng bộ AD', description: `Đồng bộ tài khoản AD: ${result.created} mới, ${result.updated} cập nhật (tổng ${result.total}).` });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('❌ Lỗi đồng bộ AD:', err.message);
        res.status(500).json({ error: 'Không thể kết nối hoặc đồng bộ với máy chủ AD — kiểm tra lại cấu hình LDAP.' });
    }
});

// --- Công ty ---
app.post('/api/license/companies', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        const code = String((req.body && req.body.code) || '').trim().toUpperCase();
        if (!name) return res.status(400).json({ error: 'Tên công ty không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên công ty quá dài (tối đa 255 ký tự).' });
        if (!validCode(code, 20)) return res.status(400).json({ error: 'Mã công ty không hợp lệ (chỉ chữ/số không dấu, tối đa 20 ký tự).' });
        const companyType = parseCompanyType(req.body && req.body.companyType);
        if (!companyType) return res.status(400).json({ error: 'Loại công ty không hợp lệ.' });
        const [result] = await pool.query('INSERT INTO lic_companies (name, code, active, company_type) VALUES (?, ?, TRUE, ?)', [name, code, companyType]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_COMPANY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm công ty [${name}] (mã ${code}, loại ${companyType}) vào module Bản quyền.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên công ty đã tồn tại.' });
        console.error('❌ Lỗi thêm công ty:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/companies/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        const code = String((req.body && req.body.code) || '').trim().toUpperCase();
        if (!name) return res.status(400).json({ error: 'Tên công ty không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên công ty quá dài (tối đa 255 ký tự).' });
        if (!validCode(code, 20)) return res.status(400).json({ error: 'Mã công ty không hợp lệ (chỉ chữ/số không dấu, tối đa 20 ký tự).' });
        const companyType = parseCompanyType(req.body && req.body.companyType);
        if (!companyType) return res.status(400).json({ error: 'Loại công ty không hợp lệ.' });
        const [result] = await pool.query('UPDATE lic_companies SET name = ?, code = ?, company_type = ? WHERE id = ?', [name, code, companyType, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy công ty.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_COMPANY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật công ty [${name}] (mã ${code}, loại ${companyType}).` });
        res.json({ success: true });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên công ty đã tồn tại.' });
        console.error('❌ Lỗi cập nhật công ty:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/companies/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM lic_companies WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy công ty.' });
        const [units] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_org_units WHERE company_id = ?', [id]);
        if (units[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — công ty vẫn còn đơn vị trực thuộc. Hãy xóa hết đơn vị con trước.' });
        // Công ty có thể đã được phát hành license / đăng ký mua trước khi có
        // đơn vị tổ chức nào — kiểm tra thêm để không để lại dữ liệu mồ côi
        // tham chiếu company_id không còn tồn tại (giống logic xóa phần mềm).
        const [batches] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_license_batches WHERE company_id = ?', [id]);
        if (batches[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — công ty này đã có lô license được phát hành.' });
        const [regs] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_purchase_registrations WHERE company_id = ?', [id]);
        if (regs[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — công ty này đã có đăng ký mua bản quyền.' });
        await pool.query('DELETE FROM lic_companies WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_COMPANY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa công ty [${rows[0].name}] khỏi module Bản quyền.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa công ty:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// (Nhân viên trực thuộc công ty, chưa/không chia đơn vị con) Một số công ty
// chưa có cây tổ chức chi tiết — cho phép thêm/nhập nhân viên trực tiếp vào
// công ty mà KHÔNG gán đơn vị nào (org_unit_id = NULL thật sự, xem schema.sql
// — trước đây tự tạo 1 đơn vị "ảo" tên "Chưa phân đơn vị" để né đổi schema,
// nhưng đơn vị ảo đó lại lẫn vào danh sách Đơn vị tổ chức thật gây rối mắt,
// nên đổi hẳn sang NULL, hiển thị trống trên giao diện).

// --- Đơn vị tổ chức (cây N cấp) ---
app.post('/api/license/org-units', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const companyId = Number(req.body && req.body.companyId);
        const parentId = req.body && req.body.parentId ? Number(req.body.parentId) : null;
        const name = String((req.body && req.body.name) || '').trim();
        const level = String((req.body && req.body.level) || '').trim();
        if (!companyId) return res.status(400).json({ error: 'Thiếu công ty.' });
        if (!name) return res.status(400).json({ error: 'Tên đơn vị không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên đơn vị quá dài (tối đa 255 ký tự).' });
        if (!level) return res.status(400).json({ error: 'Vui lòng nhập Cấp cho đơn vị.' });
        if (level.length > 50) return res.status(400).json({ error: 'Cấp đơn vị quá dài (tối đa 50 ký tự).' });
        const [companyRows] = await pool.query('SELECT id FROM lic_companies WHERE id = ?', [companyId]);
        if (!companyRows[0]) return res.status(400).json({ error: 'Công ty không tồn tại.' });
        if (parentId) {
            const [parentRows] = await pool.query('SELECT id, company_id FROM lic_org_units WHERE id = ?', [parentId]);
            if (!parentRows[0]) return res.status(400).json({ error: 'Đơn vị cha không tồn tại.' });
            if (parentRows[0].company_id !== companyId) return res.status(400).json({ error: 'Đơn vị cha phải thuộc cùng công ty.' });
        }
        const [result] = await pool.query('INSERT INTO lic_org_units (company_id, parent_id, name, level_label, sort_order) VALUES (?, ?, ?, ?, 0)', [companyId, parentId, name, level]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_ORG_UNIT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm đơn vị [${name}] (${level}).` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi thêm đơn vị:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Không cho đổi công ty/đơn vị cha khi sửa — tránh vòng lặp cha-con và đảo
// lộn dữ liệu Phân bổ ở giai đoạn sau; muốn chuyển nhánh thì xóa/tạo lại.
app.put('/api/license/org-units/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        const level = String((req.body && req.body.level) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên đơn vị không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên đơn vị quá dài (tối đa 255 ký tự).' });
        if (!level) return res.status(400).json({ error: 'Vui lòng nhập Cấp cho đơn vị.' });
        if (level.length > 50) return res.status(400).json({ error: 'Cấp đơn vị quá dài (tối đa 50 ký tự).' });
        const [result] = await pool.query('UPDATE lic_org_units SET name = ?, level_label = ? WHERE id = ?', [name, level, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy đơn vị.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_ORG_UNIT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật đơn vị [${name}] (${level}).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi cập nhật đơn vị:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/org-units/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM lic_org_units WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đơn vị.' });
        const [children] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_org_units WHERE parent_id = ?', [id]);
        if (children[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — đơn vị này còn đơn vị con bên dưới.' });
        const [emps] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_employees WHERE org_unit_id = ?', [id]);
        if (emps[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — vẫn còn nhân viên thuộc đơn vị này.' });
        // Đơn vị có thể đã được dùng để lập dự trù ngân sách (module Ngân sách,
        // độc lập với nhân viên/mã license) — xóa thẳng sẽ để lại dòng dự trù
        // mồ côi, không còn tra được tên đơn vị trong bảng Ngân sách.
        const [budgetRegs] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_registrations WHERE org_unit_id = ?', [id]);
        if (budgetRegs[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — đơn vị này đã có dự trù ngân sách. Không thể xóa đơn vị đã có lịch sử dự trù.' });
        await pool.query('DELETE FROM lic_org_units WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_ORG_UNIT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa đơn vị [${rows[0].name}] khỏi module Bản quyền.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa đơn vị:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Nhân viên ---
app.post('/api/license/employees', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        let orgUnitId = Number(req.body && req.body.orgUnitId) || null;
        const companyIdInput = Number(req.body && req.body.companyId) || null;
        const fullName = String((req.body && req.body.fullName) || '').trim();
        const title = String((req.body && req.body.title) || '').trim();
        const employeeCode = String((req.body && req.body.employeeCode) || '').trim();
        const email = String((req.body && req.body.email) || '').trim();
        const emailLocked = !!(req.body && req.body.emailLocked);
        if (!orgUnitId && !companyIdInput) return res.status(400).json({ error: 'Vui lòng chọn Công ty hoặc Đơn vị.' });
        if (!fullName) return res.status(400).json({ error: 'Họ và tên không được để trống.' });
        if (fullName.length > 255) return res.status(400).json({ error: 'Họ và tên quá dài (tối đa 255 ký tự).' });
        if (title.length > 255) return res.status(400).json({ error: 'Chức danh quá dài (tối đa 255 ký tự).' });
        if (email.length > 255) return res.status(400).json({ error: 'Email quá dài (tối đa 255 ký tự).' });
        let companyId;
        if (orgUnitId) {
            const [unitRows] = await pool.query('SELECT id, company_id FROM lic_org_units WHERE id = ?', [orgUnitId]);
            if (!unitRows[0]) return res.status(400).json({ error: 'Đơn vị không tồn tại.' });
            companyId = unitRows[0].company_id;
        } else {
            // (Trực thuộc công ty, không chọn Đơn vị) org_unit_id lưu thẳng NULL.
            const [companyRows] = await pool.query('SELECT id FROM lic_companies WHERE id = ?', [companyIdInput]);
            if (!companyRows[0]) return res.status(400).json({ error: 'Công ty không tồn tại.' });
            companyId = companyIdInput;
        }
        // Import CSV (employees/import) coi (company_id, employee_code) là khóa
        // định danh để quyết định cập nhật hay tạo mới — nếu thêm tay 1 nhân
        // viên trùng mã với nhân viên đã có trong cùng công ty (khác dòng), lần
        // import CSV sau đó sẽ chỉ khớp được 1 trong 2 bản ghi, bản ghi còn lại
        // "mồ côi" khỏi mọi lần cập nhật CSV về sau. Chặn ngay từ khi thêm tay.
        // Dùng thẳng e.company_id (phi chuẩn hóa, không qua JOIN đơn vị) — nhân
        // viên không có đơn vị (org_unit_id NULL) vẫn phải được đối chiếu trùng mã.
        if (employeeCode) {
            const [dupRows] = await pool.query(
                'SELECT id FROM lic_employees WHERE company_id = ? AND employee_code = ?',
                [companyId, employeeCode]
            );
            if (dupRows.length > 0) return res.status(400).json({ error: `Mã nhân viên [${employeeCode}] đã tồn tại trong công ty này.` });
        }
        // (F9) company_id được lưu kèm (phi chuẩn hóa từ đơn vị) để CSDL có thể tự
        // chặn trùng mã bằng UNIQUE constraint thật (xem schema.sql) — lớp chặn
        // SELECT-rồi-INSERT phía trên vẫn giữ lại để báo lỗi rõ ràng ngay, ràng
        // buộc CSDL chỉ là lưới an toàn cuối cùng cho race condition.
        const [result] = await pool.query(
            'INSERT INTO lic_employees (org_unit_id, company_id, full_name, title, employee_code, email, email_locked, active) VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)',
            [orgUnitId, companyId, fullName, title || null, employeeCode || null, email || null, emailLocked ? 1 : 0]
        );
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_EMPLOYEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: fullName, description: `Thêm nhân viên [${fullName}] vào module Bản quyền.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: `Mã nhân viên [${req.body && req.body.employeeCode}] đã tồn tại trong công ty này.` });
        console.error('❌ Lỗi thêm nhân viên:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/employees/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        let orgUnitId = Number(req.body && req.body.orgUnitId) || null;
        const companyIdInput = Number(req.body && req.body.companyId) || null;
        const fullName = String((req.body && req.body.fullName) || '').trim();
        const title = String((req.body && req.body.title) || '').trim();
        const employeeCode = String((req.body && req.body.employeeCode) || '').trim();
        const email = String((req.body && req.body.email) || '').trim();
        const emailLocked = !!(req.body && req.body.emailLocked);
        if (!orgUnitId && !companyIdInput) return res.status(400).json({ error: 'Vui lòng chọn Công ty hoặc Đơn vị.' });
        if (!fullName) return res.status(400).json({ error: 'Họ và tên không được để trống.' });
        if (fullName.length > 255) return res.status(400).json({ error: 'Họ và tên quá dài (tối đa 255 ký tự).' });
        if (title.length > 255) return res.status(400).json({ error: 'Chức danh quá dài (tối đa 255 ký tự).' });
        if (email.length > 255) return res.status(400).json({ error: 'Email quá dài (tối đa 255 ký tự).' });
        let companyId;
        if (orgUnitId) {
            const [unitRows] = await pool.query('SELECT id, company_id FROM lic_org_units WHERE id = ?', [orgUnitId]);
            if (!unitRows[0]) return res.status(400).json({ error: 'Đơn vị không tồn tại.' });
            companyId = unitRows[0].company_id;
        } else {
            const [companyRows] = await pool.query('SELECT id FROM lic_companies WHERE id = ?', [companyIdInput]);
            if (!companyRows[0]) return res.status(400).json({ error: 'Công ty không tồn tại.' });
            companyId = companyIdInput;
        }
        if (employeeCode) {
            const [dupRows] = await pool.query(
                'SELECT id FROM lic_employees WHERE company_id = ? AND employee_code = ? AND id != ?',
                [companyId, employeeCode, id]
            );
            if (dupRows.length > 0) return res.status(400).json({ error: `Mã nhân viên [${employeeCode}] đã tồn tại trong công ty này.` });
        }
        const [result] = await pool.query(
            'UPDATE lic_employees SET org_unit_id = ?, company_id = ?, full_name = ?, title = ?, employee_code = ?, email = ?, email_locked = ? WHERE id = ?',
            [orgUnitId, companyId, fullName, title || null, employeeCode || null, email || null, emailLocked ? 1 : 0, id]
        );
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy nhân viên.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_EMPLOYEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: fullName, description: `Cập nhật nhân viên [${fullName}].` });
        res.json({ success: true });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: `Mã nhân viên [${req.body && req.body.employeeCode}] đã tồn tại trong công ty này.` });
        console.error('❌ Lỗi cập nhật nhân viên:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/employees/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT full_name FROM lic_employees WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy nhân viên.' });
        // Không có ràng buộc FK ở tầng CSDL — nếu xóa thẳng mà nhân viên vẫn còn
        // đang giữ license, dòng lic_license_code_assignments sẽ mồ côi: bảng
        // Phân bổ tự lọc bỏ (employee_id không tra được), nên Admin không còn
        // cách nào thấy/thu hồi nữa — mã đó coi như mất vĩnh viễn 1 slot.
        const [assignments] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_license_code_assignments WHERE employee_id = ?', [id]);
        if (assignments[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — nhân viên này vẫn đang giữ license. Hãy thu hồi hết license ở tab Phân bổ trước.' });
        await pool.query('DELETE FROM lic_employees WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_EMPLOYEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].full_name, description: `Xóa nhân viên [${rows[0].full_name}] khỏi module Bản quyền.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa nhân viên:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Xóa nhiều nhân viên cùng lúc (chọn nhiều ở tab Nhân viên). Giống hệt logic
// chặn của DELETE đơn lẻ ở trên (không xóa nếu còn đang giữ license) — nhưng
// áp dụng riêng cho từng dòng thay vì chặn cả lượt: dòng nào xóa được thì xóa
// ngay, dòng nào đang giữ license thì bỏ qua và báo lại rõ ràng, để Admin
// không phải tự dò lại từng người trong danh sách chọn.
app.post('/api/license/employees/bulk-delete', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const ids = Array.isArray(req.body && req.body.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isInteger))] : [];
        if (ids.length === 0) return res.status(400).json({ error: 'Vui lòng chọn ít nhất 1 nhân viên.' });

        const [rows] = await pool.query(`SELECT id, full_name FROM lic_employees WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
        const nameById = new Map(rows.map(r => [r.id, r.full_name]));

        const [assignRows] = await pool.query(
            `SELECT DISTINCT employee_id FROM lic_license_code_assignments WHERE employee_id IN (${ids.map(() => '?').join(',')})`,
            ids
        );
        const blockedSet = new Set(assignRows.map(r => r.employee_id));

        const toDelete = ids.filter(id => nameById.has(id) && !blockedSet.has(id));
        const skipped = ids
            .filter(id => blockedSet.has(id))
            .map(id => ({ id, fullName: nameById.get(id) || null, reason: 'Đang giữ license' }));
        const notFound = ids.filter(id => !nameById.has(id));

        if (toDelete.length > 0) {
            await pool.query(`DELETE FROM lic_employees WHERE id IN (${toDelete.map(() => '?').join(',')})`, toDelete);
        }
        const deletedNames = toDelete.map(id => nameById.get(id));
        await writeAuditLog({
            module: 'LICENSE', actionType: 'DELETE_EMPLOYEE_BULK', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip,
            targetObject: `${toDelete.length} nhân viên`,
            description: `Xóa hàng loạt ${toDelete.length} nhân viên khỏi module Bản quyền: ${deletedNames.join(', ') || '(không có)'}. Bỏ qua ${skipped.length} nhân viên đang giữ license.`
        });
        res.json({ success: true, deletedCount: toDelete.length, skipped, notFoundCount: notFound.length });
    } catch (err) {
        console.error('❌ Lỗi xóa hàng loạt nhân viên:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Bật/tắt hàng loạt cờ "Chặn đồng bộ Email từ AD" cho nhiều nhân viên cùng
// lúc — xem chú thích email_locked ở schema.sql và ldapSyncAccounts().
app.post('/api/license/employees/bulk-email-lock', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const ids = Array.isArray(req.body && req.body.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isInteger))] : [];
        const locked = !!(req.body && req.body.locked);
        if (ids.length === 0) return res.status(400).json({ error: 'Vui lòng chọn ít nhất 1 nhân viên.' });

        const [result] = await pool.query(
            `UPDATE lic_employees SET email_locked = ? WHERE id IN (${ids.map(() => '?').join(',')})`,
            [locked ? 1 : 0, ...ids]
        );
        await writeAuditLog({
            module: 'LICENSE', actionType: 'BULK_SET_EMAIL_LOCK', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip,
            targetObject: `${result.affectedRows} nhân viên`,
            description: `${locked ? 'Bật' : 'Tắt'} chặn đồng bộ Email từ AD cho ${result.affectedRows} nhân viên.`
        });
        res.json({ success: true, updatedCount: result.affectedRows });
    } catch (err) {
        console.error('❌ Lỗi cập nhật hàng loạt cờ chặn Email:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Danh mục phần mềm ---
app.post('/api/license/software', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        const code = String((req.body && req.body.code) || '').trim().toUpperCase();
        if (!name) return res.status(400).json({ error: 'Tên phần mềm không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên phần mềm quá dài (tối đa 255 ký tự).' });
        if (!validCode(code, 50)) return res.status(400).json({ error: 'Mã phần mềm không hợp lệ (chỉ chữ/số không dấu, tối đa 50 ký tự).' });
        const duration = parseDurationMonths(req.body && req.body.defaultDurationMonths);
        if (duration.error) return res.status(400).json({ error: duration.error });
        const maxAssignees = parseMaxAssignees(req.body && req.body.maxAssignees);
        if (maxAssignees.error) return res.status(400).json({ error: maxAssignees.error });
        const licenseType = parseLicenseType(req.body && req.body.licenseType);
        if (licenseType.error) return res.status(400).json({ error: licenseType.error });
        const allowCrossCompanyShare = !!(req.body && req.body.allowCrossCompanyShare);
        const [result] = await pool.query(
            'INSERT INTO lic_software_catalog (name, code, default_duration_months, max_assignees, allow_cross_company_share, license_type) VALUES (?, ?, ?, ?, ?, ?)',
            [name, code, duration.value, maxAssignees.value, allowCrossCompanyShare, licenseType.value]
        );
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_SOFTWARE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm phần mềm [${name}] (mã ${code}) vào danh mục${duration.value ? `, thời hạn mặc định ${duration.value} tháng` : ''}, tối đa ${maxAssignees.value} người/mã.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên phần mềm đã tồn tại.' });
        console.error('❌ Lỗi thêm phần mềm:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/software/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        const code = String((req.body && req.body.code) || '').trim().toUpperCase();
        if (!name) return res.status(400).json({ error: 'Tên phần mềm không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên phần mềm quá dài (tối đa 255 ký tự).' });
        if (!validCode(code, 50)) return res.status(400).json({ error: 'Mã phần mềm không hợp lệ (chỉ chữ/số không dấu, tối đa 50 ký tự).' });
        const duration = parseDurationMonths(req.body && req.body.defaultDurationMonths);
        if (duration.error) return res.status(400).json({ error: duration.error });
        const maxAssignees = parseMaxAssignees(req.body && req.body.maxAssignees);
        if (maxAssignees.error) return res.status(400).json({ error: maxAssignees.error });
        const licenseType = parseLicenseType(req.body && req.body.licenseType);
        if (licenseType.error) return res.status(400).json({ error: licenseType.error });
        const allowCrossCompanyShare = !!(req.body && req.body.allowCrossCompanyShare);
        const [result] = await pool.query(
            'UPDATE lic_software_catalog SET name = ?, code = ?, default_duration_months = ?, max_assignees = ?, allow_cross_company_share = ?, license_type = ? WHERE id = ?',
            [name, code, duration.value, maxAssignees.value, allowCrossCompanyShare, licenseType.value, id]
        );
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy phần mềm.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_SOFTWARE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật phần mềm [${name}] (mã ${code}).` });
        res.json({ success: true });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên phần mềm đã tồn tại.' });
        console.error('❌ Lỗi cập nhật phần mềm:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/software/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM lic_software_catalog WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy phần mềm.' });
        const [batches] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_license_batches WHERE software_id = ?', [id]);
        if (batches[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — phần mềm này đã có lô license được phát hành.' });
        // Phần mềm có thể đã được thêm vào Kỳ mua hoặc Kỳ ngân sách (dạng hạng
        // mục dự kiến) dù chưa từng phát hành mã thật nào — xóa thẳng sẽ để lại
        // hạng mục mồ côi trong 2 module đó (hiện "—" không tra được tên).
        const [purchaseItems] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_purchase_round_items WHERE software_id = ?', [id]);
        if (purchaseItems[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — phần mềm này đang là hạng mục trong một Kỳ mua bản quyền.' });
        const [budgetItems] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_round_items WHERE software_id = ?', [id]);
        if (budgetItems[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — phần mềm này đang là hạng mục trong một Kỳ ngân sách.' });
        await pool.query('DELETE FROM lic_software_catalog WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_SOFTWARE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa phần mềm [${rows[0].name}] khỏi danh mục.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa phần mềm:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Danh mục hạng mục Phần cứng/Dịch vụ/Khác (dùng để chọn khi thêm hạng
// mục vào Kỳ ngân sách, thay cho nhập tên tự do dễ ra dữ liệu rác) ---
app.post('/api/license/budget-item-catalog', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const itemType = String((req.body && req.body.itemType) || '').trim().toUpperCase();
        if (!['HARDWARE', 'SERVICE', 'OTHER'].includes(itemType)) return res.status(400).json({ error: 'Loại hạng mục không hợp lệ.' });
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên hạng mục không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên hạng mục quá dài (tối đa 255 ký tự).' });
        const unit = String((req.body && req.body.unit) || '').trim() || null;
        // Tag tùy chọn sang Danh mục hệ thống (Ngân sách) — chỉ để đối chiếu/báo
        // cáo, KHÔNG thay thế itemType (xem chú thích ở schema.sql).
        let systemCategoryCode = String((req.body && req.body.systemCategoryCode) || '').trim().toUpperCase() || null;
        if (systemCategoryCode) {
            const catalog = await getBudget2CategoryCatalog(true);
            if (!catalog.some(c => c.code === systemCategoryCode)) return res.status(400).json({ error: 'Danh mục hệ thống không hợp lệ.' });
        }
        const [result] = await pool.query('INSERT INTO lic_budget_item_catalog (item_type, name, unit, active, system_category_code) VALUES (?, ?, ?, 1, ?)', [itemType, name, unit, systemCategoryCode]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_BUDGET_ITEM_CATALOG', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm hạng mục [${name}] (${itemType}) vào danh mục ngân sách.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Hạng mục này đã có trong danh mục.' });
        console.error('❌ Lỗi thêm hạng mục danh mục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/budget-item-catalog/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên hạng mục không được để trống.' });
        if (name.length > 255) return res.status(400).json({ error: 'Tên hạng mục quá dài (tối đa 255 ký tự).' });
        const unit = String((req.body && req.body.unit) || '').trim() || null;
        const active = req.body && req.body.active !== undefined ? !!req.body.active : true;
        let systemCategoryCode = String((req.body && req.body.systemCategoryCode) || '').trim().toUpperCase() || null;
        if (systemCategoryCode) {
            const catalog = await getBudget2CategoryCatalog(true);
            if (!catalog.some(c => c.code === systemCategoryCode)) return res.status(400).json({ error: 'Danh mục hệ thống không hợp lệ.' });
        }
        const [result] = await pool.query('UPDATE lic_budget_item_catalog SET name = ?, unit = ?, active = ?, system_category_code = ? WHERE id = ?', [name, unit, active, systemCategoryCode, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy hạng mục.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_BUDGET_ITEM_CATALOG', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật hạng mục [${name}] trong danh mục ngân sách.` });
        res.json({ success: true });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Hạng mục này đã có trong danh mục.' });
        console.error('❌ Lỗi cập nhật hạng mục danh mục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/budget-item-catalog/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM lic_budget_item_catalog WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục.' });
        const [used] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_round_items WHERE catalog_item_id = ?', [id]);
        if (used[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — hạng mục này đang được dùng trong một Kỳ ngân sách. Có thể tắt "Đang dùng" thay vì xóa.' });
        await pool.query('DELETE FROM lic_budget_item_catalog WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_BUDGET_ITEM_CATALOG', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa hạng mục [${rows[0].name}] khỏi danh mục ngân sách.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa hạng mục danh mục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Kiểm soát License tự động: cấu hình + chạy thủ công ngay (dùng để kiểm
// tra/demo cơ chế mà không phải chờ tới giờ chạy theo lịch) ---
app.put('/api/license/control-config', requireAuth, requireAdmin, async (req, res) => {
    try {
        const enabled = !!(req.body && req.body.enabled);
        const autoRevoke = !!(req.body && req.body.autoRevoke);
        const runHoursRaw = Array.isArray(req.body && req.body.runHours) ? req.body.runHours : [];
        const runHours = runHoursRaw.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 23);
        if (!runHours.length) return res.status(400).json({ error: 'Phải chọn ít nhất 1 giờ chạy trong ngày.' });
        const extraRecipientEmailsRaw = Array.isArray(req.body && req.body.extraRecipientEmails) ? req.body.extraRecipientEmails : [];
        const extraRecipientEmails = extraRecipientEmailsRaw.map(e => String(e || '').trim()).filter(Boolean);
        for (const e of extraRecipientEmails) {
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: `Email không hợp lệ: ${e}` });
        }
        const value = { enabled, autoRevoke, runHours: [...new Set(runHours)].sort((a, b) => a - b), extraRecipientEmails: [...new Set(extraRecipientEmails)].slice(0, 20) };
        await saveLicenseControlConfig(value);
        await writeAuditLog({
            module: 'LICENSE', actionType: 'UPDATE_LICENSE_CONTROL_CONFIG', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip,
            targetObject: 'Cấu hình Kiểm soát License',
            description: `Cập nhật cấu hình Kiểm soát License tự động: ${enabled ? 'bật' : 'tắt'}, tự động thu hồi ${autoRevoke ? 'BẬT' : 'tắt'}, chạy lúc [${value.runHours.join('h, ')}h]${value.extraRecipientEmails.length ? `, thêm ${value.extraRecipientEmails.length} email nhận` : ''}.`
        });
        res.json({ success: true, licenseControlConfig: value });
    } catch (err) {
        console.error('❌ Lỗi cập nhật cấu hình Kiểm soát License:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.post('/api/license/control-check-now', requireAuth, requireAdmin, async (req, res) => {
    try {
        const result = await runLicenseControlCheck();
        const state = await getLicenseControlRunState();
        state.lastResult = result;
        await setLicenseControlRunState(state);
        await writeAuditLog({
            module: 'LICENSE', actionType: 'LICENSE_CONTROL_CHECK_NOW', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip,
            targetObject: 'Kiểm soát License', description: `Kiểm tra thủ công: ${result.checked} trường hợp, thu hồi ${result.revoked}, gửi ${result.emailsSent} email.`
        });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('❌ Lỗi kiểm tra Kiểm soát License thủ công:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Phát hành license (lịch sử phát hành + mã license) ---
// Sinh mã dạng {mã công ty}-{mã phần mềm}-{6 ký tự ngẫu nhiên chữ+số, không
// trùng}, không dùng số thứ tự tuần tự nữa.
function randomCodeSuffix(len) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // bỏ 0/O, 1/I/L để tránh nhầm lẫn khi đọc
    let s = '';
    for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
}
async function generateLicenseCodes(companyCode, softwareCode, count) {
    const prefix = `${companyCode}-${softwareCode}-`;
    const [existingRows] = await pool.query('SELECT code FROM lic_license_codes WHERE code LIKE ?', [`${prefix}%`]);
    const existing = new Set(existingRows.map(r => r.code));
    const codes = [];
    while (codes.length < count) {
        const candidate = `${prefix}${randomCodeSuffix(6)}`;
        if (existing.has(candidate)) continue;
        existing.add(candidate);
        codes.push(candidate);
    }
    return codes;
}

// Mỗi lần phát hành = 1 lần "gia hạn" cho công ty+phần mềm: totalQuantity là
// TỔNG SỐ LƯỢNG MONG MUỐN hiện tại (không phải số mã mới) — server tự tính
// phần chênh lệch so với số mã đang có để CHỈ SINH THÊM đúng phần đó (mã cũ đã
// gán người dùng giữ nguyên), rồi cập nhật ngày hết hạn cho TOÀN BỘ mã cũ+mới
// của công ty+phần mềm này. Mua ít hơn số đang có KHÔNG tự xóa/thu hồi gì.
// Phát hành license BẮT BUỘC gắn với 1 đăng ký mua đã duyệt (registrationId)
// — không còn đường phát hành tự do ngoài Kỳ mua. Số lượng lấy mặc định từ
// đăng ký đã duyệt nhưng Admin có thể ĐIỀU CHỈNH lúc phát hành (thực tế mua
// có thể khác số đã duyệt). Logic sinh mã rẽ theo loại Kỳ mua:
// - RENEWAL: giữ nguyên 100% logic delta + gia hạn hàng loạt cũ (đối chiếu
//   SL đang có, ưu tiên gia hạn mã đã gán trước).
// - NEW: sinh THẲNG đúng số lượng nhập vào KHO, không đụng/gia hạn mã cũ nào.
// Lỗi nghiệp vụ trong lúc PHÁT HÀNH — mang theo status HTTP, luôn throw thay
// vì res.status(...) trực tiếp bên trong transaction, để catch bên ngoài
// CHẮC CHẮN rollback trước khi trả lỗi (không để lại trạng thái nửa vời).
class IssueBatchError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

// (Phát hành nhiều đợt cho 1 đăng ký) Tính lại TRẠNG THÁI "đã phát hành bao
// nhiêu" của 1 đăng ký mua bằng cách CỘNG DỒN registration_quantity_applied
// của MỌI lô phát hành đang gắn với registration_id này — không dùng biến
// đếm lưu sẵn (dễ lệch nếu xóa/sửa lô giữa chừng). Gọi lại hàm này sau MỌI
// lần thêm/xóa 1 lô có registration_id — luôn phản ánh đúng thực tế hiện có,
// không cần biết trước là đang thêm hay xóa. status chỉ khóa thành ISSUED
// khi đã phát hành ĐỦ hoặc VƯỢT số lượng đã đăng ký (requested_quantity);
// còn thiếu thì giữ nguyên APPROVED để còn phát hành tiếp đợt sau (có thể
// với Ngày hết hạn khác đợt trước).
async function recomputeRegistrationIssuedState(conn, registrationId) {
    const [regRows] = await conn.query('SELECT requested_quantity FROM lic_purchase_registrations WHERE id = ?', [registrationId]);
    if (!regRows[0]) return;
    const [sumRows] = await conn.query(
        `SELECT COALESCE(SUM(registration_quantity_applied), 0) AS total, MAX(id) AS latest_batch_id
         FROM lic_license_batches WHERE registration_id = ? AND registration_quantity_applied IS NOT NULL`,
        [registrationId]
    );
    const issuedSoFar = Number(sumRows[0].total) || 0;
    const latestBatchId = sumRows[0].latest_batch_id || null;
    const newStatus = issuedSoFar > 0 && issuedSoFar >= regRows[0].requested_quantity ? 'ISSUED' : 'APPROVED';
    await conn.query(
        'UPDATE lic_purchase_registrations SET status = ?, issued_batch_id = ?, issued_quantity = ?, issued_at = ? WHERE id = ?',
        [newStatus, latestBatchId, issuedSoFar > 0 ? issuedSoFar : null, latestBatchId ? new Date().toISOString() : null, registrationId]
    );
}

app.post('/api/license/batches', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const registrationId = Number(req.body && req.body.registrationId);
        const quantity = Number(req.body && req.body.quantity);
        const issuedDate = String((req.body && req.body.issuedDate) || '').trim();
        const rawExpiryDate = String((req.body && req.body.expiryDate) || '').trim();
        const note = String((req.body && req.body.note) || '').trim();
        if (!registrationId) return res.status(400).json({ error: 'Vui lòng chọn Đăng ký mua đã duyệt để phát hành.' });
        if (!Number.isInteger(quantity) || quantity < 0 || quantity > 5000) return res.status(400).json({ error: 'Số lượng phải là số nguyên từ 0 đến 5000.' });
        if (!validDateStr(issuedDate)) return res.status(400).json({ error: 'Ngày cấp không hợp lệ.' });

        const conn = await pool.getConnection();
        let outcome, companyCode, softwareCode;
        try {
            await conn.beginTransaction();

            // Khoá dòng đăng ký NGAY TỪ ĐẦU + re-check trạng thái TRONG transaction
            // — chống race condition khi 2 request phát hành cùng registrationId
            // gần như đồng thời (double-click, 2 tab admin) đều đọc thấy
            // issued_batch_id NULL trước khi bên nào commit UPDATE cuối, dẫn tới
            // sinh 2 lô mã cho cùng 1 đăng ký (thừa số lượng license đã mua thực tế).
            const [regRows] = await conn.query('SELECT * FROM lic_purchase_registrations WHERE id = ? FOR UPDATE', [registrationId]);
            if (!regRows[0]) throw new IssueBatchError(404, 'Không tìm thấy đăng ký mua.');
            const registration = regRows[0];
            if (registration.status !== 'APPROVED') throw new IssueBatchError(400, 'Chỉ phát hành được cho đăng ký đã duyệt.');

            // (Phát hành nhiều đợt) Không còn khóa cứng "đã phát hành 1 lần là
            // xong vĩnh viễn" — cho phép phát hành NHIỀU LÔ cho tới khi đủ số
            // lượng đã đăng ký (VD đăng ký 10, lần này chỉ phát hành 4 vì mới
            // nhận được 4 mã từ nhà cung cấp — 6 mã còn lại vẫn phát hành tiếp
            // được sau, có thể với Ngày hết hạn khác đợt này).
            const [issuedSumRows] = await conn.query(
                `SELECT COALESCE(SUM(registration_quantity_applied), 0) AS total
                 FROM lic_license_batches WHERE registration_id = ? AND registration_quantity_applied IS NOT NULL`,
                [registrationId]
            );
            const alreadyIssued = Number(issuedSumRows[0].total) || 0;
            const remaining = registration.requested_quantity - alreadyIssued;
            if (remaining <= 0) throw new IssueBatchError(400, 'Đăng ký này đã phát hành đủ số lượng đã đăng ký.');
            if (quantity > remaining) {
                throw new IssueBatchError(400, `Chỉ còn ${remaining} license chưa phát hành cho đăng ký này (đã phát hành ${alreadyIssued}/${registration.requested_quantity}).`);
            }

            const [roundRows] = await conn.query('SELECT id, round_type FROM lic_purchase_rounds WHERE id = ?', [registration.round_id]);
            if (!roundRows[0]) throw new IssueBatchError(400, 'Kỳ mua của đăng ký này không còn tồn tại.');
            const roundType = roundRows[0].round_type;
            const [itemRows] = await conn.query('SELECT id, software_id FROM lic_purchase_round_items WHERE id = ?', [registration.round_item_id]);
            if (!itemRows[0]) throw new IssueBatchError(400, 'Hạng mục phần mềm của đăng ký này không còn tồn tại.');
            const companyId = registration.company_id;
            const softwareId = itemRows[0].software_id;

            const [companyRows] = await conn.query('SELECT id, code FROM lic_companies WHERE id = ?', [companyId]);
            if (!companyRows[0]) throw new IssueBatchError(400, 'Công ty không tồn tại.');
            const [softwareRows] = await conn.query('SELECT id, code, name, license_type FROM lic_software_catalog WHERE id = ?', [softwareId]);
            if (!softwareRows[0]) throw new IssueBatchError(400, 'Phần mềm không tồn tại.');
            companyCode = companyRows[0].code;
            softwareCode = softwareRows[0].code;

            // Phần mềm Vĩnh viễn (PERPETUAL) không có ngày hết hạn — bỏ qua yêu cầu
            // nhập Ngày hết hạn, luôn lưu NULL bất kể client gửi gì.
            const isPerpetual = softwareRows[0].license_type === 'PERPETUAL';
            let expiryDate = null;
            if (!isPerpetual) {
                if (!validDateStr(rawExpiryDate)) throw new IssueBatchError(400, 'Ngày hết hạn không hợp lệ.');
                if (rawExpiryDate <= issuedDate) throw new IssueBatchError(400, 'Ngày hết hạn phải sau Ngày cấp.');
                expiryDate = rawExpiryDate;
            }

            // Sắp theo số lượt đang được gán giảm dần — khi mua ÍT HƠN số mã đang có,
            // các mã đã gán cho nhân viên được ƯU TIÊN gia hạn trước, mã còn trống mới
            // bị loại ra (giữ nguyên hạn cũ) nếu không đủ chỗ trong tổng số lượng mới.
            // Với Kỳ mua mới (NEW) danh sách này chỉ để tính total_quantity báo cáo —
            // không dùng để tính toGenerate hay để gia hạn.
            // Khóa dòng chính (FOR UPDATE) TRƯỚC bằng câu SELECT không GROUP BY —
            // MariaDB không cho `FOR UPDATE` cùng `GROUP BY`/hàm tổng hợp. Chỉ
            // khóa registration_id (đăng ký #x) là chưa đủ — 2 đăng ký KHÁC NHAU
            // cùng company+software phát hành gần như đồng thời vẫn có thể cùng
            // đọc y hệt existingCount cũ trước khi bên nào ghi mã mới, tính sai
            // toGenerate/renewedCount (sinh dư mã hoặc ghi total_quantity lệch
            // thực tế). Khóa toàn bộ tập mã của company+software này lại.
            await conn.query('SELECT id FROM lic_license_codes WHERE company_id = ? AND software_id = ? FOR UPDATE', [companyId, softwareId]);
            const [existingCodesRaw] = await conn.query(
                `SELECT c.id, COUNT(a.id) AS assign_count
                 FROM lic_license_codes c LEFT JOIN lic_license_code_assignments a ON a.code_id = c.id
                 WHERE c.company_id = ? AND c.software_id = ?
                 GROUP BY c.id ORDER BY assign_count DESC, c.id ASC`,
                [companyId, softwareId]
            );
            const existingCount = existingCodesRaw.length;
            // RENEWAL: quantity = TỔNG số lượng mong muốn sau lô này (như thiết kế cũ).
            // NEW: quantity = số lượng MUA THÊM, cộng thẳng vào kho, không đụng mã cũ.
            const toGenerate = roundType === 'NEW' ? quantity : Math.max(0, quantity - existingCount);
            const totalQuantityForRecord = roundType === 'NEW' ? existingCount + quantity : quantity;

            const [batchResult] = await conn.query(
                'INSERT INTO lic_license_batches (company_id, software_id, total_quantity, codes_generated, issued_date, expiry_date, note, created_at, registration_id, registration_quantity_applied) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [companyId, softwareId, totalQuantityForRecord, toGenerate, issuedDate, expiryDate, note || null, new Date().toISOString(), registrationId, quantity]
            );
            const batchId = batchResult.insertId;

            if (toGenerate > 0) {
                const codes = await generateLicenseCodes(companyRows[0].code, softwareRows[0].code, toGenerate);
                await conn.query(
                    'INSERT INTO lic_license_codes (batch_id, company_id, software_id, code, expiry_date) VALUES ?',
                    [codes.map(c => [batchId, companyId, softwareId, c, expiryDate])]
                );
            }

            // Gia hạn (CHỈ áp dụng cho Kỳ mua RENEWAL): mã cũ được giữ lại theo thứ tự
            // ưu tiên ở trên + toàn bộ mã vừa sinh, đúng bằng quantity mã. Nếu quantity
            // ÍT HƠN số mã đang có, phần dư GIỮ NGUYÊN ngày hết hạn cũ, không tự động
            // gia hạn theo lần phát hành này. Kỳ mua NEW không đụng tới mã cũ nào.
            let renewedCount = 0;
            if (roundType === 'RENEWAL' && expiryDate) {
                const keepExistingCount = quantity - toGenerate; // = min(quantity, existingCount)
                const idsToRenew = existingCodesRaw.slice(0, keepExistingCount).map(r => r.id);
                renewedCount = idsToRenew.length;
                if (idsToRenew.length > 0) {
                    await conn.query(`UPDATE lic_license_codes SET expiry_date = ? WHERE id IN (${idsToRenew.map(() => '?').join(',')})`, [expiryDate, ...idsToRenew]);
                }
            }
            const keptOldExpiryCount = roundType === 'RENEWAL' ? existingCount - (quantity - toGenerate) : 0;

            const issuedAt = new Date().toISOString();
            await recomputeRegistrationIssuedState(conn, registrationId);

            // "Chốt thực tế" — đồng bộ sang Ngân sách sử dụng (module Ngân sách
            // thật, budget2_lines): tạo 1 dòng USED độc lập (parent_id NULL, không
            // gắn với dòng Đề xuất/Phê duyệt nào có sẵn — License có nguồn giá
            // riêng, không đi qua quy trình Ngân sách) theo đúng Giá mua đang lưu ở
            // hạng mục kỳ mua tại THỜI ĐIỂM phát hành này (giá có thể đã được sửa
            // qua "Gửi bổ sung" so với lúc đăng ký). Bỏ qua khi quantity = 0 (phát
            // hành 0 mã, không phát sinh chi phí thật).
            if (quantity > 0) {
                const [priceRows] = await conn.query('SELECT unit_price FROM lic_purchase_round_items WHERE id = ?', [registration.round_item_id]);
                const finalUnitPrice = priceRows[0] ? Number(priceRows[0].unit_price) : Number(registration.unit_price);
                const budgetTotal = quantity * finalUnitPrice;
                const issuedDateObj = new Date(issuedDate);
                const budgetYear = issuedDateObj.getFullYear();
                const budgetMonth = issuedDateObj.getMonth() + 1;
                await conn.query(
                    `INSERT INTO budget2_lines
                        (stage, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, usage_status, status, note, created_by, created_at, budget_year, budget_month, purchase_month)
                     VALUES ('USED', ?, NULL, ?, ?, ?, ?, 0, ?, 'OPEX', 'SOFTWARE', ?, 'USED', 'APPROVED', ?, ?, ?, ?, ?, ?)`,
                    [companyId, `[License] ${softwareRows[0].name}`, `Phát hành license theo đăng ký mua #${registrationId}, kỳ mua #${registration.round_id}.`, quantity, finalUnitPrice, budgetTotal, softwareId, note || null, req.user.username, issuedAt, budgetYear, budgetMonth, budgetMonth]
                );
            }

            await conn.commit();
            outcome = { batchId, toGenerate, renewedCount, keptOldExpiryCount, roundType, quantity, expiryDate };
        } catch (e) {
            await conn.rollback();
            if (e instanceof IssueBatchError) return res.status(e.status).json({ error: e.message });
            throw e;
        } finally {
            conn.release();
        }

        await writeAuditLog({ module: 'LICENSE', actionType: 'ISSUE_BATCH', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `${companyCode}/${softwareCode}`, description: `Phát hành license [${softwareCode}] cho công ty [${companyCode}] theo đăng ký #${registrationId} (${outcome.roundType === 'NEW' ? 'Mua mới' : 'Gia hạn'}): ${outcome.roundType === 'NEW' ? `mua thêm ${outcome.quantity}` : `tổng ${outcome.quantity}`} (sinh mới ${outcome.toGenerate})${outcome.expiryDate ? (outcome.roundType === 'RENEWAL' ? `, gia hạn ${outcome.renewedCount} mã đến ${outcome.expiryDate}` : `, hạn ${outcome.expiryDate}`) : ' (license vĩnh viễn, không có hạn)'}${outcome.keptOldExpiryCount > 0 ? `, ${outcome.keptOldExpiryCount} mã cũ giữ nguyên hạn trước đó` : ''}.` });
        res.json({ success: true, id: outcome.batchId, codesGenerated: outcome.toGenerate, renewedCount: outcome.renewedCount, keptOldExpiryCount: outcome.keptOldExpiryCount });
    } catch (err) {
        console.error('❌ Lỗi phát hành license:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/batches/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_license_batches WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy lượt phát hành.' });

        // Race condition: trước đây kiểm tra "chưa có mã nào được gán" rồi mới
        // xóa bằng 3 câu query rời rạc không transaction/khóa dòng — giữa lúc
        // kiểm tra và lúc xóa, 1 request POST .../assign khác chạy song song có
        // thể gán mã của batch này cho nhân viên; dữ liệu gán đó sẽ bị xóa theo
        // mà không để lại dấu vết (mã "biến mất" khỏi tay nhân viên, không có
        // audit log thu hồi). Nay khóa các mã của batch (FOR UPDATE) và re-check
        // ngay trong cùng transaction trước khi xóa.
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const [codeIdRows] = await conn.query('SELECT id FROM lic_license_codes WHERE batch_id = ? FOR UPDATE', [id]);
            const codeIds = codeIdRows.map(r => r.id);
            if (codeIds.length > 0) {
                const [assigned] = await conn.query(
                    `SELECT COUNT(*) AS cnt FROM lic_license_code_assignments WHERE code_id IN (${codeIds.map(() => '?').join(',')})`,
                    codeIds
                );
                if (assigned[0].cnt > 0) {
                    await conn.rollback();
                    return res.status(400).json({ error: 'Không thể xóa — lượt phát hành này đã sinh ra mã đang được phân bổ cho nhân viên. Hãy thu hồi hết trước.' });
                }
            }
            await conn.query('DELETE FROM lic_license_codes WHERE batch_id = ?', [id]);
            await conn.query('DELETE FROM lic_license_batches WHERE id = ?', [id]);
            // Nếu lượt phát hành này gắn với 1 đăng ký mua (luồng mới bắt buộc theo
            // registrationId), tính lại trạng thái đăng ký từ CÁC LÔ CÒN LẠI (nếu
            // đăng ký đã phát hành nhiều đợt, các đợt khác vẫn còn nguyên) — không
            // còn giả định "chỉ có đúng 1 lô" nên không đặt cứng về APPROVED nữa,
            // dùng chung recomputeRegistrationIssuedState() như lúc phát hành.
            if (rows[0].registration_id) {
                await recomputeRegistrationIssuedState(conn, rows[0].registration_id);
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_BATCH', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Lượt phát hành #${id}`, description: `Xóa lượt phát hành license #${id} (chưa có mã nào được phân bổ).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa lượt phát hành license:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Gửi email thông báo CẤP LICENSE cho nhân viên — dùng chung cho cả 4 luồng
// cấp phát trong module License (gán đơn lẻ, gán hàng loạt dạng bảng, tự
// động cấp theo phạm vi công ty/đơn vị, và duyệt yêu cầu cấp phát hàng loạt
// từ file Excel) — luôn gọi SAU KHI transaction đã commit thành công, để lỗi
// gửi email (SMTP tắt/sai cấu hình...) không bao giờ ảnh hưởng tới việc cấp
// license đã lưu thành công. Gộp email theo từng nhân viên — nếu 1 người
// được cấp nhiều mã trong cùng 1 lượt (VD cấp phát hàng loạt) chỉ nhận đúng
// 1 email liệt kê đủ các phần mềm, không spam nhiều email liên tiếp.
async function notifyLicenseAssigned(pairs) {
    if (!pairs || pairs.length === 0) return;
    const employeeIds = [...new Set(pairs.map(p => p.employeeId))];
    const codeIds = [...new Set(pairs.map(p => p.codeId))];
    const [employees] = await pool.query(
        `SELECT id, full_name, email FROM lic_employees WHERE id IN (${employeeIds.map(() => '?').join(',')})`,
        employeeIds
    );
    const [codes] = await pool.query(
        `SELECT c.id, c.code, c.expiry_date, s.name AS software_name
         FROM lic_license_codes c JOIN lic_software_catalog s ON s.id = c.software_id
         WHERE c.id IN (${codeIds.map(() => '?').join(',')})`,
        codeIds
    );
    const employeeById = new Map(employees.map(e => [e.id, e]));
    const codeById = new Map(codes.map(c => [c.id, c]));

    const codesByEmployee = new Map();
    for (const p of pairs) {
        const code = codeById.get(p.codeId);
        if (!code) continue;
        if (!codesByEmployee.has(p.employeeId)) codesByEmployee.set(p.employeeId, []);
        codesByEmployee.get(p.employeeId).push(code);
    }

    for (const [employeeId, empCodes] of codesByEmployee) {
        const emp = employeeById.get(employeeId);
        if (!emp || !emp.email) continue;
        const rows = empCodes.map(c => `<li><b>${escapeHtmlServer(c.software_name)}</b> — mã: ${escapeHtmlServer(c.code)}${c.expiry_date ? `, hạn sử dụng: ${fmtDate(c.expiry_date)}` : ' (vĩnh viễn)'}</li>`).join('');
        const subject = empCodes.length === 1
            ? `[DMS] Bạn đã được cấp bản quyền phần mềm ${empCodes[0].software_name}`
            : `[DMS] Bạn đã được cấp ${empCodes.length} bản quyền phần mềm mới`;
        const html = `Xin chào ${escapeHtmlServer(emp.full_name)},<br><br>Bạn vừa được cấp quyền sử dụng phần mềm sau:<ul>${rows}</ul>Vui lòng liên hệ bộ phận IT nếu có bất kỳ thắc mắc nào.`;
        await sendRealEmail(emp.email, subject, html, { module: 'LICENSE', actionPrefix: 'LICENSE_ASSIGN_NOTIFY' });
    }
}

// --- Phân bổ (gán / thu hồi mã license cho nhân viên — nhiều-nhiều) ---
// Zero-trust: server tự tra lại công ty của mã và công ty của nhân viên (qua
// đơn vị) để đối chiếu — không tin companyId client gửi kèm. Số người được
// gán tối đa cho 1 mã và việc có cho phép khác công ty hay không đều tra lại
// từ lic_software_catalog của chính mã đó (không tin cấu hình client gửi).
// Khóa dòng mã license (FOR UPDATE) để 2 lượt gán gần như đồng thời cho CÙNG
// 1 mã phải xếp hàng tuần tự — tránh cả 2 cùng đọc "chưa đầy slot" rồi cùng
// insert, vượt quá max_assignees đã cấu hình. Khóa trên chính dòng
// lic_license_codes (luôn tồn tại) thay vì dòng lic_license_code_assignments
// (có thể chưa có dòng nào nếu là lượt gán đầu tiên — khóa trên tập rỗng
// không chặn được request thứ 2). Trả { error } nếu thất bại thay vì throw,
// để hàm gọi hàng loạt (batch) có thể báo lỗi từng dòng mà không rớt cả loạt.
async function assignLicenseCodeToEmployee(codeId, employeeId, issuedDate) {
    if (!codeId) return { error: 'Thiếu mã license.' };
    if (!employeeId) return { error: 'Vui lòng chọn Nhân viên.' };
    if (!validDateStr(issuedDate)) return { error: 'Ngày cấp không hợp lệ.' };

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [codeRows] = await conn.query(
            `SELECT c.id, c.code, c.company_id, c.expiry_date, s.max_assignees, s.allow_cross_company_share
             FROM lic_license_codes c JOIN lic_software_catalog s ON s.id = c.software_id WHERE c.id = ? FOR UPDATE`,
            [codeId]
        );
        if (!codeRows[0]) { await conn.rollback(); return { error: 'Không tìm thấy mã license.' }; }
        const code = codeRows[0];
        // Trước đây không kiểm tra hạn — có thể vô tình cấp 1 mã đã hết hạn cho
        // nhân viên mà hệ thống không cảnh báo gì (kể cả duyệt yêu cầu hàng loạt).
        if (code.expiry_date && fmtDate(code.expiry_date) < new Date().toISOString().slice(0, 10)) {
            await conn.rollback();
            return { error: `Mã license [${code.code}] đã hết hạn (${fmtDate(code.expiry_date)}), không thể cấp cho nhân viên.` };
        }

        const [empRows] = await conn.query(
            'SELECT id, full_name, company_id FROM lic_employees WHERE id = ?',
            [employeeId]
        );
        if (!empRows[0]) { await conn.rollback(); return { error: 'Nhân viên không tồn tại.' }; }
        if (!code.allow_cross_company_share && empRows[0].company_id !== code.company_id) {
            await conn.rollback();
            return { error: 'Nhân viên không thuộc công ty của mã license này (phần mềm chưa cho phép dùng chung khác công ty).' };
        }

        const [existingAssignments] = await conn.query('SELECT employee_id FROM lic_license_code_assignments WHERE code_id = ?', [codeId]);
        if (existingAssignments.some(a => a.employee_id === employeeId)) {
            await conn.rollback();
            return { error: 'Nhân viên này đã được cấp mã license này rồi.' };
        }
        if (existingAssignments.length >= code.max_assignees) {
            await conn.rollback();
            return { error: `Mã license này đã đủ số người tối đa (${code.max_assignees}) — không thể cấp thêm.` };
        }

        await conn.query('INSERT INTO lic_license_code_assignments (code_id, employee_id, assigned_at) VALUES (?, ?, ?)', [codeId, employeeId, issuedDate]);
        await conn.commit();
        await notifyLicenseAssigned([{ employeeId, codeId }]);
        return { success: true, codeLabel: code.code, empFullName: empRows[0].full_name, assignedCount: existingAssignments.length + 1 };
    } catch (e) {
        await conn.rollback();
        throw e;
    } finally {
        conn.release();
    }
}

app.post('/api/license/codes/:id/assign', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const employeeId = Number(req.body && req.body.employeeId);
        const issuedDate = String((req.body && req.body.issuedDate) || '').trim();
        const result = await assignLicenseCodeToEmployee(Number(id), employeeId, issuedDate);
        if (result.error) return res.status(result.error === 'Không tìm thấy mã license.' ? 404 : 400).json({ error: result.error });

        await writeAuditLog({ module: 'LICENSE', actionType: 'ASSIGN_CODE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: result.codeLabel, description: `Cấp mã license [${result.codeLabel}] cho nhân viên [${result.empFullName}], ngày cấp ${issuedDate} (${result.assignedCount}).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi cấp phát license:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Phân bổ dạng bảng nhiều dòng — mỗi dòng xử lý ĐỘC LẬP (không phải 1 giao
// dịch chung), để 1 dòng lỗi (vd nhân viên đã có mã này) không làm rớt các
// dòng khác — trả kết quả PASS/FAIL từng dòng để admin sửa nhanh dòng lỗi,
// giống tinh thần báo lỗi từng dòng khi nhập Excel.
app.post('/api/license/allocations/batch', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        if (items.length === 0) return res.status(400).json({ error: 'Danh sách phân bổ trống.' });
        if (items.length > 500) return res.status(400).json({ error: 'Tối đa 500 dòng mỗi lượt.' });

        const results = [];
        let successCount = 0;
        for (const item of items) {
            const codeId = Number(item && item.codeId);
            const employeeId = Number(item && item.employeeId);
            const issuedDate = String((item && item.issuedDate) || '').trim();
            const result = await assignLicenseCodeToEmployee(codeId, employeeId, issuedDate);
            if (result.error) {
                results.push({ codeId, employeeId, success: false, error: result.error });
                continue;
            }
            successCount++;
            results.push({ codeId, employeeId, success: true });
            await writeAuditLog({ module: 'LICENSE', actionType: 'ASSIGN_CODE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: result.codeLabel, description: `Cấp mã license [${result.codeLabel}] cho nhân viên [${result.empFullName}] (phân bổ hàng loạt), ngày cấp ${issuedDate} (${result.assignedCount}).` });
        }
        res.json({ success: true, successCount, failCount: results.length - successCount, results });
    } catch (err) {
        console.error('❌ Lỗi phân bổ dạng bảng:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/codes/:id/unassign', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const employeeId = Number(req.body && req.body.employeeId);
        if (!employeeId) return res.status(400).json({ error: 'Vui lòng chọn Nhân viên cần thu hồi.' });
        const [rows] = await pool.query(
            `SELECT a.id, c.code, e.full_name FROM lic_license_code_assignments a
             JOIN lic_license_codes c ON c.id = a.code_id
             JOIN lic_employees e ON e.id = a.employee_id
             WHERE a.code_id = ? AND a.employee_id = ?`,
            [id, employeeId]
        );
        if (!rows[0]) return res.status(400).json({ error: 'Mã license này chưa được cấp cho nhân viên đó.' });
        await pool.query('DELETE FROM lic_license_code_assignments WHERE code_id = ? AND employee_id = ?', [id, employeeId]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'UNASSIGN_CODE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].code, description: `Thu hồi mã license [${rows[0].code}] từ nhân viên [${rows[0].full_name}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi thu hồi license:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Thu hồi NHIỀU lượt phân bổ cùng lúc (chọn nhiều dòng ở bảng Phân bổ rồi bấm
// "Thu hồi đã chọn") — 1 request duy nhất thay vì gọi lặp lại endpoint đơn lẻ
// ở trên cho từng dòng, cùng quy ước với các API xóa/khôi phục hàng loạt khác
// (Tài liệu, Thùng rác): 1 dòng audit log gộp, dòng nào không còn tồn tại
// (đã bị thu hồi từ trước bởi người khác) thì bỏ qua thay vì báo lỗi cả loạt.
app.post('/api/license/codes/unassign-bulk', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        if (items.length === 0) return res.status(400).json({ error: 'Chưa chọn lượt phân bổ nào để thu hồi.' });
        if (items.length > 500) return res.status(400).json({ error: 'Số lượng thu hồi trong 1 lần không được vượt quá 500.' });

        const pairs = [];
        for (let i = 0; i < items.length; i++) {
            const codeId = Number(items[i] && items[i].codeId);
            const employeeId = Number(items[i] && items[i].employeeId);
            if (!codeId || !employeeId) return res.status(400).json({ error: `Dòng ${i + 1}: thiếu mã license hoặc nhân viên.` });
            pairs.push([codeId, employeeId]);
        }

        const placeholders = pairs.map(() => '(a.code_id = ? AND a.employee_id = ?)').join(' OR ');
        const flatParams = pairs.flat();
        const [rows] = await pool.query(
            `SELECT a.code_id, a.employee_id, c.code, e.full_name FROM lic_license_code_assignments a
             JOIN lic_license_codes c ON c.id = a.code_id
             JOIN lic_employees e ON e.id = a.employee_id
             WHERE ${placeholders}`,
            flatParams
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy lượt phân bổ nào để thu hồi (có thể đã bị thu hồi trước đó).' });

        await pool.query(`DELETE a FROM lic_license_code_assignments a WHERE ${placeholders}`, flatParams);

        const codes = [...new Set(rows.map(r => r.code))];
        const names = [...new Set(rows.map(r => r.full_name))];
        await writeAuditLog({
            module: 'LICENSE', actionType: 'UNASSIGN_CODE_BULK', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: codes.join(', '),
            description: `Thu hồi hàng loạt ${rows.length} lượt phân bổ (${codes.length} mã, ${names.length} nhân viên): ${names.join(', ')}.`
        });

        res.json({ success: true, revokedCount: rows.length, skippedCount: pairs.length - rows.length });
    } catch (err) {
        console.error('❌ Lỗi thu hồi hàng loạt license:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Gia hạn/Thu hồi hàng loạt: xử lý hàng loạt nhân viên đang giữ mã ĐÃ HẾT
// HẠN (thường phát sinh khi 1 lần phát hành mua ít hơn số mã đang có — xem
// POST /api/license/batches). Với mỗi dòng Admin xác nhận: RENEW = gia hạn
// thẳng đúng mã đang cầm lên ngày hết hạn của LÔ PHÁT HÀNH GẦN NHẤT của công
// ty+phần mềm đó; REVOKE = thu hồi hẳn (nhân viên đã nghỉ/không dùng nữa).
// LƯU Ý: đây KHÔNG phải tính năng cấp phát mới theo nhân sự — endpoint đó là
// POST /api/license/companies/:companyId/bulk-allocate bên dưới. Route vẫn
// giữ nguyên "/auto-allocate" để không phá tương thích, chỉ đổi tên hiển thị
// (giao diện + audit log) cho rõ nghĩa.
app.post('/api/license/companies/:companyId/auto-allocate', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { companyId } = req.params;
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        if (items.length === 0) return res.status(400).json({ error: 'Không có mục nào để xử lý.' });
        if (items.length > 500) return res.status(400).json({ error: 'Số lượng xử lý trong 1 lần không được vượt quá 500.' });

        const normalized = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i] || {};
            const codeId = Number(it.codeId);
            const employeeId = Number(it.employeeId);
            const action = String(it.action || '').toUpperCase();
            if (!codeId || !employeeId) return res.status(400).json({ error: `Dòng ${i + 1}: thiếu mã license hoặc nhân viên.` });
            if (!['RENEW', 'REVOKE'].includes(action)) return res.status(400).json({ error: `Dòng ${i + 1}: hành động không hợp lệ.` });
            normalized.push({ codeId, employeeId, action });
        }

        // Zero-trust: xác nhận lại toàn bộ mã đều thuộc đúng công ty này và lượt
        // gán đó có thực sự tồn tại — không tin dữ liệu client gửi kèm.
        const codeIds = [...new Set(normalized.map(n => n.codeId))];
        const [codeRows] = await pool.query(
            `SELECT id, company_id, software_id FROM lic_license_codes WHERE id IN (${codeIds.map(() => '?').join(',')})`,
            codeIds
        );
        const codeById = new Map(codeRows.map(r => [r.id, r]));
        for (const n of normalized) {
            const code = codeById.get(n.codeId);
            if (!code || String(code.company_id) !== String(companyId)) {
                return res.status(400).json({ error: 'Có mã license không thuộc công ty này.' });
            }
        }
        const [assignRows] = await pool.query(
            `SELECT code_id, employee_id FROM lic_license_code_assignments WHERE code_id IN (${codeIds.map(() => '?').join(',')})`,
            codeIds
        );
        const assignSet = new Set(assignRows.map(r => `${r.code_id}::${r.employee_id}`));
        for (const n of normalized) {
            if (!assignSet.has(`${n.codeId}::${n.employeeId}`)) {
                return res.status(400).json({ error: 'Có phân bổ không tồn tại hoặc đã thay đổi — vui lòng tải lại trang.' });
            }
        }

        // Ngày hết hạn "gia hạn theo" = ngày hết hạn của lô phát hành GẦN NHẤT
        // (id lớn nhất) của đúng công ty + phần mềm đó.
        const softwareIds = [...new Set(codeIds.map(id => codeById.get(id).software_id))];
        const [latestBatchRows] = await pool.query(
            `SELECT b1.software_id, b1.expiry_date FROM lic_license_batches b1
             INNER JOIN (
                 SELECT software_id, MAX(id) AS max_id FROM lic_license_batches
                 WHERE company_id = ? AND software_id IN (${softwareIds.map(() => '?').join(',')})
                 GROUP BY software_id
             ) b2 ON b1.software_id = b2.software_id AND b1.id = b2.max_id`,
            [companyId, ...softwareIds]
        );
        const latestExpiryBySoftware = new Map(latestBatchRows.map(r => [r.software_id, fmtDate(r.expiry_date)]));

        // Bọc transaction + khóa dòng — trước đây validate (đọc assignRows ở
        // trên) và ghi (vòng lặp DELETE/UPDATE dưới đây) tách rời không
        // transaction: 1 thao tác gán/thu hồi khác chạy song song giữa 2 bước
        // này có thể khiến REVOKE xóa nhầm 1 bản ghi gán MỚI vừa được tạo lại
        // cho đúng cặp (codeId, employeeId), hoặc RENEW ghi đè hạn lên 1 mã đã
        // bị revoke. Re-check ngay trong transaction trước khi ghi từng dòng.
        // (L7 - License) Trước đây khi RENEW không tìm thấy lô phát hành nào
        // (latestExpiryBySoftware rỗng cho phần mềm đó) thì âm thầm "continue"
        // — Admin chỉ thấy renewedCount thấp hơn số dòng đã chọn, không biết
        // CHÍNH XÁC dòng nào bị bỏ qua hay vì sao, khác với endpoint chị em
        // /allocations/batch vốn đã trả về results[] theo từng dòng. Gom lại
        // danh sách skipped[] (codeId, employeeId, reason) để trả về tương tự.
        let renewedCount = 0, revokedCount = 0;
        const skipped = [];
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query(`SELECT id FROM lic_license_codes WHERE id IN (${codeIds.map(() => '?').join(',')}) FOR UPDATE`, codeIds);
            for (const n of normalized) {
                const code = codeById.get(n.codeId);
                if (n.action === 'REVOKE') {
                    const [delResult] = await conn.query('DELETE FROM lic_license_code_assignments WHERE code_id = ? AND employee_id = ?', [n.codeId, n.employeeId]);
                    if (delResult.affectedRows > 0) revokedCount++;
                    else skipped.push({ codeId: n.codeId, employeeId: n.employeeId, action: n.action, reason: 'Đã bị thu hồi trước đó bởi thao tác khác.' });
                } else {
                    const [stillAssigned] = await conn.query('SELECT 1 FROM lic_license_code_assignments WHERE code_id = ? AND employee_id = ?', [n.codeId, n.employeeId]);
                    if (stillAssigned.length === 0) {
                        skipped.push({ codeId: n.codeId, employeeId: n.employeeId, action: n.action, reason: 'Đã bị thu hồi bởi thao tác khác giữa lúc xử lý.' });
                        continue;
                    }
                    const newExpiry = latestExpiryBySoftware.get(code.software_id);
                    if (newExpiry) {
                        await conn.query('UPDATE lic_license_codes SET expiry_date = ? WHERE id = ?', [newExpiry, n.codeId]);
                        renewedCount++;
                    } else {
                        skipped.push({ codeId: n.codeId, employeeId: n.employeeId, action: n.action, reason: 'Không tìm thấy lô phát hành nào của phần mềm này để lấy hạn gia hạn theo.' });
                    }
                }
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }

        await writeAuditLog({ module: 'LICENSE', actionType: 'BULK_RENEW_REVOKE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Công ty #${companyId}`, description: `Gia hạn/thu hồi hàng loạt: gia hạn ${renewedCount} mã, thu hồi ${revokedCount} mã${skipped.length ? `, bỏ qua ${skipped.length} dòng` : ''}.` });
        res.json({ success: true, renewedCount, revokedCount, skipped });
    } catch (err) {
        console.error('❌ Lỗi gia hạn/thu hồi hàng loạt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Cấp phát hàng loạt theo nhân sự (MỚI, khác hẳn "Gia hạn/Thu hồi hàng
// loạt" ở trên) — dùng khi vừa phát hành xong 1 lô mã cho 1 phần mềm, muốn
// tự động gán cho tất cả nhân viên trong công ty (hoặc 1 đơn vị trực thuộc
// cụ thể) CHƯA có license phần mềm đó. Server tự tính toán và ghép cặp
// (không nhận danh sách ghép cặp từ client) để luôn khớp đúng dữ liệu tại
// thời điểm chạy — nếu mã còn ÍT hơn số nhân viên cần cấp thì trả về danh
// sách "thiếu" để Admin biết cần mua thêm; nếu mã còn NHIỀU hơn thì phần dư
// tiếp tục nằm trong "kho" (mã chưa gán) để cấp cho lượt sau/nhân viên mới.
app.post('/api/license/companies/:companyId/bulk-allocate', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { companyId } = req.params;
        const softwareId = Number(req.body && req.body.softwareId);
        const orgUnitId = req.body && req.body.orgUnitId ? Number(req.body.orgUnitId) : null;
        const issuedDate = String((req.body && req.body.issuedDate) || '').trim();
        if (!softwareId) return res.status(400).json({ error: 'Vui lòng chọn Phần mềm.' });
        if (!validDateStr(issuedDate)) return res.status(400).json({ error: 'Ngày cấp không hợp lệ.' });

        const [companyRows] = await pool.query('SELECT id, name FROM lic_companies WHERE id = ?', [companyId]);
        if (!companyRows[0]) return res.status(400).json({ error: 'Công ty không tồn tại.' });
        const [softwareRows] = await pool.query('SELECT id, name, max_assignees, allow_cross_company_share FROM lic_software_catalog WHERE id = ?', [softwareId]);
        if (!softwareRows[0]) return res.status(400).json({ error: 'Phần mềm không tồn tại.' });
        const software = softwareRows[0];

        // Phạm vi nhân viên: toàn bộ đơn vị trực thuộc công ty, hoặc thu hẹp về
        // 1 đơn vị (kèm mọi đơn vị con bên dưới) nếu Admin chọn orgUnitId.
        const [allOrgUnits] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
        let scopeOrgUnitIds = allOrgUnits.filter(u => u.company_id === Number(companyId)).map(u => u.id);
        // (Trực thuộc công ty, không chọn Đơn vị) Khi KHÔNG thu hẹp về 1 đơn vị
        // cụ thể (scope = toàn công ty), phải tính cả nhân viên org_unit_id =
        // NULL ("Trực thuộc công ty") — trước đây câu SELECT bên dưới chỉ lọc
        // `org_unit_id IN (...)`, mà SQL không bao giờ coi NULL khớp IN(), nên
        // các nhân viên này VĨNH VIỄN không được cấp phát hàng loạt theo phạm
        // vi, kể cả sau khi công ty đã có thêm đơn vị con (các nhân viên CŨ đó
        // vẫn còn org_unit_id NULL, không tự nhảy vào đơn vị mới). Khi ĐÃ thu
        // hẹp về 1 đơn vị cụ thể thì không tính NULL (họ không thuộc đơn vị đó).
        const includeNullOrgUnit = !orgUnitId;
        if (orgUnitId) {
            const targetUnit = allOrgUnits.find(u => u.id === orgUnitId);
            if (!targetUnit || targetUnit.company_id !== Number(companyId)) {
                return res.status(400).json({ error: 'Đơn vị trực thuộc không hợp lệ.' });
            }
            const subtreeIds = new Set(orgUnitSubtreeIds(allOrgUnits, orgUnitId));
            scopeOrgUnitIds = scopeOrgUnitIds.filter(id => subtreeIds.has(id));
            // Chỉ chặn "không có dữ liệu" khi ĐÃ thu hẹp về 1 đơn vị cụ thể mà
            // đơn vị/cây con đó rỗng — KHÔNG áp dụng cho scope toàn công ty,
            // vì công ty chưa chia đơn vị con nào vẫn hợp lệ (toàn bộ nhân
            // viên trực thuộc công ty, org_unit_id NULL).
            if (scopeOrgUnitIds.length === 0) return res.status(400).json({ error: 'Phạm vi đơn vị không có dữ liệu.' });
        }

        const conn = await pool.getConnection();
        let result;
        try {
            await conn.beginTransaction();

            // Nhân viên trong phạm vi CHƯA giữ license phần mềm này (tính cả mã
            // được chia sẻ khác công ty nếu phần mềm cho phép — họ đã có quyền
            // dùng rồi thì không cần cấp thêm).
            const orgUnitConditions = [];
            const orgUnitParams = [];
            if (scopeOrgUnitIds.length > 0) {
                orgUnitConditions.push(`e.org_unit_id IN (${scopeOrgUnitIds.map(() => '?').join(',')})`);
                orgUnitParams.push(...scopeOrgUnitIds);
            }
            if (includeNullOrgUnit) {
                orgUnitConditions.push('(e.org_unit_id IS NULL AND e.company_id = ?)');
                orgUnitParams.push(Number(companyId));
            }
            // Luôn có ít nhất 1 điều kiện: scope hẹp theo đơn vị đã chặn rỗng ở
            // trên (báo lỗi, không tới được đây), scope toàn công ty luôn bật
            // includeNullOrgUnit nên chắc chắn có vế thứ 2.
            const [targetEmployees] = await conn.query(
                `SELECT e.id, e.full_name FROM lic_employees e
                 WHERE (${orgUnitConditions.join(' OR ')})
                   AND e.id NOT IN (
                     SELECT a.employee_id FROM lic_license_code_assignments a
                     JOIN lic_license_codes c ON c.id = a.code_id
                     WHERE c.software_id = ?
                   )
                 ORDER BY e.id`,
                [...orgUnitParams, softwareId]
            );

            // Mã còn slot trống của đúng công ty này (khóa dòng để tránh 2 lượt
            // cấp phát hàng loạt chạy đồng thời cùng giành 1 mã).
            // Loại mã đã hết hạn khỏi danh sách slot còn trống — trước đây không
            // lọc, có thể vô tình cấp phát hàng loạt 1 mã đã hết hạn.
            const [codesWithCount] = await conn.query(
                `SELECT c.id, COUNT(a.id) AS assigned_count
                 FROM lic_license_codes c LEFT JOIN lic_license_code_assignments a ON a.code_id = c.id
                 WHERE c.company_id = ? AND c.software_id = ? AND (c.expiry_date IS NULL OR c.expiry_date >= CURDATE())
                 GROUP BY c.id HAVING assigned_count < ?
                 ORDER BY c.id FOR UPDATE`,
                [companyId, softwareId, software.max_assignees]
            );

            // Mở rộng thành danh sách "slot" (1 dòng = 1 chỗ trống còn lại của 1
            // mã) để hỗ trợ đúng phần mềm multi-assign (max_assignees > 1).
            const slots = [];
            for (const c of codesWithCount) {
                const free = software.max_assignees - c.assigned_count;
                for (let i = 0; i < free; i++) slots.push(c.id);
            }

            const pairCount = Math.min(targetEmployees.length, slots.length);
            const assignedAt = issuedDate;
            const newlyAssignedPairs = [];
            for (let i = 0; i < pairCount; i++) {
                await conn.query(
                    'INSERT INTO lic_license_code_assignments (code_id, employee_id, assigned_at) VALUES (?, ?, ?)',
                    [slots[i], targetEmployees[i].id, assignedAt]
                );
                newlyAssignedPairs.push({ employeeId: targetEmployees[i].id, codeId: slots[i] });
            }

            const shortage = targetEmployees.slice(pairCount).map(e => ({ employeeId: e.id, fullName: e.full_name }));
            const leftoverSlots = slots.length - pairCount;

            await conn.commit();
            await notifyLicenseAssigned(newlyAssignedPairs);
            result = { assignedCount: pairCount, shortage, leftoverSlots };
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }

        await writeAuditLog({
            module: 'LICENSE', actionType: 'BULK_ALLOCATE', status: 'SUCCESS',
            username: req.user.username, fullName: req.user.name, ip: req.ip,
            targetObject: `${companyRows[0].name} / ${software.name}`,
            description: `Cấp phát hàng loạt [${software.name}] cho công ty [${companyRows[0].name}]: đã gán ${result.assignedCount}, thiếu ${result.shortage.length}, còn dư trong kho ${result.leftoverSlots}.`
        });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('❌ Lỗi cấp phát hàng loạt theo nhân sự:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Cấp phát hàng loạt từ file (đích danh nhân sự) — khác hẳn bulk-allocate
// theo phạm vi ở trên: đi thẳng theo danh sách nhân sự import từ Excel, tạo
// yêu cầu CHỜ DUYỆT chứ không cấp ngay. Đối chiếu trùng/khớp nhân viên đã làm
// ở client (dữ liệu employees/licenseCodeAssignments đã có sẵn trong
// bootstrap) — server chỉ lưu lại đúng những gì client đã xác nhận qua bước
// xem trước (conflictType/resolution), không tính lại ở đây.
app.post('/api/license/bulk-allocation-requests', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const companyId = Number(req.body && req.body.companyId);
        const orgUnitId = req.body && req.body.orgUnitId ? Number(req.body.orgUnitId) : null;
        const softwareId = Number(req.body && req.body.softwareId);
        const issuedDate = String((req.body && req.body.issuedDate) || '').trim();
        const rawExpiryDate = String((req.body && req.body.expiryDate) || '').trim();
        const note = String((req.body && req.body.note) || '').trim();
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];

        if (!companyId) return res.status(400).json({ error: 'Vui lòng chọn Công ty.' });
        if (!softwareId) return res.status(400).json({ error: 'Vui lòng chọn Phần mềm.' });
        if (!validDateStr(issuedDate)) return res.status(400).json({ error: 'Ngày cấp không hợp lệ.' });
        if (items.length === 0) return res.status(400).json({ error: 'Danh sách nhân sự trống.' });
        if (items.length > 1000) return res.status(400).json({ error: 'Tối đa 1000 dòng mỗi yêu cầu.' });

        const [companyRows] = await pool.query('SELECT id, name FROM lic_companies WHERE id = ?', [companyId]);
        if (!companyRows[0]) return res.status(400).json({ error: 'Công ty không tồn tại.' });
        const [softwareRows] = await pool.query('SELECT id, name, license_type FROM lic_software_catalog WHERE id = ?', [softwareId]);
        if (!softwareRows[0]) return res.status(400).json({ error: 'Phần mềm không tồn tại.' });

        if (orgUnitId) {
            const [unitRows] = await pool.query('SELECT id FROM lic_org_units WHERE id = ? AND company_id = ?', [orgUnitId, companyId]);
            if (!unitRows[0]) return res.status(400).json({ error: 'Đơn vị mặc định không thuộc công ty đã chọn.' });
        }
        // Toàn bộ đơn vị thuộc ĐÚNG công ty đã chọn — dùng để chặn từng dòng
        // orgUnitId gửi từ client (không chỉ đơn vị mặc định) trỏ sang đơn vị
        // của công ty KHÁC, tránh nhân viên công ty A bị gán nhầm vào công ty B.
        const [companyOrgUnitRows] = await pool.query('SELECT id FROM lic_org_units WHERE company_id = ?', [companyId]);
        const companyOrgUnitIdSet = new Set(companyOrgUnitRows.map(r => r.id));

        const isPerpetual = softwareRows[0].license_type === 'PERPETUAL';
        let expiryDate = null;
        if (!isPerpetual) {
            if (!validDateStr(rawExpiryDate)) return res.status(400).json({ error: 'Ngày hết hạn không hợp lệ.' });
            if (rawExpiryDate <= issuedDate) return res.status(400).json({ error: 'Ngày hết hạn phải sau Ngày cấp.' });
            expiryDate = rawExpiryDate;
        }

        // Bỏ dòng resolution=SKIP (admin đã chọn bỏ qua lúc xem trước). Nhân
        // viên MỚI (chưa khớp employeeId) bắt buộc phải có đơn vị (theo dòng
        // hoặc đơn vị mặc định của yêu cầu) để biết đặt vào đâu lúc duyệt.
        const cleanItems = [];
        for (const raw of items) {
            const employeeCode = String((raw && raw.employeeCode) || '').trim();
            const fullName = String((raw && raw.fullName) || '').trim();
            if (!employeeCode || !fullName) continue;
            if (raw && raw.resolution === 'SKIP') continue;
            const employeeId = raw && raw.employeeId ? Number(raw.employeeId) : null;
            const itemOrgUnitId = raw && raw.orgUnitId ? Number(raw.orgUnitId) : (orgUnitId || null);
            if (!employeeId && !itemOrgUnitId) {
                return res.status(400).json({ error: `Dòng [${employeeCode}] là nhân viên mới nhưng chưa xác định được đơn vị — chọn Đơn vị mặc định hoặc điền cột Đơn vị trong file.` });
            }
            if (itemOrgUnitId && !companyOrgUnitIdSet.has(itemOrgUnitId)) {
                return res.status(400).json({ error: `Dòng [${employeeCode}]: đơn vị được chọn không thuộc công ty [${companyRows[0].name}] — kiểm tra lại tên đơn vị trong file.` });
            }
            cleanItems.push({
                employeeCode, fullName,
                deptLabel: raw && raw.deptLabel ? String(raw.deptLabel).trim() : null,
                orgUnitId: itemOrgUnitId,
                email: raw && raw.email ? String(raw.email).trim() : null,
                employeeId,
                conflictType: raw && raw.conflictType ? String(raw.conflictType) : null,
                resolution: raw && raw.resolution ? String(raw.resolution) : null
            });
        }
        if (cleanItems.length === 0) return res.status(400).json({ error: 'Không còn dòng nào để gửi (đã bỏ qua toàn bộ).' });

        const requestedAt = new Date().toISOString();
        const [reqResult] = await pool.query(
            'INSERT INTO lic_bulk_allocation_requests (company_id, org_unit_id, software_id, issued_date, expiry_date, note, status, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [companyId, orgUnitId, softwareId, issuedDate, expiryDate, note || null, 'PENDING', req.user.username, requestedAt]
        );
        const requestId = reqResult.insertId;
        await pool.query(
            'INSERT INTO lic_bulk_allocation_items (request_id, employee_code, full_name, dept_label, org_unit_id, email, employee_id, conflict_type, resolution) VALUES ?',
            [cleanItems.map(it => [requestId, it.employeeCode, it.fullName, it.deptLabel, it.orgUnitId, it.email, it.employeeId, it.conflictType, it.resolution])]
        );

        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_BULK_ALLOC_REQUEST', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `${companyRows[0].name} / ${softwareRows[0].name}`, description: `Gửi yêu cầu cấp phát hàng loạt [${softwareRows[0].name}] cho công ty [${companyRows[0].name}], ${cleanItems.length} nhân viên, chờ duyệt.` });
        res.json({ success: true, id: requestId, itemCount: cleanItems.length });
    } catch (err) {
        console.error('❌ Lỗi tạo yêu cầu cấp phát hàng loạt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/bulk-allocation-requests/:id/reject', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || '').trim();
        const [rows] = await pool.query('SELECT * FROM lic_bulk_allocation_requests WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy yêu cầu.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Yêu cầu này đã được xử lý trước đó.' });
        // Khớp với guard đã có ở route approve (khóa dòng FOR UPDATE trong
        // transaction) — reject đơn giản hơn (chỉ 1 UPDATE), dùng điều kiện
        // `AND status = 'PENDING'` ngay trong câu UPDATE là đủ atomic.
        const [upd] = await pool.query(
            "UPDATE lic_bulk_allocation_requests SET status = ?, approved_by = ?, approved_at = ?, reject_reason = ? WHERE id = ? AND status = 'PENDING'",
            ['REJECTED', req.user.username, new Date().toISOString(), reason || null, id]
        );
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Yêu cầu này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'REJECT_BULK_ALLOC_REQUEST', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Yêu cầu #${id}`, description: `Từ chối yêu cầu cấp phát hàng loạt #${id}.${reason ? ` Lý do: ${reason}` : ''}` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối yêu cầu cấp phát hàng loạt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Lỗi nghiệp vụ trong lúc DUYỆT — mang theo status HTTP, luôn throw thay vì
// res.status(...) trực tiếp bên trong transaction, để catch bên ngoài CHẮC
// CHẮN rollback trước khi trả lỗi (không để lại trạng thái nửa vời).
class BulkAllocApprovalError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

// Duyệt yêu cầu cấp phát hàng loạt — TỰ ĐỘNG trong 1 giao dịch: tạo nhân viên
// mới cho các dòng chưa có (employee_id NULL), phát hành thêm mã còn thiếu
// (tái dùng generateLicenseCodes), rồi gán mã cho từng người. Chặn TỰ DUYỆT ở
// đây (không chỉ ẩn nút ở client) — người duyệt phải khác requested_by.
app.post('/api/license/bulk-allocation-requests/:id/approve', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        const [preRows] = await pool.query('SELECT * FROM lic_bulk_allocation_requests WHERE id = ?', [id]);
        if (!preRows[0]) return res.status(404).json({ error: 'Không tìm thấy yêu cầu.' });
        if (preRows[0].status !== 'PENDING') return res.status(400).json({ error: 'Yêu cầu này đã được xử lý trước đó.' });
        if (preRows[0].requested_by === req.user.username) return res.status(403).json({ error: 'Không thể tự duyệt yêu cầu do chính mình tạo — cần một Admin/Người duyệt License khác duyệt.' });

        const [items] = await pool.query('SELECT * FROM lic_bulk_allocation_items WHERE request_id = ?', [id]);
        if (items.length === 0) return res.status(400).json({ error: 'Yêu cầu không có dòng nhân sự nào.' });
        const [companyRows] = await pool.query('SELECT id, code, name FROM lic_companies WHERE id = ?', [preRows[0].company_id]);
        if (!companyRows[0]) return res.status(400).json({ error: 'Công ty của yêu cầu không còn tồn tại.' });
        const [softwareRows] = await pool.query('SELECT id, code, name, max_assignees FROM lic_software_catalog WHERE id = ?', [preRows[0].software_id]);
        if (!softwareRows[0]) return res.status(400).json({ error: 'Phần mềm của yêu cầu không còn tồn tại.' });
        const company = companyRows[0], software = softwareRows[0];

        const conn = await pool.getConnection();
        let outcome;
        try {
            await conn.beginTransaction();

            // Khóa lại dòng yêu cầu + re-check trạng thái — phòng 2 người bấm
            // Duyệt/Từ chối gần như đồng thời.
            const [lockedReq] = await conn.query('SELECT status FROM lic_bulk_allocation_requests WHERE id = ? FOR UPDATE', [id]);
            if (!lockedReq[0] || lockedReq[0].status !== 'PENDING') {
                throw new BulkAllocApprovalError(409, 'Yêu cầu vừa được xử lý bởi người khác, vui lòng tải lại trang.');
            }

            // Toàn bộ đơn vị thuộc ĐÚNG công ty của yêu cầu này — chặn item.org_unit_id
            // (dữ liệu client gửi lúc tạo yêu cầu) trỏ sang đơn vị của công ty KHÁC,
            // dù request đã qua bước tạo có validate tương tự (đây là an toàn cuối
            // cùng ngay lúc DUYỆT — dữ liệu lúc tạo có thể đã cũ hoặc bị sửa DB).
            const [companyOrgUnitRowsForApprove] = await conn.query('SELECT id FROM lic_org_units WHERE company_id = ?', [preRows[0].company_id]);
            const companyOrgUnitIdSetForApprove = new Set(companyOrgUnitRowsForApprove.map(r => r.id));

            // (L1 - License) Trước khi tạo nhân viên mới hàng loạt, chặn trùng
            // employee_code — cả trùng NGAY TRONG file (2 dòng cùng mã, không
            // khớp nhân viên có sẵn) lẫn trùng với nhân viên đã có trong cùng
            // công ty — giống hệt logic chặn đã áp dụng khi tạo/sửa thủ công 1
            // nhân viên (server.js, POST/PUT /api/license/employees), nhưng
            // trước đây route duyệt hàng loạt này lại bỏ sót, khiến 2 dòng
            // trùng mã trong 1 file đều được duyệt tạo thành 2 bản ghi khác id
            // nhưng cùng employee_code — lần import CSV sau chỉ khớp được 1.
            const newEmployeeCodes = items.filter(it => !it.employee_id && it.employee_code).map(it => it.employee_code);
            // (F10) So khớp trùng KHÔNG phân biệt hoa/thường — nhất quán với collation
            // của cột employee_code trong CSDL (case-insensitive), vốn đã được dùng
            // đúng ở câu SQL kiểm tra trùng với DB ngay bên dưới. Trước đây so sánh
            // JS thuần (case-sensitive) ở đây nên "NV001" và "nv001" trong CÙNG 1 file
            // không bị coi là trùng, tạo ra 2 nhân viên khác nhau cho cùng 1 người.
            const newEmployeeCodesUpper = newEmployeeCodes.map(c => c.toUpperCase());
            const dupWithinBatch = newEmployeeCodes.find((c, i) => newEmployeeCodesUpper.indexOf(c.toUpperCase()) !== i);
            if (dupWithinBatch) {
                throw new BulkAllocApprovalError(400, `Mã nhân viên [${dupWithinBatch}] bị trùng nhiều dòng trong cùng yêu cầu này — vui lòng sửa lại file và tạo yêu cầu mới.`);
            }
            if (newEmployeeCodes.length > 0) {
                const [existingCodeRows] = await conn.query(
                    `SELECT employee_code FROM lic_employees
                     WHERE company_id = ? AND employee_code IN (${newEmployeeCodes.map(() => '?').join(',')})`,
                    [preRows[0].company_id, ...newEmployeeCodes]
                );
                if (existingCodeRows.length > 0) {
                    throw new BulkAllocApprovalError(400, `Mã nhân viên [${existingCodeRows[0].employee_code}] đã tồn tại trong công ty [${company.name}] — vui lòng đối chiếu lại trước khi duyệt.`);
                }
            }

            // (L2 - License) Nhân viên đã khớp employee_id lúc xem trước có thể
            // đã bị xóa trong lúc yêu cầu còn chờ duyệt (Admin khác xóa nhân
            // viên đó, ví dụ nghỉ việc) — nếu không kiểm tra lại, dòng này vẫn
            // được coi là "đã có nhân viên" và tiến tới cấp license cho 1
            // employee_id không còn tồn tại (không có FK ràng buộc ở CSDL nên
            // không tự báo lỗi), license coi như mất 1 slot vĩnh viễn vì bảng
            // Phân bổ tự lọc bỏ các dòng employee_id không tra được.
            const existingEmployeeIds = items.filter(it => it.employee_id).map(it => it.employee_id);
            const stillExistingIdSet = new Set();
            const stillExistingNameById = new Map();
            if (existingEmployeeIds.length > 0) {
                const [stillExistingRows] = await conn.query(
                    `SELECT id, full_name FROM lic_employees WHERE id IN (${existingEmployeeIds.map(() => '?').join(',')})`,
                    existingEmployeeIds
                );
                stillExistingRows.forEach(r => { stillExistingIdSet.add(r.id); stillExistingNameById.set(r.id, r.full_name); });
                const missingItem = items.find(it => it.employee_id && !stillExistingIdSet.has(it.employee_id));
                if (missingItem) {
                    throw new BulkAllocApprovalError(400, `Dòng [${missingItem.employee_code}]: nhân viên đã khớp trước đó không còn tồn tại (có thể đã bị xóa) — vui lòng tải lại yêu cầu để đối chiếu lại.`);
                }
            }

            // (PHANBO-03) Server phải TỰ đối chiếu lại tên file vs. tên nhân
            // viên đã khớp employee_id — trước đây việc phát hiện "Lệch hồ sơ"
            // (INFO_MISMATCH) chỉ nằm ở client (public/app.js, lúc xem trước),
            // server chỉ dựa vào field `resolution` client tự gửi lên mà không
            // tái kiểm tra — 1 client gọi thẳng API (bỏ qua bước xem trước) có
            // thể gửi employeeId khớp đúng nhưng full_name khác hẳn, không kèm
            // resolution, và server vẫn âm thầm gán license cho nhân viên đó mà
            // không có cảnh báo/lỗi nào (vi phạm nguyên tắc Zero Trust). Nếu tên
            // lệch mà không có resolution hợp lệ (USE_EXISTING/UPDATE_INFO), chặn.
            for (const item of items) {
                if (!item.employee_id) continue;
                const actualName = stillExistingNameById.get(item.employee_id);
                const mismatch = actualName != null && String(actualName).trim() !== String(item.full_name || '').trim();
                if (mismatch && item.resolution !== 'USE_EXISTING' && item.resolution !== 'UPDATE_INFO') {
                    throw new BulkAllocApprovalError(400, `Dòng [${item.employee_code}]: tên trong file ("${item.full_name}") khác với tên nhân viên đã có trong hệ thống ("${actualName}") — vui lòng chọn "Giữ hồ sơ cũ" hoặc "Cập nhật theo file" trước khi duyệt.`);
                }
            }

            // Tạo nhân viên mới cho các dòng chưa khớp employee_id, hoặc cập
            // nhật hồ sơ nếu admin đã chọn "Cập nhật theo file" lúc xem trước.
            const employeeIdByItemId = new Map();
            for (const item of items) {
                let employeeId = item.employee_id;
                if (employeeId) {
                    if (item.resolution === 'UPDATE_INFO') {
                        if (item.org_unit_id && !companyOrgUnitIdSetForApprove.has(item.org_unit_id)) {
                            throw new BulkAllocApprovalError(400, `Dòng [${item.employee_code}]: đơn vị không thuộc công ty [${company.name}] của yêu cầu này.`);
                        }
                        if (item.org_unit_id) {
                            await conn.query('UPDATE lic_employees SET full_name = ?, email = ?, org_unit_id = ? WHERE id = ?', [item.full_name, item.email, item.org_unit_id, employeeId]);
                        } else {
                            await conn.query('UPDATE lic_employees SET full_name = ?, email = ? WHERE id = ?', [item.full_name, item.email, employeeId]);
                        }
                    }
                } else {
                    if (!item.org_unit_id) throw new BulkAllocApprovalError(400, `Dòng [${item.employee_code}] là nhân viên mới nhưng thiếu đơn vị, không thể tạo.`);
                    if (!companyOrgUnitIdSetForApprove.has(item.org_unit_id)) {
                        throw new BulkAllocApprovalError(400, `Dòng [${item.employee_code}]: đơn vị không thuộc công ty [${company.name}] của yêu cầu này — không thể tạo nhân viên.`);
                    }
                    const [insertEmp] = await conn.query(
                        'INSERT INTO lic_employees (org_unit_id, company_id, full_name, title, employee_code, email, active) VALUES (?, ?, ?, NULL, ?, ?, TRUE)',
                        [item.org_unit_id, company.id, item.full_name, item.employee_code, item.email]
                    );
                    employeeId = insertEmp.insertId;
                }
                employeeIdByItemId.set(item.id, employeeId);
            }

            // An toàn cuối cùng: nhân viên đã có license phần mềm này (tính lại
            // NGAY LÚC DUYỆT, không tin theo conflict_type đã lưu lúc gửi yêu
            // cầu vì dữ liệu có thể đổi trong lúc chờ duyệt) thì BỎ QUA, trừ khi
            // admin đã chủ động chọn "Vẫn cấp thêm" (resolution ALLOCATE_ANYWAY).
            const employeeIds = [...employeeIdByItemId.values()];
            const [alreadyRows] = employeeIds.length
                ? await conn.query(
                    `SELECT DISTINCT a.employee_id FROM lic_license_code_assignments a
                     JOIN lic_license_codes c ON c.id = a.code_id
                     WHERE c.software_id = ? AND a.employee_id IN (${employeeIds.map(() => '?').join(',')})`,
                    [preRows[0].software_id, ...employeeIds]
                )
                : [[]];
            const alreadyLicensedSet = new Set(alreadyRows.map(r => r.employee_id));

            const toAllocate = items.filter(item => {
                const empId = employeeIdByItemId.get(item.id);
                if (alreadyLicensedSet.has(empId) && item.resolution !== 'ALLOCATE_ANYWAY') return false;
                return true;
            });

            // Mã còn slot trống (khóa dòng để tránh race với lượt cấp phát khác
            // chạy song song trên cùng công ty+phần mềm). Loại mã đã hết hạn.
            const [codesWithCount] = await conn.query(
                `SELECT c.id, COUNT(a.id) AS assigned_count
                 FROM lic_license_codes c LEFT JOIN lic_license_code_assignments a ON a.code_id = c.id
                 WHERE c.company_id = ? AND c.software_id = ? AND (c.expiry_date IS NULL OR c.expiry_date >= CURDATE())
                 GROUP BY c.id HAVING assigned_count < ?
                 ORDER BY c.id FOR UPDATE`,
                [preRows[0].company_id, preRows[0].software_id, software.max_assignees]
            );
            const slots = [];
            for (const c of codesWithCount) {
                const free = software.max_assignees - c.assigned_count;
                for (let i = 0; i < free; i++) slots.push(c.id);
            }

            const shortfall = Math.max(0, toAllocate.length - slots.length);
            let codesGenerated = 0;
            if (shortfall > 0) {
                const codes = await generateLicenseCodes(company.code, software.code, shortfall);
                const [batchResult] = await conn.query(
                    'INSERT INTO lic_license_batches (company_id, software_id, total_quantity, codes_generated, issued_date, expiry_date, note, created_at, registration_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
                    [preRows[0].company_id, preRows[0].software_id, shortfall, shortfall, preRows[0].issued_date, preRows[0].expiry_date, `Tự động phát hành khi duyệt yêu cầu cấp phát hàng loạt #${id}`, new Date().toISOString()]
                );
                const batchId = batchResult.insertId;
                await conn.query(
                    'INSERT INTO lic_license_codes (batch_id, company_id, software_id, code, expiry_date) VALUES ?',
                    [codes.map(c => [batchId, preRows[0].company_id, preRows[0].software_id, c, preRows[0].expiry_date])]
                );
                const [newCodeRows] = await conn.query('SELECT id FROM lic_license_codes WHERE batch_id = ? ORDER BY id', [batchId]);
                newCodeRows.forEach(r => slots.push(r.id));
                codesGenerated = shortfall;
            }

            let assignedCount = 0;
            const assignedAt = preRows[0].issued_date;
            const newlyAssignedPairs = [];
            for (const item of toAllocate) {
                if (slots.length === 0) break;
                const codeId = slots.shift();
                const empId = employeeIdByItemId.get(item.id);
                await conn.query('INSERT INTO lic_license_code_assignments (code_id, employee_id, assigned_at) VALUES (?, ?, ?)', [codeId, empId, assignedAt]);
                newlyAssignedPairs.push({ employeeId: empId, codeId });
                assignedCount++;
            }

            await conn.query(
                'UPDATE lic_bulk_allocation_requests SET status = ?, approved_by = ?, approved_at = ? WHERE id = ?',
                ['APPROVED', req.user.username, new Date().toISOString(), id]
            );

            await conn.commit();
            await notifyLicenseAssigned(newlyAssignedPairs);
            outcome = { assignedCount, skippedCount: items.length - assignedCount, codesGenerated };
        } catch (e) {
            await conn.rollback();
            if (e instanceof BulkAllocApprovalError) return res.status(e.status).json({ error: e.message });
            throw e;
        } finally {
            conn.release();
        }

        await writeAuditLog({ module: 'LICENSE', actionType: 'APPROVE_BULK_ALLOC_REQUEST', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `${company.name} / ${software.name}`, description: `Duyệt yêu cầu cấp phát hàng loạt #${id} [${software.name}] cho công ty [${company.name}]: đã cấp ${outcome.assignedCount}, bỏ qua ${outcome.skippedCount}, phát hành thêm ${outcome.codesGenerated} mã mới.` });
        res.json({ success: true, ...outcome });
    } catch (err) {
        console.error('❌ Lỗi duyệt yêu cầu cấp phát hàng loạt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Kỳ mua bản quyền (Admin tạo kỳ + danh mục phần mềm khả dụng trong kỳ) ---
// Tạo kỳ mua kèm luôn danh sách phần mềm (items) trong 1 lượt gửi — validate
// TOÀN BỘ items trước, chỉ ghi khi tất cả hợp lệ; nếu bước ghi hạng mục lỗi
// giữa chừng thì xóa lại kỳ vừa tạo (không để lại kỳ trống/thiếu phần mềm).
app.post('/api/license/rounds', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        const note = String((req.body && req.body.note) || '').trim();
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        const budgetRoundId = req.body && req.body.budgetRoundId ? Number(req.body.budgetRoundId) : null;
        const roundType = String((req.body && req.body.roundType) || 'RENEWAL').trim().toUpperCase();
        if (!['RENEWAL', 'NEW'].includes(roundType)) return res.status(400).json({ error: 'Loại kỳ mua không hợp lệ.' });
        if (!name) return res.status(400).json({ error: 'Tên kỳ mua không được để trống.' });
        if (items.length > 200) return res.status(400).json({ error: 'Số lượng phần mềm trong 1 lần tạo không được vượt quá 200.' });
        if (budgetRoundId) {
            const [budgetRoundRows] = await pool.query('SELECT id FROM lic_budget_rounds WHERE id = ?', [budgetRoundId]);
            if (!budgetRoundRows[0]) return res.status(400).json({ error: 'Kỳ ngân sách được chọn không tồn tại.' });
        }
        const { scopeType, scopeId, error: scopeErr } = await resolveRoundScope(req.body);
        if (scopeErr) return res.status(400).json({ error: scopeErr });

        const softwareIdSet = new Set();
        const rawItems = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i] || {};
            const softwareId = Number(it.softwareId);
            const unitPrice = Number(it.unitPrice);
            const rawExpiryDate = String(it.expiryDate || '').trim();
            if (!softwareId) return res.status(400).json({ error: `Dòng ${i + 1}: vui lòng chọn Phần mềm.` });
            if (softwareIdSet.has(softwareId)) return res.status(400).json({ error: `Dòng ${i + 1}: phần mềm này đã được thêm ở dòng khác.` });
            softwareIdSet.add(softwareId);
            if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: `Dòng ${i + 1}: Đơn giá không hợp lệ.` });
            rawItems.push({ line: i + 1, softwareId, unitPrice, rawExpiryDate });
        }
        const softwareTypeById = new Map();
        if (rawItems.length > 0) {
            const ids = rawItems.map(it => it.softwareId);
            const [softwareRows] = await pool.query(`SELECT id, license_type FROM lic_software_catalog WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
            softwareRows.forEach(s => softwareTypeById.set(s.id, s.license_type));
            if (rawItems.some(it => !softwareTypeById.has(it.softwareId))) {
                return res.status(400).json({ error: 'Có phần mềm không tồn tại trong danh mục.' });
            }
        }
        // Phần mềm Vĩnh viễn (PERPETUAL) không cần Ngày hết hạn — các loại còn
        // lại vẫn bắt buộc nhập như trước, TRỪ Kỳ mua mới (NEW) — hạng mục kỳ
        // mua mới chưa biết trước hạn (Ngày hết hạn được nhập lúc Phát hành).
        const normalizedItems = [];
        for (const it of rawItems) {
            const isPerpetual = softwareTypeById.get(it.softwareId) === 'PERPETUAL';
            let expiryDate = null;
            if (!isPerpetual && roundType === 'RENEWAL') {
                if (!validDateStr(it.rawExpiryDate)) return res.status(400).json({ error: `Dòng ${it.line}: Ngày hết hạn không hợp lệ.` });
                expiryDate = it.rawExpiryDate;
            } else if (!isPerpetual && it.rawExpiryDate && validDateStr(it.rawExpiryDate)) {
                expiryDate = it.rawExpiryDate;
            }
            normalizedItems.push({ softwareId: it.softwareId, unitPrice: it.unitPrice, expiryDate });
        }

        let roundId;
        try {
            const [result] = await pool.query(
                'INSERT INTO lic_purchase_rounds (name, note, status, created_at, budget_round_id, scope_type, scope_id, round_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [name, note || null, 'OPEN', new Date().toISOString(), budgetRoundId, scopeType, scopeId, roundType]
            );
            roundId = result.insertId;
            if (normalizedItems.length > 0) {
                await pool.query(
                    'INSERT INTO lic_purchase_round_items (round_id, software_id, unit_price, expiry_date) VALUES ?',
                    [normalizedItems.map(it => [roundId, it.softwareId, it.unitPrice, it.expiryDate])]
                );
            }
        } catch (insertErr) {
            if (roundId) await pool.query('DELETE FROM lic_purchase_rounds WHERE id = ?', [roundId]).catch(() => {});
            throw insertErr;
        }

        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_ROUND', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Tạo kỳ mua bản quyền [${name}] với ${normalizedItems.length} phần mềm.` });
        res.json({ success: true, id: roundId });
    } catch (err) {
        console.error('❌ Lỗi tạo kỳ mua bản quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/rounds/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const status = String((req.body && req.body.status) || '').trim().toUpperCase();
        if (!['OPEN', 'CLOSED'].includes(status)) return res.status(400).json({ error: 'Trạng thái không hợp lệ.' });
        const [result] = await pool.query('UPDATE lic_purchase_rounds SET status = ? WHERE id = ?', [status, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy kỳ mua.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_ROUND_STATUS', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Kỳ mua #${id}`, description: `Đổi trạng thái kỳ mua #${id} thành ${status}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi cập nhật kỳ mua:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/rounds/:id/items', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const softwareId = Number(req.body && req.body.softwareId);
        const unitPrice = Number(req.body && req.body.unitPrice);
        const rawExpiryDate = String((req.body && req.body.expiryDate) || '').trim();
        if (!softwareId) return res.status(400).json({ error: 'Vui lòng chọn Phần mềm.' });
        if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Đơn giá không hợp lệ.' });

        const [roundRows] = await pool.query('SELECT id, status, round_type FROM lic_purchase_rounds WHERE id = ?', [id]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ mua.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ mua đã đóng, không thể thêm phần mềm.' });
        const [softwareRows] = await pool.query('SELECT id, name, license_type FROM lic_software_catalog WHERE id = ?', [softwareId]);
        if (!softwareRows[0]) return res.status(400).json({ error: 'Phần mềm không tồn tại.' });
        const [dupRows] = await pool.query('SELECT id FROM lic_purchase_round_items WHERE round_id = ? AND software_id = ?', [id, softwareId]);
        if (dupRows[0]) return res.status(400).json({ error: 'Phần mềm này đã có trong kỳ mua.' });

        // Kỳ mua mới (NEW) không bắt buộc Ngày hết hạn ở bước này — hạn sẽ được
        // nhập trực tiếp lúc Phát hành.
        const isPerpetual = softwareRows[0].license_type === 'PERPETUAL';
        let expiryDate = null;
        if (!isPerpetual && roundRows[0].round_type === 'RENEWAL') {
            if (!validDateStr(rawExpiryDate)) return res.status(400).json({ error: 'Ngày hết hạn không hợp lệ.' });
            expiryDate = rawExpiryDate;
        } else if (!isPerpetual && rawExpiryDate && validDateStr(rawExpiryDate)) {
            expiryDate = rawExpiryDate;
        }

        const [result] = await pool.query(
            'INSERT INTO lic_purchase_round_items (round_id, software_id, unit_price, expiry_date) VALUES (?, ?, ?, ?)',
            [id, softwareId, unitPrice, expiryDate]
        );
        await writeAuditLog({ module: 'LICENSE', actionType: 'ADD_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: softwareRows[0].name, description: `Thêm phần mềm [${softwareRows[0].name}] vào kỳ mua #${id}, đơn giá ${unitPrice}${expiryDate ? `, hạn ${expiryDate}` : ' (license vĩnh viễn)'}.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi thêm phần mềm vào kỳ mua:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Sửa 1 hạng mục kỳ mua đã tạo (trước đây chỉ thêm/xóa được — giống lỗi đã
// sửa ở kỳ ngân sách, xem PUT .../budget-rounds/:roundId/items/:itemId).
// Chỉ cho sửa unitPrice/expiryDate (không cho đổi phần mềm — coi như xóa+tạo
// mới, đã có sẵn đường đó). Áp dụng đúng điều kiện chặn như xóa: kỳ phải còn
// OPEN, và hạng mục chưa có công ty nào đăng ký (nếu đã có, số liệu đăng ký
// cũ sẽ không còn khớp với đơn giá/hạn mới).
app.put('/api/license/rounds/:roundId/items/:itemId', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { roundId, itemId } = req.params;
        const unitPrice = Number(req.body && req.body.unitPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Đơn giá không hợp lệ.' });
        const rawExpiryDate = String((req.body && req.body.expiryDate) || '').trim();

        const [itemRows] = await pool.query('SELECT id, software_id FROM lic_purchase_round_items WHERE id = ? AND round_id = ?', [itemId, roundId]);
        if (!itemRows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục trong kỳ mua.' });
        const [roundRows] = await pool.query('SELECT status, round_type FROM lic_purchase_rounds WHERE id = ?', [roundId]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ mua.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ mua đã đóng, không thể sửa hạng mục.' });
        const [regRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_purchase_registrations WHERE round_item_id = ?', [itemId]);
        if (regRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể sửa — đã có công ty đăng ký mua phần mềm này trong kỳ.' });
        const [softwareRows] = await pool.query('SELECT license_type FROM lic_software_catalog WHERE id = ?', [itemRows[0].software_id]);
        const isPerpetual = softwareRows[0] && softwareRows[0].license_type === 'PERPETUAL';
        let expiryDate = null;
        if (!isPerpetual && roundRows[0].round_type === 'RENEWAL') {
            if (!validDateStr(rawExpiryDate)) return res.status(400).json({ error: 'Ngày hết hạn không hợp lệ.' });
            expiryDate = rawExpiryDate;
        } else if (!isPerpetual && rawExpiryDate && validDateStr(rawExpiryDate)) {
            expiryDate = rawExpiryDate;
        }

        await pool.query('UPDATE lic_purchase_round_items SET unit_price = ?, expiry_date = ? WHERE id = ?', [unitPrice, expiryDate, itemId]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Hạng mục #${itemId}`, description: `Cập nhật hạng mục #${itemId} trong kỳ mua #${roundId}: đơn giá ${unitPrice}${expiryDate ? `, hạn ${expiryDate}` : ''}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi sửa hạng mục kỳ mua:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Gửi bổ sung sửa giá 1 hạng mục kỳ mua ĐÃ có công ty đăng ký — PUT
// .../items/:itemId ở trên khóa hoàn toàn ngay khi có bất kỳ đăng ký nào tham
// chiếu (tránh sửa giá "chui" sau khi công ty đã đăng ký theo giá cũ). Endpoint
// này mở lại đường sửa giá khi CẦN báo giá lại thật, với ranh giới: KHÔNG được
// đụng tới hạng mục đã có đăng ký ISSUED (đã phát hành license theo giá cũ —
// coi như giao dịch đã hoàn tất, không thể sửa ngược thời gian). Các đăng ký
// PENDING/APPROVED (chưa phát hành) được tính lại Thành tiền theo giá mới;
// đăng ký APPROVED bị chuyển về PENDING (mất trạng thái duyệt cũ, xóa
// decided_by/decided_at) để người duyệt xem lại theo giá mới — đúng yêu cầu
// nghiệp vụ "sửa giá xong thì gửi lại phê duyệt".
app.post('/api/license/rounds/:roundId/items/:itemId/request-supplement', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { roundId, itemId } = req.params;
        const unitPrice = Number(req.body && req.body.unitPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Đơn giá không hợp lệ.' });
        const rawExpiryDate = String((req.body && req.body.expiryDate) || '').trim();
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Vui lòng nhập lý do sửa giá.' });
        if (reason.length > 400) return res.status(400).json({ error: 'Lý do quá dài (tối đa 400 ký tự).' });

        const [itemRows] = await pool.query('SELECT id, software_id FROM lic_purchase_round_items WHERE id = ? AND round_id = ?', [itemId, roundId]);
        if (!itemRows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục trong kỳ mua.' });
        const [roundRows] = await pool.query('SELECT status, round_type FROM lic_purchase_rounds WHERE id = ?', [roundId]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ mua.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ mua đã đóng, không thể sửa hạng mục.' });

        // (Phát hành nhiều đợt) Khóa ngay khi đã phát hành BẤT KỲ số lượng nào
        // (issued_quantity > 0) — không chỉ khi status đã chuyển hẳn ISSUED
        // (đủ 100%) — nếu không, 1 đăng ký đang phát hành dở (VD duyệt 10, đã
        // phát hành 4/10, còn 6 chưa phát hành) vẫn bị coi là "chưa phát hành
        // gì" và cho sửa giá, trong khi 4 cái đã lỡ tính theo giá cũ.
        const [issuedRows] = await pool.query(
            "SELECT COUNT(*) AS cnt FROM lic_purchase_registrations WHERE round_item_id = ? AND (status = 'ISSUED' OR issued_quantity > 0)",
            [itemId]
        );
        if (issuedRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể sửa — đã có đăng ký được phát hành license theo giá cũ trong hạng mục này.' });

        const [softwareRows] = await pool.query('SELECT license_type FROM lic_software_catalog WHERE id = ?', [itemRows[0].software_id]);
        const isPerpetual = softwareRows[0] && softwareRows[0].license_type === 'PERPETUAL';
        let expiryDate = null;
        if (!isPerpetual && roundRows[0].round_type === 'RENEWAL') {
            if (!validDateStr(rawExpiryDate)) return res.status(400).json({ error: 'Ngày hết hạn không hợp lệ.' });
            expiryDate = rawExpiryDate;
        } else if (!isPerpetual && rawExpiryDate && validDateStr(rawExpiryDate)) {
            expiryDate = rawExpiryDate;
        }

        const conn = await pool.getConnection();
        let affectedApproved = 0, affectedPending = 0, skipped = 0;
        try {
            await conn.beginTransaction();
            await conn.query('UPDATE lic_purchase_round_items SET unit_price = ?, expiry_date = ? WHERE id = ?', [unitPrice, expiryDate, itemId]);

            // Khóa toàn bộ đăng ký PENDING/APPROVED liên quan TRƯỚC khi tính lại
            // — chống 2 request gửi bổ sung/duyệt chạy song song đọc trùng dữ liệu cũ.
            const [regRows] = await conn.query("SELECT * FROM lic_purchase_registrations WHERE round_item_id = ? AND status IN ('PENDING','APPROVED') FOR UPDATE", [itemId]);
            for (const reg of regRows) {
                const newTotal = Number(reg.requested_quantity) * unitPrice;
                if (reg.status === 'APPROVED') {
                    // pending_key có ràng buộc UNIQUE khi status=PENDING — trường hợp
                    // hiếm gặp công ty này đã tự tạo 1 đăng ký PENDING MỚI cho cùng
                    // hạng mục (được phép vì kiểm tra trùng chỉ chặn theo PENDING, đăng
                    // ký cũ lúc đó đã APPROVED) thì bỏ qua, không tự ý xử lý thay.
                    const newPendingKey = `${reg.round_id}:${reg.round_item_id}:${reg.company_id}`;
                    try {
                        await conn.query(
                            "UPDATE lic_purchase_registrations SET unit_price = ?, total_amount = ?, status = 'PENDING', decided_by = NULL, decided_at = NULL, pending_key = ? WHERE id = ?",
                            [unitPrice, newTotal, newPendingKey, reg.id]
                        );
                        affectedApproved++;
                    } catch (e) {
                        if (e.code === 'ER_DUP_ENTRY') { skipped++; continue; }
                        throw e;
                    }
                } else {
                    await conn.query('UPDATE lic_purchase_registrations SET unit_price = ?, total_amount = ? WHERE id = ?', [unitPrice, newTotal, reg.id]);
                    affectedPending++;
                }
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }

        await writeAuditLog({ module: 'LICENSE', actionType: 'REQUEST_SUPPLEMENT_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Hạng mục #${itemId}`, description: `Gửi bổ sung sửa giá hạng mục #${itemId} trong kỳ mua #${roundId}: đơn giá mới ${unitPrice}${expiryDate ? `, hạn ${expiryDate}` : ''}. Lý do: ${reason}. Chuyển lại chờ duyệt ${affectedApproved} đăng ký, cập nhật ${affectedPending} đăng ký đang chờ${skipped ? `, bỏ qua ${skipped} đăng ký (trùng khóa chờ duyệt)` : ''}.` });
        res.json({ success: true, affectedApproved, affectedPending, skipped });
    } catch (err) {
        console.error('❌ Lỗi gửi bổ sung sửa giá hạng mục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Giá ngân sách tham chiếu cho 1 phần mềm trong kỳ mua — khớp theo TÊN
// phần mềm với các dòng Ngân sách (module Ngân sách thật, budget2_lines) đã
// duyệt ở giai đoạn "Phê duyệt" (stage=APPROVED, status=APPROVED), đúng năm
// hiện tại, và đúng công ty nếu kỳ mua có giới hạn phạm vi — KHÔNG đổi schema
// Ngân sách (không thêm cột liên kết phần mềm), chỉ đọc tham chiếu để hiển thị.
app.get('/api/license/rounds/:roundId/budget-price-reference', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { roundId } = req.params;
        const softwareId = Number(req.query.softwareId);
        if (!softwareId) return res.status(400).json({ error: 'Thiếu phần mềm.' });
        const [roundRows] = await pool.query('SELECT scope_type, scope_id FROM lic_purchase_rounds WHERE id = ?', [roundId]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ mua.' });
        const [swRows] = await pool.query('SELECT name FROM lic_software_catalog WHERE id = ?', [softwareId]);
        if (!swRows[0]) return res.status(404).json({ error: 'Không tìm thấy phần mềm.' });

        let companyId = null;
        if (roundRows[0].scope_type === 'COMPANY') companyId = roundRows[0].scope_id;
        else if (roundRows[0].scope_type === 'ORG_UNIT') {
            const [ouRows] = await pool.query('SELECT company_id FROM lic_org_units WHERE id = ?', [roundRows[0].scope_id]);
            companyId = ouRows[0] ? ouRows[0].company_id : null;
        }

        const year = new Date().getFullYear();
        const params = [`%${swRows[0].name}%`, year];
        let sql = `SELECT id, unit_price, budget_year, company_id FROM budget2_lines
                    WHERE item_category = 'SOFTWARE' AND stage = 'APPROVED' AND status = 'APPROVED' AND content LIKE ? AND budget_year = ?`;
        if (companyId) { sql += ' AND company_id = ?'; params.push(companyId); }
        sql += ' ORDER BY id DESC LIMIT 1';
        const [matchRows] = await pool.query(sql, params);
        if (!matchRows[0]) return res.json({ found: false });
        res.json({ found: true, unitPrice: Number(matchRows[0].unit_price), budgetYear: matchRows[0].budget_year });
    } catch (err) {
        console.error('❌ Lỗi tra giá ngân sách tham chiếu:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/rounds/:roundId/items/:itemId', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { roundId, itemId } = req.params;
        const [itemRows] = await pool.query('SELECT id FROM lic_purchase_round_items WHERE id = ? AND round_id = ?', [itemId, roundId]);
        if (!itemRows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục trong kỳ mua.' });
        const [regRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_purchase_registrations WHERE round_item_id = ?', [itemId]);
        if (regRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — đã có công ty đăng ký mua phần mềm này trong kỳ.' });
        await pool.query('DELETE FROM lic_purchase_round_items WHERE id = ?', [itemId]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Hạng mục #${itemId}`, description: `Xóa hạng mục #${itemId} khỏi kỳ mua #${roundId}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa hạng mục kỳ mua:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Xóa nguyên 1 Kỳ mua (dùng khi tạo nhầm) — CHẶN nếu đã có bất kỳ đăng ký nào
// (kể cả PENDING) để không mất dữ liệu công ty đã đăng ký; admin phải tự xóa/
// từ chối đăng ký trước nếu thực sự muốn xóa cả kỳ. Xóa cascade các hạng mục
// (round_items) của kỳ vì lúc này chắc chắn chưa có đăng ký nào tham chiếu.
app.delete('/api/license/rounds/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [roundRows] = await pool.query('SELECT id, name FROM lic_purchase_rounds WHERE id = ?', [id]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ mua.' });
        const [regRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_purchase_registrations WHERE round_id = ?', [id]);
        if (regRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — kỳ mua này đã có công ty đăng ký. Hãy xóa/từ chối các đăng ký trước.' });
        await pool.query('DELETE FROM lic_purchase_round_items WHERE round_id = ?', [id]);
        await pool.query('DELETE FROM lic_purchase_rounds WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_ROUND', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: roundRows[0].name, description: `Xóa kỳ mua [${roundRows[0].name}] (#${id}) do tạo nhầm.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa kỳ mua:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Đăng ký mua bản quyền (công ty đăng ký nhu cầu + Admin duyệt/từ chối) ---
// 1 công ty đăng ký NHIỀU phần mềm cùng lúc (items) cho 1 kỳ mua — validate
// toàn bộ trước, ghi bằng 1 câu INSERT nhiều dòng (thành công/thất bại cùng
// lúc, không tạo dở dang nếu 1 dòng lỗi).
app.post('/api/license/registrations', requireAuth, async (req, res) => {
    try {
        const roundId = Number(req.body && req.body.roundId);
        const companyId = Number(req.body && req.body.companyId);
        const note = String((req.body && req.body.note) || '').trim();
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        if (!roundId) return res.status(400).json({ error: 'Vui lòng chọn Kỳ mua.' });
        if (!companyId) return res.status(400).json({ error: 'Vui lòng chọn Công ty.' });
        if (items.length === 0) return res.status(400).json({ error: 'Vui lòng thêm ít nhất 1 phần mềm để đăng ký.' });
        if (items.length > 200) return res.status(400).json({ error: 'Số lượng phần mềm trong 1 lần đăng ký không được vượt quá 200.' });

        const [roundRows] = await pool.query('SELECT id, status, budget_round_id, scope_type, scope_id FROM lic_purchase_rounds WHERE id = ?', [roundId]);
        if (!roundRows[0]) return res.status(400).json({ error: 'Kỳ mua không tồn tại.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ mua đã đóng, không thể đăng ký.' });
        const [companyRows] = await pool.query('SELECT id, name FROM lic_companies WHERE id = ?', [companyId]);
        if (!companyRows[0]) return res.status(400).json({ error: 'Công ty không tồn tại.' });

        const isAdmin = !!(req.user.perms && (req.user.perms.admin || req.user.perms.licenseManager));
        if (!isAdmin) {
            const userScope = getUserLicenseScope(req.user);
            const [allOrgUnitsRows] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
            const roundScope = roundRows[0].scope_type ? { type: roundRows[0].scope_type, id: roundRows[0].scope_id } : null;
            const allowed = userCanActOnTarget({ isAdmin, userScope, roundScope, allOrgUnits: allOrgUnitsRows, targetCompanyId: companyId, targetOrgUnitId: null });
            if (!allowed) return res.status(403).json({ error: 'Bạn không có quyền đăng ký mua cho công ty này trong kỳ mua này.' });
        }

        const roundItemIdSet = new Set();
        const normalizedItems = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i] || {};
            const roundItemId = Number(it.roundItemId);
            const requestedQuantity = Number(it.requestedQuantity);
            if (!roundItemId) return res.status(400).json({ error: `Dòng ${i + 1}: vui lòng chọn Phần mềm.` });
            if (roundItemIdSet.has(roundItemId)) return res.status(400).json({ error: `Dòng ${i + 1}: phần mềm này đã được đăng ký ở dòng khác.` });
            roundItemIdSet.add(roundItemId);
            if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 5000) return res.status(400).json({ error: `Dòng ${i + 1}: Số lượng phải là số nguyên từ 1 đến 5000.` });
            normalizedItems.push({ roundItemId, requestedQuantity });
        }

        const itemIds = normalizedItems.map(it => it.roundItemId);
        const [itemRows] = await pool.query(
            `SELECT * FROM lic_purchase_round_items WHERE round_id = ? AND id IN (${itemIds.map(() => '?').join(',')})`,
            [roundId, ...itemIds]
        );
        const itemsById = new Map(itemRows.map(r => [r.id, r]));
        if (normalizedItems.some(it => !itemsById.has(it.roundItemId))) {
            return res.status(400).json({ error: 'Có hạng mục phần mềm không thuộc kỳ mua này.' });
        }

        // Chống double-submit (double-click, gửi 2 tab): không cho tạo đăng ký
        // PENDING trùng (round_id, round_item_id, company_id) — trước đây không
        // kiểm tra, 2 đăng ký PENDING trùng có thể bị Admin duyệt cả 2, làm tăng
        // gấp đôi số lượng "đã duyệt" so với nhu cầu thật.
        const [dupPendingRows] = await pool.query(
            `SELECT round_item_id FROM lic_purchase_registrations
             WHERE round_id = ? AND company_id = ? AND status = 'PENDING' AND round_item_id IN (${itemIds.map(() => '?').join(',')})`,
            [roundId, companyId, ...itemIds]
        );
        if (dupPendingRows.length > 0) {
            return res.status(400).json({ error: 'Công ty này đã có đăng ký đang chờ duyệt cho (các) phần mềm đã chọn trong kỳ mua này — vui lòng chờ xử lý xong trước khi tạo đăng ký mới.' });
        }

        const softwareIds = itemRows.map(r => r.software_id);
        const [usageRows] = await pool.query(
            `SELECT software_id, COUNT(*) AS cnt FROM lic_license_codes WHERE company_id = ? AND software_id IN (${softwareIds.map(() => '?').join(',')}) GROUP BY software_id`,
            [companyId, ...softwareIds]
        );
        const usageBySoftware = new Map(usageRows.map(r => [r.software_id, r.cnt]));

        // Nếu Kỳ mua này có liên kết Kỳ ngân sách: tra thêm số lượng đã được
        // DUYỆT ở bước dự trù (cộng dồn mọi đơn vị trực thuộc của công ty đang
        // đăng ký) theo từng phần mềm, để hiển thị cột "Ngân sách" tham chiếu.
        // Không liên kết thì budget_quantity = NULL (ẩn cột, không phải 0).
        let budgetBySoftware = new Map();
        if (roundRows[0].budget_round_id) {
            const [budgetUsageRows] = await pool.query(
                `SELECT bi.software_id, SUM(br.requested_quantity) AS cnt
                 FROM lic_budget_registrations br
                 JOIN lic_budget_round_items bi ON bi.id = br.round_item_id
                 JOIN lic_org_units u ON u.id = br.org_unit_id
                 WHERE br.round_id = ? AND br.status = 'APPROVED' AND u.company_id = ?
                   AND bi.software_id IN (${softwareIds.map(() => '?').join(',')})
                 GROUP BY bi.software_id`,
                [roundRows[0].budget_round_id, companyId, ...softwareIds]
            );
            budgetBySoftware = new Map(budgetUsageRows.map(r => [r.software_id, Number(r.cnt) || 0]));
        }

        const insertValues = normalizedItems.map(it => {
            const item = itemsById.get(it.roundItemId);
            const currentQuantity = usageBySoftware.get(item.software_id) || 0;
            const unitPrice = Number(item.unit_price);
            const totalAmount = it.requestedQuantity * unitPrice;
            const budgetQuantity = roundRows[0].budget_round_id ? (budgetBySoftware.get(item.software_id) ?? 0) : null;
            const pendingKey = `${roundId}:${it.roundItemId}:${companyId}`;
            return [roundId, it.roundItemId, companyId, currentQuantity, it.requestedQuantity, unitPrice, totalAmount, item.expiry_date, 'PENDING', note || null, new Date().toISOString(), budgetQuantity, req.user.username, pendingKey];
        });

        // Kiểm tra SELECT ở trên chỉ là "cản trước" cho UX nhanh — bảo đảm THẬT
        // sự chống race condition nằm ở ràng buộc UNIQUE(pending_key) dưới đây
        // (xác nhận qua kiểm thử tải đồng thời thật: request tuần tự cách nhau
        // không phát hiện được, nhưng Promise.all đồng thời tạo nhiều bản ghi
        // PENDING trùng nếu thiếu ràng buộc CSDL này).
        try {
            await pool.query(
                'INSERT INTO lic_purchase_registrations (round_id, round_item_id, company_id, current_quantity, requested_quantity, unit_price, total_amount, expiry_date, status, note, created_at, budget_quantity, created_by, pending_key) VALUES ?',
                [insertValues]
            );
        } catch (insertErr) {
            if (insertErr.code === 'ER_DUP_ENTRY') {
                return res.status(400).json({ error: 'Công ty này đã có đăng ký đang chờ duyệt cho (các) phần mềm đã chọn trong kỳ mua này — vui lòng chờ xử lý xong trước khi tạo đăng ký mới.' });
            }
            throw insertErr;
        }
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: companyRows[0].name, description: `Công ty [${companyRows[0].name}] đăng ký mua ${normalizedItems.length} phần mềm (kỳ mua #${roundId}), chờ duyệt.` });
        res.json({ success: true, count: normalizedItems.length });
    } catch (err) {
        console.error('❌ Lỗi tạo đăng ký mua bản quyền:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/registrations/:id/approve', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Đăng ký này đã được xử lý.' });
        if (rows[0].created_by && rows[0].created_by === req.user.username) return res.status(403).json({ error: 'Không thể tự duyệt đăng ký do chính mình tạo — cần một Admin/Người duyệt License khác duyệt.' });
        // Race condition: trước đây chỉ SELECT-rồi-check-status-ở-JS rồi UPDATE
        // không điều kiện — 2 request duyệt/từ chối gần như đồng thời cùng đọc
        // PENDING trước khi cái nào ghi trước có thể ghi đè lẫn nhau. Thêm
        // `AND status = 'PENDING'` vào chính câu UPDATE để chỉ request đến
        // trước mới thắng, kiểm tra affectedRows để phát hiện request đến sau.
        // pending_key phải về NULL khi rời PENDING — nếu không, công ty này sẽ
        // không bao giờ đăng ký lại được đúng phần mềm đó ở kỳ sau (ràng buộc
        // UNIQUE(pending_key) coi bản ghi đã duyệt vẫn "đang chiếm" khóa).
        const [upd] = await pool.query("UPDATE lic_purchase_registrations SET status = ?, decided_by = ?, decided_at = ?, pending_key = NULL WHERE id = ? AND status = 'PENDING'", ['APPROVED', req.user.username, new Date().toISOString(), id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đăng ký này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'APPROVE_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Duyệt đăng ký mua bản quyền #${id}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi duyệt đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/registrations/:id/reject', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Đăng ký này đã được xử lý.' });
        const [upd] = await pool.query("UPDATE lic_purchase_registrations SET status = ?, decided_by = ?, decided_at = ?, pending_key = NULL WHERE id = ? AND status = 'PENDING'", ['REJECTED', req.user.username, new Date().toISOString(), id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đăng ký này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'REJECT_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Từ chối đăng ký mua bản quyền #${id}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Yêu cầu bổ sung thông tin cho 1 đăng ký đang chờ duyệt — mở khóa PUT
// .../registrations/:id đúng 1 lần (đặt edit_requested = 1) để người tạo (hoặc
// bất kỳ ai có quyền License) sửa lại số lượng/ghi chú, PUT sẽ tự khóa lại
// ngay sau khi sửa xong. Cơ chế mirror y hệt Ngân sách (budget2_lines), xem
// chú thích đầy đủ ở POST /api/budget2/lines/:id/request-supplement-proposal —
// vì đăng ký mua License không có giai đoạn Nháp/Gửi phê duyệt riêng (tạo
// xong là PENDING luôn), đây là cách DUY NHẤT để sửa lại 1 đăng ký đã tạo.
app.post('/api/license/registrations/:id/request-supplement', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Vui lòng nhập nội dung cần bổ sung.' });
        if (reason.length > 400) return res.status(400).json({ error: 'Nội dung cần bổ sung quá dài (tối đa 400 ký tự).' });
        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Đăng ký này đã được xử lý.' });
        // Admin miễn trừ chặn tự thao tác — xem chú thích đầy đủ ở
        // .../budget2/lines/:id/request-supplement-proposal.
        if (rows[0].created_by && rows[0].created_by === req.user.username && !req.user.perms.admin) return res.status(403).json({ error: 'Không thể tự yêu cầu bổ sung đăng ký do chính mình tạo.' });
        const stamp = `[Yêu cầu bổ sung - ${new Date().toLocaleString('vi-VN')} - ${req.user.name}] ${reason}`;
        const newNote = rows[0].note ? `${rows[0].note}\n${stamp}` : stamp;
        if (newNote.length > 500) return res.status(400).json({ error: 'Ghi chú đã gần đầy, không đủ chỗ để thêm yêu cầu bổ sung — hãy rút gọn nội dung.' });
        const [upd] = await pool.query("UPDATE lic_purchase_registrations SET edit_requested = 1, note = ? WHERE id = ? AND status = 'PENDING'", [newNote, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đăng ký này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'REQUEST_SUPPLEMENT_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Yêu cầu bổ sung thông tin cho đăng ký mua bản quyền #${id}: ${reason}` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi yêu cầu bổ sung đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Đính chính đăng ký mua SAU KHI đã phát hành — khác hẳn "Yêu cầu bổ
// sung" ở trên (chỉ áp dụng khi PENDING): áp dụng được ở BẤT KỲ trạng thái
// nào (PENDING/APPROVED/ISSUED), vì giá hóa đơn thực tế có thể khác giá đã
// đăng ký, kể cả sau khi đã phát hành license thật. Luồng 2 bước RIÊNG: ai
// có quyền License đề xuất giá/số lượng mới (set correction_*), rồi 1 người
// khác duyệt (.../approve-correction) hoặc từ chối (.../reject-correction)
// mới thực sự áp dụng vào unit_price/requested_quantity — KHÔNG sửa trực
// tiếp ngay như PUT ở dưới (đây là sửa dữ liệu TÀI CHÍNH ĐÃ CHỐT, luôn cần
// duyệt lại, không có khái niệm "tự sửa xong là xong" như edit_requested).
app.post('/api/license/registrations/:id/request-correction', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Vui lòng nhập lý do đính chính.' });
        if (reason.length > 500) return res.status(400).json({ error: 'Lý do quá dài (tối đa 500 ký tự).' });

        const hasUnitPrice = req.body && req.body.unitPrice !== undefined && req.body.unitPrice !== null && req.body.unitPrice !== '';
        const hasQuantity = req.body && req.body.requestedQuantity !== undefined && req.body.requestedQuantity !== null && req.body.requestedQuantity !== '';
        if (!hasUnitPrice && !hasQuantity) return res.status(400).json({ error: 'Vui lòng nhập ít nhất 1 trong 2: Đơn giá mới hoặc Số lượng mới.' });

        let unitPrice = null, requestedQuantity = null;
        if (hasUnitPrice) {
            unitPrice = Number(req.body.unitPrice);
            if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Đơn giá không hợp lệ.' });
            if (unitPrice > 1e12) return res.status(400).json({ error: 'Đơn giá vượt quá giới hạn cho phép.' });
        }

        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        const reg = rows[0];
        if (reg.status === 'REJECTED') return res.status(400).json({ error: 'Đăng ký đã bị từ chối, không đính chính được.' });

        if (hasQuantity) {
            const issuedQty = reg.issued_quantity || 0;
            if (issuedQty >= reg.requested_quantity) return res.status(400).json({ error: 'Đã phát hành đủ số lượng đăng ký — không thể sửa số lượng, vui lòng tạo đăng ký mua mới nếu cần thêm.' });
            requestedQuantity = Number(req.body.requestedQuantity);
            if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 5000) return res.status(400).json({ error: 'Số lượng phải là số nguyên từ 1 đến 5000.' });
            if (requestedQuantity < issuedQty) return res.status(400).json({ error: `Số lượng mới không được nhỏ hơn số đã phát hành thật (${issuedQty}).` });
        }

        // Phạm vi: cùng kiểm tra như sửa đăng ký (PUT .../registrations/:id ở dưới).
        const isAdmin = !!(req.user.perms && (req.user.perms.admin || req.user.perms.licenseManager));
        if (!isAdmin) {
            const [roundRows] = await pool.query('SELECT scope_type, scope_id FROM lic_purchase_rounds WHERE id = ?', [reg.round_id]);
            const userScope = getUserLicenseScope(req.user);
            const [allOrgUnitsRows] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
            const roundScope = roundRows[0] && roundRows[0].scope_type ? { type: roundRows[0].scope_type, id: roundRows[0].scope_id } : null;
            const allowed = userCanActOnTarget({ isAdmin, userScope, roundScope, allOrgUnits: allOrgUnitsRows, targetCompanyId: reg.company_id, targetOrgUnitId: null });
            if (!allowed) return res.status(403).json({ error: 'Bạn không có quyền đính chính đăng ký của công ty này.' });
        }

        await pool.query(
            'UPDATE lic_purchase_registrations SET correction_unit_price = ?, correction_requested_quantity = ?, correction_reason = ?, correction_requested_by = ?, correction_requested_at = ? WHERE id = ?',
            [unitPrice, requestedQuantity, reason, req.user.username, new Date().toISOString(), id]
        );
        await writeAuditLog({ module: 'LICENSE', actionType: 'REQUEST_CORRECTION_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Đề xuất đính chính đăng ký mua bản quyền #${id}: ${hasUnitPrice ? `đơn giá ${reg.unit_price} → ${unitPrice}` : ''}${hasUnitPrice && hasQuantity ? ', ' : ''}${hasQuantity ? `số lượng ${reg.requested_quantity} → ${requestedQuantity}` : ''}. Lý do: ${reason}` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi đề xuất đính chính đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/registrations/:id/approve-correction', requireAuth, requireLicenseApproveOrSelfOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        const reg = rows[0];
        if (!reg.correction_requested_by) return res.status(400).json({ error: 'Đăng ký này không có đính chính nào đang chờ duyệt.' });

        // (Quyền "Tự phê duyệt đính chính License" — licenseSelfApprove) Quyền
        // RIÊNG, ĐỘC LẬP hoàn toàn với Admin/licenseApprover — PHẢI có đúng cờ
        // này (không xét req.user.perms.admin) mới tự duyệt được đính chính do
        // chính mình đề xuất. Đính chính của NGƯỜI KHÁC vẫn theo quy tắc cũ
        // (Admin hoặc licenseApprover).
        if (reg.correction_requested_by === req.user.username) {
            if (!req.user.perms.licenseSelfApprove) return res.status(403).json({ error: 'Không thể tự duyệt đính chính do chính mình đề xuất — cần được cấp quyền "Tự phê duyệt đính chính License".' });
        } else if (!req.user.perms.admin && !req.user.perms.licenseApprover) {
            return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người duyệt License để duyệt đính chính của người khác.' });
        }

        const newUnitPrice = reg.correction_unit_price !== null ? Number(reg.correction_unit_price) : Number(reg.unit_price);
        const newQuantity = reg.correction_requested_quantity !== null ? reg.correction_requested_quantity : reg.requested_quantity;
        // Kiểm tra lại mốc "đã phát hành đủ" ngay trước khi áp dụng (phòng khi
        // đã phát hành thêm từ lúc đề xuất tới lúc duyệt) — không áp dụng số
        // lượng mới nếu lúc này đã phát hành đủ rồi.
        if (reg.correction_requested_quantity !== null && (reg.issued_quantity || 0) >= reg.requested_quantity) {
            return res.status(400).json({ error: 'Đăng ký đã phát hành đủ số lượng từ lúc đề xuất đính chính tới nay — không áp dụng được phần đính chính số lượng. Vui lòng từ chối đính chính này và đề xuất lại nếu chỉ cần sửa giá.' });
        }
        const newTotalAmount = newUnitPrice * newQuantity;

        const [upd] = await pool.query(
            `UPDATE lic_purchase_registrations SET unit_price = ?, requested_quantity = ?, total_amount = ?,
                correction_unit_price = NULL, correction_requested_quantity = NULL, correction_reason = NULL, correction_requested_by = NULL, correction_requested_at = NULL
             WHERE id = ? AND correction_requested_by = ?`,
            [newUnitPrice, newQuantity, newTotalAmount, id, reg.correction_requested_by]
        );
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đính chính này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'APPROVE_CORRECTION_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Duyệt đính chính đăng ký mua bản quyền #${id}: đơn giá ${reg.unit_price} → ${newUnitPrice}, số lượng ${reg.requested_quantity} → ${newQuantity}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi duyệt đính chính đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/registrations/:id/reject-correction', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        const reg = rows[0];
        if (!reg.correction_requested_by) return res.status(400).json({ error: 'Đăng ký này không có đính chính nào đang chờ duyệt.' });
        const [upd] = await pool.query(
            `UPDATE lic_purchase_registrations SET correction_unit_price = NULL, correction_requested_quantity = NULL, correction_reason = NULL, correction_requested_by = NULL, correction_requested_at = NULL
             WHERE id = ? AND correction_requested_by = ?`,
            [id, reg.correction_requested_by]
        );
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đính chính này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'REJECT_CORRECTION_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Từ chối đính chính đăng ký mua bản quyền #${id} (đề xuất bởi ${reg.correction_requested_by}).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối đính chính đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Sửa lại 1 đăng ký đang chờ duyệt — CHỈ cho phép khi edit_requested = 1 (vừa
// được người duyệt yêu cầu bổ sung, xem endpoint ở trên). Chỉ cho sửa số
// lượng/ghi chú, không cho đổi phần mềm/công ty/kỳ mua (đổi "bản chất" đăng
// ký nên coi như từ chối rồi tạo lại). Tự khóa lại (edit_requested về 0)
// ngay sau khi sửa xong.
app.put('/api/license/registrations/:id', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const requestedQuantity = Number(req.body && req.body.requestedQuantity);
        const note = String((req.body && req.body.note) || '').trim();
        if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 5000) return res.status(400).json({ error: 'Số lượng phải là số nguyên từ 1 đến 5000.' });
        if (note.length > 500) return res.status(400).json({ error: 'Ghi chú quá dài (tối đa 500 ký tự).' });

        const [rows] = await pool.query('SELECT * FROM lic_purchase_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đăng ký.' });
        const reg = rows[0];
        if (reg.status !== 'PENDING') return res.status(400).json({ error: 'Đăng ký này đã được xử lý, không thể sửa.' });
        if (!reg.edit_requested) return res.status(403).json({ error: 'Đăng ký này chưa được yêu cầu bổ sung — không thể tự sửa.' });

        // Cùng logic phạm vi như lúc TẠO đăng ký (POST /api/license/registrations
        // ở trên) — sửa lại 1 đăng ký đã tạo cũng phải kiểm tra đúng phạm vi đó,
        // không tin request đã đi qua kiểm tra này lúc tạo là đủ.
        const isAdmin = !!(req.user.perms && (req.user.perms.admin || req.user.perms.licenseManager));
        if (!isAdmin) {
            const [roundRows] = await pool.query('SELECT scope_type, scope_id FROM lic_purchase_rounds WHERE id = ?', [reg.round_id]);
            const userScope = getUserLicenseScope(req.user);
            const [allOrgUnitsRows] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
            const roundScope = roundRows[0] && roundRows[0].scope_type ? { type: roundRows[0].scope_type, id: roundRows[0].scope_id } : null;
            const allowed = userCanActOnTarget({ isAdmin, userScope, roundScope, allOrgUnits: allOrgUnitsRows, targetCompanyId: reg.company_id, targetOrgUnitId: null });
            if (!allowed) return res.status(403).json({ error: 'Bạn không có quyền sửa đăng ký của công ty này.' });
        }

        const totalAmount = requestedQuantity * Number(reg.unit_price);
        const [upd] = await pool.query("UPDATE lic_purchase_registrations SET requested_quantity = ?, total_amount = ?, note = ?, edit_requested = 0 WHERE id = ? AND status = 'PENDING' AND edit_requested = 1", [requestedQuantity, totalAmount, note || null, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đăng ký này vừa được xử lý hoặc khóa lại bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Đăng ký #${id}`, description: `Sửa đăng ký mua bản quyền #${id} sau khi được yêu cầu bổ sung: số lượng mới ${requestedQuantity}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi sửa đăng ký:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Kỳ ngân sách (module ĐỘC LẬP với Kỳ mua bản quyền ở trên) — dự trù ngân
// sách theo kỳ, dữ liệu nhập theo TỪNG ĐƠN VỊ TRỰC THUỘC (org_unit) thay vì
// theo công ty. Cấu trúc endpoint mirror y hệt Kỳ mua để nhất quán cho Admin.
app.post('/api/license/budget-rounds', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        const note = String((req.body && req.body.note) || '').trim();
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        if (!name) return res.status(400).json({ error: 'Tên kỳ ngân sách không được để trống.' });
        if (items.length > 200) return res.status(400).json({ error: 'Số lượng hạng mục trong 1 lần tạo không được vượt quá 200.' });
        const { scopeType, scopeId, error: scopeErr } = await resolveRoundScope(req.body);
        if (scopeErr) return res.status(400).json({ error: scopeErr });

        const dedupKeySet = new Set();
        const normalizedItems = [];
        for (let i = 0; i < items.length; i++) {
            const normalized = normalizeBudgetItem(items[i], `Dòng ${i + 1}`);
            if (normalized.error) return res.status(400).json({ error: normalized.error });
            const dedupKey = normalized.itemType === 'SOFTWARE' ? `sw:${normalized.softwareId}` : `cat:${normalized.catalogItemId}`;
            if (dedupKeySet.has(dedupKey)) return res.status(400).json({ error: `Dòng ${i + 1}: hạng mục này đã được thêm ở dòng khác.` });
            dedupKeySet.add(dedupKey);
            normalizedItems.push(normalized);
        }
        const softwareIds = normalizedItems.filter(it => it.itemType === 'SOFTWARE').map(it => it.softwareId);
        if (softwareIds.length > 0) {
            const [softwareRows] = await pool.query(`SELECT id FROM lic_software_catalog WHERE id IN (${softwareIds.map(() => '?').join(',')})`, softwareIds);
            if (softwareRows.length !== new Set(softwareIds).size) return res.status(400).json({ error: 'Có phần mềm không tồn tại trong danh mục.' });
        }
        const catalogItemIds = normalizedItems.filter(it => it.itemType !== 'SOFTWARE').map(it => it.catalogItemId);
        if (catalogItemIds.length > 0) {
            const [catalogRows] = await pool.query(`SELECT id, item_type FROM lic_budget_item_catalog WHERE id IN (${catalogItemIds.map(() => '?').join(',')}) AND active = 1`, catalogItemIds);
            const catalogTypeById = new Map(catalogRows.map(r => [r.id, r.item_type]));
            for (const it of normalizedItems) {
                if (it.itemType !== 'SOFTWARE' && catalogTypeById.get(it.catalogItemId) !== it.itemType) {
                    return res.status(400).json({ error: 'Có hạng mục trong danh mục không hợp lệ hoặc không đúng loại đã chọn.' });
                }
            }
        }

        let roundId;
        try {
            const [result] = await pool.query(
                'INSERT INTO lic_budget_rounds (name, note, status, created_at, scope_type, scope_id) VALUES (?, ?, ?, ?, ?, ?)',
                [name, note || null, 'OPEN', new Date().toISOString(), scopeType, scopeId]
            );
            roundId = result.insertId;
            if (normalizedItems.length > 0) {
                await pool.query(
                    'INSERT INTO lic_budget_round_items (round_id, software_id, item_type, item_name, catalog_item_id, capex_opex, unit_price, description) VALUES ?',
                    [normalizedItems.map(it => [roundId, it.softwareId, it.itemType, null, it.catalogItemId, it.capexOpex, it.unitPrice, it.description])]
                );
            }
        } catch (insertErr) {
            if (roundId) await pool.query('DELETE FROM lic_budget_rounds WHERE id = ?', [roundId]).catch(() => {});
            throw insertErr;
        }

        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_BUDGET_ROUND', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Tạo kỳ ngân sách [${name}] với ${normalizedItems.length} hạng mục.` });
        res.json({ success: true, id: roundId });
    } catch (err) {
        console.error('❌ Lỗi tạo kỳ ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/budget-rounds/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const status = String((req.body && req.body.status) || '').trim().toUpperCase();
        if (!['OPEN', 'CLOSED'].includes(status)) return res.status(400).json({ error: 'Trạng thái không hợp lệ.' });
        const [result] = await pool.query('UPDATE lic_budget_rounds SET status = ? WHERE id = ?', [status, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy kỳ ngân sách.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_BUDGET_ROUND_STATUS', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Kỳ ngân sách #${id}`, description: `Đổi trạng thái kỳ ngân sách #${id} thành ${status}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi cập nhật kỳ ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/budget-rounds/:id/items', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const normalized = normalizeBudgetItem(req.body, 'Hạng mục');
        if (normalized.error) return res.status(400).json({ error: normalized.error });

        const [roundRows] = await pool.query('SELECT id, status FROM lic_budget_rounds WHERE id = ?', [id]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ ngân sách.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ ngân sách đã đóng, không thể thêm hạng mục.' });
        let itemLabel;
        if (normalized.itemType === 'SOFTWARE') {
            const [softwareRows] = await pool.query('SELECT id, name FROM lic_software_catalog WHERE id = ?', [normalized.softwareId]);
            if (!softwareRows[0]) return res.status(400).json({ error: 'Phần mềm không tồn tại.' });
            itemLabel = softwareRows[0].name;
            const [dupRows] = await pool.query('SELECT id FROM lic_budget_round_items WHERE round_id = ? AND item_type = ? AND software_id = ?', [id, 'SOFTWARE', normalized.softwareId]);
            if (dupRows[0]) return res.status(400).json({ error: 'Phần mềm này đã có trong kỳ ngân sách.' });
        } else {
            const [catalogRows] = await pool.query('SELECT id, name, item_type FROM lic_budget_item_catalog WHERE id = ? AND active = 1', [normalized.catalogItemId]);
            if (!catalogRows[0] || catalogRows[0].item_type !== normalized.itemType) return res.status(400).json({ error: 'Hạng mục trong danh mục không hợp lệ hoặc không đúng loại đã chọn.' });
            itemLabel = catalogRows[0].name;
            const [dupRows] = await pool.query('SELECT id FROM lic_budget_round_items WHERE round_id = ? AND item_type = ? AND catalog_item_id = ?', [id, normalized.itemType, normalized.catalogItemId]);
            if (dupRows[0]) return res.status(400).json({ error: 'Hạng mục này đã có trong kỳ ngân sách.' });
        }

        // Race condition: cột dedup_key + UNIQUE KEY (xem schema.sql) là chốt
        // chặn cuối cùng cấp CSDL — kiểm tra dupRows ở trên chỉ là kiểm tra sớm
        // để trả lỗi thân thiện trong trường hợp thường gặp (không đồng thời).
        const dedupKey = `${normalized.itemType}:${normalized.itemType === 'SOFTWARE' ? normalized.softwareId : 'cat' + normalized.catalogItemId}`;
        let result;
        try {
            [result] = await pool.query(
                'INSERT INTO lic_budget_round_items (round_id, software_id, item_type, item_name, catalog_item_id, capex_opex, unit_price, description, dedup_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [id, normalized.softwareId, normalized.itemType, null, normalized.catalogItemId, normalized.capexOpex, normalized.unitPrice, normalized.description, dedupKey]
            );
        } catch (e) {
            if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: `Hạng mục [${itemLabel}] đã có trong kỳ ngân sách.` });
            throw e;
        }
        await writeAuditLog({ module: 'LICENSE', actionType: 'ADD_BUDGET_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: itemLabel, description: `Thêm hạng mục [${itemLabel}] (${normalized.itemType}/${normalized.capexOpex}) vào kỳ ngân sách #${id}, đơn giá ${normalized.unitPrice}.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi thêm hạng mục vào kỳ ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Sửa 1 hạng mục kỳ ngân sách đã tạo (trước đây chỉ thêm/xóa được — 1 lỗi
// nhập liệu như sai đơn giá/loại CAPEX-OPEX không thể sửa lại, phải xóa cả
// hạng mục rồi tạo mới, mà xóa lại bị chặn ngay khi đã có đơn vị dự trù/mua
// thực tế). Chỉ cho sửa capexOpex/unitPrice/description — KHÔNG cho đổi
// itemType/phần mềm/hạng mục danh mục (đổi "bản chất" hạng mục nên coi như
// xóa+tạo mới, đã có sẵn đường đó). Áp dụng đúng điều kiện chặn như xóa:
// kỳ phải còn OPEN, và hạng mục chưa có dự trù/mua thực tế nào tham chiếu
// (nếu đã có, số liệu dự trù/thực tế cũ sẽ không còn khớp với đơn giá mới).
app.put('/api/license/budget-rounds/:roundId/items/:itemId', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { roundId, itemId } = req.params;
        const capexOpex = String((req.body && req.body.capexOpex) || '').trim().toUpperCase();
        if (!['CAPEX', 'OPEX'].includes(capexOpex)) return res.status(400).json({ error: 'Vui lòng chọn CAPEX hoặc OPEX.' });
        const unitPrice = Number(req.body && req.body.unitPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Đơn giá không hợp lệ.' });
        const descriptionRaw = String((req.body && req.body.description) || '').trim();
        if (descriptionRaw.length > 500) return res.status(400).json({ error: 'Mô tả quá dài (tối đa 500 ký tự).' });
        const description = descriptionRaw || null;

        const [itemRows] = await pool.query('SELECT id FROM lic_budget_round_items WHERE id = ? AND round_id = ?', [itemId, roundId]);
        if (!itemRows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục trong kỳ ngân sách.' });
        const [roundRows] = await pool.query('SELECT status FROM lic_budget_rounds WHERE id = ?', [roundId]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ ngân sách.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ ngân sách đã đóng, không thể sửa hạng mục.' });
        const [regRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_registrations WHERE round_item_id = ?', [itemId]);
        if (regRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể sửa — đã có đơn vị dự trù ngân sách cho hạng mục này trong kỳ.' });
        const [actualRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_actuals WHERE round_item_id = ?', [itemId]);
        if (actualRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể sửa — đã có dòng mua thực tế ghi nhận cho hạng mục này.' });

        await pool.query('UPDATE lic_budget_round_items SET capex_opex = ?, unit_price = ?, description = ? WHERE id = ?', [capexOpex, unitPrice, description, itemId]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_BUDGET_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Hạng mục #${itemId}`, description: `Cập nhật hạng mục #${itemId} trong kỳ ngân sách #${roundId}: ${capexOpex}, đơn giá ${unitPrice}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi sửa hạng mục kỳ ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/budget-rounds/:roundId/items/:itemId', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { roundId, itemId } = req.params;
        const [itemRows] = await pool.query('SELECT id FROM lic_budget_round_items WHERE id = ? AND round_id = ?', [itemId, roundId]);
        if (!itemRows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục trong kỳ ngân sách.' });
        const [regRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_registrations WHERE round_item_id = ?', [itemId]);
        if (regRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — đã có đơn vị dự trù ngân sách cho hạng mục này trong kỳ.' });
        const [actualRows] = await pool.query('SELECT COUNT(*) AS cnt FROM lic_budget_actuals WHERE round_item_id = ?', [itemId]);
        if (actualRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — đã có dòng mua thực tế ghi nhận cho hạng mục này.' });
        await pool.query('DELETE FROM lic_budget_round_items WHERE id = ?', [itemId]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_BUDGET_ROUND_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Hạng mục #${itemId}`, description: `Xóa hạng mục #${itemId} khỏi kỳ ngân sách #${roundId}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa hạng mục kỳ ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Xóa nguyên 1 Kỳ ngân sách (dùng khi tạo nhầm) — CHẶN nếu bất kỳ hạng mục nào
// trong kỳ đã có dự trù (registrations) hoặc mua thực tế (actuals) ghi nhận.
app.delete('/api/license/budget-rounds/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [roundRows] = await pool.query('SELECT id, name FROM lic_budget_rounds WHERE id = ?', [id]);
        if (!roundRows[0]) return res.status(404).json({ error: 'Không tìm thấy kỳ ngân sách.' });
        const [regRows] = await pool.query(
            'SELECT COUNT(*) AS cnt FROM lic_budget_registrations r JOIN lic_budget_round_items i ON i.id = r.round_item_id WHERE i.round_id = ?', [id]
        );
        if (regRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — kỳ ngân sách này đã có đơn vị dự trù. Hãy xóa các dự trù trước.' });
        const [actualRows] = await pool.query(
            'SELECT COUNT(*) AS cnt FROM lic_budget_actuals a JOIN lic_budget_round_items i ON i.id = a.round_item_id WHERE i.round_id = ?', [id]
        );
        if (actualRows[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — kỳ ngân sách này đã có dòng mua thực tế ghi nhận.' });
        await pool.query('DELETE FROM lic_budget_round_items WHERE round_id = ?', [id]);
        await pool.query('DELETE FROM lic_budget_rounds WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_BUDGET_ROUND', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: roundRows[0].name, description: `Xóa kỳ ngân sách [${roundRows[0].name}] (#${id}) do tạo nhầm.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa kỳ ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Đăng ký dự trù ngân sách theo đơn vị trực thuộc — currentQuantity tự tính
// = số license ĐANG THỰC SỰ ĐƯỢC GÁN cho nhân viên trong đơn vị đó (kể cả các
// đơn vị con bên dưới), KHÁC với currentQuantity của Kỳ mua (đếm theo tổng số
// mã công ty đang SỞ HỮU, không phân biệt đã gán hay chưa) — vì ở cấp đơn vị
// trực thuộc, chỉ có nhân viên (qua org_unit_id) mới xác định được đơn vị,
// còn mã license chỉ gắn với company_id, không gắn trực tiếp với đơn vị.
app.post('/api/license/budget-registrations', requireAuth, async (req, res) => {
    try {
        const roundId = Number(req.body && req.body.roundId);
        const orgUnitId = Number(req.body && req.body.orgUnitId);
        const note = String((req.body && req.body.note) || '').trim();
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        if (!roundId) return res.status(400).json({ error: 'Vui lòng chọn Kỳ ngân sách.' });
        if (!orgUnitId) return res.status(400).json({ error: 'Vui lòng chọn Đơn vị trực thuộc.' });
        if (items.length === 0) return res.status(400).json({ error: 'Vui lòng thêm ít nhất 1 phần mềm để dự trù.' });
        if (items.length > 200) return res.status(400).json({ error: 'Số lượng phần mềm trong 1 lần dự trù không được vượt quá 200.' });

        const [roundRows] = await pool.query('SELECT id, status, scope_type, scope_id FROM lic_budget_rounds WHERE id = ?', [roundId]);
        if (!roundRows[0]) return res.status(400).json({ error: 'Kỳ ngân sách không tồn tại.' });
        if (roundRows[0].status !== 'OPEN') return res.status(400).json({ error: 'Kỳ ngân sách đã đóng, không thể dự trù.' });
        const [orgUnitRows] = await pool.query('SELECT id, name FROM lic_org_units WHERE id = ?', [orgUnitId]);
        if (!orgUnitRows[0]) return res.status(400).json({ error: 'Đơn vị trực thuộc không tồn tại.' });
        const [allOrgUnits] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');

        const isAdmin = !!(req.user.perms && (req.user.perms.admin || req.user.perms.licenseManager));
        if (!isAdmin) {
            const userScope = getUserLicenseScope(req.user);
            const roundScope = roundRows[0].scope_type ? { type: roundRows[0].scope_type, id: roundRows[0].scope_id } : null;
            const allowed = userCanActOnTarget({ isAdmin, userScope, roundScope, allOrgUnits, targetCompanyId: null, targetOrgUnitId: orgUnitId });
            if (!allowed) return res.status(403).json({ error: 'Bạn không có quyền dự trù ngân sách cho đơn vị này trong kỳ ngân sách này.' });
        }

        const roundItemIdSet = new Set();
        const normalizedItems = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i] || {};
            const roundItemId = Number(it.roundItemId);
            const requestedQuantity = Number(it.requestedQuantity);
            if (!roundItemId) return res.status(400).json({ error: `Dòng ${i + 1}: vui lòng chọn Phần mềm.` });
            if (roundItemIdSet.has(roundItemId)) return res.status(400).json({ error: `Dòng ${i + 1}: phần mềm này đã được dự trù ở dòng khác.` });
            roundItemIdSet.add(roundItemId);
            if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 5000) return res.status(400).json({ error: `Dòng ${i + 1}: Số lượng phải là số nguyên từ 1 đến 5000.` });
            normalizedItems.push({ roundItemId, requestedQuantity });
        }

        const itemIds = normalizedItems.map(it => it.roundItemId);
        const [itemRows] = await pool.query(
            `SELECT * FROM lic_budget_round_items WHERE round_id = ? AND id IN (${itemIds.map(() => '?').join(',')})`,
            [roundId, ...itemIds]
        );
        const itemsById = new Map(itemRows.map(r => [r.id, r]));
        if (normalizedItems.some(it => !itemsById.has(it.roundItemId))) {
            return res.status(400).json({ error: 'Có hạng mục không thuộc kỳ ngân sách này.' });
        }

        // Chống double-submit — cùng lý do như /api/license/registrations ở trên.
        const [dupPendingRows] = await pool.query(
            `SELECT round_item_id FROM lic_budget_registrations
             WHERE round_id = ? AND org_unit_id = ? AND status = 'PENDING' AND round_item_id IN (${itemIds.map(() => '?').join(',')})`,
            [roundId, orgUnitId, ...itemIds]
        );
        if (dupPendingRows.length > 0) {
            return res.status(400).json({ error: 'Đơn vị này đã có dự trù đang chờ duyệt cho (các) hạng mục đã chọn trong kỳ ngân sách này — vui lòng chờ xử lý xong trước khi tạo mới.' });
        }

        const subtreeIds = orgUnitSubtreeIds(allOrgUnits, orgUnitId);
        const softwareIds = itemRows.filter(r => r.item_type === 'SOFTWARE' && r.software_id).map(r => r.software_id);
        let usageBySoftware = new Map();
        if (softwareIds.length > 0) {
            const [usageRows] = await pool.query(
                `SELECT c.software_id, COUNT(*) AS cnt
                 FROM lic_license_code_assignments a
                 JOIN lic_license_codes c ON c.id = a.code_id
                 JOIN lic_employees e ON e.id = a.employee_id
                 WHERE e.org_unit_id IN (${subtreeIds.map(() => '?').join(',')}) AND c.software_id IN (${softwareIds.map(() => '?').join(',')})
                 GROUP BY c.software_id`,
                [...subtreeIds, ...softwareIds]
            );
            usageBySoftware = new Map(usageRows.map(r => [r.software_id, r.cnt]));
        }

        const insertValues = normalizedItems.map(it => {
            const item = itemsById.get(it.roundItemId);
            const currentQuantity = item.item_type === 'SOFTWARE' ? (usageBySoftware.get(item.software_id) || 0) : 0;
            const unitPrice = Number(item.unit_price);
            const totalAmount = it.requestedQuantity * unitPrice;
            const pendingKey = `${roundId}:${it.roundItemId}:${orgUnitId}`;
            return [roundId, it.roundItemId, orgUnitId, currentQuantity, it.requestedQuantity, unitPrice, totalAmount, 'PENDING', note || null, new Date().toISOString(), req.user.username, pendingKey];
        });

        // Kiểm tra SELECT ở trên chỉ là "cản trước" cho UX nhanh — bảo đảm THẬT
        // sự chống race condition nằm ở ràng buộc UNIQUE(pending_key) dưới đây
        // (đã xác nhận qua kiểm thử thật: 2 request gần như đồng thời đều lọt
        // qua bước SELECT nếu chỉ có 1 mình nó, không có ràng buộc CSDL đứng
        // sau). Bắt lỗi ER_DUP_ENTRY để trả thông báo thân thiện thay vì 500.
        try {
            await pool.query(
                'INSERT INTO lic_budget_registrations (round_id, round_item_id, org_unit_id, current_quantity, requested_quantity, unit_price, total_amount, status, note, created_at, created_by, pending_key) VALUES ?',
                [insertValues]
            );
        } catch (insertErr) {
            if (insertErr.code === 'ER_DUP_ENTRY') {
                return res.status(400).json({ error: 'Đơn vị này đã có dự trù đang chờ duyệt cho (các) hạng mục đã chọn trong kỳ ngân sách này — vui lòng chờ xử lý xong trước khi tạo mới.' });
            }
            throw insertErr;
        }
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_BUDGET_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: orgUnitRows[0].name, description: `Đơn vị [${orgUnitRows[0].name}] dự trù ngân sách ${normalizedItems.length} phần mềm (kỳ ngân sách #${roundId}), chờ duyệt.` });
        res.json({ success: true, count: normalizedItems.length });
    } catch (err) {
        console.error('❌ Lỗi tạo dự trù ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/budget-registrations/:id/approve', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_budget_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy dự trù.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Dự trù này đã được xử lý.' });
        if (rows[0].created_by && rows[0].created_by === req.user.username) return res.status(403).json({ error: 'Không thể tự duyệt dự trù do chính mình tạo — cần một Admin/Người duyệt License khác duyệt.' });
        // pending_key phải về NULL khi rời PENDING — nếu không, đơn vị này sẽ
        // không bao giờ đăng ký lại được đúng hạng mục đó ở kỳ sau (ràng buộc
        // UNIQUE(pending_key) coi bản ghi đã duyệt vẫn "đang chiếm" khóa).
        const [upd] = await pool.query("UPDATE lic_budget_registrations SET status = ?, decided_by = ?, decided_at = ?, pending_key = NULL WHERE id = ? AND status = 'PENDING'", ['APPROVED', req.user.username, new Date().toISOString(), id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dự trù này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'APPROVE_BUDGET_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Dự trù #${id}`, description: `Duyệt dự trù ngân sách #${id}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi duyệt dự trù ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/license/budget-registrations/:id/reject', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM lic_budget_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy dự trù.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Dự trù này đã được xử lý.' });
        const [upd] = await pool.query("UPDATE lic_budget_registrations SET status = ?, decided_by = ?, decided_at = ?, pending_key = NULL WHERE id = ? AND status = 'PENDING'", ['REJECTED', req.user.username, new Date().toISOString(), id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dự trù này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'REJECT_BUDGET_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Dự trù #${id}`, description: `Từ chối dự trù ngân sách #${id}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối dự trù ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Yêu cầu bổ sung + sửa lại dự trù đang chờ duyệt — mirror y hệt cơ chế
// ở đăng ký mua bản quyền (POST/PUT .../registrations/:id ở trên), xem chú
// thích đầy đủ tại đó.
app.post('/api/license/budget-registrations/:id/request-supplement', requireAuth, requireLicenseApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Vui lòng nhập nội dung cần bổ sung.' });
        if (reason.length > 400) return res.status(400).json({ error: 'Nội dung cần bổ sung quá dài (tối đa 400 ký tự).' });
        const [rows] = await pool.query('SELECT * FROM lic_budget_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy dự trù.' });
        if (rows[0].status !== 'PENDING') return res.status(400).json({ error: 'Dự trù này đã được xử lý.' });
        if (rows[0].created_by && rows[0].created_by === req.user.username && !req.user.perms.admin) return res.status(403).json({ error: 'Không thể tự yêu cầu bổ sung dự trù do chính mình tạo.' });
        const stamp = `[Yêu cầu bổ sung - ${new Date().toLocaleString('vi-VN')} - ${req.user.name}] ${reason}`;
        const newNote = rows[0].note ? `${rows[0].note}\n${stamp}` : stamp;
        if (newNote.length > 500) return res.status(400).json({ error: 'Ghi chú đã gần đầy, không đủ chỗ để thêm yêu cầu bổ sung — hãy rút gọn nội dung.' });
        const [upd] = await pool.query("UPDATE lic_budget_registrations SET edit_requested = 1, note = ? WHERE id = ? AND status = 'PENDING'", [newNote, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dự trù này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'REQUEST_SUPPLEMENT_BUDGET_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Dự trù #${id}`, description: `Yêu cầu bổ sung thông tin cho dự trù ngân sách #${id}: ${reason}` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi yêu cầu bổ sung dự trù ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/license/budget-registrations/:id', requireAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const requestedQuantity = Number(req.body && req.body.requestedQuantity);
        const note = String((req.body && req.body.note) || '').trim();
        if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1 || requestedQuantity > 5000) return res.status(400).json({ error: 'Số lượng phải là số nguyên từ 1 đến 5000.' });
        if (note.length > 500) return res.status(400).json({ error: 'Ghi chú quá dài (tối đa 500 ký tự).' });

        const [rows] = await pool.query('SELECT * FROM lic_budget_registrations WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy dự trù.' });
        const reg = rows[0];
        if (reg.status !== 'PENDING') return res.status(400).json({ error: 'Dự trù này đã được xử lý, không thể sửa.' });
        if (!reg.edit_requested) return res.status(403).json({ error: 'Dự trù này chưa được yêu cầu bổ sung — không thể tự sửa.' });

        const isAdmin = !!(req.user.perms && (req.user.perms.admin || req.user.perms.licenseManager));
        if (!isAdmin) {
            const [roundRows] = await pool.query('SELECT scope_type, scope_id FROM lic_budget_rounds WHERE id = ?', [reg.round_id]);
            const userScope = getUserLicenseScope(req.user);
            const [allOrgUnitsRows] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
            const roundScope = roundRows[0] && roundRows[0].scope_type ? { type: roundRows[0].scope_type, id: roundRows[0].scope_id } : null;
            const allowed = userCanActOnTarget({ isAdmin, userScope, roundScope, allOrgUnits: allOrgUnitsRows, targetCompanyId: null, targetOrgUnitId: reg.org_unit_id });
            if (!allowed) return res.status(403).json({ error: 'Bạn không có quyền sửa dự trù của đơn vị này.' });
        }

        const totalAmount = requestedQuantity * Number(reg.unit_price);
        const [upd] = await pool.query("UPDATE lic_budget_registrations SET requested_quantity = ?, total_amount = ?, note = ?, edit_requested = 0 WHERE id = ? AND status = 'PENDING' AND edit_requested = 1", [requestedQuantity, totalAmount, note || null, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dự trù này vừa được xử lý hoặc khóa lại bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'LICENSE', actionType: 'UPDATE_BUDGET_REGISTRATION', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Dự trù #${id}`, description: `Sửa dự trù ngân sách #${id} sau khi được yêu cầu bổ sung: số lượng mới ${requestedQuantity}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi sửa dự trù ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Sổ ghi nhận mua thực tế cho 1 hạng mục ngân sách — ĐỘC LẬP với dự trù theo
// đơn vị, dùng để so sánh Kế hoạch (dự trù đã duyệt) vs Thực tế (tổng các
// dòng ở đây). Cho phép nhiều dòng theo thời gian (nhiều đợt/nhà cung cấp).
app.post('/api/license/budget-round-items/:itemId/actuals', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { itemId } = req.params;
        const purchaseDate = String((req.body && req.body.purchaseDate) || '').trim();
        const vendor = String((req.body && req.body.vendor) || '').trim();
        const quantity = Number(req.body && req.body.quantity);
        const unitPrice = Number(req.body && req.body.unitPrice);
        const note = String((req.body && req.body.note) || '').trim();
        const companyId = req.body && req.body.companyId ? Number(req.body.companyId) : null;
        if (!purchaseDate || !/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate)) return res.status(400).json({ error: 'Vui lòng chọn Ngày mua hợp lệ.' });
        if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'Số lượng phải lớn hơn 0.' });
        if (!Number.isFinite(unitPrice) || unitPrice < 0) return res.status(400).json({ error: 'Đơn giá không hợp lệ.' });

        const [itemRows] = await pool.query('SELECT id FROM lic_budget_round_items WHERE id = ?', [itemId]);
        if (!itemRows[0]) return res.status(404).json({ error: 'Không tìm thấy hạng mục ngân sách.' });
        if (companyId) {
            const [companyRows] = await pool.query('SELECT id FROM lic_companies WHERE id = ?', [companyId]);
            if (!companyRows[0]) return res.status(400).json({ error: 'Công ty được chọn không tồn tại.' });
        }

        const amount = quantity * unitPrice;
        const [result] = await pool.query(
            'INSERT INTO lic_budget_actuals (round_item_id, company_id, purchase_date, vendor, quantity, unit_price, amount, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [itemId, companyId, purchaseDate, vendor || null, quantity, unitPrice, amount, note || null, req.user.username, new Date().toISOString()]
        );
        await writeAuditLog({ module: 'LICENSE', actionType: 'CREATE_BUDGET_ACTUAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Hạng mục #${itemId}`, description: `Ghi nhận mua thực tế cho hạng mục #${itemId}: SL ${quantity} x ${unitPrice} = ${amount}.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi ghi nhận mua thực tế:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.delete('/api/license/budget-actuals/:id', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT id FROM lic_budget_actuals WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy dòng mua thực tế.' });
        await pool.query('DELETE FROM lic_budget_actuals WHERE id = ?', [id]);
        await writeAuditLog({ module: 'LICENSE', actionType: 'DELETE_BUDGET_ACTUAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Mua thực tế #${id}`, description: `Xóa dòng mua thực tế #${id}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa dòng mua thực tế:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Nhập CSV hàng loạt (Tổ chức công ty / Nhân viên) ---
// Client chỉ parse CSV thành mảng dòng thô rồi gửi lên — server tự validate
// và tạo dữ liệu hoàn toàn, không tin cấu trúc/quan hệ do client suy luận sẵn.
app.post('/api/license/org-units/import', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    // Toàn bộ import chạy trong 1 transaction — trước đây mỗi dòng insert
    // được await riêng lẻ ngoài transaction; lỗi DB thật giữa chừng file lớn
    // (mất kết nối, trùng khóa ngoài dự kiến) để lại công ty/đơn vị đã tạo
    // trước đó nằm lại trong CSDL trong khi Admin chỉ nhận lỗi 500 chung
    // chung, không biết đã nhập bao nhiêu, dễ import lại gây trùng lặp.
    //
    // Trước đây 1 công ty/đơn vị đã tồn tại (đúng mã/đúng công ty-cha-tên)
    // luôn bị ÂM THẦM bỏ qua, kể cả khi file có Tên công ty/Cấp KHÁC với dữ
    // liệu hiện có — nay đối chiếu thêm nội dung, phát hiện khác biệt thì hỏi
    // người dùng muốn "Ghi đè" (cập nhật theo file) hay "Bỏ qua" (giữ nguyên),
    // giống hệt cơ chế ở /api/it/items/import và /api/license/employees/import.
    // Chạy toàn bộ thuật toán 2 LƯỢT (dryRun=true rồi dryRun=false) thay vì
    // viết riêng 2 bản — lượt đầu chỉ dò trùng bằng ID GIẢ (số âm) trong bộ
    // nhớ, không đụng CSDL; lượt sau (chỉ chạy nếu không còn trùng cần hỏi)
    // mới thật sự ghi.
    let conn;
    try {
        const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, 2000) : [];
        if (rows.length === 0) return res.status(400).json({ error: 'File không có dữ liệu hợp lệ.' });
        const duplicateAction = ['overwrite', 'skip'].includes(req.body && req.body.duplicateAction) ? req.body.duplicateAction : null;

        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [existingCompanies] = await conn.query('SELECT * FROM lic_companies');
        const [existingUnits] = await conn.query('SELECT * FROM lic_org_units');
        // Key theo CẢ company + parent + tên — không chỉ company + tên — vì cây
        // tổ chức là N cấp, 2 đơn vị cùng tên nhưng khác nhánh cha (VD "Phòng Kế
        // Toán" ở Chi nhánh A và Chi nhánh B) là 2 đơn vị KHÁC NHAU, không phải
        // trùng lặp cần bỏ qua.
        const orgUnitKey = (companyId, parentId, name) => `${companyId}::${parentId ?? 'root'}::${name}`;

        async function runImport(dryRun) {
            const companyByCode = new Map(existingCompanies.map(c => [c.code, c]));
            const unitByKey = new Map(existingUnits.map(u => [orgUnitKey(u.company_id, u.parent_id, u.name), u]));
            const errors = [];
            const duplicateLabels = [];
            let companiesCreated = 0, unitsCreated = 0, companiesUpdated = 0, unitsUpdated = 0;
            let tempIdSeq = -1;

            // Bước 1: đảm bảo mọi công ty được nhắc tới đều tồn tại (tạo mới nếu thiếu).
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i] || {};
                const code = String(r.ma_cong_ty || '').trim().toUpperCase();
                const name = String(r.ten_cong_ty || '').trim();
                if (!code || !name) { errors.push(`Dòng ${i + 2}: thiếu mã hoặc tên công ty.`); continue; }
                // Route tạo công ty thủ công (POST /api/license/companies) bắt buộc
                // validCode(code, 20) — nhánh import này trước đây bỏ qua, cho phép
                // mã công ty chứa dấu cách/ký tự đặc biệt/quá dài, phá vỡ định dạng
                // "{mã công ty}-{mã phần mềm}-XXXXXX" dùng để sinh mã license.
                if (!validCode(code, 20)) { errors.push(`Dòng ${i + 2}: mã công ty [${code}] không hợp lệ (chỉ chữ/số không dấu, tối đa 20 ký tự).`); continue; }
                const existingCompany = companyByCode.get(code);
                if (!existingCompany) {
                    if (dryRun) {
                        companyByCode.set(code, { id: tempIdSeq--, name, code });
                    } else {
                        try {
                            const [result] = await conn.query('INSERT INTO lic_companies (name, code, active) VALUES (?, ?, TRUE)', [name, code]);
                            companyByCode.set(code, { id: result.insertId, name, code });
                        } catch (e) {
                            if (e.code === 'ER_DUP_ENTRY') { errors.push(`Dòng ${i + 2}: công ty tên [${name}] đã tồn tại với mã khác.`); continue; }
                            throw e;
                        }
                    }
                    companiesCreated++;
                } else if (existingCompany.name !== name) {
                    duplicateLabels.push(`Công ty ${code} (tên hiện có "${existingCompany.name}" → file "${name}")`);
                    if (duplicateAction === 'overwrite') {
                        if (!dryRun) await conn.query('UPDATE lic_companies SET name = ? WHERE id = ?', [name, existingCompany.id]);
                        companyByCode.set(code, { ...existingCompany, name });
                        companiesUpdated++;
                    }
                    // 'skip' hoặc chưa quyết định: giữ nguyên tên cũ, không đổi gì.
                }
            }

            // Bước 2: tạo đơn vị theo nhiều lượt — mỗi lượt chỉ tạo được các dòng có
            // đơn vị cha đã tồn tại (hoặc không cha); lặp tới khi hết tiến triển, để
            // không phụ thuộc thứ tự dòng trong file (cha có thể nằm sau con).
            const pending = rows
                .map((r, i) => ({ r: r || {}, rowNo: i + 2 }))
                .filter(({ r }) => String(r.ten_don_vi || '').trim());

            let progress = true;
            while (progress && pending.length > 0) {
                progress = false;
                for (let idx = pending.length - 1; idx >= 0; idx--) {
                    const { r, rowNo } = pending[idx];
                    const code = String(r.ma_cong_ty || '').trim().toUpperCase();
                    const company = companyByCode.get(code);
                    if (!company) { pending.splice(idx, 1); continue; } // đã báo lỗi ở bước 1
                    const unitName = String(r.ten_don_vi || '').trim();
                    const level = String(r.cap || '').trim();
                    const parentName = String(r.don_vi_cha || '').trim();
                    if (!level) { errors.push(`Dòng ${rowNo}: thiếu Cấp cho đơn vị [${unitName}].`); pending.splice(idx, 1); continue; }

                    let parentId = null;
                    if (parentName) {
                        // Cha được tìm theo tên trong TOÀN công ty (không biết trước cha của
                        // cha), nên nếu công ty có 2 đơn vị trùng tên ở 2 nhánh khác nhau thì
                        // đây vẫn là 1 giới hạn đã biết của việc tra theo tên — chỉ áp dụng
                        // cho việc tìm CHA, không ảnh hưởng tới việc dedup đơn vị hiện tại
                        // (đã sửa bên dưới để phân biệt đúng theo từng nhánh cha).
                        const parentCandidates = [...unitByKey.values()].filter(u => u.company_id === company.id && u.name === parentName);
                        if (parentCandidates.length === 0) continue; // chưa tạo được cha, thử lượt sau
                        if (parentCandidates.length > 1) { errors.push(`Dòng ${rowNo}: có nhiều hơn 1 đơn vị tên [${parentName}] trong công ty — không thể xác định đúng đơn vị cha, hãy đổi tên cho không trùng.`); pending.splice(idx, 1); continue; }
                        parentId = parentCandidates[0].id;
                    }

                    const key = orgUnitKey(company.id, parentId, unitName);
                    const existingUnit = unitByKey.get(key);
                    if (!existingUnit) {
                        let newId;
                        if (dryRun) {
                            newId = tempIdSeq--;
                        } else {
                            const [result] = await conn.query(
                                'INSERT INTO lic_org_units (company_id, parent_id, name, level_label, sort_order) VALUES (?, ?, ?, ?, 0)',
                                [company.id, parentId, unitName, level]
                            );
                            newId = result.insertId;
                        }
                        unitByKey.set(key, { id: newId, company_id: company.id, parent_id: parentId, name: unitName, level_label: level });
                        unitsCreated++;
                    } else if ((existingUnit.level_label || '') !== level) {
                        duplicateLabels.push(`Đơn vị [${unitName}] trong công ty [${code}] (Cấp hiện có "${existingUnit.level_label || ''}" → file "${level}")`);
                        if (duplicateAction === 'overwrite') {
                            if (!dryRun) await conn.query('UPDATE lic_org_units SET level_label = ? WHERE id = ?', [level, existingUnit.id]);
                            unitByKey.set(key, { ...existingUnit, level_label: level });
                            unitsUpdated++;
                        }
                        // 'skip' hoặc chưa quyết định: giữ nguyên Cấp cũ, không đổi gì.
                    }
                    pending.splice(idx, 1);
                    progress = true;
                }
            }
            for (const { r, rowNo } of pending) {
                errors.push(`Dòng ${rowNo}: không tìm thấy đơn vị cha [${r.don_vi_cha}] — kiểm tra lại tên hoặc thứ tự dòng.`);
            }

            return { errors, duplicateLabels, companiesCreated, unitsCreated, companiesUpdated, unitsUpdated };
        }

        const dryResult = await runImport(true);
        if (dryResult.duplicateLabels.length > 0 && !duplicateAction) {
            await conn.rollback();
            conn.release();
            return res.json({ needsConfirmation: true, duplicateCount: dryResult.duplicateLabels.length, duplicateLabels: dryResult.duplicateLabels });
        }

        const result = await runImport(false);
        await conn.commit();
        await writeAuditLog({ module: 'LICENSE', actionType: 'IMPORT_ORG_UNITS', status: result.errors.length ? 'PARTIAL' : 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'Tổ chức công ty', description: `Nhập CSV: ${result.companiesCreated} công ty mới, ${result.companiesUpdated} công ty cập nhật, ${result.unitsCreated} đơn vị mới, ${result.unitsUpdated} đơn vị cập nhật, ${result.errors.length} lỗi.` });
        res.json({ success: true, companiesCreated: result.companiesCreated, unitsCreated: result.unitsCreated, companiesUpdated: result.companiesUpdated, unitsUpdated: result.unitsUpdated, errors: result.errors });
    } catch (err) {
        if (conn) { try { await conn.rollback(); } catch (_) {} }
        console.error('❌ Lỗi nhập CSV tổ chức công ty:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        if (conn) conn.release();
    }
});

app.post('/api/license/employees/import', requireAuth, requireLicenseOrAdmin, async (req, res) => {
    // Cùng lý do transaction như org-units/import ở trên — trước đây mỗi dòng
    // insert/update chạy ngoài transaction, lỗi giữa chừng để lại phần đã ghi
    // mà Admin không biết chính xác đã xử lý bao nhiêu dòng.
    //
    // Trước đây nhân viên trùng mã (theo công ty) LUÔN bị ghi đè âm thầm,
    // không hỏi trước — nay tách thành 2 lượt gọi giống hệt cơ chế ở
    // /api/it/items/import: lượt 1 (không kèm duplicateAction) chỉ đối chiếu,
    // trả về needsConfirmation nếu có trùng để client hỏi người dùng; lượt 2
    // (kèm duplicateAction) mới thật sự ghi.
    let conn;
    try {
        const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, 2000) : [];
        if (rows.length === 0) return res.status(400).json({ error: 'File không có dữ liệu hợp lệ.' });
        const duplicateAction = ['overwrite', 'skip'].includes(req.body && req.body.duplicateAction) ? req.body.duplicateAction : null;

        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [companies] = await conn.query('SELECT * FROM lic_companies');
        const companyByCode = new Map(companies.map(c => [c.code, c]));
        const [units] = await conn.query('SELECT * FROM lic_org_units');
        const [existingEmployees] = await conn.query('SELECT * FROM lic_employees');
        const unitById = new Map(units.map(u => [u.id, u]));
        // Key theo CẢ company + mã NV — không chỉ mã NV — vì mỗi công ty tự đánh
        // số mã nhân viên độc lập, trùng mã giữa 2 công ty khác nhau là bình
        // thường (không phải cùng 1 người) — trước đây match toàn hệ thống nên
        // nhập CSV công ty B có thể ghi đè nhầm nhân viên trùng mã của công ty A.
        // (F10) Key chuẩn hóa CHỮ HOA — nhất quán với collation case-insensitive
        // của cột employee_code trong CSDL (đã được các endpoint thêm/sửa thủ công
        // 1 nhân viên dựa vào đúng cách này). Trước đây Map này dùng nguyên văn mã
        // (case-sensitive) nên "NV001" và "nv001" bị coi là 2 người khác nhau, tạo
        // 2 hồ sơ (và chiếm dư 1 suất license) cho cùng 1 người khi file có lẫn cả 2
        // cách viết hoa/thường (rất dễ xảy ra khi gõ tay/re-export).
        const employeeByCompanyAndCode = new Map();
        existingEmployees.forEach(e => {
            if (!e.employee_code) return;
            // Dùng thẳng e.company_id (phi chuẩn hóa) thay vì tra qua đơn vị —
            // nhân viên không có đơn vị (org_unit_id NULL) vẫn phải đối chiếu
            // được trùng mã khi import lại.
            employeeByCompanyAndCode.set(`${e.company_id}::${e.employee_code.toUpperCase()}`, e);
        });

        const errors = [];
        const plannedCreates = []; // { unitId, companyId, fullName, title, employeeCode, email }
        const plannedUpdates = []; // { id, unitId, fullName, title, email, employeeCode }
        const duplicateLabels = [];
        // Mã NV trùng NGAY TRONG file (không phải trùng với dữ liệu đã có) là
        // lỗi dữ liệu đầu vào, không phải "trùng lặp cần hỏi ghi đè/bỏ qua" —
        // báo lỗi rõ luôn, tương tự cách bulk-allocation-requests/:id/approve
        // chặn trùng trong cùng 1 lượt duyệt.
        const seenKeysInFile = new Map(); // key -> rowNo dòng đầu tiên gặp

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i] || {};
            const rowNo = i + 2;
            const fullName = String(r.ho_ten || '').trim();
            const companyCode = String(r.ma_cong_ty || '').trim().toUpperCase();
            const unitName = String(r.don_vi || '').trim();
            const employeeCode = String(r.ma_nv || '').trim();
            const title = String(r.chuc_danh || '').trim();
            const email = String(r.email || '').trim();

            if (!fullName) { errors.push(`Dòng ${rowNo}: thiếu Họ và tên.`); continue; }
            const company = companyByCode.get(companyCode);
            if (!company) { errors.push(`Dòng ${rowNo}: không tìm thấy công ty mã [${companyCode}].`); continue; }
            // (Trực thuộc công ty, để trống cột don_vi) unitId = null thẳng —
            // không bắt buộc phải có Tổ chức công ty sẵn cho công ty này.
            let unitId = null;
            if (unitName) {
                const candidateUnits = units.filter(u => u.company_id === company.id && u.name === unitName);
                if (candidateUnits.length === 0) { errors.push(`Dòng ${rowNo}: không tìm thấy đơn vị [${unitName}] trong công ty [${companyCode}] — nhập Tổ chức công ty trước.`); continue; }
                if (candidateUnits.length > 1) { errors.push(`Dòng ${rowNo}: có nhiều hơn 1 đơn vị tên [${unitName}] trong công ty [${companyCode}] — không thể xác định đúng đơn vị, hãy đổi tên đơn vị cho không trùng.`); continue; }
                unitId = candidateUnits[0].id;
            }

            const employeeKey = `${company.id}::${employeeCode.toUpperCase()}`;
            if (employeeCode && seenKeysInFile.has(employeeKey)) {
                errors.push(`Dòng ${rowNo}: mã nhân viên [${employeeCode}] bị trùng với dòng ${seenKeysInFile.get(employeeKey)} trong cùng file này — sửa lại file, mỗi mã chỉ nên xuất hiện 1 lần.`);
                continue;
            }
            if (employeeCode) seenKeysInFile.set(employeeKey, rowNo);

            const existing = employeeCode ? employeeByCompanyAndCode.get(employeeKey) : null;
            if (existing) {
                duplicateLabels.push(`${employeeCode} (${fullName})`);
                if (duplicateAction === 'overwrite') {
                    plannedUpdates.push({ id: existing.id, unitId, companyId: company.id, fullName, title, email });
                }
                // duplicateAction === 'skip' hoặc chưa quyết định: không ghi gì cho dòng này ở đây.
            } else {
                plannedCreates.push({ unitId, companyId: company.id, fullName, title, employeeCode, email });
            }
        }

        // Còn dòng trùng mà CLIENT CHƯA CHO BIẾT muốn xử lý thế nào — dừng lại,
        // không ghi gì (kể cả các dòng KHÔNG trùng), để client hỏi người dùng
        // trước khi ghi thật.
        if (duplicateLabels.length > 0 && !duplicateAction) {
            await conn.rollback();
            conn.release();
            return res.json({ needsConfirmation: true, duplicateCount: duplicateLabels.length, duplicateLabels });
        }

        for (const item of plannedCreates) {
            await conn.query(
                'INSERT INTO lic_employees (org_unit_id, company_id, full_name, title, employee_code, email, active) VALUES (?, ?, ?, ?, ?, ?, TRUE)',
                [item.unitId, item.companyId, item.fullName, item.title || null, item.employeeCode || null, item.email || null]
            );
        }
        for (const item of plannedUpdates) {
            await conn.query(
                'UPDATE lic_employees SET org_unit_id = ?, full_name = ?, title = ?, email = ? WHERE id = ?',
                [item.unitId, item.fullName, item.title || null, item.email || null, item.id]
            );
        }
        const created = plannedCreates.length;
        const updated = plannedUpdates.length;
        const skipped = duplicateAction === 'skip' ? duplicateLabels.length : 0;

        await conn.commit();
        await writeAuditLog({ module: 'LICENSE', actionType: 'IMPORT_EMPLOYEES', status: errors.length ? 'PARTIAL' : 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'Danh sách nhân viên', description: `Nhập CSV: ${created} nhân viên mới, ${updated} cập nhật, ${skipped} bỏ qua (trùng), ${errors.length} lỗi.` });
        res.json({ success: true, created, updated, skipped, errors });
    } catch (err) {
        if (conn) { try { await conn.rollback(); } catch (_) {} }
        console.error('❌ Lỗi nhập CSV nhân viên:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        if (conn) conn.release();
    }
});

// ============================================================
// BÁO CÁO MODULE BẢN QUYỀN — 4 khối báo cáo độc lập, mỗi khối tự truy vấn
// riêng (không dùng chung 1 câu SQL) vì nguồn dữ liệu/kiểu nhóm khác nhau
// hoàn toàn. Chỉ đọc (GET), không có thao tác ghi nào ở đây.
// ============================================================
app.get('/api/license/reports', requireAuth, requireLicenseViewOrAdmin, async (req, res) => {
    try {
        const companyId = req.query.companyId ? Number(req.query.companyId) : null;
        const softwareId = req.query.softwareId ? Number(req.query.softwareId) : null;

        // --- 1) Người dùng bản quyền theo Công ty/Khối/Phòng/Ban (gộp báo cáo
        // tổng quan + chi tiết theo yêu cầu — không lọc companyId thì trả theo
        // Công ty (tổng toàn hệ thống), có lọc companyId thì trả thêm theo Khối/
        // Phòng/Ban CỦA công ty đó. cnt = số mã đang gán (1 người có thể giữ
        // nhiều mã); userCnt = số người dùng riêng biệt (DISTINCT employee). ---
        let usageFilterSql = '';
        const usageFilterParams = [];
        if (softwareId) { usageFilterSql += ' AND c.software_id = ?'; usageFilterParams.push(softwareId); }
        const [usageByCompany] = await pool.query(
            `SELECT co.id AS companyId, co.name AS companyName, COUNT(*) AS cnt, COUNT(DISTINCT a.employee_id) AS userCnt
             FROM lic_license_code_assignments a
             JOIN lic_employees e ON e.id = a.employee_id
             JOIN lic_companies co ON co.id = e.company_id
             JOIN lic_license_codes c ON c.id = a.code_id
             WHERE 1=1${usageFilterSql}
             GROUP BY co.id, co.name ORDER BY cnt DESC`,
            usageFilterParams
        );
        let usageByOrgUnit = [];
        if (companyId) {
            // LEFT JOIN (không phải JOIN) — nhân viên không có đơn vị
            // (org_unit_id NULL) vẫn phải tính vào báo cáo, gộp chung vào 1
            // nhóm ảo "(Chưa phân đơn vị)" thay vì bị loại khỏi thống kê.
            usageByOrgUnit = (await pool.query(
                `SELECT COALESCE(u.id, 0) AS orgUnitId, COALESCE(u.name, '(Chưa phân đơn vị)') AS orgUnitName, COUNT(*) AS cnt, COUNT(DISTINCT a.employee_id) AS userCnt
                 FROM lic_license_code_assignments a
                 JOIN lic_employees e ON e.id = a.employee_id
                 LEFT JOIN lic_org_units u ON u.id = e.org_unit_id
                 JOIN lic_license_codes c ON c.id = a.code_id
                 WHERE e.company_id = ?${usageFilterSql}
                 GROUP BY u.id, u.name ORDER BY cnt DESC`,
                [companyId, ...usageFilterParams]
            ))[0];
        }
        const [usageBySoftware] = await pool.query(
            `SELECT sw.id AS softwareId, sw.name AS softwareName, COUNT(*) AS cnt, COUNT(DISTINCT a.employee_id) AS userCnt
             FROM lic_license_code_assignments a
             JOIN lic_employees e ON e.id = a.employee_id
             JOIN lic_license_codes c ON c.id = a.code_id
             JOIN lic_software_catalog sw ON sw.id = c.software_id
             WHERE 1=1${companyId ? ' AND e.company_id = ?' : ''}
             GROUP BY sw.id, sw.name ORDER BY cnt DESC`,
            companyId ? [companyId] : []
        );
        const [[usageTotal]] = await pool.query(
            `SELECT COUNT(*) AS cnt, COUNT(DISTINCT a.employee_id) AS userCnt
             FROM lic_license_code_assignments a
             JOIN lic_employees e ON e.id = a.employee_id
             WHERE 1=1${companyId ? ' AND e.company_id = ?' : ''}`,
            companyId ? [companyId] : []
        );

        // --- 2a) Kỳ mua bản quyền (lic_purchase_rounds) theo Công ty — bảng
        // lic_purchase_registrations CHỈ có company_id, không có org_unit_id
        // nên không nhóm được tới Khối/Phòng/Ban (khác hẳn Kỳ ngân sách bên
        // dưới) — giới hạn dữ liệu thật, không phải thiếu sót khi viết báo cáo. ---
        const [purchaseRounds] = await pool.query('SELECT id, name, status FROM lic_purchase_rounds ORDER BY id DESC');
        const purchaseRoundId = req.query.purchaseRoundId ? Number(req.query.purchaseRoundId) : (purchaseRounds[0] ? purchaseRounds[0].id : null);
        let purchaseByCompany = [];
        if (purchaseRoundId) {
            purchaseByCompany = (await pool.query(
                `SELECT co.id AS companyId, co.name AS companyName,
                        SUM(r.current_quantity) AS currentQuantity, SUM(r.requested_quantity) AS requestedQuantity, SUM(r.total_amount) AS totalAmount
                 FROM lic_purchase_registrations r JOIN lic_companies co ON co.id = r.company_id
                 WHERE r.round_id = ?${companyId ? ' AND co.id = ?' : ''}
                 GROUP BY co.id, co.name ORDER BY totalAmount DESC`,
                companyId ? [purchaseRoundId, companyId] : [purchaseRoundId]
            ))[0];
        }

        // --- 2b) Kỳ ngân sách (lic_budget_rounds) theo Công ty + Khối/Phòng/
        // Ban — lic_budget_registrations có org_unit_id nên nhóm được tới cấp
        // đơn vị, khác Kỳ mua ở trên. ---
        const [budgetRounds] = await pool.query('SELECT id, name FROM lic_budget_rounds ORDER BY id DESC');
        const budgetRoundId = req.query.budgetRoundId ? Number(req.query.budgetRoundId) : (budgetRounds[0] ? budgetRounds[0].id : null);
        let budgetRegByOrgUnit = [];
        if (budgetRoundId) {
            budgetRegByOrgUnit = (await pool.query(
                `SELECT u.id AS orgUnitId, u.name AS orgUnitName, co.id AS companyId, co.name AS companyName,
                        SUM(r.current_quantity) AS currentQuantity, SUM(r.requested_quantity) AS requestedQuantity, SUM(r.total_amount) AS totalAmount
                 FROM lic_budget_registrations r
                 JOIN lic_org_units u ON u.id = r.org_unit_id
                 JOIN lic_companies co ON co.id = u.company_id
                 WHERE r.round_id = ?${companyId ? ' AND co.id = ?' : ''}
                 GROUP BY u.id, u.name, co.id, co.name ORDER BY totalAmount DESC`,
                companyId ? [budgetRoundId, companyId] : [budgetRoundId]
            ))[0];
        }

        // --- 3) Bản quyền vừa cấp (ngày/tuần/tháng) — assigned_at là DATE, so
        // sánh trực tiếp bằng hàm ngày MySQL/MariaDB, không cần parse ở JS. ---
        const recentPeriod = ['day', 'week', 'month'].includes(req.query.recentPeriod) ? req.query.recentPeriod : 'week';
        const recentWhereMap = {
            day: 'a.assigned_at = CURDATE()',
            week: 'YEARWEEK(a.assigned_at, 3) = YEARWEEK(CURDATE(), 3)',
            month: 'YEAR(a.assigned_at) = YEAR(CURDATE()) AND MONTH(a.assigned_at) = MONTH(CURDATE())'
        };
        const [recentAssignments] = await pool.query(
            `SELECT DATE_FORMAT(a.assigned_at, '%Y-%m-%d') AS assignedAt, e.full_name AS employeeName, co.name AS companyName, sw.name AS softwareName, c.code AS licenseCode
             FROM lic_license_code_assignments a
             JOIN lic_employees e ON e.id = a.employee_id
             JOIN lic_companies co ON co.id = e.company_id
             JOIN lic_license_codes c ON c.id = a.code_id
             JOIN lic_software_catalog sw ON sw.id = c.software_id
             WHERE ${recentWhereMap[recentPeriod]}${companyId ? ' AND e.company_id = ?' : ''}
             ORDER BY a.assigned_at DESC`,
            companyId ? [companyId] : []
        );
        const recentTrendMap = new Map();
        recentAssignments.forEach(r => {
            const key = r.assignedAt; // đã là chuỗi YYYY-MM-DD từ driver mysql2
            recentTrendMap.set(key, (recentTrendMap.get(key) || 0) + 1);
        });
        const recentTrend = [...recentTrendMap.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([date, cnt]) => ({ date, cnt }));

        // --- 4) Bản quyền sắp hết hạn (1/2/3 tháng) — chỉ tính mã có hạn
        // (expiry_date NOT NULL), loại PERPETUAL ra khỏi mọi thống kê ngưỡng. ---
        const expiryMonths = [1, 2, 3].includes(Number(req.query.expiryMonths)) ? Number(req.query.expiryMonths) : 1;
        const [expiryRows] = await pool.query(
            `SELECT c.code AS licenseCode, co.name AS companyName, sw.name AS softwareName, DATE_FORMAT(c.expiry_date, '%Y-%m-%d') AS expiryDate,
                    GROUP_CONCAT(DISTINCT e.full_name SEPARATOR ', ') AS assignedTo
             FROM lic_license_codes c
             JOIN lic_companies co ON co.id = c.company_id
             JOIN lic_software_catalog sw ON sw.id = c.software_id
             LEFT JOIN lic_license_code_assignments a ON a.code_id = c.id
             LEFT JOIN lic_employees e ON e.id = a.employee_id
             WHERE c.expiry_date IS NOT NULL AND c.expiry_date <= DATE_ADD(CURDATE(), INTERVAL ? MONTH)${companyId ? ' AND c.company_id = ?' : ''}
             GROUP BY c.id, c.code, co.name, sw.name, c.expiry_date ORDER BY c.expiry_date ASC`,
            companyId ? [expiryMonths, companyId] : [expiryMonths]
        );
        const [[expirySummary]] = await pool.query(
            `SELECT
               SUM(expiry_date IS NULL) AS perpetualCnt,
               SUM(expiry_date IS NOT NULL AND expiry_date < CURDATE()) AS expiredCnt,
               SUM(expiry_date IS NOT NULL AND expiry_date >= CURDATE() AND expiry_date <= DATE_ADD(CURDATE(), INTERVAL ? MONTH)) AS expiringSoonCnt,
               SUM(expiry_date IS NOT NULL AND expiry_date > DATE_ADD(CURDATE(), INTERVAL ? MONTH)) AS validCnt
             FROM lic_license_codes${companyId ? ' WHERE company_id = ?' : ''}`,
            companyId ? [expiryMonths, expiryMonths, companyId] : [expiryMonths, expiryMonths]
        );

        // --- 5) Tình trạng cấp phép theo Phần mềm — trả lời đúng câu hỏi
        // "license nào đã cấp, đang dùng, chưa dùng": mỗi mã (lic_license_codes)
        // được coi là "Đang sử dụng" nếu có ít nhất 1 dòng gán ở
        // lic_license_code_assignments, ngược lại là "Chưa sử dụng" (còn
        // trống, có thể gán tiếp hoặc thu hồi nếu dư thừa). Nhóm theo Phần
        // mềm + Công ty để biết rõ công ty nào đang lãng phí license nào.
        const statusFilterParts = [];
        const statusFilterParams = [];
        if (companyId) { statusFilterParts.push('c.company_id = ?'); statusFilterParams.push(companyId); }
        if (softwareId) { statusFilterParts.push('c.software_id = ?'); statusFilterParams.push(softwareId); }
        const statusWhereSql = statusFilterParts.length ? ` WHERE ${statusFilterParts.join(' AND ')}` : '';
        const [usageStatusBySoftware] = await pool.query(
            `SELECT sw.id AS softwareId, sw.name AS softwareName, co.id AS companyId, co.name AS companyName,
                    COUNT(*) AS totalCodes,
                    SUM(CASE WHEN asg.cnt > 0 THEN 1 ELSE 0 END) AS usedCodes,
                    SUM(CASE WHEN asg.cnt IS NULL THEN 1 ELSE 0 END) AS unusedCodes
             FROM lic_license_codes c
             JOIN lic_software_catalog sw ON sw.id = c.software_id
             JOIN lic_companies co ON co.id = c.company_id
             LEFT JOIN (SELECT code_id, COUNT(*) AS cnt FROM lic_license_code_assignments GROUP BY code_id) asg ON asg.code_id = c.id
             ${statusWhereSql}
             GROUP BY sw.id, sw.name, co.id, co.name ORDER BY sw.name ASC, co.name ASC`,
            statusFilterParams
        );
        const [[usageStatusTotal]] = await pool.query(
            `SELECT COUNT(*) AS totalCodes, SUM(CASE WHEN asg.cnt > 0 THEN 1 ELSE 0 END) AS usedCodes, SUM(CASE WHEN asg.cnt IS NULL THEN 1 ELSE 0 END) AS unusedCodes
             FROM lic_license_codes c
             LEFT JOIN (SELECT code_id, COUNT(*) AS cnt FROM lic_license_code_assignments GROUP BY code_id) asg ON asg.code_id = c.id
             ${statusWhereSql}`,
            statusFilterParams
        );
        const unusedWhereSql = ` WHERE ${[...statusFilterParts, 'a.id IS NULL'].join(' AND ')}`;
        const [unusedCodesRows] = await pool.query(
            `SELECT c.code AS licenseCode, co.name AS companyName, sw.name AS softwareName,
                    DATE_FORMAT(b.issued_date, '%Y-%m-%d') AS issuedDate, DATE_FORMAT(c.expiry_date, '%Y-%m-%d') AS expiryDate
             FROM lic_license_codes c
             JOIN lic_companies co ON co.id = c.company_id
             JOIN lic_software_catalog sw ON sw.id = c.software_id
             LEFT JOIN lic_license_batches b ON b.id = c.batch_id
             LEFT JOIN lic_license_code_assignments a ON a.code_id = c.id
             ${unusedWhereSql}
             ORDER BY sw.name ASC, co.name ASC, c.code ASC`,
            statusFilterParams
        );

        // --- 6) Danh mục & Tổng quan Phần mềm (tab "Phần mềm") — toàn bộ
        // danh mục phần mềm kèm tổng số mã đã cấp/số công ty đang dùng/số
        // nhân viên đang dùng của TỪNG phần mềm, độc lập với usageStatus ở
        // trên (vốn nhóm theo cả Công ty, ở đây gộp theo phần mềm thuần).
        const [softwareOverview] = await pool.query(
            `SELECT sw.id AS softwareId, sw.name AS softwareName, sw.code, sw.license_type AS licenseType,
                    sw.default_duration_months AS defaultDurationMonths, sw.max_assignees AS maxAssignees,
                    COUNT(DISTINCT c.id) AS totalCodes, COUNT(DISTINCT c.company_id) AS companyCount, COUNT(DISTINCT a.employee_id) AS employeeCount
             FROM lic_software_catalog sw
             LEFT JOIN lic_license_codes c ON c.software_id = sw.id${companyId ? ' AND c.company_id = ?' : ''}
             LEFT JOIN lic_license_code_assignments a ON a.code_id = c.id
             WHERE 1=1${softwareId ? ' AND sw.id = ?' : ''}
             GROUP BY sw.id, sw.name, sw.code, sw.license_type, sw.default_duration_months, sw.max_assignees
             ORDER BY sw.name ASC`,
            [...(companyId ? [companyId] : []), ...(softwareId ? [softwareId] : [])]
        );

        // --- 7) Lịch sử phát hành license (tab "Phát hành license") — lọc
        // riêng theo khoảng Ngày cấp, dùng chung bộ lọc Công ty/Phần mềm ở
        // đầu trang. Kỳ mua suy ra qua registration_id -> round_id (NULL cho
        // các lô lịch sử phát hành trước khi có tính năng Kỳ mua bắt buộc).
        const issuanceFromDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.issuanceFromDate || '') ? req.query.issuanceFromDate : null;
        const issuanceToDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.issuanceToDate || '') ? req.query.issuanceToDate : null;
        const issuanceFilterParts = [];
        const issuanceFilterParams = [];
        if (companyId) { issuanceFilterParts.push('b.company_id = ?'); issuanceFilterParams.push(companyId); }
        if (softwareId) { issuanceFilterParts.push('b.software_id = ?'); issuanceFilterParams.push(softwareId); }
        if (issuanceFromDate) { issuanceFilterParts.push('b.issued_date >= ?'); issuanceFilterParams.push(issuanceFromDate); }
        if (issuanceToDate) { issuanceFilterParts.push('b.issued_date <= ?'); issuanceFilterParams.push(issuanceToDate); }
        const issuanceWhereSql = issuanceFilterParts.length ? ` WHERE ${issuanceFilterParts.join(' AND ')}` : '';
        const [issuanceRows] = await pool.query(
            `SELECT b.id, DATE_FORMAT(b.issued_date, '%Y-%m-%d') AS issuedDate, co.name AS companyName, sw.name AS softwareName,
                    pr.name AS roundName, b.total_quantity AS totalQuantity, b.codes_generated AS codesGenerated,
                    DATE_FORMAT(b.expiry_date, '%Y-%m-%d') AS expiryDate, b.note
             FROM lic_license_batches b
             JOIN lic_companies co ON co.id = b.company_id
             JOIN lic_software_catalog sw ON sw.id = b.software_id
             LEFT JOIN lic_purchase_registrations reg ON reg.id = b.registration_id
             LEFT JOIN lic_purchase_rounds pr ON pr.id = reg.round_id
             ${issuanceWhereSql}
             ORDER BY b.issued_date DESC, b.id DESC`,
            issuanceFilterParams
        );
        const issuanceSummary = {
            batchCount: issuanceRows.length,
            totalQuantity: issuanceRows.reduce((s, r) => s + (Number(r.totalQuantity) || 0), 0),
            codesGenerated: issuanceRows.reduce((s, r) => s + (Number(r.codesGenerated) || 0), 0)
        };

        // --- 8) Lịch sử thu hồi license (tab "Thu hồi theo nhân viên" + mọi
        // hình thức thu hồi khác: hàng loạt ở tab Phân bổ, Gia hạn/Thu hồi
        // hàng loạt, tự động theo AD) — KHÔNG có bảng riêng lưu lịch sử thu
        // hồi, lấy từ Nhật ký hệ thống (system_logs) lọc riêng module LICENSE.
        // id = Date.now()*1000 + số thứ tự (xem writeAuditLog) nên tăng dần
        // đúng theo thời gian — lọc khoảng ngày bằng cách đổi ngày sang mốc
        // mili-giây rồi so khoảng id, KHÔNG parse cột timestamp (lưu dạng
        // chuỗi "HH:MM:SS DD/MM/YYYY" theo locale vi-VN, không so sánh được
        // trực tiếp bằng SQL).
        const REVOKE_ACTION_TYPES_MANUAL = ['UNASSIGN_CODE', 'UNASSIGN_CODE_BULK', 'BULK_RENEW_REVOKE'];
        const REVOKE_ACTION_TYPES_AUTO = ['AUTO_REVOKE_DISABLED_AD'];
        const revokeFromDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.revokeFromDate || '') ? req.query.revokeFromDate : null;
        const revokeToDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.revokeToDate || '') ? req.query.revokeToDate : null;
        const revokeType = ['manual', 'auto'].includes(req.query.revokeType) ? req.query.revokeType : null;
        const revokeActionTypes = revokeType === 'manual' ? REVOKE_ACTION_TYPES_MANUAL : revokeType === 'auto' ? REVOKE_ACTION_TYPES_AUTO : [...REVOKE_ACTION_TYPES_MANUAL, ...REVOKE_ACTION_TYPES_AUTO];
        const revokeFilterParts = [`module = 'LICENSE'`, `actionType IN (${revokeActionTypes.map(() => '?').join(',')})`];
        const revokeFilterParams = [...revokeActionTypes];
        if (revokeFromDate) { revokeFilterParts.push('id >= ?'); revokeFilterParams.push(new Date(`${revokeFromDate}T00:00:00`).getTime() * 1000); }
        if (revokeToDate) { revokeFilterParts.push('id <= ?'); revokeFilterParams.push(new Date(`${revokeToDate}T23:59:59.999`).getTime() * 1000); }
        const revokeWhereSql = ` WHERE ${revokeFilterParts.join(' AND ')}`;
        const [[revokeCountRow]] = await pool.query(`SELECT COUNT(*) AS cnt FROM system_logs${revokeWhereSql}`, revokeFilterParams);
        const [revokeRowsRaw] = await pool.query(
            `SELECT id, timestamp, username, fullName, actionType, description FROM system_logs${revokeWhereSql} ORDER BY id DESC LIMIT 500`,
            revokeFilterParams
        );
        const revokeRows = revokeRowsRaw.map(r => ({ ...r, revokeKind: REVOKE_ACTION_TYPES_AUTO.includes(r.actionType) ? 'auto' : 'manual' }));

        // --- 9) Đăng ký mua bản quyền — toàn bộ các kỳ (tab "Đăng ký mua bản
        // quyền") — tab gốc chỉ xem được đúng 1 Kỳ mua tại 1 thời điểm; báo
        // cáo này gộp mọi kỳ, lọc riêng theo Kỳ mua/Trạng thái (dùng chung bộ
        // lọc Công ty ở đầu trang, KHÔNG dùng bộ lọc Phần mềm vì phần mềm ở
        // đây suy ra qua round_item, không có trên chính dòng đăng ký).
        const regAllRoundId = req.query.regAllRoundId ? Number(req.query.regAllRoundId) : null;
        const regAllStatus = ['PENDING', 'APPROVED', 'ISSUED', 'REJECTED'].includes(req.query.regAllStatus) ? req.query.regAllStatus : null;
        const regAllFilterParts = [];
        const regAllFilterParams = [];
        if (regAllRoundId) { regAllFilterParts.push('r.round_id = ?'); regAllFilterParams.push(regAllRoundId); }
        if (companyId) { regAllFilterParts.push('r.company_id = ?'); regAllFilterParams.push(companyId); }
        if (regAllStatus) { regAllFilterParts.push('r.status = ?'); regAllFilterParams.push(regAllStatus); }
        const regAllWhereSql = regAllFilterParts.length ? ` WHERE ${regAllFilterParts.join(' AND ')}` : '';
        const [regAllRows] = await pool.query(
            `SELECT r.id, pr.name AS roundName, co.name AS companyName, COALESCE(sw.name, '—') AS softwareName,
                    r.current_quantity AS currentQuantity, r.requested_quantity AS requestedQuantity, r.unit_price AS unitPrice,
                    r.total_amount AS totalAmount, DATE_FORMAT(r.expiry_date, '%Y-%m-%d') AS expiryDate, r.status, r.created_at AS createdAt
             FROM lic_purchase_registrations r
             JOIN lic_purchase_rounds pr ON pr.id = r.round_id
             JOIN lic_companies co ON co.id = r.company_id
             JOIN lic_purchase_round_items ri ON ri.id = r.round_item_id
             LEFT JOIN lic_software_catalog sw ON sw.id = ri.software_id
             ${regAllWhereSql}
             ORDER BY r.id DESC`,
            regAllFilterParams
        );
        const regAllSummary = {
            total: regAllRows.length,
            pending: regAllRows.filter(r => r.status === 'PENDING').length,
            approved: regAllRows.filter(r => r.status === 'APPROVED').length,
            issued: regAllRows.filter(r => r.status === 'ISSUED').length,
            rejected: regAllRows.filter(r => r.status === 'REJECTED').length,
            totalAmount: regAllRows.reduce((s, r) => s + (Number(r.totalAmount) || 0), 0)
        };

        // --- 10) Phát hành đăng ký mua — Tổng hợp theo Kỳ (tab "Phát hành
        // đăng ký mua", góc nhìn Admin quản lý Kỳ mua) — mỗi Kỳ mua gộp thành
        // 1 dòng để so sánh nhanh giữa các kỳ, không lọc theo bộ lọc đầu trang
        // (so sánh toàn cảnh mọi công ty/phần mềm trong từng kỳ).
        const [roundsSummaryRows] = await pool.query(
            `SELECT pr.id AS roundId, pr.name AS roundName, pr.status AS roundStatus,
                    COUNT(DISTINCT r.company_id) AS companyCount,
                    COALESCE(SUM(r.requested_quantity), 0) AS totalQuantity,
                    COALESCE(SUM(r.total_amount), 0) AS totalAmount,
                    SUM(r.status = 'ISSUED') AS issuedCount,
                    SUM(r.status = 'PENDING') AS pendingCount
             FROM lic_purchase_rounds pr
             LEFT JOIN lic_purchase_registrations r ON r.round_id = pr.id
             GROUP BY pr.id, pr.name, pr.status
             ORDER BY pr.id DESC`
        );

        res.json({
            usage: { byCompany: usageByCompany, byOrgUnit: usageByOrgUnit, bySoftware: usageBySoftware, total: { cnt: usageTotal.cnt, userCnt: usageTotal.userCnt } },
            rounds: { purchaseRounds, purchaseRoundId, purchaseByCompany, budgetRounds, budgetRoundId, budgetRegByOrgUnit },
            recent: { period: recentPeriod, assignments: recentAssignments, trend: recentTrend },
            expiry: { months: expiryMonths, rows: expiryRows, summary: expirySummary },
            usageStatus: {
                bySoftware: usageStatusBySoftware,
                unusedCodes: unusedCodesRows,
                total: {
                    totalCodes: Number(usageStatusTotal.totalCodes) || 0,
                    usedCodes: Number(usageStatusTotal.usedCodes) || 0,
                    unusedCodes: Number(usageStatusTotal.unusedCodes) || 0
                }
            },
            softwareOverview,
            issuanceHistory: { rows: issuanceRows, summary: issuanceSummary },
            revocationHistory: { rows: revokeRows, total: Number(revokeCountRow.cnt) || 0 },
            purchaseRegistrationsAll: { rows: regAllRows, summary: regAllSummary },
            roundsSummary: roundsSummaryRows
        });
    } catch (err) {
        console.error('❌ Lỗi tải báo cáo License:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// ============================================================
// MODULE QUẢN LÝ CNTT — theo dõi ngày hết hạn các dịch vụ/bản quyền do CNTT
// quản lý (cước Internet, bản quyền Firewall, tên miền, SSL, email, phần mềm
// hệ thống, phần mềm khác...) và tự động gửi email nhắc trước khi hết hạn.
// Trước đây chỉ Admin truy cập được — không có quyền riêng nào để giao module
// này cho 1 người phụ trách CNTT không phải Admin, nay thêm quyền itAssetsManager
// (giống mô hình licenseManager/budgetManager) để gán được mà không cần cấp
// toàn quyền Admin.
// ============================================================
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function requireItAssetsOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.itAssetsManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người quản lý CNTT.' });
    }
    next();
}

// (Quyền Chỉ xem) Bản ĐỌC — thêm perms.itAssetsViewer, dùng cho route GET.
function requireItAssetsViewOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.itAssetsManager && !req.user.perms.itAssetsViewer)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý CNTT, hoặc Người xem CNTT.' });
    }
    next();
}

app.get('/api/it/bootstrap', requireAuth, requireItAssetsViewOrAdmin, async (req, res) => {
    try {
        const [categories] = await pool.query('SELECT * FROM it_categories ORDER BY sort_order, name');
        const [items] = await pool.query('SELECT * FROM it_items WHERE deleted_at IS NULL ORDER BY expiry_date');
        const reminderConfig = await getItReminderConfig();
        const lastCheckAt = await getItExpiryLastCheckAt();
        res.json({
            categories: categories.map(mapItCategory),
            items: items.map(mapItItem),
            reminderConfig,
            lastCheckAt: lastCheckAt || null
        });
    } catch (err) {
        console.error('❌ Lỗi tải dữ liệu module Quản lý CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Danh mục loại dịch vụ/bản quyền (tự cấu hình được) ---
app.post('/api/it/categories', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên danh mục không được để trống.' });
        const sortOrder = Number.isFinite(Number(req.body && req.body.sortOrder)) ? Number(req.body.sortOrder) : 0;
        const [result] = await pool.query('INSERT INTO it_categories (name, active, sort_order) VALUES (?, TRUE, ?)', [name, sortOrder]);
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'CREATE_IT_CATEGORY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm danh mục CNTT [${name}].` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên danh mục đã tồn tại.' });
        console.error('❌ Lỗi thêm danh mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.put('/api/it/categories/:id', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên danh mục không được để trống.' });
        const sortOrder = Number.isFinite(Number(req.body && req.body.sortOrder)) ? Number(req.body.sortOrder) : 0;
        const active = req.body && req.body.active !== undefined ? !!req.body.active : true;
        const [result] = await pool.query('UPDATE it_categories SET name = ?, sort_order = ?, active = ? WHERE id = ?', [name, sortOrder, active, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy danh mục.' });
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'UPDATE_IT_CATEGORY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật danh mục CNTT [${name}].` });
        res.json({ success: true });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Tên danh mục đã tồn tại.' });
        console.error('❌ Lỗi cập nhật danh mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.delete('/api/it/categories/:id', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM it_categories WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy danh mục.' });
        const [used] = await pool.query('SELECT COUNT(*) AS cnt FROM it_items WHERE category_id = ?', [id]);
        if (used[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — danh mục này vẫn còn đầu mục đang theo dõi. Hãy xóa/chuyển các đầu mục đó trước.' });
        await pool.query('DELETE FROM it_categories WHERE id = ?', [id]);
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'DELETE_IT_CATEGORY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa danh mục CNTT [${rows[0].name}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa danh mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Đầu mục theo dõi gia hạn ---
async function validateItItemBody(body, { partial = false } = {}) {
    const out = {};
    if (!partial || body.name !== undefined) {
        out.name = String((body && body.name) || '').trim();
        if (!out.name) return { error: 'Tên đầu mục không được để trống.' };
        if (out.name.length > 255) return { error: 'Tên đầu mục quá dài (tối đa 255 ký tự).' };
    }
    if (!partial || body.categoryId !== undefined) {
        const categoryId = Number(body && body.categoryId);
        if (!Number.isInteger(categoryId) || categoryId <= 0) return { error: 'Vui lòng chọn Danh mục.' };
        const [cat] = await pool.query('SELECT id FROM it_categories WHERE id = ?', [categoryId]);
        if (!cat[0]) return { error: 'Danh mục không tồn tại.' };
        out.categoryId = categoryId;
    }
    if (!partial || body.expiryDate !== undefined) {
        if (!validDateStr(body && body.expiryDate)) return { error: 'Ngày hết hạn không hợp lệ.' };
        out.expiryDate = body.expiryDate;
    }
    if (body && body.startDate !== undefined) {
        if (body.startDate && !validDateStr(body.startDate)) return { error: 'Ngày bắt đầu không hợp lệ.' };
        out.startDate = body.startDate || null;
    }
    if (body && body.provider !== undefined) {
        const provider = String(body.provider || '').trim();
        if (provider.length > 255) return { error: 'Nhà cung cấp quá dài (tối đa 255 ký tự).' };
        out.provider = provider || null;
    }
    if (body && body.description !== undefined) {
        const description = String(body.description || '').trim();
        if (description.length > 1000) return { error: 'Mô tả quá dài (tối đa 1000 ký tự).' };
        out.description = description || null;
    }
    if (body && body.cost !== undefined) {
        if (body.cost === null || body.cost === '') {
            out.cost = null;
        } else {
            const cost = Number(body.cost);
            if (!Number.isFinite(cost) || cost < 0) return { error: 'Chi phí không hợp lệ.' };
            out.cost = cost;
        }
    }
    if (body && body.ownerUserId !== undefined) {
        if (body.ownerUserId === null || body.ownerUserId === '') {
            out.ownerUserId = null;
        } else {
            const ownerUserId = Number(body.ownerUserId);
            const [u] = await pool.query('SELECT id FROM users WHERE id = ?', [ownerUserId]);
            if (!u[0]) return { error: 'Người phụ trách (tài khoản hệ thống) không tồn tại.' };
            out.ownerUserId = ownerUserId;
        }
    }
    if (body && body.ownerEmail !== undefined) {
        const ownerEmail = String(body.ownerEmail || '').trim();
        if (ownerEmail && !EMAIL_RE.test(ownerEmail)) return { error: 'Email người phụ trách không hợp lệ.' };
        out.ownerEmail = ownerEmail || null;
    }
    if (body && body.active !== undefined) out.active = !!body.active;
    return { value: out };
}

app.post('/api/it/items', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const { error, value } = await validateItItemBody(req.body || {});
        if (error) return res.status(400).json({ error });
        const nowIso = new Date().toISOString();
        const [result] = await pool.query(
            `INSERT INTO it_items (category_id, name, provider, description, start_date, expiry_date, cost, owner_user_id, owner_email, active, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?, ?)`,
            [value.categoryId, value.name, value.provider || null, value.description || null, value.startDate || null, value.expiryDate, value.cost === undefined ? null : value.cost, value.ownerUserId === undefined ? null : value.ownerUserId, value.ownerEmail || null, req.user.username, nowIso, nowIso]
        );
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'CREATE_IT_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: value.name, description: `Thêm đầu mục CNTT [${value.name}], hạn ${value.expiryDate}.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi thêm đầu mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.put('/api/it/items/:id', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM it_items WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đầu mục.' });
        const { error, value } = await validateItItemBody(req.body || {});
        if (error) return res.status(400).json({ error });
        await pool.query(
            `UPDATE it_items SET category_id = ?, name = ?, provider = ?, description = ?, start_date = ?, expiry_date = ?, cost = ?, owner_user_id = ?, owner_email = ?, active = ?, updated_at = ? WHERE id = ?`,
            [value.categoryId, value.name, value.provider || null, value.description || null, value.startDate || null, value.expiryDate, value.cost === undefined ? null : value.cost, value.ownerUserId === undefined ? null : value.ownerUserId, value.ownerEmail || null, value.active === undefined ? true : value.active, new Date().toISOString(), id]
        );
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'UPDATE_IT_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: value.name, description: `Cập nhật đầu mục CNTT [${value.name}], hạn ${value.expiryDate}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi cập nhật đầu mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
// Xóa mềm — trước đây DELETE cứng vĩnh viễn (khác hẳn module Tài liệu có
// Thùng rác/khôi phục). Đánh dấu deleted_at, không xóa dữ liệu thật, nên có
// thể khôi phục qua POST /api/it/items/:id/restore bên dưới nếu xóa nhầm.
app.delete('/api/it/items/:id', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM it_items WHERE id = ? AND deleted_at IS NULL', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đầu mục.' });
        await pool.query('UPDATE it_items SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'DELETE_IT_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa đầu mục CNTT [${rows[0].name}] (đã chuyển vào Thùng rác, có thể khôi phục).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa đầu mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/it/items/:id/restore', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT name FROM it_items WHERE id = ? AND deleted_at IS NOT NULL', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy đầu mục đã xóa để khôi phục.' });
        await pool.query('UPDATE it_items SET deleted_at = NULL WHERE id = ?', [id]);
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'RESTORE_IT_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Khôi phục đầu mục CNTT [${rows[0].name}] từ Thùng rác.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi khôi phục đầu mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Nhập hàng loạt Đầu mục theo dõi từ file Excel (.xlsx) — client tự đọc
// file bằng ExcelJS rồi gửi lên đúng mảng JSON đã parse (server không nhận
// file thô), giống hệt cơ chế import Công ty/Nhân viên module License và
// nhập Excel module Ngân sách.
//
// Đối chiếu trùng lặp theo (Danh mục + Tên đầu mục, không phân biệt hoa/
// thường) — đây là 2 trường gần nhất với 1 "khóa tự nhiên" cho loại dữ liệu
// này (không có mã như nhân viên License). Quy trình 2 lượt gọi API:
//   Lượt 1 (không kèm duplicateAction): server chỉ ĐỐI CHIẾU, KHÔNG ghi gì —
//     nếu phát hiện dòng trùng, trả về needsConfirmation + danh sách để
//     client hỏi người dùng muốn "Ghi đè" hay "Bỏ qua" trước khi ghi thật.
//   Lượt 2 (kèm duplicateAction='overwrite'|'skip'): ghi thật theo lựa chọn.
// Dòng KHÔNG trùng luôn được tạo mới ở cả 2 trường hợp.
app.post('/api/it/items/import', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    let conn;
    try {
        const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, 2000) : [];
        if (rows.length === 0) return res.status(400).json({ error: 'File không có dữ liệu hợp lệ.' });
        const duplicateAction = ['overwrite', 'skip'].includes(req.body && req.body.duplicateAction) ? req.body.duplicateAction : null;

        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [categories] = await conn.query('SELECT id, name FROM it_categories');
        const categoryIdByName = new Map(categories.map(c => [c.name.trim().toLowerCase(), c.id]));
        const [existingItems] = await conn.query('SELECT id, category_id, name FROM it_items WHERE deleted_at IS NULL');
        const existingByKey = new Map(existingItems.map(it => [`${it.category_id}::${it.name.trim().toLowerCase()}`, it]));

        const errors = [];
        const plannedCreates = [];
        const plannedUpdates = []; // { id, value }
        const duplicateLabels = [];
        // Trùng NGAY TRONG file (2 dòng cùng Danh mục + Tên) là lỗi dữ liệu đầu
        // vào, không phải "trùng với dữ liệu đã có" cần hỏi ghi đè/bỏ qua.
        const seenKeysInFile = new Map(); // key -> rowNo dòng đầu tiên gặp
        const nowIso = new Date().toISOString();

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i] || {};
            const rowNo = i + 2;
            const categoryName = String(r.danh_muc || '').trim();
            const categoryId = categoryIdByName.get(categoryName.toLowerCase());
            if (!categoryId) {
                errors.push(`Dòng ${rowNo}: không tìm thấy danh mục [${categoryName || '(trống)'}] — tạo danh mục trước khi nhập.`);
                continue;
            }
            const expiryDate = parseImportDateToIso(r.ngay_het_han);
            if (r.ngay_het_han && !expiryDate) {
                errors.push(`Dòng ${rowNo}: Ngày hết hạn [${r.ngay_het_han}] không hợp lệ (dùng định dạng yyyy-mm-dd hoặc dd/mm/yyyy).`);
                continue;
            }
            const startDateRaw = String(r.ngay_bat_dau || '').trim();
            const startDate = startDateRaw ? parseImportDateToIso(startDateRaw) : null;
            if (startDateRaw && !startDate) {
                errors.push(`Dòng ${rowNo}: Ngày bắt đầu [${r.ngay_bat_dau}] không hợp lệ (dùng định dạng yyyy-mm-dd hoặc dd/mm/yyyy).`);
                continue;
            }
            const costRaw = String(r.chi_phi || '').trim();

            const { error, value } = await validateItItemBody({
                name: r.ten_dau_muc,
                categoryId,
                provider: r.nha_cung_cap,
                startDate: startDate || null,
                expiryDate: expiryDate || '',
                cost: costRaw === '' ? null : costRaw,
                ownerEmail: r.nguoi_phu_trach_email,
                description: r.mo_ta
            });
            if (error) { errors.push(`Dòng ${rowNo}: ${error}`); continue; }

            const key = `${value.categoryId}::${value.name.trim().toLowerCase()}`;
            if (seenKeysInFile.has(key)) {
                errors.push(`Dòng ${rowNo}: đầu mục [${value.name}] bị trùng với dòng ${seenKeysInFile.get(key)} trong cùng file này — sửa lại file, mỗi đầu mục chỉ nên xuất hiện 1 lần.`);
                continue;
            }
            seenKeysInFile.set(key, rowNo);

            const existing = existingByKey.get(key);
            if (existing) {
                duplicateLabels.push(value.name);
                if (duplicateAction === 'overwrite') plannedUpdates.push({ id: existing.id, value });
                // duplicateAction === 'skip' hoặc chưa quyết định: không ghi gì cho dòng này ở đây.
            } else {
                plannedCreates.push(value);
            }
        }

        // Còn dòng trùng mà CLIENT CHƯA CHO BIẾT muốn xử lý thế nào — dừng lại,
        // không ghi bất kỳ thứ gì (kể cả các dòng KHÔNG trùng), để tránh 1 lượt
        // "nhập thử" (trước khi người dùng bấm xác nhận) đã âm thầm tạo dữ liệu.
        if (duplicateLabels.length > 0 && !duplicateAction) {
            await conn.rollback();
            conn.release();
            return res.json({ needsConfirmation: true, duplicateCount: duplicateLabels.length, duplicateLabels });
        }

        for (const value of plannedCreates) {
            await conn.query(
                `INSERT INTO it_items (category_id, name, provider, description, start_date, expiry_date, cost, owner_email, active, created_by, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?, ?)`,
                [value.categoryId, value.name, value.provider || null, value.description || null, value.startDate || null, value.expiryDate, value.cost === undefined ? null : value.cost, value.ownerEmail || null, req.user.username, nowIso, nowIso]
            );
        }
        for (const { id, value } of plannedUpdates) {
            await conn.query(
                `UPDATE it_items SET provider = ?, description = ?, start_date = ?, expiry_date = ?, cost = ?, owner_email = ?, updated_at = ? WHERE id = ?`,
                [value.provider || null, value.description || null, value.startDate || null, value.expiryDate, value.cost === undefined ? null : value.cost, value.ownerEmail || null, nowIso, id]
            );
        }
        const created = plannedCreates.length;
        const updated = plannedUpdates.length;
        const skipped = duplicateAction === 'skip' ? duplicateLabels.length : 0;

        await conn.commit();
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'IMPORT_IT_ITEMS', status: errors.length ? 'PARTIAL' : 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'Đầu mục theo dõi CNTT', description: `Nhập Excel: ${created} đầu mục mới, ${updated} cập nhật, ${skipped} bỏ qua (trùng), ${errors.length} lỗi.` });
        res.json({ success: true, created, updated, skipped, errors });
    } catch (err) {
        if (conn) { try { await conn.rollback(); } catch (_) {} }
        console.error('❌ Lỗi nhập Excel đầu mục CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        if (conn) conn.release();
    }
});

// --- Cấu hình mốc nhắc hẹn (dùng chung cho toàn bộ đầu mục) ---
app.put('/api/it/reminder-config', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const enabled = req.body && req.body.enabled !== undefined ? !!req.body.enabled : true;
        const daysBeforeListRaw = Array.isArray(req.body && req.body.daysBeforeList) ? req.body.daysBeforeList : [];
        const daysBeforeList = daysBeforeListRaw.map(Number);
        if (!daysBeforeList.length || daysBeforeList.some(n => !Number.isInteger(n) || n < 1 || n > 365)) {
            return res.status(400).json({ error: 'Danh sách mốc nhắc phải có ít nhất 1 mốc, mỗi mốc là số nguyên từ 1 đến 365 ngày.' });
        }
        const value = { enabled, daysBeforeList: [...new Set(daysBeforeList)].sort((a, b) => b - a) };
        await pool.query(
            'INSERT INTO app_configs (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_value = ?',
            ['itReminderConfig', JSON.stringify(value), JSON.stringify(value)]
        );
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'UPDATE_IT_REMINDER_CONFIG', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'Cấu hình nhắc hẹn', description: `Cập nhật cấu hình nhắc hẹn CNTT: ${enabled ? 'bật' : 'tắt'}, mốc [${value.daysBeforeList.join(', ')}] ngày.` });
        res.json({ success: true, reminderConfig: value });
    } catch (err) {
        console.error('❌ Lỗi cập nhật cấu hình nhắc hẹn CNTT:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Kích hoạt kiểm tra & gửi nhắc ngay (thủ công, giống nút "Đồng bộ AD ngay") ---
app.post('/api/it/check-expiry-now', requireAuth, requireItAssetsOrAdmin, async (req, res) => {
    try {
        const result = await runExpiryReminderCheck();
        await setItExpiryLastCheckAt();
        await writeAuditLog({ module: 'IT_ASSETS', actionType: 'CHECK_EXPIRY_NOW', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: 'Kiểm tra hạn CNTT', description: `Kiểm tra thủ công: ${result.checked} đầu mục, ${result.sent} email nhắc đã gửi.` });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('❌ Lỗi kiểm tra hạn CNTT thủ công:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// =====================================================================
// MODULE QUẢN LÝ NGÂN SÁCH (budget2_*) — độc lập hoàn toàn với lic_budget_*.
// Quy trình 3 giai đoạn Đề xuất -> Phê duyệt -> Sử dụng, lưu chung 1 bảng
// budget2_lines, phân biệt bằng cột stage. Xem chú thích chi tiết ở schema.sql.
// =====================================================================
function requireBudgetOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.budgetManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người quản lý Ngân sách.' });
    }
    next();
}

// (Quyền Chỉ xem) Bản ĐỌC — thêm perms.budgetViewer, dùng cho route GET. Từ
// đợt thêm 3 quyền "theo phòng" (budgetDeptTransfer/budgetDeptViewer/
// budgetDeptReportViewer, xem chú thích ở dưới), cả 3 đều được xem bootstrap
// (danh sách dòng) — dữ liệu trả về đã tự lọc đúng Phạm vi của họ ở
// getUserBudgetScope()/budgetTargetInUserScope(), nên không lộ dữ liệu ngoài
// phòng dù middleware này cho qua.
function requireBudgetViewOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.budgetManager || p.budgetViewer || p.budgetApprover || p.budgetDeptTransfer || p.budgetDeptViewer || p.budgetDeptReportViewer || p.budgetSubmitProposal || p.budgetSubmitApproved || p.budgetSelfApprove)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý Ngân sách, Người xem Ngân sách, Người duyệt Ngân sách, hoặc 1 trong các quyền theo phòng.' });
    }
    next();
}

// (Quyền Người duyệt — tách riêng khỏi quyền Quản lý) Dùng CHỈ cho các route
// duyệt/từ chối/yêu cầu bổ sung (cả giai đoạn Đề xuất lẫn Phê duyệt) của
// module Ngân sách — Admin luôn được, nhưng budgetManager (tạo/sửa/gửi)
// KHÔNG còn tự động có quyền duyệt dòng của người khác nữa; phải được cấp
// thêm perms.budgetApprover riêng.
function requireBudgetApproveOrAdmin(req, res, next) {
    if (!req.user || !req.user.perms || (!req.user.perms.admin && !req.user.perms.budgetApprover)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người duyệt Ngân sách.' });
    }
    next();
}

// (Quyền "Tự phê duyệt ngân sách" — budgetSelfApprove) Dùng RIÊNG cho 2 route
// Duyệt (approve-proposal/approve) — KHÔNG áp dụng cho Từ chối/Yêu cầu bổ
// sung, vẫn giữ nguyên requireBudgetApproveOrAdmin như trước. Quyền này hoàn
// toàn ĐỘC LẬP với Admin/budgetApprover: chỉ mở cổng vào route (để người CHỈ
// có budgetSelfApprove, không có Admin/budgetApprover, còn gọi được route);
// bên trong handler còn 1 lớp kiểm tra nữa (xem 2 route bên dưới) để đảm bảo
// quyền này CHỈ duyệt được đúng dòng do chính mình tạo, không mở thêm quyền
// duyệt dòng của người khác.
function requireBudgetApproveOrSelfOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.budgetApprover || p.budgetSelfApprove)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người duyệt Ngân sách, hoặc Quyền tự phê duyệt ngân sách.' });
    }
    next();
}

// (3 quyền "theo phòng" mới) Khác hẳn Phạm vi Ngân sách cũ (chỉ là add-on TÙY
// CHỌN đi kèm budgetManager/budgetViewer, dễ quên gán) — 3 quyền này là vai
// trò ĐỘC LẬP, hẹp hơn, LUÔN bắt buộc có Phạm vi Đơn vị đi kèm (ép validate ở
// PUT/POST /api/users), dành cho người chỉ cần đúng 1 khả năng trong phạm vi
// phòng mình, không cần toàn quyền Quản lý/Chỉ xem không giới hạn công ty:
//   - budgetDeptTransfer: CHỈ bấm được nút "Chuyển sang Phê duyệt"/"Chuyển
//     sang Sử dụng" — không tạo/sửa/xóa được dòng ngân sách nào.
//   - budgetDeptViewer: CHỈ xem được 3 tab Đề xuất/Phê duyệt/Sử dụng (không
//     xem được tab Báo cáo trừ khi có thêm budgetDeptReportViewer).
//   - budgetDeptReportViewer: CHỈ xem được tab Báo cáo (tách riêng khỏi xem
//     dữ liệu thô — 1 người có thể chỉ cần xem số liệu tổng hợp, không cần
//     thấy từng dòng chi tiết).
// Cả 3 quyền đều đã bao gồm Quản lý/Chỉ xem/Duyệt (budgetManager/budgetViewer/
// budgetApprover/admin) — ai có 1 trong các quyền rộng đó thì luôn được, chỉ
// thêm 3 quyền này làm lối vào hẹp hơn cho người không có quyền rộng.
function requireBudgetTransferOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.budgetManager || p.budgetDeptTransfer)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý Ngân sách, hoặc Quyền chuyển ngân sách theo phòng.' });
    }
    next();
}
// (Báo cáo tách riêng khỏi xem dữ liệu thô) budgetDeptTransfer/budgetDeptViewer
// KHÔNG tự động xem được Báo cáo — phải có thêm budgetDeptReportViewer, hoặc
// 1 trong các quyền rộng (Quản lý/Chỉ xem/Duyệt/Admin) như trước giờ.
function requireBudgetReportViewOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.budgetManager || p.budgetViewer || p.budgetApprover || p.budgetDeptReportViewer)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý Ngân sách, Người xem Ngân sách, Người duyệt Ngân sách, hoặc Quyền xem báo cáo theo phòng.' });
    }
    next();
}

// (Quyền "Gửi phê duyệt" tách riêng — độc lập hoàn toàn với Quản lý/budgetDeptTransfer)
// CHỈ cho phép đổi DRAFT -> SUBMITTED (gửi phê duyệt) đúng 1 giai đoạn tương
// ứng, KHÔNG tạo/sửa/xóa/chuyển giai đoạn được gì — tách riêng Đề xuất/Phê
// duyệt vì 1 người có thể chỉ phụ trách gửi đúng 1 trong 2 giai đoạn. Bắt
// buộc chọn Phạm vi Ngân sách khi bật (xem validate ở saveUser(), app.js).
function requireBudgetSubmitProposalOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.budgetManager || p.budgetSubmitProposal)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý Ngân sách, hoặc Quyền gửi phê duyệt Ngân sách đề xuất.' });
    }
    next();
}
function requireBudgetSubmitApprovedOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.budgetManager || p.budgetSubmitApproved)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên, Người quản lý Ngân sách, hoặc Quyền gửi phê duyệt Ngân sách phê duyệt.' });
    }
    next();
}

// (Phạm vi Ngân sách) Có cho phép user (Admin luôn cho phép, budgetManager/
// budgetViewer KHÔNG có phạm vi = không giới hạn) tác động/xem 1 dòng có
// company_id/org_unit_id cho trước hay không — dùng lại đúng logic
// scopeContainsTarget() đã có sẵn cho phạm vi tự phục vụ License. Lấy danh
// sách đơn vị mới nhất từ DB (không cache) vì cây tổ chức hiếm khi đổi
// nhưng phải luôn đúng, và đây không phải đường nóng (hot path) cần tối ưu.
async function budgetTargetInUserScope(user, companyId, orgUnitId) {
    if (user.perms && user.perms.admin) return true;
    const scope = getUserBudgetScope(user);
    if (!scope) return true;
    const [orgUnits] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
    return scopeContainsTarget(scope, orgUnits, companyId, orgUnitId);
}
const BUDGET_SCOPE_FORBIDDEN_MSG = 'Dòng ngân sách này nằm ngoài phạm vi Công ty/Đơn vị được gán cho bạn.';

// (Phạm vi Ngân sách - Báo cáo) Xây fragment SQL lọc theo phạm vi cho các
// câu SUM/GROUP BY của báo cáo — CHỈ gọi khi scope khác null (Admin/không
// có phạm vi giữ nguyên câu SQL cũ hoàn toàn, không thêm điều kiện gì, để
// không có rủi ro hồi quy cho trường hợp phổ biến nhất — không giới hạn).
// colPrefix (VD 'a') dùng khi budget2_lines có alias trong câu SQL (câu
// variance dùng alias 'a'); để trống khi không có alias.
function buildBudgetScopeSqlFilter(scope, allOrgUnits, colPrefix = '') {
    const p = colPrefix ? `${colPrefix}.` : '';
    if (scope.type === 'COMPANY') {
        const unitIds = allOrgUnits.filter(u => Number(u.company_id) === scope.id).map(u => u.id);
        if (!unitIds.length) return { sql: `(${p}company_id = ?)`, params: [scope.id] };
        return { sql: `((${p}company_id = ?) OR (${p}company_id IS NULL AND ${p}org_unit_id IN (${unitIds.map(() => '?').join(',')})))`, params: [scope.id, ...unitIds] };
    }
    // scope.type === 'ORG_UNIT' — chứa chính đơn vị đó + mọi đơn vị con cháu,
    // cộng thêm dòng chỉ gắn Công ty (không gắn Đơn vị) của ĐÚNG công ty chứa
    // đơn vị được gán phạm vi (khớp đúng ngữ nghĩa scopeContainsTarget()).
    const subtreeIds = orgUnitSubtreeIds(allOrgUnits, scope.id);
    const scopeUnit = allOrgUnits.find(u => u.id === scope.id);
    const inList = subtreeIds.map(() => '?').join(',');
    if (scopeUnit && scopeUnit.company_id != null) {
        return { sql: `((${p}org_unit_id IN (${inList})) OR (${p}org_unit_id IS NULL AND ${p}company_id = ?))`, params: [...subtreeIds, scopeUnit.company_id] };
    }
    return { sql: `(${p}org_unit_id IN (${inList}))`, params: subtreeIds };
}

function mapBudget2Line(l) {
    return {
        id: l.id,
        stage: l.stage,
        parentId: l.parent_id,
        sourceLineId: l.source_line_id,
        companyId: l.company_id,
        orgUnitId: l.org_unit_id,
        content: l.content,
        description: l.description,
        quantity: Number(l.quantity),
        unitPrice: Number(l.unit_price),
        vatPercent: Number(l.vat_percent),
        totalAmount: Number(l.total_amount),
        budgetType: l.budget_type,
        itemCategory: l.item_category,
        softwareId: l.software_id,
        usageStatus: l.usage_status,
        reallocationReason: l.reallocation_reason,
        status: l.status,
        note: l.note,
        createdBy: l.created_by,
        createdAt: l.created_at,
        updatedBy: l.updated_by,
        updatedAt: l.updated_at,
        decidedBy: l.decided_by,
        decidedAt: l.decided_at,
        budgetYear: l.budget_year,
        budgetMonth: l.budget_month,
        purchaseMonth: l.purchase_month,
        editRequested: !!l.edit_requested
    };
}

function computeBudget2Total(quantity, unitPrice, vatPercent) {
    const qty = Number(quantity) || 0;
    const price = Number(unitPrice) || 0;
    const vat = Number(vatPercent) || 0;
    return Math.round(qty * price * (1 + vat / 100) * 100) / 100;
}

// requireYear=false dành riêng cho mục con Sử dụng — mục con LUÔN kế thừa
// budget_year/budget_month của mục cha (không cho chọn riêng), nên không
// validate/trả về budgetYear/budgetMonth trong trường hợp đó.
// Danh mục phân loại NGÂN SÁCH (khác budgetType OPEX/CAPEX — đây là phân
// loại THEO ĐỐI TƯỢNG mua/chi để phục vụ báo cáo nhóm theo danh mục) — chỉ
// bắt buộc chọn ở dòng gốc (Đề xuất/Phê duyệt), mục con Sử dụng LUÔN kế thừa
// nguyên văn từ dòng cha (giống Nội dung/Mô tả) vì cùng là 1 khoản ngân sách,
// không tự phân loại lại khi ghi nhận từng lần sử dụng.
// (Đợt gộp danh mục) Trước đây đây là 1 mảng/object viết cứng (chỉ đúng 4
// giá trị SOFTWARE/HARDWARE/SERVICE/SYSTEM) — nay đọc từ bảng
// budget2_item_categories (Hệ thống > Quản lý danh mục) để Admin tự thêm
// được danh mục mới mà không cần sửa mã nguồn. Mỗi route gọi
// getBudget2CategoryCatalog() đúng 1 lần rồi truyền kết quả xuống các hàm
// bên dưới, tránh mỗi dòng Excel/mỗi lần validate lại tự query DB riêng.
async function getBudget2CategoryCatalog(includeInactive = false) {
    const [rows] = await pool.query(
        includeInactive
            ? 'SELECT code, name FROM budget2_item_categories ORDER BY sort_order, name'
            : 'SELECT code, name FROM budget2_item_categories WHERE active = 1 ORDER BY sort_order, name'
    );
    return rows;
}
// Nhập Excel: người dùng gõ/copy đúng nhãn tiếng Việt hiển thị trong file mẫu
// (VD "Phần mềm"), không gõ mã nội bộ — chuẩn hóa cả 2 chiều (nhãn hoặc mã
// đều chấp nhận, không phân biệt hoa/thường) trước khi đối chiếu.
function normalizeBudget2ItemCategory(raw, catalog) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const upper = s.toUpperCase();
    if (catalog.some(c => c.code === upper)) return upper;
    const found = catalog.find(c => c.name.toLowerCase() === s.toLowerCase());
    return found ? found.code : null;
}

// (F15) Trần trên hợp lý cho Số lượng/Đơn giá — cột CSDL là DECIMAL(18,2),
// trước đây chỉ chặn giá trị <= 0 mà không có trần trên, 1 giá trị cực lớn
// (VD gõ nhầm thêm số 0) có thể gây tràn/méo tổng trong báo cáo tài chính
// toàn công ty mà không có cảnh báo rõ ràng nào.
const MAX_BUDGET2_QUANTITY = 1000000;
const MAX_BUDGET2_UNIT_PRICE = 1e12;

// (F19) Danh mục Công ty/Đơn vị hiện có, dùng để kiểm tra companyId/orgUnitId
// client gửi lên có THẬT SỰ tồn tại/khớp nhau hay không — trước đây chỉ luồng
// nhập Excel (import) làm việc này, còn 3 endpoint nhập tay (thêm/sửa dòng,
// nhập trực tiếp phê duyệt) hoàn toàn tin theo ID client gửi, có thể lọt dữ
// liệu rác (ID không tồn tại, đơn vị không thuộc đúng công ty) làm méo báo
// cáo theo Công ty/Đơn vị.
async function getBudget2OrgScopeCatalog() {
    const [companies] = await pool.query('SELECT id FROM lic_companies');
    const [units] = await pool.query('SELECT id, company_id FROM lic_org_units');
    return {
        companyIds: new Set(companies.map(c => c.id)),
        unitsById: new Map(units.map(u => [u.id, u.company_id]))
    };
}

function validateBudget2LineInput(body, opts = {}, categoryCatalog = [], orgScopeCatalog = null) {
    const requireYear = opts.requireYear !== false;
    const content = String((body && body.content) || '').trim();
    if (!content) return { error: 'Nội dung không được để trống.' };
    const quantity = Number(body.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) return { error: 'Số lượng phải là số dương.' };
    if (quantity > MAX_BUDGET2_QUANTITY) return { error: `Số lượng vượt quá giới hạn cho phép (tối đa ${MAX_BUDGET2_QUANTITY.toLocaleString('vi-VN')}).` };
    const unitPrice = Number(body.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) return { error: 'Đơn giá không hợp lệ.' };
    if (unitPrice > MAX_BUDGET2_UNIT_PRICE) return { error: `Đơn giá vượt quá giới hạn cho phép (tối đa ${MAX_BUDGET2_UNIT_PRICE.toLocaleString('vi-VN')}).` };
    const vatPercent = body.vatPercent === undefined || body.vatPercent === null || body.vatPercent === '' ? 0 : Number(body.vatPercent);
    if (!Number.isFinite(vatPercent) || vatPercent < 0 || vatPercent > 100) return { error: 'VAT% không hợp lệ (0-100).' };
    const budgetType = body.budgetType === 'CAPEX' ? 'CAPEX' : (body.budgetType === 'OPEX' ? 'OPEX' : null);
    if (!budgetType) return { error: 'Loại ngân sách phải là OPEX hoặc CAPEX.' };
    const itemCategory = categoryCatalog.some(c => c.code === body.itemCategory) ? body.itemCategory : null;
    if (requireYear && !itemCategory) return { error: 'Vui lòng chọn Danh mục.' };
    // (Liên kết tùy chọn tới danh mục Bản quyền) Chỉ để lấy "Loại license"
    // cho báo cáo xuất Excel — không bắt buộc, không validate tồn tại ở đây
    // (nếu phần mềm bị xóa khỏi danh mục Bản quyền sau này, báo cáo chỉ đơn
    // giản không join ra được tên/loại license, không phải lỗi nghiêm trọng
    // cần chặn lưu dòng ngân sách).
    const softwareId = body.softwareId ? Number(body.softwareId) : null;
    const companyId = body.companyId ? Number(body.companyId) : null;
    const orgUnitId = body.orgUnitId ? Number(body.orgUnitId) : null;
    if (orgScopeCatalog) {
        if (companyId && !orgScopeCatalog.companyIds.has(companyId)) return { error: 'Công ty không tồn tại.' };
        if (orgUnitId) {
            if (!orgScopeCatalog.unitsById.has(orgUnitId)) return { error: 'Đơn vị không tồn tại.' };
            if (companyId && orgScopeCatalog.unitsById.get(orgUnitId) !== companyId) return { error: 'Đơn vị không thuộc công ty đã chọn.' };
        }
    }
    const description = body.description ? String(body.description).trim() : null;
    const note = body.note ? String(body.note).trim() : null;
    let budgetYear = null;
    let budgetMonth = null;
    if (requireYear) {
        budgetYear = Number(body.budgetYear);
        if (!Number.isInteger(budgetYear) || budgetYear < 2000 || budgetYear > 2100) return { error: 'Năm ngân sách không hợp lệ (2000-2100).' };
        budgetMonth = Number(body.budgetMonth);
        if (!Number.isInteger(budgetMonth) || budgetMonth < 1 || budgetMonth > 12) return { error: 'Tháng ngân sách không hợp lệ (1-12).' };
    }
    return { content, quantity, unitPrice, vatPercent, budgetType, itemCategory, softwareId, companyId, orgUnitId, description, note, budgetYear, budgetMonth };
}

// --- Bootstrap: toàn bộ dòng ngân sách + danh mục Công ty/Đơn vị (chỉ đọc, tái
// sử dụng lic_companies/lic_org_units do module Bản quyền đã quản lý sẵn) ---
app.get('/api/budget2/bootstrap', requireAuth, requireBudgetViewOrAdmin, async (req, res) => {
    try {
        const [lines] = await pool.query('SELECT * FROM budget2_lines ORDER BY id DESC');
        const [companies] = await pool.query('SELECT id, name, code, company_type AS companyType FROM lic_companies WHERE active = 1 ORDER BY name');
        const [orgUnits] = await pool.query('SELECT id, company_id AS companyId, parent_id AS parentId, name, level_label AS levelLabel FROM lic_org_units ORDER BY name');
        const categories = await getBudget2CategoryCatalog();
        // (Liên kết Phần mềm — Loại license cho báo cáo) Danh mục Bản quyền chỉ
        // đọc, dùng cho dropdown "Phần mềm liên kết" khi Danh mục = Phần mềm —
        // xem software_id ở budget2_lines/schema.sql.
        const [software] = await pool.query('SELECT id, name, license_type AS licenseType FROM lic_software_catalog ORDER BY name');
        // (Phạm vi Ngân sách) Nếu user được gán phạm vi Công ty/Đơn vị, chỉ trả
        // về đúng các dòng thuộc phạm vi đó — Admin và người KHÔNG có phạm vi
        // (mặc định) vẫn thấy toàn bộ như trước, không đổi gì. Danh mục Công
        // ty/Đơn vị/Loại vẫn trả đủ nguyên vẹn (dữ liệu tham chiếu cho dropdown,
        // không phải dữ liệu cần giới hạn).
        const budgetScope = getUserBudgetScope(req.user);
        const scopedLines = (req.user.perms.admin || !budgetScope)
            ? lines
            : lines.filter(l => scopeContainsTarget(budgetScope, orgUnits.map(u => ({ id: u.id, parent_id: u.parentId, company_id: u.companyId })), l.company_id, l.org_unit_id));
        res.json({
            lines: scopedLines.map(mapBudget2Line),
            companies,
            orgUnits,
            categories: categories.map(c => ({ code: c.code, name: c.name })),
            software
        });
    } catch (err) {
        console.error('❌ Lỗi tải dữ liệu module Quản lý Ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Quản lý Danh mục hệ thống (budget2_item_categories) — CRUD dành cho
// Hệ thống > Quản lý danh mục, CHỈ Admin (không mở cho budgetManager, khác
// với các route /api/budget2/* khác) vì đây là danh mục nền tảng dùng chung,
// không phải nghiệp vụ ngân sách hàng ngày. code sinh tự động từ name (bỏ
// dấu, viết hoa, thay ký tự khác chữ/số bằng "_") để người dùng chỉ cần gõ
// đúng 1 ô Tên danh mục, không cần hiểu khái niệm "mã nội bộ". code KHÔNG
// đổi được sau khi tạo — mọi budget2_lines.item_category đang trỏ theo code,
// đổi code sẽ làm mất liên kết dữ liệu cũ.
function slugifyBudget2CategoryCode(name, existingCodes) {
    let base = String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/đ/gi, 'd').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!base) base = 'DANH_MUC';
    let code = base;
    let n = 1;
    while (existingCodes.includes(code)) { code = `${base}_${++n}`; }
    return code;
}
app.get('/api/budget2/categories', requireAuth, requireAdmin, async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT id, code, name, active FROM budget2_item_categories ORDER BY sort_order, name');
        res.json({ categories: rows.map(r => ({ id: r.id, code: r.code, name: r.name, active: !!r.active })) });
    } catch (err) {
        console.error('❌ Lỗi tải danh mục hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.post('/api/budget2/categories', requireAuth, requireAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên danh mục không được để trống.' });
        if (name.length > 100) return res.status(400).json({ error: 'Tên danh mục quá dài (tối đa 100 ký tự).' });
        const [existing] = await pool.query('SELECT code FROM budget2_item_categories');
        const code = slugifyBudget2CategoryCode(name, existing.map(r => r.code));
        const [maxRow] = await pool.query('SELECT COALESCE(MAX(sort_order), 0) AS m FROM budget2_item_categories');
        const [result] = await pool.query('INSERT INTO budget2_item_categories (code, name, active, sort_order) VALUES (?, ?, 1, ?)', [code, name, maxRow[0].m + 1]);
        await writeAuditLog({ module: 'SYSTEM', actionType: 'CREATE_BUDGET2_CATEGORY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm danh mục hệ thống [${name}] (mã ${code}) cho Ngân sách.` });
        res.json({ success: true, id: result.insertId, code });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Danh mục này đã tồn tại.' });
        console.error('❌ Lỗi thêm danh mục hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.put('/api/budget2/categories/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const name = String((req.body && req.body.name) || '').trim();
        if (!name) return res.status(400).json({ error: 'Tên danh mục không được để trống.' });
        if (name.length > 100) return res.status(400).json({ error: 'Tên danh mục quá dài (tối đa 100 ký tự).' });
        const active = req.body && req.body.active !== undefined ? !!req.body.active : true;
        const [result] = await pool.query('UPDATE budget2_item_categories SET name = ?, active = ? WHERE id = ?', [name, active, id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: 'Không tìm thấy danh mục.' });
        await writeAuditLog({ module: 'SYSTEM', actionType: 'UPDATE_BUDGET2_CATEGORY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Cập nhật danh mục hệ thống [${name}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi cập nhật danh mục hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.delete('/api/budget2/categories/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT code, name FROM budget2_item_categories WHERE id = ?', [id]);
        if (!rows[0]) return res.status(404).json({ error: 'Không tìm thấy danh mục.' });
        const [used] = await pool.query('SELECT COUNT(*) AS cnt FROM budget2_lines WHERE item_category = ?', [rows[0].code]);
        if (used[0].cnt > 0) return res.status(400).json({ error: 'Không thể xóa — danh mục này đang được dùng ở dòng Ngân sách. Có thể tắt "Đang dùng" thay vì xóa.' });
        await pool.query('DELETE FROM budget2_item_categories WHERE id = ?', [id]);
        await writeAuditLog({ module: 'SYSTEM', actionType: 'DELETE_BUDGET2_CATEGORY', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rows[0].name, description: `Xóa danh mục hệ thống [${rows[0].name}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi xóa danh mục hệ thống:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Tạo dòng Đề xuất mới ---
app.post('/api/budget2/lines', requireAuth, requireBudgetOrAdmin, async (req, res) => {
    try {
        const v = validateBudget2LineInput(req.body || {}, {}, await getBudget2CategoryCatalog(), await getBudget2OrgScopeCatalog());
        if (v.error) return res.status(400).json({ error: v.error });
        if (!await budgetTargetInUserScope(req.user, v.companyId, v.orgUnitId)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
        const now = new Date().toISOString();
        const [result] = await pool.query(
            `INSERT INTO budget2_lines
                (stage, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, status, note, created_by, created_at, budget_year, budget_month)
             VALUES ('PROPOSED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?)`,
            [v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, req.user.username, now, v.budgetYear, v.budgetMonth]
        );
        await writeAuditLog({ module: 'BUDGET2', actionType: 'CREATE_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: v.content, description: `Lưu nháp đề xuất ngân sách [${v.content}] tháng ${v.budgetMonth}/${v.budgetYear}, thành tiền ${totalAmount.toLocaleString('vi-VN')}.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi tạo đề xuất ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Gửi phê duyệt 1 nháp Đề xuất (DRAFT -> SUBMITTED) — từ lúc này đề xuất
// mới thật sự vào hàng chờ duyệt và bị khóa sửa (xem PUT .../lines/:id).
// Trước đó, dù đã tạo/nhập Excel, đề xuất vẫn chỉ là nháp riêng của người tạo,
// người phê duyệt không thấy và không thể duyệt/từ chối/yêu cầu bổ sung. ---
app.post('/api/budget2/lines/:id/submit-proposal', requireAuth, requireBudgetSubmitProposalOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'PROPOSED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy đề xuất.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status !== 'DRAFT') return res.status(400).json({ error: 'Đề xuất này không còn ở dạng nháp.' });
        const [upd] = await pool.query("UPDATE budget2_lines SET status = 'SUBMITTED', updated_by = ?, updated_at = ? WHERE id = ? AND status = 'DRAFT'", [req.user.username, new Date().toISOString(), id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đề xuất này vừa được thay đổi, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'SUBMIT_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Gửi phê duyệt đề xuất ngân sách [${line.content}] (từ nháp).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi gửi phê duyệt đề xuất ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Sửa 1 dòng (Đề xuất chưa gửi Phê duyệt, dòng Phê duyệt chưa quyết định,
// HOẶC mục con Sử dụng) — module này CHỈ giai đoạn Phê duyệt mới có bước
// duyệt/từ chối, Đề xuất và Sử dụng không cần duyệt. ---
app.put('/api/budget2/lines/:id', requireAuth, requireBudgetOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ?', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        const updNow = new Date().toISOString();

        if (line.stage === 'PROPOSED') {
            // (Tách biệt Đề xuất/Phê duyệt) Đề xuất không còn "gửi sang Phê
            // duyệt" (tạo bản sao ở giai đoạn khác) — Duyệt/Từ chối nay đổi
            // TRẠNG THÁI ngay trên chính dòng này (xem /approve-proposal,
            // /reject-proposal bên dưới). Người quản lý Ngân sách chỉ được sửa
            // khi CHƯA bị quyết định (SUBMITTED); riêng Admin được sửa cả dòng
            // đã duyệt/từ chối (VD sửa lại số liệu nhập sai) — không ảnh hưởng
            // dữ liệu nơi khác vì Đề xuất không sinh dòng ở giai đoạn khác.
            // Nháp (DRAFT, chưa gửi phê duyệt) luôn sửa tự do — chưa vào hàng
            // chờ duyệt nên không cần khóa gì cả, khác hẳn SUBMITTED.
            if (line.status !== 'DRAFT') {
                if (line.status !== 'SUBMITTED' && !req.user.perms.admin) {
                    return res.status(400).json({ error: 'Đề xuất đã được duyệt/từ chối, không thể sửa.' });
                }
                // (Khóa sửa khi đang chờ duyệt) Xem chú thích cột edit_requested ở
                // schema.sql — chỉ mở khóa đúng 1 lần khi người phê duyệt chủ động
                // yêu cầu bổ sung, tự khóa lại ngay sau khi sửa xong bên dưới.
                if (line.status === 'SUBMITTED' && !line.edit_requested && !req.user.perms.admin) {
                    return res.status(400).json({ error: 'Đề xuất đang chờ duyệt — chỉ có thể sửa/bổ sung khi người phê duyệt yêu cầu bổ sung.' });
                }
            }
            // (Chỉ người tạo mới sửa) Trước đây BẤT KỲ ai có quyền Ngân sách
            // cùng phạm vi đều sửa được dòng Nháp/chờ bổ sung của người KHÁC —
            // dễ ghi đè nhầm số liệu người khác đang nhập dở. Nay chỉ người tạo
            // (created_by) hoặc Admin mới sửa được. created_by rỗng (dữ liệu cũ
            // trước khi có cột này) không bị chặn.
            if (!req.user.perms.admin && line.created_by && line.created_by !== req.user.username) {
                return res.status(403).json({ error: 'Chỉ người tạo dòng này mới được sửa.' });
            }
            const v = validateBudget2LineInput(req.body || {}, {}, await getBudget2CategoryCatalog(), await getBudget2OrgScopeCatalog());
            if (v.error) return res.status(400).json({ error: v.error });
            if (!await budgetTargetInUserScope(req.user, v.companyId, v.orgUnitId)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
            const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
            await pool.query(
                `UPDATE budget2_lines SET company_id = ?, org_unit_id = ?, content = ?, description = ?, quantity = ?, unit_price = ?, vat_percent = ?, total_amount = ?, budget_type = ?, item_category = ?, software_id = ?, note = ?, budget_year = ?, budget_month = ?, edit_requested = 0, updated_by = ?, updated_at = ? WHERE id = ?`,
                [v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, v.budgetYear, v.budgetMonth, req.user.username, updNow, id]
            );
            await writeAuditLog({ module: 'BUDGET2', actionType: 'UPDATE_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: v.content, description: `Cập nhật đề xuất ngân sách [${v.content}]${line.status === 'DRAFT' ? ' (nháp)' : (line.status !== 'SUBMITTED' ? ' (đã quyết định — Admin sửa lại)' : '')}.` });
            return res.json({ success: true });
        }

        if (line.stage === 'APPROVED') {
            // Người quản lý Ngân sách chỉ sửa được khi CHƯA quyết định
            // (SUBMITTED); Admin được sửa cả dòng đã duyệt/từ chối. Riêng dòng
            // đã ĐƯỢC DUYỆT đã tự sinh 1 dòng Sử dụng (mục cha) sao chép y hệt
            // nội dung/số liệu — phải cập nhật đồng bộ luôn dòng đó, nếu không
            // sẽ lệch số liệu vĩnh viễn giữa 2 giai đoạn.
            // Nháp (DRAFT, chưa gửi phê duyệt) luôn sửa tự do — xem chú thích ở
            // nhánh PROPOSED phía trên.
            if (line.status !== 'DRAFT') {
                if (line.status !== 'SUBMITTED' && !req.user.perms.admin) {
                    return res.status(400).json({ error: 'Dòng ngân sách phê duyệt đã được duyệt/từ chối, không thể sửa.' });
                }
                // (Khóa sửa khi đang chờ duyệt) Xem chú thích cột edit_requested ở
                // schema.sql — chỉ mở khóa đúng 1 lần khi người phê duyệt chủ động
                // yêu cầu bổ sung, tự khóa lại ngay sau khi sửa xong bên dưới.
                if (line.status === 'SUBMITTED' && !line.edit_requested && !req.user.perms.admin) {
                    return res.status(400).json({ error: 'Dòng ngân sách phê duyệt đang chờ duyệt — chỉ có thể sửa/bổ sung khi người phê duyệt yêu cầu bổ sung.' });
                }
            }
            // (Chỉ người tạo mới sửa) Xem chú thích đầy đủ ở nhánh PROPOSED phía trên.
            if (!req.user.perms.admin && line.created_by && line.created_by !== req.user.username) {
                return res.status(403).json({ error: 'Chỉ người tạo dòng này mới được sửa.' });
            }
            const v = validateBudget2LineInput(req.body || {}, {}, await getBudget2CategoryCatalog(), await getBudget2OrgScopeCatalog());
            if (v.error) return res.status(400).json({ error: v.error });
            if (!await budgetTargetInUserScope(req.user, v.companyId, v.orgUnitId)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
            const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
            if (line.status === 'APPROVED') {
                const conn = await pool.getConnection();
                try {
                    await conn.beginTransaction();
                    await conn.query(
                        `UPDATE budget2_lines SET company_id = ?, org_unit_id = ?, content = ?, description = ?, quantity = ?, unit_price = ?, vat_percent = ?, total_amount = ?, budget_type = ?, item_category = ?, software_id = ?, note = ?, budget_year = ?, budget_month = ?, edit_requested = 0, updated_by = ?, updated_at = ? WHERE id = ?`,
                        [v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, v.budgetYear, v.budgetMonth, req.user.username, updNow, id]
                    );
                    const [usedRows] = await conn.query('SELECT id FROM budget2_lines WHERE source_line_id = ?', [id]);
                    if (usedRows[0]) {
                        await conn.query(
                            `UPDATE budget2_lines SET company_id = ?, org_unit_id = ?, content = ?, description = ?, quantity = ?, unit_price = ?, vat_percent = ?, total_amount = ?, budget_type = ?, item_category = ?, software_id = ?, note = ?, budget_year = ?, budget_month = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
                            [v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, v.budgetYear, v.budgetMonth, req.user.username, updNow, usedRows[0].id]
                        );
                    }
                    await conn.commit();
                    if (usedRows[0]) await recomputeBudget2ParentUsage(usedRows[0].id);
                } catch (e) {
                    await conn.rollback().catch(() => {});
                    throw e;
                } finally {
                    conn.release();
                }
            } else {
                await pool.query(
                    `UPDATE budget2_lines SET company_id = ?, org_unit_id = ?, content = ?, description = ?, quantity = ?, unit_price = ?, vat_percent = ?, total_amount = ?, budget_type = ?, item_category = ?, software_id = ?, note = ?, budget_year = ?, budget_month = ?, edit_requested = 0, updated_by = ?, updated_at = ? WHERE id = ?`,
                    [v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, v.budgetYear, v.budgetMonth, req.user.username, updNow, id]
                );
            }
            await writeAuditLog({ module: 'BUDGET2', actionType: 'UPDATE_APPROVED_PENDING', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: v.content, description: `Cập nhật dòng ngân sách phê duyệt [${v.content}]${line.status === 'DRAFT' ? ' (nháp)' : (line.status !== 'SUBMITTED' ? ` (đã ${line.status === 'APPROVED' ? 'duyệt — Admin sửa lại, đồng bộ dòng Sử dụng' : 'từ chối — Admin sửa lại'})` : ' (chờ duyệt)')}.` });
            return res.json({ success: true });
        }

        if (line.stage === 'USED' && !line.parent_id) {
            // (Khóa cứng) Dòng cha Sử dụng do hệ thống tự sinh khi duyệt dòng
            // Phê duyệt gốc — Nội dung/Mô tả/Số tiền/Loại PHẢI luôn đúng y hệt
            // dòng Phê duyệt gốc để đảm bảo đối chiếu số liệu chính xác (yêu
            // cầu #2 khi thiết kế lại module). Chỉ cho sửa Công ty/Đơn vị +
            // Ghi chú — thông tin phân loại/hành chính, không phải số liệu
            // tài chính, nên không phá vỡ nguyên tắc khóa cứng.
            const companyId = req.body && req.body.companyId ? Number(req.body.companyId) : null;
            const orgUnitId = req.body && req.body.orgUnitId ? Number(req.body.orgUnitId) : null;
            if (!await budgetTargetInUserScope(req.user, companyId, orgUnitId)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
            const note = req.body && req.body.note ? String(req.body.note).trim() : null;
            await pool.query('UPDATE budget2_lines SET company_id = ?, org_unit_id = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?', [companyId, orgUnitId, note, req.user.username, updNow, id]);
            await writeAuditLog({ module: 'BUDGET2', actionType: 'UPDATE_USAGE_PARENT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Cập nhật Công ty/Đơn vị/Ghi chú của mục ngân sách sử dụng [${line.content}].` });
            return res.json({ success: true });
        }

        if (line.stage === 'USED' && line.parent_id) {
            const [parentRows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ?', [line.parent_id]);
            const parent = parentRows[0];
            if (!parent) return res.status(404).json({ error: 'Không tìm thấy mục cha.' });
            // (Khóa Nội dung/Mô tả) Giống hệt lúc tạo — sửa mục con cũng không
            // được đổi Nội dung/Mô tả khác với dòng Phê duyệt gốc. itemCategory
            // kế thừa nguyên văn nên đối chiếu với TOÀN BỘ danh mục (kể cả đã ẩn)
            // — 1 danh mục cũ bị Admin ẩn đi vẫn phải giữ nguyên trên các dòng
            // lịch sử đã dùng nó, không được tự ý null hóa.
            const v = validateBudget2LineInput({ ...req.body, content: parent.content, description: parent.description, itemCategory: parent.item_category, softwareId: parent.software_id }, { requireYear: false }, await getBudget2CategoryCatalog(true), await getBudget2OrgScopeCatalog());
            if (v.error) return res.status(400).json({ error: v.error });
            const pm = validateBudget2PurchaseMonth(req.body || {});
            if (pm.error) return res.status(400).json({ error: pm.error });
            const reallocationReason = req.body && req.body.reallocationReason ? String(req.body.reallocationReason).trim() : null;
            if (v.budgetType !== parent.budget_type && !reallocationReason) {
                return res.status(400).json({ error: 'Mục con khác loại ngân sách (OPEX/CAPEX) với mục cha — bắt buộc nhập lý do tái phân bổ.' });
            }
            const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
            await pool.query(
                `UPDATE budget2_lines SET content = ?, description = ?, quantity = ?, unit_price = ?, vat_percent = ?, total_amount = ?, budget_type = ?, item_category = ?, software_id = ?, note = ?, reallocation_reason = ?, purchase_month = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
                [v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, reallocationReason, pm.purchaseMonth, req.user.username, updNow, id]
            );
            await recomputeBudget2ParentUsage(line.parent_id);
            await writeAuditLog({ module: 'BUDGET2', actionType: 'UPDATE_USAGE_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: v.content, description: `Cập nhật mục sử dụng con [${v.content}].` });
            return res.json({ success: true });
        }

        return res.status(400).json({ error: 'Dòng này không cho phép sửa trực tiếp.' });
    } catch (err) {
        console.error('❌ Lỗi cập nhật dòng ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Đổi người phụ trách (created_by) 1 dòng ngân sách — CHỈ Admin, dùng khi
// người nhập ban đầu đã nghỉ việc: gán lại cho người khác để người đó có
// quyền sửa dòng Nháp/chờ bổ sung (xem kiểm tra created_by ở PUT phía trên).
// Không giới hạn theo stage/status — Admin luôn sửa được mọi dòng nên đổi chủ
// sở hữu ở bất kỳ trạng thái nào đều không mở thêm lỗ hổng.
app.put('/api/budget2/lines/:id/owner', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const newOwner = req.body && req.body.username ? String(req.body.username).trim() : '';
        if (!newOwner) return res.status(400).json({ error: 'Vui lòng chọn người phụ trách mới.' });

        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ?', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách.' });

        const [userRows] = await pool.query('SELECT username, active FROM users WHERE username = ?', [newOwner]);
        const targetUser = userRows[0];
        if (!targetUser) return res.status(400).json({ error: 'Người dùng không tồn tại.' });
        if (!targetUser.active) return res.status(400).json({ error: 'Người dùng đã bị khóa, không thể gán làm người phụ trách.' });

        const oldOwner = line.created_by || '(chưa có)';
        await pool.query('UPDATE budget2_lines SET created_by = ? WHERE id = ?', [newOwner, id]);
        await writeAuditLog({ module: 'BUDGET2', actionType: 'REASSIGN_OWNER', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Đổi người phụ trách dòng ngân sách [${line.content}] từ "${oldOwner}" sang "${newOwner}".` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi đổi người phụ trách dòng ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Xóa 1 dòng (Đề xuất chưa gửi Phê duyệt, dòng Phê duyệt chưa quyết định,
// HOẶC mục con Sử dụng) ---
app.delete('/api/budget2/lines/:id', requireAuth, requireBudgetOrAdmin, async (req, res) => {
    // (Xóa chỉ dành cho Admin) Sửa vẫn mở cho cả Người quản lý Ngân sách, nhưng
    // xóa (mất vĩnh viễn, kể cả mở lại dòng Phê duyệt gốc) chỉ Admin mới được
    // thao tác — theo yêu cầu siết quyền, tránh xóa nhầm hàng loạt.
    if (!req.user.perms.admin) {
        return res.status(403).json({ error: 'Chỉ Quản trị viên mới có quyền xóa dòng ngân sách.' });
    }
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ?', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách.' });

        if (line.stage === 'PROPOSED') {
            // Đề xuất không sinh dòng ở giai đoạn khác dù đã duyệt/từ chối —
            // Admin (đã kiểm tra ở trên) xóa được ở mọi trạng thái, an toàn.
            await pool.query('DELETE FROM budget2_lines WHERE id = ?', [id]);
            await writeAuditLog({ module: 'BUDGET2', actionType: 'DELETE_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Xóa đề xuất ngân sách [${line.content}]${line.status !== 'SUBMITTED' ? ' (đã quyết định)' : ''}.` });
            return res.json({ success: true });
        }

        if (line.stage === 'APPROVED') {
            if (line.status === 'APPROVED') {
                // Dòng đã DUYỆT đã tự sinh 1 dòng Sử dụng (mục cha) — chỉ cho
                // xóa nếu dòng đó CHƯA có mục sử dụng con nào (giống hệt quy
                // tắc xóa trực tiếp 1 dòng Sử dụng ở nhánh USED bên dưới),
                // tránh mất lịch sử sử dụng thật đã ghi nhận.
                const [usedRows] = await pool.query('SELECT id FROM budget2_lines WHERE source_line_id = ?', [id]);
                const usedParent = usedRows[0];
                if (usedParent) {
                    const [childRows] = await pool.query('SELECT COUNT(*) AS cnt FROM budget2_lines WHERE parent_id = ?', [usedParent.id]);
                    if (childRows[0].cnt > 0) {
                        return res.status(400).json({ error: 'Dòng này đã có mục sử dụng con ghi nhận (tab Ngân sách sử dụng) — xóa hết mục con đó trước khi xóa dòng phê duyệt gốc.' });
                    }
                    const conn = await pool.getConnection();
                    try {
                        await conn.beginTransaction();
                        await conn.query('DELETE FROM budget2_lines WHERE id = ?', [usedParent.id]);
                        await conn.query('DELETE FROM budget2_lines WHERE id = ?', [id]);
                        await conn.commit();
                    } catch (e) {
                        await conn.rollback().catch(() => {});
                        throw e;
                    } finally {
                        conn.release();
                    }
                    await writeAuditLog({ module: 'BUDGET2', actionType: 'DELETE_APPROVED_PENDING', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Xóa dòng ngân sách phê duyệt [${line.content}] (đã duyệt) — xóa kèm dòng Sử dụng tương ứng (chưa có mục con).` });
                    return res.json({ success: true });
                }
            }
            await pool.query('DELETE FROM budget2_lines WHERE id = ?', [id]);
            await writeAuditLog({ module: 'BUDGET2', actionType: 'DELETE_APPROVED_PENDING', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Xóa dòng ngân sách phê duyệt [${line.content}]${line.status !== 'SUBMITTED' ? ` (đã ${line.status === 'APPROVED' ? 'duyệt' : 'từ chối'})` : ' (chờ duyệt)'}.` });
            return res.json({ success: true });
        }

        if (line.stage === 'USED' && line.parent_id) {
            await pool.query('DELETE FROM budget2_lines WHERE id = ?', [id]);
            await recomputeBudget2ParentUsage(line.parent_id);
            await writeAuditLog({ module: 'BUDGET2', actionType: 'DELETE_USAGE_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Xóa mục sử dụng con [${line.content}].` });
            return res.json({ success: true });
        }

        if (line.stage === 'USED' && !line.parent_id) {
            // Chỉ cho xóa dòng cha khi CHƯA có mục con nào (chưa ghi nhận sử
            // dụng thực tế gì) — có mục con rồi thì xóa sẽ mất luôn lịch sử sử
            // dụng thật, không chấp nhận được.
            const [childRows] = await pool.query('SELECT COUNT(*) AS cnt FROM budget2_lines WHERE parent_id = ?', [id]);
            if (childRows[0].cnt > 0) {
                return res.status(400).json({ error: 'Không thể xóa vì đã có mục sử dụng con — xóa hết mục con trước.' });
            }
            const conn = await pool.getConnection();
            try {
                await conn.beginTransaction();
                await conn.query('DELETE FROM budget2_lines WHERE id = ?', [id]);
                if (line.source_line_id) {
                    // Mở lại đúng dòng Phê duyệt gốc để có thể duyệt lại (VD lỡ
                    // duyệt nhầm) — không xóa dòng Phê duyệt, chỉ đưa về đúng
                    // trạng thái chờ duyệt ban đầu.
                    await conn.query("UPDATE budget2_lines SET status = 'SUBMITTED', decided_by = NULL, decided_at = NULL WHERE id = ?", [line.source_line_id]);
                }
                await conn.commit();
            } catch (e) {
                await conn.rollback().catch(() => {});
                throw e;
            } finally {
                conn.release();
            }
            await writeAuditLog({ module: 'BUDGET2', actionType: 'DELETE_USAGE_PARENT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Xóa mục ngân sách sử dụng [${line.content}] (chưa có mục con) — mở lại dòng Phê duyệt gốc để duyệt lại.` });
            return res.json({ success: true });
        }

        return res.status(400).json({ error: 'Dòng này không cho phép xóa trực tiếp.' });
    } catch (err) {
        console.error('❌ Lỗi xóa dòng ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Duyệt/Từ chối 1 dòng Đề xuất — chỉ đổi TRẠNG THÁI ngay trên chính dòng
// này, KHÔNG sinh dòng nào ở giai đoạn khác. Trước đây "Gửi duyệt" tạo 1 bản
// sao ở giai đoạn Phê duyệt (source_line_id trỏ về đề xuất gốc); nay 2 giai
// đoạn Đề xuất/Phê duyệt tách biệt hoàn toàn — Phê duyệt luôn nhập tay/Excel
// độc lập (xem /api/budget2/lines/approved-direct, /api/budget2/import ở
// dưới), không còn đọc dữ liệu từ Đề xuất nữa. Áp dụng đúng quy tắc chặn tự
// duyệt như mọi luồng duyệt khác trong hệ thống. ---
app.post('/api/budget2/lines/:id/approve-proposal', requireAuth, requireBudgetApproveOrSelfOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'PROPOSED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy đề xuất.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status === 'DRAFT') return res.status(400).json({ error: 'Đề xuất này vẫn đang ở dạng nháp — người tạo cần bấm "Gửi phê duyệt" trước.' });
        if (line.status !== 'SUBMITTED') return res.status(400).json({ error: 'Đề xuất này đã được xử lý trước đó.' });
        // (Quyền "Tự phê duyệt ngân sách" — budgetSelfApprove) Quyền RIÊNG,
        // ĐỘC LẬP hoàn toàn với Admin/budgetApprover — PHẢI có đúng cờ này
        // (không xét req.user.perms.admin) mới tự duyệt được dòng do chính
        // mình tạo. Dòng của NGƯỜI KHÁC thì vẫn theo quy tắc cũ (Admin hoặc
        // budgetApprover) — người chỉ có budgetSelfApprove không duyệt được
        // dòng của người khác.
        if (line.created_by === req.user.username) {
            if (!req.user.perms.budgetSelfApprove) return res.status(403).json({ error: 'Không thể tự duyệt đề xuất do chính mình tạo — cần được cấp quyền "Tự phê duyệt ngân sách".' });
        } else if (!req.user.perms.admin && !req.user.perms.budgetApprover) {
            return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người duyệt Ngân sách để duyệt đề xuất của người khác.' });
        }
        const now = new Date().toISOString();
        const [upd] = await pool.query("UPDATE budget2_lines SET status = 'APPROVED', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'SUBMITTED'", [req.user.username, now, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đề xuất này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'APPROVE_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Duyệt đề xuất ngân sách [${line.content}] — dòng ở lại giai đoạn Đề xuất, không sinh dòng nào ở Phê duyệt.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi duyệt đề xuất ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/budget2/lines/:id/reject-proposal', requireAuth, requireBudgetApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'PROPOSED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy đề xuất.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status === 'DRAFT') return res.status(400).json({ error: 'Đề xuất này vẫn đang ở dạng nháp — người tạo cần bấm "Gửi phê duyệt" trước.' });
        if (line.status !== 'SUBMITTED') return res.status(400).json({ error: 'Đề xuất này đã được xử lý trước đó.' });
        if (line.created_by === req.user.username) return res.status(403).json({ error: 'Không thể tự từ chối đề xuất do chính mình tạo.' });
        const now = new Date().toISOString();
        const [upd] = await pool.query("UPDATE budget2_lines SET status = 'REJECTED', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'SUBMITTED'", [req.user.username, now, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đề xuất này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'REJECT_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Từ chối đề xuất ngân sách [${line.content}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối đề xuất ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Yêu cầu bổ sung thông tin cho 1 đề xuất đang chờ duyệt — mở khóa PUT
// /api/budget2/lines/:id đúng 1 lần (đặt edit_requested = 1) để người tạo
// (hoặc bất kỳ ai có quyền Ngân sách) sửa lại/bổ sung, PUT sẽ tự khóa lại
// ngay sau khi sửa xong. Áp dụng đúng quy tắc chặn tự thao tác trên đề xuất
// do chính mình tạo như Duyệt/Từ chối — nếu không, người tạo có thể tự "yêu
// cầu bổ sung" chính đề xuất của mình để tự mở khóa sửa, vô hiệu hóa hoàn
// toàn mục đích của cơ chế khóa.
app.post('/api/budget2/lines/:id/request-supplement-proposal', requireAuth, requireBudgetApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Vui lòng nhập nội dung cần bổ sung.' });
        if (reason.length > 400) return res.status(400).json({ error: 'Nội dung cần bổ sung quá dài (tối đa 400 ký tự).' });
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'PROPOSED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy đề xuất.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status === 'DRAFT') return res.status(400).json({ error: 'Đề xuất này vẫn đang ở dạng nháp — người tạo cần bấm "Gửi phê duyệt" trước.' });
        if (line.status !== 'SUBMITTED') return res.status(400).json({ error: 'Đề xuất này đã được xử lý trước đó.' });
        // Admin được miễn trừ chặn tự thao tác ở đây (khác Duyệt/Từ chối) vì
        // Admin vốn đã bỏ qua hoàn toàn cờ edit_requested khi sửa (xem PUT
        // .../lines/:id) — tự "yêu cầu bổ sung" trên đề xuất của chính mình
        // không mở thêm quyền gì mà Admin chưa sẵn có, chỉ đỡ phải nhờ người
        // khác bấm hộ.
        if (line.created_by === req.user.username && !req.user.perms.admin) return res.status(403).json({ error: 'Không thể tự yêu cầu bổ sung đề xuất do chính mình tạo.' });
        const stamp = `[Yêu cầu bổ sung - ${new Date().toLocaleString('vi-VN')} - ${req.user.name}] ${reason}`;
        const newNote = line.note ? `${line.note}\n${stamp}` : stamp;
        if (newNote.length > 500) return res.status(400).json({ error: 'Ghi chú đã gần đầy, không đủ chỗ để thêm yêu cầu bổ sung — hãy rút gọn nội dung.' });
        const [upd] = await pool.query("UPDATE budget2_lines SET edit_requested = 1, note = ? WHERE id = ? AND status = 'SUBMITTED'", [newNote, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Đề xuất này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'REQUEST_SUPPLEMENT_PROPOSAL', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Yêu cầu bổ sung thông tin cho đề xuất ngân sách [${line.content}]: ${reason}` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi yêu cầu bổ sung đề xuất ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Chuyển 1 đề xuất ĐÃ DUYỆT (giai đoạn Đề xuất) sang giai đoạn Phê duyệt —
// tạo 1 dòng MỚI ở Phê duyệt (copy nguyên nội dung/số lượng/giá/loại/danh
// mục/công ty/đơn vị), status bắt đầu ở SUBMITTED (vào thẳng hàng chờ duyệt,
// không cần "Gửi phê duyệt" thêm — nội dung đã được duyệt ở Đề xuất rồi).
// Dòng Đề xuất gốc GIỮ NGUYÊN (không xóa/đổi trạng thái) — chỉ đánh dấu "đã
// chuyển" bằng cách kiểm tra có dòng Phê duyệt nào source_line_id trỏ về nó
// hay chưa (không cần thêm cột CSDL), và chặn chuyển lại lần 2 cho cùng 1
// đề xuất để tránh tạo trùng lặp dữ liệu ở Phê duyệt.
app.post('/api/budget2/lines/:id/transfer-to-approved', requireAuth, requireBudgetTransferOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'PROPOSED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy đề xuất.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status !== 'APPROVED') return res.status(400).json({ error: 'Chỉ chuyển được đề xuất đã ở trạng thái "Đã duyệt".' });
        const [existingRows] = await pool.query("SELECT id FROM budget2_lines WHERE stage = 'APPROVED' AND source_line_id = ?", [id]);
        if (existingRows.length > 0) return res.status(400).json({ error: 'Đề xuất này đã được chuyển sang Phê duyệt trước đó.' });
        const now = new Date().toISOString();
        const [result] = await pool.query(
            `INSERT INTO budget2_lines
                (stage, source_line_id, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, status, note, created_by, created_at, budget_year, budget_month)
             VALUES ('APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?, ?, ?)`,
            [line.id, line.company_id, line.org_unit_id, line.content, line.description, line.quantity, line.unit_price, line.vat_percent, line.total_amount, line.budget_type, line.item_category, line.software_id, line.note, req.user.username, now, line.budget_year, line.budget_month]
        );
        await writeAuditLog({ module: 'BUDGET2', actionType: 'TRANSFER_TO_APPROVED', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Chuyển đề xuất ngân sách [${line.content}] (đã duyệt) sang Phê duyệt, vào hàng chờ duyệt.` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi chuyển đề xuất sang Phê duyệt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Duyệt 1 dòng ngân sách phê duyệt (đang chờ) — CHỈ giai đoạn Phê duyệt
// mới có bước duyệt này; tự động sinh dòng Sử dụng (mục cha) tương ứng. ---
app.post('/api/budget2/lines/:id/approve', requireAuth, requireBudgetApproveOrSelfOrAdmin, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        const { id } = req.params;
        const [rows] = await conn.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'APPROVED\' FOR UPDATE', [id]);
        const line = rows[0];
        if (!line) { conn.release(); return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách phê duyệt.' }); }
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) { conn.release(); return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG }); }
        if (line.status === 'DRAFT') { conn.release(); return res.status(400).json({ error: 'Dòng này vẫn đang ở dạng nháp — người tạo cần bấm "Gửi phê duyệt" trước.' }); }
        if (line.status !== 'SUBMITTED') { conn.release(); return res.status(400).json({ error: 'Dòng này đã được xử lý trước đó.' }); }
        // (Quyền "Tự phê duyệt ngân sách" — budgetSelfApprove) Xem chú thích
        // đầy đủ ở route approve-proposal phía trên, logic giống hệt.
        if (line.created_by === req.user.username) {
            if (!req.user.perms.budgetSelfApprove) { conn.release(); return res.status(403).json({ error: 'Không thể tự duyệt dòng ngân sách do chính mình tạo — cần được cấp quyền "Tự phê duyệt ngân sách".' }); }
        } else if (!req.user.perms.admin && !req.user.perms.budgetApprover) {
            conn.release();
            return res.status(403).json({ error: 'Yêu cầu quyền Quản trị viên hoặc Người duyệt Ngân sách để duyệt dòng của người khác.' });
        }

        await conn.beginTransaction();
        const now = new Date().toISOString();
        await conn.query('UPDATE budget2_lines SET status = \'APPROVED\', decided_by = ?, decided_at = ? WHERE id = ?', [req.user.username, now, id]);

        await conn.query(
            `INSERT INTO budget2_lines
                (stage, source_line_id, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, usage_status, status, note, created_by, created_at, budget_year, budget_month)
             VALUES ('USED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NOT_USED', 'APPROVED', ?, ?, ?, ?, ?)`,
            [line.id, line.company_id, line.org_unit_id, line.content, line.description, line.quantity, line.unit_price, line.vat_percent, line.total_amount, line.budget_type, line.item_category, line.software_id, line.note, req.user.username, now, line.budget_year, line.budget_month]
        );

        await conn.commit();
        conn.release();
        await writeAuditLog({ module: 'BUDGET2', actionType: 'APPROVE_BUDGET', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Duyệt dòng ngân sách phê duyệt [${line.content}] — tự động sinh dòng Sử dụng.` });
        res.json({ success: true });
    } catch (err) {
        await conn.rollback().catch(() => {});
        conn.release();
        console.error('❌ Lỗi duyệt dòng ngân sách phê duyệt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Từ chối 1 dòng ngân sách phê duyệt (đang chờ) ---
app.post('/api/budget2/lines/:id/reject', requireAuth, requireBudgetApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'APPROVED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách phê duyệt.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status === 'DRAFT') return res.status(400).json({ error: 'Dòng này vẫn đang ở dạng nháp — người tạo cần bấm "Gửi phê duyệt" trước.' });
        if (line.status !== 'SUBMITTED') return res.status(400).json({ error: 'Dòng này đã được xử lý trước đó.' });
        if (line.created_by === req.user.username) return res.status(403).json({ error: 'Không thể tự từ chối dòng ngân sách do chính mình tạo.' });
        const now = new Date().toISOString();
        const [upd] = await pool.query('UPDATE budget2_lines SET status = \'REJECTED\', decided_by = ?, decided_at = ? WHERE id = ? AND status = \'SUBMITTED\'', [req.user.username, now, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dòng này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'REJECT_BUDGET', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Từ chối dòng ngân sách phê duyệt [${line.content}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối dòng ngân sách phê duyệt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Yêu cầu bổ sung thông tin cho 1 dòng ngân sách phê duyệt đang chờ duyệt
// — xem chú thích đầy đủ ở .../request-supplement-proposal (giai đoạn Đề
// xuất), logic giống hệt, chỉ khác stage = 'APPROVED'. ---
app.post('/api/budget2/lines/:id/request-supplement', requireAuth, requireBudgetApproveOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Vui lòng nhập nội dung cần bổ sung.' });
        if (reason.length > 400) return res.status(400).json({ error: 'Nội dung cần bổ sung quá dài (tối đa 400 ký tự).' });
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'APPROVED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách phê duyệt.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status === 'DRAFT') return res.status(400).json({ error: 'Dòng này vẫn đang ở dạng nháp — người tạo cần bấm "Gửi phê duyệt" trước.' });
        if (line.status !== 'SUBMITTED') return res.status(400).json({ error: 'Dòng này đã được xử lý trước đó.' });
        // Admin miễn trừ — xem chú thích đầy đủ ở .../request-supplement-proposal.
        if (line.created_by === req.user.username && !req.user.perms.admin) return res.status(403).json({ error: 'Không thể tự yêu cầu bổ sung dòng ngân sách do chính mình tạo.' });
        const stamp = `[Yêu cầu bổ sung - ${new Date().toLocaleString('vi-VN')} - ${req.user.name}] ${reason}`;
        const newNote = line.note ? `${line.note}\n${stamp}` : stamp;
        if (newNote.length > 500) return res.status(400).json({ error: 'Ghi chú đã gần đầy, không đủ chỗ để thêm yêu cầu bổ sung — hãy rút gọn nội dung.' });
        const [upd] = await pool.query("UPDATE budget2_lines SET edit_requested = 1, note = ? WHERE id = ? AND status = 'SUBMITTED'", [newNote, id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dòng này vừa được xử lý bởi người khác, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'REQUEST_SUPPLEMENT_BUDGET', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Yêu cầu bổ sung thông tin cho dòng ngân sách phê duyệt [${line.content}]: ${reason}` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi yêu cầu bổ sung dòng ngân sách phê duyệt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Nhập trực tiếp 1 dòng Phê duyệt (không qua đề xuất trước) — VD ngân
// sách áp từ trên xuống. Vẫn phải qua đúng bước duyệt/từ chối như dòng được
// gửi từ Đề xuất (chỉ tạo ở trạng thái chờ SUBMITTED, KHÔNG tự sinh dòng Sử
// dụng ngay — chờ ai đó duyệt qua endpoint /approve ở trên). ---
app.post('/api/budget2/lines/approved-direct', requireAuth, requireBudgetOrAdmin, async (req, res) => {
    try {
        const v = validateBudget2LineInput(req.body || {}, {}, await getBudget2CategoryCatalog(), await getBudget2OrgScopeCatalog());
        if (v.error) return res.status(400).json({ error: v.error });
        if (!await budgetTargetInUserScope(req.user, v.companyId, v.orgUnitId)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
        const now = new Date().toISOString();
        const [result] = await pool.query(
            `INSERT INTO budget2_lines
                (stage, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, status, note, created_by, created_at, budget_year, budget_month)
             VALUES ('APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?)`,
            [v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, req.user.username, now, v.budgetYear, v.budgetMonth]
        );
        await writeAuditLog({ module: 'BUDGET2', actionType: 'CREATE_APPROVED_DIRECT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: v.content, description: `Lưu nháp dòng ngân sách phê duyệt [${v.content}] (không qua đề xuất).` });
        res.json({ success: true, id: result.insertId });
    } catch (err) {
        console.error('❌ Lỗi tạo dòng ngân sách phê duyệt trực tiếp:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Gửi phê duyệt 1 nháp dòng Phê duyệt (DRAFT -> SUBMITTED) — xem chú
// thích đầy đủ ở .../lines/:id/submit-proposal, logic giống hệt, chỉ khác
// stage = 'APPROVED'. ---
app.post('/api/budget2/lines/:id/submit', requireAuth, requireBudgetSubmitApprovedOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [rows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'APPROVED\'', [id]);
        const line = rows[0];
        if (!line) return res.status(404).json({ error: 'Không tìm thấy dòng ngân sách phê duyệt.' });
        if (!await budgetTargetInUserScope(req.user, line.company_id, line.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });
        if (line.status !== 'DRAFT') return res.status(400).json({ error: 'Dòng này không còn ở dạng nháp.' });
        const [upd] = await pool.query("UPDATE budget2_lines SET status = 'SUBMITTED', updated_by = ?, updated_at = ? WHERE id = ? AND status = 'DRAFT'", [req.user.username, new Date().toISOString(), id]);
        if (upd.affectedRows === 0) return res.status(409).json({ error: 'Dòng này vừa được thay đổi, vui lòng tải lại trang.' });
        await writeAuditLog({ module: 'BUDGET2', actionType: 'SUBMIT_APPROVED_PENDING', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: line.content, description: `Gửi phê duyệt dòng ngân sách phê duyệt [${line.content}] (từ nháp).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi gửi phê duyệt dòng ngân sách phê duyệt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Nhập hàng loạt từ file Excel (.xlsx) vào Đề xuất HOẶC thẳng vào Phê
// duyệt (chờ duyệt, KHÔNG tự sinh Sử dụng ngay — vẫn phải qua đúng bước
// duyệt như dòng nhập tay/gửi từ Đề xuất). Công ty/Đơn vị trong file là MÃ
// công ty (lic_companies.code) + TÊN đơn vị (lic_org_units.name, khớp trong
// đúng công ty đó) — tự tra ra id, giống hệt cách import Nhân viên module
// Bản quyền, để người dùng không phải biết ID nội bộ. ---
// Đối chiếu trùng lặp cho nhập Excel Ngân sách theo (Công ty + Đơn vị + Nội
// dung + Loại OPEX/CAPEX + Danh mục + Tháng/Năm ngân sách) — CHỈ đối chiếu
// với các dòng đang ở trạng thái CHỜ DUYỆT (SUBMITTED) trong CÙNG giai đoạn;
// dòng đã Duyệt/Từ chối coi như đã "chốt", import không bao giờ động vào để
// khỏi âm thầm sửa số liệu tài chính đã quyết định.
function budget2ImportDuplicateKey(companyId, orgUnitId, content, budgetType, itemCategory, budgetYear, budgetMonth) {
    return `${companyId ?? ''}::${orgUnitId ?? ''}::${String(content || '').trim().toLowerCase()}::${budgetType}::${itemCategory}::${budgetYear}::${budgetMonth}`;
}
app.post('/api/budget2/import', requireAuth, requireBudgetOrAdmin, async (req, res) => {
    let conn;
    try {
        const stage = (req.body && req.body.stage === 'APPROVED') ? 'APPROVED' : ((req.body && req.body.stage === 'PROPOSED') ? 'PROPOSED' : null);
        if (!stage) return res.status(400).json({ error: 'Thiếu hoặc sai giai đoạn khi nhập file.' });
        const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, 2000) : [];
        if (rows.length === 0) return res.status(400).json({ error: 'File không có dữ liệu hợp lệ.' });
        const duplicateAction = ['overwrite', 'skip'].includes(req.body && req.body.duplicateAction) ? req.body.duplicateAction : null;

        conn = await pool.getConnection();
        await conn.beginTransaction();
        const [companies] = await conn.query('SELECT * FROM lic_companies');
        const companyByCode = new Map(companies.map(c => [c.code, c]));
        const [units] = await conn.query('SELECT * FROM lic_org_units');
        const categoryCatalog = await getBudget2CategoryCatalog();
        const [existingLines] = await conn.query(
            'SELECT id, company_id, org_unit_id, content, budget_type, item_category, budget_year, budget_month FROM budget2_lines WHERE stage = ? AND status IN (\'DRAFT\', \'SUBMITTED\')',
            [stage]
        );
        const existingByKey = new Map(existingLines.map(l => [
            budget2ImportDuplicateKey(l.company_id, l.org_unit_id, l.content, l.budget_type, l.item_category, l.budget_year, l.budget_month), l
        ]));

        const errors = [];
        const plannedCreates = [];
        const plannedUpdates = []; // { id, v, totalAmount }
        const duplicateLabels = [];
        const seenKeysInFile = new Map(); // key -> rowNo dòng đầu tiên gặp
        const now = new Date().toISOString();
        // (Phạm vi Ngân sách) Tính 1 lần trước vòng lặp, tái sử dụng `units` đã
        // tải sẵn ở trên (SELECT *) — tránh lặp lại 1 query/dòng cho tới 2000
        // dòng. Admin/không có phạm vi = null, giữ nguyên hành vi cũ (không lọc).
        const budgetScope = req.user.perms.admin ? null : getUserBudgetScope(req.user);

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i] || {};
            const rowNo = i + 2;
            const companyCode = String(r.companyCode || '').trim().toUpperCase();
            const orgUnitName = String(r.orgUnitName || '').trim();

            let companyId = null, orgUnitId = null;
            if (companyCode) {
                const company = companyByCode.get(companyCode);
                if (!company) { errors.push(`Dòng ${rowNo}: không tìm thấy công ty mã [${companyCode}].`); continue; }
                companyId = company.id;
                // "Loại công ty" trong file chỉ để ĐỐI CHIẾU (tùy chọn, để trống
                // vẫn nhập bình thường) — giá trị THẬT luôn lấy từ chính công ty
                // (company.company_type), không ghi đè/lưu riêng theo dòng. Nếu
                // điền mà không khớp, báo lỗi dòng đó để bắt sớm khả năng gõ
                // nhầm mã công ty.
                const companyTypeInput = String(r.companyType || '').trim();
                if (companyTypeInput) {
                    const inputType = parseCompanyType(companyTypeInput) || (companyTypeInput.toUpperCase() === 'KHÁC' ? 'KHAC' : null);
                    if (!inputType) { errors.push(`Dòng ${rowNo}: Loại công ty [${companyTypeInput}] không hợp lệ (chỉ BRGGROUP/CTTV/Khác) — có thể để trống nếu không chắc.`); continue; }
                    if (inputType !== (company.company_type || 'KHAC')) {
                        errors.push(`Dòng ${rowNo}: Loại công ty ghi trong file [${companyTypeInput}] không khớp với loại thật của công ty [${companyCode}] (đang là ${company.company_type || 'KHAC'}) — kiểm tra lại mã công ty.`);
                        continue;
                    }
                }
                if (orgUnitName) {
                    const candidates = units.filter(u => u.company_id === company.id && u.name === orgUnitName);
                    if (candidates.length === 0) { errors.push(`Dòng ${rowNo}: không tìm thấy đơn vị [${orgUnitName}] trong công ty [${companyCode}].`); continue; }
                    if (candidates.length > 1) { errors.push(`Dòng ${rowNo}: có nhiều hơn 1 đơn vị tên [${orgUnitName}] trong công ty [${companyCode}] — không thể xác định đúng đơn vị.`); continue; }
                    orgUnitId = candidates[0].id;
                }
            } else if (orgUnitName) {
                errors.push(`Dòng ${rowNo}: có Đơn vị nhưng thiếu Mã công ty để xác định đúng đơn vị.`);
                continue;
            }

            if (budgetScope && !scopeContainsTarget(budgetScope, units, companyId, orgUnitId)) {
                errors.push(`Dòng ${rowNo}: Công ty/Đơn vị nằm ngoài phạm vi Ngân sách được gán cho bạn.`);
                continue;
            }

            const v = validateBudget2LineInput({
                content: r.content,
                description: r.description,
                quantity: r.quantity,
                unitPrice: r.unitPrice,
                vatPercent: r.vatPercent,
                budgetType: String(r.budgetType || '').trim().toUpperCase(),
                itemCategory: normalizeBudget2ItemCategory(r.itemCategory, categoryCatalog),
                companyId,
                orgUnitId,
                budgetYear: r.budgetYear,
                budgetMonth: r.budgetMonth
            }, {}, categoryCatalog);
            if (v.error) { errors.push(`Dòng ${rowNo}: ${v.error}`); continue; }

            const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
            const key = budget2ImportDuplicateKey(v.companyId, v.orgUnitId, v.content, v.budgetType, v.itemCategory, v.budgetYear, v.budgetMonth);
            if (seenKeysInFile.has(key)) {
                errors.push(`Dòng ${rowNo}: nội dung [${v.content}] bị trùng với dòng ${seenKeysInFile.get(key)} trong cùng file này (cùng Công ty/Đơn vị/Loại/Danh mục/Tháng-Năm) — gộp lại hoặc sửa cho khác nhau.`);
                continue;
            }
            seenKeysInFile.set(key, rowNo);

            const existing = existingByKey.get(key);
            if (existing) {
                duplicateLabels.push(v.content);
                if (duplicateAction === 'overwrite') plannedUpdates.push({ id: existing.id, v, totalAmount });
                // duplicateAction === 'skip' hoặc chưa quyết định: không ghi gì cho dòng này ở đây.
            } else {
                plannedCreates.push({ v, totalAmount });
            }
        }

        // Còn dòng trùng mà CLIENT CHƯA CHO BIẾT muốn xử lý thế nào — dừng lại,
        // không ghi gì (kể cả các dòng KHÔNG trùng), để client hỏi người dùng
        // trước khi ghi thật.
        if (duplicateLabels.length > 0 && !duplicateAction) {
            await conn.rollback();
            conn.release();
            return res.json({ needsConfirmation: true, duplicateCount: duplicateLabels.length, duplicateLabels });
        }

        for (const { v, totalAmount } of plannedCreates) {
            await conn.query(
                `INSERT INTO budget2_lines
                    (stage, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, status, note, created_by, created_at, budget_year, budget_month)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?)`,
                [stage, v.companyId, v.orgUnitId, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, req.user.username, now, v.budgetYear, v.budgetMonth]
            );
        }
        for (const { id, v, totalAmount } of plannedUpdates) {
            await conn.query(
                `UPDATE budget2_lines SET description = ?, quantity = ?, unit_price = ?, vat_percent = ?, total_amount = ?, note = ? WHERE id = ?`,
                [v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.note, id]
            );
        }
        const created = plannedCreates.length;
        const updated = plannedUpdates.length;
        const skipped = duplicateAction === 'skip' ? duplicateLabels.length : 0;

        await conn.commit();
        await writeAuditLog({ module: 'BUDGET2', actionType: 'IMPORT_LINES', status: errors.length ? 'PARTIAL' : 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: stage === 'PROPOSED' ? 'Ngân sách đề xuất' : 'Ngân sách phê duyệt', description: `Nhập Excel ${stage === 'PROPOSED' ? 'Đề xuất' : 'Phê duyệt'}: ${created} dòng nháp mới (chưa gửi phê duyệt), ${updated} cập nhật, ${skipped} bỏ qua (trùng), ${errors.length} lỗi.` });
        res.json({ success: true, created, updated, skipped, errors });
    } catch (err) {
        if (conn) { try { await conn.rollback(); } catch (_) {} }
        console.error('❌ Lỗi nhập Excel ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        if (conn) conn.release();
    }
});

// Tháng mua thực tế của mục con Sử dụng — bắt buộc, 1-12, dùng cho báo cáo so
// sánh theo tháng phát sinh mua thật (khác budget_month kế thừa từ mục cha).
function validateBudget2PurchaseMonth(body) {
    const purchaseMonth = Number(body && body.purchaseMonth);
    if (!Number.isInteger(purchaseMonth) || purchaseMonth < 1 || purchaseMonth > 12) {
        return { error: 'Vui lòng chọn Tháng mua hợp lệ (1-12).' };
    }
    return { purchaseMonth };
}

// --- Thêm mục con Sử dụng dưới 1 mục cha (dòng USED gốc, parent_id NULL) ---
app.post('/api/budget2/lines/:id/children', requireAuth, requireBudgetTransferOrAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const [parentRows] = await pool.query('SELECT * FROM budget2_lines WHERE id = ? AND stage = \'USED\' AND parent_id IS NULL', [id]);
        const parent = parentRows[0];
        if (!parent) return res.status(404).json({ error: 'Không tìm thấy mục ngân sách sử dụng.' });
        if (!await budgetTargetInUserScope(req.user, parent.company_id, parent.org_unit_id)) return res.status(403).json({ error: BUDGET_SCOPE_FORBIDDEN_MSG });

        // (Khóa Nội dung/Mô tả) Mục con LUÔN kế thừa nguyên văn Nội dung/Mô tả
        // của dòng Phê duyệt gốc (qua mục cha) — không tin/chấp nhận giá trị
        // client gửi lên cho 2 trường này, đảm bảo tính đúng đắn dữ liệu dù
        // client có cố tình gửi khác đi. itemCategory đối chiếu TOÀN BỘ danh
        // mục kể cả đã ẩn — xem chú thích ở nhánh sửa mục con phía trên.
        const v = validateBudget2LineInput({ ...req.body, content: parent.content, description: parent.description, itemCategory: parent.item_category, softwareId: parent.software_id }, { requireYear: false }, await getBudget2CategoryCatalog(true), await getBudget2OrgScopeCatalog());
        if (v.error) return res.status(400).json({ error: v.error });
        const pm = validateBudget2PurchaseMonth(req.body || {});
        if (pm.error) return res.status(400).json({ error: pm.error });
        const reallocationReason = req.body && req.body.reallocationReason ? String(req.body.reallocationReason).trim() : null;
        if (v.budgetType !== parent.budget_type && !reallocationReason) {
            return res.status(400).json({ error: 'Mục con khác loại ngân sách (OPEX/CAPEX) với mục cha — bắt buộc nhập lý do tái phân bổ.' });
        }
        const totalAmount = computeBudget2Total(v.quantity, v.unitPrice, v.vatPercent);
        const now = new Date().toISOString();
        await pool.query(
            `INSERT INTO budget2_lines
                (stage, parent_id, company_id, org_unit_id, content, description, quantity, unit_price, vat_percent, total_amount, budget_type, item_category, software_id, usage_status, status, note, reallocation_reason, created_by, created_at, budget_year, budget_month, purchase_month)
             VALUES ('USED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USED', 'APPROVED', ?, ?, ?, ?, ?, ?, ?)`,
            [id, parent.company_id, parent.org_unit_id, v.content, v.description, v.quantity, v.unitPrice, v.vatPercent, totalAmount, v.budgetType, v.itemCategory, v.softwareId, v.note, reallocationReason, req.user.username, now, parent.budget_year, parent.budget_month, pm.purchaseMonth]
        );
        await recomputeBudget2ParentUsage(id);
        await writeAuditLog({ module: 'BUDGET2', actionType: 'CREATE_USAGE_ITEM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: v.content, description: `Thêm mục sử dụng con [${v.content}] dưới mục cha [${parent.content}], tháng mua ${pm.purchaseMonth}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi thêm mục sử dụng con:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Tự tính lại trạng thái sử dụng của mục cha dựa trên tổng các mục con hiện có
// — NOT_USED (chưa có mục con nào), PARTIALLY_USED (tổng con < ngân sách cha),
// USED (tổng con >= ngân sách cha). Không cho phép sửa tay trạng thái này.
async function recomputeBudget2ParentUsage(parentId) {
    const [parentRows] = await pool.query('SELECT total_amount FROM budget2_lines WHERE id = ?', [parentId]);
    if (!parentRows[0]) return;
    const [sumRows] = await pool.query('SELECT COALESCE(SUM(total_amount), 0) AS used FROM budget2_lines WHERE parent_id = ?', [parentId]);
    const used = Number(sumRows[0].used);
    const total = Number(parentRows[0].total_amount);
    let usageStatus = 'NOT_USED';
    if (used > 0 && used < total) usageStatus = 'PARTIALLY_USED';
    else if (used >= total && total > 0) usageStatus = 'USED';
    else if (used > 0 && total === 0) usageStatus = 'USED';
    await pool.query('UPDATE budget2_lines SET usage_status = ? WHERE id = ?', [usageStatus, parentId]);
}

// --- Báo cáo tổng hợp: gộp cả 7 loại báo cáo yêu cầu vào 4 tập kết quả, phân
// biệt bằng cột "dimension" (theo Công ty / theo Đơn vị / Tổng toàn công ty)
// và các cột proposed/approved/used tách theo OPEX/CAPEX — client tự lọc theo
// nhu cầu xem (Đề xuất/Duyệt/Sử dụng riêng lẻ chỉ là chọn đúng 1 cột). ---
app.get('/api/budget2/reports', requireAuth, requireBudgetReportViewOrAdmin, async (req, res) => {
    try {
        // (Phạm vi Ngân sách) Chỉ tính vào báo cáo các dòng thuộc đúng phạm vi
        // Công ty/Đơn vị được gán (nếu có) — Admin và người không có phạm vi
        // (mặc định) giữ nguyên toàn bộ SQL cũ, KHÔNG thêm điều kiện gì.
        const budgetScope = (req.user.perms.admin) ? null : getUserBudgetScope(req.user);
        let scopeOrgUnits = null;
        if (budgetScope) {
            const [rows] = await pool.query('SELECT id, parent_id, company_id FROM lic_org_units');
            scopeOrgUnits = rows;
        }
        // Mỗi dòng kết quả mang thêm budget_year + budget_month — cho phép
        // client vừa lọc 1 kỳ Tháng/Năm cụ thể ("theo kỳ"), vừa dựng bảng so
        // sánh nhiều kỳ Tháng-Năm cạnh nhau ("so sánh nhiều kỳ") từ CÙNG 1 tập
        // dữ liệu, không cần gọi lại API.
        const stageSum = async (stage, groupCol, joinSql = '') => {
            // Đề xuất/Sử dụng không qua bước duyệt (module chỉ giai đoạn Phê
            // duyệt mới có duyệt/từ chối) nên không cần lọc status theo
            // Duyệt/Từ chối; riêng APPROVED phải lọc status='APPROVED' để
            // KHÔNG tính nhầm các dòng đang chờ duyệt (SUBMITTED) hoặc đã bị
            // từ chối (REJECTED). Mọi stage đều phải loại DRAFT — nháp chưa
            // gửi phê duyệt chỉ là bản riêng của người tạo, chưa phải số liệu
            // thật để tính vào báo cáo.
            const extraWhere = stage === 'APPROVED' ? "AND status = 'APPROVED'" : (stage === 'USED' ? "AND parent_id IS NOT NULL AND status != 'DRAFT'" : "AND status != 'DRAFT'");
            const params = [stage];
            let scopeSql = '';
            if (budgetScope) {
                const frag = buildBudgetScopeSqlFilter(budgetScope, scopeOrgUnits);
                scopeSql = ` AND ${frag.sql}`;
                params.push(...frag.params);
            }
            const sql = `SELECT ${groupCol} AS groupKey, budget_type AS budgetType, budget_year AS budgetYear, budget_month AS budgetMonth, SUM(total_amount) AS total
                         FROM budget2_lines ${joinSql} WHERE stage = ? ${extraWhere}${scopeSql} GROUP BY ${groupCol}, budget_type, budget_year, budget_month`;
            const [rows] = await pool.query(sql, params);
            return rows;
        };

        const buildDimension = async (groupCol, joinSql = '') => {
            const [proposed, approved, used] = await Promise.all([
                stageSum('PROPOSED', groupCol, joinSql),
                stageSum('APPROVED', groupCol, joinSql),
                stageSum('USED', groupCol, joinSql)
            ]);
            const map = new Map();
            const addRows = (rows, key) => rows.forEach(r => {
                const mapKey = `${r.groupKey ?? 'null'}|${r.budgetType}|${r.budgetYear}|${r.budgetMonth}`;
                if (!map.has(mapKey)) map.set(mapKey, { groupKey: r.groupKey, budgetType: r.budgetType, budgetYear: r.budgetYear, budgetMonth: r.budgetMonth, proposed: 0, approved: 0, used: 0 });
                map.get(mapKey)[key] = Number(r.total);
            });
            addRows(proposed, 'proposed');
            addRows(approved, 'approved');
            addRows(used, 'used');
            return [...map.values()];
        };

        // Loại công ty (BRGGROUP/CTTV/KHAC) không nằm trên budget2_lines mà
        // trên lic_companies (1 thuộc tính cố định của công ty, xem
        // schema.sql) — JOIN sang để nhóm theo đó thay vì group cột thường.
        // byCompanyTypeCategory gộp CHUNG 2 chiều "Loại công ty" + "Danh mục"
        // vào 1 groupKey duy nhất (phân tách bằng "::") — phục vụ báo cáo so
        // sánh Công ty thành viên/BRG Group theo từng loại dịch vụ sử dụng
        // (mục "Báo cáo đề xuất/phê duyệt/sử dụng" tách riêng) mà không cần
        // thêm round-trip API riêng — client tự split lại groupKey.
        const [byCompany, byOrgUnit, byCategory, byCompanyType, byCompanyTypeCategory, total] = await Promise.all([
            buildDimension('company_id'),
            buildDimension('org_unit_id'),
            buildDimension('item_category'),
            buildDimension('COALESCE(co.company_type, \'KHAC\')', 'LEFT JOIN lic_companies co ON co.id = budget2_lines.company_id'),
            buildDimension('CONCAT(COALESCE(co.company_type, \'KHAC\'), \'::\', COALESCE(budget2_lines.item_category, \'KHAC\'))', 'LEFT JOIN lic_companies co ON co.id = budget2_lines.company_id'),
            buildDimension('1')
        ]);

        let varianceScopeSql = '';
        let varianceScopeParams = [];
        if (budgetScope) {
            const frag = buildBudgetScopeSqlFilter(budgetScope, scopeOrgUnits, 'a');
            varianceScopeSql = ` AND ${frag.sql}`;
            varianceScopeParams = frag.params;
        }
        const [variance] = await pool.query(`
            SELECT a.id AS approvedId, a.content, a.company_id AS companyId, a.org_unit_id AS orgUnitId, a.budget_type AS budgetType, a.budget_year AS budgetYear, a.budget_month AS budgetMonth,
                   a.total_amount AS approvedAmount, COALESCE(c.usedChildren, 0) AS usedAmount
            FROM budget2_lines a
            LEFT JOIN budget2_lines u ON u.stage = 'USED' AND u.parent_id IS NULL AND u.source_line_id = a.id
            LEFT JOIN (SELECT parent_id, SUM(total_amount) AS usedChildren FROM budget2_lines WHERE stage = 'USED' AND parent_id IS NOT NULL GROUP BY parent_id) c ON c.parent_id = u.id
            WHERE a.stage = 'APPROVED' AND a.status = 'APPROVED'${varianceScopeSql}
            ORDER BY a.id DESC
        `, varianceScopeParams);

        // (Minh bạch Phạm vi) Trả kèm thông tin phạm vi ĐANG áp dụng (nếu có)
        // để client tự hiện rõ ràng lý do báo cáo trống/hẹp hơn danh sách đầy
        // đủ — trước đây 1 user có gán Phạm vi Ngân sách coi báo cáo trống sẽ
        // không biết là do lọc theo phạm vi hay do thật sự chưa có số liệu.
        let scopeInfo = null;
        if (budgetScope) {
            let scopeLabel = null;
            if (budgetScope.type === 'COMPANY') {
                const [coRows] = await pool.query('SELECT name FROM lic_companies WHERE id = ?', [budgetScope.id]);
                scopeLabel = coRows[0] ? coRows[0].name : null;
            } else {
                const [unitRows] = await pool.query('SELECT name FROM lic_org_units WHERE id = ?', [budgetScope.id]);
                scopeLabel = unitRows[0] ? unitRows[0].name : null;
            }
            scopeInfo = { type: budgetScope.type, id: budgetScope.id, label: scopeLabel };
        }

        res.json({
            byCompany,
            byOrgUnit,
            byCategory,
            byCompanyType,
            byCompanyTypeCategory,
            total,
            scopeInfo,
            variance: variance.map(v => ({
                approvedId: v.approvedId,
                content: v.content,
                companyId: v.companyId,
                orgUnitId: v.orgUnitId,
                budgetType: v.budgetType,
                budgetYear: v.budgetYear,
                budgetMonth: v.budgetMonth,
                approvedAmount: Number(v.approvedAmount),
                usedAmount: Number(v.usedAmount),
                remaining: Number(v.approvedAmount) - Number(v.usedAmount)
            }))
        });
    } catch (err) {
        console.error('❌ Lỗi tải báo cáo ngân sách:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// ============================================================
// MODULE QUẢN LÝ HỢP ĐỒNG & BẢO LÃNH PHÁT HÀNH — độc lập hoàn toàn với module
// Tài liệu (không dùng luồng duyệt nhiều bước theo depts/deptWorkflows) và
// License/Ngân sách, nhưng DÙNG CHUNG danh mục Công ty (lic_companies) và
// Phòng ban (depts, có sẵn abbr dùng để sinh mã) — không tạo thêm danh mục
// công ty/phòng ban thứ 3. Bộ quyền phẳng riêng lưu trong perms (JSON, không
// cần bảng/cột riêng): contractCreator, contractApprover, contractSelfApprove
// (TÁCH RIÊNG độc lập hoàn toàn, kể cả Admin không tự có — giống licenseSelf
// Approve/budgetSelfApprove), contractViewer, contractDownloader,
// contractPrinter (quyền CỘNG THÊM, không phải tầng thay thế Xem/Tải),
// contractManager (toàn quyền module). Phạm vi TẠO (không phải phạm vi XEM):
// contractCompanyAll/contractCompanies, contractDeptAll/contractDepts —
// giới hạn Công ty/Phòng được chọn khi tạo Hợp đồng mới, mirror đúng cơ chế
// uploadAll/uploadDepts của module Tài liệu (xem updateUploadDeptDropdown()
// ở app.js) — nếu phạm vi chỉ gồm đúng 1 Công ty + 1 Phòng, client tự hiện
// thẳng không cần chọn.
// ============================================================

function requireContractViewOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractManager || p.contractCreator || p.contractApprover || p.contractSelfApprove || p.contractViewer || p.contractDownloader || p.contractPrinter || p.contractDeptViewer || p.contractRelatedUnitViewer || p.contractCatalogManager || p.contractRelatedUnitManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền truy cập module Hợp đồng & Bảo lãnh.' });
    }
    next();
}
// "Xem toàn bộ" (không giới hạn theo Phòng/Đơn vị liên quan) — khác với 2
// quyền hẹp contractDeptViewer/contractRelatedUnitViewer bên dưới, vốn CHỈ
// thấy đúng bản ghi khớp Phòng sở hữu hoặc nằm trong "Đơn vị liên quan".
function hasBroadContractView(perms) {
    return !!(perms.admin || perms.contractManager || perms.contractCreator || perms.contractApprover || perms.contractSelfApprove || perms.contractViewer || perms.contractDownloader || perms.contractPrinter);
}
function parseRelatedDepts(json) {
    try {
        const arr = JSON.parse(json || '[]');
        return Array.isArray(arr) ? arr.filter(x => x && x.companyId && x.deptName) : [];
    } catch (e) { return []; }
}
// LƯU Ý: tài khoản người dùng (bảng users) chỉ gắn với 1 Phòng (cột dept,
// tên thường), KHÔNG gắn với Công ty cụ thể nào — nên không có dữ liệu phía
// người xem để so khớp đúng cặp {companyId, deptName}. Phần companyId lưu
// trong "Đơn vị liên quan" vì vậy CHỈ mang tính hiển thị/phân biệt lúc người
// tạo chọn (tránh chọn nhầm giữa các Phòng trùng tên), còn việc XÉT QUYỀN XEM
// vẫn chỉ so khớp theo ĐÚNG TÊN Phòng của người xem, bỏ qua Công ty.
function relatedDeptsIncludeUser(relatedDepts, userDeptNames) {
    const names = Array.isArray(userDeptNames) ? userDeptNames : [userDeptNames];
    return relatedDepts.some(rd => names.includes(rd.deptName));
}
// Tab "🔗 Đơn vị liên quan" (CHỈ Admin, xem public/app.js) cho phép gán
// THÊM 1 danh sách Phòng riêng cho từng user (perms.contractRelatedUnit
// ExtraDepts), CỘNG DỒN (OR) với Phòng ban thật (user.dept) — không còn chỉ
// tính theo đúng Phòng ban thật như trước, để "thay thế"/"thêm người cùng
// xem" không bắt buộc phải đổi Phòng ban thật (ảnh hưởng quyền module khác).
function userRelatedUnitDeptNames(user) {
    const p = (user && user.perms) || {};
    const extra = Array.isArray(p.contractRelatedUnitExtraDepts) ? p.contractRelatedUnitExtraDepts : [];
    return [user && user.dept, ...extra.map(e => e && e.deptName)].filter(Boolean);
}
// Dọn dữ liệu "Đơn vị liên quan" gửi lên từ client: chỉ giữ cặp hợp lệ
// (companyId số + deptName không rỗng), gộp trùng.
function sanitizeRelatedDepts(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        if (!item) continue;
        const companyId = Number(item.companyId);
        const deptName = String(item.deptName || '').trim();
        if (!companyId || !deptName) continue;
        const key = `${companyId}|||${deptName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ companyId, deptName });
    }
    return out;
}
function requireContractCreateOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractManager || p.contractCreator)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Tạo hợp đồng & bảo lãnh.' });
    }
    next();
}
function requireContractApproveOrSelfOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractManager || p.contractApprover || p.contractSelfApprove)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Duyệt hợp đồng & bảo lãnh.' });
    }
    next();
}
function requireContractDownloadOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractManager || p.contractDownloader)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Tải tài liệu Hợp đồng & Bảo lãnh.' });
    }
    next();
}
// Thanh lý/Chấm dứt Hợp đồng — hành động "đóng" 1 hợp đồng đang hiệu lực,
// CHỈ contractManager/Admin được bấm (không mở cho Creator/Approver/Self
// Approve — khác với tạo/duyệt thông thường, vì đây là thao tác kết thúc
// vĩnh viễn 1 hợp đồng, cần ở đúng cấp "toàn quyền module").
function requireContractManagerOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản lý Hợp đồng & Bảo lãnh.' });
    }
    next();
}
// Quản lý danh mục "Đối tác"/"Đơn vị phát hành" — quyền RIÊNG
// (contractCatalogManager), KHÔNG bắt buộc phải có "Người quản lý Hợp đồng"
// mới dùng được, theo đúng yêu cầu tách biệt 2 quyền này.
function requireContractCatalogManagerOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractManager || p.contractCatalogManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản lý Danh mục Đối tác/Đơn vị phát hành.' });
    }
    next();
}
// Thao tác tab "Đơn vị liên quan" (gán thêm/sao chép "Đơn vị liên quan được
// xem" cho user khác) — quyền RIÊNG (contractRelatedUnitManager). CỐ Ý KHÔNG
// gộp contractManager vào đây như requireContractCatalogManagerOrAdmin: đây
// là quyền nhạy cảm hơn (cấp quyền xem hồ sơ cho người khác), giữ nguyên gốc
// chỉ Admin + ai được cấp RÕ quyền này, đúng yêu cầu "không cấp quyền quản lý
// module mà vẫn thao tác được tab Đơn vị liên quan".
function requireContractRelatedUnitManagerOrAdmin(req, res, next) {
    const p = req.user && req.user.perms;
    if (!p || !(p.admin || p.contractRelatedUnitManager)) {
        return res.status(403).json({ error: 'Yêu cầu quyền Quản lý Đơn vị liên quan.' });
    }
    next();
}

// Lấy toàn bộ id Bảo lãnh thuộc 1 Hợp đồng — gắn trực tiếp vào Hợp đồng HOẶC
// vào bất kỳ Phụ lục nào của Hợp đồng đó, CỘNG toàn bộ bảo lãnh con (mọi
// cấp, đệ quy theo parent_guarantee_id) của các bảo lãnh gốc trên — dùng khi
// Thanh lý Hợp đồng để cascade "Hết hiệu lực" xuống hết cả cây.
async function collectContractGuaranteeTreeIds(contractId) {
    const [addendums] = await pool.query('SELECT id FROM ctr_addendums WHERE contract_id = ?', [contractId]);
    const addendumIds = addendums.map(a => a.id);
    const [roots] = addendumIds.length
        ? await pool.query('SELECT id FROM ctr_guarantees WHERE contract_id = ? OR addendum_id IN (?)', [contractId, addendumIds])
        : await pool.query('SELECT id FROM ctr_guarantees WHERE contract_id = ?', [contractId]);
    return collectGuaranteeDescendantIds(roots.map(r => r.id), true);
}
// Lấy toàn bộ id bảo lãnh con (mọi cấp, đệ quy theo parent_guarantee_id) của
// 1 hoặc nhiều bảo lãnh gốc — includeRoots=true thì gộp luôn chính các id gốc.
async function collectGuaranteeDescendantIds(rootIds, includeRoots) {
    const ids = Array.isArray(rootIds) ? rootIds.slice() : [rootIds];
    const result = includeRoots ? [...ids] : [];
    let frontier = ids;
    while (frontier.length) {
        const [children] = await pool.query('SELECT id FROM ctr_guarantees WHERE parent_guarantee_id IN (?)', [frontier]);
        const childIds = children.map(c => c.id);
        if (!childIds.length) break;
        result.push(...childIds);
        frontier = childIds;
    }
    return result;
}

// Phạm vi Công ty/Phòng được phép TẠO hợp đồng — null = không giới hạn (toàn
// bộ hệ thống), mảng rỗng = không được tạo ở đâu cả.
function getContractCompanyScope(perms) {
    if (perms.admin || perms.contractManager || perms.contractCompanyAll) return null;
    return Array.isArray(perms.contractCompanies) ? perms.contractCompanies.map(Number) : [];
}
function getContractDeptScope(perms) {
    if (perms.admin || perms.contractManager || perms.contractDeptAll) return null;
    return Array.isArray(perms.contractDepts) ? perms.contractDepts : [];
}
function canCreateContractFor(perms, companyId, deptName) {
    const companies = getContractCompanyScope(perms);
    const depts = getContractDeptScope(perms);
    if (companies !== null && !companies.includes(Number(companyId))) return false;
    if (depts !== null && !depts.includes(deptName)) return false;
    return true;
}

// Ghi "🕘 Lịch sử thay đổi" khi Sửa Hợp đồng/Phụ lục/Bảo lãnh (xem PUT
// .../:id bên dưới) — so sánh giá trị cũ (bản ghi DB, snake_case) với giá
// trị mới (đã chuẩn hoá cùng kiểu), CHỈ ghi những trường thực sự đổi. Trả về
// số trường đã đổi để route gọi quyết định có cần reset status về PENDING
// hay không (không đổi gì thì giữ nguyên trạng thái, không bắt duyệt lại).
async function recordContractChanges(recordType, recordId, oldRec, newValues, fieldDefs, username) {
    const now = new Date().toLocaleString('vi-VN');
    const dispValue = v => (v === null || v === undefined || v === '' ? '(trống)' : String(v));
    const rows = [];
    for (const def of fieldDefs) {
        const oldDisp = dispValue(def.format ? def.format(oldRec[def.key]) : oldRec[def.key]);
        const newDisp = dispValue(def.format ? def.format(newValues[def.key]) : newValues[def.key]);
        if (oldDisp !== newDisp) rows.push([recordType, recordId, def.label, oldDisp, newDisp, username, now]);
    }
    if (rows.length) {
        await pool.query('INSERT INTO ctr_change_history (record_type, record_id, field_label, old_value, new_value, changed_by, changed_at) VALUES ?', [rows]);
    }
    return rows.length;
}

// Sinh mã tự động kiểu "MAX số hậu tố hiện có + 1" trong đúng 1 bảng — giống
// hệt cơ chế nextCodeForPrefix() ở app.post('/api/docs/upload'), KHÔNG dùng
// bảng đếm riêng để tránh lệch số khi dữ liệu bị xoá (xoá 1 bản ghi giữa dãy
// không làm số kế tiếp bị sinh trùng lại).
async function nextContractCode(table, docTypePrefix, companyCode, deptAbbr) {
    const prefix = `${docTypePrefix}-${companyCode}-${deptAbbr}-`;
    const [rows] = await pool.query(`SELECT code FROM ${table} WHERE code LIKE ?`, [`${prefix}%`]);
    let maxSeq = 0;
    for (const r of rows) {
        const n = parseInt(r.code.slice(prefix.length), 10);
        if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
    return `${prefix}${String(maxSeq + 1).padStart(6, '0')}`;
}

function mapContract(c) { return { id: c.id, code: c.code, name: c.name, companyId: c.company_id, deptName: c.dept_name, counterparty: c.counterparty, originalCode: c.original_code, contractDate: fmtDate(c.contract_date), expiryDate: fmtDate(c.expiry_date), value: c.value, note: c.note, status: c.status, createdBy: c.created_by, createdAt: c.created_at, approvedBy: c.approved_by, approvedAt: c.approved_at, rejectReason: c.reject_reason, terminatedBy: c.terminated_by, terminatedAt: c.terminated_at, terminateNote: c.terminate_note, relatedDepts: parseRelatedDepts(c.related_depts) }; }
function mapAddendum(a) { return { id: a.id, code: a.code, contractId: a.contract_id, replacesAddendumId: a.replaces_addendum_id, name: a.name, originalCode: a.original_code, addendumDate: fmtDate(a.addendum_date), expiryDate: fmtDate(a.expiry_date), note: a.note, status: a.status, createdBy: a.created_by, createdAt: a.created_at, approvedBy: a.approved_by, approvedAt: a.approved_at, rejectReason: a.reject_reason, relatedDepts: parseRelatedDepts(a.related_depts) }; }
function mapGuarantee(g) { return { id: g.id, code: g.code, contractId: g.contract_id, addendumId: g.addendum_id, parentGuaranteeId: g.parent_guarantee_id, replacesGuaranteeId: g.replaces_guarantee_id, name: g.name, issuer: g.issuer, originalCode: g.original_code, value: g.value, note: g.note, hasTerm: !!g.has_term, effectiveDate: fmtDate(g.effective_date), expiryDate: fmtDate(g.expiry_date), status: g.status, createdBy: g.created_by, createdAt: g.created_at, approvedBy: g.approved_by, approvedAt: g.approved_at, rejectReason: g.reject_reason, relatedDepts: parseRelatedDepts(g.related_depts) }; }
// Xác định tên Phòng "sở hữu" 1 bảo lãnh — suy ra từ Hợp đồng (trực tiếp
// hoặc qua Phụ lục cha), dùng cho quyền "Phòng ban được xem" (contractDept
// Viewer) vì Bảo lãnh không có cột dept_name riêng, phải kế thừa từ cha.
function resolveGuaranteeOwnerDeptName(guarantee, contractsById, addendumsById) {
    if (guarantee.contract_id) {
        const c = contractsById.get(guarantee.contract_id);
        return c ? c.dept_name : null;
    }
    if (guarantee.addendum_id) {
        const a = addendumsById.get(guarantee.addendum_id);
        if (!a) return null;
        const c = contractsById.get(a.contract_id);
        return c ? c.dept_name : null;
    }
    return null;
}
function mapCtrAttachment(a) { return { id: a.id, recordType: a.record_type, recordId: a.record_id, attachmentGroup: a.attachment_group, fileName: a.file_name, uploadedBy: a.uploaded_by, uploadedAt: a.uploaded_at }; }

// Kiểm tra lại per-record cho người CHỈ có contractDeptViewer/contractRelated
// UnitViewer (không có quyền "xem toàn bộ") khi họ mở trực tiếp 1 URL file
// đính kèm — chặn dò ID ngoài phạm vi được xem, vì bootstrap chỉ lọc ở tầng
// danh sách chứ không chặn được việc gọi thẳng URL file theo ID khác.
async function userCanViewContractRecord(user, recordType, recordId) {
    if (hasBroadContractView(user.perms)) return true;
    const p = user.perms;
    if (!p.contractDeptViewer && !p.contractRelatedUnitViewer) return false;
    const userDeptName = user.dept;
    const userDeptNames = userRelatedUnitDeptNames(user);
    if (recordType === 'CONTRACT') {
        const [[c]] = await pool.query('SELECT dept_name, related_depts FROM ctr_contracts WHERE id = ?', [recordId]);
        if (!c) return false;
        return (p.contractDeptViewer && c.dept_name === userDeptName) || (p.contractRelatedUnitViewer && relatedDeptsIncludeUser(parseRelatedDepts(c.related_depts), userDeptNames));
    }
    if (recordType === 'ADDENDUM') {
        const [[a]] = await pool.query('SELECT contract_id, related_depts FROM ctr_addendums WHERE id = ?', [recordId]);
        if (!a) return false;
        const [[c]] = await pool.query('SELECT dept_name FROM ctr_contracts WHERE id = ?', [a.contract_id]);
        return (p.contractDeptViewer && c && c.dept_name === userDeptName) || (p.contractRelatedUnitViewer && relatedDeptsIncludeUser(parseRelatedDepts(a.related_depts), userDeptNames));
    }
    if (recordType === 'GUARANTEE') {
        const [[g]] = await pool.query('SELECT contract_id, addendum_id, related_depts FROM ctr_guarantees WHERE id = ?', [recordId]);
        if (!g) return false;
        let ownerDeptName = null;
        if (g.contract_id) {
            const [[c]] = await pool.query('SELECT dept_name FROM ctr_contracts WHERE id = ?', [g.contract_id]);
            ownerDeptName = c ? c.dept_name : null;
        } else if (g.addendum_id) {
            const [[a]] = await pool.query('SELECT contract_id FROM ctr_addendums WHERE id = ?', [g.addendum_id]);
            if (a) { const [[c]] = await pool.query('SELECT dept_name FROM ctr_contracts WHERE id = ?', [a.contract_id]); ownerDeptName = c ? c.dept_name : null; }
        }
        return (p.contractDeptViewer && ownerDeptName && ownerDeptName === userDeptName) || (p.contractRelatedUnitViewer && relatedDeptsIncludeUser(parseRelatedDepts(g.related_depts), userDeptNames));
    }
    return false;
}

app.get('/api/contracts/bootstrap', requireAuth, requireContractViewOrAdmin, async (req, res) => {
    try {
        const [companies] = await pool.query('SELECT id, name, code FROM lic_companies ORDER BY name');
        // depts.org_unit_id là liên kết TÙY CHỌN sang module Bản quyền (xem
        // chú thích ở schema.sql) — nhiều Phòng có thể chưa được gán, nên JOIN
        // kiểu LEFT để không mất Phòng nào; companyId trả về NULL nghĩa là
        // "chưa gán/dùng chung mọi Công ty" (xem cách lọc ở renderRelatedDeptsBox).
        const [depts] = await pool.query(
            'SELECT d.name, d.abbr, ou.company_id AS company_id FROM depts d LEFT JOIN lic_org_units ou ON ou.id = d.org_unit_id ORDER BY d.name'
        );
        let [contracts] = await pool.query('SELECT * FROM ctr_contracts ORDER BY id DESC');
        let [addendums] = await pool.query('SELECT * FROM ctr_addendums ORDER BY id DESC');
        let [guarantees] = await pool.query('SELECT * FROM ctr_guarantees ORDER BY id DESC');
        let [attachments] = await pool.query('SELECT * FROM ctr_attachments ORDER BY id DESC');
        const [counterparties] = await pool.query('SELECT id, name, active FROM ctr_counterparties ORDER BY name');
        const [issuers] = await pool.query('SELECT id, name, active FROM ctr_issuers ORDER BY name');

        // Quyền "xem toàn bộ" (contractManager/Creator/Approver/SelfApprove/
        // Viewer/Downloader/Printer/Admin) thấy nguyên danh sách như cũ. Người
        // CHỈ có contractDeptViewer/contractRelatedUnitViewer (không có quyền
        // nào ở trên) bị giới hạn: chỉ thấy Hợp đồng/Phụ lục/Bảo lãnh thuộc
        // đúng Phòng của mình (contractDeptViewer) hoặc có tên Phòng của mình
        // trong "Đơn vị liên quan" (contractRelatedUnitViewer) — kèm theo cha
        // của bất kỳ Phụ lục/Bảo lãnh nào lọt qua, để cây không bị đứt gãy.
        if (!hasBroadContractView(req.user.perms)) {
            const p = req.user.perms;
            const userDeptName = req.user.dept;
            const userDeptNames = userRelatedUnitDeptNames(req.user);
            const contractsById = new Map(contracts.map(c => [c.id, c]));
            const addendumsById = new Map(addendums.map(a => [a.id, a]));

            const contractVisible = c => (p.contractDeptViewer && c.dept_name === userDeptName) || (p.contractRelatedUnitViewer && relatedDeptsIncludeUser(parseRelatedDepts(c.related_depts), userDeptNames));
            const addendumVisible = a => {
                const parent = contractsById.get(a.contract_id);
                const deptOk = p.contractDeptViewer && parent && parent.dept_name === userDeptName;
                const relatedOk = p.contractRelatedUnitViewer && relatedDeptsIncludeUser(parseRelatedDepts(a.related_depts), userDeptNames);
                return deptOk || relatedOk;
            };
            const guaranteeVisible = g => {
                const ownerDeptName = resolveGuaranteeOwnerDeptName(g, contractsById, addendumsById);
                const deptOk = p.contractDeptViewer && ownerDeptName && ownerDeptName === userDeptName;
                const relatedOk = p.contractRelatedUnitViewer && relatedDeptsIncludeUser(parseRelatedDepts(g.related_depts), userDeptNames);
                return deptOk || relatedOk;
            };

            const visibleContractIds = new Set(contracts.filter(contractVisible).map(c => c.id));
            const visibleAddendums = addendums.filter(addendumVisible);
            const visibleAddendumIds = new Set(visibleAddendums.map(a => a.id));
            const visibleGuarantees = guarantees.filter(guaranteeVisible);
            const visibleGuaranteeIds = new Set(visibleGuarantees.map(g => g.id));
            // Hiện lại Hợp đồng/Phụ lục cha của bất kỳ Phụ lục/Bảo lãnh nào đã
            // lọt qua bộ lọc, để cây Hợp đồng > Phụ lục > Bảo lãnh luôn còn đủ
            // context hiển thị (không hiện "mồ côi" giữa chừng).
            visibleAddendums.forEach(a => visibleContractIds.add(a.contract_id));
            visibleGuarantees.forEach(g => {
                if (g.contract_id) visibleContractIds.add(g.contract_id);
                if (g.addendum_id) {
                    visibleAddendumIds.add(g.addendum_id);
                    const a = addendumsById.get(g.addendum_id);
                    if (a) visibleContractIds.add(a.contract_id);
                }
            });

            contracts = contracts.filter(c => visibleContractIds.has(c.id));
            addendums = addendums.filter(a => visibleAddendumIds.has(a.id));
            guarantees = guarantees.filter(g => visibleGuaranteeIds.has(g.id));
            const visibleAttachmentKeys = new Set([
                ...contracts.map(c => `CONTRACT:${c.id}`),
                ...addendums.map(a => `ADDENDUM:${a.id}`),
                ...guarantees.map(g => `GUARANTEE:${g.id}`)
            ]);
            attachments = attachments.filter(att => visibleAttachmentKeys.has(`${att.record_type}:${att.record_id}`));
        }

        // "✎ Đã sửa — chờ duyệt lại: <trường> X → Y" hiển thị ngay trên danh
        // sách cho người duyệt (phản hồi người dùng: cần biết rõ Sửa cái gì
        // mới quyết định có duyệt hay không, không bắt phải tự mở "🕘 Lịch sử
        // thay đổi" mới thấy) — chỉ gắn cho bản ghi đang CHỜ DUYỆT (resetToPending
        // sau khi Sửa, xem PUT .../:id) và có lịch sử, lấy đúng ĐỢT sửa GẦN
        // NHẤT (cùng changed_at) vì 1 lần Sửa có thể đổi nhiều trường cùng lúc.
        const [historyRows] = await pool.query('SELECT record_type, record_id, field_label, old_value, new_value, changed_at FROM ctr_change_history ORDER BY id DESC');
        const lastEditMap = new Map();
        for (const r of historyRows) {
            const key = `${r.record_type}:${r.record_id}`;
            let entry = lastEditMap.get(key);
            if (!entry) { entry = { changedAt: r.changed_at, fields: [] }; lastEditMap.set(key, entry); }
            if (r.changed_at === entry.changedAt) entry.fields.push({ fieldLabel: r.field_label, oldValue: r.old_value, newValue: r.new_value });
        }
        const attachLastEdit = (recordType, mapped, rawStatus) => {
            if (rawStatus !== 'PENDING') return mapped;
            const entry = lastEditMap.get(`${recordType}:${mapped.id}`);
            return entry ? { ...mapped, lastEdit: entry.fields } : mapped;
        };

        res.json({
            companies: companies.map(c => ({ id: c.id, name: c.name, code: c.code })),
            depts: depts.map(d => ({ name: d.name, abbr: d.abbr, companyId: d.company_id || null })),
            contracts: contracts.map(c => attachLastEdit('CONTRACT', mapContract(c), c.status)),
            addendums: addendums.map(a => attachLastEdit('ADDENDUM', mapAddendum(a), a.status)),
            guarantees: guarantees.map(g => attachLastEdit('GUARANTEE', mapGuarantee(g), g.status)),
            attachments: attachments.map(mapCtrAttachment),
            counterparties: counterparties.map(c => ({ id: c.id, name: c.name, active: !!c.active })),
            issuers: issuers.map(i => ({ id: i.id, name: i.name, active: !!i.active })),
            createScope: { companyIds: getContractCompanyScope(req.user.perms), deptNames: getContractDeptScope(req.user.perms) }
        });
    } catch (err) {
        console.error('❌ Lỗi tải dữ liệu Hợp đồng & Bảo lãnh:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Danh mục "Đối tác" (Hợp đồng) / "Đơn vị phát hành" (Bảo lãnh) — CHỈ
// contractManager/Admin được thêm/sửa. Từ nay 2 trường counterparty/issuer
// PHẢI khớp đúng 1 tên ACTIVE trong danh mục tương ứng (validateCatalogValue
// bên dưới, gọi ở POST/PUT contract và guarantee) — không còn cho nhập tự do
// nữa, tránh trùng tên do gõ khác nhau (VD "Vietcombank" vs "VCB"). Record cũ
// đã lưu free-text trước đây vẫn giữ nguyên, không bị ép phải khớp lại.
function registerContractCatalog(entityPath, table, entityLabel) {
    app.post(`/api/contracts/${entityPath}`, requireAuth, requireContractCatalogManagerOrAdmin, async (req, res) => {
        try {
            const name = String((req.body && req.body.name) || '').trim();
            if (!name) return res.status(400).json({ error: `Vui lòng nhập tên ${entityLabel}.` });
            const now = new Date().toLocaleString('vi-VN');
            const [result] = await pool.query(`INSERT INTO ${table} (name, active, created_by, created_at) VALUES (?, 1, ?, ?)`, [name, req.user.username, now]);
            await writeAuditLog({ module: 'CONTRACT', actionType: `CREATE_${entityPath.toUpperCase()}`, status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Thêm ${entityLabel} [${name}] vào danh mục.` });
            res.json({ success: true, id: result.insertId });
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: `${entityLabel} này đã có trong danh mục.` });
            console.error(`❌ Lỗi thêm ${entityLabel}:`, err.message);
            res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
        }
    });
    app.put(`/api/contracts/${entityPath}/:id`, requireAuth, requireContractCatalogManagerOrAdmin, async (req, res) => {
        try {
            const [[rec]] = await pool.query(`SELECT * FROM ${table} WHERE id = ?`, [req.params.id]);
            if (!rec) return res.status(404).json({ error: `Không tìm thấy ${entityLabel}.` });
            const name = (req.body && req.body.name !== undefined) ? String(req.body.name).trim() : rec.name;
            const active = (req.body && req.body.active !== undefined) ? !!req.body.active : !!rec.active;
            if (!name) return res.status(400).json({ error: `Vui lòng nhập tên ${entityLabel}.` });
            await pool.query(`UPDATE ${table} SET name = ?, active = ? WHERE id = ?`, [name, active ? 1 : 0, rec.id]);
            await writeAuditLog({ module: 'CONTRACT', actionType: `EDIT_${entityPath.toUpperCase()}`, status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: name, description: `Sửa ${entityLabel} [${rec.name}]${rec.name !== name ? ` → [${name}]` : ''}${rec.active != active ? (active ? ', bật dùng lại' : ', ngừng dùng') : ''}.` });
            res.json({ success: true });
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: `${entityLabel} này đã có trong danh mục.` });
            console.error(`❌ Lỗi sửa ${entityLabel}:`, err.message);
            res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
        }
    });
    // Nhập hàng loạt từ file Excel (.xlsx) — client tự đọc file bằng ExcelJS
    // rồi gửi lên mảng JSON đã parse (server không nhận file thô), giống hệt
    // cơ chế import Đầu mục CNTT/Tổ chức-Nhân viên License/Ngân sách. Đối
    // chiếu trùng theo TÊN (không phân biệt hoa/thường) — khóa tự nhiên duy
    // nhất của danh mục này. Cột "Trạng thái" cho phép round-trip Xuất → sửa
    // → Nhập lại để bật/tắt hàng loạt, không chỉ thêm mới.
    app.post(`/api/contracts/${entityPath}/import`, requireAuth, requireContractCatalogManagerOrAdmin, async (req, res) => {
        try {
            const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows.slice(0, 2000) : [];
            if (rows.length === 0) return res.status(400).json({ error: 'File không có dữ liệu hợp lệ.' });
            const duplicateAction = ['overwrite', 'skip'].includes(req.body && req.body.duplicateAction) ? req.body.duplicateAction : null;

            const [existing] = await pool.query(`SELECT id, name, active FROM ${table}`);
            const existingByName = new Map(existing.map(it => [it.name.trim().toLowerCase(), it]));

            const errors = [];
            const plannedCreates = [];
            const plannedUpdates = []; // { id, active }
            const duplicateLabels = [];
            const seenInFile = new Map();

            rows.forEach((r, i) => {
                const rowNo = i + 2;
                const name = String((r && r.name) || '').trim();
                if (!name) { errors.push(`Dòng ${rowNo}: thiếu tên ${entityLabel}.`); return; }
                const active = r && r.active !== false;
                const key = name.toLowerCase();
                if (seenInFile.has(key)) {
                    errors.push(`Dòng ${rowNo}: [${name}] bị trùng với dòng ${seenInFile.get(key)} trong cùng file này.`);
                    return;
                }
                seenInFile.set(key, rowNo);
                const found = existingByName.get(key);
                if (found) {
                    duplicateLabels.push(name);
                    if (duplicateAction === 'overwrite') plannedUpdates.push({ id: found.id, active });
                } else {
                    plannedCreates.push({ name, active });
                }
            });

            if (duplicateLabels.length > 0 && !duplicateAction) {
                return res.json({ needsConfirmation: true, duplicateCount: duplicateLabels.length, duplicateLabels });
            }

            const now = new Date().toLocaleString('vi-VN');
            for (const { name, active } of plannedCreates) {
                await pool.query(`INSERT INTO ${table} (name, active, created_by, created_at) VALUES (?, ?, ?, ?)`, [name, active ? 1 : 0, req.user.username, now]);
            }
            for (const { id, active } of plannedUpdates) {
                await pool.query(`UPDATE ${table} SET active = ? WHERE id = ?`, [active ? 1 : 0, id]);
            }
            const created = plannedCreates.length;
            const updated = plannedUpdates.length;
            const skipped = duplicateAction === 'skip' ? duplicateLabels.length : 0;

            await writeAuditLog({ module: 'CONTRACT', actionType: `IMPORT_${entityPath.toUpperCase()}`, status: errors.length ? 'PARTIAL' : 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `Danh mục ${entityLabel}`, description: `Nhập Excel: ${created} mục mới, ${updated} cập nhật, ${skipped} bỏ qua (trùng), ${errors.length} lỗi.` });
            res.json({ success: true, created, updated, skipped, errors });
        } catch (err) {
            console.error(`❌ Lỗi nhập Excel danh mục ${entityLabel}:`, err.message);
            res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
        }
    });
}
registerContractCatalog('counterparties', 'ctr_counterparties', 'Đối tác');
registerContractCatalog('issuers', 'ctr_issuers', 'Đơn vị phát hành');
// Kiểm tra value (nếu có nhập) khớp đúng 1 tên ACTIVE trong danh mục —
// return null nếu hợp lệ/bỏ trống, ngược lại trả về message lỗi.
async function validateCatalogValue(table, value, entityLabel) {
    const v = String(value || '').trim();
    if (!v) return null;
    const [[row]] = await pool.query(`SELECT id FROM ${table} WHERE name = ? AND active = 1`, [v]);
    if (!row) return `${entityLabel} không hợp lệ — vui lòng chọn từ danh mục có sẵn.`;
    return null;
}
async function readUserPerms(userId) {
    const [[row]] = await pool.query('SELECT perms FROM users WHERE id = ?', [userId]);
    if (!row) return null;
    return typeof row.perms === 'string' ? JSON.parse(row.perms || '{}') : (row.perms || {});
}
// --- Tab "Đơn vị liên quan" — gán/sao chép "Đơn vị liên quan được xem" cho
// 1 user khác. CHỈ đổi đúng 2 field perms.contractRelatedUnitExtraDepts/
// contractRelatedUnitViewer bằng UPDATE trực tiếp, KHÔNG đi qua
// /api/sync/users (bảng 'users' nằm trong ADMIN_ONLY_TABLES, yêu cầu Admin
// thật) — để người có quyền RIÊNG contractRelatedUnitManager (không có
// contractManager/Admin) vẫn thao tác được đúng phạm vi này, không đụng tới
// bất kỳ field nào khác (password, perms khác, dept...) của user đó.
app.post('/api/contracts/related-units/patch', requireAuth, requireContractRelatedUnitManagerOrAdmin, async (req, res) => {
    try {
        const userId = Number(req.body && req.body.userId);
        if (!userId) return res.status(400).json({ error: 'Thiếu người dùng cần sửa.' });
        const [[target]] = await pool.query('SELECT id, username, name FROM users WHERE id = ?', [userId]);
        if (!target) return res.status(404).json({ error: 'Không tìm thấy người dùng.' });
        const perms = (await readUserPerms(userId)) || {};
        if (req.body && req.body.extraDepts !== undefined) {
            perms.contractRelatedUnitExtraDepts = sanitizeRelatedDepts(req.body.extraDepts);
        }
        if (req.body && req.body.viewer === true) perms.contractRelatedUnitViewer = true;
        await pool.query('UPDATE users SET perms = ? WHERE id = ?', [JSON.stringify(perms), userId]);
        await writeAuditLog({ module: 'USER_MGM', actionType: 'EDIT_RELATED_UNIT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: target.username, description: `Sửa "Đơn vị liên quan được gán thêm" cho user [${target.username}].` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi sửa Đơn vị liên quan:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.post('/api/contracts/related-units/assign-bulk', requireAuth, requireContractRelatedUnitManagerOrAdmin, async (req, res) => {
    try {
        const userIds = Array.isArray(req.body && req.body.userIds) ? req.body.userIds.map(Number).filter(Boolean) : [];
        const companyId = Number(req.body && req.body.companyId);
        const deptName = String((req.body && req.body.deptName) || '').trim();
        if (!userIds.length) return res.status(400).json({ error: 'Chưa chọn người dùng nào.' });
        if (!companyId || !deptName) return res.status(400).json({ error: 'Thiếu Công ty/Phòng cần gán.' });
        const [targets] = await pool.query('SELECT id, username FROM users WHERE id IN (?)', [userIds]);
        for (const t of targets) {
            const perms = (await readUserPerms(t.id)) || {};
            const existing = Array.isArray(perms.contractRelatedUnitExtraDepts) ? perms.contractRelatedUnitExtraDepts : [];
            const merged = existing.some(e => Number(e.companyId) === companyId && e.deptName === deptName) ? existing : [...existing, { companyId, deptName }];
            perms.contractRelatedUnitExtraDepts = sanitizeRelatedDepts(merged);
            perms.contractRelatedUnitViewer = true;
            await pool.query('UPDATE users SET perms = ? WHERE id = ?', [JSON.stringify(perms), t.id]);
        }
        await writeAuditLog({ module: 'USER_MGM', actionType: 'EDIT_RELATED_UNIT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: deptName, description: `Gán thêm ${targets.length} người dùng xem Đơn vị liên quan "${deptName}".` });
        res.json({ success: true, count: targets.length });
    } catch (err) {
        console.error('❌ Lỗi gán Đơn vị liên quan hàng loạt:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/contracts', requireAuth, requireContractCreateOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        const companyId = Number(req.body && req.body.companyId);
        const deptName = String((req.body && req.body.deptName) || '').trim();
        const counterparty = String((req.body && req.body.counterparty) || '').trim();
        const originalCode = String((req.body && req.body.originalCode) || '').trim();
        const contractDate = (req.body && req.body.contractDate) || null;
        const expiryDate = (req.body && req.body.expiryDate) || null;
        const value = (req.body && req.body.value !== undefined && req.body.value !== '') ? Number(req.body.value) : null;
        const note = String((req.body && req.body.note) || '').trim();
        const relatedDepts = sanitizeRelatedDepts(req.body && req.body.relatedDepts);
        if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên hợp đồng.' });
        if (!companyId) return res.status(400).json({ error: 'Vui lòng chọn Công ty.' });
        if (!deptName) return res.status(400).json({ error: 'Vui lòng chọn Phòng.' });
        const counterpartyErr = await validateCatalogValue('ctr_counterparties', counterparty, 'Đối tác');
        if (counterpartyErr) return res.status(400).json({ error: counterpartyErr });
        if (!canCreateContractFor(req.user.perms, companyId, deptName)) {
            return res.status(403).json({ error: 'Bạn không có quyền tạo hợp đồng cho Công ty/Phòng đã chọn.' });
        }
        const [[company]] = await pool.query('SELECT code FROM lic_companies WHERE id = ?', [companyId]);
        if (!company) return res.status(400).json({ error: 'Công ty không tồn tại.' });
        const [[dept]] = await pool.query('SELECT abbr FROM depts WHERE name = ?', [deptName]);
        if (!dept) return res.status(400).json({ error: 'Phòng không tồn tại.' });
        const code = await nextContractCode('ctr_contracts', 'HD', company.code, dept.abbr);
        const now = new Date().toLocaleString('vi-VN');
        const [result] = await pool.query(
            `INSERT INTO ctr_contracts (code, name, company_id, dept_name, counterparty, original_code, contract_date, expiry_date, value, note, related_depts, status, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
            [code, name, companyId, deptName, counterparty || null, originalCode || null, contractDate, expiryDate, value, note || null, JSON.stringify(relatedDepts), req.user.username, now]
        );
        await writeAuditLog({ module: 'CONTRACT', actionType: 'CREATE_CONTRACT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: code, description: `Tạo hợp đồng [${code}]: ${name}.` });
        res.json({ success: true, id: result.insertId, code });
    } catch (err) {
        console.error('❌ Lỗi tạo hợp đồng:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// Sửa Hợp đồng/Phụ lục/Bảo lãnh — CHỈ sửa được thông tin nội dung (tên, giá
// trị, mốc thời gian, ghi chú, đơn vị liên quan...), KHÔNG sửa được Công ty/
// Phòng/liên kết Hợp đồng-Phụ lục-Bảo lãnh cha (dùng "⇄ Thay thế" nếu cần đổi
// liên kết) và KHÔNG sửa file đính kèm ở đây. Chặn hẳn với bản ghi đã Thanh
// lý/Đã thay thế (trạng thái cuối, không còn ý nghĩa để sửa). Sửa xong, nếu
// CÓ ít nhất 1 trường thực sự đổi và bản ghi đang không phải Chờ duyệt, tự
// chuyển về PENDING để bắt buộc duyệt lại mới có hiệu lực (APPROVED) —  theo
// đúng yêu cầu người dùng. Mọi lần sửa đều ghi vào ctr_change_history.
const money = v => (v === null || v === undefined || v === '') ? null : Number(v).toLocaleString('vi-VN');
// Ngày hiển thị trong "🕘 Lịch sử thay đổi"/"✎ Đã sửa" theo đúng kiểu dd/mm/yyyy
// quen thuộc của cả app (khác fmtDate() thường dùng — trả về ISO yyyy-mm-dd
// để lưu/so sánh, không phải để hiển thị cho người dùng đọc).
const dateVN = v => { const d = fmtDate(v); if (!d) return null; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d); return m ? `${m[3]}/${m[2]}/${m[1]}` : d; };
app.put('/api/contracts/contracts/:id', requireAuth, requireContractCreateOrAdmin, async (req, res) => {
    try {
        const [[contract]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [req.params.id]);
        if (!contract) return res.status(404).json({ error: 'Không tìm thấy hợp đồng.' });
        if (contract.status === 'TERMINATED' || contract.status === 'REPLACED') {
            return res.status(400).json({ error: 'Không thể sửa hợp đồng đã Thanh lý/Đã thay thế.' });
        }
        if (!canCreateContractFor(req.user.perms, contract.company_id, contract.dept_name)) {
            return res.status(403).json({ error: 'Bạn không có quyền sửa hợp đồng thuộc Công ty/Phòng này.' });
        }
        const name = String((req.body && req.body.name) || '').trim();
        const counterparty = String((req.body && req.body.counterparty) || '').trim();
        const originalCode = String((req.body && req.body.originalCode) || '').trim();
        const contractDate = (req.body && req.body.contractDate) || null;
        const expiryDate = (req.body && req.body.expiryDate) || null;
        const value = (req.body && req.body.value !== undefined && req.body.value !== '') ? Number(req.body.value) : null;
        const note = String((req.body && req.body.note) || '').trim();
        const relatedDepts = sanitizeRelatedDepts(req.body && req.body.relatedDepts);
        if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên hợp đồng.' });
        const counterpartyErr = await validateCatalogValue('ctr_counterparties', counterparty, 'Đối tác');
        if (counterpartyErr) return res.status(400).json({ error: counterpartyErr });

        const newValues = { name, counterparty: counterparty || null, original_code: originalCode || null, contract_date: contractDate, expiry_date: expiryDate, value, note: note || null, related_depts: JSON.stringify(relatedDepts) };
        const fieldDefs = [
            { key: 'name', label: 'Tên hợp đồng' },
            { key: 'counterparty', label: 'Đối tác' },
            { key: 'original_code', label: 'Mã hợp đồng gốc' },
            { key: 'contract_date', label: 'Ngày ký', format: dateVN },
            { key: 'expiry_date', label: 'Ngày hết hạn', format: dateVN },
            { key: 'value', label: 'Giá trị', format: money },
            { key: 'note', label: 'Ghi chú' },
            { key: 'related_depts', label: 'Đơn vị liên quan' }
        ];
        const changedCount = await recordContractChanges('CONTRACT', contract.id, contract, newValues, fieldDefs, req.user.username);
        const resetToPending = changedCount > 0 && contract.status !== 'PENDING';
        await pool.query(
            `UPDATE ctr_contracts SET name = ?, counterparty = ?, original_code = ?, contract_date = ?, expiry_date = ?, value = ?, note = ?, related_depts = ?${resetToPending ? ", status = 'PENDING', approved_by = NULL, approved_at = NULL, reject_reason = NULL" : ''} WHERE id = ?`,
            [name, counterparty || null, originalCode || null, contractDate, expiryDate, value, note || null, JSON.stringify(relatedDepts), contract.id]
        );
        await writeAuditLog({ module: 'CONTRACT', actionType: 'EDIT_CONTRACT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: contract.code, description: `Sửa hợp đồng [${contract.code}]${changedCount ? ` (${changedCount} trường thay đổi${resetToPending ? ', chuyển về Chờ duyệt' : ''})` : ' (không có thay đổi)'}.` });
        res.json({ success: true, changedCount, resetToPending });
    } catch (err) {
        console.error('❌ Lỗi sửa hợp đồng:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

function registerContractApproveReject(entityPath, table, entityLabel, actionPrefix) {
    app.post(`/api/contracts/${entityPath}/:id/approve`, requireAuth, requireContractApproveOrSelfOrAdmin, async (req, res) => {
        try {
            const [[rec]] = await pool.query(`SELECT * FROM ${table} WHERE id = ?`, [req.params.id]);
            if (!rec) return res.status(404).json({ error: `Không tìm thấy ${entityLabel}.` });
            if (rec.status !== 'PENDING') return res.status(400).json({ error: `${entityLabel} không ở trạng thái chờ duyệt.` });
            if (rec.created_by === req.user.username) {
                if (!req.user.perms.contractSelfApprove) return res.status(403).json({ error: `Không thể tự duyệt ${entityLabel} chính mình tạo — cần quyền "Tự phê duyệt" (contractSelfApprove).` });
            } else if (!req.user.perms.admin && !req.user.perms.contractManager && !req.user.perms.contractApprover) {
                return res.status(403).json({ error: 'Yêu cầu quyền Duyệt hợp đồng & bảo lãnh.' });
            }
            const now = new Date().toLocaleString('vi-VN');
            await pool.query(`UPDATE ${table} SET status = 'APPROVED', approved_by = ?, approved_at = ?, reject_reason = NULL WHERE id = ?`, [req.user.username, now, rec.id]);
            // Phụ lục thay thế được duyệt → phụ lục CŨ tự động chuyển sang
            // REPLACED (chỉ khi vẫn đang APPROVED — giống hệt cơ chế
            // replaces_guarantee_id ở route duyệt bảo lãnh phát hành).
            let replacedNote = '';
            if (table === 'ctr_addendums' && rec.replaces_addendum_id) {
                await pool.query(`UPDATE ctr_addendums SET status = 'REPLACED' WHERE id = ? AND status = 'APPROVED'`, [rec.replaces_addendum_id]);
                replacedNote = ' (tự động chuyển phụ lục cũ sang trạng thái Đã thay thế)';
            }
            await writeAuditLog({ module: 'CONTRACT', actionType: `APPROVE_${actionPrefix}`, status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rec.code, description: `Duyệt ${entityLabel} [${rec.code}]${replacedNote}.` });
            res.json({ success: true });
        } catch (err) {
            console.error(`❌ Lỗi duyệt ${entityLabel}:`, err.message);
            res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
        }
    });
    app.post(`/api/contracts/${entityPath}/:id/reject`, requireAuth, requireContractApproveOrSelfOrAdmin, async (req, res) => {
        try {
            const reason = String((req.body && req.body.reason) || '').trim();
            const [[rec]] = await pool.query(`SELECT * FROM ${table} WHERE id = ?`, [req.params.id]);
            if (!rec) return res.status(404).json({ error: `Không tìm thấy ${entityLabel}.` });
            if (rec.status !== 'PENDING') return res.status(400).json({ error: `${entityLabel} không ở trạng thái chờ duyệt.` });
            if (rec.created_by === req.user.username) {
                if (!req.user.perms.contractSelfApprove) return res.status(403).json({ error: `Không thể tự xử lý ${entityLabel} chính mình tạo — cần quyền "Tự phê duyệt" (contractSelfApprove).` });
            } else if (!req.user.perms.admin && !req.user.perms.contractManager && !req.user.perms.contractApprover) {
                return res.status(403).json({ error: 'Yêu cầu quyền Duyệt hợp đồng & bảo lãnh.' });
            }
            const now = new Date().toLocaleString('vi-VN');
            await pool.query(`UPDATE ${table} SET status = 'REJECTED', approved_by = ?, approved_at = ?, reject_reason = ? WHERE id = ?`, [req.user.username, now, reason || null, rec.id]);
            await writeAuditLog({ module: 'CONTRACT', actionType: `REJECT_${actionPrefix}`, status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: rec.code, description: `Từ chối ${entityLabel} [${rec.code}]${reason ? `: ${reason}` : ''}.` });
            res.json({ success: true });
        } catch (err) {
            console.error(`❌ Lỗi từ chối ${entityLabel}:`, err.message);
            res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
        }
    });
}
registerContractApproveReject('contracts', 'ctr_contracts', 'hợp đồng', 'CONTRACT');
registerContractApproveReject('addendums', 'ctr_addendums', 'phụ lục', 'ADDENDUM');

app.post('/api/contracts/addendums', requireAuth, requireContractCreateOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        const contractId = Number(req.body && req.body.contractId);
        const replacesAddendumId = (req.body && req.body.replacesAddendumId) ? Number(req.body.replacesAddendumId) : null;
        const addendumDate = (req.body && req.body.addendumDate) || null;
        const expiryDate = (req.body && req.body.expiryDate) || null;
        const note = String((req.body && req.body.note) || '').trim();
        const originalCode = String((req.body && req.body.originalCode) || '').trim();
        const relatedDepts = sanitizeRelatedDepts(req.body && req.body.relatedDepts);
        if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên phụ lục.' });
        if (!contractId) return res.status(400).json({ error: 'Vui lòng chọn Hợp đồng liên quan.' });
        const [[contract]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [contractId]);
        if (!contract) return res.status(400).json({ error: 'Hợp đồng liên quan không tồn tại.' });
        if (contract.status === 'TERMINATED') return res.status(400).json({ error: 'Hợp đồng đã Thanh lý, không thể thêm phụ lục mới.' });
        if (!canCreateContractFor(req.user.perms, contract.company_id, contract.dept_name)) {
            return res.status(403).json({ error: 'Bạn không có quyền tạo phụ lục cho Hợp đồng thuộc Công ty/Phòng này.' });
        }
        let replacedAddendum = null;
        if (replacesAddendumId) {
            const [[ra]] = await pool.query('SELECT * FROM ctr_addendums WHERE id = ?', [replacesAddendumId]);
            if (!ra) return res.status(400).json({ error: 'Phụ lục được thay thế không tồn tại.' });
            if (ra.status !== 'APPROVED') return res.status(400).json({ error: 'Chỉ có thể thay thế 1 phụ lục đang ở trạng thái Đã duyệt.' });
            if (ra.contract_id !== contractId) return res.status(400).json({ error: 'Phụ lục thay thế phải cùng Hợp đồng gốc với phụ lục được thay thế.' });
            replacedAddendum = ra;
        }
        const [[company]] = await pool.query('SELECT code FROM lic_companies WHERE id = ?', [contract.company_id]);
        const [[dept]] = await pool.query('SELECT abbr FROM depts WHERE name = ?', [contract.dept_name]);
        const code = await nextContractCode('ctr_addendums', 'PLHD', company.code, dept.abbr);
        const now = new Date().toLocaleString('vi-VN');
        const [result] = await pool.query(
            `INSERT INTO ctr_addendums (code, contract_id, replaces_addendum_id, name, addendum_date, expiry_date, note, original_code, related_depts, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
            [code, contractId, replacesAddendumId || null, name, addendumDate, expiryDate, note || null, originalCode || null, JSON.stringify(relatedDepts), req.user.username, now]
        );
        await writeAuditLog({ module: 'CONTRACT', actionType: 'CREATE_ADDENDUM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: code, description: `Tạo phụ lục [${code}] cho hợp đồng [${contract.code}]: ${name}${replacedAddendum ? `, thay thế [${replacedAddendum.code}]` : ''}.` });
        res.json({ success: true, id: result.insertId, code });
    } catch (err) {
        console.error('❌ Lỗi tạo phụ lục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/contracts/addendums/:id', requireAuth, requireContractCreateOrAdmin, async (req, res) => {
    try {
        const [[addendum]] = await pool.query('SELECT * FROM ctr_addendums WHERE id = ?', [req.params.id]);
        if (!addendum) return res.status(404).json({ error: 'Không tìm thấy phụ lục.' });
        if (addendum.status === 'REPLACED') return res.status(400).json({ error: 'Không thể sửa phụ lục đã Đã thay thế.' });
        if (addendum.status === 'TERMINATED') return res.status(400).json({ error: 'Không thể sửa phụ lục đã Đã thanh lý (theo Hợp đồng).' });
        const [[contract]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [addendum.contract_id]);
        if (!contract) return res.status(400).json({ error: 'Hợp đồng gốc của phụ lục không tồn tại.' });
        if (!canCreateContractFor(req.user.perms, contract.company_id, contract.dept_name)) {
            return res.status(403).json({ error: 'Bạn không có quyền sửa phụ lục thuộc Công ty/Phòng này.' });
        }
        const name = String((req.body && req.body.name) || '').trim();
        const addendumDate = (req.body && req.body.addendumDate) || null;
        const expiryDate = (req.body && req.body.expiryDate) || null;
        const note = String((req.body && req.body.note) || '').trim();
        const originalCode = String((req.body && req.body.originalCode) || '').trim();
        const relatedDepts = sanitizeRelatedDepts(req.body && req.body.relatedDepts);
        if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên phụ lục.' });

        const newValues = { name, addendum_date: addendumDate, expiry_date: expiryDate, note: note || null, original_code: originalCode || null, related_depts: JSON.stringify(relatedDepts) };
        const fieldDefs = [
            { key: 'name', label: 'Tên phụ lục' },
            { key: 'addendum_date', label: 'Ngày ký', format: dateVN },
            { key: 'expiry_date', label: 'Ngày hết hạn', format: dateVN },
            { key: 'note', label: 'Ghi chú' },
            { key: 'original_code', label: 'Mã phụ lục hợp đồng gốc' },
            { key: 'related_depts', label: 'Đơn vị liên quan' }
        ];
        const changedCount = await recordContractChanges('ADDENDUM', addendum.id, addendum, newValues, fieldDefs, req.user.username);
        const resetToPending = changedCount > 0 && addendum.status !== 'PENDING';
        await pool.query(
            `UPDATE ctr_addendums SET name = ?, addendum_date = ?, expiry_date = ?, note = ?, original_code = ?, related_depts = ?${resetToPending ? ", status = 'PENDING', approved_by = NULL, approved_at = NULL, reject_reason = NULL" : ''} WHERE id = ?`,
            [name, addendumDate, expiryDate, note || null, originalCode || null, JSON.stringify(relatedDepts), addendum.id]
        );
        await writeAuditLog({ module: 'CONTRACT', actionType: 'EDIT_ADDENDUM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: addendum.code, description: `Sửa phụ lục [${addendum.code}]${changedCount ? ` (${changedCount} trường thay đổi${resetToPending ? ', chuyển về Chờ duyệt' : ''})` : ' (không có thay đổi)'}.` });
        res.json({ success: true, changedCount, resetToPending });
    } catch (err) {
        console.error('❌ Lỗi sửa phụ lục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/contracts/:id/terminate', requireAuth, requireContractManagerOrAdmin, async (req, res) => {
    try {
        const note = String((req.body && req.body.note) || '').trim();
        const [[contract]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [req.params.id]);
        if (!contract) return res.status(404).json({ error: 'Không tìm thấy hợp đồng.' });
        if (contract.status !== 'APPROVED') return res.status(400).json({ error: 'Chỉ thanh lý được hợp đồng đang ở trạng thái Đã duyệt.' });
        const now = new Date().toLocaleString('vi-VN');
        await pool.query(
            `UPDATE ctr_contracts SET status = 'TERMINATED', terminated_by = ?, terminated_at = ?, terminate_note = ? WHERE id = ?`,
            [req.user.username, now, note || null, contract.id]
        );
        // Cascade: toàn bộ Phụ lục đang hiệu lực bên trong → Đã thanh lý,
        // toàn bộ Bảo lãnh đang hiệu lực (trực tiếp + qua Phụ lục + bảo lãnh
        // con mọi cấp) → Hết hiệu lực. Chỉ tác động bản ghi đang APPROVED —
        // giữ nguyên các bản ghi đã ở trạng thái cuối khác (Đã thay thế/Hết
        // hạn/Chờ duyệt/Từ chối).
        const [addendumsToTerminate] = await pool.query(`UPDATE ctr_addendums SET status = 'TERMINATED' WHERE contract_id = ? AND status = 'APPROVED'`, [contract.id]);
        const guaranteeIds = await collectContractGuaranteeTreeIds(contract.id);
        if (guaranteeIds.length) {
            await pool.query(`UPDATE ctr_guarantees SET status = 'INACTIVE' WHERE id IN (?) AND status = 'APPROVED'`, [guaranteeIds]);
        }
        await writeAuditLog({ module: 'CONTRACT', actionType: 'TERMINATE_CONTRACT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: contract.code, description: `Thanh lý/Chấm dứt hợp đồng [${contract.code}]${note ? `: ${note}` : '.'} (cascade ${addendumsToTerminate.affectedRows} phụ lục + ${guaranteeIds.length} bảo lãnh).` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi thanh lý hợp đồng:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Bảo lãnh phát hành: "Hết hiệu lực" / "Chấm dứt nghĩa vụ bảo lãnh" —
// 2 hành động thủ công một chiều, CHỈ contractManager/Admin (cùng cấp quyền
// với Thanh lý Hợp đồng). Cascade xuống toàn bộ bảo lãnh con (mọi cấp) đang
// APPROVED bên trong — khác "Hết hạn" (EXPIRED) vốn tự động theo ngày và
// KHÔNG cascade (xem runContractExpiryCheck). ---
function registerGuaranteeLifecycleAction(actionPath, newStatus, actionLabel, actionType) {
    app.post(`/api/contracts/guarantees/:id/${actionPath}`, requireAuth, requireContractManagerOrAdmin, async (req, res) => {
        try {
            const [[g]] = await pool.query('SELECT * FROM ctr_guarantees WHERE id = ?', [req.params.id]);
            if (!g) return res.status(404).json({ error: 'Không tìm thấy bảo lãnh.' });
            if (g.status !== 'APPROVED') return res.status(400).json({ error: `Chỉ áp dụng được "${actionLabel}" cho bảo lãnh đang ở trạng thái Đang hiệu lực.` });
            await pool.query(`UPDATE ctr_guarantees SET status = ? WHERE id = ?`, [newStatus, g.id]);
            const childIds = await collectGuaranteeDescendantIds([g.id], false);
            if (childIds.length) {
                await pool.query(`UPDATE ctr_guarantees SET status = ? WHERE id IN (?) AND status = 'APPROVED'`, [newStatus, childIds]);
            }
            await writeAuditLog({ module: 'CONTRACT', actionType, status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: g.code, description: `${actionLabel} bảo lãnh phát hành [${g.code}]${childIds.length ? ` (cascade ${childIds.length} bảo lãnh con)` : ''}.` });
            res.json({ success: true });
        } catch (err) {
            console.error(`❌ Lỗi ${actionLabel.toLowerCase()} bảo lãnh phát hành:`, err.message);
            res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
        }
    });
}
registerGuaranteeLifecycleAction('deactivate', 'INACTIVE', 'Hết hiệu lực', 'DEACTIVATE_GUARANTEE');
registerGuaranteeLifecycleAction('end-obligation', 'OBLIGATION_END', 'Chấm dứt nghĩa vụ bảo lãnh', 'END_OBLIGATION_GUARANTEE');

app.post('/api/contracts/guarantees', requireAuth, requireContractCreateOrAdmin, async (req, res) => {
    try {
        const name = String((req.body && req.body.name) || '').trim();
        let contractId = (req.body && req.body.contractId) ? Number(req.body.contractId) : null;
        let addendumId = (req.body && req.body.addendumId) ? Number(req.body.addendumId) : null;
        const parentGuaranteeId = (req.body && req.body.parentGuaranteeId) ? Number(req.body.parentGuaranteeId) : null;
        const replacesGuaranteeId = (req.body && req.body.replacesGuaranteeId) ? Number(req.body.replacesGuaranteeId) : null;
        const issuer = String((req.body && req.body.issuer) || '').trim();
        const originalCode = String((req.body && req.body.originalCode) || '').trim();
        const value = (req.body && req.body.value !== undefined && req.body.value !== '') ? Number(req.body.value) : null;
        const note = String((req.body && req.body.note) || '').trim();
        const hasTerm = !!(req.body && req.body.hasTerm);
        // "Vô thời hạn" vẫn luôn cần Ngày hiệu lực (ngày bắt đầu có hiệu lực)
        // — chỉ Ngày hết hạn là null khi không có thời hạn.
        const effectiveDate = (req.body && req.body.effectiveDate) ? req.body.effectiveDate : null;
        const expiryDate = (hasTerm && req.body.expiryDate) ? req.body.expiryDate : null;
        const relatedDepts = sanitizeRelatedDepts(req.body && req.body.relatedDepts);

        if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên bảo lãnh.' });
        if (!effectiveDate) return res.status(400).json({ error: 'Vui lòng nhập Ngày hiệu lực.' });
        if (hasTerm && !expiryDate) return res.status(400).json({ error: 'Bảo lãnh có thời hạn phải nhập Ngày hết hạn.' });
        const issuerErr = await validateCatalogValue('ctr_issuers', issuer, 'Đơn vị phát hành');
        if (issuerErr) return res.status(400).json({ error: issuerErr });

        let parentGuarantee = null;
        if (parentGuaranteeId) {
            const [[pg]] = await pool.query('SELECT * FROM ctr_guarantees WHERE id = ?', [parentGuaranteeId]);
            if (!pg) return res.status(400).json({ error: 'Bảo lãnh cha không tồn tại.' });
            if (pg.status !== 'APPROVED') return res.status(400).json({ error: 'Bảo lãnh cha không ở trạng thái Đang hiệu lực, không thể thêm bảo lãnh con.' });
            parentGuarantee = pg;
            // Bảo lãnh con LUÔN gắn theo đúng Hợp đồng/Phụ lục của bảo lãnh cha — khóa, không cho chọn khác.
            contractId = pg.contract_id;
            addendumId = pg.addendum_id;
        }
        if (!contractId && !addendumId) return res.status(400).json({ error: 'Vui lòng chọn Hợp đồng hoặc Phụ lục để gắn bảo lãnh.' });
        if (contractId && addendumId) return res.status(400).json({ error: 'Bảo lãnh chỉ được gắn với đúng 1 trong 2: Hợp đồng hoặc Phụ lục.' });

        let companyId, deptName;
        if (contractId) {
            const [[c]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [contractId]);
            if (!c) return res.status(400).json({ error: 'Hợp đồng không tồn tại.' });
            if (!parentGuaranteeId && c.status === 'TERMINATED') return res.status(400).json({ error: 'Hợp đồng đã Thanh lý, không thể thêm bảo lãnh mới.' });
            companyId = c.company_id; deptName = c.dept_name;
        } else {
            const [[a]] = await pool.query('SELECT * FROM ctr_addendums WHERE id = ?', [addendumId]);
            if (!a) return res.status(400).json({ error: 'Phụ lục không tồn tại.' });
            if (!parentGuaranteeId && a.status === 'TERMINATED') return res.status(400).json({ error: 'Phụ lục đã Thanh lý (theo Hợp đồng), không thể thêm bảo lãnh mới.' });
            const [[c]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [a.contract_id]);
            if (!c) return res.status(400).json({ error: 'Hợp đồng gốc của phụ lục không tồn tại.' });
            companyId = c.company_id; deptName = c.dept_name;
        }
        if (!canCreateContractFor(req.user.perms, companyId, deptName)) {
            return res.status(403).json({ error: 'Bạn không có quyền tạo bảo lãnh cho Công ty/Phòng này.' });
        }

        let replacedGuarantee = null;
        if (replacesGuaranteeId) {
            const [[rg]] = await pool.query('SELECT * FROM ctr_guarantees WHERE id = ?', [replacesGuaranteeId]);
            if (!rg) return res.status(400).json({ error: 'Bảo lãnh được thay thế không tồn tại.' });
            if (rg.status !== 'APPROVED') return res.status(400).json({ error: 'Chỉ có thể thay thế 1 bảo lãnh đang ở trạng thái Đã duyệt.' });
            replacedGuarantee = rg;
        }

        const [[company]] = await pool.query('SELECT code FROM lic_companies WHERE id = ?', [companyId]);
        const [[dept]] = await pool.query('SELECT abbr FROM depts WHERE name = ?', [deptName]);
        const code = await nextContractCode('ctr_guarantees', 'BLPH', company.code, dept.abbr);
        const now = new Date().toLocaleString('vi-VN');
        const [result] = await pool.query(
            `INSERT INTO ctr_guarantees (code, contract_id, addendum_id, parent_guarantee_id, replaces_guarantee_id, name, issuer, original_code, value, note, has_term, effective_date, expiry_date, related_depts, status, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
            [code, contractId || null, addendumId || null, parentGuaranteeId || null, replacesGuaranteeId || null, name, issuer || null, originalCode || null, value, note || null, hasTerm ? 1 : 0, effectiveDate, expiryDate, JSON.stringify(relatedDepts), req.user.username, now]
        );
        await writeAuditLog({ module: 'CONTRACT', actionType: 'CREATE_GUARANTEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: code, description: `Tạo bảo lãnh phát hành [${code}]: ${name}${parentGuarantee ? ` (bảo lãnh con của ${parentGuarantee.code})` : ''}${replacedGuarantee ? `, thay thế [${replacedGuarantee.code}]` : ''}.` });
        res.json({ success: true, id: result.insertId, code });
    } catch (err) {
        console.error('❌ Lỗi tạo bảo lãnh phát hành:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.put('/api/contracts/guarantees/:id', requireAuth, requireContractCreateOrAdmin, async (req, res) => {
    try {
        const [[g]] = await pool.query('SELECT * FROM ctr_guarantees WHERE id = ?', [req.params.id]);
        if (!g) return res.status(404).json({ error: 'Không tìm thấy bảo lãnh.' });
        if (g.status === 'REPLACED') return res.status(400).json({ error: 'Không thể sửa bảo lãnh đã Đã thay thế.' });
        if (g.status === 'INACTIVE') return res.status(400).json({ error: 'Không thể sửa bảo lãnh đã Hết hiệu lực.' });
        if (g.status === 'OBLIGATION_END') return res.status(400).json({ error: 'Không thể sửa bảo lãnh đã Chấm dứt nghĩa vụ bảo lãnh.' });

        let companyId, deptName;
        if (g.contract_id) {
            const [[c]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [g.contract_id]);
            if (!c) return res.status(400).json({ error: 'Hợp đồng gắn bảo lãnh không tồn tại.' });
            companyId = c.company_id; deptName = c.dept_name;
        } else {
            const [[a]] = await pool.query('SELECT * FROM ctr_addendums WHERE id = ?', [g.addendum_id]);
            if (!a) return res.status(400).json({ error: 'Phụ lục gắn bảo lãnh không tồn tại.' });
            const [[c]] = await pool.query('SELECT * FROM ctr_contracts WHERE id = ?', [a.contract_id]);
            if (!c) return res.status(400).json({ error: 'Hợp đồng gốc không tồn tại.' });
            companyId = c.company_id; deptName = c.dept_name;
        }
        if (!canCreateContractFor(req.user.perms, companyId, deptName)) {
            return res.status(403).json({ error: 'Bạn không có quyền sửa bảo lãnh thuộc Công ty/Phòng này.' });
        }

        const name = String((req.body && req.body.name) || '').trim();
        const issuer = String((req.body && req.body.issuer) || '').trim();
        const originalCode = String((req.body && req.body.originalCode) || '').trim();
        const value = (req.body && req.body.value !== undefined && req.body.value !== '') ? Number(req.body.value) : null;
        const note = String((req.body && req.body.note) || '').trim();
        const hasTerm = !!(req.body && req.body.hasTerm);
        const effectiveDate = (req.body && req.body.effectiveDate) ? req.body.effectiveDate : null;
        const expiryDate = (hasTerm && req.body.expiryDate) ? req.body.expiryDate : null;
        const relatedDepts = sanitizeRelatedDepts(req.body && req.body.relatedDepts);
        if (!name) return res.status(400).json({ error: 'Vui lòng nhập tên bảo lãnh.' });
        if (!effectiveDate) return res.status(400).json({ error: 'Vui lòng nhập Ngày hiệu lực.' });
        if (hasTerm && !expiryDate) return res.status(400).json({ error: 'Bảo lãnh có thời hạn phải nhập Ngày hết hạn.' });
        const issuerErr = await validateCatalogValue('ctr_issuers', issuer, 'Đơn vị phát hành');
        if (issuerErr) return res.status(400).json({ error: issuerErr });

        const newValues = { name, issuer: issuer || null, original_code: originalCode || null, value, note: note || null, has_term: hasTerm ? 1 : 0, effective_date: effectiveDate, expiry_date: expiryDate, related_depts: JSON.stringify(relatedDepts) };
        const fieldDefs = [
            { key: 'name', label: 'Tên bảo lãnh' },
            { key: 'issuer', label: 'Đơn vị phát hành' },
            { key: 'original_code', label: 'Mã bảo lãnh phát hành gốc' },
            { key: 'value', label: 'Giá trị', format: money },
            { key: 'has_term', label: 'Loại thời hạn', format: v => (v === 1 || v === true) ? 'Có thời hạn' : 'Không thời hạn' },
            { key: 'effective_date', label: 'Ngày hiệu lực', format: dateVN },
            { key: 'expiry_date', label: 'Ngày hết hạn', format: dateVN },
            { key: 'note', label: 'Ghi chú' },
            { key: 'related_depts', label: 'Đơn vị liên quan' }
        ];
        const changedCount = await recordContractChanges('GUARANTEE', g.id, g, newValues, fieldDefs, req.user.username);
        const resetToPending = changedCount > 0 && g.status !== 'PENDING';
        await pool.query(
            `UPDATE ctr_guarantees SET name = ?, issuer = ?, original_code = ?, value = ?, note = ?, has_term = ?, effective_date = ?, expiry_date = ?, related_depts = ?${resetToPending ? ", status = 'PENDING', approved_by = NULL, approved_at = NULL, reject_reason = NULL" : ''} WHERE id = ?`,
            [name, issuer || null, originalCode || null, value, note || null, hasTerm ? 1 : 0, effectiveDate, expiryDate, JSON.stringify(relatedDepts), g.id]
        );
        await writeAuditLog({ module: 'CONTRACT', actionType: 'EDIT_GUARANTEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: g.code, description: `Sửa bảo lãnh phát hành [${g.code}]${changedCount ? ` (${changedCount} trường thay đổi${resetToPending ? ', chuyển về Chờ duyệt' : ''})` : ' (không có thay đổi)'}.` });
        res.json({ success: true, changedCount, resetToPending });
    } catch (err) {
        console.error('❌ Lỗi sửa bảo lãnh phát hành:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.get('/api/contracts/history/:recordType/:recordId', requireAuth, requireContractViewOrAdmin, async (req, res) => {
    try {
        const recordType = String(req.params.recordType || '').toUpperCase();
        if (!['CONTRACT', 'ADDENDUM', 'GUARANTEE'].includes(recordType)) return res.status(400).json({ error: 'Loại bản ghi không hợp lệ.' });
        const [rows] = await pool.query(
            'SELECT field_label, old_value, new_value, changed_by, changed_at FROM ctr_change_history WHERE record_type = ? AND record_id = ? ORDER BY id DESC',
            [recordType, Number(req.params.recordId)]
        );
        res.json({ history: rows.map(r => ({ fieldLabel: r.field_label, oldValue: r.old_value, newValue: r.new_value, changedBy: r.changed_by, changedAt: r.changed_at })) });
    } catch (err) {
        console.error('❌ Lỗi tải lịch sử thay đổi:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

app.post('/api/contracts/guarantees/:id/approve', requireAuth, requireContractApproveOrSelfOrAdmin, async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [[g]] = await conn.query('SELECT * FROM ctr_guarantees WHERE id = ? FOR UPDATE', [req.params.id]);
        if (!g) { await conn.rollback(); return res.status(404).json({ error: 'Không tìm thấy bảo lãnh.' }); }
        if (g.status !== 'PENDING') { await conn.rollback(); return res.status(400).json({ error: 'Bảo lãnh không ở trạng thái chờ duyệt.' }); }
        if (g.created_by === req.user.username) {
            if (!req.user.perms.contractSelfApprove) { await conn.rollback(); return res.status(403).json({ error: 'Không thể tự duyệt bảo lãnh chính mình tạo — cần quyền "Tự phê duyệt" (contractSelfApprove).' }); }
        } else if (!req.user.perms.admin && !req.user.perms.contractManager && !req.user.perms.contractApprover) {
            await conn.rollback();
            return res.status(403).json({ error: 'Yêu cầu quyền Duyệt hợp đồng & bảo lãnh.' });
        }
        const now = new Date().toLocaleString('vi-VN');
        await conn.query(`UPDATE ctr_guarantees SET status = 'APPROVED', approved_by = ?, approved_at = ?, reject_reason = NULL WHERE id = ?`, [req.user.username, now, g.id]);
        // Bảo lãnh thay thế được duyệt → bảo lãnh CŨ tự động chuyển sang
        // REPLACED (chỉ khi nó vẫn đang APPROVED — đã bị người khác thu hồi/từ
        // chối thì giữ nguyên trạng thái đó, không ghi đè).
        if (g.replaces_guarantee_id) {
            await conn.query(`UPDATE ctr_guarantees SET status = 'REPLACED' WHERE id = ? AND status = 'APPROVED'`, [g.replaces_guarantee_id]);
        }
        await conn.commit();
        await writeAuditLog({ module: 'CONTRACT', actionType: 'APPROVE_GUARANTEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: g.code, description: `Duyệt bảo lãnh phát hành [${g.code}]${g.replaces_guarantee_id ? ' (tự động chuyển bảo lãnh cũ sang trạng thái Đã thay thế)' : ''}.` });
        res.json({ success: true });
    } catch (err) {
        await conn.rollback();
        console.error('❌ Lỗi duyệt bảo lãnh phát hành:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        conn.release();
    }
});
app.post('/api/contracts/guarantees/:id/reject', requireAuth, requireContractApproveOrSelfOrAdmin, async (req, res) => {
    try {
        const reason = String((req.body && req.body.reason) || '').trim();
        const [[g]] = await pool.query('SELECT * FROM ctr_guarantees WHERE id = ?', [req.params.id]);
        if (!g) return res.status(404).json({ error: 'Không tìm thấy bảo lãnh.' });
        if (g.status !== 'PENDING') return res.status(400).json({ error: 'Bảo lãnh không ở trạng thái chờ duyệt.' });
        if (g.created_by === req.user.username) {
            if (!req.user.perms.contractSelfApprove) return res.status(403).json({ error: 'Không thể tự xử lý bảo lãnh chính mình tạo — cần quyền "Tự phê duyệt" (contractSelfApprove).' });
        } else if (!req.user.perms.admin && !req.user.perms.contractManager && !req.user.perms.contractApprover) {
            return res.status(403).json({ error: 'Yêu cầu quyền Duyệt hợp đồng & bảo lãnh.' });
        }
        const now = new Date().toLocaleString('vi-VN');
        await pool.query(`UPDATE ctr_guarantees SET status = 'REJECTED', approved_by = ?, approved_at = ?, reject_reason = ? WHERE id = ?`, [req.user.username, now, reason || null, g.id]);
        await writeAuditLog({ module: 'CONTRACT', actionType: 'REJECT_GUARANTEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: g.code, description: `Từ chối bảo lãnh phát hành [${g.code}]${reason ? `: ${reason}` : ''}.` });
        res.json({ success: true });
    } catch (err) {
        console.error('❌ Lỗi từ chối bảo lãnh phát hành:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// --- Đính kèm multi-upload dùng chung CONTRACT/ADDENDUM/GUARANTEE — tái
// dùng đúng middleware `upload` (multer memoryStorage) đã khai báo cho
// /api/docs/upload. attachmentGroup=PROPOSAL ("Tờ trình đính kèm") chỉ áp
// dụng CONTRACT/ADDENDUM.
const CTR_RECORD_TABLES = { CONTRACT: 'ctr_contracts', ADDENDUM: 'ctr_addendums', GUARANTEE: 'ctr_guarantees' };
app.post('/api/contracts/attachments', requireAuth, requireContractCreateOrAdmin, uploadLimiter, (req, res, next) => {
    upload.array('files', 50)(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `Kích thước file vượt quá giới hạn cho phép (${MAX_PDF_SIZE_MB}MB).` });
            console.error('❌ Lỗi Multer khi tải đính kèm Hợp đồng/Bảo lãnh:', err.message);
            return res.status(400).json({ error: 'Lỗi khi tải file lên, vui lòng kiểm tra lại file và thử lại.' });
        }
        next();
    });
}, async (req, res) => {
    try {
        const files = req.files || [];
        if (files.length === 0) return res.status(400).json({ error: 'Chưa chọn file nào để tải lên.' });
        const recordType = String((req.body && req.body.recordType) || '').toUpperCase();
        const recordId = Number(req.body && req.body.recordId);
        const attachmentGroup = (req.body && req.body.attachmentGroup === 'PROPOSAL') ? 'PROPOSAL' : 'MAIN';
        const table = CTR_RECORD_TABLES[recordType];
        if (!table || !recordId) return res.status(400).json({ error: 'Thiếu thông tin văn bản để đính kèm.' });
        if (attachmentGroup === 'PROPOSAL' && recordType === 'GUARANTEE') return res.status(400).json({ error: '"Tờ trình đính kèm" chỉ áp dụng cho Hợp đồng/Phụ lục.' });
        const [[record]] = await pool.query(`SELECT id FROM ${table} WHERE id = ?`, [recordId]);
        if (!record) return res.status(404).json({ error: 'Không tìm thấy văn bản để đính kèm.' });

        // Kiểm tra đuôi file được phép + magic bytes TRƯỚC khi ghi file nào ra
        // đĩa (validate hết cả lượt rồi mới ghi, tránh lưu dở dang file không
        // hợp lệ nằm giữa các file hợp lệ trong cùng 1 lượt upload nhiều file).
        const contractAllowedExt = await getUploadAllowedExt('contractUploadConfig', []);
        for (const file of files) {
            const extError = validateUploadExtAndMagicBytes(file.originalname, file.buffer, contractAllowedExt);
            if (extError) return res.status(400).json({ error: `File "${file.originalname}": ${extError}` });
        }

        const subDir = 'contracts';
        fs.mkdirSync(path.join(UPLOAD_DIR, subDir), { recursive: true });
        const now = new Date().toLocaleString('vi-VN');
        const saved = [];
        for (const file of files) {
            const safeExt = path.extname(file.originalname).slice(0, 10).replace(/[^a-zA-Z0-9.]/g, '');
            const storedName = `${subDir}/${Date.now()}_${crypto.randomBytes(8).toString('hex')}${safeExt}`;
            fs.writeFileSync(path.join(UPLOAD_DIR, storedName), file.buffer);
            const [result] = await pool.query(
                'INSERT INTO ctr_attachments (record_type, record_id, attachment_group, file_path, file_name, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [recordType, recordId, attachmentGroup, storedName, file.originalname, req.user.username, now]
            );
            saved.push(mapCtrAttachment({ id: result.insertId, record_type: recordType, record_id: recordId, attachment_group: attachmentGroup, file_name: file.originalname, uploaded_by: req.user.username, uploaded_at: now }));
        }
        await writeAuditLog({ module: 'CONTRACT', actionType: 'UPLOAD_ATTACHMENT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: `${recordType} #${recordId}`, description: `Đính kèm ${saved.length} file (${attachmentGroup === 'PROPOSAL' ? 'Tờ trình đính kèm' : 'Đính kèm'}) vào ${recordType} #${recordId}.` });
        res.json({ success: true, attachments: saved });
    } catch (err) {
        console.error('❌ Lỗi tải đính kèm Hợp đồng/Bảo lãnh:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
// (Phản hồi người dùng) Không còn cho xóa trực tiếp 1 file đính kèm nữa —
// trước đây chỉ khóa khi hồ sơ rời PENDING và Admin vẫn được bỏ qua, nay khóa
// với TẤT CẢ (kể cả Admin) ở MỌI trạng thái. Cần thay file thì tạo Phụ lục/
// Bảo lãnh "⇄ Thay thế" (giữ nguyên bản cũ để tham chiếu — xem openAddendumModal/
// openGuaranteeModal mode 'replace'); Admin vẫn xóa được cả bản ghi (cascade) nếu
// thật sự cần dọn hẳn. Giữ lại route (thay vì gỡ bỏ) để trả lỗi rõ ràng cho
// client cũ/gọi thẳng API thay vì 404 khó hiểu.
app.delete('/api/contracts/attachments/:id', requireAuth, async (req, res) => {
    try {
        const [[att]] = await pool.query('SELECT * FROM ctr_attachments WHERE id = ?', [req.params.id]);
        if (!att) return res.status(404).json({ error: 'Không tìm thấy file đính kèm.' });
        return res.status(403).json({ error: 'Không thể xóa trực tiếp file đính kèm — vui lòng tạo Phụ lục/Bảo lãnh "⇄ Thay thế" nếu cần thay nội dung, bản cũ sẽ được giữ lại để tham chiếu.' });
    } catch (err) {
        console.error('❌ Lỗi xóa đính kèm:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.get('/api/contracts/attachments/:id/view', requireAuth, requireContractViewOrAdmin, async (req, res) => {
    try {
        const [[att]] = await pool.query('SELECT * FROM ctr_attachments WHERE id = ?', [req.params.id]);
        if (!att) return res.status(404).json({ error: 'Không tìm thấy file.' });
        if (!await userCanViewContractRecord(req.user, att.record_type, att.record_id)) {
            return res.status(403).json({ error: 'Bạn không có quyền xem file đính kèm này.' });
        }
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(att.file_name)}"`);
        res.sendFile(path.join(UPLOAD_DIR, att.file_path));
    } catch (err) {
        console.error('❌ Lỗi xem file đính kèm:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});
app.get('/api/contracts/attachments/:id/download', requireAuth, requireContractDownloadOrAdmin, async (req, res) => {
    try {
        const [[att]] = await pool.query('SELECT * FROM ctr_attachments WHERE id = ?', [req.params.id]);
        if (!att) return res.status(404).json({ error: 'Không tìm thấy file.' });
        if (!await userCanViewContractRecord(req.user, att.record_type, att.record_id)) {
            return res.status(403).json({ error: 'Bạn không có quyền tải file đính kèm này.' });
        }
        res.download(path.join(UPLOAD_DIR, att.file_path), att.file_name);
    } catch (err) {
        console.error('❌ Lỗi tải file đính kèm:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    }
});

// ============================================================
// XÓA VĨNH VIỄN Hợp đồng/Phụ lục/Bảo lãnh — CHỈ Admin (không phải
// contractManager) được xóa, dùng để hỗ trợ người dùng khi họ lỡ tạo
// nhầm/cần dọn dữ liệu, không khôi phục lại được (không làm Thùng rác
// riêng cho module này — xóa cuốn chiếu toàn bộ con cháu + file đính kèm
// liên quan trong 1 giao dịch). Không có ràng buộc FOREIGN KEY ở schema.sql
// (giống các bảng khác trong toàn hệ thống) nên phải tự dọn đúng thứ tự:
// ctr_attachments -> ctr_guarantees (con trước cha) -> ctr_addendums ->
// ctr_contracts, và tự gỡ tham chiếu "thay thế" treo (replaces_guarantee_id)
// trỏ tới bản ghi sắp xóa từ các bảo lãnh KHÔNG bị xóa cùng lúc.
// ============================================================

// Mở rộng 1 danh sách id Bảo lãnh gốc thành chính nó + mọi bảo lãnh con cháu
// (đệ quy theo parent_guarantee_id), dùng conn đang trong transaction.
async function collectGuaranteeDescendants(conn, rootIds) {
    const all = new Set(rootIds);
    let frontier = rootIds.slice();
    while (frontier.length) {
        const placeholders = frontier.map(() => '?').join(',');
        const [children] = await conn.query(`SELECT id FROM ctr_guarantees WHERE parent_guarantee_id IN (${placeholders})`, frontier);
        const newIds = children.map(c => c.id).filter(id => !all.has(id));
        newIds.forEach(id => all.add(id));
        frontier = newIds;
    }
    return Array.from(all);
}
// Lấy danh sách file đính kèm của 1 record_type + danh sách record_id (dùng
// conn đang trong transaction) — trả về để xóa file trên đĩa SAU KHI commit
// thành công (tránh xóa file vật lý rồi lại phải rollback).
async function collectAttachmentFiles(conn, recordType, recordIds) {
    if (!recordIds.length) return [];
    const placeholders = recordIds.map(() => '?').join(',');
    const [rows] = await conn.query(`SELECT file_path FROM ctr_attachments WHERE record_type = ? AND record_id IN (${placeholders})`, [recordType, ...recordIds]);
    await conn.query(`DELETE FROM ctr_attachments WHERE record_type = ? AND record_id IN (${placeholders})`, [recordType, ...recordIds]);
    return rows.map(r => r.file_path);
}
function unlinkContractFiles(filePaths) {
    filePaths.forEach(p => fs.unlink(path.join(UPLOAD_DIR, p), () => {}));
}
async function deleteGuaranteeSet(conn, guaranteeIds) {
    if (!guaranteeIds.length) return [];
    const files = await collectAttachmentFiles(conn, 'GUARANTEE', guaranteeIds);
    const placeholders = guaranteeIds.map(() => '?').join(',');
    await conn.query(`UPDATE ctr_guarantees SET replaces_guarantee_id = NULL WHERE replaces_guarantee_id IN (${placeholders})`, guaranteeIds);
    await conn.query(`DELETE FROM ctr_guarantees WHERE id IN (${placeholders})`, guaranteeIds);
    return files;
}

app.delete('/api/contracts/contracts/:id', requireAuth, async (req, res) => {
    if (!req.user.perms || !req.user.perms.admin) return res.status(403).json({ error: 'Chỉ Admin được xóa Hợp đồng.' });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [[contract]] = await conn.query('SELECT * FROM ctr_contracts WHERE id = ? FOR UPDATE', [req.params.id]);
        if (!contract) { await conn.rollback(); return res.status(404).json({ error: 'Không tìm thấy hợp đồng.' }); }
        const [addendumRows] = await conn.query('SELECT id FROM ctr_addendums WHERE contract_id = ?', [contract.id]);
        const addendumIds = addendumRows.map(a => a.id);
        const guaranteePlaceholders = addendumIds.map(() => '?').join(',');
        const [rootGuarantees] = await conn.query(
            `SELECT id FROM ctr_guarantees WHERE contract_id = ?${addendumIds.length ? ` OR addendum_id IN (${guaranteePlaceholders})` : ''}`,
            addendumIds.length ? [contract.id, ...addendumIds] : [contract.id]
        );
        const allGuaranteeIds = await collectGuaranteeDescendants(conn, rootGuarantees.map(g => g.id));

        let files = [];
        files = files.concat(await deleteGuaranteeSet(conn, allGuaranteeIds));
        files = files.concat(await collectAttachmentFiles(conn, 'ADDENDUM', addendumIds));
        if (addendumIds.length) {
            // Gỡ tham chiếu "⇄ Thay thế" (replaces_addendum_id) treo tới các
            // phụ lục sắp xóa — giống hệt deleteGuaranteeSet() xử lý với
            // replaces_guarantee_id.
            await conn.query(`UPDATE ctr_addendums SET replaces_addendum_id = NULL WHERE replaces_addendum_id IN (${addendumIds.map(() => '?').join(',')})`, addendumIds);
            await conn.query(`DELETE FROM ctr_addendums WHERE id IN (${addendumIds.map(() => '?').join(',')})`, addendumIds);
        }
        files = files.concat(await collectAttachmentFiles(conn, 'CONTRACT', [contract.id]));
        await conn.query('DELETE FROM ctr_contracts WHERE id = ?', [contract.id]);

        await conn.commit();
        unlinkContractFiles(files);
        await writeAuditLog({ module: 'CONTRACT', actionType: 'DELETE_CONTRACT', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: contract.code, description: `Xóa vĩnh viễn hợp đồng [${contract.code}]: ${contract.name} (kèm ${addendumIds.length} phụ lục, ${allGuaranteeIds.length} bảo lãnh).` });
        res.json({ success: true });
    } catch (err) {
        await conn.rollback();
        console.error('❌ Lỗi xóa hợp đồng:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        conn.release();
    }
});

app.delete('/api/contracts/addendums/:id', requireAuth, async (req, res) => {
    if (!req.user.perms || !req.user.perms.admin) return res.status(403).json({ error: 'Chỉ Admin được xóa Phụ lục.' });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [[addendum]] = await conn.query('SELECT * FROM ctr_addendums WHERE id = ? FOR UPDATE', [req.params.id]);
        if (!addendum) { await conn.rollback(); return res.status(404).json({ error: 'Không tìm thấy phụ lục.' }); }
        const [rootGuarantees] = await conn.query('SELECT id FROM ctr_guarantees WHERE addendum_id = ?', [addendum.id]);
        const allGuaranteeIds = await collectGuaranteeDescendants(conn, rootGuarantees.map(g => g.id));

        let files = await deleteGuaranteeSet(conn, allGuaranteeIds);
        files = files.concat(await collectAttachmentFiles(conn, 'ADDENDUM', [addendum.id]));
        await conn.query('UPDATE ctr_addendums SET replaces_addendum_id = NULL WHERE replaces_addendum_id = ?', [addendum.id]);
        await conn.query('DELETE FROM ctr_addendums WHERE id = ?', [addendum.id]);

        await conn.commit();
        unlinkContractFiles(files);
        await writeAuditLog({ module: 'CONTRACT', actionType: 'DELETE_ADDENDUM', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: addendum.code, description: `Xóa vĩnh viễn phụ lục [${addendum.code}]: ${addendum.name} (kèm ${allGuaranteeIds.length} bảo lãnh).` });
        res.json({ success: true });
    } catch (err) {
        await conn.rollback();
        console.error('❌ Lỗi xóa phụ lục:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        conn.release();
    }
});

app.delete('/api/contracts/guarantees/:id', requireAuth, async (req, res) => {
    if (!req.user.perms || !req.user.perms.admin) return res.status(403).json({ error: 'Chỉ Admin được xóa Bảo lãnh phát hành.' });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [[guarantee]] = await conn.query('SELECT * FROM ctr_guarantees WHERE id = ? FOR UPDATE', [req.params.id]);
        if (!guarantee) { await conn.rollback(); return res.status(404).json({ error: 'Không tìm thấy bảo lãnh.' }); }
        const allGuaranteeIds = await collectGuaranteeDescendants(conn, [guarantee.id]);
        const files = await deleteGuaranteeSet(conn, allGuaranteeIds);

        await conn.commit();
        unlinkContractFiles(files);
        await writeAuditLog({ module: 'CONTRACT', actionType: 'DELETE_GUARANTEE', status: 'SUCCESS', username: req.user.username, fullName: req.user.name, ip: req.ip, targetObject: guarantee.code, description: `Xóa vĩnh viễn bảo lãnh [${guarantee.code}]: ${guarantee.name}${allGuaranteeIds.length > 1 ? ` (kèm ${allGuaranteeIds.length - 1} bảo lãnh con)` : ''}.` });
        res.json({ success: true });
    } catch (err) {
        await conn.rollback();
        console.error('❌ Lỗi xóa bảo lãnh:', err.message);
        res.status(500).json({ error: 'Đã xảy ra lỗi hệ thống, vui lòng thử lại sau.' });
    } finally {
        conn.release();
    }
});

// (L5 - whole-app) Trước đây không có middleware xử lý lỗi tập trung — bất
// kỳ lỗi nào ném RA NGOÀI khối try/catch của từng route (VD: JSON body gửi
// lên bị lỗi cú pháp, express.json() tự ném lỗi TRƯỚC khi vào route handler)
// sẽ rơi xuống trình xử lý lỗi mặc định của Express, trả về HTML thay vì
// JSON nhất quán như toàn bộ API còn lại, và có thể lộ stack trace nếu biến
// môi trường NODE_ENV lỡ không đúng "production". Đặt SAU cùng mọi route.
app.use((err, req, res, next) => {
    console.error('❌ Lỗi không được xử lý ở route:', err && err.message);
    if (res.headersSent) return next(err);
    const status = (err && err.status >= 400 && err.status < 600) ? err.status : 400;
    res.status(status).json({ error: 'Yêu cầu không hợp lệ hoặc đã xảy ra lỗi hệ thống.' });
});

const PORT = process.env.PORT || 3000;
if (isClusterMode && cluster.isPrimary) {
    // Tiến trình chính khi chạy cluster: không phục vụ HTTP (các worker đã
    // lắng nghe chung 1 cổng qua cơ chế chia tải có sẵn của module cluster)
    // — chỉ giám sát/hồi sinh worker và chạy tác vụ định kỳ.
    console.log(`🧵 Tiến trình chính (PID ${process.pid}) không phục vụ HTTP trực tiếp — chỉ giám sát worker + chạy tác vụ định kỳ.`);
} else {
    app.listen(PORT, () => {
        const workerTag = cluster.isWorker ? ` (worker #${cluster.worker.id}, PID ${process.pid})` : ` (PID ${process.pid})`;
        console.log(`🚀 Máy chủ DMS Production đang chạy tại cổng http://localhost:${PORT}${workerTag}`);
        // Ghi log 1 lần lúc khởi động để chẩn đoán nhanh lỗi WebAuthn
        // "Unexpected registration/authentication response origin" — lỗi này
        // luôn do expectedOrigin server tính ra KHÔNG khớp CHÍNH XÁC (từng ký
        // tự) với origin trình duyệt thật sự gửi lên. Nếu 2 biến dưới đây in
        // ra "(chưa cấu hình — tự suy ra từ Host header của mỗi request)",
        // server đang dựa vào req.protocol/req.get('host') — dễ sai nếu chạy
        // sau reverse proxy mà chưa TRUST_PROXY=true (req.protocol sẽ là
        // "http" dù người dùng truy cập "https", vì hop nội bộ Nginx→Node
        // luôn là HTTP thường). Đặt cứng 2 biến này trong .env rồi RESTART lại
        // tiến trình (biến môi trường chỉ được đọc 1 LẦN lúc khởi động, sửa
        // .env không có tác dụng cho tới khi khởi động lại) là cách khắc phục
        // chắc chắn nhất, không phụ thuộc cấu hình proxy.
        console.log(`   🔑 WebAuthn RP ID: ${process.env.WEBAUTHN_RP_ID || '(chưa cấu hình — tự suy ra từ Host header của mỗi request)'}`);
        console.log(`   🔑 WebAuthn Origin: ${process.env.WEBAUTHN_ORIGIN || '(chưa cấu hình — tự suy ra từ protocol/Host header của mỗi request, dễ sai sau reverse proxy)'}`);
        console.log(`   ⏱️  Thời gian phiên đăng nhập: ${SESSION_TIMEOUT_MINUTES} phút${process.env.SESSION_TIMEOUT_MINUTES ? '' : ' (mặc định — đặt SESSION_TIMEOUT_MINUTES trong .env để đổi)'}`);
    });
}
