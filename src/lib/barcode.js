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

// Product number (GTIN) carried inside a 2D code (QR or Data Matrix), or null.
// Most QR codes on packaging are plain marketing links with no product number
// in them, and those return null. Two GS1 formats do carry one:
//   Digital Link URL:  https://brand.example/01/09506000134352/10/LOT42
//   Element string:    (01)09506000134352(17)271231  or  0109506000134352...
export const gtinFrom2D = (raw) => {
  const text = String(raw ?? "").trim();
  let gtin = null;
  const link = /^https?:\/\/[^\s]*?\/01\/(\d{8,14})(?=[\/?#]|$)/i.exec(text);
  if (link) gtin = link[1];
  else {
    // Drop a leading symbology identifier (]d2, ]Q3) or FNC1 separator if the decoder left one.
    const el = /^(?:\][A-Za-z]\d)?\x1d?(?:\(01\)|01)(\d{14})/.exec(text);
    if (el) gtin = el[1];
  }
  if (!gtin) return null;
  // A 14-digit GTIN for a single retail item is the 13-digit barcode with a
  // leading zero. Product databases index the 13-digit form.
  if (gtin.length === 14 && gtin[0] === "0") gtin = gtin.slice(1);
  return cleanBarcode(gtin);
};

const TWO_D = new Set(["qr_code", "data_matrix", "micro_qr_code", "rm_qr_code"]);

// One detected code from the scanner -> { code } when it holds a product
// number, { noProduct: true } for a 2D code without one, otherwise {}.
export const readScan = (rawValue, format) => {
  if (TWO_D.has(format)) {
    const code = gtinFrom2D(rawValue);
    return code ? { code } : { noProduct: true };
  }
  const code = cleanBarcode(rawValue);
  return code ? { code } : {};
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
