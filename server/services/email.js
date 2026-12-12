const { Resend } = require('resend');
const fs = require('fs');
const path = require('path');

let resend;

function getResend() {
  if (!resend && process.env.RESEND_API_KEY) {
    resend = new Resend(process.env.RESEND_API_KEY);
  }
  return resend;
}

// Resend's SDK (v4) does not throw when it rejects a send: it returns { error }.
// Turn that into a throw, so callers' catch blocks see the failure instead of
// marking a reading delivered. Also refuse to email a customer from Resend's
// test sender (@resend.dev), which only reaches the Resend account owner.
async function resendSend(client, payload) {
  const owner = (process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com').toLowerCase();
  const sender = String(payload.from).match(/<([^>]+)>/)?.[1] || String(payload.from);
  const customers = (payload.to || []).filter(a => String(a).toLowerCase() !== owner);
  if (sender.endsWith('@resend.dev') && customers.length) {
    throw new Error(`not sent: ${sender} is Resend's test sender and cannot reach customers. Set RESEND_FROM_EMAIL to an address on a verified domain.`);
  }
  const result = await client.emails.send(payload);
  if (result?.error) throw new Error(`Resend rejected the send: ${result.error.message || JSON.stringify(result.error)}`);
  return result;
}

// Brand medallion for email headers. Email clients don't render SVG and often
// block data URIs, so reference a hosted PNG. The icon's dark background matches
// the emails' near-black cards, so it reads as just the gold emblem.
const EMAIL_LOGO_URL = process.env.EMAIL_LOGO_URL || 'https://mingpan.live/apple-touch-icon.png';
function emailLogo() {
  return `<img src="${EMAIL_LOGO_URL}" width="58" height="58" alt="Purpose-Star Astrology" style="display:block;margin:0 auto 14px;border-radius:50%;border:0">`;
}

/**
 * Send verification email to the user.
 * Falls back to console logging if no Resend API key is configured.
 */
async function sendVerificationEmail({ to, name, token }) {
  const baseUrl = process.env.VERIFICATION_BASE_URL || 'http://localhost:3000';
  const verifyUrl = `${baseUrl}/api/verify?token=${token}`;

  const fromEmail = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';

  // Load and populate HTML template
  let html = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'verification-email.html'),
    'utf8'
  );
  html = html
    .replace(/{{NAME}}/g, name)
    .replace(/{{VERIFY_URL}}/g, verifyUrl);

  const client = getResend();

  if (!client) {
    console.log('\n[EMAIL] No RESEND_API_KEY set — logging email to console:');
    console.log(`  To: ${to}`);
    console.log(`  Subject: Verify your Purpose-Star Astrology account`);
    console.log(`  Verify URL: ${verifyUrl}`);
    console.log('');
    return { success: true, dev: true };
  }

  try {
    const result = await resendSend(client, {
      from: `BaZi Calculator <${fromEmail}>`,
      to: [to],
      subject: 'Verify your Purpose-Star Astrology account',
      html: html,
    });

    console.log(`[EMAIL] Sent verification email to ${to}`, result);
    return { success: true, id: result.data?.id };
  } catch (err) {
    console.error(`[EMAIL] Failed to send to ${to}:`, err.message);
    return { success: false, error: err.message };
  }
}

// ─── Generic send helper (used by Focused Decision Reading) ──
async function sendEmail({ to, subject, html, replyTo, from = 'Purpose-Star Astrology' }) {
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
  const client = getResend();

  if (!client) {
    console.log('\n[EMAIL] No RESEND_API_KEY set — logging email to console:');
    console.log(`  To: ${to}`);
    console.log(`  Subject: ${subject}`);
    console.log('');
    return { success: true, dev: true };
  }

  try {
    const result = await resendSend(client, {
      from: `${from} <${fromEmail}>`,
      to: [to],
      subject,
      html,
      ...(replyTo ? { replyTo } : {}),
    });
    console.log(`[EMAIL] Sent "${subject}" to ${to}`, result?.data?.id || '');
    return { success: true, id: result.data?.id };
  } catch (err) {
    console.error(`[EMAIL] Failed to send "${subject}" to ${to}:`, err.message);
    return { success: false, error: err.message };
  }
}

const LANG_LABEL = { both: 'Bilingual (English + 中文)', en: 'English', zh: '中文' };
const STATUS_LABEL = {
  paid: 'PAID (Stripe)',
  paynow_claimed: 'PayNow — customer marked as paid (VERIFY before writing)',
  pending: 'Pending',
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

const isDestiny = order => order.product === 'destiny';
// The S$10 reading and its S$49 upsell are sold under the Gods & Ghosts brand.
const isGG = order => order.product === 'destiny' || order.product === 'question';
const PRODUCT_NAMES = { destiny: 'Destiny Reading', question: 'Decision Reading' };
const productName = order => PRODUCT_NAMES[order.product] || 'Focused Decision Reading';
const fromName = order => (isGG(order) ? 'Gods & Ghosts' : 'Purpose-Star Astrology');
// The S$49 reading is answered personally: the AI drafts it, the master sends it on WhatsApp.
const isQuestion = order => order.product === 'question';
const waLink = phone => `https://wa.me/${String(phone || '').replace(/\D/g, '')}`;

function brandHeader(order) {
  if (isGG(order)) {
    return `<div style="font-family:Georgia,'Times New Roman',serif;color:#e8c76f;font-size:20px;letter-spacing:0.3em;text-align:center;margin-bottom:4px">GODS &amp; GHOSTS</div>
    <div style="color:#9a9590;font-size:11px;letter-spacing:0.12em;text-align:center;margin-bottom:14px">八字精批 · BaZi readings</div>`;
  }
  return `${emailLogo()}
    <div style="color:#c9a44a;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:10px;text-align:center">Purpose-Star Astrology · 命星指引</div>`;
}

// The customer's question, if the product has one (the S$10 Destiny Reading doesn't).
function questionBox(order, label = 'Your question') {
  if (!order.question) return '';
  if (/^1\. /.test(order.question)) label += 's';
  return `
    <div style="background:rgba(201,164,74,0.06);border:1px solid rgba(201,164,74,0.2);border-radius:10px;padding:16px;margin:0 0 22px;text-align:left">
      <div style="color:#9a9590;font-size:12px;margin-bottom:6px">${label}</div>
      <div style="font-size:14px;line-height:1.6;color:#e8e6f0;white-space:pre-wrap">${esc(order.question)}</div>
    </div>`;
}

// Closing invitation on a Destiny Reading: the next step up is the S$49 Decision Reading.
// The link opens the "ask your question" step on /destiny for this order.
const PROMO_URL = process.env.PROMO_URL || 'https://mingpan.live/destiny';
function upsellBlock(order) {
  const url = `${PROMO_URL}?ask=${encodeURIComponent(order.reference)}`;
  return `
    <div style="margin-top:30px;padding:24px;border-radius:12px;text-align:center;background:linear-gradient(135deg,rgba(201,164,74,0.16),rgba(201,164,74,0.04));border:1px solid rgba(201,164,74,0.35)">
      <div style="color:#c9a44a;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:8px">Go deeper · 一事一断</div>
      <div style="color:#f1ece2;font-size:18px;font-weight:600;margin-bottom:8px">Ask the question your chart is hinting at</div>
      <div style="color:#cfcadf;font-size:14px;line-height:1.6;margin-bottom:18px">A Gods &amp; Ghosts Decision Reading takes up to three questions you're facing and reads each against your full chart and its timing. Written report, English and 中文.</div>
      <a href="${url}" style="display:inline-block;padding:13px 26px;border-radius:10px;background:#c9a44a;color:#1b1406;font-weight:700;text-decoration:none;font-size:14px">Ask up to 3 questions · S$49</a>
      <div style="color:#9a9590;font-size:12px;margin-top:12px">Our master replies to you personally on WhatsApp within 24 hours.</div>
    </div>`;
}

/**
 * Notify the business owner of a new Focused Decision Reading order,
 * with everything needed to write the report.
 */
async function sendOrderNotification(order) {
  const to = process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com';
  const birth = order.birth_year
    ? `${order.birth_year}-${String(order.birth_month).padStart(2, '0')}-${String(order.birth_day).padStart(2, '0')}`
      + (order.birth_hour >= 0 && order.birth_hour != null ? `, hour branch #${order.birth_hour}` : ', hour unknown')
      + (order.gender ? `, ${order.gender}` : '')
    : 'Not provided';
  const amount = `${order.currency} ${(order.amount_cents / 100).toFixed(2)}`;

  const html = `
  <div style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:560px;margin:0 auto;background:#0a0a0f;color:#e8e6f0;padding:32px;border-radius:14px">
    <h2 style="color:#c9a44a;margin:0 0 4px">New ${productName(order)}</h2>
    <p style="color:#9a9590;margin:0 0 20px;font-size:13px">Order <strong style="color:#c9a44a">${esc(order.reference)}</strong> · ${esc(amount)} · ${esc(STATUS_LABEL[order.payment_status] || order.payment_status)}</p>

    ${questionBox(order, 'Their question')}

    <table style="width:100%;font-size:13px;line-height:1.9;color:#cfcadf">
      <tr><td style="color:#9a9590;width:120px">Name</td><td>${esc(order.name)}</td></tr>
      <tr><td style="color:#9a9590">Email</td><td>${esc(order.email)}</td></tr>
      <tr><td style="color:#9a9590">Phone</td><td>${esc(order.phone) || '—'}</td></tr>
      <tr><td style="color:#9a9590">Language</td><td>${esc(LANG_LABEL[order.language] || order.language)}</td></tr>
      <tr><td style="color:#9a9590">Birth</td><td>${esc(birth)}</td></tr>
      <tr><td style="color:#9a9590">Payment</td><td>${esc(order.payment_method)}${order.paynow_reference ? ` · ref: ${esc(order.paynow_reference)}` : ''}</td></tr>
    </table>

    ${order.chart_summary ? `
    <div style="margin-top:18px;background:rgba(255,255,255,0.03);border-radius:10px;padding:16px">
      <div style="color:#c9a44a;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;margin-bottom:8px">Chart summary (from their free reading)</div>
      <pre style="font-family:'Segoe UI',sans-serif;font-size:13px;line-height:1.7;color:#cfcadf;white-space:pre-wrap;margin:0">${esc(order.chart_summary)}</pre>
    </div>` : ''}

    <p style="margin-top:22px;color:#9a9590;font-size:12px">Reply to this email to reach ${esc(order.name)} directly. ${isQuestion(order)
      ? 'Once paid, the AI draft is emailed to you here, to check and send on WhatsApp within 24 hours.'
      : order.payment_status === 'paid' ? 'The reading is generated and emailed automatically.' : 'Verify the PayNow transfer, then mark the order paid in the admin page; the reading is then generated and emailed automatically.'}</p>
  </div>`;

  return sendEmail({
    to,
    subject: `New ${productName(order)} — ${order.reference} (${STATUS_LABEL[order.payment_status] || order.payment_status})`,
    html,
    replyTo: order.email,
  });
}

/**
 * Confirm to the customer that their order was received.
 */
async function sendOrderConfirmation(order) {
  const paidLine = order.payment_status === 'paid'
    ? 'Your payment has been received in full.'
    : 'We\'ll verify your PayNow payment shortly.';

  const html = `
  <div style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:520px;margin:0 auto;background:#0a0a0f;color:#e8e6f0;padding:36px;border-radius:14px;text-align:center">
    ${brandHeader(order)}
    <h2 style="color:#c9a44a;margin:0 0 14px">We've received your reading</h2>
    <p style="color:#cfcadf;font-size:15px;line-height:1.7;margin:0 0 18px">
      Thank you, ${esc(order.name)}. ${paidLine} Your <strong>${productName(order)}</strong> is in our queue.
    </p>
    ${questionBox(order)}
    <p style="color:#cfcadf;font-size:14px;line-height:1.7;margin:0 0 8px">
      ${isQuestion(order)
        ? `Our master will reply to you personally on WhatsApp (${esc(order.phone)}) <strong style="color:#c9a44a">within 24 hours</strong>, in ${esc(LANG_LABEL[order.language] || 'English')}.`
        : isGG(order)
        ? `Your written ${esc(LANG_LABEL[order.language] || 'English')} reading will arrive in this inbox ${order.payment_status === 'paid' ? '<strong style="color:#c9a44a">within the hour</strong>' : 'once your payment is verified, <strong style="color:#c9a44a">within 24 hours</strong>'}.`
        : `You'll receive a written ${esc(LANG_LABEL[order.language] || 'bilingual')} report (600–1,000 words), tied entirely to your question, within <strong style="color:#c9a44a">24–48 hours</strong>.`}
    </p>
    <p style="color:#5c5856;font-size:12px;margin-top:22px">Order reference: ${esc(order.reference)}</p>
    <p style="color:#5c5856;font-size:11px;font-style:italic;margin-top:18px">The stars incline, they do not compel.</p>
  </div>`;

  return sendEmail({
    to: order.email,
    subject: `Your ${productName(order)} is confirmed — ${order.reference}`,
    html,
    from: fromName(order),
  });
}

/**
 * Deliver the finished Focused Decision Reading to the customer.
 * The owner is BCC'd so every auto-generated reading can be spot-checked.
 */
async function sendReadingDelivery(order, readingHtml) {
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
  const bcc = process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com';
  const client = getResend();

  const html = `
  <div style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:620px;margin:0 auto;background:#0a0a0f;color:#e8e6f0;padding:36px;border-radius:14px">
    ${brandHeader(order)}
    <h2 style="color:#c9a44a;margin:0 0 18px;text-align:center">Your ${productName(order)}</h2>
    ${questionBox(order)}
    ${readingHtml}
    ${isDestiny(order) ? upsellBlock(order) : ''}
    <p style="color:#9a9590;font-size:13px;line-height:1.7;margin-top:26px">
      If anything in this reading is unclear, just reply to this email — we're happy to clarify.
    </p>
    <p style="color:#5c5856;font-size:12px;margin-top:18px">Order reference: ${esc(order.reference)}</p>
    <p style="color:#5c5856;font-size:11px;font-style:italic;margin-top:14px;text-align:center">The stars incline, they do not compel.</p>
  </div>`;

  if (!client) {
    console.log('\n[EMAIL] No RESEND_API_KEY set — logging reading delivery to console:');
    console.log(`  To: ${order.email} (BCC: ${bcc})`);
    console.log(`  Subject: Your ${productName(order)} — ${order.reference}`);
    console.log('');
    return { success: true, dev: true };
  }

  try {
    const result = await resendSend(client, {
      from: `${fromName(order)} <${fromEmail}>`,
      to: [order.email],
      bcc: [bcc],
      subject: `Your ${productName(order)} — ${order.reference}`,
      html,
    });
    console.log(`[EMAIL] Delivered reading ${order.reference} to ${order.email}`, result?.data?.id || '');
    return { success: true, id: result.data?.id };
  } catch (err) {
    console.error(`[EMAIL] Failed to deliver reading ${order.reference}:`, err.message);
    return { success: false, error: err.message };
  }
}

/**
 * S$49 reading: send the AI draft to the owner, who checks it and has the
 * master send it to the customer on WhatsApp.
 */
async function sendDraftToMaster(order, readingHtml) {
  const to = process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com';
  const html = `
  <div style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:620px;margin:0 auto;background:#0a0a0f;color:#e8e6f0;padding:32px;border-radius:14px">
    <h2 style="color:#c9a44a;margin:0 0 6px">Send on WhatsApp within 24 hours</h2>
    <p style="color:#cfcadf;font-size:14px;line-height:1.7;margin:0 0 16px">S$49 reading <strong style="color:#c9a44a">${esc(order.reference)}</strong> for ${esc(order.name)}, paid ${esc(order.updated_at || '')}. Check the draft below, then send it to them on WhatsApp and click <b>Mark Delivered</b> in the admin page (it has a copy button that formats the draft for WhatsApp).</p>
    <p style="margin:0 0 20px"><a href="${waLink(order.phone)}" style="display:inline-block;padding:11px 22px;border-radius:10px;background:#25d366;color:#06210f;font-weight:700;text-decoration:none">Open WhatsApp chat · ${esc(order.phone)}</a></p>
    ${questionBox(order, 'Their question')}
    <div style="border-top:1px solid rgba(201,164,74,0.3);padding-top:6px">${readingHtml}</div>
  </div>`;
  return sendEmail({
    to,
    subject: `SEND ON WHATSAPP: S$49 reading ${order.reference} for ${order.name}`,
    html,
    replyTo: order.email,
  });
}

/**
 * Alert the owner that an order needs manual fulfillment.
 */
async function sendFulfillmentAlert(order, reason) {
  const to = process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com';
  const html = `
  <div style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:560px;margin:0 auto;background:#0a0a0f;color:#e8e6f0;padding:32px;border-radius:14px">
    <h2 style="color:#e07a5f;margin:0 0 10px">${productName(order)} needs manual fulfillment</h2>
    <p style="color:#cfcadf;font-size:14px;line-height:1.7">Order <strong style="color:#c9a44a">${esc(order.reference)}</strong> for ${esc(order.name)} (${esc(order.email)}).</p>
    <p style="color:#cfcadf;font-size:14px;line-height:1.7">${esc(reason)}</p>
    ${questionBox(order, 'Their question')}
  </div>`;
  return sendEmail({
    to,
    subject: `ACTION NEEDED: ${productName(order)} ${order.reference}`,
    html,
    replyTo: order.email,
  });
}

module.exports = { _internal: { upsellBlock, questionBox, resendSend }, sendVerificationEmail, sendOrderNotification, sendOrderConfirmation, sendReadingDelivery, sendDraftToMaster, sendFulfillmentAlert };
