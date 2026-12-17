// Tests the Apple Health weight parser used by the API (api/_weight.js, CommonJS).
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const { parseWeightLb, parseClockTime } = createRequire(import.meta.url)('../../api/_weight.js');

describe('parseWeightLb', () => {
  it('takes bare numbers and numeric strings as pounds', () => {
    expect(parseWeightLb(208.4)).toBe(208.4);
    expect(parseWeightLb('208.44')).toBe(208.4);
    expect(parseWeightLb(' 209 ')).toBe(209);
  });
  it('accepts a unit suffix and converts kilograms', () => {
    expect(parseWeightLb('208.4 lb')).toBe(208.4);
    expect(parseWeightLb('208.4 lbs')).toBe(208.4);
    expect(parseWeightLb('94.5 kg')).toBe(208.3);
    expect(parseWeightLb('94,5 kg')).toBe(208.3);
  });
  it('treats blank as "no weigh-in", not an error', () => {
    expect(parseWeightLb('')).toBeNull();
    expect(parseWeightLb('   ')).toBeNull();
    expect(parseWeightLb(null)).toBeNull();
    expect(parseWeightLb(undefined)).toBeNull();
  });
  it('rejects junk and unbelievable values', () => {
    expect(parseWeightLb('heavy')).toBeNaN();
    expect(parseWeightLb('208.4 stone')).toBeNaN();
    expect(parseWeightLb(0)).toBeNaN();
    expect(parseWeightLb(20)).toBeNaN();
    expect(parseWeightLb(900)).toBeNaN();
    expect(parseWeightLb('20 kg')).toBeNaN();
  });
});

describe('parseClockTime', () => {
  it('reads 24-hour and 12-hour clock times', () => {
    expect(parseClockTime('06:33')).toBe('06:33');
    expect(parseClockTime('6:33')).toBe('06:33');
    expect(parseClockTime('06:33:12')).toBe('06:33');
    expect(parseClockTime('6:33 AM')).toBe('06:33');
    expect(parseClockTime('6:33 pm')).toBe('18:33');
    expect(parseClockTime('12:05 AM')).toBe('00:05');
    expect(parseClockTime('12:05 PM')).toBe('12:05');
    expect(parseClockTime('6:33 a.m.')).toBe('06:33');
  });
  it('handles the narrow space iOS puts before AM/PM', () => {
    expect(parseClockTime('6:33\u202fAM')).toBe('06:33');
    expect(parseClockTime('7:02\u202fPM')).toBe('19:02');
  });
  it('finds the time inside a full date, keeping phone-local time', () => {
    expect(parseClockTime('2026-12-17T06:33:00-05:00')).toBe('06:33');
    expect(parseClockTime('2026-12-17T18:04:59.123+01:00')).toBe('18:04');
    expect(parseClockTime('Dec 17, 2026 at 6:33 AM')).toBe('06:33');
    expect(parseClockTime('17 Dec 2026 at 18:33')).toBe('18:33');
  });
  it('returns null when there is no usable time', () => {
    expect(parseClockTime('')).toBeNull();
    expect(parseClockTime(null)).toBeNull();
    expect(parseClockTime('2026-12-17')).toBeNull();
    expect(parseClockTime('25:10')).toBeNull();
    expect(parseClockTime('13:05 PM')).toBeNull();
    expect(parseClockTime('6:75')).toBeNull();
    expect(parseClockTime('morning')).toBeNull();
  });
});
