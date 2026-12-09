// Barcode helpers: validate a scanned code and turn an Open Food Facts product
// into the same shape the AI extractor returns
// ({ name, unit, base_amount, calories, protein, carbs, fat }), so a scan
// drops into the existing portion dialog.

const KJ_PER_KCAL = 4.184;
const G_PER_OZ = 28.3495;
const ML_PER_FL_OZ = 29.5735;

// Retail barcodes are 8 (EAN-8 / UPC-E), 12 (UPC-A), 13 (EAN-13) or 14 (GTIN-14) digits.
export const cleanBarcode = (raw) => {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return [8, 12, 13, 14].includes(digits.length) ? digits : null;
};

const num = (v) => {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : null;
};

// Calories for one basis ("serving" or "100g"). Falls back to kJ when the
// product only lists energy in kilojoules.
const kcalFor = (n, basis) => {
  const kcal = num(n[`energy-kcal_${basis}`]);
  if (kcal != null) return kcal;
  const kj = num(n[`energy-kj_${basis}`]) ?? num(n[`energy_${basis}`]);
  return kj != null ? kj / KJ_PER_KCAL : null;
};

const macrosFor = (n, basis, scale = 1) => {
  const kcal = kcalFor(n, basis);
  if (kcal == null) return null;
  const g = (key) => Math.round((num(n[`${key}_${basis}`]) ?? 0) * scale);
  return { calories: Math.round(kcal * scale), protein: g("proteins"), carbs: g("carbohydrates"), fat: g("fat") };
};

const productName = (p) => {
  const brand = String(p.brands || "").split(",")[0].trim();
  const name = String(p.product_name || "").trim();
  const full = brand && name && !name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${name}` : (name || brand);
  return full.toLowerCase().replace(/\s+/g, " ").slice(0, 40).trim();
};

// Returns the macro object, or { error } when the product has no usable nutrition data.
export const offToMacros = (product) => {
  const p = product || {};
  const n = p.nutriments || {};
  const name = productName(p);
  if (!name) return { error: "Product has no name on file. Enter it manually." };

  // Preferred: the label's own serving.
  const perServing = macrosFor(n, "serving");
  if (perServing) {
    const size = String(p.serving_size || "").trim();
    return { name, unit: "serving", base_amount: 1, ...perServing, serving_label: size ? `1 serving = ${size}` : "" };
  }

  // Fallback: per-100 values. The app logs in ounces, never grams or milliliters,
  // so re-base 100 g to 3.5 oz (or 100 ml to 3.4 fl oz).
  const liquid = String(p.serving_quantity_unit || p.product_quantity_unit || "").toLowerCase() === "ml";
  const base = liquid ? 3.4 : 3.5;
  const scale = (base * (liquid ? ML_PER_FL_OZ : G_PER_OZ)) / 100;
  const per100 = macrosFor(n, "100g", scale);
  if (per100) {
    return { name, unit: liquid ? "fl oz" : "oz", base_amount: base, ...per100, serving_label: "No serving size on file. Enter the weight you ate." };
  }
  return { error: "Product found, but it has no nutrition data. Use a photo of the label instead." };
};
