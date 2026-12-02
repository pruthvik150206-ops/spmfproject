/**
 * controllers/payment.controller.js
 * ──────────────────────────────────────────────────────────
 * Cashfree Payments integration (free SANDBOX keys for testing).
 *
 *   1. POST /api/payments/orders -> creates a Cashfree order for an invoice and
 *        returns a payment_session_id. The amount comes from the invoice in our
 *        DB, never from the browser.
 *   2. Browser opens Cashfree Checkout (modal) with that session id.
 *   3. POST /api/payments/verify -> asks Cashfree for the order's real status and
 *        amount, then marks the invoice paid only if Cashfree says PAID.
 *
 * Env vars: CASHFREE_APP_ID, CASHFREE_SECRET_KEY, CASHFREE_ENV (sandbox | production)
 * The secret key stays on the server.
 */
const db = require('../config/database');
const logger = require('../utils/logger');

const API_VERSION = '2023-08-01';
const appId = () => process.env.CASHFREE_APP_ID;
const secret = () => process.env.CASHFREE_SECRET_KEY;
const mode = () => (process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox');
const base = () => (mode() === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg');
const configured = () => Boolean(appId() && secret());

async function cf(method, path, body) {
  const res = await fetch(base() + path, {
    method,
    headers: { 'x-client-id': appId(), 'x-client-secret': secret(), 'x-api-version': API_VERSION, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data?.message || `Cashfree error ${res.status}`);
    e.status = res.status; e.cashfree = data;
    throw e;
  }
  return data;
}

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = db.query(`
      CREATE TABLE IF NOT EXISTS payments (
        payment_id     SERIAL PRIMARY KEY,
        order_id       VARCHAR(40) UNIQUE NOT NULL,
        invoice_id     INT NOT NULL,
        amount         DECIMAL(12,2) NOT NULL,
        currency       VARCHAR(3) NOT NULL DEFAULT 'INR',
        status         VARCHAR(20) NOT NULL DEFAULT 'created',
        method         VARCHAR(20),
        instrument     VARCHAR(40),
        transaction_id VARCHAR(40),
        failure_code   VARCHAR(40),
        failure_reason TEXT,
        created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
        completed_at   TIMESTAMP
      )`).catch(err => { tableReady = null; throw err; });
  }
  return tableReady;
}

const fail = (res, status, message, code) =>
  res.status(status).json({ success: false, error: { code: code || 'PAYMENT_ERROR', message } });

const cleanPhone = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return /^[6-9]\d{9}$/.test(d) ? d : '9999999999'; };
const cleanEmail = (e) => (e && !/@smileclinic\.in$/i.test(e) ? e : 'patient@smileclinic.example');

// Cashfree payment method object -> { dbMethod, instrument }
function describePayment(p) {
  const m = p?.payment_method || {};
  if (m.card) return { dbMethod: 'card', instrument: `card ${m.card.card_number || ''}`.trim() };
  if (m.upi) return { dbMethod: 'upi', instrument: m.upi.upi_id || 'upi' };
  if (m.netbanking) return { dbMethod: 'bank_transfer', instrument: `netbanking ${m.netbanking.netbanking_bank_name || ''}`.trim() };
  return { dbMethod: p?.payment_group === 'upi' ? 'upi' : 'card', instrument: p?.payment_group || 'online' };
}

const PaymentController = {

  config(req, res) {
    res.json({ success: true, data: { configured: configured(), mode: mode() } });
  },

  async createOrder(req, res) {
    try {
      if (!configured()) return fail(res, 503, 'Online payments are not set up yet. Add CASHFREE_APP_ID and CASHFREE_SECRET_KEY.', 'NOT_CONFIGURED');
      const invoiceId = parseInt(req.body.invoice_id);
      if (!invoiceId) return fail(res, 400, 'invoice_id is required', 'BAD_REQUEST');
      await ensureTable();

      const { rows } = await db.query(
        `SELECT i.invoice_id, i.patient_id, i.total_amount, i.payment_status, p.first_name || ' ' || p.last_name AS patient_name, u.email, p.phone
         FROM invoices i JOIN patients p ON p.patient_id = i.patient_id
         LEFT JOIN users u ON u.user_id = p.user_id WHERE i.invoice_id = $1`, [invoiceId]);
      const inv = rows[0];
      if (!inv) return fail(res, 404, 'Invoice not found', 'NOT_FOUND');
      if (inv.payment_status === 'paid') return fail(res, 409, 'This invoice is already paid', 'ALREADY_PAID');
      if (inv.payment_status === 'waived') return fail(res, 409, 'This invoice has been waived', 'WAIVED');
      const amount = parseFloat(inv.total_amount);
      if (!(amount >= 1)) return fail(res, 400, 'Invoice amount must be at least ₹1 to pay online', 'BAD_AMOUNT');

      const orderId = `INV${invoiceId}_${Date.now()}`;   // <= 40 chars, letters/digits/_ only
      const order = await cf('POST', '/orders', {
        order_id: orderId,
        order_amount: Number(amount.toFixed(2)),
        order_currency: 'INR',
        customer_details: {
          customer_id: `patient_${inv.patient_id}`,
          customer_name: inv.patient_name,
          customer_email: cleanEmail(inv.email),
          customer_phone: cleanPhone(inv.phone),
        },
        order_note: `Invoice INV-${invoiceId}`,
      });
      await db.query(`INSERT INTO payments (order_id, invoice_id, amount, currency) VALUES ($1,$2,$3,'INR')`, [orderId, invoiceId, amount]);

      return res.json({ success: true, data: {
        order_id: orderId, payment_session_id: order.payment_session_id, mode: mode(),
        invoice_id: invoiceId, amount, currency: 'INR', patient_name: inv.patient_name,
      } });
    } catch (err) {
      logger.error('createOrder failed', { error: err.message, status: err.status });
      const msg = err.status === 401 ? 'Cashfree rejected the API keys. Check CASHFREE_APP_ID and CASHFREE_SECRET_KEY.' : 'Could not start the payment. Please try again.';
      return fail(res, 502, msg, 'ORDER_FAILED');
    }
  },

  /** Confirms an order with Cashfree. Safe to call any time (also after the popup is closed). */
  async verify(req, res) {
    try {
      if (!configured()) return fail(res, 503, 'Online payments are not set up yet.', 'NOT_CONFIGURED');
      const orderId = String(req.body.order_id || '');
      if (!/^INV\d+_\d+$/.test(orderId)) return fail(res, 400, 'Invalid order id', 'BAD_REQUEST');
      await ensureTable();

      const { rows } = await db.query(`SELECT * FROM payments WHERE order_id = $1`, [orderId]);
      const order = rows[0];
      if (!order) return fail(res, 404, 'Order not found', 'NOT_FOUND');
      if (order.status === 'paid') return fail(res, 409, 'This order is already paid', 'ALREADY_PAID');

      // Ask Cashfree what really happened.
      const cfOrder = await cf('GET', `/orders/${orderId}`);
      if (Math.abs(parseFloat(cfOrder.order_amount) - parseFloat(order.amount)) > 0.001) return fail(res, 400, 'Payment amount does not match the invoice.', 'AMOUNT_MISMATCH');

      if (cfOrder.order_status !== 'PAID') {
        const pays = await cf('GET', `/orders/${orderId}/payments`).catch(() => []);
        const last = Array.isArray(pays) ? pays[0] : null;
        const reason = last?.error_details?.error_description || (last?.payment_status === 'FAILED' ? 'The payment failed.' : 'The payment was not completed.');
        await db.query(`UPDATE payments SET status='failed', failure_code=$1, failure_reason=$2, completed_at=NOW() WHERE order_id=$3 AND status <> 'paid'`,
          [String(last?.payment_status || cfOrder.order_status).slice(0, 40), String(reason).slice(0, 200), orderId]);
        return fail(res, 402, reason, 'NOT_PAID');
      }

      const pays = await cf('GET', `/orders/${orderId}/payments`);
      const ok = (Array.isArray(pays) ? pays : []).find(p => p.payment_status === 'SUCCESS');
      if (!ok) return fail(res, 402, 'The payment was not completed.', 'NOT_PAID');
      const { dbMethod, instrument } = describePayment(ok);
      const txn = String(ok.cf_payment_id);

      const upd = await db.query(
        `UPDATE invoices SET payment_status='paid', payment_method=$1, paid_at=NOW()
         WHERE invoice_id=$2 AND payment_status NOT IN ('paid','waived') RETURNING invoice_id, paid_at`,
        [dbMethod, order.invoice_id]);
      if (!upd.rows[0]) return fail(res, 409, 'Invoice is no longer payable', 'ALREADY_PAID');
      await db.query(
        `UPDATE payments SET status='paid', method=$1, instrument=$2, transaction_id=$3, failure_code=NULL, failure_reason=NULL, completed_at=NOW() WHERE order_id=$4`,
        [dbMethod, String(instrument).slice(0, 40), txn.slice(0, 40), orderId]);

      return res.json({ success: true, data: { status: 'paid', transaction_id: txn, order_id: orderId, invoice_id: order.invoice_id, amount: parseFloat(order.amount), method: dbMethod, instrument, paid_at: upd.rows[0].paid_at } });
    } catch (err) {
      logger.error('verify failed', { error: err.message, status: err.status });
      return fail(res, 500, 'Could not confirm the payment. If money was deducted, check Billing before retrying.', 'VERIFY_FAILED');
    }
  },
};

module.exports = PaymentController;
