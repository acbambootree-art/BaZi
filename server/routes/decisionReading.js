const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getDb } = require('../db/init');
const { generatePayNowQR } = require('../services/paynow');
const { sendOrderNotification, sendOrderConfirmation, sendFollowUp, sendPaymentReminder } = require('../services/email');
const { fulfillOrder } = require('../services/fulfillment');
const { decisionReadingRules, destinyReadingRules, questionRules, validate } = require('../middleware/validator');
const { orderLimiter, adminLimiter } = require('../middleware/rateLimiter');

const CURRENCY = 'SGD';

// Paid products. 'decision' answers one question (S$48); 'destiny' is the
// S$10 promo chart reading from /destiny, which upsells to 'decision'.
const PRODUCTS = {
  decision: {
    cents: 4800,
    name: 'Focused Decision Reading',
    description: 'One question, one decision — a written bilingual report within 24–48h.',
    returnPath: '/',
  },
  destiny: {
    cents: 1000,
    name: 'Destiny Reading',
    description: 'Your Four Pillars chart read: character, five elements and the year ahead.',
    returnPath: '/destiny',
    // Stripe Payment Link for card payment. The order reference rides along as
    // client_reference_id, so the webhook can match the payment to the order.
    // Its after-payment redirect is set in the Stripe dashboard: /destiny?paid=1
    paymentLink: process.env.STRIPE_LINK_DESTINY || 'https://buy.stripe.com/14A6oA5vEgYIgkmdlfbII05',
  },
  // The S$49 upsell offered at the end of every Destiny Reading: up to three
  // questions, read against the same chart. Created from a Destiny order (see below).
  question: {
    cents: 4900,
    name: 'Decision Reading',
    description: 'Up to three questions, read against your full chart and its timing.',
    returnPath: '/destiny',
    paymentLink: process.env.STRIPE_LINK_QUESTION || 'https://buy.stripe.com/7sY8wIe2afUE7NQ4OJbII06',
  },
};
const PRICE_CENTS = PRODUCTS.decision.cents;

// "HH:MM" → hour branch index (子 = 23:00–00:59 → 0, 丑 = 01:00–02:59 → 1, …).
function timeToBranch(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return null;
  const h = Number(m[1]);
  if (h > 23 || Number(m[2]) > 59) return null;
  return Math.floor(((h + 1) % 24) / 2);
}

// Creator tag from a /destiny?ct=… link. Cleaned rather than refused: a mangled
// link must never stop someone from buying.
function cleanSource(v) {
  return typeof v === 'string' ? v.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40) || null : null;
}

// ─── Lazy Stripe client (only if configured) ────────────────
let stripeClient;
function getStripe() {
  if (!stripeClient && process.env.STRIPE_SECRET_KEY) {
    stripeClient = require('stripe')(process.env.STRIPE_SECRET_KEY);
  }
  return stripeClient;
}

function payNowMobile() {
  return process.env.PAYNOW_MOBILE || '+6580108950';
}

function baseUrl(req) {
  return process.env.PUBLIC_BASE_URL
    || process.env.VERIFICATION_BASE_URL
    || `${req.protocol}://${req.get('host')}`;
}

const REF_PREFIX = { destiny: 'DST-', question: 'GGQ-', decision: 'FDR-' };
function newReference(product) {
  return REF_PREFIX[product] + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function paymentLinkUrl(link, reference, email) {
  const url = new URL(link);
  url.searchParams.set('client_reference_id', reference);
  url.searchParams.set('prefilled_email', email);
  return url.toString();
}

// ─── GET /api/payment-config ─────────────────────────────────
// Lets the frontend know which payment methods to show.
router.get('/payment-config', (req, res) => {
  res.json({
    stripeEnabled: !!process.env.STRIPE_SECRET_KEY,
    payNowMobile: payNowMobile(),
    price: PRICE_CENTS / 100,
    destinyPrice: PRODUCTS.destiny.cents / 100,
    destinyCardEnabled: !!(PRODUCTS.destiny.paymentLink || process.env.STRIPE_SECRET_KEY),
    currency: CURRENCY,
  });
});

// Create an order; return a Stripe Checkout URL or a PayNow QR.
async function createOrder(req, res, productKey) {
  const product = PRODUCTS[productKey];
  try {
    const {
      name, email, phone, question = '',
      language = 'both', paymentMethod,
      birthYear, birthMonth, birthDay, gender, chartSummary,
    } = req.body;
    const topic = productKey === 'destiny' ? req.body.topic || null : null;
    const source = productKey === 'destiny' ? cleanSource(req.body.source) : null;
    let { birthHour } = req.body;
    if (productKey === 'destiny') {
      const branch = timeToBranch(req.body.birthTime);
      birthHour = branch == null ? -1 : branch;
    }

    if (paymentMethod === 'stripe' && !product.paymentLink && !getStripe()) {
      return res.status(400).json({ error: 'Card payment is unavailable right now. Please use PayNow.' });
    }

    const db = getDb();
    const reference = newReference(productKey);

    const toInt = v => (v === '' || v == null ? null : parseInt(v, 10));

    db.prepare(`
      INSERT INTO decision_readings
        (reference, product, name, email, phone, question, language,
         birth_year, birth_month, birth_day, birth_hour, gender, chart_summary, topic, source,
         amount_cents, currency, payment_method, payment_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      reference, productKey, name, email, phone || null, question, language,
      toInt(birthYear), toInt(birthMonth), toInt(birthDay), toInt(birthHour), gender || null, chartSummary || null, topic, source,
      product.cents, CURRENCY, paymentMethod
    );

    if (paymentMethod === 'stripe' && product.paymentLink) {
      return res.json({ method: 'stripe', reference, checkoutUrl: paymentLinkUrl(product.paymentLink, reference, email) });
    }

    if (paymentMethod === 'stripe') {
      const stripe = getStripe();
      const back = `${baseUrl(req)}${product.returnPath}?order=${reference}`;
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [{
          price_data: {
            currency: CURRENCY.toLowerCase(),
            product_data: { name: product.name, description: product.description },
            unit_amount: product.cents,
          },
          quantity: 1,
        }],
        customer_email: email,
        client_reference_id: reference,
        metadata: { reference },
        success_url: `${back}&paid=1`,
        cancel_url: `${back}&cancelled=1`,
      });

      db.prepare("UPDATE decision_readings SET stripe_session_id = ?, updated_at = datetime('now') WHERE reference = ?")
        .run(session.id, reference);

      return res.json({ method: 'stripe', reference, checkoutUrl: session.url });
    }

    // PayNow: return a QR with amount + reference baked in.
    const { dataUrl } = await generatePayNowQR({
      mobile: payNowMobile(),
      amount: product.cents / 100,
      reference,
    });

    return res.json({
      method: 'paynow',
      reference,
      qr: dataUrl,
      payNowMobile: payNowMobile(),
      amount: (product.cents / 100).toFixed(2),
      currency: CURRENCY,
    });
  } catch (err) {
    console.error(`[ORDER ${productKey}] Error:`, err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

// ─── POST /api/decision-reading ──────────────────────────────
router.post('/decision-reading', orderLimiter, decisionReadingRules, validate,
  (req, res) => createOrder(req, res, 'decision'));

// ─── POST /api/destiny-reading (S$10 promo) ──────────────────
router.post('/destiny-reading', orderLimiter, destinyReadingRules, validate,
  (req, res) => createOrder(req, res, 'destiny'));

// ─── POST /api/destiny-reading/:ref/question (S$49 upsell) ───
// From the link in a Destiny Reading email: the customer writes their question;
// we open a question order on the same chart and send them to the S$49 link.
// The new order reuses the Destiny order's name, email and birth data, so the
// reading always goes to the person the chart belongs to.
function dropBlankQuestions(req, res, next) {
  if (Array.isArray(req.body.questions)) {
    req.body.questions = req.body.questions.filter(q => typeof q !== 'string' || q.trim() !== '');
  }
  next();
}

router.post('/destiny-reading/:ref/question', orderLimiter, dropBlankQuestions, questionRules, validate, (req, res) => {
  try {
    const db = getDb();
    const src = db.prepare("SELECT * FROM decision_readings WHERE reference = ? AND product = 'destiny'").get(req.params.ref);
    if (!src) return res.status(404).json({ error: 'We couldn\'t find that reading. Please use the link in your email.' });

    const product = PRODUCTS.question;
    const reference = newReference('question');
    // Stored as one numbered block in the existing question column.
    const qs = req.body.questions;
    const question = qs.length === 1 ? qs[0] : qs.map((q, i) => `${i + 1}. ${q}`).join('\n\n');
    db.prepare(`
      INSERT INTO decision_readings
        (reference, product, name, email, phone, question, language,
         birth_year, birth_month, birth_day, birth_hour, gender, source,
         amount_cents, currency, payment_method, payment_status)
      VALUES (?, 'question', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stripe', 'pending')
    `).run(
      reference, src.name, src.email, req.body.phone, question, src.language,
      src.birth_year, src.birth_month, src.birth_day, src.birth_hour, src.gender, src.source,
      product.cents, CURRENCY
    );
    res.json({ method: 'stripe', reference, checkoutUrl: paymentLinkUrl(product.paymentLink, reference, src.email) });
  } catch (err) {
    console.error('[ORDER question] Error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─── POST /api/decision-reading/:ref/paynow-confirm ──────────
// Customer indicates they've paid via PayNow. Notify owner to verify + write.
router.post('/decision-reading/:ref/paynow-confirm', orderLimiter, async (req, res) => {
  try {
    const { ref } = req.params;
    const bankReference = (req.body && req.body.bankReference || '').toString().trim().slice(0, 120) || null;

    const db = getDb();
    const order = db.prepare('SELECT * FROM decision_readings WHERE reference = ?').get(ref);

    if (!order) return res.status(404).json({ error: 'Order not found.' });

    if (order.payment_status === 'pending') {
      db.prepare("UPDATE decision_readings SET payment_status = 'paynow_claimed', paynow_reference = ?, updated_at = datetime('now') WHERE id = ?")
        .run(bankReference, order.id);
      const updated = { ...order, payment_status: 'paynow_claimed', paynow_reference: bankReference };
      sendOrderNotification(updated).catch(e => console.error('[DR] notify failed:', e.message));
      sendOrderConfirmation(updated).catch(e => console.error('[DR] confirm failed:', e.message));
    }

    res.json({ message: 'Thank you! We\'ll verify your PayNow payment and begin your reading.' });
  } catch (err) {
    console.error('[DECISION-READING] paynow-confirm error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// ─── Admin: list + manage orders (protected by ADMIN_KEY) ───
const { requireAdmin } = require('../middleware/adminAuth');

const VALID_STATUSES = ['pending', 'paynow_claimed', 'paid', 'refunded', 'rejected'];

// Affiliate commission, S$3 per S$10 reading and S$10 per S$49 question, paid on
// the 1st for orders placed up to the end of last month (Singapore time).
// ponytail: flat rates in code; store the amount per order if they ever change.
const COMMISSION_CENTS = { destiny: 300, question: 1000 };
// Our own links (bio, comments, ads) earn nobody a commission: ig, ig-comment, ad-meiling-1…
const OWN_SOURCE = /^(ig|tiktok|rednote|fb|ad|test)(-|$)/;
const DUE_SQL = "datetime(created_at, '+8 hours') < datetime('now', '+8 hours', 'start of month')";

// An order counts +1 while it is paid for but its commission isn't, and -1 if it
// was refunded after the commission went out, so refunds come off the next payout.
function affiliatePayouts(db) {
  const rows = db.prepare(`
    SELECT source, product, payment_status = 'paid' AS earned, commission_paid_at IS NOT NULL AS settled,
           ${DUE_SQL} AS due, COUNT(*) AS n, MAX(commission_paid_at) AS last_paid
    FROM decision_readings WHERE source IS NOT NULL AND product IN ('destiny', 'question')
    GROUP BY source, product, earned, settled, due ORDER BY source`).all();
  const bySource = {};
  for (const r of rows) {
    if (OWN_SOURCE.test(r.source) || !(r.earned || r.settled)) continue;
    const p = bySource[r.source] ||= { source: r.source, readings: 0, questions: 0, dueCents: 0, monthCents: 0, lastPaid: null };
    const n = (r.earned - r.settled) * r.n;
    const cents = n * COMMISSION_CENTS[r.product];
    if (r.due) {
      p[r.product === 'destiny' ? 'readings' : 'questions'] += n;
      p.dueCents += cents;
    } else p.monthCents += cents;
    if (r.last_paid > (p.lastPaid || '')) p.lastPaid = r.last_paid;
  }
  return Object.values(bySource).sort((a, b) => b.dueCents - a.dueCents);
}

router.get('/admin/orders', adminLimiter, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const orders = db.prepare('SELECT * FROM decision_readings ORDER BY id DESC LIMIT 300').all();
    // Paid sales per creator link, over every order (not just the 300 listed).
    const sources = db.prepare(`
      SELECT source, SUM(product = 'destiny') AS destiny, SUM(product = 'question') AS questions, SUM(amount_cents) AS cents
      FROM decision_readings WHERE source IS NOT NULL AND payment_status = 'paid'
      GROUP BY source ORDER BY cents DESC, source`).all();
    res.json({ orders, sources, payouts: affiliatePayouts(db) });
  } catch (err) {
    console.error('[ADMIN] list error:', err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

router.post('/admin/orders/:ref/status', adminLimiter, requireAdmin, (req, res) => {
  try {
    const { ref } = req.params;
    const { paymentStatus, delivered } = req.body || {};
    const db = getDb();
    const order = db.prepare('SELECT id FROM decision_readings WHERE reference = ?').get(ref);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    if (paymentStatus) {
      if (!VALID_STATUSES.includes(paymentStatus)) return res.status(400).json({ error: 'Invalid status.' });
      db.prepare("UPDATE decision_readings SET payment_status = ?, updated_at = datetime('now') WHERE id = ?").run(paymentStatus, order.id);
      // PayNow flow: once the admin verifies the transfer and marks the order
      // paid, generate and deliver the reading automatically.
      if (paymentStatus === 'paid') {
        fulfillOrder(ref).catch(e => console.error('[ADMIN] fulfill failed:', e.message));
      }
    }
    if (delivered === true) {
      db.prepare("UPDATE decision_readings SET delivered_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(order.id);
    } else if (delivered === false) {
      db.prepare("UPDATE decision_readings SET delivered_at = NULL, updated_at = datetime('now') WHERE id = ?").run(order.id);
    }

    const updated = db.prepare('SELECT * FROM decision_readings WHERE id = ?').get(order.id);
    res.json({ order: updated });
  } catch (err) {
    console.error('[ADMIN] status update error:', err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

// Record that an affiliate has been paid what the dashboard showed. Sends no money.
router.post('/admin/payouts', adminLimiter, requireAdmin, (req, res) => {
  try {
    const { source, dueCents } = req.body || {};
    const db = getDb();
    const p = affiliatePayouts(db).find(x => x.source === source);
    // The amount must still match, so a sale or refund since the page loaded can't slip through.
    if (!p || p.dueCents <= 0 || p.dueCents !== dueCents) {
      return res.status(409).json({ error: 'The amount owed has changed. Refresh and check it again.' });
    }
    db.transaction(() => {
      db.prepare(`UPDATE decision_readings SET commission_paid_at = datetime('now')
        WHERE source = ? AND payment_status = 'paid' AND commission_paid_at IS NULL AND ${DUE_SQL}`).run(source);
      db.prepare("UPDATE decision_readings SET commission_paid_at = NULL WHERE source = ? AND payment_status != 'paid'").run(source);
    })();
    res.json({ payouts: affiliatePayouts(db) });
  } catch (err) {
    console.error('[ADMIN] payout error:', err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

// Spam / junk orders: remove the row for good (the dashboard asks for confirmation first).
router.delete('/admin/orders/:ref', adminLimiter, requireAdmin, (req, res) => {
  try {
    const r = getDb().prepare('DELETE FROM decision_readings WHERE reference = ?').run(req.params.ref);
    if (!r.changes) return res.status(404).json({ error: 'Order not found.' });
    res.json({ deleted: req.params.ref });
  } catch (err) {
    console.error('[ADMIN] delete error:', err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

// One follow-up email per delivered S$10 reading, nudging towards the S$49 questions.
router.post('/admin/orders/:ref/follow-up', adminLimiter, requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const order = db.prepare('SELECT * FROM decision_readings WHERE reference = ?').get(req.params.ref);
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    if (order.product !== 'destiny' || !order.delivered_at) return res.status(400).json({ error: 'Only delivered Destiny Readings get a follow-up.' });
    if (order.followed_up_at) return res.status(409).json({ error: 'Already followed up.' });
    const sent = await sendFollowUp(order);
    if (!sent.success) return res.status(502).json({ error: 'Email failed: ' + sent.error });
    db.prepare("UPDATE decision_readings SET followed_up_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(order.id);
    res.json({ order: db.prepare('SELECT * FROM decision_readings WHERE id = ?').get(order.id) });
  } catch (err) {
    console.error('[ADMIN] follow-up error:', err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

// One payment reminder per unpaid S$10 order. Its button reuses the order's
// reference, so paying marks this same order paid and the reading goes out.
router.post('/admin/orders/:ref/remind', adminLimiter, requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const order = db.prepare('SELECT * FROM decision_readings WHERE reference = ?').get(req.params.ref);
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    if (order.product !== 'destiny' || order.payment_status !== 'pending') return res.status(400).json({ error: 'Only unpaid Destiny Readings get a payment reminder.' });
    if (order.reminded_at) return res.status(409).json({ error: 'Already reminded.' });
    // They may have paid on a second attempt: never chase someone who already bought.
    const paid = db.prepare("SELECT reference FROM decision_readings WHERE lower(email) = lower(?) AND product = 'destiny' AND payment_status = 'paid'").get(order.email);
    if (paid) return res.status(409).json({ error: `This email already paid on ${paid.reference}.` });
    const sent = await sendPaymentReminder(order, paymentLinkUrl(PRODUCTS.destiny.paymentLink, order.reference, order.email));
    if (!sent.success) return res.status(502).json({ error: 'Email failed: ' + sent.error });
    db.prepare("UPDATE decision_readings SET reminded_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(order.id);
    res.json({ order: db.prepare('SELECT * FROM decision_readings WHERE id = ?').get(order.id) });
  } catch (err) {
    console.error('[ADMIN] remind error:', err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

// ─── Stripe webhook (raw body — mounted in server.js before json) ──
function stripeWebhook(req, res) {
  // Verifying the signature needs only the webhook secret (Payment Links work without an API key).
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(400).send('Stripe not configured');

  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = require('stripe').webhooks.constructEvent(req.body, sig, secret);
  } catch (err) {
    console.error('[STRIPE] Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const reference = session.client_reference_id || (session.metadata && session.metadata.reference);
    try {
      const db = getDb();
      const order = db.prepare('SELECT * FROM decision_readings WHERE reference = ?').get(reference);
      // A reference can be attached to any payment link, so the amount must cover the order.
      if (order && session.payment_status && session.payment_status !== 'paid') {
        console.warn(`[STRIPE] ${reference}: session completed but payment_status is ${session.payment_status}`);
      } else if (order && session.amount_total != null && session.amount_total < order.amount_cents) {
        console.error(`[STRIPE] ${reference}: paid ${session.amount_total} ${session.currency}, order needs ${order.amount_cents} — not fulfilling`);
      } else if (order && order.payment_status !== 'paid') {
        db.prepare("UPDATE decision_readings SET payment_status = 'paid', updated_at = datetime('now') WHERE id = ?").run(order.id);
        const paid = { ...order, payment_status: 'paid' };
        sendOrderNotification(paid).catch(e => console.error('[DR] notify failed:', e.message));
        sendOrderConfirmation(paid).catch(e => console.error('[DR] confirm failed:', e.message));
        // Payment verified — generate and deliver the reading automatically.
        fulfillOrder(order.reference).catch(e => console.error('[DR] fulfill failed:', e.message));
      }
    } catch (e) {
      console.error('[STRIPE] Failed to process completed session:', e.message);
    }
  }

  res.json({ received: true });
}

module.exports = { router, stripeWebhook, _internal: { timeToBranch, cleanSource } };
