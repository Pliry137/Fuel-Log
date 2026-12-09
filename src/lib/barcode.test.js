import { describe, it, expect } from "vitest";
import { cleanBarcode, offToMacros, gtinFrom2D, readScan } from "./barcode.js";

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

describe("gtinFrom2D", () => {
  it("reads a GS1 Digital Link URL", () => {
    expect(gtinFrom2D("https://id.gs1.org/01/09506000134352")).toBe("9506000134352");
    expect(gtinFrom2D("https://brand.example/products/01/03017624010701/10/LOT42?x=1")).toBe("3017624010701");
    expect(gtinFrom2D("https://example.com/01/3017624010701")).toBe("3017624010701");
  });
  it("reads a GS1 element string, with or without brackets and prefixes", () => {
    expect(gtinFrom2D("(01)03017624010701(17)271231")).toBe("3017624010701");
    expect(gtinFrom2D("010301762401070117271231")).toBe("3017624010701");
    expect(gtinFrom2D("]d20103017624010701")).toBe("3017624010701");
    expect(gtinFrom2D("\x1d0103017624010701")).toBe("3017624010701");
  });
  it("keeps a 14-digit case code that does not start with zero", () => {
    expect(gtinFrom2D("(01)13017624010708")).toBe("13017624010708");
  });
  it("returns null for ordinary marketing links and text", () => {
    expect(gtinFrom2D("https://www.brand.com/promo/2026")).toBeNull();
    expect(gtinFrom2D("https://www.brand.com/p/12345678")).toBeNull();
    expect(gtinFrom2D("https://brand.com/01/123")).toBeNull();
    expect(gtinFrom2D("WIFI:S:home;T:WPA;P:secret;;")).toBeNull();
    expect(gtinFrom2D("")).toBeNull();
  });
});

describe("readScan", () => {
  it("passes striped barcodes straight through", () => {
    expect(readScan("3017624010701", "ean_13")).toEqual({ code: "3017624010701" });
    expect(readScan("x", "ean_13")).toEqual({});
  });
  it("only trusts a 2D code that carries a product number", () => {
    expect(readScan("https://id.gs1.org/01/09506000134352", "qr_code")).toEqual({ code: "9506000134352" });
    expect(readScan("(01)03017624010701", "data_matrix")).toEqual({ code: "3017624010701" });
    // Digits inside a marketing link must not be mistaken for a barcode.
    expect(readScan("https://www.brand.com/p/12345678", "qr_code")).toEqual({ noProduct: true });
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
