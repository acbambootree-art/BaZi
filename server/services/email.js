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

// ─── Visual chart card (top of a Destiny Reading) ────────────
// Email-safe: tables + inline styles only (no SVG, no scripts), so it renders in Gmail/Outlook.
const EL = {
  wood: { en: 'Wood', zh: '木', color: '#4caf6a', lucky: 'Green', swatch: '#4caf6a', dir: 'East' },
  fire: { en: 'Fire', zh: '火', color: '#e0553b', lucky: 'Red & orange', swatch: '#e0553b', dir: 'South' },
  earth: { en: 'Earth', zh: '土', color: '#c08a4a', lucky: 'Yellow & brown', swatch: '#d9a441', dir: 'Centre' },
  metal: { en: 'Metal', zh: '金', color: '#c9ccd4', lucky: 'White & gold', swatch: '#f1ece2', dir: 'West' },
  water: { en: 'Water', zh: '水', color: '#3f7fd1', lucky: 'Blue & black', swatch: '#3f7fd1', dir: 'North' },
};
const DAY_MASTER_IMAGE = {
  甲: ['🌳', 'a tall tree'], 乙: ['🌿', 'a flowering vine'], 丙: ['☀️', 'the sun'], 丁: ['🕯️', 'a candle flame'],
  戊: ['⛰️', 'a mountain'], 己: ['🌾', 'fertile fields'], 庚: ['⚔️', 'raw iron, a blade'], 辛: ['💎', 'a polished jewel'],
  壬: ['🌊', 'the ocean'], 癸: ['🌧️', 'rain and mist'],
};
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

// Landing-page look (promo.html): night navy, metallic gold, cinnabar, thin gold borders.
const GG = {
  night: '#070a16', panel: '#0d1024', line: '#3a3322', gold: '#e8c76f', goldHi: '#fff1c2', goldDeep: '#a87c2c',
  cinnabar: '#e0533a', text: '#f3ede0', sec: '#cbc3b4', mute: '#8f887c',
  display: "'Cinzel','Trajan Pro',Georgia,'Times New Roman',serif", zh: "'Noto Serif SC','Songti SC','PingFang SC',serif",
  ui: "'Inter',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif",
};
const ASSET = process.env.EMAIL_ASSET_URL || 'https://mingpan.live/email';
// Pure HTML ornament: an image divider shows as a black slab when Gmail dark mode recolours the email.
const ggDivider = () => `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:22px 0"><tr>
  <td width="45%" style="border-top:1px solid ${GG.goldDeep};font-size:0;line-height:0">&nbsp;</td>
  <td align="center" style="padding:0 10px;color:${GG.gold};font-size:12px;line-height:1;white-space:nowrap;vertical-align:middle">&#9670;</td>
  <td width="45%" style="border-top:1px solid ${GG.goldDeep};font-size:0;line-height:0">&nbsp;</td>
</tr></table>`;
// Name as typed, minus notes in brackets ("Harbie (it's lunar date)" -> "Harbie"); a comma between names becomes a space.
const displayName = n => String(n || '').replace(/[(（][^)）]*[)）]?/g, ' ').split(',').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
// Round gold glyph badge + section title, like the 命 / 行 / 运 badges on the landing page.
const ggTitle = (zh, title) => `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto 14px"><tr>
  <td style="width:34px;height:34px;border-radius:50%;border:1px solid #8a7440;background:#1a1810;text-align:center;vertical-align:middle;font-family:${GG.zh};font-size:15px;color:${GG.goldHi}">${zh}</td>
  <td style="padding-left:10px;font-family:${GG.display};font-size:13px;letter-spacing:0.16em;text-transform:uppercase;color:${GG.gold}">${title}</td></tr></table>`;
const ggPanel = inner => `<div style="background:${GG.panel};border:1px solid ${GG.line};border-radius:18px;padding:20px 16px;margin:0 0 14px">${inner}</div>`;

function chartCard(f) {
  if (!f || !f.pillars || !f.dayMaster) return '';
  const small = `font-family:${GG.ui};color:${GG.mute};font-size:11px;letter-spacing:0.08em;text-transform:uppercase`;
  const dm = f.dayMaster;
  const [icon, image] = DAY_MASTER_IMAGE[dm.stem] || ['✨', ''];
  const fav = (dm.favorableElements || []).map(e => e.toLowerCase());

  const dayMaster = ggPanel(`${ggTitle('命', 'Your Day Master')}
    <div style="text-align:center">
      <div style="font-size:46px;line-height:1.2">${icon}</div>
      <div style="font-family:${GG.display};font-size:24px;color:${GG.goldHi};margin-top:4px">${esc(dm.stem)} &middot; ${cap(dm.polarity)} ${EL[dm.element]?.en || ''}</div>
      <div style="font-family:${GG.ui};color:${GG.sec};font-size:14px;margin-top:6px">Your nature is ${image}. Strength: <b style="color:${GG.gold}">${esc(dm.strength)}</b></div>
    </div>`);

  const cols = ['year', 'month', 'day', 'hour'].map(k => {
    const p = f.pillars[k];
    if (!p) return `<td style="padding:10px 2px;text-align:center;${small}">${cap(k)}<br>unknown</td>`;
    const you = k === 'day';
    const ch = (c, el) => `<div style="font-family:${GG.zh};font-size:30px;line-height:1.3;color:${EL[el]?.color || GG.text}">${esc(c)}</div>`;
    return `<td style="padding:12px 2px;text-align:center;vertical-align:top;${you ? `background:#1c1a12;border:1px solid #8a7440;border-radius:12px` : ''}">
      <div style="${small};${you ? `color:${GG.gold}` : ''}">${you ? 'Day &middot; You' : cap(k)}</div>
      ${ch(p.stem.zh, p.stem.element)}${ch(p.branch.zh, p.branch.element)}
      <div style="font-family:${GG.ui};color:${GG.text};font-size:12px;margin-top:4px">${esc(p.branch.animal || '')}</div>
      <div style="font-family:${GG.ui};color:${GG.mute};font-size:11px">${esc(EL[p.stem.element]?.en || '')} &middot; ${esc(EL[p.branch.element]?.en || '')}</div>
    </td>`;
  }).join('');
  const pillars = ggPanel(`${ggTitle('柱', 'Your Four Pillars')}
    <table role="presentation" width="100%" cellspacing="4" cellpadding="0" style="table-layout:fixed"><tr>${cols}</tr></table>`);

  const fe = f.fiveElements || {};
  const max = Math.max(...Object.values(fe), 0.1);
  const avg = Object.values(fe).reduce((t, x) => t + x, 0) / 5;
  const rows = ['wood', 'fire', 'earth', 'metal', 'water'].map(k => {
    const v = fe[k] || 0, pct = Math.max(3, Math.round((v / max) * 100));
    // Favourable = need more. Unfavourable at or above the average share = need less; below it = already fine.
    const [label, col] = fav.includes(k) ? ['&#8593; Need more', '#8fe0a3']
      : v >= avg ? ['&#8595; Need less', '#f0957f'] : ['&#10003; Perfect', GG.gold];
    return `<tr>
      <td style="width:78px;padding:6px 8px 6px 0;font-family:${GG.ui};color:${GG.text};font-size:13px;white-space:nowrap"><span style="font-family:${GG.zh}">${EL[k].zh}</span> ${EL[k].en}</td>
      <td style="padding:6px 0"><div style="background:#1a1d33;border-radius:7px"><div style="width:${pct}%;height:14px;border-radius:7px;background:${EL[k].color}"></div></div></td>
      <td style="width:92px;padding:6px 0 6px 8px;font-family:${GG.ui};font-size:13px;font-weight:600;white-space:nowrap;color:${col}">${label}</td>
    </tr>`;
  }).join('');
  const elements = ggPanel(`${ggTitle('行', 'Your Five Elements')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>`);

  const luck = fav.filter(k => EL[k]).map(k => `
      <td style="padding:6px;text-align:center;vertical-align:top">
        <div style="width:44px;height:44px;border-radius:50%;margin:0 auto 8px;background:${EL[k].swatch};border:2px solid #8a7440"></div>
        <div style="font-family:${GG.ui};color:${GG.text};font-size:13px">${EL[k].lucky}</div>
        <div style="font-family:${GG.ui};color:${GG.mute};font-size:12px">Face ${EL[k].dir}</div>
      </td>`).join('');
  const lucky = luck ? ggPanel(`${ggTitle('福', 'Lucky Colours &amp; Directions')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>${luck}</tr></table>`) : '';

  const lp = f.currentLuckPillar, yr = f.outlook;
  const step = (title, big, sub) => `<td style="padding:6px;text-align:center;vertical-align:top;width:50%">
      <div style="${small}">${title}</div>
      <div style="font-family:${GG.zh};font-size:28px;color:${GG.gold};margin:6px 0 2px">${esc(big)}</div>
      <div style="font-family:${GG.ui};color:${GG.sec};font-size:13px">${sub}</div></td>`;
  const timeline = lp || (yr && yr.annualPillar) ? ggPanel(`${ggTitle('运', 'Your Timing')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
      ${lp ? step('Your decade now', lp.ganZhi, `Age ${esc(lp.ages)} &middot; ${esc(lp.tenGod)}`) : ''}
      ${yr && yr.annualPillar ? step(`The year ${yr.year}`, yr.annualPillar.ganZhi, esc(yr.annualPillar.tenGod || '')) : ''}
    </tr></table>`) : '';

  return `<div style="margin:0 0 6px">
    <div style="font-family:${GG.display};color:${GG.gold};font-size:14px;letter-spacing:0.2em;text-transform:uppercase;text-align:center;margin:0 0 16px">Your Chart at a Glance</div>
    ${dayMaster}${pillars}${elements}${lucky}${timeline}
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
      ${order.topic ? `<tr><td style="color:#9a9590">Topic</td><td>${esc(order.topic)}</td></tr>` : ''}
      ${order.source ? `<tr><td style="color:#9a9590">Came from</td><td>${esc(order.source)}</td></tr>` : ''}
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
    subject: `Your ${productName(order)} is confirmed — Private & Confidential`,
    html,
    from: fromName(order),
  });
}

/**
 * Deliver the finished Focused Decision Reading to the customer.
 * The owner is BCC'd so every auto-generated reading can be spot-checked.
 */
// The reading email's HTML. chartFacts (Destiny Readings) adds the visual chart card on top.
// Three things to do after reading, from the customer's own favourable element and year.
function nextSteps(f) {
  const fav = ((f && f.dayMaster && f.dayMaster.favorableElements) || []).map(e => e.toLowerCase()).filter(k => EL[k]);
  const el = EL[fav[0]], yr = f && f.outlook;
  const steps = [
    el ? ['穿', 'Wear your colour', `This week, wear or carry <b style="color:${GG.goldHi}">${el.lucky.toLowerCase()}</b>: a shirt, a wallet, a phone case. It feeds the ${el.en} your chart is short of.`]
       : ['穿', 'Wear your colour', 'Pick the colours your reading named above and keep one on you this week.'],
    el ? ['向', 'Face your direction', `Turn your desk, or the head of your bed, toward the <b style="color:${GG.goldHi}">${el.dir}</b>. Small turn, steady help.`]
       : ['向', 'Arrange your space', 'Set up your desk or bed the way your reading suggested.'],
    ['记', 'Keep this letter', `Save this email. Before any big decision${yr && yr.year ? ` in ${yr.year}` : ''}, read your Timing card again.`],
  ];
  const row = ([zh, title, text], i) => `<tr>
      <td style="width:44px;vertical-align:top;padding:0 12px 18px 0"><div style="width:40px;height:40px;line-height:40px;border-radius:50%;border:1px solid #8a7440;background:#1a1810;text-align:center;font-family:${GG.zh};font-size:17px;color:${GG.goldHi}">${zh}</div></td>
      <td style="vertical-align:top;padding:0 0 18px">
        <div style="font-family:${GG.display};color:${GG.gold};font-size:14px;letter-spacing:0.08em"><span style="color:${GG.cinnabar}">${i + 1}.</span> ${title}</div>
        <div style="font-family:${GG.ui};color:${GG.text};font-size:15px;line-height:1.6;margin-top:4px">${text}</div>
      </td></tr>`;
  return ggPanel(`${ggTitle('步', 'Your Next Steps')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${steps.map(row).join('')}</table>`);
}

// The S$49 invitation: Master Pan's seal, sample questions, gold button.
function askMasterPan(url, f) {
  const yr = (f && f.outlook && f.outlook.year) || new Date().getFullYear() + 1;
  const stars = `<div style="font-family:${GG.ui};color:#8a7440;font-size:12px;letter-spacing:0.6em">&#10022; &#183; &#10022; &#183; &#10022;</div>`;
  const chip = q => `<div style="display:inline-block;margin:4px 3px;padding:8px 14px;border:1px solid ${GG.line};border-radius:999px;font-family:Georgia,serif;font-style:italic;color:${GG.sec};font-size:14px">&ldquo;${q}&rdquo;</div>`;
  return `<div style="border:1px solid #8a7440;border-radius:22px;padding:4px;margin:0 0 8px"><div style="background:${GG.panel};border:1px solid ${GG.line};border-radius:18px;padding:28px 20px 26px;text-align:center">
    ${stars}
    <table role="presentation" cellspacing="0" cellpadding="0" style="margin:18px auto 14px"><tr><td style="width:66px;height:66px;border-radius:50%;border:2px solid ${GG.gold};background:#1a1408;text-align:center;vertical-align:middle;font-family:${GG.zh};font-size:32px;color:${GG.goldHi}">問</td></tr></table>
    <div style="font-family:${GG.ui};color:${GG.cinnabar};font-size:11px;letter-spacing:0.2em;text-transform:uppercase">Go deeper &middot; <span style="font-family:${GG.zh}">一事一断</span></div>
    <div style="font-family:${GG.display};color:${GG.goldHi};font-size:26px;line-height:1.2;margin:10px 0 8px">Ask Master Pan</div>
    <div style="font-family:Georgia,serif;font-style:italic;color:${GG.gold};font-size:16px;line-height:1.5;margin-bottom:14px">Your chart has shown you the road.<br>Master Pan can tell you where it turns.</div>
    <div style="font-family:${GG.ui};color:${GG.text};font-size:15px;line-height:1.65;margin:0 0 16px">Bring up to three questions: a job, a love, a move, a year. Each is read against your full chart and its timing, and Master Pan answers you personally on WhatsApp within 24 hours.</div>
    <div style="margin:0 0 22px">${chip('Should I take the offer, or wait?')}${chip(`Is ${yr} the year to settle down?`)}${chip('Which month is right to move house?')}</div>
    <a href="${url}" style="display:inline-block;padding:17px 26px;border-radius:14px;background:${GG.gold};background-image:linear-gradient(135deg,#f6e0a0,${GG.gold} 45%,${GG.goldDeep});color:#1b1406;font-family:${GG.display};font-weight:700;font-size:14px;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;white-space:nowrap">Ask Master Pan &middot; S$49</a>
    <div style="font-family:${GG.ui};color:${GG.mute};font-size:12px;margin:12px 0 18px">Up to 3 questions &middot; personal WhatsApp reply in 24 hours</div>
    ${stars}
  </div></div>`;
}

// The S$10 Destiny Reading: full Gods & Ghosts look (art header, chart card, gold button, lantern footer).
function destinyEmailHtml(order, readingHtml, chartFacts) {
  const fullName = displayName(order.name);
  // Restyle the reading's markup (from fulfillment's readingToHtml) into the landing-page look.
  const body = readingHtml
    .replace(/<h3 style="[^"]*">/g, `<h3 style="font-family:${GG.display};color:${GG.gold};font-size:18px;font-weight:600;letter-spacing:0.06em;margin:30px 0 12px"><span style="color:${GG.cinnabar};font-size:12px;vertical-align:middle">&#9670;</span>&nbsp; `)
    .replace(/<hr[^>]*>/g, ggDivider())
    .replace(/<p style="margin:0 0 14px;font-size:15px;line-height:1.75;color:#e8e6f0">/g, `<p style="margin:0 0 16px;font-family:${GG.ui};font-size:16px;line-height:1.75;color:${GG.text}">`)
    .replace(/<strong>/g, `<strong style="color:${GG.goldHi}">`);
  const url = `${PROMO_URL}?ask=${encodeURIComponent(order.reference)}`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark">
<link href="https://fonts.googleapis.com/css2?family=Cinzel:wght@600;700&family=Inter:wght@400;600&family=Noto+Serif+SC:wght@600&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:${GG.night}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${GG.night}" bgcolor="${GG.night}"><tr><td align="center" style="padding:0">
<div style="max-width:600px;margin:0 auto;background:${GG.night};color:${GG.text};text-align:left">
  <img src="${ASSET}/header.jpg" width="600" alt="Gods &amp; Ghosts" style="display:block;width:100%;max-width:600px;height:auto;border:0">
  <div style="padding:0 22px">
    <div style="text-align:center;padding-top:18px">
      <div style="font-family:${GG.display};color:${GG.gold};font-size:15px;letter-spacing:0.32em">GODS &amp; GHOSTS</div>
      <div style="display:inline-block;margin-top:12px;padding:6px 14px;border:1px solid #6b5a33;border-radius:999px;font-family:${GG.ui};font-size:11px;letter-spacing:0.14em;color:${GG.sec};text-transform:uppercase"><span style="color:${GG.cinnabar}">&#9679;</span>&nbsp; Destiny Reading &middot; <span style="font-family:${GG.zh};letter-spacing:0.2em">八字精批</span></div>
      <h1 style="font-family:${GG.display};font-size:34px;line-height:1.15;font-weight:700;color:${GG.gold};margin:16px 0 6px;letter-spacing:0.02em">Your Destiny,<br>Revealed</h1>
      ${fullName ? `<div style="font-family:Georgia,serif;font-style:italic;color:${GG.sec};font-size:17px">Read for ${esc(fullName)}</div>` : ''}
    </div>
    ${ggDivider()}
    ${chartCard(chartFacts)}
    ${ggDivider()}
    <div style="font-family:${GG.display};color:${GG.gold};font-size:14px;letter-spacing:0.2em;text-transform:uppercase;text-align:center;margin:0 0 6px">Your Full Reading</div>
    ${body}
    ${ggDivider()}
    ${nextSteps(chartFacts)}
    ${ggDivider()}
    ${askMasterPan(url, chartFacts)}
    <p style="font-family:${GG.ui};color:${GG.mute};font-size:13px;line-height:1.7;text-align:center;margin:26px 0 0">Anything unclear? Just reply to this email and we'll help.<br>Order reference ${esc(order.reference)}</p>
  </div>
  <img src="${ASSET}/footer.jpg" width="600" alt="" style="display:block;width:100%;max-width:600px;height:auto;border:0;margin-top:18px">
  <div style="font-family:${GG.display};color:${GG.gold};font-size:12px;letter-spacing:0.28em;text-align:center;padding:6px 20px 30px">GODS &amp; GHOSTS &middot; MINGPAN.LIVE</div>
</div>
</td></tr></table></body></html>`;
}

function readingEmailHtml(order, readingHtml, chartFacts) {
  if (isDestiny(order)) return destinyEmailHtml(order, readingHtml, chartFacts);
  return `
  <div style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:620px;margin:0 auto;background:#0a0a0f;color:#e8e6f0;padding:36px;border-radius:14px">
    ${brandHeader(order)}
    <h2 style="color:#c9a44a;margin:0 0 18px;text-align:center">Your ${productName(order)}</h2>
    ${questionBox(order)}
    ${readingHtml}
    <p style="color:#9a9590;font-size:13px;line-height:1.7;margin-top:26px">
      If anything in this reading is unclear, just reply to this email — we're happy to clarify.
    </p>
    <p style="color:#5c5856;font-size:12px;margin-top:18px">Order reference: ${esc(order.reference)}</p>
    <p style="color:#5c5856;font-size:11px;font-style:italic;margin-top:14px;text-align:center">The stars incline, they do not compel.</p>
  </div>`;
}

async function sendReadingDelivery(order, readingHtml, chartFacts) {
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
  const bcc = process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com';
  const client = getResend();
  const html = readingEmailHtml(order, readingHtml, chartFacts);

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
      subject: `Your ${productName(order)} — Private & Confidential`,
      html,
    });
    console.log(`[EMAIL] Delivered reading ${order.reference} to ${order.email}`, result?.data?.id || '');
    return { success: true, id: result.data?.id };
  } catch (err) {
    console.error(`[EMAIL] Failed to deliver reading ${order.reference}:`, err.message);
    return { success: false, error: err.message };
  }
}

// A few days after delivery: the reading showed who they are; three questions tell them what to do.
// Example questions per order-form topic, so nobody stalls on "what do I ask?".
const FOLLOW_UP_QUESTIONS = {
  love: ['Is the person I am seeing right for me in the long run?', 'When in 2027 is the best time to commit, or to move on?', 'Why do my relationships keep ending the same way?'],
  career: ['Should I stay in my job or move in 2027?', 'Is this the right time to start my own business?', 'Which months in 2027 are best to ask for a raise or change roles?'],
  money: ['Is 2027 a year to invest or a year to save?', 'Is now the right time to buy property?', 'Where is my money most likely to come from: a job, a business or investments?'],
  growth: ['What keeps holding me back, and how do I work with it?', 'Does my nature suit stability or change right now?', 'What should I focus on in 2027 to feel at peace?'],
};
const FOLLOW_UP_MIXED = ['Should I stay in my job or move in 2027?', 'Is the person I am seeing right for me in the long run?', 'Is 2027 a year to invest or a year to save?'];

function followUpEmailHtml(order) {
  const fullName = displayName(order.name);
  const url = `${PROMO_URL}?ask=${encodeURIComponent(order.reference)}`;
  const topic = REMINDER_TOPIC[order.topic];
  const questions = FOLLOW_UP_QUESTIONS[order.topic] || FOLLOW_UP_MIXED;
  const f = reminderPillars(order);
  const p = t => `<p style="margin:0 0 16px;font-family:${GG.ui};font-size:16px;line-height:1.75;color:${GG.text}">${t}</p>`;
  const gold = t => `<strong style="color:${GG.goldHi}">${t}</strong>`;
  const label = t => `<div style="font-family:${GG.display};font-size:12px;letter-spacing:0.16em;text-transform:uppercase;color:${GG.gold};margin-bottom:10px">${t}</div>`;
  const button = text => `<div style="text-align:center;margin:24px 0 10px">
      <a href="${url}" style="display:inline-block;padding:18px 28px;border-radius:14px;background:${GG.gold};background-image:linear-gradient(135deg,#f6e0a0,${GG.gold} 45%,${GG.goldDeep});color:#1b1406;font-family:${GG.display};font-weight:700;font-size:14px;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;white-space:nowrap">${text}</a>
    </div>`;

  // Their Day Master, straight from the chart they already paid for.
  let dmCard = '';
  if (f && f.dayMaster) {
    const dm = f.dayMaster, el = EL[String(dm.element).toLowerCase()] || {};
    const [icon, image] = DAY_MASTER_IMAGE[dm.stem] || ['', ''];
    const fav = (dm.favorableElements || []).map(e => (EL[e.toLowerCase()] || {}).en || e);
    const favText = fav.length > 1 ? fav.slice(0, -1).join(', ') + ' and ' + fav[fav.length - 1] : fav.join('');
    dmCard = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 20px;background:${GG.panel};border:1px solid ${GG.line};border-radius:18px"><tr>
      <td width="92" style="padding:16px 0 16px 16px;vertical-align:middle"><div style="width:72px;height:72px;border-radius:50%;border:1px solid #8a7440;background:#1a1810;text-align:center;line-height:72px;font-family:${GG.zh};font-size:38px;font-weight:700;color:${el.color || GG.gold}">${dm.stem}</div></td>
      <td style="padding:16px 16px 16px 6px;vertical-align:middle;font-family:${GG.ui}">
        <div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:${GG.mute}">Your Day Master</div>
        <div style="font-size:18px;font-weight:700;color:${el.color || GG.gold};margin:2px 0">${cap(dm.polarity || '')} ${el.en || ''}${image ? ` <span style="font-weight:400;color:${GG.sec};font-size:15px">· ${icon} ${image}</span>` : ''}</div>
        ${favText ? `<div style="font-size:13px;color:${GG.sec}">Strengthened by ${favText}</div>` : ''}
      </td></tr></table>`;
  }

  const qList = questions.map((q, i) => `<tr>
      <td style="width:30px;padding:9px 0;vertical-align:top;font-family:${GG.display};font-size:15px;font-weight:700;color:${GG.gold}">${i + 1}.</td>
      <td style="padding:9px 0;font-family:Georgia,serif;font-style:italic;font-size:16px;line-height:1.5;color:${GG.text}">&ldquo;${q}&rdquo;</td></tr>`).join('');

  const stack = [
    ['问', `Up to ${gold('3 questions')}, any area of your life`],
    ['命', 'Each one read against your full chart, not just your sign'],
    ['时', `The timing: ${gold('which months in 2027')} to act, and which to wait out`],
    ['答', `A personal answer from me on ${gold('WhatsApp within 24 hours')}`],
    ['档', 'Your chart is already on file. Nothing to fill in again'],
  ].map(([zh, t]) => `<tr><td style="width:34px;padding:7px 0;vertical-align:top;font-family:${GG.zh};font-size:15px;color:${GG.goldHi}">${zh}</td>
      <td style="padding:7px 0;font-family:${GG.ui};font-size:15px;line-height:1.55;color:${GG.text}">${t}</td></tr>`).join('');

  const step = (n, t) => `<td width="33%" style="padding:0 4px;vertical-align:top;text-align:center">
      <div style="width:34px;height:34px;margin:0 auto 8px;border-radius:50%;border:1px solid ${GG.gold};font-family:${GG.display};font-weight:700;font-size:15px;line-height:34px;color:${GG.gold}">${n}</div>
      <div style="font-family:${GG.ui};font-size:13px;line-height:1.45;color:${GG.sec}">${t}</div></td>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"></head>
<body style="margin:0;padding:0;background:${GG.night}">
<div style="display:none;max-height:0;overflow:hidden">Your reading showed who you are. Now ask what to do next.</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${GG.night}" bgcolor="${GG.night}"><tr><td align="center" style="padding:0">
<div style="max-width:600px;margin:0 auto;background:${GG.night};color:${GG.text};text-align:left">
  <a href="${url}" style="display:block;text-decoration:none"><img src="${ASSET}/follow-up-hero.gif" width="600" alt="Three lantern-lit paths at a moonlit crossroads" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a>
  <div style="padding:0 22px">
    <div style="text-align:center;padding-top:18px">
      <div style="font-family:${GG.display};color:${GG.gold};font-size:15px;letter-spacing:0.32em">GODS &amp; GHOSTS</div>
      <h1 style="font-family:${GG.display};font-size:27px;line-height:1.22;font-weight:700;color:${GG.gold};margin:16px 0 0">Your reading showed<br>who you are.<br><span style="color:${GG.goldHi}">Now ask what to do.</span></h1>
    </div>
    ${ggDivider()}
    ${p(`Dear ${esc(fullName || 'friend')},`)}
    ${p(`A few days ago you read your chart. After a reading, the next question is almost always the same: ${gold('"That is me. So what do I do now?"')}`)}
    ${dmCard}
    ${p(`A Destiny Reading looks at your whole year. A real decision needs a straight answer, for ${topic ? gold(topic) : 'your life'}, for your chart, with dates on it. That is what a Decision Reading is for.`)}
    ${ggPanel(`${label('Questions people like you ask')}
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${qList}</table>
      <div style="font-family:${GG.ui};font-size:13px;color:${GG.mute};margin-top:8px">Use these, or ask your own. The more specific, the sharper the answer.</div>`)}
    ${ggPanel(`${label('What you get')}
      <table role="presentation" cellspacing="0" cellpadding="0">${stack}</table>
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid ${GG.line};font-family:${GG.ui};font-size:15px;line-height:1.6;color:${GG.sec}">
        All three for ${gold('S$49')}. That is about ${gold('S$16 a question')}, answered by a master, for decisions that shape your whole year.
      </div>`)}
    ${button('Ask my 3 questions &middot; S$49')}
    <div style="text-align:center;font-family:${GG.ui};font-size:13px;color:${GG.mute};margin-bottom:26px">Your chart is on file. Takes about 2 minutes.</div>
    ${label('<div style="text-align:center">How it works</div>')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 24px"><tr>
      ${step(1, 'Tap the button')}${step(2, 'Type up to 3 questions')}${step(3, 'Get my answer on WhatsApp within 24 hours')}
    </tr></table>
    ${p('The answers you need are already in your chart. You only have to ask.')}
    <p style="margin:0 0 18px;font-family:Georgia,serif;font-style:italic;font-size:17px;color:${GG.goldHi}">Master Pan</p>
    ${p(`<span style="color:${GG.sec};font-size:14px">P.S. Something in your reading unclear? Just reply to this email. That one is on me.</span>`)}
    ${button('Ask my 3 questions &middot; S$49')}
  </div>
  <img src="${ASSET}/footer.jpg" width="600" alt="" style="display:block;width:100%;max-width:600px;height:auto;border:0;margin-top:18px">
  <div style="font-family:${GG.display};color:${GG.gold};font-size:12px;letter-spacing:0.28em;text-align:center;padding:6px 20px 30px">GODS &amp; GHOSTS &middot; MINGPAN.LIVE</div>
</div>
</td></tr></table></body></html>`;
}

async function sendFollowUp(order) {
  const client = getResend();
  if (!client) return { success: true, dev: true };
  try {
    const result = await resendSend(client, {
      from: `Master Pan · Gods & Ghosts <${process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev'}>`,
      to: [order.email],
      bcc: [process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com'],
      subject: `${displayName(order.name).split(' ')[0] || 'Hi'}, your chart can answer 3 questions`,
      html: followUpEmailHtml(order),
    });
    return { success: true, id: result.data?.id };
  } catch (err) {
    console.error(`[EMAIL] Follow-up failed ${order.reference}:`, err.message);
    return { success: false, error: err.message };
  }
}

// Left the S$10 order form at the Stripe step: one reminder, straight back to payment.
const REMINDER_TOPIC = { love: 'love', career: 'your career', money: 'money', growth: 'your inner self' };
const BIRTH_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Their real Four Pillars, shown in the reminder; what they mean stays in the paid reading.
function reminderPillars(order) {
  if (!order.birth_year || !order.birth_month || !order.birth_day) return null;
  try {
    return require('./facts').computeReadingFacts({
      birthYear: order.birth_year, birthMonth: order.birth_month, birthDay: order.birth_day,
      hourBranch: order.birth_hour == null ? -1 : order.birth_hour, gender: order.gender || undefined,
    }, new Date().toISOString().slice(0, 10));
  } catch (e) {
    return null; // a chart that will not compute must never stop the reminder
  }
}

function pillarsCard(f, topic) {
  if (!f || !f.pillars || !f.dayMaster) return '';
  const cell = (label, zh, pillar, isDay) => {
    const stem = pillar && pillar.stem, branch = pillar && pillar.branch;
    const col = el => (EL[el] || {}).color || GG.mute;
    return `<td width="25%" style="padding:0 4px;vertical-align:top">
      <div style="border:1px solid ${isDay ? GG.gold : GG.line};border-radius:12px;background:${isDay ? '#16140c' : '#0a0d1d'};padding:10px 0 9px;text-align:center">
        <div style="font-family:${GG.ui};font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:${isDay ? GG.gold : GG.mute}">${label}</div>
        <div style="font-family:${GG.zh};font-size:12px;color:${GG.mute};margin-bottom:4px">${zh}</div>
        <div style="font-family:${GG.zh};font-size:30px;line-height:1.15;font-weight:700;color:${stem ? col(stem.element) : GG.mute}">${stem ? stem.zh : '?'}</div>
        <div style="font-family:${GG.zh};font-size:30px;line-height:1.15;font-weight:700;color:${branch ? col(branch.element) : GG.mute}">${branch ? branch.zh : '?'}</div>
        <div style="font-family:${GG.ui};font-size:11px;color:${GG.sec};margin-top:5px">${branch ? branch.animal : 'unknown'}</div>
      </div></td>`;
  };
  const P = f.pillars, dm = f.dayMaster;
  const el = EL[String(dm.element).toLowerCase()] || {};
  const [icon, image] = DAY_MASTER_IMAGE[dm.stem] || ['', ''];
  return ggPanel(`${ggTitle('命', 'Your Four Pillars are cast')}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
      ${cell('Year', '年', P.year)}${cell('Month', '月', P.month)}${cell('Day', '日 · you', P.day, true)}${cell('Hour', '時', P.hour)}
    </tr></table>
    <div style="font-family:${GG.ui};font-size:15px;line-height:1.6;color:${GG.text};text-align:center;margin:16px 4px 0">
      Your Day Master is <strong style="color:${el.color || GG.gold}">${dm.stem} ${cap(dm.polarity || '')} ${el.en || ''}</strong>${image ? `: ${icon} ${image}.` : '.'}
    </div>
    <div style="margin:14px 0 0;padding:12px 14px;border:1px dashed ${GG.goldDeep};border-radius:12px;text-align:center;font-family:${GG.ui};font-size:14px;line-height:1.55;color:${GG.sec}">
      &#128274; What this chart says about ${topic ? `<strong style="color:${GG.goldHi}">${topic}</strong>` : 'your 2027'} is written in your reading.
    </div>`);
}

function paymentReminderHtml(order, payUrl) {
  const first = displayName(order.name).split(' ')[0] || 'friend';
  const born = order.birth_day && order.birth_month && order.birth_year
    ? `${order.birth_day} ${BIRTH_MONTHS[order.birth_month - 1]} ${order.birth_year}` : '';
  const topic = REMINDER_TOPIC[order.topic];
  const p = t => `<p style="margin:0 0 16px;font-family:${GG.ui};font-size:16px;line-height:1.75;color:${GG.text}">${t}</p>`;
  const gold = t => `<strong style="color:${GG.goldHi}">${t}</strong>`;
  const row = (zh, t) => `<tr><td style="width:30px;padding:7px 0;vertical-align:top;font-family:${GG.zh};font-size:15px;color:${GG.goldHi}">${zh}</td>
    <td style="padding:7px 0;font-family:${GG.ui};font-size:15px;line-height:1.55;color:${GG.text}">${t}</td></tr>`;
  const button = label => `<div style="text-align:center;margin:26px 0 10px">
      <a href="${payUrl}" style="display:inline-block;padding:18px 28px;border-radius:14px;background:${GG.gold};background-image:linear-gradient(135deg,#f6e0a0,${GG.gold} 45%,${GG.goldDeep});color:#1b1406;font-family:${GG.display};font-weight:700;font-size:14px;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;white-space:nowrap">${label}</a>
    </div>`;
  // Cinnabar seal: the guarantee, stamped like a master's chop.
  const seal = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:6px 0 18px"><tr>
      <td width="70" style="vertical-align:middle"><div style="width:56px;height:56px;border:2px solid ${GG.cinnabar};border-radius:8px;background:#1d0c08;text-align:center;line-height:56px;font-family:${GG.zh};font-size:30px;font-weight:700;color:${GG.cinnabar}">保</div></td>
      <td style="vertical-align:middle;font-family:${GG.ui};font-size:15px;line-height:1.6;color:${GG.text}">${gold('The risk is all mine.')} If your reading does not sound like you, reply and I refund every cent. No questions asked.</td>
    </tr></table>`;
  const deadline = `<div style="text-align:center;margin:0 0 22px"><span style="display:inline-block;padding:8px 16px;border:1px solid ${GG.cinnabar};border-radius:99px;font-family:${GG.ui};font-size:13px;letter-spacing:0.04em;color:#f3b4a6">S$10 only until Chinese New Year &middot; 6 Feb</span></div>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"></head>
<body style="margin:0;padding:0;background:${GG.night}">
<div style="display:none;max-height:0;overflow:hidden">Your chart is cast. Your reading is one step away.</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${GG.night}" bgcolor="${GG.night}"><tr><td align="center" style="padding:0">
<div style="max-width:600px;margin:0 auto;background:${GG.night};color:${GG.text};text-align:left">
  <img src="${ASSET}/reminder-hero.jpg" width="600" alt="Your Four Pillars, waiting on a scroll" style="display:block;width:100%;max-width:600px;height:auto;border:0">
  <div style="padding:0 22px">
    <div style="text-align:center;padding-top:18px">
      <div style="font-family:${GG.display};color:${GG.gold};font-size:15px;letter-spacing:0.32em">GODS &amp; GHOSTS</div>
      <h1 style="font-family:${GG.display};font-size:28px;line-height:1.2;font-weight:700;color:${GG.gold};margin:16px 0 0">Your chart is cast.<br>It is waiting for you.</h1>
    </div>
    ${ggDivider()}
    ${p(`${esc(first)},`)}
    ${p(`You did the hard part. You gave us the moment you were born${born ? ` (${gold(esc(born))})` : ''}, and your Four Pillars are set. Then the payment did not go through, so your reading is on hold.`)}
    ${pillarsCard(reminderPillars(order), topic)}
    ${button('Unlock my reading &middot; S$10')}
    <div style="text-align:center;font-family:${GG.ui};font-size:13px;color:${GG.mute};margin-bottom:24px">Your details are saved. One tap and you are done.</div>
    ${ggPanel(`<div style="font-family:${GG.display};font-size:12px;letter-spacing:0.16em;text-transform:uppercase;color:${GG.gold};margin-bottom:8px">What you get</div>
      <table role="presentation" cellspacing="0" cellpadding="0">
        ${row('命', 'Who you really are: your Day Master and core character')}
        ${row('行', 'Your five elements: balance, lucky colours and directions')}
        ${row('运', 'Your 2027 Goat Year: career, wealth and love')}
        ${topic ? row('✦', `A section just on ${gold(topic)}, the thing you told us you most want to know`) : ''}
      </table>
      <div style="font-family:${GG.ui};font-size:14px;line-height:1.6;color:${GG.sec};margin-top:12px">A written report, emailed to you within 24 hours. A sit-down reading with a master usually costs S$50 or more. Yours is ${gold('S$10')}.</div>`)}
    ${seal}
    ${deadline}
    ${button('Unlock my reading &middot; S$10')}
    <p style="margin:22px 0 18px;font-family:Georgia,serif;font-style:italic;font-size:17px;color:${GG.goldHi}">Master Pan</p>
    ${p(`<span style="color:${GG.sec};font-size:14px">P.S. Card not working? Reply to this email and we will send you a PayNow QR instead.</span>`)}
  </div>
  <img src="${ASSET}/footer.jpg" width="600" alt="" style="display:block;width:100%;max-width:600px;height:auto;border:0;margin-top:18px">
  <div style="font-family:${GG.display};color:${GG.gold};font-size:12px;letter-spacing:0.28em;text-align:center;padding:6px 20px 30px">GODS &amp; GHOSTS &middot; MINGPAN.LIVE</div>
</div>
</td></tr></table></body></html>`;
}

async function sendPaymentReminder(order, payUrl) {
  const client = getResend();
  if (!client) return { success: true, dev: true };
  try {
    const result = await resendSend(client, {
      from: `Master Pan · Gods & Ghosts <${process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev'}>`,
      to: [order.email],
      bcc: [process.env.ORDER_NOTIFY_EMAIL || 'cj@360nightnday.com'],
      subject: `${displayName(order.name).split(' ')[0] || 'Hi'}, your chart is cast. One step left.`,
      html: paymentReminderHtml(order, payUrl),
    });
    return { success: true, id: result.data?.id };
  } catch (err) {
    console.error(`[EMAIL] Payment reminder failed ${order.reference}:`, err.message);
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
    ${order.topic ? `<p style="color:#cfcadf;font-size:14px;line-height:1.7">Topic they chose: <strong style="color:#c9a44a">${esc(order.topic)}</strong></p>` : ''}
    ${questionBox(order, 'Their question')}
  </div>`;
  return sendEmail({
    to,
    subject: `ACTION NEEDED: ${productName(order)} ${order.reference}`,
    html,
    replyTo: order.email,
  });
}

module.exports = { _internal: { upsellBlock, questionBox, resendSend, chartCard, readingEmailHtml, followUpEmailHtml, paymentReminderHtml }, sendFollowUp, sendPaymentReminder, sendVerificationEmail, sendOrderNotification, sendOrderConfirmation, sendReadingDelivery, sendDraftToMaster, sendFulfillmentAlert };
