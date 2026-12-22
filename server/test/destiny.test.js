'use strict';
// S$10 Destiny Reading: order hour mapping, per-order report variety, and paid-order fulfillment.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'destiny-')), 'test.db');
delete process.env.RESEND_API_KEY; // emails log to console instead of sending
process.env.ANTHROPIC_API_KEY = 'test-key'; // generation itself is stubbed below

const { _internal: { timeToBranch, cleanSource } } = require('../routes/decisionReading');
const llm = require('../services/llm');
const { fulfillOrder } = require('../services/fulfillment');
const { getDb } = require('../db/init');
const { _internal: { upsellBlock, resendSend, readingEmailHtml } } = require('../services/email');

test('birth time maps to the right hour branch', () => {
  assert.strictEqual(timeToBranch('23:30'), 0); // 子 starts 23:00
  assert.strictEqual(timeToBranch('00:59'), 0);
  assert.strictEqual(timeToBranch('01:00'), 1); // 丑
  assert.strictEqual(timeToBranch('12:15'), 6); // 午
  assert.strictEqual(timeToBranch('22:59'), 11); // 亥
  assert.strictEqual(timeToBranch(''), null);
  assert.strictEqual(timeToBranch('25:00'), null);
});

test('reports vary across orders but are stable per order', () => {
  const { pickDestinyVariant, DESTINY_LENSES } = llm._internal;
  const a = pickDestinyVariant('DST-0A1B2C3D');
  assert.deepStrictEqual(pickDestinyVariant('DST-0A1B2C3D'), a);
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const v = pickDestinyVariant('DST-' + i.toString(16).padStart(8, '0'));
    seen.add(v.lens.key + '|' + v.spotlight);
  }
  assert.strictEqual(new Set([...seen].map(k => k.split('|')[0])).size, DESTINY_LENSES.length);
  assert.ok(seen.size >= 20, `only ${seen.size} lens/spotlight combinations used`);
});

test('the chosen topic sets the spotlight; no topic falls back to the per-order pick', () => {
  const { pickDestinyVariant } = llm._internal;
  const ref = 'DST-0A1B2C3D';
  for (const [topic, spotlight] of Object.entries(llm.DESTINY_TOPICS)) {
    assert.deepStrictEqual(pickDestinyVariant(ref, topic), { ...pickDestinyVariant(ref), spotlight });
  }
  assert.deepStrictEqual(pickDestinyVariant(ref, null), pickDestinyVariant(ref));
  // Every topic offered on the order form is one the server accepts, and vice versa
  const form = fs.readFileSync(path.join(__dirname, '../../promo.html'), 'utf8');
  const offered = [...form.matchAll(/name="topic" value="(\w+)"/g)].map(m => m[1]);
  assert.deepStrictEqual(offered.sort(), Object.keys(llm.DESTINY_TOPICS).sort());
});

test('the topic is saved with the order and reaches the reading; unknown topics are refused', async () => {
  const order = (base, extra) => fetch(`${base}/api/destiny-reading`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...ORDER, ...extra }) });
  const db = getDb();
  const topicOf = ref => db.prepare('SELECT topic FROM decision_readings WHERE reference = ?').get(ref).topic;
  await withServer(async base => {
    const { reference } = await (await order(base, { topic: 'love' })).json();
    assert.strictEqual(topicOf(reference), 'love');
    let who;
    llm.generateDestinyReading = async w => { who = w; return { text: 'Reading', model: 'stub' }; };
    db.prepare("UPDATE decision_readings SET payment_status = 'paid' WHERE reference = ?").run(reference);
    assert.deepStrictEqual(await fulfillOrder(reference), { delivered: true });
    assert.strictEqual(who.topic, 'love');

    const old = await order(base, {}); // a page loaded before the picker existed
    assert.strictEqual(old.status, 200);
    assert.strictEqual(topicOf((await old.json()).reference), null);
    assert.strictEqual((await order(base, { topic: 'lottery' })).status, 400);
  });
});

test('a creator link is saved on the order, follows the S$49 question, and adds up in the dashboard', async () => {
  process.env.ADMIN_KEY = 'adm-test';
  const db = getDb();
  const post = (base, body, path = '') => fetch(`${base}/api/destiny-reading${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const sourceOf = ref => db.prepare('SELECT source FROM decision_readings WHERE reference = ?').get(ref).source;
  await withServer(async base => {
    const { reference } = await (await post(base, { ...ORDER, source: '@Mei.Ling_88' })).json();
    assert.strictEqual(sourceOf(reference), 'mei.ling_88');
    const q = await (await post(base, { questions: ['Should I change jobs?'], phone: '+65 8123 4567' }, `/${reference}/question`)).json();
    assert.strictEqual(sourceOf(q.reference), 'mei.ling_88');
    // A missing or mangled tag never blocks the sale
    for (const bad of [undefined, '', '<<>>', { a: 1 }, ['x']]) assert.strictEqual(cleanSource(bad), null);
    const odd = await post(base, { ...ORDER, source: '<<>>' });
    assert.strictEqual(odd.status, 200);
    assert.strictEqual(sourceOf((await odd.json()).reference), null);
    const sources = async () => (await (await fetch(`${base}/api/admin/orders`, { headers: { 'x-admin-key': 'adm-test' } })).json()).sources;
    assert.deepStrictEqual(await sources(), []); // unpaid orders don't count
    db.prepare("UPDATE decision_readings SET payment_status = 'paid' WHERE source = 'mei.ling_88'").run();
    assert.deepStrictEqual(await sources(), [{ source: 'mei.ling_88', destiny: 1, questions: 1, cents: 5900 }]);
  });
});

test('affiliate payouts: last month is owed once, refunds come off the next payout, own links earn nothing', async () => {
  process.env.ADMIN_KEY = 'adm-test';
  const db = getDb();
  const add = (ref, source, product, status, when) => db.prepare(`INSERT INTO decision_readings
      (reference, product, name, email, question, amount_cents, payment_method, payment_status, source, created_at)
    VALUES (?, ?, 'A', 'a@example.com', '', 1000, 'paynow', ?, ?, datetime('now', '+8 hours', 'start of month', ?, '-8 hours'))`).run(ref, product, status, source, when);
  add('PAY-1', 'jun', 'destiny', 'paid', '-1 second'); // last second of last month, Singapore time
  add('PAY-2', 'jun', 'question', 'paid', '-10 days');
  add('PAY-3', 'jun', 'destiny', 'pending', '-10 days'); // never paid
  add('PAY-4', 'jun', 'destiny', 'paid', '+0 seconds'); // first second of this month
  add('PAY-5', 'ig', 'destiny', 'paid', '-10 days');
  add('PAY-6', 'ad-jun-1', 'destiny', 'paid', '-10 days');
  add('PAY-7', 'iggy', 'destiny', 'paid', '-10 days'); // a real person whose name starts with "ig"
  await withServer(async base => {
    const headers = { 'x-admin-key': 'adm-test', 'Content-Type': 'application/json' };
    const list = async () => (await (await fetch(`${base}/api/admin/orders`, { headers })).json()).payouts;
    const jun = async () => { const { lastPaid, ...p } = (await list()).find(p => p.source === 'jun'); return { ...p, paidBefore: !!lastPaid }; };
    const pay = (source, dueCents, h = headers) => fetch(`${base}/api/admin/payouts`, { method: 'POST', headers: h, body: JSON.stringify({ source, dueCents }) }).then(r => r.status);

    assert.deepStrictEqual((await list()).map(p => p.source).filter(s => /^(ig|ad|jun)/.test(s)).sort(), ['iggy', 'jun']);
    assert.deepStrictEqual(await jun(), { source: 'jun', readings: 1, questions: 1, dueCents: 1300, monthCents: 300, paidBefore: false });
    assert.strictEqual(await pay('jun', 1300, { 'Content-Type': 'application/json' }), 401);
    assert.strictEqual(await pay('jun', 1000), 409); // not the amount owed
    assert.strictEqual(await pay('ig', 300), 409);
    assert.strictEqual(await pay('jun', 1300), 200);
    assert.strictEqual(await pay('jun', 1300), 409); // a second tap can't pay twice
    assert.deepStrictEqual(await jun(), { source: 'jun', readings: 0, questions: 0, dueCents: 0, monthCents: 300, paidBefore: true });

    db.prepare("UPDATE decision_readings SET payment_status = 'refunded' WHERE reference = 'PAY-1'").run();
    assert.strictEqual((await jun()).dueCents, -300);
    assert.strictEqual(await pay('jun', -300), 409);
    add('PAY-8', 'jun', 'question', 'paid', '-5 days'); // e.g. a late PayNow confirmation
    assert.strictEqual((await jun()).dueCents, 700);
    assert.strictEqual(await pay('jun', 700), 200);
    assert.strictEqual((await jun()).dueCents, 0);
  });
});

test('a paid destiny order is generated with year-ahead facts and delivered', async () => {
  let call;
  llm.generateDestinyReading = async (who, facts) => { call = { who, facts }; return { text: '## Hello\n\nA reading.', model: 'stub' }; };
  llm.generateDecisionReading = async () => { throw new Error('wrong generator'); };

  const db = getDb();
  db.prepare(`INSERT INTO decision_readings (reference, product, name, email, question, language,
      birth_year, birth_month, birth_day, birth_hour, gender, amount_cents, currency, payment_method, payment_status)
    VALUES ('DST-TEST0001', 'destiny', 'Mei', 'mei@example.com', '', 'en', 1990, 5, 20, 4, 'female', 1000, 'SGD', 'paynow', 'paid')`).run();

  const result = await fulfillOrder('DST-TEST0001');
  assert.deepStrictEqual(result, { delivered: true });
  assert.strictEqual(call.who.reference, 'DST-TEST0001');
  assert.ok(call.facts.outlook.year >= 2026);
  assert.match(call.facts.outlook.annualPillar.ganZhi, /^..$/);
  const row = db.prepare("SELECT * FROM decision_readings WHERE reference = 'DST-TEST0001'").get();
  assert.ok(row.delivered_at);
  assert.strictEqual(row.reading_text, '## Hello\n\nA reading.');
});

test('an unpaid destiny order is never fulfilled', async () => {
  getDb().prepare(`INSERT INTO decision_readings (reference, product, name, email, question, language,
      birth_year, birth_month, birth_day, gender, amount_cents, currency, payment_method, payment_status)
    VALUES ('DST-TEST0002', 'destiny', 'Raj', 'raj@example.com', '', 'en', 1985, 1, 2, 'male', 1000, 'SGD', 'paynow', 'paynow_claimed')`).run();
  assert.deepStrictEqual(await fulfillOrder('DST-TEST0002'), { skipped: 'not_paid' });
});

test('the delivered email invites the S$49 question reading for this order', () => {
  const html = upsellBlock({ reference: 'DST-ABCD1234' });
  assert.match(html, /S\$49/);
  assert.match(html, /\/destiny\?ask=DST-ABCD1234/);
});

// ── Card payment via the Stripe Payment Link + webhook ──
const express = require('express');
const Stripe = require('stripe');
const { router, stripeWebhook } = require('../routes/decisionReading');

async function withServer(fn) {
  const app = express();
  app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), stripeWebhook);
  app.use(express.json());
  app.use('/api', router);
  const server = app.listen(0);
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

const ORDER = { name: 'Ana', email: 'ana@example.com', birthYear: 1992, birthMonth: 3, birthDay: 9,
  birthTime: '23:15', gender: 'female', language: 'en', paymentMethod: 'stripe' };

function sendWebhook(base, session) {
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: session } });
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test' });
  return fetch(`${base}/api/stripe-webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': header }, body: payload });
}

test('card orders go to the S$10 payment link, tagged with the order reference', async () => {
  delete process.env.STRIPE_SECRET_KEY;
  await withServer(async base => {
    const cfg = await (await fetch(`${base}/api/payment-config`)).json();
    assert.strictEqual(cfg.destinyCardEnabled, true);

    const r = await fetch(`${base}/api/destiny-reading`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ORDER) });
    const j = await r.json();
    assert.strictEqual(r.status, 200, JSON.stringify(j));
    const url = new URL(j.checkoutUrl);
    assert.strictEqual(url.origin + url.pathname, 'https://buy.stripe.com/14A6oA5vEgYIgkmdlfbII05');
    assert.strictEqual(url.searchParams.get('client_reference_id'), j.reference);
    assert.strictEqual(url.searchParams.get('prefilled_email'), 'ana@example.com');
    const row = getDb().prepare('SELECT * FROM decision_readings WHERE reference = ?').get(j.reference);
    assert.strictEqual(row.birth_hour, 0); // 23:15 is the 子 hour
  });
});

test('webhook: a paid S$10 session fulfils; underpaid or unpaid sessions do not', async () => {
  const delivered = [];
  llm.generateDestinyReading = async who => { delivered.push(who.reference); return { text: 'Reading', model: 'stub' }; };
  const db = getDb();
  const add = ref => db.prepare(`INSERT INTO decision_readings (reference, product, name, email, question, language,
      birth_year, birth_month, birth_day, gender, amount_cents, currency, payment_method, payment_status)
    VALUES (?, 'destiny', 'Lee', 'lee@example.com', '', 'en', 1988, 8, 8, 'male', 1000, 'SGD', 'stripe', 'pending')`).run(ref);
  add('DST-PAID0001'); add('DST-CHEAP001'); add('DST-WAIT0001');
  const status = ref => db.prepare('SELECT payment_status FROM decision_readings WHERE reference = ?').get(ref).payment_status;

  await withServer(async base => {
    assert.strictEqual((await sendWebhook(base, { client_reference_id: 'DST-PAID0001', amount_total: 1000, currency: 'sgd', payment_status: 'paid' })).status, 200);
    await sendWebhook(base, { client_reference_id: 'DST-CHEAP001', amount_total: 400, currency: 'sgd', payment_status: 'paid' });
    await sendWebhook(base, { client_reference_id: 'DST-WAIT0001', amount_total: 1000, currency: 'sgd', payment_status: 'unpaid' });
    const bad = await fetch(`${base}/api/stripe-webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=bad' }, body: '{}' });
    assert.strictEqual(bad.status, 400);
  });
  await new Promise(r => setTimeout(r, 50)); // fulfilment runs after the webhook replies
  assert.strictEqual(status('DST-PAID0001'), 'paid');
  assert.deepStrictEqual(delivered, ['DST-PAID0001']);
  assert.strictEqual(status('DST-CHEAP001'), 'pending');
  assert.strictEqual(status('DST-WAIT0001'), 'pending');
});

test('S$49 upsell: a question order is opened on the destiny chart and sent to the $49 link', async () => {
  const db = getDb();
  db.prepare(`INSERT INTO decision_readings (reference, product, name, email, question, language,
      birth_year, birth_month, birth_day, birth_hour, gender, amount_cents, currency, payment_method, payment_status)
    VALUES ('DST-UPSELL01', 'destiny', 'Siti', 'siti@example.com', '', 'zh', 1995, 11, 3, 6, 'female', 1000, 'SGD', 'stripe', 'paid')`).run();
  const post = (base, ref, questions, phone = '+65 9123 4567') => fetch(`${base}/api/destiny-reading/${ref}/question`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ questions, phone }) });

  await withServer(async base => {
    const r = await post(base, 'DST-UPSELL01', ['Should I open my own bakery next year?', '', 'Will my health improve this year?']);
    const j = await r.json();
    assert.strictEqual(r.status, 200, JSON.stringify(j));
    const url = new URL(j.checkoutUrl);
    assert.strictEqual(url.origin + url.pathname, 'https://buy.stripe.com/7sY8wIe2afUE7NQ4OJbII06');
    assert.strictEqual(url.searchParams.get('client_reference_id'), j.reference);
    assert.strictEqual(url.searchParams.get('prefilled_email'), 'siti@example.com');
    const row = db.prepare('SELECT * FROM decision_readings WHERE reference = ?').get(j.reference);
    assert.strictEqual(row.product, 'question');
    assert.strictEqual(row.amount_cents, 4900);
    assert.strictEqual(row.question, '1. Should I open my own bakery next year?\n\n2. Will my health improve this year?');
    assert.deepStrictEqual([row.email, row.phone, row.language, row.birth_year, row.birth_hour], ['siti@example.com', '+65 9123 4567', 'zh', 1995, 6]);
    assert.strictEqual((await post(base, 'DST-UPSELL01', ['Should I move abroad?'], '')).status, 400); // WhatsApp number required

    assert.strictEqual((await post(base, 'DST-NOPE0000', ['Should I move abroad?'])).status, 404);
    assert.strictEqual((await post(base, 'DST-UPSELL01', ['hi'])).status, 400);
    assert.strictEqual((await post(base, 'DST-UPSELL01', ['', ''])).status, 400);
    assert.strictEqual((await post(base, 'DST-UPSELL01', ['Question one?', 'Question two?', 'Question three?', 'Question four?'])).status, 400);
    // A single question is stored as-is, without numbering
    const one = await (await post(base, 'DST-UPSELL01', ['Should I move to Penang?'])).json();
    assert.strictEqual(db.prepare('SELECT question FROM decision_readings WHERE reference = ?').get(one.reference).question, 'Should I move to Penang?');

    // Paying only S$10 against a S$49 order does not unlock it
    await sendWebhook(base, { client_reference_id: j.reference, amount_total: 1000, currency: 'sgd', payment_status: 'paid' });
    assert.strictEqual(db.prepare('SELECT payment_status FROM decision_readings WHERE reference = ?').get(j.reference).payment_status, 'pending');
  });
});

test('S$49 reading: the AI draft goes to the owner for WhatsApp, not to the customer', async () => {
  const calls = [];
  const fulfillment = require('../services/fulfillment');
  llm.generateDecisionReading = async who => { calls.push(['gen', who.product]); return { text: '## Q1\n\nAnswer', model: 'stub' }; };
  const db = getDb();
  db.prepare(`INSERT INTO decision_readings (reference, product, name, email, phone, question, language,
      birth_year, birth_month, birth_day, gender, amount_cents, currency, payment_method, payment_status)
    VALUES ('GGQ-TEST0001', 'question', 'Wei', 'wei@example.com', '+65 9000 0000', '1. A?\n\n2. B?', 'en', 1991, 4, 4, 'male', 4900, 'SGD', 'stripe', 'paid')`).run();
  const result = await fulfillment.fulfillOrder('GGQ-TEST0001');
  assert.deepStrictEqual(result, { drafted: true });
  assert.deepStrictEqual(calls, [['gen', 'question']]);
  const row = db.prepare('SELECT * FROM decision_readings WHERE reference = ?').get('GGQ-TEST0001');
  assert.strictEqual(row.reading_text, '## Q1\n\nAnswer');
  assert.strictEqual(row.delivered_at, null); // the master marks it delivered after WhatsApp
});

test('a send Resend rejects counts as a failure, and the test sender never emails a customer', async () => {
  let calls = 0;
  const rejecting = { emails: { send: async () => { calls++; return { data: null, error: { message: 'domain not verified' } }; } } };
  const ok = { emails: { send: async () => { calls++; return { data: { id: 'e1' }, error: null }; } } };
  const owner = process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com';

  await assert.rejects(resendSend(rejecting, { from: 'G <hi@mingpan.live>', to: ['a@b.com'] }), /domain not verified/);
  await assert.rejects(resendSend(ok, { from: 'G <onboarding@resend.dev>', to: ['customer@gmail.com'], bcc: [owner] }), /test sender/);
  assert.strictEqual(calls, 1, 'the test-sender send must be refused before calling Resend');
  assert.strictEqual((await resendSend(ok, { from: 'G <onboarding@resend.dev>', to: [owner] })).data.id, 'e1');
  assert.strictEqual((await resendSend(ok, { from: 'G <hi@mingpan.live>', to: ['customer@gmail.com'] })).data.id, 'e1');
});

test('a Destiny Reading email opens with the visual chart card and ends with the S$49 button', () => {
  const f = require('../services/facts').computeReadingFacts({ birthYear: 1993, birthMonth: 8, birthDay: 14, hourBranch: 5, gender: 'female' }, '2026-12-12');
  f.outlook = { year: 2027, annualPillar: { ganZhi: '丁未', tenGod: 'Companion' } };
  const html = readingEmailHtml({ product: 'destiny', reference: 'DST-TEST', name: 'Lim Mei Ling,Grace' }, '<p>reading</p>', f);
  for (const s of ['Read for Lim Mei Ling Grace', 'Your Chart at a Glance', 'email/header.jpg', 'email/footer.jpg', 'Your Destiny,', '🕯️', '丁', 'Rooster', 'Monkey', 'Rabbit', 'Snake', 'Need more', 'Need less', 'Perfect', 'Face South', '丁未', '28-38', '?ask=DST-TEST', 'Ask Master Pan', 'S$49', 'Your Next Steps', 'Wear your colour'])
    assert.ok(html.includes(s), `missing ${s}`);
  assert.ok(html.indexOf('Chart at a Glance') < html.indexOf('<p>reading</p>'), 'card sits above the reading');
  assert.ok(!html.includes('<script') && !html.includes('<svg'), 'email-safe markup only');
  // A question order never gets the card.
  assert.ok(!readingEmailHtml({ product: 'question', reference: 'Q' }, '<p>x</p>', f).includes('chart at a glance'));
});

test('admin can reject, follow up once (3+ days after delivery, destiny only) and delete orders', async () => {
  process.env.ADMIN_KEY = 'adm-test';
  const express = require('express');
  const { router } = require('../routes/decisionReading');
  const app = express(); app.use(express.json()); app.use('/api', router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/admin/orders/`;
  const call = (path, method, body) => fetch(base + path, { method, headers: { 'x-admin-key': 'adm-test', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const db = getDb();
  const add = (ref, product, delivered) => db.prepare(`INSERT INTO decision_readings (reference, product, name, email, question, language,
      birth_year, birth_month, birth_day, birth_hour, gender, amount_cents, currency, payment_method, payment_status, delivered_at)
    VALUES (?, ?, 'Lim Mei Ling,Grace', 'j@example.com', '', 'en', 1993, 8, 14, 5, 'female', 1000, 'SGD', 'stripe', 'paid', ?)`).run(ref, product, delivered);
  try {
    add('DST-SPAM', 'destiny', null);
    assert.strictEqual((await (await call('DST-SPAM/status', 'POST', { paymentStatus: 'rejected' })).json()).order.payment_status, 'rejected');
    assert.strictEqual((await call('DST-SPAM/follow-up', 'POST')).status, 400); // never delivered
    assert.strictEqual((await call('DST-SPAM', 'DELETE')).status, 200);
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM decision_readings WHERE reference = 'DST-SPAM'").get().n, 0);
    assert.strictEqual((await call('DST-SPAM', 'DELETE')).status, 404);

    add('DST-FOLLOW', 'destiny', '2026-12-01 10:00:00');
    const r = await call('DST-FOLLOW/follow-up', 'POST');
    assert.strictEqual(r.status, 200);
    assert.ok((await r.json()).order.followed_up_at);
    assert.strictEqual((await call('DST-FOLLOW/follow-up', 'POST')).status, 409); // only once

    add('QST-FOLLOW', 'question', '2026-12-01 10:00:00');
    assert.strictEqual((await call('QST-FOLLOW/follow-up', 'POST')).status, 400); // S$10 readings only

    const res = await fetch(base + 'DST-FOLLOW', { method: 'DELETE' });
    assert.strictEqual(res.status, 401); // key required
  } finally { srv.close(); }
});

test('follow-up email: full name, S$49 button, signed Master Pan, no order number in sight', () => {
  const { _internal: { followUpEmailHtml } } = require('../services/email');
  const html = followUpEmailHtml({ reference: 'DST-TEST', product: 'destiny', name: 'Lim Mei Ling,Grace' });
  for (const s of ['Dear Lim Mei Ling Grace', 'Ask my 3 questions', 'S$49', '?ask=DST-TEST', 'Master Pan', 'email/follow-up-hero', 'Should I stay in my job'])
    assert.ok(html.includes(s), 'missing ' + s);
  // With a chart and a topic: their Day Master and questions for that topic.
  const love = followUpEmailHtml({ reference: 'DST-T2', product: 'destiny', name: 'Tan Wei Ming', topic: 'love', birth_year: 1991, birth_month: 8, birth_day: 19, birth_hour: 6, gender: 'male' });
  for (const s of ['Your Day Master', 'Yin Metal', 'the person I am seeing', '<strong style="color:#fff1c2">love</strong>'])
    assert.ok(love.includes(s), 'missing ' + s);
  assert.ok(!/undefined/.test(love + html));
  assert.ok(!/Uncle Jaga|<script|<svg/i.test(html));
});

test('payment reminder: unpaid S$10 orders only, once, never to someone who already paid', async () => {
  process.env.ADMIN_KEY = 'adm-test';
  const express = require('express');
  const { router } = require('../routes/decisionReading');
  const app = express(); app.use(express.json()); app.use('/api', router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/api/admin/orders/`;
  const remind = ref => fetch(base + ref + '/remind', { method: 'POST', headers: { 'x-admin-key': 'adm-test' } });
  const db = getDb();
  const add = (ref, email, status) => db.prepare(`INSERT INTO decision_readings (reference, product, name, email, question, language,
      birth_year, birth_month, birth_day, birth_hour, gender, amount_cents, currency, payment_method, payment_status)
    VALUES (?, 'destiny', 'Tan Wei Ming', ?, '', 'en', 1991, 8, 19, 6, 'male', 1000, 'SGD', 'stripe', ?)`).run(ref, email, status);
  try {
    add('DST-UNPAID', 'u@example.com', 'pending');
    const r = await remind('DST-UNPAID');
    assert.strictEqual(r.status, 200);
    assert.ok((await r.json()).order.reminded_at);
    assert.strictEqual((await remind('DST-UNPAID')).status, 409); // only once

    add('DST-PAIDNOW', 'u2@example.com', 'paid');
    assert.strictEqual((await remind('DST-PAIDNOW')).status, 400); // already paid
    add('DST-RETRY', 'U2@example.com', 'pending');
    assert.strictEqual((await remind('DST-RETRY')).status, 409); // same person paid on another order
  } finally { srv.close(); }
});

test('payment reminder email: first name, birth date, topic, pay link, guarantee', () => {
  const { _internal: { paymentReminderHtml } } = require('../services/email');
  const html = paymentReminderHtml({ name: 'Tan Wei Ming', birth_year: 1991, birth_month: 8, birth_day: 19, birth_hour: 6, gender: 'male', topic: 'career' }, 'https://buy.stripe.com/x?client_reference_id=DST-1');
  // Their real chart: 辛未 year, 辛 Yin Metal Day Master.
  for (const s of ['Tan,', '19 August 1991', 'your career', 'client_reference_id=DST-1', 'S$10', 'refund every cent', 'Master Pan', 'Four Pillars are cast', '辛', '未', '辛 Yin Metal', 'reminder-hero.jpg'])
    assert.ok(html.includes(s), 'missing ' + s);
  assert.ok(!/<script|<svg|undefined/i.test(html));
  // No topic, no birth date: those lines drop out cleanly.
  const bare = paymentReminderHtml({ name: '' }, 'https://x');
  assert.ok(bare.includes('friend,') && !bare.includes('most want to know') && !bare.includes('Four Pillars are cast') && !/undefined|\(\)/.test(bare));
});
