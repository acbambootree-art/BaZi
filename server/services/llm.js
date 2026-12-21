'use strict';

// ============================================================
// Anthropic API wrappers.
//
// Two generators:
//   - generateDailyForecast: Haiku 4.5, structured JSON, one call per
//     interpretation key per day (cached by the forecast route).
//   - generateDecisionReading: Opus 4.8, bespoke per paid order.
//
// Both return null when no ANTHROPIC_API_KEY is configured so callers
// can fall back to template copy.
// ============================================================

const Anthropic = require('@anthropic-ai/sdk');

const DAILY_MODEL = 'claude-haiku-4-5';
const READING_MODEL = 'claude-opus-4-8';

let client;
function getClient() {
  if (!client && process.env.ANTHROPIC_API_KEY) {
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

function isConfigured() {
  return !!process.env.ANTHROPIC_API_KEY;
}

function firstText(response) {
  const block = response.content.find(b => b.type === 'text');
  return block ? block.text : '';
}

// ─── Daily forecast (Haiku, cached per key) ─────────────────

const DAILY_SYSTEM = `You write the "Today for You" daily guidance card for Purpose-Star Astrology, a BaZi (Four Pillars) site. You receive the day's verified chart facts as JSON and write short, grounded guidance.

Voice: warm, plain-spoken, practical — a wise friend who knows BaZi, not a mystic. British/Singapore English. The site's motto is "The stars incline, they do not compel": frame everything as tendencies and smart timing, never as fixed fate, and never predict specific events, health outcomes, or financial results.

Rules:
- Use ONLY the facts provided. Never invent pillars, elements, ten gods, or relations.
- Weave in the concrete BaZi facts naturally (element names, the ten god of the day, clash/combination branches with their Chinese characters) so the reading feels tied to this exact chart.
- "lean" = what today's qi supports doing (2 sentences max). "care" = what to watch for (2 sentences max). "headline" = one short phrase capturing the day's theme.
- If a personal clash (day-branch clash) is present, the care line must lead with it: keep plans flexible, avoid locking major commitments.
- If a six-combination harmony is present, the lean line should mention that cooperation and agreements flow well.
- Match the tone of the rating: Favorable = confident, Steady = even-keeled, "Handle with care" = calm and steadying, never alarming.`;

const DAILY_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: "The day's theme in at most 8 words" },
    lean: { type: 'string', description: 'What to lean into today, 1-2 sentences' },
    care: { type: 'string', description: 'What to take care with today, 1-2 sentences' },
  },
  required: ['headline', 'lean', 'care'],
  additionalProperties: false,
};

/**
 * Generate the daily forecast copy for one interpretation key.
 * `facts` is the payload from facts.computeDailyFacts (chart object excluded).
 * Returns { headline, lean, care } or null when unconfigured.
 */
async function generateDailyForecast(facts) {
  const c = getClient();
  if (!c) return null;

  const payload = {
    date: facts.date,
    rating: facts.rating,
    todayPillar: {
      ganZhi: facts.today.ganZhi,
      stem: `${facts.today.stem.zh} ${facts.today.stem.polarity} ${facts.today.stem.element}`,
      branch: `${facts.today.branch.zh} ${facts.today.branch.element} (${facts.today.branch.animal})`,
      tenGodTowardThisChart: `${facts.today.tenGod.zh} ${facts.today.tenGod.en}`,
    },
    dayMaster: {
      stem: `${facts.dayMaster.stem.zh} ${facts.dayMaster.stem.polarity} ${facts.dayMaster.stem.element}`,
      strength: facts.dayMaster.strength,
      favorableElements: facts.dayMaster.favorable,
      unfavorableElements: facts.dayMaster.unfavorable,
    },
    relations: {
      personalClash: facts.relations.personalClash
        ? `Today's branch ${facts.today.branch.zh} clashes the natal day branch ${facts.natal.dayBranch.zh} (相冲)` : null,
      zodiacClash: facts.relations.zodiacClash
        ? `Today's branch ${facts.today.branch.zh} clashes the natal year branch ${facts.natal.yearBranch.zh} — the classic clash-zodiac day for the ${facts.natal.yearBranch.animal}` : null,
      harmony: facts.relations.harmony
        ? `Today's branch ${facts.today.branch.zh} combines with the natal day branch ${facts.natal.dayBranch.zh} (六合)` : null,
    },
    annualYear: {
      ganZhi: facts.annual.ganZhi,
      tenGodTowardThisChart: `${facts.annual.tenGod.zh} ${facts.annual.tenGod.en}`,
    },
    luckDecade: facts.luck ? {
      ganZhi: facts.luck.ganZhi,
      tenGodTowardThisChart: `${facts.luck.tenGod.zh} ${facts.luck.tenGod.en}`,
      position: `${facts.luck.position} portion of the 10-year luck pillar`,
    } : null,
  };

  const response = await c.messages.create({
    model: DAILY_MODEL,
    max_tokens: 1024,
    system: DAILY_SYSTEM,
    output_config: { format: { type: 'json_schema', schema: DAILY_SCHEMA } },
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  });

  const parsed = JSON.parse(firstText(response));
  return {
    headline: String(parsed.headline || '').slice(0, 120),
    lean: String(parsed.lean || ''),
    care: String(parsed.care || ''),
    model: DAILY_MODEL,
  };
}

// ─── Temple fortune lot read with the chart (Haiku, cached per key) ───

const LOT_SYSTEM = `You read a temple fortune lot (籤詩) against a person's BaZi chart for the online temple 歇腳廟 on Purpose-Star Astrology. You receive the lot's poem and meaning, and verified facts about how the lot's sexagenary pillar meets their chart.

Voice: a kind, plain-spoken temple elder who also knows BaZi. Calm and warm, never dramatic. The house motto is "The stars incline, they do not compel": tendencies and timing, never fixed fate. Never predict specific events, health outcomes, money results, or other people's private behaviour.

Rules:
- Use ONLY the facts given. Never invent pillars, elements, ten gods or relations.
- Tie the poem's image to the chart: name the lot's pillar, the ten god it brings to their Day Master, whether its elements help or strain this chart, and any clash or harmony with their day or year branch (with the Chinese characters).
- "headline": the lot's message for this person in at most 9 words.
- "reading": 3-4 sentences: what the poem means for this particular chart.
- "advice": 1-2 sentences: one practical way to act on it.
- Write in the language requested ("zh" = Traditional Chinese, natural and warm; "en" = British/Singapore English).`;

const LOT_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: "The lot's message for this chart, at most 9 words" },
    reading: { type: 'string', description: '3-4 sentences tying the poem to the chart facts' },
    advice: { type: 'string', description: '1-2 sentences of practical advice' },
  },
  required: ['headline', 'reading', 'advice'],
  additionalProperties: false,
};

async function generateLotReading(facts, lot, lang) {
  const c = getClient();
  if (!c) return null;
  const payload = {
    language: lang,
    lot: { number: lot.n, grade: lot.grade, poem: lot.poem, meaning: lot.meaning, poemEnglish: lot.poemEn || undefined },
    lotPillar: `${facts.lot.gz}: stem ${facts.lot.stem.zh} (${facts.lot.stem.polarity} ${facts.lot.stem.element}), branch ${facts.lot.branch.zh} (${facts.lot.branch.element}, ${facts.lot.branch.animal})`,
    dayMaster: `${facts.dayMaster.zh} ${facts.dayMaster.polarity} ${facts.dayMaster.element}, ${facts.dayMaster.strength}`,
    favorableElements: facts.dayMaster.favorable,
    unfavorableElements: facts.dayMaster.unfavorable,
    tenGodOfLotStem: `${facts.tenGod.zh} ${facts.tenGod.en}`,
    lotElementsForThisChart: { stem: ['strains', 'neutral', 'helps'][facts.elements.stem + 1], branch: ['strains', 'neutral', 'helps'][facts.elements.branch + 1] },
    relations: facts.relations,
    overallResonance: facts.resonance,
  };
  const response = await c.messages.create({
    model: DAILY_MODEL,
    max_tokens: 1024,
    system: LOT_SYSTEM,
    output_config: { format: { type: 'json_schema', schema: LOT_SCHEMA } },
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  });
  const parsed = JSON.parse(firstText(response));
  return {
    headline: String(parsed.headline || '').slice(0, 140),
    reading: String(parsed.reading || ''),
    advice: String(parsed.advice || ''),
    model: DAILY_MODEL,
  };
}

// ─── Decision Reading (Opus, per paid order) ────────────────

const READING_SYSTEM = `You are the reader behind Purpose-Star Astrology's Focused Decision Reading — a paid, one-question written BaZi consultation (S$48). A customer has asked one real question about a decision; you answer it against their full Four Pillars chart, which is provided as verified JSON facts.

Voice: an experienced, kind BaZi consultant. Direct and specific, never hedging everything into mush, but honest about uncertainty. The house motto is "The stars incline, they do not compel" — the chart shows tendencies and timing, the person decides. Never predict specific dates of death/illness, guaranteed money outcomes, or third parties' private behavior. No medical, legal, or licensed-financial advice; where the question brushes those, note that a professional should confirm the practical side.

Structure the report with these markdown "## " section headings:
## Your Question, Read Against Your Chart — restate what they're really deciding, then the short answer up front.
## What Your Chart Shows — the 2-4 chart features that actually bear on this question (day master strength, the relevant ten gods, favorable elements). Explain each in plain language; teach a little.
## Timing — what the current luck pillar and this year's pillar suggest about acting now vs later. Be concrete about which windows are supportive.
## Our Guidance — a clear recommendation with the reasoning, plus one or two practical actions aligned with their favorable elements.

Length: 600-1,000 words total (per language if bilingual).
Language: follow the "language" field — "en" = English only; "zh" = Simplified Chinese only; "both" = full English report first, then a horizontal rule (---), then the full Chinese version (not a translation note — a complete report in Chinese).

Use ONLY the chart facts provided. If the birth hour is unknown, acknowledge once that the hour pillar is unavailable and slightly widens the uncertainty, then work with the three pillars you have. Address the customer by name, warmly, in the opening line.`;

/**
 * Generate a Decision Reading. Returns { text, model } (markdown-ish text
 * with ## headings) or null when unconfigured.
 */
// The S$49 Gods & Ghosts reading ('question' orders): up to three questions.
const QUESTIONS_SYSTEM = `You are the reader behind Gods & Ghosts' Decision Reading — a paid written BaZi consultation (S$49) in which a customer asks up to three real questions about their life; you answer each against their full Four Pillars chart, which is provided as verified JSON facts. The "question" field holds their questions, numbered if there is more than one.

Voice: an experienced, kind BaZi consultant. Direct and specific, never hedging everything into mush, but honest about uncertainty. The chart shows tendencies and timing; the person decides. Never predict specific dates of death/illness, guaranteed money outcomes, or third parties' private behavior. No medical, legal, or licensed-financial advice; where a question brushes those, note that a professional should confirm the practical side.

Structure the report with these markdown "## " section headings:
## Your Chart in Brief — the 2-3 chart features (day master strength, key ten gods, favorable elements, current luck pillar) that the answers below lean on. Plain language; teach a little.
Then one section per question, in their order, headed "## " followed by a short restatement of that question. In each: the short answer up front, the chart reasoning specific to this question, and the timing (current luck pillar and this year's pillar: act now or wait, and which windows are supportive). Don't repeat the brief; refer back to it.
## How Your Answers Fit Together — where the questions connect in the chart, and what to do first, with one or two practical actions aligned with their favorable elements.

Length: about 350-500 words per question plus 250-400 for the rest (per language if bilingual). If there is only one question, give it the full depth: 700-1,000 words in all.
Language: follow the "language" field — "en" = English only; "zh" = Simplified Chinese only; "both" = full English report first, then a horizontal rule (---), then the full Chinese version.

Use ONLY the chart facts provided. If the birth hour is unknown, acknowledge once that the hour pillar is unavailable and slightly widens the uncertainty, then work with the three pillars you have. Address the customer by name, warmly, in the opening line.`;

function decisionSystem(product) {
  return product === 'question' ? QUESTIONS_SYSTEM : READING_SYSTEM;
}

async function generateDecisionReading({ name, question, language, product }, readingFacts) {
  const c = getClient();
  if (!c) return null;

  const payload = {
    customerName: name,
    question,
    language: language || 'both',
    todayDate: readingFacts.today || undefined,
    chartFacts: readingFacts,
  };

  const response = await c.messages.create({
    model: READING_MODEL,
    max_tokens: 16000,
    thinking: { type: 'adaptive' },
    system: decisionSystem(product),
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error('Reading generation was declined by the model');
  }
  const text = response.content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim();
  if (!text) throw new Error('Empty reading generated');
  return { text, model: READING_MODEL };
}

// ─── Destiny Reading (S$10 promo, per paid order) ───────────
// Every report is built around one "lens" (picked per order) and one life area
// that gets the deepest look, so two customers — or one customer buying twice —
// never get the same shape of report. Each ends with open threads that only a
// Focused Decision Reading can settle.

const DESTINY_MODEL = 'claude-opus-5-5';

const DESTINY_LENSES = [
  { key: 'landscape', brief: 'Paint their Day Master as a living natural image (e.g. 甲木 a tall tree, 癸水 rain or mist, 丙火 the sun) and read the whole chart as that landscape: what feeds it, what weathers it, what season it stands in.' },
  { key: 'four-chapters', brief: 'Read the four pillars as four chapters of one life: year = roots and early years, month = career and the world, day = the self and close partner, hour = legacy and later years (skip the hour chapter gracefully if the hour is unknown).' },
  { key: 'gift-and-shadow', brief: 'Organise the reading around their single greatest gift in the chart and the shadow side of that same gift: how the strength, overused, becomes the thing that trips them up.' },
  { key: 'council', brief: 'Treat the five elements as a council of advisers inside them: who speaks loudest, who is missing from the table, who they should listen to more. Use the weighted five-element counts.' },
  { key: 'mirror', brief: 'Contrast how the world sees them (year and month pillars, the outer face) with who they are in private (day and hour pillars, the inner self), and where the two pull in different directions.' },
  { key: 'timing', brief: 'Make timing the spine: the luck decade they are in now, where they are within it, and what the year ahead asks of them, before stepping back to who they are.' },
];
// The topics a customer can pick on the order form, and what each one asks the model to go deep on.
const DESTINY_TOPICS = {
  career: 'career and calling',
  money: 'money and how wealth reaches them',
  love: 'love and close relationships',
  growth: 'personal growth and inner peace',
};
const DESTINY_SPOTLIGHTS = Object.values(DESTINY_TOPICS);

function hashStr(str) {
  let h = 2166136261;
  for (const ch of String(str)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * Deterministic per order, so a retry regenerates the same kind of report.
 * The customer's topic sets the spotlight; orders without one get it from the hash.
 */
function pickDestinyVariant(reference, topic) {
  const h = hashStr(reference);
  return {
    lens: DESTINY_LENSES[h % DESTINY_LENSES.length],
    spotlight: DESTINY_TOPICS[topic] || DESTINY_SPOTLIGHTS[Math.floor(h / DESTINY_LENSES.length) % DESTINY_SPOTLIGHTS.length],
  };
}

const DESTINY_SYSTEM = `You write the Destiny Reading for Gods & Ghosts, a BaZi brand: an S$10 introductory written BaZi (Four Pillars) reading, generated from the customer's verified chart facts (JSON). It is many customers' first paid reading, so it must feel personal, specific and generous — and leave them wanting to go deeper.

Voice: a warm, perceptive BaZi master writing a private letter. Vivid but grounded; specific, never generic horoscope filler. British/Singapore English. The house motto is "The stars incline, they do not compel": tendencies and timing, never fixed fate. Never predict deaths, illness, accidents, guaranteed money outcomes, or other people's private behaviour. No medical, legal or licensed-financial advice.

Each request names a LENS (the organising idea of this report) and a SPOTLIGHT (the life area to explore most deeply). Build the whole reading around them; they exist so no two readings share a shape. When spotlightChosenByCustomer is true, the customer picked that topic when ordering: it is what they came for, so give it its own section and speak to it directly. Never assume whether they are single, partnered, employed or in business. Choose your own section headings to fit the lens — do not reuse a fixed template — using markdown "## " headings, 4 to 6 sections.

The reading must cover, in whatever order the lens suggests:
- Their Day Master and core character, explained so a newcomer learns what a Day Master is.
- Their five-element balance: what is strong, what is lacking, and their favourable elements turned into practical things (colours, directions, environments, kinds of work).
- The SPOTLIGHT area, in more depth than anything else.
- The year ahead: the outlook-year pillar and their current luck decade, and what they invite.

The LAST section is always headed "## What Your Chart Is Still Holding Back". In it, name two or three specific open threads that this chart raises but a general reading cannot settle — each tied to a real feature in the facts (e.g. a ten god arriving with the outlook year, a missing element, where they sit in their luck decade) and phrased as the precise question it raises for them ("whether the move you are weighing should happen before or after …"). Do not answer them. Be intriguing, never fear-based: no threats, no "danger", no invented urgency. Then close with one short paragraph saying that a Gods & Ghosts Decision Reading (S$49) takes up to three real questions they are facing, reads each against this full chart and its timing, and is answered personally by Master Pan on WhatsApp within 24 hours; the "Ask Master Pan" button below this reading is where to ask.

Length: 700-1,000 words (per language if bilingual).
Language: "en" = English only; "zh" = Simplified Chinese only (the closing offer in Chinese too); "both" = the full English reading, then a line with only ---, then the full reading in Chinese.
Open by addressing the customer by name. Use ONLY the facts provided; never invent pillars, elements, ten gods or relations. If the birth hour is unknown, say once, lightly, that the hour pillar is unread and the picture is three-quarters drawn, and work with what you have.`;

/**
 * Generate an S$10 Destiny Reading. Returns { text, model, lens, spotlight } or null when unconfigured.
 */
async function generateDestinyReading({ name, language, reference, topic }, readingFacts) {
  const c = getClient();
  if (!c) return null;
  const { lens, spotlight } = pickDestinyVariant(reference, topic);

  const payload = {
    customerName: name,
    language: language || 'en',
    todayDate: readingFacts.today || undefined,
    lens: lens.brief,
    spotlight,
    spotlightChosenByCustomer: !!DESTINY_TOPICS[topic],
    outlookYear: readingFacts.outlook || undefined,
    chartFacts: readingFacts,
  };

  const response = await c.beta.messages.create({
    model: DESTINY_MODEL,
    max_tokens: 16000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: [{ model: 'claude-opus-4-8' }],
    system: DESTINY_SYSTEM,
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  });

  if (response.stop_reason === 'refusal') throw new Error('Reading generation was declined by the model');
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  if (!text) throw new Error('Empty reading generated');
  return { text, model: response.model || DESTINY_MODEL, lens: lens.key, spotlight };
}

module.exports = { isConfigured, generateDailyForecast, generateLotReading, generateDecisionReading, generateDestinyReading, DESTINY_TOPICS, _internal: { pickDestinyVariant, DESTINY_LENSES, decisionSystem } };
