import { describe, it, expect } from "vitest";
import { cleanBarcode, offToMacros } from "./barcode.js";

describe("cleanBarcode", () => {
  it("accepts retail lengths and strips non-digits", () => {
    expect(cleanBarcode("0 12345 67890 5")).toBe("012345678905");
    expect(cleanBarcode("3017624010701")).toBe("3017624010701");
    expect(cleanBarcode("12345670")).toBe("12345670");
  });
  it("rejects other lengths and junk", () => {
    expect(cleanBarcode("12345")).toBeNull();
    expect(cleanBarcode("")).toBeNull();
    expect(cleanBarcode(null)).toBeNull();
    expect(cleanBarcode("abcdefghijkl")).toBeNull();
  });
});

describe("offToMacros", () => {
  it("uses per-serving label values when present", () => {
    const m = offToMacros({
      product_name: "Protein Bar Cookies & Cream", brands: "Quest, Quest Nutrition", serving_size: "1 bar (60 g)",
      nutriments: { "energy-kcal_serving": 190, proteins_serving: 21, carbohydrates_serving: 22, fat_serving: 8.4, "energy-kcal_100g": 317 },
    });
    expect(m).toEqual({ name: "quest protein bar cookies & cream", unit: "serving", base_amount: 1, calories: 190, protein: 21, carbs: 22, fat: 8, serving_label: "1 serving = 1 bar (60 g)" });
  });

  it("falls back to per-100g, re-based to 3.5 oz", () => {
    const m = offToMacros({ product_name: "Nutella", brands: "Ferrero", nutriments: { "energy-kcal_100g": 539, proteins_100g: 6.3, carbohydrates_100g: 57.5, fat_100g: 30.9 } });
    expect(m.unit).toBe("oz");
    expect(m.base_amount).toBe(3.5);
    expect(m.calories).toBe(535); // 539 * 0.9922
    expect(m.fat).toBe(31);
    expect(m.name).toBe("ferrero nutella");
  });

  it("uses fluid ounces for liquids without a serving", () => {
    const m = offToMacros({ product_name: "Orange Juice", product_quantity_unit: "ml", nutriments: { "energy-kcal_100g": 45, carbohydrates_100g: 10 } });
    expect(m.unit).toBe("fl oz");
    expect(m.base_amount).toBe(3.4);
    expect(m.calories).toBe(45);
  });

  it("converts kilojoules when kcal is missing", () => {
    const m = offToMacros({ product_name: "Oats", nutriments: { energy_serving: 628, proteins_serving: 5 } });
    expect(m.calories).toBe(150);
  });

  it("does not repeat a brand already in the product name", () => {
    expect(offToMacros({ product_name: "Chobani Greek Yogurt", brands: "Chobani", nutriments: { "energy-kcal_serving": 90 } }).name).toBe("chobani greek yogurt");
  });

  it("reports missing nutrition or name instead of guessing", () => {
    expect(offToMacros({ product_name: "Mystery Snack", nutriments: {} }).error).toMatch(/no nutrition data/);
    expect(offToMacros({ nutriments: { "energy-kcal_serving": 100 } }).error).toMatch(/no name/);
    expect(offToMacros(null).error).toBeTruthy();
  });
});
