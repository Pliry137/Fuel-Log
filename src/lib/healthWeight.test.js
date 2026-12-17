// Tests the Apple Health weight parser used by the API (api/_weight.js, CommonJS).
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const { parseWeightLb } = createRequire(import.meta.url)('../../api/_weight.js');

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
