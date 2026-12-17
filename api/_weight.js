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

// Pull the clock time of a weigh-in out of whatever the Shortcut sends and
// return it as 24-hour "HH:MM", or null when there is none.
// The time is kept exactly as the phone reported it (phone-local), never
// converted to server time, because the point is "what time of day did I weigh".
// Handles "06:33", "6:33 AM", "06:33:12", an ISO stamp like
// "2026-12-17T06:33:00-05:00", and the Shortcuts default "Dec 17, 2026 at 6:33 AM".
function parseClockTime(v) {
  if (v == null) return null;
  // iOS puts a narrow no-break space before AM/PM; normalise all odd spaces.
  const text = String(v).replace(/[\u00a0\u202f\u2009]/g, ' ').trim();
  const m = /(?:^|[^\d])(\d{1,2}):(\d{2})(?::\d{2})?(?:\.\d+)?\s*([ap])\.?m?\.?(?![a-z])|(?:^|[^\d])(\d{1,2}):(\d{2})/i.exec(text);
  if (!m) return null;
  let h = parseInt(m[1] ?? m[4], 10);
  const min = parseInt(m[2] ?? m[5], 10);
  const ap = m[3] ? m[3].toLowerCase() : null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === 'p' && h !== 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
  }
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

module.exports = { parseWeightLb, parseClockTime };
