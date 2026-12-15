-- Cho 15 tai khoan @fuku.vn dang nhap thang (khong bat doi mat khau lan dau)
UPDATE dbo.UserAccounts
SET force_password_reset = 0,
    last_login_at = ISNULL(last_login_at, SYSDATETIME()),
    is_active = 1,
    email_verified = 1,
    updated_at = SYSDATETIME()
WHERE email LIKE N'%@fuku.vn';

SELECT user_id, email, role_id, is_active, email_verified, force_password_reset, last_login_at
FROM dbo.UserAccounts WHERE email LIKE N'%@fuku.vn' ORDER BY role_id DESC, email;
