// Apple Health ingest. Underscore prefix = helper, NOT a Vercel function, so
// it adds nothing to the 12-function limit. Reached via body.js dispatch:
//   GET  /api/body?kind=health        -> { 'YYYY-MM-DD': {active_kcal, resting_kcal, burned, steps, resting_hr} }
//   POST /api/body?kind=health        -> upsert { date, active_kcal?, resting_kcal?, steps?, resting_hr?, weight_lb?, weight_time?, weight_date? }
// weight_lb is today's scale reading from Apple Health (e.g. synced there by the
// Wyze app). It is written to body_log, the same table as a typed weigh-in.
// weight_time is when that reading was taken (the Health sample's Start Date in
// any format); only the phone-local clock time is kept, as HH:MM.
// Date comes from the Shortcut (phone-local), never server time (Vercel runs UTC).
const { requireUser, resolveReadUser } = require('./_auth');
const { db } = require('./_db');
const { parseWeightLb, parseClockTime } = require('./_weight');

const YMD = /^\d{4}-\d{2}-\d{2}$/;

// Save a scale reading to body_log without touching waist. The Shortcut runs
// many times a day, so this must be safe to repeat: same value in, same row out.
// When both readings carry a time, the EARLIEST one of the day wins: weight
// drifts up through the day, so a stray evening weigh-in must not replace the
// morning one and bend the trend. (A weight typed in the app always overrides.)
async function saveWeight(userId, date, weightLb, time) {
  const { data: prev } = await db.from('body_log')
    .select('weight_lb, waist_in, weigh_time').eq('user_id', userId).eq('date', date).maybeSingle();
  const sameWeight = prev && prev.weight_lb != null && parseFloat(prev.weight_lb) === weightLb;
  // Same reading again: keep the time already stored unless this run supplies one.
  const weighTime = time ?? (sameWeight ? prev.weigh_time ?? null : null);
  if (sameWeight && weighTime === (prev.weigh_time ?? null)) return { date, weight_lb: weightLb, weigh_time: weighTime, unchanged: true };
  if (!sameWeight && prev?.weight_lb != null && prev.weigh_time && time && time > prev.weigh_time) {
    return { date, weight_lb: parseFloat(prev.weight_lb), weigh_time: prev.weigh_time, kept: 'earlier reading', ignored: { weight_lb: weightLb, weigh_time: time } };
  }
  const { error } = await db.from('body_log').upsert({
    user_id: userId, date, weight_lb: weightLb, weigh_time: weighTime, waist_in: prev?.waist_in ?? null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id,date' });
  if (error) throw new Error(error.message);
  return { date, weight_lb: weightLb, weigh_time: weighTime };
}

const num = (v, lo, hi) => {
  if (v == null || v === '') return null;
  const n = Math.round(parseFloat(v));
  return isFinite(n) && n >= lo && n <= hi ? n : NaN;
};
// Same-day totals only rise, so a lower reading (stale run, locked phone) must
// never overwrite a higher one. Makes the ingest idempotent and backfill-safe.
const mx = (a, b) => (a == null ? b : b == null ? a : Math.max(a, b));

module.exports = async function health(req, res) {
  const user = await requireUser(req, res);
  if (!user) return;

  if (req.method === 'GET') {
    const target = await resolveReadUser(req, user);
    if (!target) return res.status(403).json({ error: 'Not authorized to view this user' });
    const { data, error } = await db.from('apple_health')
      .select('date, active_kcal, resting_kcal, burned, steps, resting_hr, updated_at')
      .eq('user_id', target.id);
    if (error) return res.status(500).json({ error: error.message });
    const out = {};
    for (const { date, ...rest } of data) out[date] = rest;
    return res.json(out);
  }

  if (req.method === 'POST') {
    const b = req.body || {};
    if (!YMD.test(b.date || '')) {
      return res.status(400).json({ error: 'date (YYYY-MM-DD) required' });
    }
    // Optional scale weight. Handled before the energy checks so a weigh-in is
    // saved even when the phone is locked and HealthKit returns no calories.
    // A bad weight never blocks the calorie sync: it is reported back and skipped.
    const weightLb = parseWeightLb(b.weight_lb);
    let weight = null;
    if (Number.isNaN(weightLb)) {
      weight = { error: 'weight_lb is not a believable weight, ignored' };
    } else if (weightLb != null) {
      // weight_date lets the Shortcut say which day the reading is from; default is the payload date.
      const weightDate = YMD.test(b.weight_date || '') ? b.weight_date : b.date;
      try { weight = await saveWeight(user.id, weightDate, weightLb, parseClockTime(b.weight_time)); }
      catch (e) { console.error('Health weight save failed:', e.message); weight = { error: 'could not save weight' }; }
    }
    const inc = {
      active_kcal: num(b.active_kcal, 0, 10000),
      resting_kcal: num(b.resting_kcal, 0, 10000),
      steps: num(b.steps, 0, 100000),
      resting_hr: num(b.resting_hr, 20, 220),
    };
    if (Object.values(inc).some(Number.isNaN)) {
      return res.status(400).json({ error: 'A field is out of range or not a number' });
    }
    // Locked phone returns zeros/blanks from HealthKit. Skip, don't overwrite.
    if (!(inc.active_kcal > 0) && !(inc.resting_kcal > 0)) {
      return res.json({ ok: true, skipped: 'no energy data in payload', ...(weight ? { weight } : {}) });
    }

    const { data: prev } = await db.from('apple_health')
      .select('active_kcal, resting_kcal, steps, resting_hr')
      .eq('user_id', user.id).eq('date', b.date).maybeSingle();
    const active = mx(prev?.active_kcal ?? null, inc.active_kcal);
    const resting = mx(prev?.resting_kcal ?? null, inc.resting_kcal);
    const row = {
      user_id: user.id,
      date: b.date,
      active_kcal: active,
      resting_kcal: resting,
      burned: active != null && resting != null ? active + resting : null,
      steps: mx(prev?.steps ?? null, inc.steps),
      resting_hr: inc.resting_hr ?? prev?.resting_hr ?? null,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await db.from('apple_health')
      .upsert(row, { onConflict: 'user_id,date' })
      .select('date, active_kcal, resting_kcal, burned, steps, resting_hr');
    if (error) return res.status(500).json({ error: error.message });
    return res.json(weight ? { ...data[0], weight } : data[0]);
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).end();
};
