// Parse a body weight sent by the Apple Health Shortcut into pounds.
// Underscore prefix = helper, not a Vercel function.
//
// Shortcuts can hand over a Health sample as a bare number (208.4), as text
// with a unit ("208.4 lb", "94.5 kg"), or with a decimal comma ("94,5 kg").
// Blank means "no weigh-in today" and is not an error.
//   returns null  -> nothing sent, ignore
//   returns NaN   -> something was sent but it is not a believable weight
//   returns number-> pounds, rounded to 0.1
const LB_PER_KG = 2.2046226;

function parseWeightLb(v) {
  if (v == null) return null;
  const text = String(v).trim().toLowerCase();
  if (text === '') return null;
  const m = /^(\d+(?:[.,]\d+)?)\s*(lbs?|pounds?|kgs?|kilograms?)?$/.exec(text);
  if (!m) return NaN;
  let n = parseFloat(m[1].replace(',', '.'));
  if (m[2] && m[2].startsWith('k')) n *= LB_PER_KG;
  if (!isFinite(n) || n < 50 || n > 500) return NaN;
  return Math.round(n * 10) / 10;
}

module.exports = { parseWeightLb };
