// Access control for the public (no-login) QR table ordering endpoints.
// A guest proves they are at the table with the X-Table-Token that was issued when the QR code was scanned.
// Without it, anyone who guessed a sequential id could cancel, change or add items on another table's order.

const ACTIVE_SESSION = `q.session_status = N'Active' AND (q.expires_at IS NULL OR q.expires_at > SYSDATETIME())`;

async function defaultQuery(sql, params) {
  const { default: db } = await import('../db.js');
  return db.query(sql, params);
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

export function createQrAccess(query = defaultQuery) {
  const deny = (res, status, message) => res.status(status).json({ success: false, message });

  async function check(req, res, next, sql, params) {
    try {
      const [rows] = await query(sql, params);
      if (!rows || rows.length === 0) {
        return deny(res, 403, 'This table session does not allow that action. Please scan the table QR code again.');
      }
      return next();
    } catch (error) {
      console.error('[qrAccess] check failed:', error?.message);
      return deny(res, 500, 'Could not verify the table session.');
    }
  }

  // POST /qr-order/submit — body.sessionId must belong to the token in X-Table-Token.
  const requireQrSession = (req, res, next) => {
    const token = req.get('X-Table-Token');
    const sessionId = positiveInt(req.body?.sessionId);
    if (!token || !sessionId) return deny(res, 401, 'Scan the table QR code to order.');
    return check(
      req, res, next,
      `SELECT 1 FROM dbo.QROrderSessions q WHERE q.qr_session_id = ? AND q.token = ? AND ${ACTIVE_SESSION}`,
      [sessionId, token]
    );
  };

  // DELETE/PATCH /qr-order/items/:itemId — the item's order must belong to the token's session.
  const requireQrItemAccess = (req, res, next) => {
    const token = req.get('X-Table-Token');
    const itemId = positiveInt(req.params?.itemId);
    if (!token || !itemId) return deny(res, 401, 'Scan the table QR code to change your order.');
    return check(
      req, res, next,
      `SELECT 1
         FROM dbo.OrderItems oi
         JOIN dbo.Orders o ON o.order_id = oi.order_id
         JOIN dbo.QROrderSessions q
           ON (q.qr_session_id = o.qr_session_id OR (o.qr_session_id IS NULL AND q.reservation_id = o.reservation_id))
        WHERE oi.order_item_id = ? AND q.token = ? AND ${ACTIVE_SESSION}`,
      [itemId, token]
    );
  };

  return { requireQrSession, requireQrItemAccess };
}

export const { requireQrSession, requireQrItemAccess } = createQrAccess();
