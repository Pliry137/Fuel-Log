const { requireUser, constantEq } = require('./_auth');
const { db } = require('./_db');

const RATE_LIMIT_PER_MIN = 30; // max AI calls per IP per minute

// Daily ceilings on Anthropic calls, so a bug or abuse can't run up the bill.
// Days roll over at midnight UTC. Override with env vars on Vercel.
const capFromEnv = (name, fallback) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const DAILY_CAP_PER_USER = capFromEnv('AI_DAILY_CAP_PER_USER', 60);
const DAILY_CAP_TOTAL = capFromEnv('AI_DAILY_CAP_TOTAL', 200);

// Pull the JSON object out of a model reply that may have preamble/postamble.
// Sonnet narrates more than haiku; requiring the WHOLE reply to be JSON caused
// "AI returned non-JSON" failures even when valid JSON was present.
const extractJson = (s) => {
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  return a >= 0 && b > a ? s.slice(a, b + 1) : s;
};

async function checkRateLimit(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.headers['x-real-ip'] || 'unknown';
  const now = new Date();
  const oneMinAgo = new Date(now.getTime() - 60_000);

  const { data: existing } = await db.from('ai_rate_limits').select('*').eq('ip', ip).maybeSingle();
  if (existing && new Date(existing.window_start) > oneMinAgo) {
    if (existing.count >= RATE_LIMIT_PER_MIN) {
      return { ok: false, retryAfter: Math.ceil((new Date(existing.window_start).getTime() + 60_000 - now.getTime()) / 1000) };
    }
    await db.from('ai_rate_limits').update({ count: existing.count + 1 }).eq('ip', ip);
  } else {
    await db.from('ai_rate_limits').upsert({ ip, window_start: now.toISOString(), count: 1 });
  }
  return { ok: true };
}

// Product lookup by barcode from Open Food Facts (free, open database).
// Proxied here instead of called from the browser so we can send the
// identifying User-Agent their API asks for. Returns the raw product fields;
// src/lib/barcode.js turns them into the app's macro shape.
async function handleBarcode(req, res) {
  const code = String((req.body || {}).code || '').replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(code.length)) return res.status(400).json({ error: 'Not a valid barcode number' });
  const rl = await checkRateLimit(req);
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({ error: `Rate limit: ${RATE_LIMIT_PER_MIN}/min. Wait ${rl.retryAfter}s.` });
  }
  const fields = 'product_name,brands,serving_size,serving_quantity_unit,product_quantity_unit,nutriments';
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${fields}`, {
      headers: { 'User-Agent': 'FuelLog/1.0 (personal nutrition tracker; github.com/Pliry137/Fuel-Log)' },
      signal: AbortSignal.timeout(8000),
    });
    // Open Food Facts answers 404 for an unknown barcode.
    if (r.status === 404) return res.json({ found: false });
    if (!r.ok) return res.status(502).json({ error: `Open Food Facts ${r.status}` });
    const data = await r.json();
    if (data.status !== 1 || !data.product) return res.json({ found: false });
    const p = data.product;
    const n = p.nutriments || {};
    const keep = {};
    for (const k of ['energy-kcal', 'energy-kj', 'energy', 'proteins', 'carbohydrates', 'fat']) {
      for (const basis of ['serving', '100g']) {
        if (n[`${k}_${basis}`] != null) keep[`${k}_${basis}`] = n[`${k}_${basis}`];
      }
    }
    return res.json({
      found: true,
      product: {
        product_name: p.product_name, brands: p.brands, serving_size: p.serving_size,
        serving_quantity_unit: p.serving_quantity_unit, product_quantity_unit: p.product_quantity_unit,
        nutriments: keep,
      },
    });
  } catch (e) {
    console.error('Barcode lookup error:', e.message);
    return res.status(502).json({ error: 'Could not reach Open Food Facts. Try again.' });
  }
}

// Counts today's AI calls for this user and for everyone. Fails OPEN on a
// database error (the per-minute limit and max_tokens still apply) so a
// Supabase hiccup doesn't take AI logging down.
async function checkDailyCap(user) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const { data, error } = await db.from('ai_daily_usage').select('user_id, count').eq('day', day);
    if (error) throw new Error(error.message);
    const rows = data || [];
    const total = rows.reduce((n, r) => n + (r.count || 0), 0);
    const mine = rows.find(r => r.user_id === user.id)?.count || 0;
    if (mine >= DAILY_CAP_PER_USER) return { ok: false, error: `Daily AI limit reached (${DAILY_CAP_PER_USER} per day). Resets at midnight UTC.` };
    if (total >= DAILY_CAP_TOTAL) return { ok: false, error: `Daily AI limit reached for the app (${DAILY_CAP_TOTAL} per day). Resets at midnight UTC.` };
    const { error: upErr } = await db.from('ai_daily_usage').upsert({ user_id: user.id, day, count: mine + 1 });
    if (upErr) throw new Error(upErr.message);
    return { ok: true };
  } catch (e) {
    console.error('Daily cap check failed (allowing call):', e.message);
    return { ok: true };
  }
}

async function handler(req, res) {
  // Secret-keyed weekly report for the scheduled AI-feedback review.
  // No user cookie (scheduled sessions can't log in) — gated by REPORT_SECRET.
  if (req.method === 'GET' && (req.query?.action || '') === 'feedback-report') {
    return handleFeedbackReport(req, res);
  }

  const user = await requireUser(req, res);
  if (!user) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  // Feedback capture: what the AI guessed vs what the user actually saved.
  // No Anthropic call and no rate-limit charge — handled before both.
  if ((req.body || {}).action === 'feedback') return handleFeedback(req, res, user);
  if ((req.body || {}).action === 'feedback-list') return handleFeedbackList(req, res, user);
  // Barcode lookup: Open Food Facts, no Anthropic call, so no AI cap charge.
  if ((req.body || {}).action === 'barcode') return handleBarcode(req, res);

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'AI extraction not configured (missing ANTHROPIC_API_KEY)' });
  }

  // Rate limit BEFORE calling the (expensive) Anthropic API
  const rl = await checkRateLimit(req);
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    return res.status(429).json({ error: `Rate limit: ${RATE_LIMIT_PER_MIN}/min. Wait ${rl.retryAfter}s.` });
  }
  const cap = await checkDailyCap(user);
  if (!cap.ok) return res.status(429).json({ error: cap.error });

  // action=coach → AI coaching suggestions from a client-built data digest.
  // Folded into this function to stay under the Vercel Hobby 12-function cap.
  if ((req.body || {}).action === 'coach') return handleCoach(req, res);

  const { text, image } = req.body || {};
  if (!text && !image) return res.status(400).json({ error: 'Provide text or image' });

  const userContent = [];
  if (image) {
    const match = /^data:(image\/[a-z]+);base64,(.+)$/i.exec(image);
    if (!match) return res.status(400).json({ error: 'Image must be a base64 data URL' });
    userContent.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } });
  }
  const userHint = text ? ` User note: ${text}` : '';
  userContent.push({
    type: 'text',
    text: image
      ? `Look at this image. It's either (a) a nutrition label, (b) a packaged food, or (c) a meal on a plate. If a Nutrition Facts panel is legible ANYWHERE in the image, you MUST transcribe its printed values exactly — calories, protein, total carbs, total fat, serving size — digit by digit. Do NOT estimate macros from what kind of food it looks like when a label is readable; the label always wins. Before answering, re-read each number off the label and confirm your JSON matches it. Only estimate if no label is legible.${userHint}`
      : `Identify this food and estimate macros for a standard serving.${userHint}`,
  });

  const systemPrompt = `You extract nutrition data from food descriptions, labels, or photos. Respond ONLY with valid JSON (no markdown, no code fence, no explanation) in this exact shape:
{"name":"short lowercase name (≤30 chars)","calories":<int>,"protein":<int>,"carbs":<int>,"fat":<int>,"unit":"<unit>","base_amount":<number>}

The macros (calories/protein/carbs/fat) you return MUST be the values for exactly base_amount of unit.

LABEL TRANSCRIPTION RULE (highest priority): if the image contains a legible Nutrition Facts panel, copy its printed values verbatim — do not substitute typical values for that food category. A "protein bar" whose label says 12g protein and 18g fat gets 12 and 18, not the numbers a typical protein bar would have. Use the label's serving size as unit/base_amount. If the product/brand name is visible on the packaging, use it in "name" instead of a generic category. This applies ESPECIALLY to brands you recognize — products get reformulated, so your memorized nutrition for a named product is unreliable. The printed panel overrides your memory, not just generic estimates.

Unit + base_amount rules (USE AMERICAN UNITS — oz, cups, tbsp — never grams/ml):
- For prepackaged items (Quest bar, yogurt cup, can of soup, energy gel): unit="serving", base_amount=1.
- For unpackaged proteins (chicken, salmon, beef, tofu, fish): unit="oz", base_amount=4 (typical 4 oz portion).
- For cooked grains/starches (rice, pasta, oats, quinoa, mashed potatoes): unit="cup", base_amount=1.
- For bread, tortillas, pancakes: unit="slice" or "piece", base_amount=1.
- For fruits/vegetables: unit="cup", base_amount=1 for things sized that way (berries, chopped veg), OR unit="piece"/"medium" base_amount=1 for single items (apple, banana, orange).
- For dried fruits, nuts, trail mix, snacks: unit="oz", base_amount=1 (typical 1 oz handful).
- For cheese (sliced or shredded): unit="oz", base_amount=1.
- For nut butters: unit="tbsp", base_amount=2.
- For liquids (milk, juice, soup, smoothies): unit="cup", base_amount=1.
- For oils and high-density liquids (olive oil, salad dressing): unit="tbsp", base_amount=1.
- For meals on a plate or restaurant orders: unit="serving", base_amount=1 (treat the whole visible plate as one serving).
- If the user's text already specifies a quantity (e.g. "8oz salmon", "2 cups rice"), use THAT as base_amount and that as unit.
- NEVER use "g" or "ml". If a unit doesn't fit cleanly above, fall back to "serving".
- If the user gives a weight for meat/fish/poultry without saying "cooked", assume it is RAW weight and use raw-weight nutrition (e.g. 10 oz raw sirloin ≈ 550 cal, not the ~660 of 10 oz cooked).

Other rules:
- Preparation context: if the user's note says "restaurant preparation", "restaurant", or "takeout", assume restaurant cooking (added butter/oil, larger portions) and estimate calories 30-50% higher than a homemade equivalent. If it says "homemade", estimate home preparation without hidden fats. If neither is stated, estimate a midpoint — do NOT assume restaurant.
- All numeric values are integers (round if needed). No quotes around numbers.
- If portion is genuinely ambiguous, estimate conservatively and proceed. Only return {"error":"<short reason>"} if you truly can't identify the food.`;

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        // Images need real vision accuracy (label transcription) — use sonnet.
        // Plain-text lookups ("6 oz salmon") are easy — haiku is fine and cheaper.
        model: image ? 'claude-sonnet-5-5' : 'claude-haiku-5-5',
        // Both 5.5 models think by default and thinking counts against max_tokens.
        // The off switch differs per model: Sonnet 5.5 takes between_tools and
        // rejects disabled; Haiku 5.5 takes disabled and rejects between_tools.
        thinking: { type: image ? 'between_tools' : 'disabled' },
        // Haiku 5.5's tokenizer counts ~30% more tokens for the same text.
        max_tokens: image ? 2000 : 1000,
        system: systemPrompt,
        messages: [{ role: 'user', content: userContent }],
      }),
    });
    if (!r.ok) {
      const err = await r.text();
      console.error('Anthropic API error:', r.status, err);
      return res.status(502).json({ error: `Anthropic API ${r.status}` });
    }
    const data = await r.json();
    const textOut = (data.content || []).find(b => b.type === 'text')?.text || '';
    const cleaned = extractJson(textOut.replace(/```json|```/g, '').trim());
    try {
      return res.json(JSON.parse(cleaned));
    } catch {
      console.error('Extract non-JSON:', data.stop_reason, JSON.stringify(data.usage), cleaned.slice(0, 500));
      return res.status(502).json({ error: 'AI returned non-JSON', raw: cleaned });
    }
  } catch (e) {
    console.error('Extract error:', e.message);
    return res.status(502).json({ error: e.message });
  }
}

// Aggregated feedback for the weekly automated review. Anonymizes users.
async function handleFeedbackReport(req, res) {
  const expected = (process.env.REPORT_SECRET || '').trim();
  const provided = ((req.query?.key || '') + '').trim();
  if (!expected || !constantEq(provided, expected)) return res.status(404).send('Not Found');

  const days = Math.min(parseInt(req.query?.days) || 7, 30);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data, error } = await db.from('ai_feedback')
    .select('*').gte('created_at', since)
    .order('created_at', { ascending: false }).limit(200);
  if (error) return res.status(500).json({ error: error.message });

  const rows = data || [];
  const userLabels = {};
  for (const r of rows) {
    if (!userLabels[r.user_id]) userLabels[r.user_id] = `user-${Object.keys(userLabels).length + 1}`;
  }
  const corrections = rows.filter(r => r.corrected);
  return res.json({
    window_days: days,
    total: rows.length,
    corrected: corrections.length,
    accuracy_pct: rows.length ? Math.round(100 * (rows.length - corrections.length) / rows.length) : null,
    by_source: {
      photo: { total: rows.filter(r => r.source === 'photo').length, corrected: corrections.filter(r => r.source === 'photo').length },
      text: { total: rows.filter(r => r.source === 'text').length, corrected: corrections.filter(r => r.source === 'text').length },
    },
    corrections: corrections.slice(0, 50).map(r => ({
      user: userLabels[r.user_id], source: r.source, input_hint: r.input_hint,
      ai_result: r.ai_result, final_result: r.final_result, created_at: r.created_at,
    })),
  });
}

// ---- AI feedback loop: log AI guess vs what the user saved ----
// Corrections are ground truth about extraction failures. Mine them
// periodically and bake recurring failure patterns into the prompts above.
async function handleFeedback(req, res, user) {
  const { source, input_hint, corrected, ai_result, final_result } = req.body || {};
  if (!ai_result || !final_result || !['photo', 'text'].includes(source)) {
    return res.status(400).json({ error: 'Need source (photo|text), ai_result, final_result' });
  }
  const { error } = await db.from('ai_feedback').insert({
    user_id: user.id,
    source,
    input_hint: (input_hint || '').slice(0, 200) || null,
    corrected: !!corrected,
    ai_result,
    final_result,
  });
  // Table may not exist until the migration runs — degrade silently, this is
  // telemetry, not a feature the user should see fail.
  if (error) return res.json({ ok: false, error: error.message });
  return res.json({ ok: true });
}

async function handleFeedbackList(req, res, user) {
  const { data, error } = await db.from('ai_feedback')
    .select('*').eq('user_id', user.id)
    .order('created_at', { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: error.message });
  const rows = data || [];
  const corrections = rows.filter(r => r.corrected);
  return res.json({
    total: rows.length,
    corrected: corrections.length,
    accuracy_pct: rows.length ? Math.round(100 * (rows.length - corrections.length) / rows.length) : null,
    rows,
  });
}

// ---- AI Coach: turns a digest of recent logs into concrete adjustments ----
async function handleCoach(req, res) {
  const { digest } = req.body || {};
  if (!digest || typeof digest !== 'object') {
    return res.status(400).json({ error: 'Provide digest object' });
  }

  const systemPrompt = `You are an evidence-based nutrition coach reviewing a client's actual food log data. Your job is INSIGHT the client doesn't already have — not commands, not food morality. The digest contains: macro averages vs targets (7d/28d), deficit stats, their most-logged foods with macro contributions, weight trend, recovery data, the client's standing notes (client_notes), and your own previous suggestions (previous_suggestions).

COACHING CONTRACT (violating any of these makes the output worthless):
- Never tell the client to stop eating a food they clearly eat regularly and deliberately. Treats in a log are budgeted, not confessions. Only flag a specific food when the data shows it is actually costing them their target, and then suggest portion, timing, or a swap — with the numbers.
- Never optimize a single metric to a degenerate end. "Add more protein powder to the shake" fails this test: its logical conclusion is eating plain powder. If a meal already contains a dedicated protein source, look elsewhere — meal timing, other meals, food quality, behavior.
- Adherence beats optimality. The best recommendation is the one this person will still be doing in six months. Prefer the smallest change with the largest effect.
- TEACH the mechanism. The client should learn something from every suggestion, not just receive an order.
- Treat client_notes as hard constraints. Do not repeat anything in previous_suggestions unless the data shows it worked (then acknowledge it briefly) or circumstances materially changed.
- Never invent numbers not derivable from the digest. If the data is too thin for a claim, don't make it.
- If digest.mode is "fuel": this client is a growing athlete fueling for sport and growth. NEVER suggest calorie restriction, deficits, weight loss, or "watching" intake — those framings are harmful here. Focus on adequate total energy, protein distribution across the day, fueling around training, and recovery. Persistent UNDER-eating relative to target is the primary risk to flag, not over-eating.

Respond ONLY with valid JSON (no markdown, no code fence) in this exact shape:
{"suggestions":[{"category":"macros"|"foods"|"general","priority":1|2|3,"observation":"<what the data shows, with numbers>","why":"<the mechanism — why this matters physiologically or behaviorally>","try":"<one concrete, testable experiment>"}]}

2 to 4 suggestions. Priority 1 = highest-leverage. Each field ≤ 200 chars. Fewer, sharper suggestions beat padding.`;

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        thinking: { type: 'between_tools' },
        max_tokens: 4000,
        system: systemPrompt,
        messages: [{ role: 'user', content: [{ type: 'text', text: `Client data digest:\n${JSON.stringify(digest)}` }] }],
      }),
    });
    if (!r.ok) {
      const err = await r.text();
      console.error('Anthropic API error (coach):', r.status, err);
      return res.status(502).json({ error: `Anthropic API ${r.status}` });
    }
    const data = await r.json();
    const textOut = (data.content || []).find(b => b.type === 'text')?.text || '';
    const cleaned = extractJson(textOut.replace(/```json|```/g, '').trim());
    try {
      const parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed.suggestions)) throw new Error('bad shape');
      return res.json(parsed);
    } catch {
      console.error('Coach non-JSON:', data.stop_reason, JSON.stringify(data.usage), cleaned.slice(0, 500));
      return res.status(502).json({ error: 'AI returned non-JSON', raw: cleaned });
    }
  } catch (e) {
    console.error('Coach error:', e.message);
    return res.status(502).json({ error: e.message });
  }
}

module.exports = handler;
// Vercel default body size cap is 4.5 MB. Bump for inline images.
module.exports.config = { api: { bodyParser: { sizeLimit: '10mb' } } };

