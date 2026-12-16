const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');

const root = path.resolve(__dirname, '..');
const db = 'FukuCsAbort_' + randomBytes(6).toString('hex');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fuku-abort-'));
const schema = path.join(temp, 'fixture.sql');
const mailbox = path.join(temp, 'mail');
const children = [];
const nodeUrl = 'http://127.0.0.1:5196';
const csUrl = 'http://127.0.0.1:5197';
const socketUrl = 'http://127.0.0.1:5198';
const baselineIndex = path.join(root, 'backend/src', `.qa-b3a16c6-${process.pid}.js`);
const mockGateway = process.argv.includes('--mock-gateway');
const fakeKey = mockGateway ? 'fixture-only-no-payment' : '';
const env = {
    ...process.env,
    PORT: '5196',
    JWT_SECRET: randomBytes(32).toString('hex'),
    DB_SERVER: 'localhost',
    DB_DATABASE: db,
    DB_TRUSTED_CONNECTION: 'true',
    DB_ENCRYPT: 'false',
    LAZY_MAINTENANCE: 'off',
    DOTNET_ROLL_FORWARD: 'LatestMajor',
    SMTP_HOST: '',
    LOCAL_MAIL_DIR: mailbox,
    REDIS_URL: '',
    LOCAL_ONLY: 'true',
    PAYOS_CLIENT_ID: fakeKey,
    PAYOS_API_KEY: fakeKey,
    PAYOS_CHECKSUM_KEY: fakeKey,
    RESERVATION_REALTIME_KEY: randomBytes(32).toString('hex'),
    RESERVATION_REALTIME_URL: socketUrl,
    ReservationNativeRequestEdit: 'true',
    ReverseProxy__Clusters__node__Destinations__d1__Address: 'http://127.0.0.1:1/',
};

function sql(...args) {
    return execFileSync('sqlcmd', ['-S', 'localhost', '-E', '-C', '-I', '-b', '-f', '65001', ...args],
        { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}
function query(statement) {
    return sql('-d', db, '-h', '-1', '-W', '-Q', 'SET NOCOUNT ON; ' + statement).trim();
}
async function ready(url) {
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            if ((await fetch(url, { signal: AbortSignal.timeout(450) })).ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('Backend did not start: ' + url);
}
async function abort(url, id, token) {
    const response = await fetch(url + '/api/reservations/' + id + '/abort-payment', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: token }),
        signal: AbortSignal.timeout(10000),
    });
    return [response.status, await response.json()];
}

async function main() {
    try {
        fs.writeFileSync(schema, fs.readFileSync(path.join(root, 'database/System_Restaurant.sql'), 'utf8')
            .replaceAll('System_Restaurant', db));
        sql('-i', schema);
        const options = { env, stdio: 'ignore', windowsHide: true };
        fs.writeFileSync(baselineIndex, execFileSync('git', ['show', 'b3a16c6:backend/src/index.js'], { cwd: root }),
            { flag: 'wx' });
        children.push(spawn(process.execPath, [baselineIndex, '--local-only'], { ...options, cwd: root }));
        if (process.argv.includes('--hold-race'))
            children.push(spawn(process.execPath, ['backend/src/index.js', '--local-only'],
                { ...options, env: { ...env, PORT: '5198' }, cwd: root }));
        const csDir = path.join(__dirname, 'Fuku.Api');
        children.push(spawn('dotnet', [path.join(csDir, 'bin/Debug/net8.0/Fuku.Api.dll'), '--urls', csUrl],
            { ...options, cwd: csDir }));
        await Promise.all([ready(nodeUrl + '/health'), ready(csUrl + '/healthz')]);
        if (process.argv.includes('--hold-race')) await ready(socketUrl + '/health');
        query("IF COL_LENGTH('dbo.Reservations','payos_access_token') IS NULL ALTER TABLE dbo.Reservations ADD payos_access_token varchar(64) NULL;");
        const customer = Number(query("INSERT dbo.UserAccounts(role_id,full_name,email,password_hash) OUTPUT inserted.user_id SELECT role_id,N'QA-Abort',N'qa-abort@example.invalid',N'fixture' FROM dbo.Roles WHERE role_name=N'Customer';"));
        const promotion = Number(query("INSERT dbo.Promotions(promotion_name,discount_type,discount_value,start_at,end_at) OUTPUT inserted.promotion_id VALUES(N'QA-Abort',N'Fixed',1000,'2026-01-01','2030-01-01');"));
        assert(customer > 0 && promotion > 0);
        if (mockGateway) {
            const migration = fs.readFileSync(path.join(root, 'database/2026-11-08-payment-intents.sql'), 'utf8');
            query(migration.slice(0, migration.indexOf('-- Remove previously')) + ' COMMIT;');
        }

        function fixture(state, paid, expired) {
            const token = randomBytes(32).toString('hex');
            const id = Number(query(`
                INSERT dbo.Reservations(customer_id,contact_name,reservation_start_at,reservation_end_at,guest_count,reservation_status,payos_access_token)
                OUTPUT inserted.reservation_id VALUES(${customer},N'QA-Abort','2027-01-01T18:00:00','2027-01-01T19:00:00',2,N'${state}','${token}');
            `));
            assert.ok(id > 0);
            const date = expired ? '2000-01-01' : '2099-01-01';
            query(`
                INSERT dbo.CustomerPromotions(customer_id,promotion_id,points_spent,promo_code,status,expires_at,used_at,used_in_reservation_id)
                VALUES(${customer},${promotion},10,N'QA-ABORT-${id}',N'used','${date}',SYSDATETIME(),${id});
                ${paid ? `INSERT dbo.Payments(reservation_id,payment_method_id,amount_paid,payment_status)
                    SELECT TOP (1) ${id},payment_method_id,20000,N'Completed' FROM dbo.PaymentMethods ORDER BY payment_method_id;` : ''}
            `);
            return { id, token };
        }
        function stateOf(id) {
            return query(`
                SELECT CONCAT(r.reservation_status, '|', cp.status, '|',
                    CASE WHEN cp.used_in_reservation_id IS NULL THEN 'released' ELSE 'attached' END, '|',
                    CASE WHEN cp.used_at IS NULL THEN 'cleared' ELSE 'recorded' END, '|',
                    (SELECT COUNT(*) FROM dbo.Payments p WHERE p.reservation_id=r.reservation_id AND p.payment_status=N'Completed'), '|',
                    (SELECT COUNT(*) FROM dbo.ReservationTimelines rt WHERE rt.reservation_id=r.reservation_id AND rt.event_type=N'PAYMENT_FAILED'))
                FROM dbo.Reservations r JOIN dbo.CustomerPromotions cp ON cp.promo_code=CONCAT('QA-ABORT-',r.reservation_id)
                WHERE r.reservation_id=${id};
            `);
        }
        for (const scenario of [
            ['valid voucher without deposit', 'Awaiting Deposit', false, false, 200, 'Cancelled|active|released|cleared|0|1'],
            ['expired voucher without deposit', 'Awaiting Deposit', false, true, 200, 'Cancelled|expired|released|cleared|0|1'],
            ['completed deposit on a pending hold', 'Awaiting Deposit', true, false, 200, 'Cancelled|used|attached|recorded|1|1'],
            ['confirmed booking with completed deposit', 'Await Check-in', true, false, 400, 'Await Check-in|used|attached|recorded|1|0'],
        ]) {
            const [label, state, paid, expired, status, expected] = scenario;
            const node = fixture(state, paid, expired);
            const cs = fixture(state, paid, expired);
            const nodeResult = await abort(nodeUrl, node.id, node.token);
            const csResult = await abort(csUrl, cs.id, cs.token);
            assert.equal(nodeResult[0], status, label);
            assert.deepEqual(csResult, nodeResult, label);
            assert.equal(stateOf(node.id), expected, label);
            assert.equal(stateOf(cs.id), expected, label);
            console.log(label + ' passed (HTTP ' + status + ')');
        }

        const nodeGuest = fixture('Awaiting Deposit', false, false);
        const csGuest = fixture('Awaiting Deposit', false, false);
        const wrongToken = randomBytes(32).toString('hex');
        const deniedNode = await abort(nodeUrl, nodeGuest.id, wrongToken);
        const deniedCs = await abort(csUrl, csGuest.id, wrongToken);
        assert.equal(deniedNode[0], 404);
        assert.deepEqual(deniedCs, deniedNode);
        const held = 'Awaiting Deposit|used|attached|recorded|0|0';
        assert.equal(stateOf(nodeGuest.id), held);
        assert.equal(stateOf(csGuest.id), held);
        console.log('Wrong guest token preserves the reservation and voucher');

        for (const [url, booking] of [[nodeUrl, nodeGuest], [csUrl, csGuest]]) {
            const attempts = await Promise.all([
                abort(url, booking.id, booking.token),
                abort(url, booking.id, booking.token),
            ]);
            assert.deepEqual(attempts.map(([status]) => status).sort(), [200, 400]);
            assert.equal(stateOf(booking.id), 'Cancelled|active|released|cleared|0|1');
        }
        console.log('Concurrent abort requests release the voucher and write the timeline once');

        const role = Number(query(`SELECT role_id FROM dbo.UserAccounts WHERE user_id=${customer};`));
        const session = jwt.sign({ user_id: customer, role_id: role, sessionVersion: 0 }, env.JWT_SECRET);
        const regularDish = Number(query(`
            SELECT TOP (1) d.dish_id FROM dbo.Dishes d
            LEFT JOIN dbo.MenuCategories c ON c.category_id=d.category_id
            WHERE d.is_available=1 AND d.dish_name NOT LIKE N'%omakase%'
                AND COALESCE(c.category_name,N'') NOT LIKE N'%omakase%'
            ORDER BY d.dish_id;`));
        const counterDish = Number(query(`
            SELECT TOP (1) d.dish_id FROM dbo.Dishes d
            LEFT JOIN dbo.MenuCategories c ON c.category_id=d.category_id
            WHERE d.is_available=1 AND (d.dish_name LIKE N'%omakase%' OR c.category_name LIKE N'%omakase%')
            ORDER BY d.dish_id;`));
        assert(regularDish > 0 && counterDish > 0);
        const nodeBooking = fixture('Awaiting Deposit', false, false);
        const csBooking = fixture('Awaiting Deposit', false, false);
        function preorderRows(id) {
            return query(`SELECT CONCAT(dish_id,'|',quantity,'|',unit_price,'|',notes)
                FROM dbo.PreorderItems WHERE reservation_id=${id} ORDER BY dish_id;`);
        }
        async function preorder(url, id, items, token) {
            const headers = { 'Content-Type': 'application/json' };
            if (token) headers.Authorization = 'Bearer ' + token;
            const response = await fetch(url + '/api/reservations/' + id + '/preorder', {
                method: 'POST', headers, body: JSON.stringify({ items }), signal: AbortSignal.timeout(10000),
            });
            const body = await response.json();
            if (body.reservation_id === id) delete body.reservation_id;
            return [response.status, body];
        }
        for (const [label, items, token, code, preserved] of [
            ['requires the customer session', [], null, 401, true],
            ['saves and aggregates duplicate dishes', [
                { dish_id: regularDish, quantity: 2.8, notes: 'QA-first' },
                { dish_id: regularDish, quantity: 1, notes: 'QA-second' },
            ], session, 200, false],
            ['rejects an Omakase set on a regular reservation', [{ dish_id: counterDish, quantity: 1 }], session, 400, true],
            ['rejects unknown dishes without clearing the old selection', [{ dish_id: 2147483647, quantity: 1 }], session, 400, true],
            ['clears the preorder', [], session, 200, false],
        ]) {
            const before = preorderRows(csBooking.id);
            const nodeResult = await preorder(nodeUrl, nodeBooking.id, items, token);
            const csResult = await preorder(csUrl, csBooking.id, items, token);
            assert.equal(nodeResult[0], code, label);
            assert.deepEqual(csResult, nodeResult, label);
            assert.equal(preorderRows(csBooking.id), preorderRows(nodeBooking.id), label);
            if (preserved) assert.equal(preorderRows(csBooking.id), before, label);
            if (label.startsWith('saves')) assert.match(preorderRows(csBooking.id), /\|3\|.*\|QA-first$/);
            if (label.startsWith('clears')) assert.equal(preorderRows(csBooking.id), '');
            console.log('Preorder ' + label + ' (HTTP ' + code + ')');
        }
        const nodeQuote = fixture('Await Check-in', true, false);
        const csQuote = fixture('Await Check-in', true, false);
        async function quote(url, id, changes) {
            const response = await fetch(url + '/api/reservations/' + id + '/upgrade-quote', {
                method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session },
                body: JSON.stringify({ changes }), signal: AbortSignal.timeout(10000),
            });
            const body = await response.json();
            if (body.data?.reservation_id === id) delete body.data.reservation_id;
            return [response.status, body];
        }
        for (const [label, changes, code] of [
            ['keeps a contact-only change free', { contact_phone: '0900000000' }, 200],
            ['keeps an unchanged standard-area deposit covered', { guest_count: 2 }, 200],
            ['requires a configured gateway for additional food deposit', { preorder_items: [
                { dish_id: regularDish, quantity: 3 },
            ] }, mockGateway ? 200 : 503],
            ['rejects a null preorder list', { preorder_items: null }, 400],
            ['rejects a zero guest count', { guest_count: 0 }, 400],
            ['rejects an empty table selection', { table_ids: [] }, 400],
        ]) {
            const nodeResult = await quote(nodeUrl, nodeQuote.id, changes);
            const csResult = await quote(csUrl, csQuote.id, changes);
            assert.equal(nodeResult[0], code, label);
            if (mockGateway && nodeResult[1].data?.requires_payment) {
                for (const [url, booking, result] of [[nodeUrl, nodeQuote, nodeResult], [csUrl, csQuote, csResult]]) {
                    const data = result[1].data;
                    const intent = data.upgrade_order_code;
                    assert.match(intent, /^UPG[A-F0-9]{24}$/);
                    assert.equal((await quote(url, booking.id, changes))[1].data.upgrade_order_code, intent);
                    assert.equal(Number(query(`SELECT COUNT(*) FROM dbo.CustomerPaymentIntents WHERE reservation_id=${booking.id}
                        AND code='${intent}' AND amount=${data.upgrade_amount} AND transfer_ref IS NULL;`)), 1);
                    data.sepay_qr_url = data.sepay_qr_url.replace(intent, 'QA-INTENT');
                    data.upgrade_order_code = 'QA-INTENT';
                }
            }
            assert.deepEqual(csResult, nodeResult, label);
            console.log('Upgrade quote ' + label + ' (HTTP ' + code + ')');
        }
        const tableId = Number(query('SELECT MIN(table_id) FROM dbo.RestaurantTables;'));
        assert(tableId > 0);
        query(`INSERT dbo.ReservationTables(reservation_id,table_id)
                VALUES(${nodeQuote.id},${tableId}),(${csBooking.id},${tableId});`);
        query(`IF COL_LENGTH('dbo.Reservations','vnp_txn_ref') IS NULL
                   ALTER TABLE dbo.Reservations ADD vnp_txn_ref varchar(64) NULL;`);
        query(`UPDATE dbo.Reservations SET vnp_txn_ref='QA-PENDING' WHERE reservation_id=${nodeGuest.id};
                UPDATE dbo.Reservations SET vnp_txn_ref='QA-REDIRECT' WHERE reservation_id=${nodeQuote.id};
                UPDATE dbo.Reservations SET vnp_txn_ref='QA-UNPAID' WHERE reservation_id=${csBooking.id};`);
        async function read(url, endpoint) {
            const response = await fetch(url + '/api/reservations/' + endpoint, {
                redirect: 'manual', signal: AbortSignal.timeout(10000),
            });
            return [response.status, response.status === 302 ? response.headers.get('location') : await response.json()];
        }
        for (const [endpoint, code] of [
            ['table-bookings', 400],
            [`table-bookings?tableId=${tableId}&date=2027-01-01`, 200],
            ['status', 400],
            ['status?txn_ref=QA-NOT-FOUND', 404],
            ['status?txn_ref=QA-PENDING', 200],
            ['status?txn_ref=QA-UNPAID', 200],
            ['status?txn_ref=QA-REDIRECT&source=QA', 302],
        ]) {
            const expected = await read(nodeUrl, endpoint);
            assert.equal(expected[0], code, endpoint);
            assert.deepEqual(await read(csUrl, endpoint), expected, endpoint);
            if (endpoint.startsWith('table-bookings?'))
                assert.deepEqual(expected[1].bookings, [{ start: '2027-01-01T11:00:00.000Z', end: '2027-01-01T12:00:00.000Z' }]);
            console.log('Reservation read ' + endpoint.split('?')[0] + ' (HTTP ' + code + ')');
        }
        const nodeEdit = fixture('Await Check-in', false, false);
        const csEdit = fixture('Await Check-in', false, false);
        async function edit(url, id, changes) {
            const response = await fetch(url + '/api/reservations/' + id + '/request-edit', {
                method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session },
                body: JSON.stringify({ changes }), signal: AbortSignal.timeout(10000),
            });
            const body = await response.json();
            if (response.ok) {
                assert(Number(body.request_id) > 0);
                delete body.request_id;
            }
            return [response.status, body];
        }
        const contactChanges = { contact_phone: ' 0901234567 ', special_request: 'QA-Edit', dining_purpose: 'birthday' };
        for (const [changes, code] of [
            [{ contact_phone: '1' }, 400],
            [{}, 400],
            [{ special_request: 'QA-Edit', deposit_amount: 1 }, 400],
            [contactChanges, 200],
            [contactChanges, 409],
        ]) {
            const expected = await edit(nodeUrl, nodeEdit.id, changes);
            assert.equal(expected[0], code);
            assert.deepEqual(await edit(csUrl, csEdit.id, changes), expected);
        }
        function editState(id) {
            return query(`SELECT CONCAT(r.reservation_status,'|',r.edit_used_count,'|',r.pending_changes_json,'|',
                rcr.request_type,'|',rcr.request_status,'|',rcr.reason,'|',a.new_value_json)
                FROM dbo.Reservations r JOIN dbo.ReservationChangeRequests rcr ON rcr.reservation_id=r.reservation_id
                JOIN dbo.AuditLogs a ON a.target_id=r.reservation_id AND a.action_name=N'CUSTOMER_EDIT_REQUEST'
                WHERE r.reservation_id=${id};`);
        }
        assert.equal(editState(csEdit.id), editState(nodeEdit.id));
        assert.match(editState(csEdit.id), /^Await Check-in\|1\|/);
        console.log('Customer contact edit request and audit matched Node.');
        const nodeTime = fixture('Await Check-in', false, false);
        const csTime = fixture('Await Check-in', false, false);
        const editDate = new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10);
        for (const [changes, code] of [
            [{ reservation_start_at: 'invalid' }, 400],
            [{ reservation_start_at: editDate + 'T16:00:00+07:00' }, 400],
            [{ reservation_start_at: editDate + 'T18:00:00+07:00', reservation_end_at: editDate + 'T18:30:00+07:00' }, 400],
            [{ reservation_start_at: editDate + 'T18:00:00+07:00' }, 200],
        ]) {
            const expected = await edit(nodeUrl, nodeTime.id, changes);
            assert.equal(expected[0], code);
            assert.deepEqual(await edit(csUrl, csTime.id, changes), expected);
        }
        function parsedTimeState(id) {
            const [status, used, pending, type, requestStatus, reason, audit] = editState(id).split('|');
            const dates = query(`SELECT CONCAT(CONVERT(varchar(19),requested_start_at,126),'|',
                COALESCE(CONVERT(varchar(19),requested_end_at,126),'NULL'))
                FROM dbo.ReservationChangeRequests WHERE reservation_id=${id};`);
            return { status, used, pending: JSON.parse(pending), type, requestStatus, reason: JSON.parse(reason),
                audit: JSON.parse(audit), dates };
        }
        assert.deepEqual(parsedTimeState(csTime.id), parsedTimeState(nodeTime.id));
        console.log('Customer time edit validation, pending request and audit matched Node.');
        const editableTable = Number(query(`SELECT TOP (1) t.table_id FROM dbo.RestaurantTables t
            JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id WHERE a.area_name=N'Standard Area'
            AND t.capacity>=2 ORDER BY t.table_id;`));
        for (const [changes, code] of [
            [{ guest_count: 11 }, 400],
            [{ guest_count: 1 }, 200],
            [{ table_ids: [editableTable] }, 200],
            [{ preorder_items: [{ dish_id: regularDish, quantity: 1 }] }, 402],
            [{ preorder_items: [] }, 200],
        ]) {
            const nodeBooking = fixture('Await Check-in', true, false);
            const csBooking = fixture('Await Check-in', true, false);
            const expected = await edit(nodeUrl, nodeBooking.id, changes);
            assert.equal(expected[0], code, JSON.stringify(changes));
            assert.deepEqual(await edit(csUrl, csBooking.id, changes), expected);
            assert.equal(editState(csBooking.id), editState(nodeBooking.id));
        }
        console.log('Customer table, party size and preorder edit requests matched Node.');
        if (mockGateway) {
            const bookings = [fixture('Await Check-in', true, false), fixture('Await Check-in', true, false)];
            const changes = { preorder_items: [{ dish_id: regularDish, quantity: 1 }] };
            for (const [index, url] of [nodeUrl, csUrl].entries()) {
                const booking = bookings[index];
                const [quoteStatus, upgradeQuote] = await quote(url, booking.id, changes);
                assert.equal(quoteStatus, 200);
                const amount = upgradeQuote.data.upgrade_amount;
                assert(amount > 0);
                const code = 'UPG' + randomBytes(12).toString('hex').toUpperCase();
                query(`INSERT dbo.CustomerPaymentIntents(code,customer_id,reservation_id,amount)
                    VALUES('${code}',${customer},${booking.id},${amount + 1});`);
                async function verify() {
                    const response = await fetch(url + '/api/reservations/' + booking.id + '/verify-upgrade', {
                        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session },
                        body: JSON.stringify({ upgrade_order_code: code, pending_changes: changes }),
                        signal: AbortSignal.timeout(10000),
                    });
                    const text = await response.text();
                    return [response.status, text ? JSON.parse(text) : null];
                }
                assert.deepEqual(await verify(), [402, {
                    success: false, code: 'PAYMENT_REQUIRED', message: 'Payment has not been confirmed.',
                }]);
                query(`UPDATE dbo.CustomerPaymentIntents SET transfer_ref=N'QA-EDIT-PAID-${index}' WHERE code='${code}';`);
                assert.deepEqual(await verify(), [402, {
                    success: false, code: 'PAYMENT_REQUIRED',
                    message: 'A confirmed payment matching the current upgrade quote is required.',
                }]);
                assert.equal(editState(booking.id), '');
                query(`UPDATE dbo.CustomerPaymentIntents SET amount=${amount} WHERE code='${code}';`);
                const accepted = await verify();
                assert.equal(accepted[0], 200);
                assert.equal(accepted[1].payment_status, 'PAID');
                const replay = await verify();
                assert.equal(replay[0], 200);
                assert.equal(String(replay[1].request_id), String(accepted[1].request_id));
                const linked = query(`SELECT CONCAT(i.edit_request_id,'|',q.requires_financial_approval,'|',r.edit_used_count,
                    '|',JSON_VALUE(r.pending_changes_json,'$.upgrade_payment.upgrade_amount'),'|',
                    JSON_VALUE(r.pending_changes_json,'$.upgrade_payment.transaction_ref'))
                    FROM dbo.CustomerPaymentIntents i JOIN dbo.ReservationChangeRequests q ON q.request_id=i.edit_request_id
                    JOIN dbo.Reservations r ON r.reservation_id=q.reservation_id WHERE i.code='${code}';`);
                const [linkedId, financial, editCount, linkedAmount, transfer] = linked.split('|');
                assert.deepEqual([linkedId, financial, editCount, Number(linkedAmount), transfer],
                    [String(accepted[1].request_id), '1', '1', amount, `QA-EDIT-PAID-${index}`]);
                const expectedRecipients = Number(query('SELECT COUNT(*) FROM dbo.UserAccounts WHERE is_active=1 AND role_id IN (2,3,4);'));
                let delivered = 0;
                for (let attempt = 0; attempt < 5 && delivered !== expectedRecipients; attempt++) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    delivered = Number(query(`SELECT COUNT(*) FROM dbo.Notifications WHERE notification_type=N'System'
                      AND message_body=N'Customer QA-Abort submitted a change request for reservation #${String(booking.id).padStart(6, '0')}.';`));
                }
                assert.equal(delivered, expectedRecipients, 'One staff notification per recipient, including after a replay');
            }
            console.log('Paid upgrade verified once, wrong amount and unpaid intent rejected on both backends.');
        }
        if (process.argv.includes('--hold-race')) {
            const candidate = query(`SELECT TOP (1) CONCAT(t.table_id,'|',t.area_id,'|',t.table_number)
                FROM dbo.RestaurantTables t JOIN dbo.RestaurantAreas a ON a.area_id=t.area_id
                WHERE a.is_active=1 AND a.area_name=N'Standard Area' AND t.capacity>=2
                   AND t.table_status<>N'Inactive' ORDER BY t.table_id;`);
            const [raceTable, raceArea, raceNumber] = candidate.split('|');
            assert(Number(raceTable) > 0 && Number(raceArea) > 0);
            const start = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10) + 'T18:00:00';
            async function reserve(url, extra = {}, token) {
                const headers = { 'Content-Type': 'application/json' };
                if (token) headers.Authorization = 'Bearer ' + token;
                const response = await fetch(url + '/api/reservations/pre-save', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        contact_name: 'QA-HoldRace', contact_phone: '0901234567',
                        contact_email: 'qa-race@example.invalid', reservation_start_at: start + '+07:00',
                        guest_count: 2, table_ids: [Number(raceTable)],
                        ...extra,
                    }),
                    signal: AbortSignal.timeout(15000),
                });
                return [response.status, await response.json()];
            }
            for (const input of [{ contact_phone: '1' }, { guest_count: 11 }, { table_ids: [] },
                { reservation_status: 'QA-INVALID' }, { book_entire_area: true }, { promo_code: 'QA-GUEST-DENIED' }])
                assert.deepEqual(await reserve(csUrl, input), await reserve(nodeUrl, input));
            const expected = await Promise.all([reserve(nodeUrl), reserve(nodeUrl)]);
            assert.deepEqual(expected.map(([code]) => code).sort(), [201, 409], JSON.stringify(expected));
            const nodeId = expected.find(([code]) => code === 201)[1].reservation_id;
            assert.equal(Number(query(`SELECT COUNT(*) FROM dbo.ReservationTables
                WHERE reservation_id=${nodeId} AND table_id=${Number(raceTable)};`)), 1);
            console.log('Node pre-save: one HTTP 201, one HTTP 409, one linked table.');
            const nodeCollision = await reserve(nodeUrl);
            assert.equal(nodeCollision[0], 400);
            assert.equal(nodeCollision[1].error, 'SLOT_CONFLICT');
            assert.deepEqual(await reserve(csUrl), nodeCollision);
            query(`UPDATE dbo.Reservations SET reservation_status=N'Cancelled' WHERE reservation_id=${nodeId};`);
            const rejectedBridge = await fetch(socketUrl + '/internal/reservations/created', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reservation_id: nodeId }),
            });
            assert.equal(rejectedBridge.status, 404);
            const sockets = [];
            function connect(role) {
                const userId = Number(query(`INSERT dbo.UserAccounts(role_id,full_name,email,password_hash)
                    OUTPUT inserted.user_id VALUES(${role},N'QA-Socket',N'qa-socket-${role}@example.invalid',N'fixture');`));
                const token = jwt.sign({ user_id: userId, role_id: role, sessionVersion: 0 }, env.JWT_SECRET, { expiresIn: '5m' });
                const socket = io(socketUrl, { auth: { token }, transports: ['websocket'], reconnection: false, autoConnect: false });
                sockets.push(socket);
                return new Promise((resolve, reject) => {
                    socket.once('connect', () => resolve(socket));
                    socket.once('connect_error', reject);
                    socket.connect();
                });
            }
            let actual;
            let events;
            try {
                const staff = await connect(2);
                const manager = await connect(3);
                const guest = await connect(1);
                let receivedByGuest = false;
                guest.on('reservation:new', () => { receivedByGuest = true; });
                await new Promise(resolve => setTimeout(resolve, 150));
                const pendingEvents = [staff, manager].map(socket => new Promise((resolve, reject) => {
                    const timeout = setTimeout(() => reject(new Error('Missing reservation:new event')), 5000);
                    socket.once('reservation:new', payload => { clearTimeout(timeout); resolve(payload); });
                }));
                [actual, events] = await Promise.all([
                    Promise.all([reserve(csUrl), reserve(csUrl)]), Promise.all(pendingEvents),
                ]);
                assert.equal(receivedByGuest, false);
                const staffEdit = new Promise(resolve => staff.once('reservation:edit_requested', resolve));
                const managerEdit = new Promise(resolve => manager.once('reservation:request_pending', resolve));
                const editBooking = fixture('Await Check-in', false, false);
                assert.equal((await edit(csUrl, editBooking.id, { special_request: 'QA-Realtime' }))[0], 200);
                let eventTimeout;
                const editEvents = await Promise.race([Promise.all([staffEdit, managerEdit]),
                    new Promise((_, reject) => {
                        eventTimeout = setTimeout(() => reject(new Error('Missing edit Socket.IO event')), 4000);
                    })]).finally(() => clearTimeout(eventTimeout));
                assert.deepEqual(editEvents[0], editEvents[1]);
                assert.equal(editEvents[0].reservation_id, editBooking.id);
                assert.deepEqual(editEvents[0].requested_changes, { special_request: 'QA-Realtime' });
                const editMail = fs.readdirSync(mailbox).map(file => JSON.parse(fs.readFileSync(path.join(mailbox, file), 'utf8')))
                    .filter(mail => mail.to === 'qa-abort@example.invalid' &&
                        mail.subject.includes('#' + String(editBooking.id).padStart(6, '0')));
                assert.equal(editMail.length, 1);
                assert.match(editMail[0].text, /We have received your request to edit reservation/);
                console.log('Customer edit receipt captured in local mailbox and Staff/Manager received Socket.IO events.');
            } finally {
                sockets.forEach(socket => socket.disconnect());
            }
            assert.deepEqual(actual.map(([code]) => code).sort(), [201, 409], JSON.stringify(actual));
            function canonical([status, payload]) {
                const copy = { ...payload };
                if (status === 201) {
                    assert.match(copy.payos_access_token, /^[a-f0-9]{64}$/);
                    assert.match(copy.order_code, /^FUKU[0-9]{10}$/);
                    assert(copy.payment_hold_expires_at > Date.now());
                    copy.vietqr_url = copy.vietqr_url.replace(copy.order_code, 'QA-ORDER');
                    for (const key of ['reservation_id', 'order_code', 'payos_access_token', 'payment_hold_expires_at'])
                        delete copy[key];
                }
                return [status, copy];
            }
            assert.deepEqual(actual.sort(([a], [b]) => a - b).map(canonical), expected.sort(([a], [b]) => a - b).map(canonical));
            const csId = actual.find(([code]) => code === 201)[1].reservation_id;
            assert.deepEqual(events[0], events[1]);
            assert.equal(events[0].reservation_id, csId);
            assert.equal(events[0].preferred_table_id, Number(raceTable));
            assert.equal(events[0].guest_count, 2);
            assert.equal(new Date(events[0].reservation_start_at).toISOString(), new Date(start + '+07:00').toISOString());
            console.log('Staff and Manager received reservation:new over Socket.IO; Customer did not.');
            assert.equal(Number(query(`SELECT COUNT(*) FROM dbo.ReservationTables
                WHERE reservation_id=${csId} AND table_id=${Number(raceTable)};`)), 1);
            const staffCount = Number(query('SELECT COUNT(*) FROM dbo.UserAccounts WHERE role_id IN (2,3,4) AND is_active=1;'));
            assert(staffCount > 0);
            assert.equal(Number(query(`SELECT COUNT(*) FROM dbo.Notifications WHERE
                message_body=N'New reservation #${String(csId).padStart(6, '0')} created by QA-HoldRace.';`)), staffCount);
            query(`UPDATE dbo.Reservations SET reservation_status=N'Cancelled' WHERE reservation_id=${csId};`);
            console.log('Native C# pre-save HTTP race matched Node status, response fields and table linkage.');
            query(`INSERT dbo.PromoCodes(promotion_id,promo_code,usage_limit)
                VALUES(${promotion},N'QA-HOLD-LIMIT',1),(${promotion},N'QA-HTTP-VOUCHER',1);`);
            const voucherInput = { promo_code: 'QA-HTTP-VOUCHER', preorder_items: [{ dish_id: regularDish, quantity: 1 }] };
            const nodeVoucher = await reserve(nodeUrl, voucherInput, session);
            assert.equal(nodeVoucher[0], 201, JSON.stringify(nodeVoucher));
            query(`UPDATE dbo.Reservations SET reservation_status=N'Cancelled' WHERE reservation_id=${nodeVoucher[1].reservation_id};`);
            const csVoucher = await reserve(csUrl, voucherInput, session);
            assert.deepEqual(canonical(csVoucher), canonical(nodeVoucher));
            assert.equal(csVoucher[1].discount_amount, 1000);
            query(`UPDATE dbo.Reservations SET reservation_status=N'Cancelled' WHERE reservation_id=${csVoucher[1].reservation_id};`);
            console.log('Native C# pre-save HTTP member voucher and deposit matched Node.');
            execFileSync('dotnet', ['run', '--project', path.join(__dirname, 'tests/ReservationHoldRace'),
                '--', start, raceTable, raceArea, String(regularDish), raceNumber, String(customer)],
                { env, stdio: 'inherit', timeout: 90000 });
        }
    } finally {
        children.forEach(child => child.kill());
        try {
            assert.match(db, /^FukuCsAbort_[a-f0-9]{12}$/);
            sql('-d', 'master', '-Q', `IF DB_ID(N'${db}') IS NOT NULL BEGIN
                ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
                DROP DATABASE [${db}]; END`);
        } finally {
            if (fs.existsSync(baselineIndex)) fs.unlinkSync(baselineIndex);
            if (fs.existsSync(schema)) fs.unlinkSync(schema);
            if (fs.existsSync(mailbox)) {
                for (const file of fs.readdirSync(mailbox)) fs.unlinkSync(path.join(mailbox, file));
                fs.rmdirSync(mailbox);
            }
            fs.rmdirSync(temp);
        }
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
