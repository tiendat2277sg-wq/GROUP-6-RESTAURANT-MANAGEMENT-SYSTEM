// Hoi quy duyet / tu choi yeu cau sua dat ban: Node b3a16c6 (checkout co lap) doi chieu C# (ReservationNativeDecision=true).
// CHUA CHAY: file nay duoc viet khi khong co dotnet/SQL Server. Chay:
//   node backend-cs/test-edit-decision.cjs --baseline <thu-muc-checkout-b3a16c6>
// <thu-muc-checkout-b3a16c6> = `git worktree add <dir> b3a16c6` + `npm ci` trong <dir>/backend (hoac <dir> neu monorepo root co node_modules).
// Moi database la FukuCsDecision_<hex>, bi xoa cuoi lan chay. Email di vao hop thu local, khong gui that.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');

const root = path.resolve(__dirname, '..');
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const baseline = arg('--baseline') || process.env.FUKU_BASELINE_DIR;
if (!baseline || !fs.existsSync(path.join(baseline, 'backend/src/index.js'))) {
    console.error('BLOCKED: can --baseline <checkout day du source Node tai b3a16c615525b2fc1f03fcdcbe42dde2003cba34>.');
    process.exit(2);
}
const db = 'FukuCsDecision_' + randomBytes(6).toString('hex');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fuku-decision-'));
const schema = path.join(temp, 'fixture.sql');
const mailbox = path.join(temp, 'mail');
const children = [];
const nodeUrl = 'http://127.0.0.1:5296', csUrl = 'http://127.0.0.1:5297', socketUrl = 'http://127.0.0.1:5298';
const env = {
    ...process.env, PORT: '5296', JWT_SECRET: randomBytes(32).toString('hex'),
    DB_SERVER: 'localhost', DB_DATABASE: db, DB_TRUSTED_CONNECTION: 'true', DB_ENCRYPT: 'false',
    LAZY_MAINTENANCE: 'off', DOTNET_ROLL_FORWARD: 'LatestMajor', SMTP_HOST: '', LOCAL_MAIL_DIR: mailbox, REDIS_URL: '',
    LOCAL_ONLY: 'true', PAYOS_CLIENT_ID: '', PAYOS_API_KEY: '', PAYOS_CHECKSUM_KEY: '',
    RESERVATION_REALTIME_KEY: randomBytes(32).toString('hex'), RESERVATION_REALTIME_URL: socketUrl,
    ReservationNativeDecision: 'true', ReverseProxy__Clusters__node__Destinations__d1__Address: 'http://127.0.0.1:1/',
};
const sql = (...a) => execFileSync('sqlcmd', ['-S', 'localhost', '-E', '-C', '-I', '-b', '-f', '65001', ...a], { encoding: 'utf8', maxBuffer: 8 << 20 });
function query(statement) {
    const file = path.join(temp, 'query.sql');
    fs.writeFileSync(file, 'SET NOCOUNT ON; ' + statement);
    try {
        return sql('-d', db, '-h', '-1', '-W', '-i', file).trim();
    } finally {
        fs.unlinkSync(file);
    }
}
async function ready(url) {
    for (let i = 0; i < 120; i++) {
        try { if ((await fetch(url, { signal: AbortSignal.timeout(450) })).ok) return; } catch {}
        await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('Backend did not start: ' + url);
}
async function call(base, route, token, body) {
    const response = await fetch(base + route, { method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    return [response.status, await response.json().catch(() => ({}))];
}
const results = [];
const record = (id, label, ok) => { results.push([id, label, ok]); console.log((ok ? 'PASS ' : 'FAIL ') + id + ' ' + label); };

async function main() {
    try {
        fs.writeFileSync(schema, fs.readFileSync(path.join(root, 'database/System_Restaurant.sql'), 'utf8').replaceAll('System_Restaurant', db));
        sql('-i', schema);
        const migration = fs.readFileSync(path.join(root, 'database/2026-11-08-payment-intents.sql'), 'utf8');
        query(migration.slice(0, migration.indexOf('-- Remove previously')) + ' COMMIT;');
        query("IF COL_LENGTH('dbo.Reservations','payos_access_token') IS NULL ALTER TABLE dbo.Reservations ADD payos_access_token varchar(64) NULL;");
        query("IF NOT EXISTS (SELECT 1 FROM dbo.PaymentMethods WHERE method_name=N'payOS') INSERT dbo.PaymentMethods(method_name) VALUES(N'payOS');");
        const opts = { env, stdio: process.argv.includes('--verbose') ? 'inherit' : 'ignore', windowsHide: true };
        children.push(spawn(process.execPath, [path.join(baseline, 'backend/src/index.js'), '--local-only'], { ...opts, cwd: baseline }));
        children.push(spawn(process.execPath, ['backend/src/index.js', '--local-only'], { ...opts, env: { ...env, PORT: '5298' }, cwd: root }));
        const csDir = path.join(__dirname, 'Fuku.Api');
        children.push(spawn('dotnet', [path.join(csDir, 'bin/Debug/net8.0/Fuku.Api.dll'), '--urls', csUrl], { ...opts, cwd: csDir }));
        await Promise.all([ready(nodeUrl + '/health'), ready(csUrl + '/healthz'), ready(socketUrl + '/health')]);

        const user = (role, name) => Number(query(`INSERT dbo.UserAccounts(role_id,full_name,email,password_hash) OUTPUT inserted.user_id
            VALUES(${role},N'${name}',N'${name.toLowerCase()}@example.invalid',N'fixture');`));
        const tokenOf = (id, role) => jwt.sign({ user_id: id, role_id: role, sessionVersion: 0 }, env.JWT_SECRET, { expiresIn: '20m' });
        const staffA = user(2, 'QA-StaffA'), staffB = user(2, 'QA-StaffB'), manager = user(3, 'QA-Manager');
        const tokens = { staffA: tokenOf(staffA, 2), staffB: tokenOf(staffB, 2), manager: tokenOf(manager, 3) };
        const [tableA, tableB, tableC] = query(`SELECT TOP (3) CAST(t.table_id AS varchar(10)) FROM dbo.RestaurantTables t
            JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE a.area_name=N'Standard Area' AND a.is_active=1
              AND t.capacity>=4 AND t.table_status<>N'Inactive' ORDER BY t.table_id;`).split(/\s+/).map(Number);
        assert(tableA > 0 && tableB > 0 && tableC > 0, 'Can it nhat 3 ban Standard Area suc chua >= 4');
        const dish = query('SELECT TOP (1) CAST(dish_id AS varchar(10)) + N\'|\' + CAST(CAST(price AS int) AS varchar(12)) FROM dbo.Dishes WHERE is_available=1 AND price>0 ORDER BY dish_id;').split('|').map(Number);
        const [dishId, dishPrice] = dish;
        let counter = 0;

        // Moi fixture o mot ngay rieng de Node va C# khong tranh ban cua nhau.
        function fixture(kind, { manager: managerPath = false, blocker = false } = {}) {
            const day = new Date(Date.now() + (20 + counter++) * 86400000).toISOString().slice(0, 10);
            const customer = Number(query(`INSERT dbo.UserAccounts(role_id,full_name,email,password_hash) OUTPUT inserted.user_id
                VALUES(1,N'QA-Cust${counter}',N'qa-decision-${counter}@example.invalid',N'fixture');`));
            const start = `${day}T18:00:00`, end = `${day}T20:00:00`, newStart = `${day}T19:00:00`, newEnd = `${day}T21:00:00`;
            const changes = {
                time: { reservation_start_at: newStart + '+07:00', reservation_end_at: newEnd + '+07:00' },
                party: { guest_count: 3 }, table: { table_ids: [tableB] }, phone: { contact_phone: '0912345678' },
                preorder: { preorder_items: [{ dish_id: dishId, quantity: 1 }] },
                upgrade: { preorder_items: [{ dish_id: dishId, quantity: 1 }],
                    upgrade_payment: { upgrade_amount: Math.round(dishPrice * 0.3), payment_status: 'PAID', transaction_ref: 'PAYOS:QA' + counter } },
            }[kind];
            const type = { time: 'TimeChange', party: 'PartySizeChange', table: 'TableChange' }[kind] || 'edit';
            const financial = kind === 'upgrade';
            const id = Number(query(`INSERT dbo.Reservations(customer_id,contact_name,contact_email,contact_phone,reservation_start_at,reservation_end_at,
                    guest_count,reservation_status,deposit_amount,final_total,pending_changes_json,request_type)
                OUTPUT inserted.reservation_id VALUES(${customer},N'QA-Cust${counter}',N'qa-decision-${counter}@example.invalid',N'0900000000',
                    '${start}','${end}',2,N'Await Check-in',20000,0,N'${JSON.stringify(changes)}',N'edit');`));
            query(`INSERT dbo.ReservationTables(reservation_id,table_id) VALUES(${id},${tableA});
                INSERT dbo.Payments(reservation_id,payment_method_id,amount_paid,payment_status)
                  SELECT TOP (1) ${id},payment_method_id,20000,N'Completed' FROM dbo.PaymentMethods ORDER BY payment_method_id;`);
            const requestId = Number(query(`INSERT dbo.ReservationChangeRequests(reservation_id,requested_by_customer_id,request_type,requested_table_id,
                    requested_party_size,requested_start_at,requested_end_at,reason,request_status,requires_financial_approval)
                OUTPUT inserted.request_id VALUES(${id},${customer},N'${type}',${kind === 'table' ? tableB : 'NULL'},${kind === 'party' ? 3 : 'NULL'},
                    ${kind === 'time' ? `'${newStart}'` : 'NULL'},${kind === 'time' ? `'${newEnd}'` : 'NULL'},
                    N'${JSON.stringify({ changes, source: 'customer_portal' })}',N'Pending',${financial ? 1 : 0});`));
            if (blocker) query(`INSERT dbo.Reservations(contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status)
                VALUES(N'QA-Blocker','${start}','${end}',2,N'Await Check-in');
                INSERT dbo.ReservationTables(reservation_id,table_id) SELECT SCOPE_IDENTITY(),${tableB};`);
            return { id, requestId, customer, day };
        }
        function snapshot(f) {
            return query(`SELECT CONCAT(r.reservation_status,'|',CONVERT(varchar(19),r.reservation_start_at,126),'|',CONVERT(varchar(19),r.reservation_end_at,126),
                '|',r.guest_count,'|',COALESCE(r.contact_phone,''),'|',r.deposit_amount,'|',r.final_total,'|',IIF(r.pending_changes_json IS NULL,'clear','pending'),
                '|',(SELECT STRING_AGG(CAST(table_id AS varchar(10)),',') WITHIN GROUP (ORDER BY table_id) FROM dbo.ReservationTables WHERE reservation_id=r.reservation_id),
                '|',COALESCE((SELECT STRING_AGG(CONCAT(dish_id,'x',quantity),',') WITHIN GROUP (ORDER BY dish_id) FROM dbo.PreorderItems WHERE reservation_id=r.reservation_id),''),
                '|',(SELECT request_status FROM dbo.ReservationChangeRequests WHERE request_id=${f.requestId}),
                '|payments=',(SELECT COUNT(*) FROM dbo.Payments WHERE reservation_id=r.reservation_id),
                '|audit=',(SELECT COUNT(*) FROM dbo.AuditLogs WHERE (target_table=N'ReservationChangeRequests' AND target_id=${f.requestId})
                    OR (target_table=N'Reservations' AND target_id=r.reservation_id AND action_name LIKE N'MANAGER[_]%')),
                '|notif=',(SELECT COUNT(*) FROM dbo.Notifications WHERE user_id=r.customer_id AND notification_type=N'Booking Changed'))
                FROM dbo.Reservations r WHERE r.reservation_id=${f.id};`).replaceAll(f.day, 'D');
        }
        const staffRoute = f => `/api/staff/reservation-requests/${f.requestId}/resolve`;
        const staffByReservation = f => `/api/staff/reservations/${f.id}/resolve-change`;
        const managerRoute = f => `/api/manager/reservations/${f.id}/resolve-edit`;
        const norm = ([status, body]) => [status, JSON.parse(JSON.stringify(body, (k, v) => {
            if (k === 'reservation_id' || k === 'applied_changes') return undefined;
            if (k === 'message' && typeof v === 'string') return v.replace(/reservation #\d+/i, 'reservation #QA');
            return v;
        }))];

        // Doi chieu Node/C# theo cap fixture. expectStatus la ket qua Node b3a16c6 (baseline).
        async function parity(id, label, kind, opts, run, expectStatus) {
            const n = fixture(kind, opts), c = fixture(kind, opts);
            const [nr, cr] = [await run(nodeUrl, n), await run(csUrl, c)];
            try {
                assert.equal(nr[0], expectStatus, 'Node status ' + JSON.stringify(nr));
                assert.deepEqual(norm(cr), norm(nr), 'HTTP body');
                assert.equal(snapshot(c), snapshot(n), 'DB state');
                record(id, label, true);
            } catch (e) { console.error(id, e.message, '\n node:', snapshot(n), '\n cs  :', snapshot(c)); record(id, label, false); }
            return [n, c];
        }
        const staffDo = (decision, route = staffRoute, token = tokens.staffA) => (base, f) => call(base, route(f), token, { decision, staff_note: 'QA' });
        const managerDo = (decision) => (base, f) => call(base, managerRoute(f), tokens.manager, { decision, reject_reason: 'QA-reason' });

        // ---- Staff
        await parity('S01', 'Staff duyet doi gio', 'time', {}, staffDo('confirm'), 200);
        await parity('S02', 'Staff duyet doi so khach', 'party', {}, staffDo('confirm'), 200);
        await parity('S03', 'Staff duyet doi ban', 'table', {}, staffDo('confirm'), 200);
        await parity('S04', 'Staff duyet doi SDT (tuyen theo reservation)', 'phone', {}, staffDo('confirm', staffByReservation), 200);
        await parity('S05', 'Staff tu choi: du lieu dat ban giu nguyen', 'time', {}, staffDo('reject'), 200);
        const [n6, c6] = await parity('S06', 'Staff duyet doi ban vua bi giu: SLOT_CONFLICT, khong ghi gi', 'table', { blocker: true }, staffDo('confirm'), 409);
        {
            const [n, c] = [fixture('time'), fixture('time')];
            for (const [base, f] of [[nodeUrl, n], [csUrl, c]]) { await call(base, staffRoute(f), tokens.staffA, { decision: 'confirm' }); }
            const before = [snapshot(n), snapshot(c)];
            const again = [await call(nodeUrl, staffRoute(n), tokens.staffA, { decision: 'confirm' }), await call(csUrl, staffRoute(c), tokens.staffA, { decision: 'confirm' })];
            const ok = again[0][0] === 409 && again[1][0] === 409 && again[1][1].code === 'ALREADY_RESOLVED' && snapshot(n) === before[0] && snapshot(c) === before[1] && before[0] === before[1];
            record('S07', 'Duyet lap: 409 ALREADY_RESOLVED, khong them payment/audit/notification', ok);
        }
        for (const [label, base] of [['Node', nodeUrl], ['C#', csUrl]]) {
            const f = fixture('time');
            const both = await Promise.all([call(base, staffRoute(f), tokens.staffA, { decision: 'confirm' }), call(base, staffRoute(f), tokens.staffB, { decision: 'confirm' })]);
            const once = /\|audit=1\|notif=1$/.test(snapshot(f));
            record('S08-' + label, 'Hai nhan vien duyet cung luc: 1x200 + 1x409, audit/notification ghi 1 lan',
                both.map(([s]) => s).sort().join() === '200,409' && once);
        }
        await parity('S09', 'Staff khong duyet yeu cau co thanh toan (can Manager)', 'upgrade', {}, staffDo('confirm'), 403);
        {   // KHAC BIET CO CHU Y so voi Node: C# chan duyet khi yeu cau lam tang coc ma khong co thanh toan.
            const [n, c] = [fixture('preorder'), fixture('preorder')];
            const cBefore = snapshot(c);
            const [nr, cr] = [await call(nodeUrl, staffRoute(n), tokens.staffA, { decision: 'confirm' }), await call(csUrl, staffRoute(c), tokens.staffA, { decision: 'confirm' })];
            record('S10', 'Staff duyet thay doi mon lam tang coc: C# 409 DEPOSIT_CHANGED va giu nguyen (Node b3a16c6 tra ' + nr[0] + ')',
                cr[0] === 409 && cr[1].code === 'DEPOSIT_CHANGED' && snapshot(c) === cBefore);
        }

        // ---- Manager
        await parity('M01', 'Manager duyet doi gio', 'time', { manager: true }, managerDo('confirm'), 200);
        await parity('M02', 'Manager duyet doi ban', 'table', { manager: true }, managerDo('confirm'), 200);
        await parity('M03', 'Manager duyet doi ban vua bi giu: SLOT_CONFLICT', 'table', { manager: true, blocker: true }, managerDo('confirm'), 409);
        await parity('M04', 'Manager duyet them mon + coc bo sung: 1 payment', 'upgrade', { manager: true }, managerDo('confirm'), 200);
        await parity('M05', 'Manager tu choi: du lieu dat ban giu nguyen', 'time', { manager: true }, managerDo('reject'), 200);
        {
            const [n, c] = [fixture('upgrade', { manager: true }), fixture('upgrade', { manager: true })];
            for (const [base, f] of [[nodeUrl, n], [csUrl, c]]) await call(base, managerRoute(f), tokens.manager, { decision: 'confirm' });
            const before = [snapshot(n), snapshot(c)];
            const again = [await call(nodeUrl, managerRoute(n), tokens.manager, { decision: 'confirm' }), await call(csUrl, managerRoute(c), tokens.manager, { decision: 'confirm' })];
            record('M06', 'Manager duyet lap: 409, khong them payment/audit', again[0][0] === 409 && again[1][0] === 409 && snapshot(c) === before[1] && before[0] === before[1]);
        }
        {
            const f = fixture('upgrade', { manager: true });
            const both = await Promise.all([call(csUrl, managerRoute(f), tokens.manager, { decision: 'confirm' }), call(csUrl, managerRoute(f), tokens.manager, { decision: 'confirm' })]);
            record('M07', 'Hai Manager duyet cung luc (C#): chi 1 payment', /\|payments=2\|/.test(snapshot(f)) && both.map(([s]) => s).sort().join() === '200,409');
        }

        // ---- Route theo ma yeu cau (/manager/reservation-requests/:id/approve|reject) + huy
        // Fixture can request_status PendingManagerApproval; yeu cau huy co request_type 'cancel'.
        const asRequest = (f, type) => query(`UPDATE dbo.ReservationChangeRequests SET request_status=N'PendingManagerApproval'${type ? `, request_type=N'${type}'` : ''}
            WHERE request_id=${f.requestId};${type === 'cancel' ? `UPDATE dbo.Reservations SET request_type=N'cancel',has_pending_request=1,pending_changes_json=N'{"cancel_reason":"QA"}' WHERE reservation_id=${f.id};` : ''}`);
        const reqRoute = (f, verb) => `/api/manager/reservation-requests/${f.requestId}/${verb}`;
        const reqDo = (verb, body) => (base, f) => call(base, reqRoute(f, verb), tokens.manager, body);
        async function requestParity(id, label, kind, verb, body, expected, opts = {}) {
            const [n, c] = [fixture(kind, opts), fixture(kind, opts)];
            for (const f of [n, c]) asRequest(f, opts.type);
            const [nr, cr] = [await reqDo(verb, body)(nodeUrl, n), await reqDo(verb, body)(csUrl, c)];
            try {
                assert.equal(nr[0], expected, 'Node status ' + nr[0]); assert.equal(cr[0], expected, 'C# status ' + cr[0]);
                if (expected === 200) assert.equal(snapshot(c), snapshot(n), 'DB state');
                record(id, label, true);
            } catch (e) { console.error(id, e.message, '\n node:', snapshot(n), '\n cs  :', snapshot(c)); record(id, label, false); }
        }
        await requestParity('Q01', 'Manager duyet theo ma yeu cau: doi gio', 'time', 'approve', { reason: 'QA' }, 200);
        await requestParity('Q02', 'Manager tu choi theo ma yeu cau: giu nguyen du lieu', 'time', 'reject', { reason: 'QA' }, 200);
        await requestParity('Q03', 'Thieu ly do: 400 REASON_REQUIRED', 'time', 'approve', {}, 400);
        await requestParity('Q04', 'Manager duyet huy theo ma yeu cau (huy + hoan coc cho)', 'time', 'approve', { reason: 'QA' }, 200, { type: 'cancel' });
        {   // Khac biet co chu y: C# kiem tra lai ban dich o duong nay, Node thi khong.
            const [n, c] = [fixture('table', { blocker: true }), fixture('table', { blocker: true })];
            asRequest(c);
            const before = snapshot(c);
            const cr = await reqDo('approve', { reason: 'QA' })(csUrl, c);
            record('Q05', 'Duyet doi ban vua bi giu: C# 409 SLOT_CONFLICT va giu nguyen (Node khong kiem tra)', cr[0] === 409 && cr[1].code === 'SLOT_CONFLICT' && snapshot(c) === before);
        }
        {
            const f = fixture('time'); asRequest(f);
            await reqDo('approve', { reason: 'QA' })(csUrl, f);
            const before = snapshot(f);
            const again = await reqDo('approve', { reason: 'QA' })(csUrl, f);
            record('Q06', 'Duyet lap theo ma yeu cau: 409 WRONG_STATE, khong ghi them', again[0] === 409 && again[1].code === 'WRONG_STATE' && snapshot(f) === before);
        }
        {   // resolve-edit voi yeu cau huy (truoc day 501)
            const [n, c] = [fixture('time', { manager: true }), fixture('time', { manager: true })];
            for (const f of [n, c]) query(`UPDATE dbo.Reservations SET request_type=N'cancel',pending_changes_json=N'{"cancel_reason":"QA"}' WHERE reservation_id=${f.id};`);
            const [nr, cr] = [await call(nodeUrl, managerRoute(n), tokens.manager, { decision: 'confirm' }), await call(csUrl, managerRoute(c), tokens.manager, { decision: 'confirm' })];
            record('M08', 'Manager duyet yeu cau huy qua resolve-edit: Cancelled, nha ban', nr[0] === 200 && cr[0] === 200 && snapshot(c) === snapshot(n));
        }
        {   // contact_phone: Node bo qua (loi), C# ap dung - chu y khac biet, khong so khop DB
            const f = fixture('phone', { manager: true });
            const r = await call(csUrl, managerRoute(f), tokens.manager, { decision: 'confirm' });
            record('M09', 'Manager duyet doi SDT: C# ap dung contact_phone', r[0] === 200 && /\|0912345678\|/.test(snapshot(f)));
        }
        // Outbox: ca "cau noi tat roi bat lai" chua duoc viet thanh test tu dong (can dung/khoi dong lai 5298). Xem README-decision.md.

        // ---- Su kien realtime + email (cau noi Node, nhan qua Socket.IO that)
        const sockets = [];
        const connect = (userId, role) => new Promise((resolve, reject) => {
            const s = io(socketUrl, { auth: { token: tokenOf(userId, role) }, transports: ['websocket'], reconnection: false, autoConnect: false });
            sockets.push(s); s.once('connect', () => resolve(s)); s.once('connect_error', reject); s.connect();
        });
        try {
            const f = fixture('time');
            const staffSock = await connect(staffB, 2), managerSock = await connect(manager, 3);
            const customerSock = await connect(f.customer, 1);
            const stranger = await connect(user(1, 'QA-Stranger'), 1);
            let leaked = false; stranger.on('reservation:request_resolved', () => { leaked = true; });
            await new Promise(r => setTimeout(r, 200));
            const wait = (s, name) => new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('Missing ' + name)), 5000); s.once(name, p => { clearTimeout(t); resolve(p); }); });
            const events = Promise.all([wait(staffSock, 'reservation:request_resolved'), wait(managerSock, 'reservation:request_resolved'), wait(customerSock, 'reservation:request_resolved')]);
            assert.equal((await call(csUrl, staffRoute(f), tokens.staffA, { decision: 'confirm' }))[0], 200);
            const [forStaff, forManager, forCustomer] = await events;
            assert.deepEqual(forStaff, forManager);
            assert.equal(forCustomer.decision, 'StaffResolved');
            await new Promise(r => setTimeout(r, 400));
            const mails = fs.readdirSync(mailbox).map(x => JSON.parse(fs.readFileSync(path.join(mailbox, x), 'utf8')))
                .filter(m => String(m.subject).includes('#' + String(f.id).padStart(6, '0')));
            record('R01', 'Staff/Manager/khach nhan reservation:request_resolved, nguoi la khong nhan, 1 email', !leaked && mails.length === 1);
        } catch (e) { console.error('R01', e.message); record('R01', 'Su kien + email', false); }
        finally { sockets.forEach(s => s.disconnect()); }
    } finally {
        children.forEach(c => c.kill());
        try {
            assert.match(db, /^FukuCsDecision_[a-f0-9]{12}$/);
            sql('-d', 'master', '-Q', `IF DB_ID(N'${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}]; END`);
        } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    }
    const failed = results.filter(r => !r[2]);
    console.log(`\n${results.length - failed.length}/${results.length} ca dat`);
    if (failed.length) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
