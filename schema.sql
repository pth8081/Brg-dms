CREATE DATABASE IF NOT EXISTS dms_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE dms_db;

-- Thủ tục dùng nội bộ cho việc nâng cấp CSDL: "CREATE INDEX IF NOT EXISTS"
-- là cú pháp RIÊNG của MariaDB — MySQL chuẩn (kể cả bản mới nhất) KHÔNG hỗ
-- trợ, sẽ báo lỗi cú pháp (ERROR 1064) nếu dùng trực tiếp. Thủ tục này tự
-- kiểm tra qua information_schema trước khi tạo, chạy được trên CẢ MySQL
-- lẫn MariaDB, mọi phiên bản. Được xóa lại ở cuối file sau khi dùng xong.
DELIMITER $$
DROP PROCEDURE IF EXISTS create_index_if_not_exists$$
CREATE PROCEDURE create_index_if_not_exists(
    IN p_table_name VARCHAR(64),
    IN p_index_name VARCHAR(64),
    IN p_columns VARCHAR(255)
)
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table_name AND INDEX_NAME = p_index_name
    ) THEN
        SET @create_idx_sql = CONCAT('CREATE INDEX ', p_index_name, ' ON ', p_table_name, ' (', p_columns, ')');
        PREPARE stmt_create_idx FROM @create_idx_sql;
        EXECUTE stmt_create_idx;
        DEALLOCATE PREPARE stmt_create_idx;
    END IF;
END$$
DELIMITER ;

-- Tương tự create_index_if_not_exists nhưng tạo UNIQUE INDEX — dùng để chặn
-- trùng lặp ở tầng CSDL (VD mã tài liệu trùng do 2 request ghi đồng thời),
-- không chỉ dựa vào kiểm tra ở tầng ứng dụng (vốn không atomic).
DELIMITER $$
DROP PROCEDURE IF EXISTS create_unique_index_if_not_exists$$
CREATE PROCEDURE create_unique_index_if_not_exists(
    IN p_table_name VARCHAR(64),
    IN p_index_name VARCHAR(64),
    IN p_columns VARCHAR(255)
)
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table_name AND INDEX_NAME = p_index_name
    ) THEN
        SET @create_uidx_sql = CONCAT('CREATE UNIQUE INDEX ', p_index_name, ' ON ', p_table_name, ' (', p_columns, ')');
        PREPARE stmt_create_uidx FROM @create_uidx_sql;
        EXECUTE stmt_create_uidx;
        DEALLOCATE PREPARE stmt_create_uidx;
    END IF;
END$$
DELIMITER ;

-- "ADD COLUMN IF NOT EXISTS" cũng là cú pháp RIÊNG của MariaDB — MySQL chuẩn
-- (đã kiểm chứng thật trên MySQL 8.0.46) KHÔNG hỗ trợ, báo lỗi cú pháp giống
-- hệt CREATE INDEX ở trên. Thủ tục này thay thế, chạy được trên cả 2 hệ.
DELIMITER $$
DROP PROCEDURE IF EXISTS add_column_if_not_exists$$
CREATE PROCEDURE add_column_if_not_exists(
    IN p_table_name VARCHAR(64),
    IN p_column_name VARCHAR(64),
    IN p_column_def VARCHAR(255)
)
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table_name AND COLUMN_NAME = p_column_name
    ) THEN
        SET @add_col_sql = CONCAT('ALTER TABLE ', p_table_name, ' ADD COLUMN ', p_column_name, ' ', p_column_def);
        PREPARE stmt_add_col FROM @add_col_sql;
        EXECUTE stmt_add_col;
        DEALLOCATE PREPARE stmt_add_col;
    END IF;
END$$
DELIMITER ;

-- "DROP COLUMN IF EXISTS" cũng không được MySQL chuẩn hỗ trợ (chỉ MariaDB có) —
-- thủ tục này bổ trợ add_column_if_not_exists ở trên, dùng khi cần dọn cột cũ
-- sau khi đã di chuyển dữ liệu sang cấu trúc mới.
DELIMITER $$
DROP PROCEDURE IF EXISTS drop_column_if_exists$$
CREATE PROCEDURE drop_column_if_exists(
    IN p_table_name VARCHAR(64),
    IN p_column_name VARCHAR(64)
)
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table_name AND COLUMN_NAME = p_column_name
    ) THEN
        SET @drop_col_sql = CONCAT('ALTER TABLE ', p_table_name, ' DROP COLUMN ', p_column_name);
        PREPARE stmt_drop_col FROM @drop_col_sql;
        EXECUTE stmt_drop_col;
        DEALLOCATE PREPARE stmt_drop_col;
    END IF;
END$$
DELIMITER ;

-- 1. Bảng Phòng Ban
CREATE TABLE IF NOT EXISTS depts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    abbr VARCHAR(20) NOT NULL DEFAULT ''
);

-- 2. Bảng Phân Loại Tài Liệu
CREATE TABLE IF NOT EXISTS cats (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    abbr VARCHAR(20) NOT NULL DEFAULT ''
);

-- 3. Bảng Người Dùng & Phân Quyền
CREATE TABLE IF NOT EXISTS users (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(100) UNIQUE NOT NULL,
    pass VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255),
    phone VARCHAR(50),
    dept VARCHAR(255),
    perms JSON,
    active BOOLEAN NOT NULL DEFAULT TRUE
);

-- Khóa tạm tài khoản theo username sau nhiều lần đăng nhập sai liên tiếp —
-- bổ sung cho rate-limit theo IP (loginLimiter) vốn không chặn được kiểu tấn
-- công dò 1 tài khoản cụ thể từ nhiều IP khác nhau (botnet/proxy pool). Thêm
-- sau khi bảng đã tồn tại nên dùng add_column_if_not_exists để không lỗi
-- trên CSDL cũ.
CALL add_column_if_not_exists('users', 'failed_login_count', 'INT NOT NULL DEFAULT 0');
CALL add_column_if_not_exists('users', 'locked_until', 'VARCHAR(100) NULL DEFAULT NULL');

-- Phiên bản token: nhúng vào JWT lúc đăng nhập, đối chiếu lại ở mọi request
-- (requireAuth) — tăng lên khi đổi mật khẩu để các token cũ (đã bị đánh cắp
-- trước đó, hoặc phiên đăng nhập cũ trên thiết bị khác) lập tức mất hiệu lực
-- ngay cả khi chưa hết hạn 8h, thay vì chỉ dựa vào JWT tự hết hạn.
CALL add_column_if_not_exists('users', 'token_version', 'INT NOT NULL DEFAULT 1');

-- Xác thực hai yếu tố (2FA/TOTP, chuẩn RFC 6238, tương thích Google
-- Authenticator/Authy) — BẮT BUỘC với tài khoản có quyền Admin, không áp dụng
-- cho tài khoản thường. totp_secret chỉ được ghi vào DB SAU KHI xác minh
-- thành công mã đầu tiên lúc đăng ký (bí mật tạm thời trong lúc đăng ký nằm
-- trong JWT ngắn hạn dms_mfa, không lưu DB nếu bỏ dở) — xem
-- POST /api/auth/2fa/setup/verify. Do 2FA là bắt buộc và Admin không tự gỡ
-- được (chỉ Admin KHÁC gỡ hộ qua POST /api/users/:id/2fa/reset), không cần
-- cột "bắt buộc" riêng: cứ là Admin + chưa totp_enabled thì lần đăng nhập kế
-- tiếp sẽ bị bắt đăng ký ngay (xem nhánh mfaSetupRequired trong /api/auth/login).
CALL add_column_if_not_exists('users', 'totp_secret', 'VARCHAR(64) NULL DEFAULT NULL');
CALL add_column_if_not_exists('users', 'totp_enabled', 'TINYINT(1) NOT NULL DEFAULT 0');
CALL add_column_if_not_exists('users', 'totp_enrolled_at', 'VARCHAR(100) NULL DEFAULT NULL');

-- (F5) Bước thời gian TOTP (30s/bước) của mã 2FA ĐÃ CHẤP NHẬN gần nhất — chặn
-- dùng lại (replay) cùng 1 mã 6 số nhiều lần trong biên độ chấp nhận ±1 bước
-- (~90 giây, xem authenticator.options window:1). Không có cột này, ai xem
-- trộm được 1 mã hợp lệ (qua vai, camera...) có thể tự nhập lại nhiều lần
-- trong cửa sổ đó.
CALL add_column_if_not_exists('users', 'totp_last_used_step', 'BIGINT NULL DEFAULT NULL');

-- (F6) Đếm/khóa riêng cho bước xác thực mã 2FA — tách biệt với
-- failed_login_count/locked_until (dùng cho sai MẬT KHẨU). Trước đây xác thực
-- 2FA chỉ có giới hạn theo IP (loginLimiter, dùng chung cho cả bước mật khẩu),
-- nên 1 kẻ đã biết mật khẩu có thể dò mã 6 số bằng nhiều IP xoay vòng.
CALL add_column_if_not_exists('users', 'failed_2fa_count', 'INT NOT NULL DEFAULT 0');
CALL add_column_if_not_exists('users', 'totp_locked_until', 'VARCHAR(100) NULL DEFAULT NULL');

-- Nhóm quyền (Role) — 1 bộ quyền đặt tên (cùng cấu trúc JSON với cột users.perms),
-- gán cho nhiều user cùng lúc thay vì tick từng quyền lặp lại cho mỗi user. Khi
-- user có permission_group_id, quyền HIỆU LỰC của user đó luôn lấy từ nhóm (ghi
-- đè hoàn toàn cột perms riêng của user — không cộng dồn/merge, tránh rối khi 2
-- nguồn xung đột nhau) — xem resolveUserPerms() ở server.js, áp dụng NGAY (không
-- cần đăng nhập lại) vì mọi request đều tự tra cứu lại quyền hiện tại từ DB, y
-- hệt cơ chế requireAuth() sẵn có. User không gán nhóm dùng lại đúng cột perms
-- riêng như trước giờ (không bắt buộc phải có nhóm).
CREATE TABLE IF NOT EXISTS permission_groups (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    perms JSON,
    created_at VARCHAR(100)
);
CALL add_column_if_not_exists('users', 'permission_group_id', 'BIGINT NULL DEFAULT NULL');

-- Đăng nhập vân tay/Face ID (WebAuthn/passkey) — LỐI VÀO NHANH bổ sung, KHÔNG
-- thay thế mật khẩu (mật khẩu vẫn dùng được bình thường, ví dụ khi đổi thiết
-- bị mới hoặc quên sinh trắc học). Mỗi thiết bị đăng ký 1 dòng riêng (1 người
-- dùng có thể đăng ký nhiều thiết bị). credential_id là ID trình duyệt/hệ điều
-- hành tự sinh (base64url), public_key là khóa công khai COSE (base64url) —
-- không lưu bất kỳ dữ liệu sinh trắc học thật nào, đúng chuẩn WebAuthn.
CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(100) NOT NULL,
    credential_id VARCHAR(255) UNIQUE NOT NULL,
    public_key TEXT NOT NULL,
    counter BIGINT NOT NULL DEFAULT 0,
    device_label VARCHAR(255) NULL DEFAULT NULL,
    transports VARCHAR(255) NULL DEFAULT NULL,
    created_at VARCHAR(100) NOT NULL,
    last_used_at VARCHAR(100) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('webauthn_credentials', 'idx_webauthn_username', 'username');

-- 4. Bảng Tài Liệu
CREATE TABLE IF NOT EXISTS docs (
    id BIGINT PRIMARY KEY,
    code VARCHAR(100),
    title TEXT,
    ver VARCHAR(50),
    dept VARCHAR(255),
    cat VARCHAR(255),
    summary TEXT,
    file_name TEXT,
    file_type TEXT,
    file_data LONGTEXT,
    file_path VARCHAR(500) NULL DEFAULT NULL,
    created_by VARCHAR(255),
    creator_username VARCHAR(100),
    created_at VARCHAR(100),
    workflow_id VARCHAR(100),
    current_step_order INT,
    status VARCHAR(50),
    history JSON,
    doc_group_id BIGINT,
    version_no INT NOT NULL DEFAULT 1,
    deleted_at DATETIME NULL DEFAULT NULL,
    deleted_by VARCHAR(100) NULL DEFAULT NULL,
    -- "Phát hành" — bước RIÊNG sau khi Đã Duyệt, để phòng ban khác chỉ xem
    -- được khi tài liệu ĐƯỢC CHỦ ĐỘNG phát hành (không tự mở ngay khi duyệt
    -- xong). Xem thêm ensureSchemaMigrations() ở server.js (tự thêm cột này
    -- nếu CSDL cũ chưa chạy lại schema.sql).
    published TINYINT(1) NOT NULL DEFAULT 0,
    published_by VARCHAR(100) NULL DEFAULT NULL,
    published_at VARCHAR(100) NULL DEFAULT NULL
);
-- Chặn trùng mã tài liệu ở tầng CSDL: mã tự sinh (đếm-rồi-tăng, không atomic)
-- có thể trùng nếu 2 người upload gần như đồng thời cho cùng phòng ban+phân
-- loại — UNIQUE (code, version_no) vẫn cho phép NHIỀU phiên bản của CÙNG 1
-- tài liệu dùng chung 1 mã (version_no khác nhau), chỉ chặn 2 tài liệu KHÁC
-- NHAU (2 doc_group_id khác nhau) cùng nhận trùng mã ở version_no=1.
-- Lưu ý khi nâng cấp CSDL cũ: nếu ALTER này báo lỗi trùng lặp, nghĩa là CSDL
-- đã có sẵn dữ liệu trùng mã từ trước (đúng lỗi mà ràng buộc này ngăn chặn) —
-- cần dò và xử lý thủ công các dòng trùng trước khi chạy lại.
CALL create_unique_index_if_not_exists('docs', 'uq_docs_code_version', 'code, version_no');

-- Migrate cho CSDL đã tồn tại từ trước (không có sẵn các cột trên): thêm cột
-- nếu thiếu, rồi gán mỗi tài liệu cũ thành nhóm 1 phiên bản của chính nó.
-- PHẢI chạy trước CREATE INDEX bên dưới vì CSDL cũ chưa có cột doc_group_id.
CALL add_column_if_not_exists('depts', 'abbr', 'VARCHAR(20) NOT NULL DEFAULT \'\'');
CALL add_column_if_not_exists('cats', 'abbr', 'VARCHAR(20) NOT NULL DEFAULT \'\'');
CALL add_column_if_not_exists('docs', 'doc_group_id', 'BIGINT');
CALL add_column_if_not_exists('docs', 'version_no', 'INT NOT NULL DEFAULT 1');
CALL add_column_if_not_exists('users', 'active', 'BOOLEAN NOT NULL DEFAULT TRUE');
CALL add_column_if_not_exists('docs', 'deleted_at', 'DATETIME NULL DEFAULT NULL');
CALL add_column_if_not_exists('docs', 'deleted_by', 'VARCHAR(100) NULL DEFAULT NULL');
CALL add_column_if_not_exists('docs', 'file_path', 'VARCHAR(500) NULL DEFAULT NULL');
UPDATE docs SET doc_group_id = id WHERE doc_group_id IS NULL;

CALL create_index_if_not_exists('docs', 'idx_docs_group', 'doc_group_id');
CALL create_index_if_not_exists('docs', 'idx_docs_deleted_at', 'deleted_at');

-- 5. Bảng Quy Trình
CREATE TABLE IF NOT EXISTS workflows (
    id VARCHAR(100) PRIMARY KEY,
    name VARCHAR(255),
    steps JSON
);

-- 6. Bảng Cấu Hình Ứng Dụng (Gán quy trình phòng ban, Cấu hình Email SMTP)
CREATE TABLE IF NOT EXISTS app_configs (
    config_key VARCHAR(100) PRIMARY KEY,
    config_value JSON
);

-- (CONCURRENCY-01) Số phiên bản hiện tại của từng bảng "ghi đè toàn bộ theo
-- snapshot" (users/depts/cats/workflows/deptWorkflows/emailConfig/ldapConfig)
-- — client phải gửi kèm đúng version đã đọc lúc bootstrap khi đồng bộ, server
-- từ chối (409) nếu version đã bị người khác tăng lên trước đó, tránh 2 người
-- sửa gần như đồng thời ghi đè mất thay đổi của nhau một cách im lặng.
CREATE TABLE IF NOT EXISTS sync_versions (
    table_name VARCHAR(50) PRIMARY KEY,
    version BIGINT NOT NULL DEFAULT 1
);

-- 7. Bảng Log Hệ Thống
CREATE TABLE IF NOT EXISTS system_logs (
    id BIGINT PRIMARY KEY,
    timestamp VARCHAR(100),
    username VARCHAR(100),
    fullName VARCHAR(255),
    ipAddress VARCHAR(100),
    module VARCHAR(100),
    actionType VARCHAR(100),
    targetObject VARCHAR(255),
    description TEXT,
    status VARCHAR(50)
);

-- 8. Module Quản Lý Bản Quyền Phần Mềm — Giai đoạn 1 (nền tảng): Công ty, cây
-- Đơn vị tổ chức (N cấp, tự tham chiếu qua parent_id, KHÔNG cứng 4 cấp), Nhân
-- viên, Danh mục phần mềm. Độc lập hoàn toàn với depts/users của module Quản
-- lý Tài liệu (theo yêu cầu — nhân sự giữ bản quyền không nhất thiết có tài
-- khoản đăng nhập DMS).
CREATE TABLE IF NOT EXISTS lic_companies (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    code VARCHAR(20) NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE
);
-- Loại công ty — thuộc tính CỐ ĐỊNH của công ty (không phải chọn lại mỗi dòng
-- ngân sách), dùng để lọc/nhóm báo cáo Ngân sách theo BRGGROUP/Công ty thành
-- viên (CTTV)/Khác. Đặt ở đây (không phải trên từng dòng budget2_lines) để
-- chỉ cần sửa đúng 1 chỗ khi 1 công ty đổi loại, và tránh 1 công ty bị gán 2
-- loại khác nhau ở 2 dòng ngân sách khác nhau.
CALL add_column_if_not_exists('lic_companies', 'company_type', "ENUM('BRGGROUP','CTTV','KHAC') NOT NULL DEFAULT 'KHAC'");

CREATE TABLE IF NOT EXISTS lic_org_units (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    company_id BIGINT NOT NULL,
    parent_id BIGINT NULL DEFAULT NULL,
    name VARCHAR(255) NOT NULL,
    level_label VARCHAR(50) NOT NULL,
    sort_order INT NOT NULL DEFAULT 0
);
CALL create_index_if_not_exists('lic_org_units', 'idx_lic_org_units_company', 'company_id');
CALL create_index_if_not_exists('lic_org_units', 'idx_lic_org_units_parent', 'parent_id');

-- Liên kết TÙY CHỌN từ Phòng ban (depts, module Tài liệu/Người dùng) sang
-- đúng 1 Đơn vị tổ chức (lic_org_units, module Bản quyền/Ngân sách 2/CNTT) —
-- CHỈ để đối chiếu/báo cáo chính xác khi 2 tên gọi khác nhau (VD: depts.name
-- = "Phòng CNTT" nhưng lic_org_units.name = "Phòng DVCNTT"), KHÔNG gộp 2
-- danh mục làm 1 vì bản chất khác nhau (nhân sự trong lic_employees không
-- nhất thiết có tài khoản đăng nhập DMS, xem ghi chú ở CREATE TABLE
-- lic_companies phía trên). NULL nghĩa là chưa gán/không cần đối chiếu.
CALL add_column_if_not_exists('depts', 'org_unit_id', 'BIGINT NULL DEFAULT NULL');
CALL create_index_if_not_exists('depts', 'idx_depts_org_unit', 'org_unit_id');

CREATE TABLE IF NOT EXISTS lic_employees (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    org_unit_id BIGINT NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    title VARCHAR(255) NULL DEFAULT NULL,
    employee_code VARCHAR(50) NULL DEFAULT NULL,
    email VARCHAR(255) NULL DEFAULT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE
);
CALL create_index_if_not_exists('lic_employees', 'idx_lic_employees_org_unit', 'org_unit_id');
-- (L6 - License) employee_code được lọc trong mọi lần thêm/sửa nhân viên
-- (kiểm tra trùng mã trong công ty) và email được join với ad_accounts.email
-- ở báo cáo License (/api/reports/license) — thêm index tránh full scan khi
-- bảng nhân viên lớn dần.
CALL create_index_if_not_exists('lic_employees', 'idx_lic_employees_code', 'employee_code');
CALL create_index_if_not_exists('lic_employees', 'idx_lic_employees_email', 'email');

-- (F9) company_id "phi chuẩn hóa" (denormalized) từ lic_org_units.company_id
-- — trước đây chống trùng employee_code TRONG 1 công ty chỉ dựa vào 1 câu
-- SELECT kiểm tra trước khi INSERT (app.js/server.js), không có ràng buộc gì
-- ở CSDL, khác hẳn mọi ràng buộc chống trùng tương tự khác trong hệ thống
-- (pending_key, dedup_key...) vốn có cả UNIQUE constraint làm lớp chặn cuối
-- — 2 request thêm nhân viên gần như đồng thời có thể tạo 2 nhân viên trùng
-- mã trong cùng công ty. Cột này được app tự đồng bộ mỗi khi org_unit_id đổi
-- (thêm/sửa nhân viên) — KHÔNG dùng generated column vì MySQL không cho phép
-- generated column tham chiếu bảng khác qua JOIN.
CALL add_column_if_not_exists('lic_employees', 'company_id', 'BIGINT NULL DEFAULT NULL');
UPDATE lic_employees e JOIN lic_org_units u ON u.id = e.org_unit_id
    SET e.company_id = u.company_id WHERE e.company_id IS NULL;
-- (Chặn đồng bộ Email từ AD) Admin bật cờ này cho 1 nhân viên để tự nhập tay
-- Email và lần đồng bộ AD kế tiếp (ldapSyncAccounts(), server.js) sẽ KHÔNG
-- ghi đè nữa — trước đây hễ khớp Mã NV với 1 tài khoản AD là Email luôn bị
-- ghi đè theo AD, không có cách nào giữ giá trị nhập tay nếu email AD sai/cũ.
CALL add_column_if_not_exists('lic_employees', 'email_locked', 'TINYINT(1) NOT NULL DEFAULT 0');
-- UNIQUE trên (company_id, employee_code) — MySQL coi mỗi NULL là khác biệt
-- trong unique index nên không ảnh hưởng gì tới các nhân viên chưa có mã. Chỉ
-- tạo ràng buộc này nếu dữ liệu HIỆN TẠI chưa có xung đột — tránh làm gãy quá
-- trình nâng cấp CSDL nếu production lỡ đã có dữ liệu trùng mã (không phân
-- biệt hoa/thường, theo đúng collation của cột) từ trước khi có ràng buộc
-- này. Nếu bị bỏ qua, kiểm tra ở tầng ứng dụng (POST/PUT /api/license/employees)
-- vẫn là lớp chặn duy nhất cho tới khi dữ liệu trùng được rà soát/dọn thủ công.
DELIMITER $$
DROP PROCEDURE IF EXISTS add_unique_lic_employees_code_if_safe$$
CREATE PROCEDURE add_unique_lic_employees_code_if_safe()
BEGIN
    DECLARE dup_count INT DEFAULT 0;
    SELECT COUNT(*) INTO dup_count FROM (
        SELECT company_id, employee_code FROM lic_employees
        WHERE company_id IS NOT NULL AND employee_code IS NOT NULL AND employee_code <> ''
        GROUP BY company_id, employee_code
        HAVING COUNT(*) > 1
    ) dup;
    IF dup_count = 0 THEN
        CALL create_unique_index_if_not_exists('lic_employees', 'uq_lic_employees_company_code', 'company_id, employee_code');
    END IF;
END$$
DELIMITER ;
CALL add_unique_lic_employees_code_if_safe();
DROP PROCEDURE add_unique_lic_employees_code_if_safe;

-- (Nhân viên trực thuộc công ty, chưa/không chia đơn vị con) Phiên bản trước
-- xử lý trường hợp này bằng cách TỰ TẠO 1 đơn vị "ảo" tên cố định "Chưa phân
-- đơn vị" cho từng công ty rồi gán nhân viên vào đó (né phải đổi org_unit_id
-- thành NULLABLE) — nhưng đơn vị ảo này lại lẫn vào danh sách Đơn vị tổ chức
-- THẬT, gây rối mắt khi quản lý cây tổ chức. Nay đổi hẳn: cho phép
-- org_unit_id = NULL thật sự (hiển thị trống trên giao diện), và dọn sạch
-- các đơn vị ảo + gán lại nhân viên của chúng về NULL (company_id đã có sẵn
-- từ trước, không mất thông tin công ty).
--
-- QUAN TRỌNG: phải ALTER cột sang NULLABLE TRƯỚC UPDATE/DELETE dọn dẹp bên
-- dưới. Thứ tự cũ (UPDATE trước, ALTER sau) chạy êm trên CSDL production đã
-- nâng cấp dần theo từng bản (cột đã NULLABLE từ lần chạy trước), nhưng khi
-- import trọn schema.sql 1 lần (server mới/khôi phục từ bản dump cũ còn đơn
-- vị "Chưa phân đơn vị") thì cột vẫn đang NOT NULL lúc UPDATE chạy tới, làm
-- toàn bộ phần còn lại của file (mọi CREATE TABLE/ALTER phía sau, gồm cả
-- lic_software_catalog, budget2_lines, it_items...) không được thực thi do
-- mysql client dừng ngay khi gặp lỗi đầu tiên — gây lỗi 500 hàng loạt khắp
-- ứng dụng vì thiếu bảng/cột.
ALTER TABLE lic_employees MODIFY COLUMN org_unit_id BIGINT NULL DEFAULT NULL;
UPDATE lic_employees e
    JOIN lic_org_units u ON u.id = e.org_unit_id
    SET e.org_unit_id = NULL
    WHERE u.parent_id IS NULL AND u.name = 'Chưa phân đơn vị';
DELETE FROM lic_org_units WHERE parent_id IS NULL AND name = 'Chưa phân đơn vị';

CREATE TABLE IF NOT EXISTS lic_software_catalog (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    code VARCHAR(50) NOT NULL,
    default_duration_months INT NULL DEFAULT NULL,
    max_assignees INT NOT NULL DEFAULT 1,
    allow_cross_company_share TINYINT(1) NOT NULL DEFAULT 0,
    license_type VARCHAR(20) NOT NULL DEFAULT 'TERM'
);
-- Nâng cấp CSDL cũ: thêm cột thời hạn mặc định (tháng) cho từng phần mềm —
-- NULL nghĩa là chưa cấu hình, khi tạo hạng mục kỳ mua vẫn phải nhập tay
-- Ngày hết hạn như trước; có cấu hình thì tự tính = hôm nay + số tháng này.
CALL add_column_if_not_exists('lic_software_catalog', 'default_duration_months', 'INT NULL DEFAULT NULL');
-- Nâng cấp CSDL cũ: số người tối đa được phép gán chung 1 mã (mặc định 1 =
-- hành vi cũ, 1 mã chỉ 1 người); cờ cho phép dùng chung mã khác công ty; loại
-- license (PERPETUAL = vĩnh viễn, TERM = có thời hạn, MAINTENANCE = bảo trì).
CALL add_column_if_not_exists('lic_software_catalog', 'max_assignees', 'INT NOT NULL DEFAULT 1');
CALL add_column_if_not_exists('lic_software_catalog', 'allow_cross_company_share', 'TINYINT(1) NOT NULL DEFAULT 0');
CALL add_column_if_not_exists('lic_software_catalog', 'license_type', "VARCHAR(20) NOT NULL DEFAULT 'TERM'");

-- Phát hành license: MỖI LẦN phát hành cho 1 công ty + 1 phần mềm là 1 lần
-- "gia hạn" — số lượng nhập vào là TỔNG SỐ LƯỢNG MONG MUỐN hiện tại (không
-- phải số mã mới cộng dồn). Hệ thống tự tính chênh lệch so với số mã đang có
-- để CHỈ SINH THÊM đúng phần chênh (mã cũ đã gán người dùng giữ nguyên), rồi
-- CẬP NHẬT ngày hết hạn cho TOÀN BỘ mã cũ + mã mới của công ty+phần mềm đó về
-- ngày hết hạn của lần phát hành này. Mua ít hơn số đang có KHÔNG tự xóa/thu
-- hồi gì — Admin chủ động thu hồi tay ở tab Phân bổ (VD nhân sự đã nghỉ việc).
-- lic_license_batches giờ là LỊCH SỬ các lần phát hành (không còn là nơi lưu
-- ngày hết hạn áp dụng cho mã — ngày hết hạn nằm trực tiếp ở lic_license_codes
-- vì nó được cập nhật hàng loạt độc lập với lô đã sinh ra mã).
-- expiry_date cho phép NULL: phần mềm loại "Vĩnh viễn" (PERPETUAL) không có
-- ngày hết hạn.
CREATE TABLE IF NOT EXISTS lic_license_batches (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    company_id BIGINT NOT NULL,
    software_id BIGINT NOT NULL,
    total_quantity INT NOT NULL DEFAULT 0,
    codes_generated INT NOT NULL DEFAULT 0,
    issued_date DATE NOT NULL,
    expiry_date DATE NULL DEFAULT NULL,
    note VARCHAR(500) NULL DEFAULT NULL,
    created_at VARCHAR(100)
);
CALL create_index_if_not_exists('lic_license_batches', 'idx_lic_license_batches_company', 'company_id');
CALL create_index_if_not_exists('lic_license_batches', 'idx_lic_license_batches_software', 'software_id');
-- Nâng cấp CSDL cũ (bản trước dùng cột "quantity" là số mã sinh ra ngay từ đầu).
CALL add_column_if_not_exists('lic_license_batches', 'total_quantity', 'INT NOT NULL DEFAULT 0');
CALL add_column_if_not_exists('lic_license_batches', 'codes_generated', 'INT NOT NULL DEFAULT 0');
-- Nâng cấp CSDL cũ: nới lỏng expiry_date thành cho phép NULL (license Vĩnh
-- viễn không có ngày hết hạn) — MODIFY COLUMN là cú pháp chuẩn, chạy được
-- trên cả MySQL lẫn MariaDB, không cần thủ tục IF NOT EXISTS.
ALTER TABLE lic_license_batches MODIFY COLUMN expiry_date DATE NULL DEFAULT NULL;
-- Nếu CSDL cũ còn cột "quantity" (bản trước khi có Kỳ mua), chuyển toàn bộ
-- lịch sử phát hành cũ sang total_quantity/codes_generated (dùng SQL động vì
-- cài đặt mới hoàn toàn không có cột "quantity" nên không thể tham chiếu
-- thẳng trong câu UPDATE tĩnh — sẽ báo lỗi "unknown column" nếu không có cột).
SET @has_old_quantity_col = (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lic_license_batches' AND COLUMN_NAME = 'quantity'
);
SET @migrate_old_quantity_sql = IF(@has_old_quantity_col > 0,
    'UPDATE lic_license_batches SET total_quantity = quantity, codes_generated = quantity WHERE total_quantity = 0 AND quantity IS NOT NULL',
    'SELECT 1');
PREPARE stmt_migrate_quantity FROM @migrate_old_quantity_sql;
EXECUTE stmt_migrate_quantity;
DEALLOCATE PREPARE stmt_migrate_quantity;

-- Mã license lẻ: company_id/software_id/expiry_date lưu trực tiếp (không tra
-- qua batch) vì ngày hết hạn được cập nhật hàng loạt theo công ty+phần mềm ở
-- mỗi lần gia hạn, độc lập với lô nào đã sinh ra mã. batch_id chỉ để tra cứu
-- lịch sử mã này được sinh ra ở lần phát hành nào.
-- Việc gán người dùng cho mã KHÔNG còn là 1-1 (xem lic_license_code_assignments
-- bên dưới) — 1 mã có thể gán cho nhiều người (tối đa theo
-- lic_software_catalog.max_assignees) để hỗ trợ license dùng chung.
CREATE TABLE IF NOT EXISTS lic_license_codes (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    batch_id BIGINT NOT NULL,
    company_id BIGINT NOT NULL,
    software_id BIGINT NOT NULL,
    code VARCHAR(100) UNIQUE NOT NULL,
    expiry_date DATE NULL DEFAULT NULL
);
-- Nâng cấp CSDL cũ: thêm cột company_id/software_id/expiry_date TRƯỚC khi tạo
-- index dùng tới chúng (bản trước không có các cột này, lưu ngày hết hạn qua
-- batch) — PHẢI đứng trước CREATE INDEX idx_lic_license_codes_company_software
-- bên dưới, nếu không CSDL cũ sẽ báo lỗi "column doesn't exist" khi tạo index.
CALL add_column_if_not_exists('lic_license_codes', 'company_id', 'BIGINT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_license_codes', 'software_id', 'BIGINT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_license_codes', 'expiry_date', 'DATE NULL DEFAULT NULL');
ALTER TABLE lic_license_codes MODIFY COLUMN expiry_date DATE NULL DEFAULT NULL;
UPDATE lic_license_codes c JOIN lic_license_batches b ON b.id = c.batch_id
    SET c.company_id = b.company_id, c.software_id = b.software_id, c.expiry_date = b.expiry_date
    WHERE c.company_id IS NULL;
CALL create_index_if_not_exists('lic_license_codes', 'idx_lic_license_codes_batch', 'batch_id');
CALL create_index_if_not_exists('lic_license_codes', 'idx_lic_license_codes_company_software', 'company_id, software_id');

-- Bảng gán mã license cho nhân viên — nhiều-nhiều (thay cho cột đơn
-- assigned_employee_id của bản trước) để hỗ trợ 1 mã dùng chung cho nhiều
-- người (VD license theo gói nhiều chỗ ngồi). Số lượng người được gán tối đa
-- cho 1 mã do lic_software_catalog.max_assignees quyết định, kiểm tra ở server.
CREATE TABLE IF NOT EXISTS lic_license_code_assignments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    code_id BIGINT NOT NULL,
    employee_id BIGINT NOT NULL,
    assigned_at DATE NOT NULL,
    UNIQUE KEY uq_lic_code_assignment (code_id, employee_id)
);
CALL create_index_if_not_exists('lic_license_code_assignments', 'idx_lic_code_assign_code', 'code_id');
CALL create_index_if_not_exists('lic_license_code_assignments', 'idx_lic_code_assign_employee', 'employee_id');
-- Nâng cấp CSDL cũ: di chuyển dữ liệu gán 1-1 cũ (cột assigned_employee_id)
-- sang bảng nhiều-nhiều mới trước khi xóa cột cũ — dùng SQL động vì cài đặt
-- mới hoàn toàn không có cột này nên không thể tham chiếu thẳng trong câu
-- INSERT/SELECT tĩnh (sẽ báo lỗi "unknown column" nếu không có cột).
SET @has_old_assigned_col = (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lic_license_codes' AND COLUMN_NAME = 'assigned_employee_id'
);
SET @migrate_old_assign_sql = IF(@has_old_assigned_col > 0,
    'INSERT IGNORE INTO lic_license_code_assignments (code_id, employee_id, assigned_at) '
    'SELECT id, assigned_employee_id, COALESCE(assigned_at, CURDATE()) FROM lic_license_codes WHERE assigned_employee_id IS NOT NULL',
    'SELECT 1');
PREPARE stmt_migrate_assign FROM @migrate_old_assign_sql;
EXECUTE stmt_migrate_assign;
DEALLOCATE PREPARE stmt_migrate_assign;
CALL drop_column_if_exists('lic_license_codes', 'assigned_employee_id');
CALL drop_column_if_exists('lic_license_codes', 'assigned_at');

-- 9. Module Đăng ký / Phát hành đăng ký mua bản quyền — Admin tạo "Kỳ mua",
-- định nghĩa phần mềm + đơn giá + ngày hết hạn dự kiến cho kỳ đó; các công ty
-- vào đăng ký nhu cầu (tham khảo số lượng đang dùng, tự nhập số lượng mới
-- mong muốn); Admin duyệt/từ chối. Độc lập với việc phát hành license thực tế
-- (Admin vẫn chủ động vào tab Phát hành license để sinh mã).
CREATE TABLE IF NOT EXISTS lic_purchase_rounds (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    note VARCHAR(500) NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    created_at VARCHAR(100)
);

-- expiry_date cho phép NULL: hạng mục phần mềm loại "Vĩnh viễn" không có hạn.
CREATE TABLE IF NOT EXISTS lic_purchase_round_items (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    round_id BIGINT NOT NULL,
    software_id BIGINT NOT NULL,
    unit_price DECIMAL(18,2) NOT NULL,
    expiry_date DATE NULL DEFAULT NULL
);
CALL create_index_if_not_exists('lic_purchase_round_items', 'idx_lic_round_items_round', 'round_id');
ALTER TABLE lic_purchase_round_items MODIFY COLUMN expiry_date DATE NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS lic_purchase_registrations (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    round_id BIGINT NOT NULL,
    round_item_id BIGINT NOT NULL,
    company_id BIGINT NOT NULL,
    current_quantity INT NOT NULL DEFAULT 0,
    requested_quantity INT NOT NULL,
    unit_price DECIMAL(18,2) NOT NULL,
    total_amount DECIMAL(18,2) NOT NULL,
    expiry_date DATE NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    note VARCHAR(500) NULL DEFAULT NULL,
    created_at VARCHAR(100),
    decided_by VARCHAR(100) NULL DEFAULT NULL,
    decided_at VARCHAR(100) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('lic_purchase_registrations', 'idx_lic_reg_round', 'round_id');
CALL create_index_if_not_exists('lic_purchase_registrations', 'idx_lic_reg_company', 'company_id');
ALTER TABLE lic_purchase_registrations MODIFY COLUMN expiry_date DATE NULL DEFAULT NULL;
-- Người tạo đăng ký — dùng để chặn tự duyệt đăng ký của chính mình (server
-- kiểm tra created_by === người đang duyệt), giống lic_bulk_allocation_requests.
CALL add_column_if_not_exists('lic_purchase_registrations', 'created_by', 'VARCHAR(100) NULL DEFAULT NULL');
-- Khóa sửa khi đang chờ duyệt (mirror y hệt budget2_lines.edit_requested) —
-- đăng ký mua bản quyền không có giai đoạn Nháp/Gửi phê duyệt riêng như Ngân
-- sách (tạo xong là PENDING luôn), nên đây là cơ chế DUY NHẤT để sửa lại 1
-- đăng ký đã tạo: người duyệt "Yêu cầu bổ sung" mở khóa đúng 1 lần, PUT tự
-- khóa lại ngay sau khi sửa xong. Xem POST/PUT /api/license/registrations/:id.
CALL add_column_if_not_exists('lic_purchase_registrations', 'edit_requested', 'TINYINT(1) NOT NULL DEFAULT 0');

-- 9b. Cấp phát hàng loạt từ file (đích danh từng nhân viên) — khác Kỳ mua ở
-- trên (vốn theo SỐ LƯỢNG cho 1 phạm vi): đây đi thẳng theo danh sách nhân sự
-- import từ Excel, cần duyệt trước khi hệ thống TỰ phát hành mã còn thiếu +
-- gán luôn cho từng người (atomic khi duyệt) — org_unit_id NULL nghĩa là áp
-- dụng cho toàn công ty (mẫu "Theo Công ty"), có giá trị là theo 1 đơn vị cụ
-- thể (mẫu "Theo Khối/Phòng/Ban", vẫn luôn đi kèm company_id để biết rõ công
-- ty). approved_by khác requested_by (chặn tự duyệt, kiểm tra ở server).
CREATE TABLE IF NOT EXISTS lic_bulk_allocation_requests (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    company_id BIGINT NOT NULL,
    org_unit_id BIGINT NULL DEFAULT NULL,
    software_id BIGINT NOT NULL,
    issued_date DATE NOT NULL,
    expiry_date DATE NULL DEFAULT NULL,
    note VARCHAR(500) NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    requested_by VARCHAR(100) NOT NULL,
    requested_at VARCHAR(100) NOT NULL,
    approved_by VARCHAR(100) NULL DEFAULT NULL,
    approved_at VARCHAR(100) NULL DEFAULT NULL,
    reject_reason VARCHAR(500) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('lic_bulk_allocation_requests', 'idx_lic_bulk_req_company', 'company_id');
CALL create_index_if_not_exists('lic_bulk_allocation_requests', 'idx_lic_bulk_req_status', 'status');

-- employee_id NULL = nhân viên chưa tồn tại, sẽ tạo mới khi duyệt (dùng
-- employee_code/full_name/dept_label/email của dòng này). conflict_type ghi
-- lại lý do cảnh báo lúc xem trước (đã lưu cứng, không tính lại lúc duyệt, để
-- tránh lệch với những gì admin đã thấy và quyết định lúc gửi yêu cầu).
CREATE TABLE IF NOT EXISTS lic_bulk_allocation_items (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    request_id BIGINT NOT NULL,
    employee_code VARCHAR(50) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    dept_label VARCHAR(255) NULL DEFAULT NULL,
    org_unit_id BIGINT NULL DEFAULT NULL,
    email VARCHAR(255) NULL DEFAULT NULL,
    employee_id BIGINT NULL DEFAULT NULL,
    conflict_type VARCHAR(20) NULL DEFAULT NULL,
    resolution VARCHAR(20) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('lic_bulk_allocation_items', 'idx_lic_bulk_item_request', 'request_id');

-- 10. Module Ngân sách — ĐỘC LẬP hoàn toàn với Kỳ mua bản quyền ở trên (không
-- liên kết dữ liệu, không tự sinh Kỳ mua). Dùng để LẬP DỰ TRÙ ngân sách theo
-- kỳ (vd năm/quý) TRƯỚC khi mở Kỳ mua thật: Admin tạo Kỳ ngân sách + hạng mục
-- phần mềm (đơn giá dự kiến); dự trù được nhập theo TỪNG ĐƠN VỊ TRỰC THUỘC
-- (org_unit, chi tiết hơn cấp công ty của Kỳ mua) — hệ thống tự tính số lượng
-- license đang thực sự được gán cho nhân viên trong đơn vị đó (kể cả các đơn
-- vị con bên dưới) để gợi ý tham khảo; mỗi dòng dự trù có trạng thái
-- PENDING/APPROVED/REJECTED, Admin duyệt riêng từng dòng — sau khi duyệt xong,
-- Admin tự tay tạo Kỳ mua thật dựa trên số liệu đã tổng hợp (không tự động).
CREATE TABLE IF NOT EXISTS lic_budget_rounds (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    note VARCHAR(500) NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN',
    created_at VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS lic_budget_round_items (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    round_id BIGINT NOT NULL,
    software_id BIGINT NOT NULL,
    unit_price DECIMAL(18,2) NOT NULL
);
CALL create_index_if_not_exists('lic_budget_round_items', 'idx_lic_budget_items_round', 'round_id');

CREATE TABLE IF NOT EXISTS lic_budget_registrations (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    round_id BIGINT NOT NULL,
    round_item_id BIGINT NOT NULL,
    org_unit_id BIGINT NOT NULL,
    current_quantity INT NOT NULL DEFAULT 0,
    requested_quantity INT NOT NULL,
    unit_price DECIMAL(18,2) NOT NULL,
    total_amount DECIMAL(18,2) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    note VARCHAR(500) NULL DEFAULT NULL,
    created_at VARCHAR(100),
    decided_by VARCHAR(100) NULL DEFAULT NULL,
    decided_at VARCHAR(100) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('lic_budget_registrations', 'idx_lic_budget_reg_round', 'round_id');
CALL create_index_if_not_exists('lic_budget_registrations', 'idx_lic_budget_reg_orgunit', 'org_unit_id');
-- Người tạo dự trù — dùng để chặn tự duyệt dự trù của chính mình (server
-- kiểm tra created_by === người đang duyệt), giống lic_bulk_allocation_requests.
CALL add_column_if_not_exists('lic_budget_registrations', 'created_by', 'VARCHAR(100) NULL DEFAULT NULL');
-- Chặn race condition tạo trùng dự trù PENDING (xác nhận qua kiểm thử thật:
-- 2 request gần như đồng thời cho cùng round+round_item+org_unit đều lọt
-- qua bước kiểm tra SELECT-rồi-INSERT phía trên nếu không có ràng buộc CSDL
-- thật đứng sau) — pending_key chỉ được đặt giá trị khi status='PENDING'
-- (NULL khi đã duyệt/từ chối, cho phép đăng ký lại đợt sau bình thường vì
-- MySQL/MariaDB coi mỗi NULL là khác nhau trong unique index).
CALL add_column_if_not_exists('lic_budget_registrations', 'pending_key', 'VARCHAR(150) NULL DEFAULT NULL');
UPDATE lic_budget_registrations SET pending_key = CONCAT(round_id, ':', round_item_id, ':', org_unit_id) WHERE status = 'PENDING' AND pending_key IS NULL;
CALL create_unique_index_if_not_exists('lic_budget_registrations', 'uq_lic_budget_reg_pending', 'pending_key');
-- Khóa sửa khi đang chờ duyệt — mirror y hệt lic_purchase_registrations ở
-- trên (xem chú thích đầy đủ tại đó).
CALL add_column_if_not_exists('lic_budget_registrations', 'edit_requested', 'TINYINT(1) NOT NULL DEFAULT 0');

-- Cùng lý do/cơ chế như lic_budget_registrations.pending_key ở trên, áp dụng
-- cho lic_purchase_registrations (đăng ký mua License) — xác nhận qua kiểm
-- thử thật là race condition độc lập, chưa được chặn ở tầng CSDL trước đây.
CALL add_column_if_not_exists('lic_purchase_registrations', 'pending_key', 'VARCHAR(150) NULL DEFAULT NULL');
UPDATE lic_purchase_registrations SET pending_key = CONCAT(round_id, ':', round_item_id, ':', company_id) WHERE status = 'PENDING' AND pending_key IS NULL;
CALL create_unique_index_if_not_exists('lic_purchase_registrations', 'uq_lic_purchase_reg_pending', 'pending_key');

-- Snapshot tài khoản Active Directory lấy qua đồng bộ LDAP định kỳ — dùng để
-- đối chiếu với nhân viên đang giữ license (khớp theo email) ở tab Phân bổ.
-- disabled_at KHÔNG phải ngày AD thực sự disable account (AD không lưu sẵn
-- mốc này) — đây là ngày HỆ THỐNG lần đầu phát hiện tài khoản chuyển từ
-- active sang disable qua so sánh giữa 2 lần đồng bộ liên tiếp.
CREATE TABLE IF NOT EXISTS ad_accounts (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(255) UNIQUE NOT NULL,
    full_name VARCHAR(255) NULL DEFAULT NULL,
    email VARCHAR(255) NULL DEFAULT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    company VARCHAR(255) NULL DEFAULT NULL,
    org_unit VARCHAR(255) NULL DEFAULT NULL,
    disabled_at DATE NULL DEFAULT NULL,
    last_synced_at VARCHAR(100) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('ad_accounts', 'idx_ad_accounts_email', 'email');

-- 11. Liên kết Kỳ mua với Kỳ ngân sách (tùy chọn) — Kỳ mua vẫn hoạt động độc
-- lập như trước nếu không chọn; nếu Admin chọn 1 Kỳ ngân sách khi tạo Kỳ mua,
-- mỗi lượt đăng ký mua trong kỳ đó sẽ tham chiếu thêm số lượng đã được duyệt
-- dự trù (cộng dồn theo mọi đơn vị trực thuộc của công ty đăng ký) cho đúng
-- phần mềm, hiển thị cột "Ngân sách" bên cạnh "Đang dùng"/"Mua thực tế" —
-- không thay đổi gì tới bảng lic_budget_* đã có.
CALL add_column_if_not_exists('lic_purchase_rounds', 'budget_round_id', 'BIGINT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'budget_quantity', 'INT NULL DEFAULT NULL');

-- 12. Phạm vi cho Kỳ mua / Kỳ ngân sách — mỗi Kỳ Admin tạo gắn đúng 1 phạm vi:
-- 'COMPANY' (scope_id = id trong lic_companies, áp dụng cho toàn bộ công ty đó)
-- hoặc 'ORG_UNIT' (scope_id = id trong lic_org_units, áp dụng cho đúng 1
-- khối/phòng/ban đó và mọi đơn vị con bên dưới). NULL = chưa gán phạm vi (dữ
-- liệu cũ trước khi có tính năng này, hoặc admin bỏ trống — vẫn hoạt động như
-- trước, không giới hạn ai được đăng ký). Chỉ tài khoản có phạm vi tự phục vụ
-- (lưu trong users.perms, không cần cột riêng) khớp với phạm vi của Kỳ mới tự
-- đăng ký/dự trù được; Admin luôn có thể tạo Kỳ và duyệt không phụ thuộc phạm vi.
CALL add_column_if_not_exists('lic_purchase_rounds', 'scope_type', "ENUM('COMPANY','ORG_UNIT') NULL DEFAULT NULL");
CALL add_column_if_not_exists('lic_purchase_rounds', 'scope_id', 'BIGINT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_budget_rounds', 'scope_type', "ENUM('COMPANY','ORG_UNIT') NULL DEFAULT NULL");
CALL add_column_if_not_exists('lic_budget_rounds', 'scope_id', 'BIGINT NULL DEFAULT NULL');

-- 13. Kỳ mua 2 loại: 'RENEWAL' (gia hạn — giữ nguyên logic cũ: đối chiếu SL
-- đang dùng, hạng mục kỳ có sẵn Ngày hết hạn áp dụng chung, đăng ký hiện Hạn
-- hiện tại/Hạn mới) và 'NEW' (mua mới — hạng mục kỳ KHÔNG cần Ngày hết hạn vì
-- chưa biết trước, đăng ký chỉ hiện Đang dùng + SL mua thêm, Ngày hết hạn
-- được nhập trực tiếp lúc Phát hành). Dữ liệu Kỳ cũ trước tính năng này mặc
-- định RENEWAL — giữ nguyên 100% hành vi trước đây.
CALL add_column_if_not_exists('lic_purchase_rounds', 'round_type', "ENUM('RENEWAL','NEW') NOT NULL DEFAULT 'RENEWAL'");
-- Phát hành license nay BẮT BUỘC gắn với 1 đăng ký đã duyệt (không còn phát
-- hành tự do ngoài Kỳ mua) — theo dõi đăng ký đã được phát hành bằng lô nào,
-- số lượng THỰC TẾ phát hành (có thể khác số đã duyệt nếu Admin điều chỉnh
-- lúc phát hành) và thời điểm phát hành. issued_batch_id NULL = chưa phát
-- hành. registration_id trên lic_license_batches NULL cho các lô lịch sử đã
-- phát hành trước khi có tính năng này (không hồi tố).
CALL add_column_if_not_exists('lic_purchase_registrations', 'issued_batch_id', 'BIGINT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'issued_quantity', 'INT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'issued_at', 'VARCHAR(100) NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_license_batches', 'registration_id', 'BIGINT NULL DEFAULT NULL');
CALL create_index_if_not_exists('lic_purchase_registrations', 'idx_lic_reg_issued_batch', 'issued_batch_id');
CALL create_index_if_not_exists('lic_license_batches', 'idx_lic_license_batches_registration', 'registration_id');
-- (Phát hành NHIỀU ĐỢT cho 1 đăng ký) Trước đây 1 đăng ký chỉ phát hành được
-- ĐÚNG 1 LẦN DUY NHẤT (issued_batch_id khác NULL là khóa cứng vĩnh viễn) —
-- đăng ký mua 10 license nhưng Admin chỉ phát hành 4 (VD vì mới nhận được 4
-- mã từ nhà cung cấp, 6 mã còn lại nhận sau — có thể với hạn sử dụng KHÁC
-- nhau) thì 6 license còn lại coi như MẤT VĨNH VIỄN, không còn cách nào phát
-- hành tiếp. Cột này lưu đúng số lượng mỗi LẦN phát hành áp vào đăng ký liên
-- quan — tổng các lần phát hành (SUM) được đối chiếu với requested_quantity
-- của đăng ký để biết còn lại bao nhiêu, cho phép phát hành nhiều lô (mỗi lô
-- tự chọn Ngày cấp/Ngày hết hạn riêng) cho tới khi đủ số đã đăng ký mới khóa
-- lại (status chuyển ISSUED). NULL ở các lô lịch sử trước khi có tính năng
-- này (không hồi tố, không tính vào tổng).
CALL add_column_if_not_exists('lic_license_batches', 'registration_quantity_applied', 'INT NULL DEFAULT NULL');

-- 14. Kỳ ngân sách mở rộng: hạng mục không còn giới hạn chỉ Phần mềm — thêm
-- item_type ('SOFTWARE' giữ nguyên hành vi cũ liên kết lic_software_catalog,
-- 'HARDWARE'/'SERVICE'/'OTHER' nhập tên tự do qua item_name, không liên kết
-- danh mục nào — vì phần cứng/dịch vụ/loại khác không có "SL đang dùng" tự
-- động như license).
-- capex_opex BẮT BUỘC chọn khi tạo hạng mục (không tự gợi ý theo license_type
-- hay bất kỳ suy đoán nào) — dùng để gộp báo cáo CAPEX/OPEX sau này. Dữ liệu
-- hạng mục cũ trước tính năng này mặc định SOFTWARE/OPEX (không hồi tố phân
-- loại — Admin có thể sửa lại thủ công nếu cần).
CALL add_column_if_not_exists('lic_budget_round_items', 'item_type', "ENUM('SOFTWARE','HARDWARE','SERVICE','OTHER') NOT NULL DEFAULT 'SOFTWARE'");
CALL add_column_if_not_exists('lic_budget_round_items', 'item_name', 'VARCHAR(255) NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_budget_round_items', 'capex_opex', "ENUM('CAPEX','OPEX') NOT NULL DEFAULT 'OPEX'");
ALTER TABLE lic_budget_round_items MODIFY COLUMN software_id BIGINT NULL DEFAULT NULL;
-- Thêm 'OTHER' vào ENUM item_type cho DB đã tồn tại từ trước (idempotent — an
-- toàn chạy lại nhiều lần vì MODIFY COLUMN chỉ định nghĩa lại kiểu cột).
ALTER TABLE lic_budget_round_items MODIFY COLUMN item_type ENUM('SOFTWARE','HARDWARE','SERVICE','OTHER') NOT NULL DEFAULT 'SOFTWARE';

-- Danh mục hạng mục Phần cứng/Dịch vụ/Khác cho Kỳ ngân sách — tránh nhập tay
-- tự do mỗi lần thêm hạng mục (dễ ra dữ liệu rác/không đồng nhất, VD "Máy chủ
-- Dell" và "may chu dell" là 2 hạng mục khác nhau). Admin/Người quản lý
-- License định nghĩa trước danh mục chuẩn, khi thêm hạng mục vào kỳ chỉ CHỌN
-- từ danh mục — giống hệt cách Phần mềm liên kết lic_software_catalog qua
-- software_id. active = 0 để ẩn khỏi danh sách chọn mà không mất lịch sử các
-- kỳ ngân sách đã dùng hạng mục đó.
CREATE TABLE IF NOT EXISTS lic_budget_item_catalog (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    item_type ENUM('HARDWARE','SERVICE','OTHER') NOT NULL,
    name VARCHAR(255) NOT NULL,
    unit VARCHAR(50) NULL DEFAULT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    UNIQUE KEY uniq_budget_item_catalog_type_name (item_type, name)
);
-- Gắn thêm (tùy chọn, KHÔNG thay thế item_type ở trên — item_type vẫn quyết
-- định cơ chế xử lý Kỳ ngân sách License như cũ) 1 tag tham chiếu sang Danh
-- mục hệ thống (Ngân sách) — budget2_item_categories.code — để đối chiếu/báo
-- cáo thống nhất giữa 2 module mà không đụng vào luồng Kỳ ngân sách đang chạy
-- tốt. NULL nghĩa là chưa gắn danh mục hệ thống nào.
CALL add_column_if_not_exists('lic_budget_item_catalog', 'system_category_code', 'VARCHAR(30) NULL DEFAULT NULL');
-- catalog_item_id thay thế item_name tự do cho hạng mục HARDWARE/SERVICE/
-- OTHER kể từ tính năng này (item_name vẫn giữ cột lại để không mất dữ liệu
-- tên tự do đã nhập từ trước khi có danh mục — bản ghi mới sẽ để NULL).
CALL add_column_if_not_exists('lic_budget_round_items', 'catalog_item_id', 'BIGINT NULL DEFAULT NULL');
CALL create_index_if_not_exists('lic_budget_round_items', 'idx_lic_budget_round_items_catalog', 'catalog_item_id');
-- Mô tả tùy chọn cho từng hạng mục ngân sách (VD: lý do mua, cấu hình chi
-- tiết, ghi chú nội bộ) — không ảnh hưởng logic tính toán, chỉ hiển thị.
CALL add_column_if_not_exists('lic_budget_round_items', 'description', 'VARCHAR(500) NULL DEFAULT NULL');

-- Chống trùng hạng mục khi 2 request thêm cùng 1 phần mềm/hạng mục gần như
-- đồng thời (double-click, 2 tab) — trước đây chỉ kiểm tra "chưa có" bằng
-- SELECT rồi mới INSERT, không có ràng buộc DB nào chặn race condition này.
-- Không thể đặt UNIQUE KEY trực tiếp lên (round_id, item_type, software_id,
-- catalog_item_id) vì NULL được coi là khác nhau trong unique index (2 dòng
-- cùng NULL vẫn được coi là không trùng) — nên tính sẵn 1 cột gộp không bao
-- giờ NULL để làm khóa duy nhất thay thế.
CALL add_column_if_not_exists('lic_budget_round_items', 'dedup_key', 'VARCHAR(100) NULL DEFAULT NULL');
UPDATE lic_budget_round_items SET dedup_key = CONCAT(item_type, ':', COALESCE(software_id, CONCAT('cat', catalog_item_id))) WHERE dedup_key IS NULL;
CALL create_unique_index_if_not_exists('lic_budget_round_items', 'uq_lic_budget_round_items_dedup', 'round_id, dedup_key');

-- Sổ ghi nhận mua thực tế (nhiều dòng theo thời gian) cho từng hạng mục ngân
-- sách — ĐỘC LẬP với lic_budget_registrations (dự trù theo đơn vị): "Kế
-- hoạch" = tổng dự trù đã duyệt của hạng mục, "Thực tế" = tổng các dòng ở
-- đây, dùng để so sánh dự trù vs thực hiện. Không gắn với đơn vị trực thuộc
-- vì 1 lần mua thực tế có thể gộp chung cho nhiều đơn vị hoặc cả kỳ.
CREATE TABLE IF NOT EXISTS lic_budget_actuals (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    round_item_id BIGINT NOT NULL,
    purchase_date DATE NOT NULL,
    vendor VARCHAR(255) NULL DEFAULT NULL,
    quantity DECIMAL(18,2) NOT NULL DEFAULT 1,
    unit_price DECIMAL(18,2) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    note VARCHAR(500) NULL DEFAULT NULL,
    created_by VARCHAR(100) NULL DEFAULT NULL,
    created_at VARCHAR(100)
);
CALL create_index_if_not_exists('lic_budget_actuals', 'idx_lic_budget_actuals_item', 'round_item_id');

-- 15. Theo dõi ngân sách theo Công ty: "Kế hoạch" (dự trù đã duyệt) đã suy ra
-- được theo công ty sẵn qua lic_budget_registrations.org_unit_id ->
-- lic_org_units.company_id, không cần cột mới. Nhưng "Thực tế" (mua thực tế)
-- không gắn đơn vị trực thuộc (1 lần mua có thể gộp chung nhiều công ty) nên
-- cần company_id RIÊNG, TÙY CHỌN — để trống khi mua chung/không phân bổ theo
-- công ty cụ thể (vẫn tính vào tổng thực tế của hạng mục, chỉ không gộp được
-- vào báo cáo theo công ty).
CALL add_column_if_not_exists('lic_budget_actuals', 'company_id', 'BIGINT NULL DEFAULT NULL');
CALL create_index_if_not_exists('lic_budget_actuals', 'idx_lic_budget_actuals_company', 'company_id');

-- 16. Module Quản lý CNTT: theo dõi ngày hết hạn các dịch vụ/bản quyền do
-- CNTT quản lý (cước Internet, bản quyền Firewall, tên miền, SSL, email,
-- phần mềm hệ thống, phần mềm khác...) và tự động gửi email nhắc trước khi
-- hết hạn theo cấu hình. Danh mục (it_categories) tự cấu hình được (không cố
-- định cứng trong code), giống Phòng ban/Phân loại của module Tài liệu.
CREATE TABLE IF NOT EXISTS it_categories (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) UNIQUE NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 0
);

-- owner_user_id: người phụ trách là tài khoản hệ thống (tùy chọn) — dùng để
-- lấy email gửi nhắc. owner_email: dự phòng khi người phụ trách KHÔNG có tài
-- khoản trong hệ thống (vd nhà cung cấp bên ngoài) — nhập tay. Cả 2 đều tùy
-- chọn; nếu bỏ trống cả 2 thì chỉ Admin nhận được email nhắc hết hạn.
-- active=0: tạm ngừng theo dõi/nhắc hẹn mà không mất lịch sử (khác xóa hẳn).
CREATE TABLE IF NOT EXISTS it_items (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    category_id INT NOT NULL,
    name VARCHAR(255) NOT NULL,
    provider VARCHAR(255) NULL DEFAULT NULL,
    description VARCHAR(1000) NULL DEFAULT NULL,
    start_date DATE NULL DEFAULT NULL,
    expiry_date DATE NOT NULL,
    cost DECIMAL(18,2) NULL DEFAULT NULL,
    owner_user_id BIGINT NULL DEFAULT NULL,
    owner_email VARCHAR(255) NULL DEFAULT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_by VARCHAR(100) NULL DEFAULT NULL,
    created_at VARCHAR(100),
    updated_at VARCHAR(100)
);
CALL create_index_if_not_exists('it_items', 'idx_it_items_category', 'category_id');
CALL create_index_if_not_exists('it_items', 'idx_it_items_expiry', 'expiry_date');

-- Xóa mềm: trước đây xóa 1 đầu mục CNTT là xóa cứng vĩnh viễn (không giống
-- module Tài liệu có Thùng rác/khôi phục) — xóa nhầm mất luôn không cứu được.
CALL add_column_if_not_exists('it_items', 'deleted_at', 'VARCHAR(100) NULL DEFAULT NULL');

-- Sổ ghi nhận đã gửi nhắc — khóa theo (item_id, expiry_date, days_before) để
-- không gửi trùng trong 1 chu kỳ hạn; nếu đầu mục được gia hạn (expiry_date
-- đổi sang ngày mới) thì tự động được nhắc lại từ đầu vì cặp khóa đổi theo.
CREATE TABLE IF NOT EXISTS it_reminder_sent (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    item_id BIGINT NOT NULL,
    expiry_date DATE NOT NULL,
    days_before INT NOT NULL,
    sent_at VARCHAR(100)
);
CALL create_unique_index_if_not_exists('it_reminder_sent', 'uq_it_reminder_sent', 'item_id, expiry_date, days_before');

-- 17. Module Quản lý Ngân sách (mới, ĐỘC LẬP hoàn toàn với lic_budget_* — bên
-- đó phục vụ dự trù số lượng license/thiết bị theo kỳ mua sắm, còn module này
-- là ngân sách chi tiêu tổng quát toàn công ty, đặt ngang hàng module Bản
-- quyền/CNTT/Hệ thống). Quy trình 3 giai đoạn Đề xuất -> Phê duyệt -> Sử dụng
-- lưu chung 1 bảng, phân biệt bằng cột stage:
--   - PROPOSED: phòng ban gửi đề xuất (dòng phẳng, không phân cấp).
--   - APPROVED: sinh TỰ ĐỘNG khi 1 dòng PROPOSED được duyệt (source_line_id
--     trỏ về dòng PROPOSED gốc) — liệt kê theo OPEX/CAPEX.
--   - USED: sinh TỰ ĐỘNG song song với dòng APPROVED (source_line_id trỏ về
--     dòng APPROVED) làm "mục cha"; mục con (parent_id trỏ về mục cha) ghi
--     nhận từng lần sử dụng thực tế. "Ngân sách còn lại" của mục cha KHÔNG lưu
--     thành 1 dòng cứng mà tính động = total_amount mục cha trừ tổng
--     total_amount các mục con, để luôn đúng khi mục con bị sửa/xóa sau này.
CREATE TABLE IF NOT EXISTS budget2_lines (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    stage ENUM('PROPOSED','APPROVED','USED') NOT NULL,
    parent_id BIGINT NULL DEFAULT NULL,
    source_line_id BIGINT NULL DEFAULT NULL,
    company_id BIGINT NULL DEFAULT NULL,
    org_unit_id BIGINT NULL DEFAULT NULL,
    content VARCHAR(500) NOT NULL,
    description TEXT NULL DEFAULT NULL,
    quantity DECIMAL(18,2) NOT NULL DEFAULT 1,
    unit_price DECIMAL(18,2) NOT NULL DEFAULT 0,
    vat_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
    total_amount DECIMAL(18,2) NOT NULL DEFAULT 0,
    budget_type ENUM('OPEX','CAPEX') NOT NULL DEFAULT 'OPEX',
    usage_status ENUM('NOT_USED','USED','PARTIALLY_USED') NOT NULL DEFAULT 'NOT_USED',
    reallocation_reason TEXT NULL DEFAULT NULL,
    status ENUM('DRAFT','SUBMITTED','APPROVED','REJECTED') NOT NULL DEFAULT 'SUBMITTED',
    note VARCHAR(500) NULL DEFAULT NULL,
    created_by VARCHAR(100) NULL DEFAULT NULL,
    created_at VARCHAR(100),
    decided_by VARCHAR(100) NULL DEFAULT NULL,
    decided_at VARCHAR(100) NULL DEFAULT NULL,
    budget_year SMALLINT NOT NULL DEFAULT 0
);
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_stage', 'stage');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_parent', 'parent_id');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_source', 'source_line_id');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_company', 'company_id');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_org_unit', 'org_unit_id');

-- Năm ngân sách: cho phép báo cáo/so sánh theo từng năm (Đề xuất/Phê duyệt/
-- Sử dụng đều mang cùng 1 giá trị năm, mục con Sử dụng kế thừa năm của mục
-- cha) — thêm sau khi module đã có sẵn nên dùng add_column_if_not_exists để
-- không lỗi trên CSDL đã tồn tại bảng này từ trước.
CALL add_column_if_not_exists('budget2_lines', 'budget_year', 'SMALLINT NOT NULL DEFAULT 0');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_year', 'budget_year');

-- Tháng ngân sách: cùng vai trò với budget_year ở trên nhưng theo tháng (1-12),
-- cho phép báo cáo/so sánh theo từng kỳ Tháng-Năm cụ thể. Kế thừa y hệt quy tắc
-- của budget_year (mục con Sử dụng kế thừa tháng của mục cha).
CALL add_column_if_not_exists('budget2_lines', 'budget_month', 'TINYINT NOT NULL DEFAULT 1');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_month', 'budget_month');

-- Tháng mua THỰC TẾ của mục con Sử dụng (khác budget_month kế thừa từ mục
-- cha là tháng dự trù/phê duyệt) — chỉ có ý nghĩa với mục con (parent_id IS
-- NOT NULL), dùng để báo cáo so sánh giá trị chính xác theo đúng thời điểm
-- phát sinh mua thay vì theo tháng dự trù ban đầu.
CALL add_column_if_not_exists('budget2_lines', 'purchase_month', 'TINYINT NULL DEFAULT NULL');

-- Khóa sửa khi đang chờ duyệt (SUBMITTED): trước đây bất kỳ ai có quyền Ngân
-- sách đều sửa tự do 1 dòng Đề xuất/Phê duyệt đang chờ duyệt qua PUT
-- /api/budget2/lines/:id, kể cả chính người tạo — phá vỡ tính toàn vẹn của
-- nội dung người phê duyệt đang xem xét. Nay PUT chặn sửa (và cả thao tác
-- "Bổ sung" nhanh, vì dùng chung endpoint này) với người không phải Admin
-- trừ khi cột này = 1 — chỉ người phê duyệt (KHÔNG phải chính người tạo, xem
-- POST .../request-supplement-proposal và .../request-supplement) mới bật
-- được cờ này; sửa xong tự đặt lại về 0 ngay trong PUT.
CALL add_column_if_not_exists('budget2_lines', 'edit_requested', 'TINYINT(1) NOT NULL DEFAULT 0');

-- Danh mục phân loại NGÂN SÁCH theo ĐỐI TƯỢNG mua/chi (Phần mềm/Phần cứng/
-- Dịch vụ/Hệ thống) — KHÁC budget_type (OPEX/CAPEX, phân loại theo bản chất
-- kế toán) — phục vụ báo cáo nhóm theo danh mục. Bắt buộc chọn ở dòng gốc
-- (PROPOSED/APPROVED), mục con Sử dụng LUÔN kế thừa nguyên văn từ mục cha
-- (giống content/description) nên vẫn có cột này ở mục con để báo cáo group
-- theo danh mục dùng chung 1 câu GROUP BY đơn giản cho cả 3 giai đoạn, không
-- cần JOIN riêng cho USED. NULL = dữ liệu cũ tạo trước khi có cột này.
CALL add_column_if_not_exists('budget2_lines', 'item_category', 'ENUM(''SOFTWARE'',''HARDWARE'',''SERVICE'',''SYSTEM'') NULL DEFAULT NULL');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_item_category', 'item_category');

-- "Danh mục hệ thống" cho Ngân sách 2.0 — trước đây 4 lựa chọn (Phần mềm/
-- Phần cứng/Dịch vụ/Hệ thống) bị viết cứng trong ENUM cột item_category +
-- hằng số phía server, Admin không tự thêm/sửa/xóa được. Nay tách thành 1
-- danh mục thật, quản lý tập trung ở Hệ thống > Quản lý danh mục. code vẫn
-- giữ đúng 4 giá trị cũ để không phải hồi tố dữ liệu budget2_lines đã có.
CREATE TABLE IF NOT EXISTS budget2_item_categories (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(30) NOT NULL,
    name VARCHAR(100) NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 0,
    UNIQUE KEY uniq_budget2_item_categories_code (code)
);
INSERT INTO budget2_item_categories (code, name, sort_order) VALUES
    ('SOFTWARE', 'Phần mềm', 1), ('HARDWARE', 'Phần cứng', 2), ('SERVICE', 'Dịch vụ', 3), ('SYSTEM', 'Hệ thống', 4)
ON DUPLICATE KEY UPDATE code=code;
-- ENUM chỉ cho phép đúng 4 giá trị khai báo sẵn, không mở rộng được khi
-- Admin thêm danh mục mới ở bảng trên — đổi sang VARCHAR, giữ nguyên dữ
-- liệu cũ vì 4 chuỗi hiện có vẫn hợp lệ y hệt dưới dạng VARCHAR.
ALTER TABLE budget2_lines MODIFY COLUMN item_category VARCHAR(30) NULL DEFAULT NULL;

-- Trước đây chỉ có created_by (người tạo, không đổi sau khi tạo) và
-- decided_by (người duyệt/từ chối/yêu cầu bổ sung gần nhất) — không có cách
-- nào biết ai là người SỬA nội dung gần nhất (PUT .../lines/:id) hoặc ai là
-- người bấm GỬI PHÊ DUYỆT (POST .../submit-proposal, .../submit), quan
-- trọng vì Nháp/dòng đang chờ bổ sung có thể được sửa bởi bất kỳ ai có
-- quyền Ngân sách, không nhất thiết là người tạo ban đầu. 2 cột này được cập
-- nhật ở CẢ 2 trường hợp trên (coi "gửi phê duyệt" cũng là 1 hành động cập
-- nhật trạng thái dòng), tách biệt hoàn toàn với decided_by.
CALL add_column_if_not_exists('budget2_lines', 'updated_by', 'VARCHAR(100) NULL DEFAULT NULL');
CALL add_column_if_not_exists('budget2_lines', 'updated_at', 'VARCHAR(100) NULL DEFAULT NULL');

-- (Báo cáo kiểu "Dự trù chi phí CNTT" theo mẫu cũ) Liên kết TÙY CHỌN 1 dòng
-- Ngân sách (thường thuộc Danh mục Phần mềm) tới đúng 1 phần mềm trong danh
-- mục Bản quyền (lic_software_catalog) — mục đích DUY NHẤT là lấy ra "Loại
-- license" (Theo năm/Vĩnh viễn, cột license_type) có sẵn ở đó cho báo cáo
-- xuất Excel, thay vì phải nhập tay lại 1 lần nữa (dễ gõ sai/không khớp
-- danh mục Bản quyền thật). NULL = dòng không liên kết (VD dòng không phải
-- Phần mềm, hoặc người nhập không chọn) — báo cáo hiện "—" cho Loại license.
-- Cố ý KHÔNG đặt FOREIGN KEY (toàn bộ budget2_lines không dùng FK ở đâu cả,
-- xem các cột company_id/org_unit_id phía trên) để không vướng lỗi khi xóa
-- phần mềm khỏi danh mục Bản quyền trong khi vẫn còn dòng Ngân sách cũ
-- tham chiếu tới nó.
CALL add_column_if_not_exists('budget2_lines', 'software_id', 'BIGINT NULL DEFAULT NULL');
CALL create_index_if_not_exists('budget2_lines', 'idx_budget2_software', 'software_id');

-- (Đính chính đăng ký mua sau khi đã phát hành) Giá đăng ký ban đầu lấy từ
-- giá catalog của kỳ mua tại thời điểm đăng ký — có thể khác giá hóa đơn
-- thực tế lúc mua. Trước đây đăng ký CHỈ sửa được khi còn PENDING (qua cơ chế
-- edit_requested) — không có cách nào sửa lại giá/số lượng sau khi đã
-- APPROVED/ISSUED. "Đính chính" là luồng 2 bước RIÊNG (khác "Yêu cầu bổ
-- sung"): ai đó đề xuất giá trị mới + lý do (set các cột correction_*), rồi
-- 1 người khác duyệt (POST .../approve-correction, áp dụng giá trị mới vào
-- unit_price/requested_quantity/total_amount rồi xóa các cột correction_*) —
-- dùng BẤT KỂ status hiện tại là gì (PENDING/APPROVED/ISSUED), khác hẳn
-- edit_requested (chỉ áp dụng khi PENDING). correction_requested_by IS NOT
-- NULL nghĩa là đang có 1 đính chính chờ duyệt. Ràng buộc "số lượng mới
-- không được nhỏ hơn số đã phát hành thật, và không sửa được số lượng nếu đã
-- phát hành đủ" được kiểm tra ở server (POST .../request-correction), không
-- ràng buộc được bằng CSDL đơn thuần.
CALL add_column_if_not_exists('lic_purchase_registrations', 'correction_unit_price', 'DECIMAL(18,2) NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'correction_requested_quantity', 'INT NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'correction_reason', 'VARCHAR(500) NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'correction_requested_by', 'VARCHAR(100) NULL DEFAULT NULL');
CALL add_column_if_not_exists('lic_purchase_registrations', 'correction_requested_at', 'VARCHAR(100) NULL DEFAULT NULL');

-- =====================================================================
-- Module Quản lý Hợp đồng & Bảo lãnh phát hành — ĐỘC LẬP hoàn toàn với
-- module Tài liệu (không dùng luồng duyệt nhiều bước theo phòng ban/depts-
-- Workflows) và với License/Ngân sách, nhưng DÙNG CHUNG danh mục Công ty
-- (lic_companies) và Phòng ban (depts, đã có sẵn abbr dùng để sinh mã tài
-- liệu ở module Tài liệu) thay vì tạo thêm 1 danh mục công ty/phòng ban thứ
-- 3 trong hệ thống. Bộ quyền phẳng riêng (contractCreator/contractApprover/
-- contractSelfApprove/contractViewer/contractDownloader/contractPrinter/
-- contractManager) lưu trong cột perms (JSON) có sẵn của users/
-- permission_groups — không cần thêm cột/bảng riêng cho quyền.
--
-- Mã tự sinh theo kiểu "MAX số hậu tố hiện có + 1" (giống hệt cơ chế sinh mã
-- tài liệu ở app.post /api/docs/upload, hàm nextCodeForPrefix) — không dùng
-- bảng đếm riêng để tránh lệch số khi dữ liệu bị xoá. Định dạng:
-- {Loại}-{Mã Công ty}-{Mã Phòng}-{STT 6 chữ số, không reset}, ví dụ
-- HD-NHSC-ITC-000001 / PLHD-NHSC-ITC-000001 / BLPH-NHSC-ITC-000001.
-- =====================================================================

CREATE TABLE IF NOT EXISTS ctr_contracts (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(50) UNIQUE NOT NULL,
    name VARCHAR(500) NOT NULL,
    company_id BIGINT NOT NULL,
    dept_name VARCHAR(255) NOT NULL,
    counterparty VARCHAR(500) NULL DEFAULT NULL,
    contract_date DATE NULL DEFAULT NULL,
    value DECIMAL(18,2) NULL DEFAULT NULL,
    note VARCHAR(2000) NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    created_by VARCHAR(100) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    approved_by VARCHAR(100) NULL DEFAULT NULL,
    approved_at VARCHAR(100) NULL DEFAULT NULL,
    reject_reason VARCHAR(500) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('ctr_contracts', 'idx_ctr_contracts_company', 'company_id');
CALL create_index_if_not_exists('ctr_contracts', 'idx_ctr_contracts_status', 'status');

-- Thanh lý/Chấm dứt hợp đồng (trạng thái TERMINATED, một chiều, chỉ áp dụng
-- cho hợp đồng đang APPROVED) — Phụ lục/Bảo lãnh gắn vào vẫn giữ nguyên, chỉ
-- đánh dấu bản thân Hợp đồng đã kết thúc, không xóa lịch sử.
CALL add_column_if_not_exists('ctr_contracts', 'expiry_date', 'DATE NULL DEFAULT NULL');
CALL add_column_if_not_exists('ctr_contracts', 'terminated_by', 'VARCHAR(100) NULL DEFAULT NULL');
CALL add_column_if_not_exists('ctr_contracts', 'terminated_at', 'VARCHAR(100) NULL DEFAULT NULL');
CALL add_column_if_not_exists('ctr_contracts', 'terminate_note', 'VARCHAR(500) NULL DEFAULT NULL');

-- Đơn vị liên quan — mảng JSON các cặp {companyId, deptName} (KHÔNG chỉ tên
-- Phòng đơn thuần, vì bảng depts dùng chung cho mọi Công ty — phải ghép rõ
-- Công ty để tránh nhầm "Phòng Kế Toán" công ty này với công ty khác khi so
-- khớp quyền "Đơn vị liên quan được xem", xem getContractRelatedDeptMatch()).
CALL add_column_if_not_exists('ctr_contracts', 'related_depts', 'VARCHAR(2000) NULL DEFAULT NULL');

-- Phụ lục hợp đồng — bắt buộc gắn đúng 1 Hợp đồng đã tồn tại.
CREATE TABLE IF NOT EXISTS ctr_addendums (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(50) UNIQUE NOT NULL,
    contract_id BIGINT NOT NULL,
    name VARCHAR(500) NOT NULL,
    addendum_date DATE NULL DEFAULT NULL,
    note VARCHAR(2000) NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    created_by VARCHAR(100) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    approved_by VARCHAR(100) NULL DEFAULT NULL,
    approved_at VARCHAR(100) NULL DEFAULT NULL,
    reject_reason VARCHAR(500) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('ctr_addendums', 'idx_ctr_addendums_contract', 'contract_id');

-- Ngày hết hạn riêng của Phụ lục (có thể khác ngày hết hạn của Hợp đồng gốc
-- — VD phụ lục chỉ gia hạn thêm 1 phần hoặc 1 hạng mục cụ thể).
CALL add_column_if_not_exists('ctr_addendums', 'expiry_date', 'DATE NULL DEFAULT NULL');
CALL add_column_if_not_exists('ctr_addendums', 'related_depts', 'VARCHAR(2000) NULL DEFAULT NULL');
-- replaces_addendum_id ("⇄ Thay thế") — y hệt cơ chế replaces_guarantee_id ở
-- ctr_guarantees bên dưới: status REPLACED tự gán cho phụ lục CŨ khi phụ lục
-- thay thế nó được duyệt (APPROVED), xem registerContractApproveReject().
CALL add_column_if_not_exists('ctr_addendums', 'replaces_addendum_id', 'BIGINT NULL DEFAULT NULL');
CALL create_index_if_not_exists('ctr_addendums', 'idx_ctr_addendums_replaces', 'replaces_addendum_id');
CALL create_index_if_not_exists('ctr_addendums', 'idx_ctr_addendums_status', 'status');

-- Bảo lãnh phát hành — gắn đúng 1 trong 2 (contract_id HOẶC addendum_id, KHÔNG
-- bao giờ cả hai). parent_guarantee_id (bảo lãnh CON) và replaces_guarantee_id
-- (bảo lãnh THAY THẾ) là 2 thuộc tính ĐỘC LẬP — 1 bảo lãnh có thể vừa là con,
-- vừa thay thế 1 bảo lãnh khác cùng lúc. has_term = 0 (vô thời hạn) thì
-- effective_date/expiry_date luôn NULL, không bắt buộc nhập. status REPLACED
-- tự gán cho bảo lãnh CŨ khi bảo lãnh thay thế nó được duyệt (APPROVED) — xem
-- route POST /api/contracts/guarantees/:id/approve.
CREATE TABLE IF NOT EXISTS ctr_guarantees (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    code VARCHAR(50) UNIQUE NOT NULL,
    contract_id BIGINT NULL DEFAULT NULL,
    addendum_id BIGINT NULL DEFAULT NULL,
    parent_guarantee_id BIGINT NULL DEFAULT NULL,
    replaces_guarantee_id BIGINT NULL DEFAULT NULL,
    name VARCHAR(500) NOT NULL,
    issuer VARCHAR(500) NULL DEFAULT NULL,
    value DECIMAL(18,2) NULL DEFAULT NULL,
    note VARCHAR(2000) NULL DEFAULT NULL,
    has_term TINYINT(1) NOT NULL DEFAULT 1,
    effective_date DATE NULL DEFAULT NULL,
    expiry_date DATE NULL DEFAULT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    created_by VARCHAR(100) NOT NULL,
    created_at VARCHAR(100) NOT NULL,
    approved_by VARCHAR(100) NULL DEFAULT NULL,
    approved_at VARCHAR(100) NULL DEFAULT NULL,
    reject_reason VARCHAR(500) NULL DEFAULT NULL
);
CALL create_index_if_not_exists('ctr_guarantees', 'idx_ctr_guarantees_contract', 'contract_id');
CALL create_index_if_not_exists('ctr_guarantees', 'idx_ctr_guarantees_addendum', 'addendum_id');
CALL create_index_if_not_exists('ctr_guarantees', 'idx_ctr_guarantees_parent', 'parent_guarantee_id');
CALL create_index_if_not_exists('ctr_guarantees', 'idx_ctr_guarantees_replaces', 'replaces_guarantee_id');
CALL create_index_if_not_exists('ctr_guarantees', 'idx_ctr_guarantees_status', 'status');
CALL add_column_if_not_exists('ctr_guarantees', 'related_depts', 'VARCHAR(2000) NULL DEFAULT NULL');

-- "Mã gốc" — mã tham chiếu hồ sơ giấy/bên ngoài (VD số hợp đồng do đối tác tự
-- đánh số), KHÁC mã DMS tự sinh (HD-xxx/PLHD-xxx/BLPH-xxx) — nhập tay tự do,
-- chỉ để tra cứu/tìm kiếm, không có ý nghĩa nghiệp vụ nào khác.
CALL add_column_if_not_exists('ctr_contracts', 'original_code', 'VARCHAR(255) NULL DEFAULT NULL');
CALL add_column_if_not_exists('ctr_addendums', 'original_code', 'VARCHAR(255) NULL DEFAULT NULL');
CALL add_column_if_not_exists('ctr_guarantees', 'original_code', 'VARCHAR(255) NULL DEFAULT NULL');

-- Danh mục "Đối tác" (ctr_contracts.counterparty) và "Đơn vị phát hành"
-- (ctr_guarantees.issuer) — từ nay 2 trường này PHẢI chọn đúng tên có sẵn
-- trong danh mục tương ứng (server validate ở POST/PUT), không còn cho nhập
-- tự do nữa, tránh trùng tên do gõ khác nhau (VD "Vietcombank" vs "VCB").
-- active=0 ẩn khỏi danh sách chọn mới nhưng vẫn giữ nguyên dữ liệu các hồ sơ
-- cũ đã dùng tên đó.
CREATE TABLE IF NOT EXISTS ctr_counterparties (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(500) UNIQUE NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_by VARCHAR(100) NOT NULL,
    created_at VARCHAR(100) NOT NULL
);
CREATE TABLE IF NOT EXISTS ctr_issuers (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(500) UNIQUE NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_by VARCHAR(100) NOT NULL,
    created_at VARCHAR(100) NOT NULL
);

-- Trạng thái EXPIRED ("Hết hạn") — KHÔNG phải cột ENUM riêng, chỉ là 1 giá
-- trị string tự nhiên trong cột status (vốn đã VARCHAR(20) tự do) của cả 3
-- bảng trên. Job chạy nền mỗi giờ (xem maybeRunScheduledContractExpiryCheck
-- ở server.js) tự UPDATE status 'APPROVED' -> 'EXPIRED' khi quá expiry_date.
-- Sửa 1 bản ghi đang APPROVED/EXPIRED/REJECTED (xem PUT .../:id ở server.js)
-- sẽ tự đưa status về lại PENDING để chờ phê duyệt lại — mọi lần sửa đều ghi
-- vào ctr_change_history bên dưới để tham chiếu.
CREATE TABLE IF NOT EXISTS ctr_change_history (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    record_type VARCHAR(20) NOT NULL,
    record_id BIGINT NOT NULL,
    field_label VARCHAR(100) NOT NULL,
    old_value VARCHAR(2000) NULL DEFAULT NULL,
    new_value VARCHAR(2000) NULL DEFAULT NULL,
    changed_by VARCHAR(100) NOT NULL,
    changed_at VARCHAR(100) NOT NULL
);
CALL create_index_if_not_exists('ctr_change_history', 'idx_ctr_change_history_record', 'record_type, record_id');

-- Đính kèm multi-upload dùng chung cho cả 3 loại văn bản — record_type phân
-- biệt loại, attachment_group phân biệt "Đính kèm" (MAIN) và "Tờ trình đính
-- kèm" (PROPOSAL, chỉ áp dụng CONTRACT/ADDENDUM). File lưu trên đĩa qua
-- UPLOAD_DIR có sẵn (giống cơ chế file PDF tài liệu), không lưu trong CSDL.
CREATE TABLE IF NOT EXISTS ctr_attachments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    record_type VARCHAR(20) NOT NULL,
    record_id BIGINT NOT NULL,
    attachment_group VARCHAR(20) NOT NULL DEFAULT 'MAIN',
    file_path VARCHAR(500) NOT NULL,
    file_name VARCHAR(500) NOT NULL,
    uploaded_by VARCHAR(100) NOT NULL,
    uploaded_at VARCHAR(100) NOT NULL
);
CALL create_index_if_not_exists('ctr_attachments', 'idx_ctr_attachments_record', 'record_type, record_id');

-- Dọn dẹp: xóa các thủ tục tạm sau khi dùng xong, không để lại trong CSDL thật.
DROP PROCEDURE IF EXISTS create_index_if_not_exists;
DROP PROCEDURE IF EXISTS create_unique_index_if_not_exists;
DROP PROCEDURE IF EXISTS add_column_if_not_exists;
DROP PROCEDURE IF EXISTS drop_column_if_exists;

-- Khởi tạo Dữ liệu Mẫu Ban Đầu Cho Môi Trường Mới (Chỉ tạo Admin gốc nếu chưa tồn tại)
INSERT INTO depts (name, abbr) VALUES ('Phòng Kế Toán', 'KT'), ('Ban Giám Đốc', 'BGD')
ON DUPLICATE KEY UPDATE name=name;

INSERT INTO cats (name, abbr) VALUES ('Quy trình / Quy định', 'QT'), ('Báo cáo tài chính', 'BC'), ('Hợp đồng / Hồ sơ', 'HD')
ON DUPLICATE KEY UPDATE name=name;

-- Mật khẩu mặc định: Admin@123456 (đã hash bằng bcrypt, cost=12).
-- BẮT BUỘC đổi mật khẩu này ngay sau lần đăng nhập đầu tiên trên môi trường production.
INSERT INTO users (username, pass, name, email, phone, dept, perms) VALUES
('admin', '$2b$12$oMp2RrpBU3Yij0zky5NVGeWI5FUPjHKZh7Bi3zX/NHT5olFKfDLSW', 'Quản Trị Viên Hệ Thống', 'admin@company.com', '0901112223', 'Ban Giám Đốc', '{"admin": true, "uploadAll": true, "uploadDepts": [], "viewDraftAll": true, "viewDraftDepts": [], "viewApprovedAll": true, "viewApprovedDepts": [], "downloadAll": true, "downloadDepts": []}')
ON DUPLICATE KEY UPDATE name=name;

INSERT INTO workflows (id, name, steps) VALUES
('WF_1STEP', 'Quy trình 1 bước (Lãnh đạo duyệt)', '[{"order": 1, "name": "Phê duyệt"}]'),
('WF_2STEP', 'Quy trình 2 bước (Trưởng phòng -> BGD)', '[{"order": 1, "name": "Trưởng Phòng"}, {"order": 2, "name": "Ban Giám Đốc"}]')
ON DUPLICATE KEY UPDATE name=name;

INSERT INTO sync_versions (table_name, version) VALUES
('users', 1), ('depts', 1), ('cats', 1), ('workflows', 1),
('deptWorkflows', 1), ('emailConfig', 1), ('ldapConfig', 1),
('docUploadConfig', 1), ('contractUploadConfig', 1)
ON DUPLICATE KEY UPDATE table_name=table_name;