import { useState, useEffect, useRef, lazy, Suspense } from "react";
import { BarChart, Bar, LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend } from "recharts";
import {
  dayDeficit, completeRows, cumAtOrBefore, avgDeficitOver,
  deficitToLbsPerWeek, estimateCurrentWeight, weeksToGoal,
  protStats as protStatsOver, avgLastN,
  medianIntake, lowLogThreshold, isSuspiciouslyLow, suspiciousLowDays, scaleRateLbPerWeek, weightChartPoints,
} from "./lib/insights.js";
import { pickBurned } from "./lib/burn.js";
import { offToMacros } from "./lib/barcode.js";

// Lazy: the barcode decoder is about 1 MB and only needed when scanning.
const BarcodeScanner = lazy(() => import("./BarcodeScanner.jsx"));

const API = "";  // empty = same host
// Auth lives in an HttpOnly cookie set by /api/login. Browser sends it
// automatically with every same-origin request.
const apiFetch = (url, opts = {}) => fetch(url, {
  credentials: "same-origin",
  cache: "no-store", // never use browser cache for our API; always hit server
  ...opts,
});

// Magic link support: visiting /?token=XYZ calls /api/login to set the cookie,
// then strips the token from the URL.
async function tryMagicLinkLogin() {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const t = params.get("token");
  if (!t || t.length < 32) return false;
  try {
    const r = await fetch("/api/auth?action=login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: t.trim() }),
      credentials: "same-origin",
    });
    if (!r.ok) return false;
  } catch { return false; }
  params.delete("token");
  const newSearch = params.toString();
  window.history.replaceState({}, "", window.location.pathname + (newSearch ? "?" + newSearch : ""));
  return true;
}
const fmt = (d) => { const [,m,day] = d.split("-"); return `${parseInt(m)}/${parseInt(day)}`; };
// "06:33" -> "6:33 AM". Weigh-in times are stored phone-local as 24h HH:MM.
const clock12 = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || "");
  if (!m) return "";
  const h = parseInt(m[1], 10);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
};

async function extractMacros({ text, image }) {
  const res = await fetch("/api/extract-macros", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, image }),
    credentials: "same-origin", // browser sends fl_token cookie automatically
  });
  if (!res.ok) {
    // Surface the server's error message when there is one — "API 502" alone is undebuggable
    const detail = await res.json().then(d => d.error).catch(() => null);
    throw new Error(detail ? `${detail} (${res.status})` : `API ${res.status}`);
  }
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data;
}
// Downscale an image file to a JPEG data URL before upload.
// Full-res phone photos blow past Vercel's hard 4.5 MB body cap (413), and
// HEIC library picks aren't accepted by the vision API — canvas re-encode
// fixes both and cuts token cost. 1568px is the vision model's optimal max.
const downscaleImage = (file, maxDim = 1568, quality = 0.85) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    try {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      canvas.getContext("2d").drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL("image/jpeg", quality));
    } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); }
  };
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Browser could not decode this image")); };
  img.src = url;
});

// Read a File as a base64 data URL
const fileToDataUrl = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = reject;
  r.readAsDataURL(file);
});

// Portion-scaling modal for favorites. Lets the user pick the amount before logging,
// and edit the favorite's unit/base_amount/macros inline.
function FavoritePortionModal({ state, setState, onLog, onSave }) {
  const { fav, editing } = state;
  const [amount, setAmount] = useState(String(fav.base_amount || 1));
  const [editing_, setEditing] = useState(editing);
  const [form, setForm] = useState({
    name: fav.name,
    unit: fav.unit || "serving",
    base_amount: String(fav.base_amount || 1),
    calories: String(fav.calories),
    protein: String(fav.protein),
    carbs: String(fav.carbs),
    fat: String(fav.fat),
  });
  const [saving, setSaving] = useState(false);

  const base = parseFloat(fav.base_amount) || 1;
  const amt = parseFloat(amount) || 0;
  const scale = amt / base;
  const scaled = {
    calories: Math.round(fav.calories * scale),
    protein: Math.round(fav.protein * scale),
    carbs: Math.round(fav.carbs * scale),
    fat: Math.round(fav.fat * scale),
  };

  const overlay = { position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200, padding: 24 };
  const card = { background: "#1d1f16", border: "1px solid #343729", borderRadius: 16, padding: 22, width: "100%", maxWidth: 380 };
  const lbl = { fontSize: 10, color: "#8b8c7f", letterSpacing: 2, marginBottom: 4 };
  const ip = { width: "100%", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "10px 12px", fontFamily: "inherit", fontSize: 14, color: "#ecebe2" };
  const btn = (primary) => ({ flex: 1, background: primary ? "#b4cd85" : "#1d1f16", color: primary ? "#14150f" : "#a3a396", border: primary ? "none" : "1px solid #343729", borderRadius: 8, padding: "10px", fontFamily: "inherit", fontSize: 12, cursor: "pointer", letterSpacing: 1, textTransform: "uppercase" });

  const close = () => setState(null);

  if (!editing_) {
    const unitLabel = (fav.unit && fav.unit !== "serving") ? fav.unit : (fav.base_amount > 1 ? "servings" : "serving");
    return (
      <div style={overlay} onClick={close}>
        <div style={card} onClick={(e) => e.stopPropagation()}>
          <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 6 }}>LOG FAVORITE</div>
          <div style={{ fontSize: 16, fontWeight: 500, marginBottom: 4 }}>{fav.name}</div>
          <div style={{ fontSize: 11, color: "#8b8c7f", marginBottom: 16 }}>
            {fav.calories} cal · {fav.protein}p / {fav.carbs}c / {fav.fat}f per {fav.base_amount || 1} {unitLabel}
          </div>

          <div style={lbl}>AMOUNT ({unitLabel.toUpperCase()})</div>
          <input type="number" step="any" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} style={ip} />

          <div style={{ background: "#191b12", borderRadius: 8, padding: 12, margin: "14px 0", fontSize: 13 }}>
            <div style={{ fontSize: 10, color: "#8b8c7f", letterSpacing: 1, marginBottom: 4 }}>WILL LOG</div>
            <div><strong style={{ color: "#b4cd85" }}>{scaled.calories}</strong> cal · {scaled.protein}p / {scaled.carbs}c / {scaled.fat}f</div>
          </div>

          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={close} style={btn(false)}>Cancel</button>
            <button onClick={() => onLog(fav, amt)} disabled={!amt} style={btn(true)}>Log</button>
          </div>

          <div style={{ textAlign: "center", marginTop: 12 }}>
            <button onClick={() => setEditing(true)} style={{ background: "none", border: "none", color: "#8b8c7f", fontSize: 11, cursor: "pointer", textDecoration: "underline" }}>edit favorite</button>
          </div>
        </div>
      </div>
    );
  }

  // Edit mode
  return (
    <div style={overlay} onClick={close}>
      <div style={card} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 12 }}>EDIT FAVORITE</div>

        <div style={lbl}>NAME</div>
        <input value={form.name} onChange={(e) => setForm(f => ({ ...f, name: e.target.value }))} style={{ ...ip, marginBottom: 10 }} />

        <div style={{ display: "flex", gap: 8 }}>
          <div style={{ flex: 2 }}>
            <div style={lbl}>BASE AMOUNT</div>
            <input type="number" step="any" value={form.base_amount} onChange={(e) => setForm(f => ({ ...f, base_amount: e.target.value }))} style={{ ...ip, marginBottom: 10 }} />
          </div>
          <div style={{ flex: 3 }}>
            <div style={lbl}>UNIT</div>
            <select value={form.unit} onChange={(e) => setForm(f => ({ ...f, unit: e.target.value }))} style={{ ...ip, marginBottom: 10 }}>
              <option value="serving">serving</option>
              <option value="oz">oz</option>
              <option value="cup">cup</option>
              <option value="tbsp">tbsp</option>
              <option value="tsp">tsp</option>
              <option value="piece">piece</option>
              <option value="slice">slice</option>
              <option value="medium">medium</option>
            </select>
          </div>
        </div>

        <div style={{ fontSize: 11, color: "#8b8c7f", marginBottom: 10 }}>Macros below are PER {form.base_amount} {form.unit}.</div>

        {[["Calories", "calories"], ["Protein (g)", "protein"], ["Carbs (g)", "carbs"], ["Fat (g)", "fat"]].map(([label, key]) => (
          <div key={key}>
            <div style={lbl}>{label.toUpperCase()}</div>
            <input type="number" value={form[key]} onChange={(e) => setForm(f => ({ ...f, [key]: e.target.value }))} style={{ ...ip, marginBottom: 8 }} />
          </div>
        ))}

        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button onClick={() => setEditing(false)} style={btn(false)}>Cancel</button>
          <button disabled={saving} onClick={async () => {
            setSaving(true);
            const updated = await onSave(fav, {
              name: form.name,
              unit: form.unit,
              base_amount: form.base_amount,
              calories: form.calories,
              protein: form.protein,
              carbs: form.carbs,
              fat: form.fat,
            });
            setSaving(false);
            // Reset the amount default to the new base + go back to log mode
            setAmount(String(updated.base_amount || 1));
            setEditing(false);
          }} style={btn(true)}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </div>
  );
}

// First-time setup wizard. Captures daily targets + burn-tracking preference.
function SetupWizard({ me, onDone }) {
  const [step, setStep] = useState(1);
  const [targets, setTargetsLocal] = useState({ calories: 2000, protein: 150, carbs: 200, fat: 65 });
  const [burnMethod, setBurnMethod] = useState("none"); // whoop | manual | tdee | none
  const [tdeeEstimate, setTdeeEstimate] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      await fetch("/api/targets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(targets),
        credentials: "same-origin",
      });
      const prefs = {
        setup_complete: true,
        has_whoop: burnMethod === "whoop",
        burn_method: burnMethod,
      };
      if (burnMethod === "tdee" && tdeeEstimate) prefs.daily_burn_estimate = parseInt(tdeeEstimate) || 0;
      await fetch("/api/auth?action=preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(prefs),
        credentials: "same-origin",
      });
      // If user picked Whoop, kick straight into OAuth
      if (burnMethod === "whoop") {
        const r = await fetch("/api/whoop-mgmt?action=connect", { credentials: "same-origin", cache: "no-store" });
        const data = await r.json();
        if (data.url) { window.location.href = data.url; return; }
      }
      onDone();
    } catch (e) {
      alert(`Save failed: ${e.message}`);
    }
    setSaving(false);
  };

  const cardStyle = { background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 24, maxWidth: 480, width: "100%" };
  const labelStyle = { fontSize: 10, color: "#8b8c7f", letterSpacing: 2, marginBottom: 6 };
  const inputStyle = { width: "100%", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "10px 12px", fontFamily: "inherit", fontSize: 14, color: "#ecebe2", marginBottom: 12 };
  const btnStyle = (primary) => ({ flex: 1, background: primary ? "#b4cd85" : "#1d1f16", color: primary ? "#14150f" : "#8b8c7f", border: primary ? "none" : "1px solid #343729", borderRadius: 6, padding: "10px", fontFamily: "inherit", fontSize: 12, cursor: "pointer", letterSpacing: 1, textTransform: "uppercase" });

  return (
    <div style={{ minHeight: "100vh", background: "#14150f", color: "#ecebe2", fontFamily: "'DM Mono', 'Courier New', monospace", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@300;400;500&display=swap'); input:focus { outline: none; border-color: #b4cd85 !important; }`}</style>
      <div style={cardStyle}>
        <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 6 }}>FUEL LOG · WELCOME</div>
        <div style={{ fontSize: 18, fontWeight: 500, marginBottom: 4 }}>Hi {me.name}, let's set up your account.</div>
        <div style={{ fontSize: 11, color: "#8b8c7f", marginBottom: 20 }}>Step {step} of 2</div>

        {step === 1 && (
          <>
            <div style={{ fontSize: 14, marginBottom: 16 }}>What are your daily targets?</div>
            {[["Calories", "calories"], ["Protein (g)", "protein"], ["Carbs (g)", "carbs"], ["Fat (g)", "fat"]].map(([label, key]) => (
              <div key={key}>
                <div style={labelStyle}>{label.toUpperCase()}</div>
                <input type="number" value={targets[key]} onChange={e => setTargetsLocal(t => ({ ...t, [key]: parseInt(e.target.value) || 0 }))} style={inputStyle} />
              </div>
            ))}
            <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
              <button onClick={() => setStep(2)} style={btnStyle(true)}>Next →</button>
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <div style={{ fontSize: 14, marginBottom: 16 }}>How do you track calories burned?</div>
            {[
              ["whoop", "Whoop (auto-sync via API)"],
              ["manual", "I'll enter it manually each day"],
              ["tdee", "Use a fixed daily estimate (TDEE)"],
              ["none", "Don't track burn"],
            ].map(([val, label]) => (
              <div key={val} onClick={() => setBurnMethod(val)} style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 14px", background: burnMethod === val ? "#262a1c" : "#14150f", border: `1px solid ${burnMethod === val ? "#b4cd85" : "#343729"}`, borderRadius: 8, cursor: "pointer", marginBottom: 8, fontSize: 13 }}>
                <span style={{ width: 14, height: 14, borderRadius: "50%", border: `2px solid ${burnMethod === val ? "#b4cd85" : "#343729"}`, background: burnMethod === val ? "#b4cd85" : "transparent" }} />
                {label}
              </div>
            ))}
            {burnMethod === "tdee" && (
              <div style={{ marginTop: 12 }}>
                <div style={labelStyle}>YOUR DAILY ESTIMATE (KCAL)</div>
                <input type="number" value={tdeeEstimate} onChange={e => setTdeeEstimate(e.target.value)} placeholder="e.g. 2400" style={inputStyle} />
              </div>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
              <button onClick={() => setStep(1)} style={btnStyle(false)}>← Back</button>
              <button onClick={save} disabled={saving || (burnMethod === "tdee" && !tdeeEstimate)} style={btnStyle(true)}>
                {saving ? "Saving…" : (burnMethod === "whoop" ? "Save & connect Whoop" : "Save & finish")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// Insights: connects intake/burn data to actual body measurements.
// Everything here is honest about what's measured vs. estimated.
// Actual weight over time: one dot per weigh-in on a real time axis, joined by a
// line. Deliberately no deficit-predicted weight here. That math still runs in
// the background (and still feeds the AI coach) but is not drawn.
function WeightTrendCard({ bodyData }) {
  const [range, setRange] = useState("90");
  const weighIns = bodyData.filter(b => b.weight_lb != null)
    .map(b => ({ date: b.date, weight_lb: parseFloat(b.weight_lb), weigh_time: b.weigh_time || null }))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!weighIns.length) return null;
  const points = weightChartPoints(weighIns, range === "all" ? null : Number(range));
  const first = points[0], last = points[points.length - 1];
  const change = points.length > 1 ? last.weight - first.weight : null;
  const dayLabel = (t) => new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const card = { background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16, marginBottom: 16 };
  const pill = (on) => ({ background: on ? "#262a1c" : "none", border: on ? "1px solid #4a5138" : "1px solid #343729", color: on ? "#c9dd9e" : "#8b8c7f", borderRadius: 6, padding: "3px 9px", fontFamily: "inherit", fontSize: 10, letterSpacing: 1, cursor: "pointer" });
  return (
    <div style={card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <div style={{ fontSize: 10, color: "#b5b5a8", letterSpacing: 2 }}>WEIGHT TREND</div>
        <div style={{ display: "flex", gap: 4 }}>
          {[["30", "30D"], ["90", "90D"], ["all", "ALL"]].map(([v, l]) => (
            <button key={v} type="button" onClick={() => setRange(v)} style={pill(range === v)}>{l}</button>
          ))}
        </div>
      </div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 4 }}>
        <div style={{ fontSize: 28, fontWeight: 500, color: "#ecebe2", lineHeight: 1 }}>{last.weight.toFixed(1)}</div>
        <div style={{ fontSize: 11, color: "#8b8c7f" }}>lb on {dayLabel(last.t)}{last.time ? ` at ${clock12(last.time)}` : ""}</div>
      </div>
      <div style={{ fontSize: 11, color: "#8b8c7f", marginBottom: 12 }}>
        {change != null
          ? <><span style={{ color: change <= 0 ? "#b4cd85" : "#d4bd85", fontWeight: 500 }}>{change > 0 ? "+" : ""}{change.toFixed(1)} lb</span> since {dayLabel(first.t)} · {points.length} weigh-ins</>
          : "One weigh-in in this range. Log more to see a trend."}
      </div>
      {points.length > 1 && (
        <ResponsiveContainer width="100%" height={180}>
          <LineChart data={points} margin={{ top: 10, right: 10, left: -14, bottom: 0 }}>
            <XAxis dataKey="t" type="number" scale="time" domain={["dataMin", "dataMax"]} tickFormatter={dayLabel} tickCount={5} tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
            <YAxis domain={[(min) => Math.floor(min - 1), (max) => Math.ceil(max + 1)]} allowDecimals={false} tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
            <Tooltip contentStyle={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 8, fontFamily: "DM Mono", fontSize: 11 }} labelStyle={{ color: "#b5b5a8" }} labelFormatter={(t, items) => { const time = items?.[0]?.payload?.time; return time ? `${dayLabel(t)}, ${clock12(time)}` : dayLabel(t); }} formatter={(v) => [`${v} lb`, "weight"]} />
            <Line type="linear" dataKey="weight" stroke="#8fb3d4" strokeWidth={2} dot={{ fill: "#8fb3d4", r: 4 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

function InsightsTab({ bodyData, allTimeData, whoopData, targets, onLogBody, entries, me, onSaveGoals, readOnly }) {
  const fuelMode = me?.preferences?.mode === "fuel";
  const [form, setForm] = useState({ weight: "", waist: "" });
  const [saving, setSaving] = useState(false);
  // Per-user weight goals (label + lb), stored in user preferences.
  const goals = (me?.preferences?.weight_goals || []).filter(g => g && g.weight);
  const [goalEdit, setGoalEdit] = useState(null); // null | [{label, weight}]
  const [maintEdit, setMaintEdit] = useState("");
  const [goalSaving, setGoalSaving] = useState(false);
  const startGoalEdit = () => {
    setGoalEdit(goals.length ? goals.map(g => ({ label: g.label || "", weight: String(g.weight) })) : [{ label: "goal", weight: "" }]);
    setMaintEdit(me?.preferences?.maintenance_kcal ? String(me.preferences.maintenance_kcal) : "");
  };
  const saveGoalEdit = async () => {
    const cleaned = goalEdit
      .map(g => ({ label: (g.label || "goal").trim(), weight: parseFloat(g.weight) }))
      .filter(g => g.weight > 0);
    setGoalSaving(true);
    await onSaveGoals({ weight_goals: cleaned, maintenance_kcal: parseInt(maintEdit) || null });
    setGoalSaving(false);
    setGoalEdit(null);
  };
  // AI Coach: manual-only generation, last result cached in localStorage (no API cost to re-view).
  // Cache is keyed per user — an unkeyed cache leaked one user's coaching to
  // another login on the same device.
  const coachKey = me?.id ? `ai_coach_${me.id}` : null;
  const [coach, setCoach] = useState(null);
  useEffect(() => {
    try { localStorage.removeItem("ai_coach_last"); } catch {} // purge legacy unkeyed cache
    if (!coachKey) { setCoach(null); return; }
    try { setCoach(JSON.parse(localStorage.getItem(coachKey)) || null); } catch { setCoach(null); }
  }, [coachKey]);
  const [coachLoading, setCoachLoading] = useState(false);
  const [coachError, setCoachError] = useState("");
  const [notesEdit, setNotesEdit] = useState(null); // null | string being edited

  const card = { background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16, marginBottom: 16 };
  const lbl = { fontSize: 10, color: "#b5b5a8", letterSpacing: 2, marginBottom: 12 };
  const ip = { width: "100%", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "8px 10px", color: "#ecebe2", fontFamily: "'DM Mono', monospace", fontSize: 13 };

  const weighIns = bodyData.filter(b => b.weight_lb != null)
    .map(b => ({ ...b, weight_lb: parseFloat(b.weight_lb) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const waists = bodyData.filter(b => b.waist_in != null).sort((a, b) => a.date.localeCompare(b.date));

  const submit = async () => {
    if (!form.weight && !form.waist) return;
    setSaving(true);
    // Stamp a typed weigh-in with the phone's current clock time (weight varies by time of day).
    const now = new Date();
    const time = form.weight ? `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}` : undefined;
    await onLogBody({ weight_lb: form.weight || null, waist_in: form.waist || null, time });
    setForm({ weight: "", waist: "" });
    setSaving(false);
  };

  // ---- All math below lives in src/lib/insights.js (unit-tested) ----
  const localToday = (() => { const d = new Date(); const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
  const complete = completeRows(allTimeData, localToday);

  // ---- Deficit-predicted weight, anchored at first weigh-in ----
  const anchor = weighIns[0] || null;
  let chartData = [];
  if (anchor) {
    const anchorCum = cumAtOrBefore(complete, anchor.date);
    const actualByDate = Object.fromEntries(weighIns.map(w => [w.date, w.weight_lb]));
    chartData = complete
      .filter(r => r.rawDate >= anchor.date)
      .map(r => ({
        date: r.date,
        predicted: Number((anchor.weight_lb - ((r.cumulativeDeficit ?? 0) - anchorCum) / 3500).toFixed(1)),
        actual: actualByDate[r.rawDate] ?? null,
      }));
    // include weigh-ins on dates without food entries
    for (const w of weighIns) {
      if (!chartData.some(c => c.actual === w.weight_lb && c.date === fmt(w.date)) && !allTimeData.some(r => r.rawDate === w.date)) {
        chartData.push({ date: fmt(w.date), predicted: null, actual: w.weight_lb });
      }
    }
  }

  // ---- Trailing deficit, 7- and 21-day windows → current rate + projections ----
  const avgDeficit = avgDeficitOver(complete, 21);
  const avgDeficit7 = avgDeficitOver(complete, 7);
  const lbsPerWeek = deficitToLbsPerWeek(avgDeficit);
  const lbsPerWeek7 = deficitToLbsPerWeek(avgDeficit7);
  const lastWeigh = weighIns[weighIns.length - 1] || null;
  const estNow = estimateCurrentWeight(lastWeigh, complete);
  // What is shown comes from the scale, not from deficit math. estNow and the
  // deficit-predicted series above are still computed (the AI coach reads them)
  // but are no longer displayed.
  const scaleRate = scaleRateLbPerWeek(weighIns, 28); // lb/week, negative = losing, null = not enough weigh-ins
  const currentLb = lastWeigh ? lastWeigh.weight_lb : null;
  const firstWeigh = weighIns[0] || null;
  const totalChange = weighIns.length > 1 ? currentLb - firstWeigh.weight_lb : null;
  const signed = (n) => `${n > 0 ? "+" : ""}${n.toFixed(1)}`;
  const projectTo = (target) => {
    if (currentLb != null && currentLb <= target) return "reached";
    const weeks = weeksToGoal(currentLb, scaleRate != null ? -scaleRate : 0, target);
    if (weeks == null) return null;
    const d = new Date(Date.now() + weeks * 7 * 86400000);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: weeks > 26 ? "numeric" : undefined });
  };

  // ---- Protein adherence, last 7 + last 28 complete days ----
  const prot7 = protStatsOver(complete, 7, targets.protein);
  const prot28 = protStatsOver(complete, 28, targets.protein);
  const protColorFor = (pct) => pct >= 70 ? "#b4cd85" : pct >= 50 ? "#d4bd85" : "#d98b8b";

  // ---- Recovery trend, 7- and 14-day windows ----
  const recValues = Object.keys(whoopData).filter(d => whoopData[d]?.recovery != null).sort().map(d => whoopData[d].recovery);
  const recAvg = avgLastN(recValues, 14);
  const recAvg7 = avgLastN(recValues, 7);
  const recColorFor = (v) => v >= 67 ? "#b4cd85" : v >= 34 ? "#d4bd85" : "#d98b8b";

  // ---- Adjustments: what the last 7 days say to change ----
  // Rule-based, only fires when there's enough data to mean something.
  const adjustments = [];
  if (prot7.n >= 5) {
    const gap = targets.protein - prot7.avg;
    if (gap > 10) {
      adjustments.push({ tone: "#d98b8b", text: `Protein is running ${gap}g/day short of ${targets.protein}g this week. Add one dense source daily (chicken breast, greek yogurt, shake) before changing anything else.` });
    } else if (prot7.pct >= prot28.pct + 15 && prot7.pct >= 70) {
      adjustments.push({ tone: "#b4cd85", text: `Protein adherence is up (${prot7.pct}% this week vs ${prot28.pct}% over 28 days). Whatever you changed, keep it.` });
    }
  }
  if (complete.length >= 7 && !fuelMode) {
    if (lbsPerWeek7 > 2.2) {
      adjustments.push({ tone: "#d4bd85", text: `This week's deficit averages ~${Math.round(avgDeficit7)} kcal/day, above the ~1,000 kcal/day muscle-safe ceiling. Add ~${Math.round((avgDeficit7 - 1000) / 50) * 50} kcal/day back, ideally as protein or pre-workout carbs.` });
    } else if (avgDeficit7 <= 0) {
      adjustments.push({ tone: "#d98b8b", text: `You averaged a surplus this week (${Math.round(-avgDeficit7)} kcal/day over maintenance). The 28-day trend can hide this — tighten intake or add activity now, not next week.` });
    } else if (lbsPerWeek7 < 0.4 && lbsPerWeek >= 0.75) {
      adjustments.push({ tone: "#d4bd85", text: `Your deficit shrank this week (~${Math.round(avgDeficit7)} kcal/day vs ~${Math.round(avgDeficit)} over 21 days). Recent changes are stalling progress — find the ~${Math.round(avgDeficit - avgDeficit7)} kcal/day that crept back in.` });
    } else if (avgDeficit7 >= avgDeficit + 150 && lbsPerWeek7 <= 2.2) {
      adjustments.push({ tone: "#b4cd85", text: `Deficit improved this week (~${Math.round(avgDeficit7)} vs ~${Math.round(avgDeficit)} kcal/day) and the pace is still muscle-safe. Adjustments are working — hold here.` });
    }
  }
  if (recAvg7 != null && recAvg != null && recAvg7 <= recAvg - 8 && recAvg7 < 50) {
    adjustments.push({ tone: "#d98b8b", text: `Recovery slid to ${recAvg7}% this week (from ${recAvg}% over 14 days). That's an overreach signal — eat at maintenance for 2–3 days and prioritize sleep before pushing the deficit again.` });
  }
  if (!fuelMode) {
    // Scale vs deficit math: if actual weight runs above predicted, intake is under-logged.
    const both = chartData.filter(c => c.actual != null && c.predicted != null);
    const lastBoth = both[both.length - 1];
    // Hidden along with the rest of the projected-weight UI. The gap is still
    // computed here; flip SHOW_PREDICTED_GAP to bring the note back.
    const SHOW_PREDICTED_GAP = false;
    if (SHOW_PREDICTED_GAP && lastBoth && lastBoth.actual - lastBoth.predicted > 1.5) {
      adjustments.push({ tone: "#d4bd85", text: `Scale is ${(lastBoth.actual - lastBoth.predicted).toFixed(1)} lb above what your logged deficit predicts. Most likely you're under-logging intake — audit oils, sauces, and bites you don't weigh.` });
    }
  }
  if (fuelMode && complete.length >= 5) {
    const win = complete.slice(-7);
    const avgCal = Math.round(win.reduce((s, d) => s + d.calories, 0) / win.length);
    if (avgCal < targets.calories - 200) {
      adjustments.push({ tone: "#d98b8b", text: `Averaging ${avgCal} kcal/day vs a ${targets.calories} fuel target this week. For a growing athlete, chronic under-fueling costs growth, recovery, and performance — this is the number to fix first.` });
    }
  }
  {
    // Under-logging pattern: multiple days far below this user's own median.
    const lowDays = suspiciousLowDays(complete, 7, lowLogThreshold(medianIntake(complete, 30)));
    if (lowDays.length >= 2) {
      adjustments.push({ tone: "#d4bd85", text: `${lowDays.length} of the last 7 days logged far below your typical intake (${lowDays.map(d => fmt(d)).join(", ")}). Big deficits on paper that don't show on the scale are usually unlogged food, not discipline — recheck those days.` });
    }
  }

  // ---- AI Coach: build a compact digest of the last 28 days and ask the API ----
  const getCoaching = async () => {
    setCoachLoading(true);
    setCoachError("");
    try {
      const cutoff = new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10);
      const recent = entries.filter(e => e.date >= cutoff);
      const byFood = new Map();
      for (const e of recent) {
        const key = (e.name || "").trim().toLowerCase();
        if (!key) continue;
        const f = byFood.get(key) || { name: key, times: 0, cals: 0, protein: 0, carbs: 0, fat: 0 };
        f.times += 1; f.cals += e.calories || 0; f.protein += e.protein || 0; f.carbs += e.carbs || 0; f.fat += e.fat || 0;
        byFood.set(key, f);
      }
      const topFoods = [...byFood.values()].sort((a, b) => b.cals - a.cals).slice(0, 20)
        .map(f => ({ ...f, cals: Math.round(f.cals), protein: Math.round(f.protein), carbs: Math.round(f.carbs), fat: Math.round(f.fat) }));
      const avgOver = (days, key) => {
        const win = complete.slice(-days);
        return win.length ? Math.round(win.reduce((s, d) => s + d[key], 0) / win.length) : null;
      };
      const digest = {
        targets,
        days_logged_28d: complete.slice(-28).length,
        avg_7d: { calories: avgOver(7, "calories"), protein: avgOver(7, "protein"), carbs: avgOver(7, "carbs"), fat: avgOver(7, "fat") },
        avg_28d: { calories: avgOver(28, "calories"), protein: avgOver(28, "protein"), carbs: avgOver(28, "carbs"), fat: avgOver(28, "fat") },
        deficit: { avg_7d: Math.round(avgDeficit7), avg_21d: Math.round(avgDeficit), lbs_per_week_7d: Number(lbsPerWeek7.toFixed(2)) },
        protein_adherence: { pct_7d: prot7.pct, pct_28d: prot28.pct, target_g: targets.protein },
        top_foods_28d: topFoods,
        weight: lastWeigh ? { last_weigh_lb: lastWeigh.weight_lb, last_weigh_date: lastWeigh.date, est_now_lb: estNow != null ? Number(estNow.toFixed(1)) : null } : null,
        recovery: recAvg != null ? { avg_7d_pct: recAvg7, avg_14d_pct: recAvg } : null,
        mode: me?.preferences?.mode || "cut",
        client_notes: me?.preferences?.coach_notes || null,
        previous_suggestions: coach?.suggestions?.map(s => s.try || s.text).filter(Boolean) || [],
      };
      const res = await apiFetch(`${API}/api/extract-macros`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "coach", digest }),
      });
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.suggestions)) throw new Error(data.error || "Coach failed");
      const result = { at: new Date().toISOString(), suggestions: data.suggestions };
      setCoach(result);
      try { if (coachKey) localStorage.setItem(coachKey, JSON.stringify(result)); } catch {}
    } catch (err) {
      setCoachError(err.message);
    }
    setCoachLoading(false);
  };
  const coachTone = (p) => p === 1 ? "#d98b8b" : p === 2 ? "#d4bd85" : "#b4cd85";
  const coachCat = { macros: "MACROS", foods: "FOODS", general: "GENERAL" };

  return (
    <div>
      {/* Quick weigh-in — hidden in read-only view (writes would land on the viewer) */}
      {!readOnly && <div style={card}>
        <div style={{ ...lbl, color: "#b4cd85" }}>LOG TODAY'S BODY DATA</div>
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 4 }}>WEIGHT (LB)</div>
            <input type="number" step="0.1" value={form.weight} onChange={e => setForm(f => ({ ...f, weight: e.target.value }))} style={ip} />
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 4 }}>WAIST (IN)</div>
            <input type="number" step="0.1" value={form.waist} onChange={e => setForm(f => ({ ...f, waist: e.target.value }))} style={ip} />
          </div>
          <button onClick={submit} disabled={saving || (!form.weight && !form.waist)}
            style={{ background: (form.weight || form.waist) ? "#b4cd85" : "#343729", color: (form.weight || form.waist) ? "#14150f" : "#8b8c7f", border: "none", borderRadius: 8, padding: "9px 16px", fontFamily: "inherit", fontSize: 12, fontWeight: 500, cursor: "pointer", whiteSpace: "nowrap" }}>
            {saving ? "…" : "SAVE"}
          </button>
        </div>
        {lastWeigh && <div style={{ fontSize: 10, color: "#6d6e63", marginTop: 8 }}>last weigh-in: {lastWeigh.weight_lb} lb on {fmt(lastWeigh.date)}{lastWeigh.weigh_time ? ` at ${clock12(lastWeigh.weigh_time)}` : ""}</div>}
      </div>}

      {/* Adjustments: what the last 7 days say to change */}
      {complete.length >= 7 && (
        <div style={card}>
          <div style={lbl}>ADJUSTMENTS — BASED ON THE LAST 7 DAYS</div>
          {adjustments.length === 0 ? (
            <div style={{ fontSize: 12, color: "#b4cd85", lineHeight: 1.6 }}>
              Nothing to change. Protein, deficit, and recovery are all inside their targets this week — stay the course.
            </div>
          ) : (
            adjustments.map((a, i) => (
              <div key={i} style={{ display: "flex", gap: 10, alignItems: "flex-start", marginBottom: i < adjustments.length - 1 ? 12 : 0 }}>
                <div style={{ width: 6, height: 6, borderRadius: 3, background: a.tone, marginTop: 5, flexShrink: 0 }} />
                <div style={{ fontSize: 12, color: "#d6d5ca", lineHeight: 1.6 }}>{a.text}</div>
              </div>
            ))
          )}
        </div>
      )}

      {/* AI Coach: food-specific + macro suggestions, generated on demand */}
      {complete.length >= 7 && !readOnly && (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: coach || coachError ? 12 : 0 }}>
            <div style={{ ...lbl, marginBottom: 0 }}>AI COACH</div>
            <button onClick={getCoaching} disabled={coachLoading}
              style={{ background: coachLoading ? "#343729" : "#262a1c", color: coachLoading ? "#8b8c7f" : "#b9cf90", border: "1px solid #c9dd9e", borderRadius: 6, padding: "6px 12px", fontFamily: "inherit", fontSize: 11, cursor: coachLoading ? "default" : "pointer" }}>
              {coachLoading ? "ANALYZING…" : coach ? "REFRESH" : "GET COACHING"}
            </button>
          </div>
          {notesEdit == null ? (
            <div style={{ fontSize: 10, color: "#6d6e63", marginBottom: 10, lineHeight: 1.5 }}>
              {me?.preferences?.coach_notes
                ? <>COACH NOTES: {me.preferences.coach_notes} </>
                : <>No coach notes — standing instructions the coach must respect (e.g. "cookies are budgeted, don't mention them"). </>}
              <button onClick={() => setNotesEdit(me?.preferences?.coach_notes || "")} style={{ background: "none", border: "none", color: "#8fb3d4", cursor: "pointer", fontFamily: "inherit", fontSize: 10, padding: 0, textDecoration: "underline" }}>edit</button>
            </div>
          ) : (
            <div style={{ marginBottom: 10 }}>
              <textarea value={notesEdit} onChange={e => setNotesEdit(e.target.value)} rows={3} maxLength={500}
                placeholder='e.g. Cookies are budgeted — never mention them. The shake recipe is fixed. I train mornings.'
                style={{ width: "100%", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "8px 10px", color: "#ecebe2", fontFamily: "inherit", fontSize: 12, resize: "vertical", boxSizing: "border-box" }} />
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button onClick={async () => { await onSaveGoals({ coach_notes: notesEdit.trim() || null }); setNotesEdit(null); }}
                  style={{ background: "#b4cd85", color: "#14150f", border: "none", borderRadius: 6, padding: "6px 14px", fontFamily: "inherit", fontSize: 11, cursor: "pointer" }}>SAVE</button>
                <button onClick={() => setNotesEdit(null)}
                  style={{ background: "#1d1f16", color: "#a3a396", border: "1px solid #343729", borderRadius: 6, padding: "6px 14px", fontFamily: "inherit", fontSize: 11, cursor: "pointer" }}>CANCEL</button>
              </div>
            </div>
          )}
          {coachError && <div style={{ fontSize: 11, color: "#d98b8b", lineHeight: 1.5 }}>{coachError}</div>}
          {!coach && !coachError && !coachLoading && (
            <div style={{ fontSize: 11, color: "#6d6e63", lineHeight: 1.5, marginTop: 8 }}>
              Sends your last 28 days (macros, foods, weight, recovery) to AI for specific adjustments: macro shifts, foods to eat more or less of, and habits worth changing.
            </div>
          )}
          {coach && (
            <>
              {[...coach.suggestions].sort((a, b) => (a.priority || 3) - (b.priority || 3)).map((s, i, arr) => (
                <div key={i} style={{ display: "flex", gap: 10, alignItems: "flex-start", marginBottom: i < arr.length - 1 ? 14 : 0 }}>
                  <div style={{ width: 6, height: 6, borderRadius: 3, background: coachTone(s.priority), marginTop: 5, flexShrink: 0 }} />
                  <div style={{ fontSize: 12, color: "#d6d5ca", lineHeight: 1.6 }}>
                    <span style={{ fontSize: 9, color: "#8b8c7f", letterSpacing: 1, marginRight: 6 }}>{coachCat[s.category] || "TIP"}</span>
                    {s.text ? s.text : (
                      <>
                        {s.observation}
                        {s.why && <div style={{ color: "#96968a", fontSize: 11, marginTop: 2 }}>why: {s.why}</div>}
                        {s.try && <div style={{ color: "#b9cf90", marginTop: 2 }}>try: {s.try}</div>}
                      </>
                    )}
                  </div>
                </div>
              ))}
              <div style={{ fontSize: 9, color: "#5d5e53", marginTop: 10 }}>
                generated {new Date(coach.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · AI-generated, sanity-check against the numbers above
              </div>
            </>
          )}
        </div>
      )}

      {weighIns.length === 0 && (
        <div style={{ ...card, textAlign: "center", color: "#8b8c7f", fontSize: 12, lineHeight: 1.6 }}>
          No weigh-ins yet. Log your weight above — everything on this tab is built around actual scale data, not estimates.
        </div>
      )}

      {weighIns.length > 0 && !fuelMode && <>
        {/* Actual weight over time (replaces the old scale-vs-predicted chart) */}
        <WeightTrendCard bodyData={bodyData} />

        {/* Rate + projections */}
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={lbl}>SCALE WEIGHT</div>
            {!goalEdit && !readOnly && (
              <button onClick={startGoalEdit} style={{ background: "#262a1c", border: "1px solid #4a5138", color: "#c9dd9e", borderRadius: 6, cursor: "pointer", fontFamily: "inherit", fontSize: 10, letterSpacing: 1, padding: "4px 10px", marginBottom: 12 }}>
                {goals.length ? "EDIT GOALS" : "+ SET GOALS"}
              </button>
            )}
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 14 }}>
            <div>
              <div style={{ fontSize: 28, fontWeight: 500, color: "#b4cd85", lineHeight: 1 }}>{currentLb != null ? currentLb.toFixed(1) : "—"}</div>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>current (lb)</div>
            </div>
            <div style={{ textAlign: "center" }}>
              <div style={{ fontSize: 28, fontWeight: 500, color: scaleRate == null ? "#8b8c7f" : scaleRate < -2 || scaleRate > 0.05 ? "#d4bd85" : "#b4cd85", lineHeight: 1 }}>{scaleRate != null ? signed(scaleRate) : "—"}</div>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>lb/week (4 wk)</div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: 28, fontWeight: 500, color: totalChange == null ? "#8b8c7f" : totalChange <= 0 ? "#b4cd85" : "#d4bd85", lineHeight: 1 }}>{totalChange != null ? signed(totalChange) : "—"}</div>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>lb since {firstWeigh ? fmt(firstWeigh.date) : "start"}</div>
            </div>
          </div>
          {scaleRate == null && <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 12, lineHeight: 1.5 }}>Weekly rate needs at least 3 weigh-ins spread over a week or more in the last 4 weeks.</div>}
          <div style={{ borderTop: "1px solid #2a2d20", paddingTop: 12, fontSize: 12, lineHeight: 1.9, color: "#b5b5a8" }}>
            {goalEdit ? (
              <>
                {goalEdit.map((g, i) => (
                  <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "center" }}>
                    <input value={g.label} placeholder="label (e.g. first goal)" onChange={e => setGoalEdit(ge => ge.map((x, j) => j === i ? { ...x, label: e.target.value } : x))} style={{ ...ip, flex: 2 }} />
                    <input type="number" step="0.1" value={g.weight} placeholder="lb" onChange={e => setGoalEdit(ge => ge.map((x, j) => j === i ? { ...x, weight: e.target.value } : x))} style={{ ...ip, flex: 1 }} />
                    <button onClick={() => setGoalEdit(ge => ge.filter((_, j) => j !== i))} style={{ background: "none", border: "none", color: "#d98b8b", cursor: "pointer", fontSize: 13, padding: "0 2px" }}>✕</button>
                  </div>
                ))}
                {goalEdit.length < 4 && (
                  <button onClick={() => setGoalEdit(ge => [...ge, { label: "", weight: "" }])} style={{ background: "none", border: "1px dashed #343729", color: "#6d6e63", borderRadius: 6, padding: "4px 10px", fontFamily: "inherit", fontSize: 10, cursor: "pointer", letterSpacing: 1 }}>+ GOAL</button>
                )}
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 9, color: "#8b8c7f", letterSpacing: 1, marginBottom: 4 }}>MAINTENANCE (KCAL/DAY) — used as your burn on days without Whoop data</div>
                  <input type="number" value={maintEdit} placeholder={`unset — falls back to ${targets.calories} (your intake target)`} onChange={e => setMaintEdit(e.target.value)} style={ip} />
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                  <button onClick={saveGoalEdit} disabled={goalSaving} style={{ flex: 1, background: "#b4cd85", color: "#14150f", border: "none", borderRadius: 6, padding: "8px", fontFamily: "inherit", fontSize: 11, fontWeight: 500, cursor: "pointer" }}>{goalSaving ? "…" : "SAVE"}</button>
                  <button onClick={() => setGoalEdit(null)} style={{ flex: 1, background: "#1d1f16", color: "#a3a396", border: "1px solid #343729", borderRadius: 6, padding: "8px", fontFamily: "inherit", fontSize: 11, cursor: "pointer" }}>CANCEL</button>
                </div>
              </>
            ) : goals.length ? (
              goals.map((g, i) => (
                <div key={i} style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>{g.weight} lb ({g.label})</span><span style={{ color: "#ecebe2", fontWeight: 500 }}>{projectTo(Number(g.weight)) || "—"}</span>
                </div>
              ))
            ) : (
              <div style={{ fontSize: 11, color: "#6d6e63", lineHeight: 1.5 }}>No goal weights set. Tap + SET GOALS to add yours. Each one gets a date based on your scale trend.</div>
            )}
          </div>
          {scaleRate != null && scaleRate < -2 && <div style={{ fontSize: 10, color: "#d4bd85", marginTop: 10, lineHeight: 1.5 }}>⚠ Losing faster than ~2 lb/week risks muscle. Check protein before celebrating.</div>}
        </div>
      </>}

      {/* Protein adherence — the muscle-preservation lever */}
      <div style={card}>
        <div style={lbl}>PROTEIN ADHERENCE</div>
        {[{ label: "LAST 7 DAYS", s: prot7 }, { label: "LAST 28 DAYS", s: prot28 }].map(({ label, s }, i) => (
          <div key={label} style={{ marginBottom: i === 0 ? 14 : 10 }}>
            <div style={{ fontSize: 10, color: "#8b8c7f", letterSpacing: 1, marginBottom: 6 }}>{label}</div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div>
                <div style={{ fontSize: 28, fontWeight: 500, color: protColorFor(s.pct), lineHeight: 1 }}>{s.pct}%</div>
                <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>days at {targets.protein}g+ ({s.hit}/{s.n})</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: 28, fontWeight: 500, color: "#ecebe2", lineHeight: 1 }}>{s.avg}g</div>
                <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>daily average</div>
              </div>
            </div>
            <div style={{ height: 5, background: "#343729", borderRadius: 3, overflow: "hidden" }}>
              <div style={{ height: "100%", width: `${s.pct}%`, background: protColorFor(s.pct), borderRadius: 3 }} />
            </div>
          </div>
        ))}
        {prot28.pct < 70 && (
          <div style={{ fontSize: 10, color: protColorFor(prot28.pct), marginTop: 10, lineHeight: 1.5 }}>
            In a deficit, protein is what decides whether you lose fat or muscle. Below ~70% adherence you're gambling with lean mass.
          </div>
        )}
      </div>

      {/* Waist or nudge */}
      {waists.length >= 2 ? (
        <div style={card}>
          <div style={lbl}>WAIST TREND</div>
          <div style={{ fontSize: 13, color: "#b5b5a8" }}>
            {waists[0].waist_in}" → <span style={{ color: "#ecebe2", fontWeight: 500 }}>{waists[waists.length - 1].waist_in}"</span>
            <span style={{ color: "#8b8c7f", fontSize: 11 }}> ({fmt(waists[0].date)} → {fmt(waists[waists.length - 1].date)})</span>
          </div>
          <div style={{ fontSize: 10, color: "#6d6e63", marginTop: 6, lineHeight: 1.5 }}>Waist dropping while weight holds = fat out, muscle in. This number matters more than the scale.</div>
        </div>
      ) : (
        <div style={{ ...card, borderStyle: "dashed" }}>
          <div style={{ fontSize: 11, color: "#8b8c7f", lineHeight: 1.6 }}>
            📏 Log your waist (weekly is enough). It's the cheapest honest signal of fat loss — the scale can't tell fat from muscle, the tape mostly can.
          </div>
        </div>
      )}

      {/* Recovery */}
      {recAvg != null && (
        <div style={card}>
          <div style={lbl}>RECOVERY</div>
          <div style={{ display: "flex", gap: 32 }}>
            <div>
              <div style={{ fontSize: 28, fontWeight: 500, color: recColorFor(recAvg7), lineHeight: 1 }}>{recAvg7}%</div>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>7-day avg</div>
            </div>
            <div>
              <div style={{ fontSize: 28, fontWeight: 500, color: recColorFor(recAvg), lineHeight: 1 }}>{recAvg}%</div>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginTop: 4 }}>14-day avg</div>
            </div>
          </div>
          <div style={{ fontSize: 10, color: "#6d6e63", marginTop: 6, lineHeight: 1.5 }}>
            A sustained slide in recovery during a deficit is an early overreach signal — eat at maintenance for 2–3 days if it stays red.
          </div>
        </div>
      )}

      {/* Data export — the log itself is the only unrecoverable asset */}
      <div style={{ textAlign: "center", marginBottom: 8 }}>
        <a href={`${API}/api/auth?action=export`} style={{ color: "#6d6e63", fontSize: 10, letterSpacing: 1, textDecoration: "none", borderBottom: "1px dotted #343729" }}>
          ⬇ EXPORT ALL MY DATA (JSON)
        </a>
      </div>
    </div>
  );
}

export default function FoodTracker() {
  // Local-date string (YYYY-MM-DD) — never use toISOString() for "today"
  // because that returns UTC and is wrong in non-UTC timezones late at night / early morning.
  const toLocalYMD = (d) => {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const today = toLocalYMD(new Date());
  const yesterday = toLocalYMD(new Date(Date.now() - 86400000));

  const [entries, setEntries] = useState([]);
  const [favorites, setFavorites] = useState([]);
  const [whoopData, setWhoopData] = useState({});
  const [appleData, setAppleData] = useState({});
  const [whoopStatus, setWhoopStatus] = useState(null);
  const [bodyData, setBodyData] = useState([]); // [{ date, weight_lb, waist_in, weigh_time }]
  const [me, setMe] = useState(null);  // { id, name, preferences }
  const [viewable, setViewable] = useState([]); // accounts that granted us read-only viewing
  const [viewAs, setViewAs] = useState(null);   // null = my own data | {id, name, preferences}
  const [favoriteModal, setFavoriteModal] = useState(null); // { fav, editing }
  const [aiPortion, setAiPortion] = useState(null); // { name, unit, base_amount, calories, ... }
  const [aiAmount, setAiAmount] = useState("");
  const [showScanner, setShowScanner] = useState(false);
  const aiTraceRef = useRef(null); // last AI fill, compared against what actually gets saved
  const [targets, setTargets] = useState({ calories: 2175, protein: 168, carbs: 185, fat: 68 });
  const [showWhoopPrompt, setShowWhoopPrompt] = useState(false);
  const [whoopDate, setWhoopDate] = useState(yesterday);
  const [whoopForm, setWhoopForm] = useState({ recovery: "", strain: "", sleep: "", burned: "" });
  const [tab, setTab] = useState("log");
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: "", calories: "", protein: "", carbs: "", fat: "" });
  // Preparation context for AI lookups: null | "homemade" | "restaurant".
  // Appended to the text sent to the AI so it doesn't have to guess prep style.
  const [prepStyle, setPrepStyle] = useState(null);
  const withPrep = (text) => (prepStyle ? `${text || ""} (${prepStyle} preparation)`.trim() : (text || ""));
  const [selectedDate, setSelectedDate] = useState(today);
  const [lookingUp, setLookingUp] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({});
  const [loading, setLoading] = useState(true);
  const [authed, setAuthed] = useState(null);  // null = checking, true/false = known
  const [tokenInput, setTokenInput] = useState("");
  const [tokenError, setTokenError] = useState("");

  const initialLoadDone = useRef(false);

  // Load all data from API on mount. If unauthorized → show token form.
  // After successful auth: poll every 30s, refetch on tab focus.
  useEffect(() => {
    let cancelled = false;
    let interval;

    const loadAll = async (isInitial = false) => {
      try {
        // Household viewing: read endpoints accept ?view_as= for authorized viewers
        const va = viewAs ? `?view_as=${viewAs.id}` : "";
        const [u, e, w, t, f, ws, b, vl, ah] = await Promise.all([
          apiFetch(`${API}/api/auth?action=me`).then(r => { if (!r.ok) throw new Error("auth"); return r.json(); }),
          apiFetch(`${API}/api/entries${va}`).then(r => { if (!r.ok) throw new Error("auth"); return r.json(); }),
          apiFetch(`${API}/api/whoop${va}`).then(r => { if (!r.ok) throw new Error("auth"); return r.json(); }),
          apiFetch(`${API}/api/targets${va}`).then(r => { if (!r.ok) throw new Error("auth"); return r.json(); }),
          apiFetch(`${API}/api/favorites${va}`).then(r => { if (!r.ok) throw new Error("auth"); return r.json(); }),
          apiFetch(`${API}/api/whoop-mgmt?action=status`).then(r => r.ok ? r.json() : { connected: false }),
          // Tolerate failure — body_log table may not exist until migration runs
          apiFetch(`${API}/api/body${va}`).then(r => r.ok ? r.json() : []).catch(() => []),
          apiFetch(`${API}/api/auth?action=viewable`).then(r => r.ok ? r.json() : []).catch(() => []),
          // Apple Health burn (optional source; tolerate missing table/failure)
          apiFetch(`${API}/api/body?kind=health${viewAs ? `&view_as=${viewAs.id}` : ""}`).then(r => r.ok ? r.json() : {}).catch(() => ({})),
        ]);
        if (cancelled) return;
        setMe(u);
        setEntries(e);
        setWhoopData(w);
        setAppleData(ah && typeof ah === "object" && !Array.isArray(ah) ? ah : {});
        setTargets(t);
        setFavorites(f);
        setWhoopStatus(ws);
        setBodyData(Array.isArray(b) ? b : []);
        setViewable(Array.isArray(vl) ? vl : []);
        setAuthed(true);
        setLoading(false);
        setTokenError("");
        if (isInitial && !initialLoadDone.current && !viewAs) {
          initialLoadDone.current = true;
          const burnMethod = u?.preferences?.burn_method;
          if (burnMethod === "whoop") {
            // Always sync on app load — pulls latest finalized cycles silently.
            // (In-progress cycle is skipped server-side, so today's data won't appear until the cycle ends.)
            apiFetch(`${API}/api/whoop-mgmt?action=sync&days=3`)
              .then(r => r.json())
              .then(res => {
                if (res.ok) {
                  apiFetch(`${API}/api/whoop`).then(r => r.json()).then(setWhoopData);
                }
              })
              .catch(() => {});
          } else if (burnMethod === "manual" && (!w[yesterday] || !w[yesterday].burned)) {
            // Show the manual entry prompt as before
            setWhoopDate(yesterday);
            setTimeout(() => { if (!cancelled) setShowWhoopPrompt(true); }, 600);
          }
          // burn_method === "none" or "tdee" → no prompt, no sync
        }
      } catch (err) {
        if (cancelled) return;
        if (isInitial && err.message === "auth") {
          setAuthed(false);
          setLoading(false);
        }
        // For polling: silently keep last good state (transient 404s OK)
      }
    };

    const onVisible = () => { if (!document.hidden) loadAll(false); };

    (async () => {
      await tryMagicLinkLogin();
      if (cancelled) return;
      await loadAll(true);
      if (cancelled) return;
      interval = setInterval(() => loadAll(false), 30000);
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("focus", onVisible);
    })();

    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [viewAs]);

  const dayEntries = (date) => entries.filter(e => e.date === date);
  const dayTotals = (date) => dayEntries(date).reduce((acc, e) => ({
    calories: acc.calories + (e.calories || 0), protein: acc.protein + (e.protein || 0),
    carbs: acc.carbs + (e.carbs || 0), fat: acc.fat + (e.fat || 0),
  }), { calories: 0, protein: 0, carbs: 0, fat: 0 });

  const todayEntries = dayEntries(selectedDate);
  const totals = dayTotals(selectedDate);
  const remaining = {
    calories: targets.calories - totals.calories,
    protein: targets.protein - totals.protein,
    carbs: targets.carbs - totals.carbs,
    fat: targets.fat - totals.fat,
  };

  const allDates = [...new Set(entries.map(e => e.date))].sort();
  const last7 = allDates.slice(-7);
  // Maintenance burn for days Whoop has no data. Falling back to the intake
  // TARGET (an eating goal, not a burn) understated deficits by hundreds of
  // kcal on unsynced days and polluted the cumulative trajectory.
  const maintenanceKcal = parseInt(me?.preferences?.maintenance_kcal) || targets.calories;
  const buildRow = (date) => {
    const t = dayTotals(date);
    const { burned, source } = pickBurned(whoopData[date], appleData[date], date, today, maintenanceKcal);
    const deficit = dayDeficit(t.calories, burned, maintenanceKcal);
    return { date: fmt(date), rawDate: date, calories: t.calories, protein: t.protein, carbs: t.carbs, fat: t.fat, burned, burnSource: source, deficit };
  };
  const trendData = last7.map(buildRow);
  // All-time data + cumulative deficit running total
  let runningDeficit = 0;
  const allTimeData = allDates.map(d => {
    const row = buildRow(d);
    runningDeficit += row.deficit;
    return { ...row, cumulativeDeficit: runningDeficit, cumulativeLbs: Number((runningDeficit / 3500).toFixed(2)) };
  });
  const cumDeficit = allTimeData.length ? allTimeData[allTimeData.length - 1].cumulativeDeficit : 0;
  const cumLbs = Number((cumDeficit / 3500).toFixed(2));

  // Under-logging challenge: flag a viewed day whose total is far below this
  // user's own typical intake. Fires on past days, or today after 8pm —
  // never nags mid-morning when the day is legitimately still small.
  const medianCal = medianIntake(completeRows(allTimeData, today), 30);
  const lowThresh = lowLogThreshold(medianCal);
  const dayLooksUnderLogged =
    (selectedDate < today || (selectedDate === today && new Date().getHours() >= 20)) &&
    isSuspiciouslyLow(totals.calories, lowThresh);

  // Autocomplete: most-recent entry per unique food name, sorted by frequency desc
  const pastFoods = (() => {
    const byName = new Map(); // name → { count, last entry }
    for (const e of entries) {
      const key = (e.name || '').trim().toLowerCase();
      if (!key) continue;
      const prev = byName.get(key);
      byName.set(key, { count: (prev?.count || 0) + 1, last: e });
    }
    return [...byName.values()].sort((a, b) => b.count - a.count).map(v => v.last);
  })();
  const matchingFoods = form.name.trim().length >= 1
    ? pastFoods.filter(f => f.name.toLowerCase().includes(form.name.trim().toLowerCase())).slice(0, 5)
    : [];

  const logBody = async (payload) => {
    const res = await apiFetch(`${API}/api/body`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(`Save failed: ${err.error || res.status}`);
      return;
    }
    const row = await res.json();
    setBodyData(prev => {
      const rest = prev.filter(b => b.date !== row.date);
      return [...rest, row].sort((a, b) => a.date.localeCompare(b.date));
    });
  };

  const saveWhoopData = async () => {
    const payload = { recovery: parseInt(whoopForm.recovery) || null, strain: parseFloat(whoopForm.strain) || null, sleep: parseFloat(whoopForm.sleep) || null, burned: parseInt(whoopForm.burned) || null };
    await apiFetch(`${API}/api/whoop/${whoopDate}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    setWhoopData(prev => ({ ...prev, [whoopDate]: { ...prev[whoopDate], ...payload } }));
    setShowWhoopPrompt(false);
    setWhoopForm({ recovery: "", strain: "", sleep: "", burned: "" });
  };

  const openWhoopPrompt = (date) => {
    const existing = whoopData[date] || {};
    setWhoopDate(date);
    setWhoopForm({ recovery: String(existing.recovery || ""), strain: String(existing.strain || ""), sleep: String(existing.sleep || ""), burned: String(existing.burned || "") });
    setShowWhoopPrompt(true);
  };

  // After AI returns macros, open the portion modal so the user can confirm
  // the amount (and see what unit/base AI used) before the macros land in the form.
  const openAiPortion = (macros, source, hint) => {
    setAiPortion({ ...macros, _source: source, _hint: hint || "" });
    setAiAmount(String(macros.base_amount || 1));
  };

  const handleLookup = async () => {
    if (!form.name) return;
    setLookingUp(true);
    try {
      const hint = withPrep(form.name);
      const macros = await extractMacros({ text: hint });
      openAiPortion(macros, "text", hint);
    } catch (e) { alert(`Lookup failed: ${e.message}`); }
    setLookingUp(false);
  };

  const handlePhotoUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLookingUp(true);
    try {
      const dataUrl = await downscaleImage(file).catch(() => fileToDataUrl(file));
      const hint = withPrep(form.name);
      const macros = await extractMacros({ image: dataUrl, text: hint });
      openAiPortion(macros, "photo", hint);
    } catch (err) { alert(`Photo extraction failed: ${err.message}`); }
    setLookingUp(false);
    e.target.value = ""; // allow re-upload of same file
  };

  // Barcode scan: look the product up in Open Food Facts (no AI call) and
  // reuse the AI portion dialog so the amount can be adjusted before saving.
  const handleBarcode = async (code) => {
    setShowScanner(false);
    setLookingUp(true);
    try {
      const res = await apiFetch(`${API}/api/extract-macros`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "barcode", code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(data.error || `API ${res.status}`);
      if (!data.found) throw new Error(`No product on file for ${code}. Use a photo of the label instead.`);
      const macros = offToMacros(data.product);
      if (macros.error) throw new Error(macros.error);
      openAiPortion(macros, "barcode", code);
    } catch (e) { alert(`Barcode lookup failed: ${e.message}`); }
    setLookingUp(false);
  };

  // Confirm the AI portion: scale macros to user's amount and fill the add form.
  const applyAiPortion = () => {
    if (!aiPortion) return;
    const base = parseFloat(aiPortion.base_amount) || 1;
    const amt = parseFloat(aiAmount) || 0;
    if (!amt) return;
    const scale = amt / base;
    const isServing = (aiPortion.unit || "serving") === "serving";
    const finalName = isServing
      ? (amt === 1 ? aiPortion.name : `${aiPortion.name} (x${amt})`)
      : `${aiPortion.name} ${amt}${aiPortion.unit}`;
    const scaled = {
      calories: Math.round((aiPortion.calories || 0) * scale),
      protein: Math.round((aiPortion.protein || 0) * scale),
      carbs: Math.round((aiPortion.carbs || 0) * scale),
      fat: Math.round((aiPortion.fat || 0) * scale),
    };
    setForm(f => ({
      ...f,
      name: finalName,
      calories: String(scaled.calories),
      protein: String(scaled.protein),
      carbs: String(scaled.carbs),
      fat: String(scaled.fat),
    }));
    // Remember what the AI filled in, so handleAdd can log any correction the
    // user makes before saving — that delta is training data for the prompts.
    // Barcode fills are label data, not an AI guess, so they stay out of the AI feedback log.
    aiTraceRef.current = aiPortion._source === "barcode" ? null : {
      source: aiPortion._source || "text",
      input_hint: aiPortion._hint || "",
      ai_result: { name: finalName, amount: amt, unit: aiPortion.unit, per_base: { calories: aiPortion.calories, protein: aiPortion.protein, carbs: aiPortion.carbs, fat: aiPortion.fat, base_amount: aiPortion.base_amount }, ...scaled },
    };
    setAiPortion(null);
  };

  const isFavorite = (name) => favorites.some(f => f.name.toLowerCase() === (name || "").toLowerCase());

  const toggleFavorite = async (entry) => {
    const existing = favorites.find(f => f.name.toLowerCase() === entry.name.toLowerCase());
    if (existing) {
      await apiFetch(`${API}/api/favorites/${existing.id}`, { method: "DELETE" });
      setFavorites(prev => prev.filter(f => f.id !== existing.id));
    } else {
      const res = await apiFetch(`${API}/api/favorites`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: entry.name, calories: entry.calories, protein: entry.protein, carbs: entry.carbs, fat: entry.fat }) });
      const fav = await res.json();
      if (fav && !fav.duplicate) setFavorites(prev => [...prev, fav]);
    }
  };

  const openFavoriteModal = (fav) => setFavoriteModal({ fav, editing: false });

  const logScaledFavorite = async (fav, amount) => {
    const base = fav.base_amount || 1;
    const scale = (parseFloat(amount) || 0) / base;
    const now = new Date();
    const time = now.toTimeString().slice(0, 5);
    const unit = fav.unit && fav.unit !== "serving" ? ` ${amount}${fav.unit}` : "";
    const payload = {
      date: selectedDate,
      time,
      name: fav.name + unit,
      calories: Math.round(fav.calories * scale),
      protein: Math.round(fav.protein * scale),
      carbs: Math.round(fav.carbs * scale),
      fat: Math.round(fav.fat * scale),
    };
    const res = await apiFetch(`${API}/api/entries`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const entry = await res.json();
    setEntries(prev => [...prev, entry]);
    setFavoriteModal(null);
  };

  const updateFavorite = async (fav, updates) => {
    const res = await apiFetch(`${API}/api/favorites/${fav.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updates),
    });
    const updated = await res.json();
    setFavorites(prev => prev.map(f => f.id === fav.id ? updated : f));
    return updated;
  };

  const handleAdd = async () => {
    if (!form.name || !form.calories) return;
    const now = new Date();
    const time = now.toTimeString().slice(0, 5);
    const payload = { date: selectedDate, time, name: form.name, calories: parseInt(form.calories) || 0, protein: parseInt(form.protein) || 0, carbs: parseInt(form.carbs) || 0, fat: parseInt(form.fat) || 0 };
    const res = await apiFetch(`${API}/api/entries`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const entry = await res.json();
    setEntries(prev => [...prev, entry]);
    // AI feedback loop: if this entry started as an AI fill, log guess vs saved.
    const trace = aiTraceRef.current;
    if (trace) {
      aiTraceRef.current = null;
      const t = trace.ai_result;
      const corrected = t.calories !== payload.calories || t.protein !== payload.protein ||
                        t.carbs !== payload.carbs || t.fat !== payload.fat || t.name !== payload.name;
      apiFetch(`${API}/api/extract-macros`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "feedback", source: trace.source, input_hint: trace.input_hint, corrected, ai_result: trace.ai_result, final_result: payload }),
      }).catch(() => {});
    }
    setForm({ name: "", calories: "", protein: "", carbs: "", fat: "" });
    setPrepStyle(null); // don't let a prep tag silently carry over to the next entry
    setShowForm(false);
  };

  const handleDelete = async (id) => {
    await apiFetch(`${API}/api/entries/${id}`, { method: "DELETE" });
    setEntries(prev => prev.filter(e => e.id !== id));
  };

  const startEdit = (entry) => {
    setEditingId(entry.id);
    setEditForm({ name: entry.name, calories: String(entry.calories), protein: String(entry.protein), carbs: String(entry.carbs), fat: String(entry.fat) });
  };

  const saveEdit = async () => {
    const payload = { name: editForm.name, calories: parseInt(editForm.calories) || 0, protein: parseInt(editForm.protein) || 0, carbs: parseInt(editForm.carbs) || 0, fat: parseInt(editForm.fat) || 0 };
    await apiFetch(`${API}/api/entries/${editingId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    setEntries(prev => prev.map(e => e.id === editingId ? { ...e, ...payload } : e));
    setEditingId(null);
  };

  const inputStyle = { width: "100%", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "8px 10px", color: "#ecebe2", fontFamily: "'DM Mono', monospace", fontSize: 13 };

  const MacroRow = ({ label, eaten, target, color }) => {
    const pct = Math.min((eaten / target) * 100, 100); const rem = target - eaten; const over = rem < 0;
    return (
      <div style={{ marginBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, marginBottom: 4 }}>
          <span style={{ color: "#a3a396", textTransform: "uppercase", letterSpacing: 1 }}>{label}</span>
          <span><span style={{ color: "#ecebe2", fontWeight: 500 }}>{eaten}</span><span style={{ color: "#6d6e63" }}> / {target}g · </span><span style={{ color: over ? "#d98b8b" : color }}>{over ? `+${Math.abs(rem)} over` : `${rem} left`}</span></span>
        </div>
        <div style={{ height: 5, background: "#343729", borderRadius: 3, overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${pct}%`, background: over ? "#d98b8b" : color, borderRadius: 3, transition: "width 0.4s ease" }} />
        </div>
      </div>
    );
  };

  const calPct = Math.min((totals.calories / targets.calories) * 100, 100);
  const calOver = remaining.calories < 0;
  // Viewing another account = read-only. Their prefs drive mode-specific UI.
  const viewing = !!viewAs;
  const profile = viewAs || me; // whose preferences shape the UI
  const fuelMode = profile?.preferences?.mode === "fuel";
  const overTone = fuelMode ? "#b4cd85" : "#d98b8b"; // fueling: over target is not failure

  if (loading) return (
    <div style={{ minHeight: "100vh", background: "#14150f", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'DM Mono', monospace", color: "#8b8c7f", fontSize: 12, letterSpacing: 2 }}>
      LOADING...
    </div>
  );

  if (authed === false) return (
    <div style={{ minHeight: "100vh", background: "#14150f", color: "#ecebe2", fontFamily: "'DM Mono', 'Courier New', monospace", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@300;400;500&display=swap'); input:focus { outline: none; border-color: #b4cd85 !important; }`}</style>
      <form onSubmit={async (e) => {
        e.preventDefault();
        const t = tokenInput.trim();
        if (!t) return;
        setTokenError("");
        try {
          const r = await fetch("/api/auth?action=login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: t }),
            credentials: "same-origin",
          });
          if (r.ok) {
            // Cookie set — reload to re-run the effect with auth in place
            window.location.reload();
          } else {
            setTokenError("Invalid token. Try again.");
          }
        } catch {
          setTokenError("Network error. Try again.");
        }
      }} style={{ width: "100%", maxWidth: 400 }}>
        <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 16 }}>FUEL LOG</div>
        <div style={{ fontSize: 12, color: "#b5b5a8", marginBottom: 20, lineHeight: 1.6 }}>Enter your access token to continue. You'll only need to do this once on this device.</div>
        <input type="password" autoFocus value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} placeholder="paste token here" style={{ width: "100%", background: "#1d1f16", border: "1px solid #343729", color: "#ecebe2", borderRadius: 6, padding: "12px 14px", fontFamily: "inherit", fontSize: 13, marginBottom: 12 }} />
        {tokenError && <div style={{ color: "#e89b9b", fontSize: 11, marginBottom: 12 }}>{tokenError}</div>}
        <button type="submit" style={{ width: "100%", background: "#b4cd85", color: "#14150f", border: "none", borderRadius: 6, padding: "12px 14px", fontFamily: "inherit", fontSize: 12, fontWeight: 500, cursor: "pointer", letterSpacing: 1, textTransform: "uppercase" }}>Unlock</button>
      </form>
    </div>
  );

  // Setup wizard for first-time users
  if (me && !me.preferences?.setup_complete) {
    return <SetupWizard me={me} onDone={() => window.location.reload()} />;
  }

  return (
    <div style={{ minHeight: "100vh", background: "#14150f", color: "#ecebe2", fontFamily: "'DM Mono', 'Courier New', monospace", padding: "24px 16px", boxSizing: "border-box", maxWidth: 520, margin: "0 auto" }}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@300;400;500&display=swap'); * { box-sizing: border-box; } html, body { overflow-x: hidden; } input:focus { outline: none; border-color: #b4cd85 !important; }`}</style>

      {favoriteModal && (
        <FavoritePortionModal
          state={favoriteModal}
          setState={setFavoriteModal}
          onLog={logScaledFavorite}
          onSave={updateFavorite}
        />
      )}

      {showScanner && (
        <Suspense fallback={null}>
          <BarcodeScanner onDetected={handleBarcode} onClose={() => setShowScanner(false)} />
        </Suspense>
      )}

      {aiPortion && (() => {
        const base = parseFloat(aiPortion.base_amount) || 1;
        const amt = parseFloat(aiAmount) || 0;
        const scale = amt / base;
        const unitLabel = aiPortion.unit || "serving";
        const overlayStyle = { position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200, padding: 24 };
        const cardStyle = { background: "#1d1f16", border: "1px solid #343729", borderRadius: 16, padding: 22, width: "100%", maxWidth: 380 };
        const inputBox = { width: "100%", background: "#14150f", border: "1px solid #343729", borderRadius: 6, padding: "10px 12px", fontFamily: "inherit", fontSize: 14, color: "#ecebe2" };
        const btn = (primary) => ({ flex: 1, background: primary ? "#b4cd85" : "#1d1f16", color: primary ? "#14150f" : "#a3a396", border: primary ? "none" : "1px solid #343729", borderRadius: 8, padding: "10px", fontFamily: "inherit", fontSize: 12, cursor: "pointer", letterSpacing: 1, textTransform: "uppercase" });
        return (
          <div style={overlayStyle} onClick={() => setAiPortion(null)}>
            <div style={cardStyle} onClick={(e) => e.stopPropagation()}>
              <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 6 }}>{aiPortion._source === "barcode" ? "BARCODE · OPEN FOOD FACTS" : "AI ESTIMATE"}</div>
              <div style={{ fontSize: 16, fontWeight: 500, marginBottom: 4 }}>{aiPortion.name}</div>
              <div style={{ fontSize: 11, color: "#8b8c7f", marginBottom: 16 }}>
                {aiPortion.calories} cal · {aiPortion.protein}p / {aiPortion.carbs}c / {aiPortion.fat}f per {aiPortion.base_amount} {unitLabel}
                {aiPortion.serving_label && <div style={{ marginTop: 4 }}>{aiPortion.serving_label}</div>}
              </div>

              <div style={{ fontSize: 10, color: "#8b8c7f", letterSpacing: 2, marginBottom: 4 }}>HOW MUCH DID YOU HAVE? ({unitLabel.toUpperCase()})</div>
              {(() => {
                // Quick picks are multiples of the base amount (1 serving -> ½, 1, 1½, 2, 3;
                // 4 oz -> 2, 4, 6, 8, 12). The +/- buttons move half a base at a time.
                const tidy = (n) => String(Math.round(n * 100) / 100);
                const step = base / 2;
                const nudge = (dir) => setAiAmount(tidy(Math.max(step, (parseFloat(aiAmount) || 0) + dir * step)));
                const stepBtn = { width: 46, flexShrink: 0, background: "#262a1c", color: "#b4cd85", border: "1px solid #343729", borderRadius: 6, fontFamily: "inherit", fontSize: 20, cursor: "pointer" };
                const chip = (on) => ({ flex: 1, background: on ? "#b4cd85" : "#14150f", color: on ? "#14150f" : "#a3a396", border: "1px solid #343729", borderRadius: 6, padding: "9px 0", fontFamily: "inherit", fontSize: 13, cursor: "pointer" });
                return (
                  <>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" aria-label="Less" onClick={() => nudge(-1)} style={stepBtn}>−</button>
                      <input type="number" step="any" inputMode="decimal" value={aiAmount} onChange={(e) => setAiAmount(e.target.value)} style={{ ...inputBox, textAlign: "center", fontSize: 16, boxSizing: "border-box" }} />
                      <button type="button" aria-label="More" onClick={() => nudge(1)} style={stepBtn}>+</button>
                    </div>
                    <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                      {[0.5, 1, 1.5, 2, 3].map((mult) => {
                        const v = tidy(base * mult);
                        return <button key={mult} type="button" onClick={() => setAiAmount(v)} style={chip(tidy(amt) === v)}>{v === "0.5" ? "½" : v === "1.5" ? "1½" : v}</button>;
                      })}
                    </div>
                  </>
                );
              })()}

              <div style={{ background: "#191b12", borderRadius: 8, padding: 12, margin: "14px 0", fontSize: 13 }}>
                <div style={{ fontSize: 10, color: "#8b8c7f", letterSpacing: 1, marginBottom: 4 }}>WILL ENTER</div>
                <div><strong style={{ color: "#b4cd85" }}>{Math.round((aiPortion.calories || 0) * scale)}</strong> cal · {Math.round((aiPortion.protein || 0) * scale)}p / {Math.round((aiPortion.carbs || 0) * scale)}c / {Math.round((aiPortion.fat || 0) * scale)}f</div>
              </div>

              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setAiPortion(null)} style={btn(false)}>Cancel</button>
                <button onClick={applyAiPortion} disabled={!amt} style={btn(true)}>Use</button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Whoop prompt */}
      {showWhoopPrompt && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.85)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 24 }}>
          <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 16, padding: 24, width: "100%", maxWidth: 400 }}>
            <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, marginBottom: 4 }}>WHOOP CHECK-IN</div>
            <div style={{ fontSize: 16, color: "#ecebe2", marginBottom: 16 }}>Daily metrics</div>
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 4 }}>DATE</div>
              <input type="date" value={whoopDate} onChange={e => setWhoopDate(e.target.value)} style={{ ...inputStyle, colorScheme: "dark" }} />
            </div>
            {[["Strain", "strain", "0–21"], ["Calories Burned", "burned", "from Whoop"]].map(([label, key, hint]) => (
              <div key={key} style={{ marginBottom: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "#8b8c7f", marginBottom: 4 }}><span>{label.toUpperCase()}</span><span>{hint}</span></div>
                <input type="number" value={whoopForm[key]} onChange={e => setWhoopForm(f => ({ ...f, [key]: e.target.value }))} style={inputStyle} />
              </div>
            ))}
            <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
              <button onClick={saveWhoopData} style={{ flex: 1, background: "#b4cd85", color: "#14150f", border: "none", borderRadius: 8, padding: "11px", fontFamily: "inherit", fontSize: 12, fontWeight: 500, cursor: "pointer" }}>SAVE</button>
              <button onClick={() => setShowWhoopPrompt(false)} style={{ flex: 1, background: "none", color: "#8b8c7f", border: "1px solid #343729", borderRadius: 8, padding: "11px", fontFamily: "inherit", fontSize: 12, cursor: "pointer" }}>SKIP</button>
            </div>
          </div>
        </div>
      )}

      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", rowGap: 10, marginBottom: 24 }}>
        <div>
          <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 3, textTransform: "uppercase", marginBottom: 4 }}>FUEL LOG</div>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button onClick={() => { const d = new Date(selectedDate + "T00:00:00"); d.setDate(d.getDate() - 1); setSelectedDate(toLocalYMD(d)); }}
              title="Previous day"
              style={{ background: "none", border: "none", color: "#8b8c7f", fontSize: 20, cursor: "pointer", padding: "0 6px", lineHeight: 1, fontFamily: "inherit" }}>‹</button>
            <input type="date" value={selectedDate} onChange={e => setSelectedDate(e.target.value)}
              style={{ background: "none", border: "none", color: "#ecebe2", fontSize: 20, fontFamily: "inherit", fontWeight: 500, cursor: "pointer", padding: 0, colorScheme: "dark" }} />
            <button onClick={() => { const d = new Date(selectedDate + "T00:00:00"); d.setDate(d.getDate() + 1); setSelectedDate(toLocalYMD(d)); }}
              title="Next day"
              disabled={selectedDate >= today}
              style={{ background: "none", border: "none", color: selectedDate >= today ? "#343729" : "#8b8c7f", fontSize: 20, cursor: selectedDate >= today ? "default" : "pointer", padding: "0 6px", lineHeight: 1, fontFamily: "inherit" }}>›</button>
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
          {["log", "trends", "insights"].map(t => (
            <button key={t} onClick={() => setTab(t)} style={{ background: tab === t ? "#b4cd85" : "none", color: tab === t ? "#14150f" : "#8b8c7f", border: `1px solid ${tab === t ? "#b4cd85" : "#343729"}`, borderRadius: 6, padding: "6px 12px", fontFamily: "inherit", fontSize: 10, cursor: "pointer", letterSpacing: 1, textTransform: "uppercase" }}>{t}</button>
          ))}
        </div>
      </div>

      {/* Household switcher: appears only when someone granted us viewing */}
      {viewable.length > 0 && (
        <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 14, flexWrap: "wrap" }}>
          <button onClick={() => setViewAs(null)}
            style={{ background: !viewing ? "#b4cd85" : "none", color: !viewing ? "#14150f" : "#8b8c7f", border: `1px solid ${!viewing ? "#b4cd85" : "#343729"}`, borderRadius: 16, padding: "4px 12px", fontFamily: "inherit", fontSize: 10, letterSpacing: 1, cursor: "pointer" }}>
            {(me?.name || "ME").toUpperCase()}
          </button>
          {viewable.map(v => (
            <button key={v.id} onClick={() => setViewAs(v)}
              style={{ background: viewAs?.id === v.id ? "#8fb3d4" : "none", color: viewAs?.id === v.id ? "#1d1f16" : "#8b8c7f", border: `1px solid ${viewAs?.id === v.id ? "#8fb3d4" : "#343729"}`, borderRadius: 16, padding: "4px 12px", fontFamily: "inherit", fontSize: 10, letterSpacing: 1, cursor: "pointer" }}>
              👁 {v.name.toUpperCase()}
            </button>
          ))}
          {viewing && <span style={{ fontSize: 9, color: "#8fb3d4", letterSpacing: 1 }}>READ-ONLY VIEW</span>}
        </div>
      )}

      {tab === "log" && <>
        {/* Summary */}
        <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: "20px", marginBottom: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 20, marginBottom: 20 }}>
            <div style={{ position: "relative", flexShrink: 0 }}>
              <svg width="80" height="80" viewBox="0 0 80 80">
                <circle cx="40" cy="40" r="32" fill="none" stroke="#343729" strokeWidth="8" />
                <circle cx="40" cy="40" r="32" fill="none" stroke={calOver ? overTone : "#b4cd85"} strokeWidth="8"
                  strokeDasharray={`${2 * Math.PI * 32}`} strokeDashoffset={`${2 * Math.PI * 32 * (1 - calPct / 100)}`}
                  strokeLinecap="round" transform="rotate(-90 40 40)" style={{ transition: "stroke-dashoffset 0.5s ease" }} />
              </svg>
              <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                <span style={{ fontSize: 13, fontWeight: 500, color: calOver ? overTone : "#b4cd85" }}>{Math.round(calPct)}%</span>
              </div>
            </div>
            <div>
              <div style={{ fontSize: 36, fontWeight: 500, color: calOver ? overTone : "#b4cd85", lineHeight: 1 }}>{totals.calories}</div>
              <div style={{ fontSize: 11, color: "#8b8c7f", marginTop: 4 }}>of <span style={{ color: "#b5b5a8" }}>{targets.calories}</span> kcal target</div>
              <div style={{ fontSize: 13, color: calOver ? overTone : "#8fb3d4", marginTop: 6, fontWeight: 500 }}>
                {calOver ? (fuelMode ? `✓ target +${Math.abs(remaining.calories)}` : `▲ ${Math.abs(remaining.calories)} over`) : (fuelMode ? `▼ ${remaining.calories} to go` : `▼ ${remaining.calories} under`)}
              </div>
            </div>
          </div>
          <MacroRow label="Protein" eaten={totals.protein} target={targets.protein} color="#b4cd85" />
          <MacroRow label="Carbs" eaten={totals.carbs} target={targets.carbs} color="#8fb3d4" />
          <MacroRow label="Fat" eaten={totals.fat} target={targets.fat} color="#d4a985" />
          {(whoopData[selectedDate] || appleData[selectedDate]) && (() => {
            const w = whoopData[selectedDate];
            const a = appleData[selectedDate];
            const recoveryColor = w?.recovery >= 67 ? "#b4cd85" : w?.recovery >= 34 ? "#d4bd85" : "#d98b8b";
            const Stat = ({ value, label, color }) => (
              <div style={{ textAlign: "center", minWidth: 48 }}><div style={{ fontSize: 16, fontWeight: 500, color }}>{value}</div><div style={{ fontSize: 9, color: "#6d6e63", marginTop: 2 }}>{label}</div></div>
            );
            const Net = ({ burned }) => <Stat value={Math.abs(burned - totals.calories)} label={burned - totals.calories >= 0 ? "NET DEFICIT" : "NET OVER"} color={burned - totals.calories >= 0 ? "#b4cd85" : "#d98b8b"} />;
            const SourceTag = ({ children, color, note }) => (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <span style={{ fontSize: 9, letterSpacing: 2, color, border: `1px solid ${color}`, borderRadius: 4, padding: "2px 6px" }}>{children}</span>
                {note && <span style={{ fontSize: 9, color: "#6d6e63" }}>{note}</span>}
              </div>
            );
            const appleTime = a?.updated_at ? new Date(a.updated_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
            return (
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid #2a2d20" }}>
                {w && (
                  <div style={{ marginBottom: a ? 14 : 0 }}>
                    <SourceTag color="#b4cd85" note="finished days · drives deficit math">WHOOP</SourceTag>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      {w.recovery && <Stat value={`${w.recovery}%`} label="RECOVERY" color={recoveryColor} />}
                      {w.strain && <Stat value={w.strain} label="STRAIN" color="#8fb3d4" />}
                      {w.sleep && <Stat value={`${w.sleep}h`} label="SLEEP" color="#ecebe2" />}
                      {w.burned && <Stat value={w.burned} label="BURNED" color="#d4a985" />}
                      {w.burned && <Net burned={w.burned} />}
                    </div>
                  </div>
                )}
                {a && (
                  <div>
                    <SourceTag color="#8fb3d4" note={appleTime ? `as of ${appleTime}${selectedDate === today ? " · live today" : ""}` : null}>APPLE WATCH</SourceTag>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      {a.active_kcal != null && <Stat value={a.active_kcal} label="ACTIVE" color="#d4a985" />}
                      {a.resting_kcal != null && <Stat value={a.resting_kcal} label="RESTING" color="#ecebe2" />}
                      {a.steps != null && <Stat value={a.steps.toLocaleString()} label="STEPS" color="#8fb3d4" />}
                      {a.burned && <Stat value={a.burned} label="BURNED" color="#d4a985" />}
                      {a.burned && <Net burned={a.burned} />}
                    </div>
                    {w?.burned && a.burned && (
                      <div style={{ fontSize: 9, color: "#6d6e63", marginTop: 8 }}>
                        Apple reads {a.burned - w.burned >= 0 ? "+" : ""}{a.burned - w.burned} kcal ({Math.round(((a.burned - w.burned) / w.burned) * 100)}%) vs Whoop
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </div>
        {dayLooksUnderLogged && (
          <div style={{ background: "#26231a", border: "1px solid #d4bd85", borderRadius: 10, padding: "10px 14px", marginBottom: 12, fontSize: 12, color: "#cdb97e", lineHeight: 1.6 }}>
            ⚠ Only <b>{totals.calories} kcal</b> logged{selectedDate === today ? " today" : " this day"} — your typical day is ~{medianCal}. Did everything make it in? Oils, dressings, drinks, bites while cooking. A day that looks like a big deficit but isn't will quietly wreck your trend math.
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 8 }}>
          <div style={{ fontSize: 10, color: "#343729", letterSpacing: 1 }}>TARGETS: {targets.calories} · {targets.protein}P · {targets.carbs}C · {targets.fat}F</div>
          <div style={{ display: "flex", gap: 6 }}>
            {!viewing && me?.preferences?.has_whoop && whoopStatus && !whoopStatus.connected && (
              <button onClick={async () => {
                const r = await apiFetch(`${API}/api/whoop-mgmt?action=connect`);
                const data = await r.json();
                if (data.url) window.location.href = data.url;
                else alert(data.error || "Failed to start Whoop OAuth");
              }} style={{ background: "#262a1c", border: "1px solid #4a5138", color: "#c9dd9e", borderRadius: 6, padding: "4px 10px", fontFamily: "inherit", fontSize: 9, cursor: "pointer", letterSpacing: 1 }}>CONNECT WHOOP</button>
            )}
            {!viewing && me?.preferences?.has_whoop && whoopStatus && whoopStatus.connected && (
              <button onClick={async () => {
                const r = await apiFetch(`${API}/api/whoop-mgmt?action=sync&days=7`);
                const data = await r.json();
                alert(data.ok ? `Synced ${data.synced} day(s): ${data.dates.join(", ")}` : `Sync failed: ${data.error}`);
                if (data.ok) location.reload();
              }} title={whoopStatus.last_sync_at ? `Last sync: ${new Date(whoopStatus.last_sync_at).toLocaleString()} — ${whoopStatus.last_sync_status}` : "Never synced yet"}
                style={{ background: "none", border: "1px solid #343729", color: "#8b8c7f", borderRadius: 6, padding: "4px 10px", fontFamily: "inherit", fontSize: 9, cursor: "pointer", letterSpacing: 1 }}>SYNC WHOOP</button>
            )}
            {!viewing && me?.preferences?.burn_method && me.preferences.burn_method !== "none" && (
              <button onClick={() => openWhoopPrompt(selectedDate)} style={{ background: "none", border: "1px solid #343729", color: "#8b8c7f", borderRadius: 6, padding: "4px 10px", fontFamily: "inherit", fontSize: 9, cursor: "pointer", letterSpacing: 1 }}>+ MANUAL</button>
            )}
          </div>
        </div>

        {/* Add form */}
        {!viewing && (showForm ? (
          <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16, marginBottom: 16 }}>
            <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 2, marginBottom: 14 }}>ADD ENTRY</div>
            {favorites.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 6, letterSpacing: 1 }}>FAVORITES — TAP TO LOG</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {favorites.map(fav => (
                    <button key={fav.id} onClick={() => openFavoriteModal(fav)}
                      title={`${fav.calories} cal per ${fav.base_amount || 1}${fav.unit && fav.unit !== "serving" ? fav.unit : " serving"}`}
                      style={{ background: "#262a1c", border: "1px solid #4a5138", color: "#c9dd9e", borderRadius: 16, padding: "5px 10px", fontFamily: "inherit", fontSize: 11, cursor: "pointer" }}>
                      {fav.name} <span style={{ color: "#8fa06b", fontSize: 10 }}>· {fav.calories}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 4 }}>FOOD NAME</div>
              {/* Text box gets the full width; lookup buttons sit in a row below it. Suggestions drop below both so the buttons stay tappable. */}
              <div style={{ position: "relative" }}>
                  <input type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} onKeyDown={e => e.key === "Enter" && handleLookup()} placeholder="e.g. 6 oz salmon" style={inputStyle} autoComplete="off" />
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button onClick={handleLookup} disabled={lookingUp || !form.name} style={{ background: lookingUp ? "#343729" : "#262a1c", color: lookingUp ? "#8b8c7f" : "#b4cd85", border: "1px solid #c9dd9e", borderRadius: 6, flex: 1, padding: "11px 0", fontFamily: "inherit", fontSize: 13, cursor: lookingUp ? "default" : "pointer", whiteSpace: "nowrap" }}>
                  {lookingUp ? "..." : "AI"}
                </button>
                <label style={{ background: lookingUp ? "#343729" : "#262a1c", color: lookingUp ? "#8b8c7f" : "#b4cd85", border: "1px solid #c9dd9e", borderRadius: 6, flex: 1, justifyContent: "center", padding: "11px 0", fontFamily: "inherit", fontSize: 13, cursor: lookingUp ? "default" : "pointer", whiteSpace: "nowrap", display: "flex", alignItems: "center" }}>
                  📷
                  <input type="file" accept="image/*" capture="environment" onChange={handlePhotoUpload} disabled={lookingUp} style={{ display: "none" }} />
                </label>
                <label style={{ background: lookingUp ? "#343729" : "#262a1c", color: lookingUp ? "#8b8c7f" : "#b4cd85", border: "1px solid #c9dd9e", borderRadius: 6, flex: 1, justifyContent: "center", padding: "11px 0", fontFamily: "inherit", fontSize: 13, cursor: lookingUp ? "default" : "pointer", whiteSpace: "nowrap", display: "flex", alignItems: "center" }}>
                  🖼
                  <input type="file" accept="image/*" onChange={handlePhotoUpload} disabled={lookingUp} style={{ display: "none" }} />
                </label>
                <button type="button" onClick={() => setShowScanner(true)} disabled={lookingUp} aria-label="Scan barcode" title="Scan barcode" style={{ background: lookingUp ? "#343729" : "#262a1c", color: lookingUp ? "#8b8c7f" : "#b4cd85", border: "1px solid #c9dd9e", borderRadius: 6, flex: 1, justifyContent: "center", padding: "11px 0", fontFamily: "inherit", fontSize: 13, cursor: lookingUp ? "default" : "pointer", display: "flex", alignItems: "center" }}>
                  <svg width="18" height="14" viewBox="0 0 18 14" fill="currentColor" aria-hidden="true"><rect x="0" width="2" height="14" /><rect x="3.5" width="1" height="14" /><rect x="6" width="2.5" height="14" /><rect x="10" width="1" height="14" /><rect x="12.5" width="2" height="14" /><rect x="16" width="2" height="14" /></svg>
                </button>
              </div>
              {matchingFoods.length > 0 && form.name && !form.calories && (
                <div style={{ position: "absolute", top: "100%", left: 0, right: 0, background: "#1d1f16", border: "1px solid #343729", borderRadius: 6, marginTop: 2, zIndex: 50, boxShadow: "0 4px 12px rgba(0,0,0,0.45)" }}>
                  {matchingFoods.map((f, i) => (
                    <button key={f.id} type="button" onClick={() => setForm(prev => ({ ...prev, name: f.name, calories: String(f.calories), protein: String(f.protein), carbs: String(f.carbs), fat: String(f.fat) }))}
                      style={{ display: "block", width: "100%", textAlign: "left", background: "none", border: "none", borderTop: i === 0 ? "none" : "1px solid #2a2d20", padding: "8px 12px", fontFamily: "inherit", fontSize: 12, color: "#ecebe2", cursor: "pointer" }}>
                      <span style={{ fontWeight: 500 }}>{f.name}</span>
                      <span style={{ color: "#8b8c7f", fontSize: 11, marginLeft: 8 }}>{f.calories} cal · {f.protein}p / {f.carbs}c / {f.fat}f</span>
                    </button>
                  ))}
                </div>
              )}
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                {["homemade", "restaurant"].map(style => (
                  <button key={style} type="button" onClick={() => setPrepStyle(p => (p === style ? null : style))}
                    style={{ background: prepStyle === style ? "#262a1c" : "#1d1f16", border: prepStyle === style ? "1px solid #c9dd9e" : "1px solid #343729", color: prepStyle === style ? "#c9dd9e" : "#8b8c7f", borderRadius: 16, padding: "4px 10px", fontFamily: "inherit", fontSize: 10, letterSpacing: 1, cursor: "pointer" }}>
                    {style === "homemade" ? "🏠 HOMEMADE" : "🍴 RESTAURANT"}
                  </button>
                ))}
              </div>
              {!form.calories && <div style={{ fontSize: 10, color: "#6d6e63", marginTop: 4 }}>Type to autocomplete · AI for text lookup · 📷 snap a photo · 🖼 pick from library · ▮▯▮ scan a barcode</div>}
            </div>
            {[["Calories","calories","number"],["Protein (g)","protein","number"],["Carbs (g)","carbs","number"],["Fat (g)","fat","number"]].map(([label, key, type]) => (
              <div key={key} style={{ marginBottom: 10 }}>
                <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 4 }}>{label.toUpperCase()}</div>
                <input type={type} value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} style={inputStyle} />
              </div>
            ))}
            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
              <button onClick={handleAdd} disabled={!form.name || !form.calories} style={{ flex: 1, background: form.name && form.calories ? "#b4cd85" : "#343729", color: form.name && form.calories ? "#14150f" : "#8b8c7f", border: "none", borderRadius: 8, padding: "10px", fontFamily: "inherit", fontSize: 13, fontWeight: 500, cursor: "pointer" }}>ADD</button>
              <button onClick={() => { setShowForm(false); setForm({ name: "", calories: "", protein: "", carbs: "", fat: "" }); aiTraceRef.current = null; }} style={{ flex: 1, background: "#1d1f16", color: "#a3a396", border: "1px solid #343729", borderRadius: 8, padding: "10px", fontFamily: "inherit", fontSize: 13, cursor: "pointer" }}>CANCEL</button>
            </div>
          </div>
        ) : (
          <button onClick={() => setShowForm(true)} style={{ width: "100%", background: "none", border: "1px dashed #343729", color: "#6d6e63", borderRadius: 10, padding: "14px", fontFamily: "inherit", fontSize: 11, cursor: "pointer", letterSpacing: 2, marginBottom: 16 }}
            onMouseEnter={e => { e.target.style.borderColor = "#8b8c7f"; e.target.style.color = "#a3a396"; }}
            onMouseLeave={e => { e.target.style.borderColor = "#343729"; e.target.style.color = "#6d6e63"; }}>
            + ADD
          </button>
        ))}

        {/* Entries */}
        <div style={{ marginBottom: 16 }}>
          {todayEntries.length === 0 && <div style={{ textAlign: "center", color: "#6d6e63", padding: "32px 0", fontSize: 13 }}>No entries for this date</div>}
          {todayEntries.map(entry => (
            <div key={entry.id} style={{ background: "#191b12", border: `1px solid ${editingId === entry.id ? "#6d6e63" : "#2a2d20"}`, borderRadius: 10, padding: "14px 16px", marginBottom: 8 }}>
              {editingId === entry.id ? (
                <div>
                  <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 2, marginBottom: 10 }}>EDIT</div>
                  {[["Name","name","text"],["Calories","calories","number"],["Protein","protein","number"],["Carbs","carbs","number"],["Fat","fat","number"]].map(([label, key, type]) => (
                    <div key={key} style={{ marginBottom: 8 }}>
                      <div style={{ fontSize: 10, color: "#8b8c7f", marginBottom: 3 }}>{label.toUpperCase()}</div>
                      <input type={type} value={editForm[key]} onChange={e => setEditForm(f => ({ ...f, [key]: e.target.value }))} style={inputStyle} />
                    </div>
                  ))}
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button onClick={saveEdit} style={{ flex: 1, background: "#b4cd85", color: "#14150f", border: "none", borderRadius: 8, padding: "9px", fontFamily: "inherit", fontSize: 12, fontWeight: 500, cursor: "pointer" }}>SAVE</button>
                    <button onClick={() => setEditingId(null)} style={{ flex: 1, background: "#1d1f16", color: "#a3a396", border: "1px solid #343729", borderRadius: 8, padding: "9px", fontFamily: "inherit", fontSize: 12, cursor: "pointer" }}>CANCEL</button>
                    <button onClick={() => { handleDelete(entry.id); setEditingId(null); }} style={{ background: "#1d1f16", color: "#d98b8b", border: "1px solid #343729", borderRadius: 8, padding: "9px 12px", fontFamily: "inherit", fontSize: 12, cursor: "pointer" }}>DELETE</button>
                  </div>
                </div>
              ) : (
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ flex: 1, cursor: "pointer" }} onClick={() => startEdit(entry)}>
                    <div style={{ fontSize: 14, color: "#ecebe2", marginBottom: 4 }}>{entry.name}</div>
                    <div style={{ fontSize: 11 }}>
                      {entry.time && <span style={{ color: "#6d6e63", marginRight: 10 }}>{entry.time}</span>}
                      {entry.protein > 0 && <span style={{ color: "#b4cd85", marginRight: 8 }}>{entry.protein}g P</span>}
                      {entry.carbs > 0 && <span style={{ color: "#8fb3d4", marginRight: 8 }}>{entry.carbs}g C</span>}
                      {entry.fat > 0 && <span style={{ color: "#d4a985" }}>{entry.fat}g F</span>}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span style={{ fontSize: 16, color: "#b4cd85", fontWeight: 500 }}>{entry.calories}</span>
                    {!viewing && <button onClick={() => toggleFavorite(entry)} title={isFavorite(entry.name) ? "Remove from favorites" : "Save as favorite"}
                      style={{ background: "none", border: "none", cursor: "pointer", fontSize: 14, padding: 0, lineHeight: 1, color: isFavorite(entry.name) ? "#d4bd85" : "#6d6e63" }}>
                      {isFavorite(entry.name) ? "★" : "☆"}
                    </button>}
                    {!viewing && <button onClick={() => startEdit(entry)} style={{ background: "none", border: "none", color: "#6d6e63", cursor: "pointer", fontSize: 11, letterSpacing: 1 }}>EDIT</button>}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </>}

      {tab === "trends" && (
        <div>
          {trendData.length < 2 ? <div style={{ textAlign: "center", color: "#6d6e63", padding: "48px 0" }}>Need at least 2 days of data</div> : <>
            {/* Weekly deficit card — hidden in fuel mode (deficit is not the goal) */}
            {!fuelMode && (() => {
              const weekCalories = trendData.reduce((s, d) => s + d.calories, 0);
              const weekBurned = trendData.reduce((s, d) => s + (d.burned || targets.calories), 0);
              const weekDeficit = weekBurned - weekCalories;
              const estLbs = (weekDeficit / 3500).toFixed(2);
              const over = weekDeficit < 0;
              const usingActual = trendData.some(d => d.burned);
              return (
                <div style={{ background: "#1d1f16", border: `1px solid ${over ? "#4a2f2c" : "#39412c"}`, borderRadius: 12, padding: 16, marginBottom: 16 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
                    <div style={{ fontSize: 10, color: "#b5b5a8", letterSpacing: 2 }}>WEEKLY DEFICIT ({trendData.length} DAYS)</div>
                    <div style={{ fontSize: 9, color: usingActual ? "#b4cd85" : "#6d6e63" }}>{usingActual ? (trendData.some(d => d.burnSource === "apple") ? (trendData.some(d => d.burnSource === "whoop") ? "WHOOP + APPLE" : "APPLE HEALTH") : "WHOOP DATA") : "EST. TDEE"}</div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div>
                      <div style={{ fontSize: 32, fontWeight: 500, color: over ? "#d98b8b" : "#b4cd85", lineHeight: 1 }}>{Math.abs(weekDeficit).toLocaleString()}</div>
                      <div style={{ fontSize: 11, color: "#8b8c7f", marginTop: 4 }}>{over ? "cal surplus" : "cal deficit"}</div>
                    </div>
                    {/* The deficit-to-pounds estimate (estLbs) is still computed above but no longer shown. */}
                  </div>
                  <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid #343729", display: "flex", justifyContent: "space-between", fontSize: 11, color: "#8b8c7f" }}>
                    <span>Consumed: <span style={{ color: "#b5b5a8" }}>{weekCalories.toLocaleString()}</span></span>
                    <span>Burned: <span style={{ color: "#b5b5a8" }}>{weekBurned.toLocaleString()}</span></span>
                  </div>
                </div>
              );
            })()}

            {/* Calories vs Burned */}
            <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16, marginBottom: 16 }}>
              <div style={{ fontSize: 10, color: "#b4cd85", letterSpacing: 2, marginBottom: 16 }}>CALORIES VS BURNED</div>
              <ResponsiveContainer width="100%" height={160}>
                <BarChart data={trendData} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                  <XAxis dataKey="date" tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 8, fontFamily: "DM Mono", fontSize: 11 }} labelStyle={{ color: "#b5b5a8" }} formatter={(v, n) => [v, n === "calories" ? "Eaten" : "Burned"]} />
                  <Legend wrapperStyle={{ fontSize: 10, fontFamily: "DM Mono", paddingTop: 8 }} formatter={n => n === "calories" ? "Eaten" : "Burned"} />
                  <Bar dataKey="calories" fill="#b4cd85" radius={[3,3,0,0]} opacity={0.85} />
                  <Bar dataKey="burned" fill="#8fb3d4" radius={[3,3,0,0]} opacity={0.6} />
                </BarChart>
              </ResponsiveContainer>
            </div>

            {/* Daily deficit line */}
            <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16, marginBottom: 16 }}>
              <div style={{ fontSize: 10, color: "#b5b5a8", letterSpacing: 2, marginBottom: 4 }}>DAILY DEFICIT</div>
              <div style={{ fontSize: 10, color: "#6d6e63", marginBottom: 16 }}>+ = deficit · − = surplus · blue dot = measured burn</div>
              <ResponsiveContainer width="100%" height={130}>
                <LineChart data={trendData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                  <XAxis dataKey="date" tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 8, fontFamily: "DM Mono", fontSize: 11 }} labelStyle={{ color: "#b5b5a8" }} formatter={(v) => [`${v > 0 ? "-" : "+"}${Math.abs(v)} cal`, "Deficit"]} />
                  <Line type="monotone" dataKey="deficit" stroke="#b4cd85" strokeWidth={2}
                    dot={(props) => { const { cx, cy, payload } = props; return <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={4} fill={payload.burned ? "#8fb3d4" : "#b4cd85"} stroke="none" />; }} />
                </LineChart>
              </ResponsiveContainer>
            </div>

            {/* Macros */}
            <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16, marginBottom: 16 }}>
              <div style={{ fontSize: 10, color: "#b5b5a8", letterSpacing: 2, marginBottom: 16 }}>MACROS (g)</div>
              <ResponsiveContainer width="100%" height={160}>
                <LineChart data={trendData} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                  <XAxis dataKey="date" tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fill: "#8b8c7f", fontSize: 10, fontFamily: "DM Mono" }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 8, fontFamily: "DM Mono", fontSize: 11 }} labelStyle={{ color: "#b5b5a8" }} />
                  <Legend wrapperStyle={{ fontSize: 10, fontFamily: "DM Mono", paddingTop: 8 }} />
                  <Line type="monotone" dataKey="protein" stroke="#b4cd85" strokeWidth={2} dot={{ fill: "#b4cd85", r: 3 }} />
                  <Line type="monotone" dataKey="carbs" stroke="#8fb3d4" strokeWidth={2} dot={{ fill: "#8fb3d4", r: 3 }} />
                  <Line type="monotone" dataKey="fat" stroke="#d4a985" strokeWidth={2} dot={{ fill: "#d4a985", r: 3 }} />
                </LineChart>
              </ResponsiveContainer>
            </div>

            {/* Cumulative progress (all time) — hidden in fuel mode */}
            {!fuelMode && (() => {
              const surplus = cumDeficit < 0;
              return (
                <div style={{ background: "#1d1f16", border: `2px solid ${surplus ? "#4a2f2c" : "#39412c"}`, borderRadius: 12, padding: 16, marginBottom: 16 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
                    <div style={{ fontSize: 10, color: "#b5b5a8", letterSpacing: 2 }}>CUMULATIVE — ALL TIME ({allTimeData.length} DAYS)</div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div>
                      <div style={{ fontSize: 36, fontWeight: 500, color: surplus ? "#d98b8b" : "#b4cd85", lineHeight: 1 }}>{Math.abs(cumDeficit).toLocaleString()}</div>
                      <div style={{ fontSize: 11, color: "#8b8c7f", marginTop: 4 }}>total cal {surplus ? "surplus" : "deficit"}</div>
                    </div>
                    {/* Projected pounds (cumLbs) stay in the data but are no longer shown. */}
                  </div>
                </div>
              );
            })()}

            {/* Actual weight trend (replaces the projected cumulative-loss chart; cumulativeLbs is still in allTimeData) */}
            {!fuelMode && <WeightTrendCard bodyData={bodyData} />}

            {/* Daily summary */}
            <div style={{ background: "#1d1f16", border: "1px solid #343729", borderRadius: 12, padding: 16 }}>
              <div style={{ fontSize: 10, color: "#b5b5a8", letterSpacing: 2, marginBottom: 12 }}>DAILY SUMMARY</div>
              {[...trendData].reverse().map(d => {
                const over = d.deficit < 0;
                return (
                  <div key={d.date} style={{ padding: "10px 0", borderBottom: "1px solid #191b12" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                      <span style={{ fontSize: 12, color: "#b5b5a8" }}>{d.date}</span>
                      <div style={{ display: "flex", gap: 12 }}>
                        <span style={{ fontSize: 13, color: "#b4cd85", fontWeight: 500 }}>{d.calories} eaten</span>
                        {d.burned && <span style={{ fontSize: 13, color: "#8fb3d4", fontWeight: 500 }}>{d.burned} burned</span>}
                      </div>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      <div style={{ fontSize: 11 }}>
                        <span style={{ color: "#b4cd85", marginRight: 8 }}>{d.protein}g P</span>
                        <span style={{ color: "#8fb3d4", marginRight: 8 }}>{d.carbs}g C</span>
                        <span style={{ color: "#d4a985" }}>{d.fat}g F</span>
                      </div>
                      <span style={{ fontSize: 12, fontWeight: 500, color: over ? "#d98b8b" : "#b4cd85" }}>
                        {over ? `▲ ${Math.abs(d.deficit)} surplus` : `▼ ${d.deficit} deficit`}
                        {!d.burned && <span style={{ color: "#6d6e63", fontSize: 10 }}> est.</span>}
                      </span>
                    </div>
                    {(d.recovery || d.strain || d.sleep) && (
                      <div style={{ display: "flex", gap: 12, marginTop: 6, fontSize: 10 }}>
                        {d.recovery && <span style={{ color: d.recovery >= 67 ? "#b4cd85" : d.recovery >= 34 ? "#d4bd85" : "#d98b8b" }}>R:{d.recovery}%</span>}
                        {d.strain && <span style={{ color: "#d4a985" }}>S:{d.strain}</span>}
                        {d.sleep && <span style={{ color: "#8fb3d4" }}>💤{d.sleep}h</span>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>}
        </div>
      )}

      {tab === "insights" && (
        <InsightsTab
          bodyData={bodyData}
          allTimeData={allTimeData}
          entries={entries}
          me={profile}
          readOnly={viewing}
          onSaveGoals={async (prefs) => {
            const r = await apiFetch(`${API}/api/auth?action=preferences`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(prefs),
            });
            const d = await r.json().catch(() => ({}));
            if (d.ok) setMe(m => ({ ...m, preferences: d.preferences }));
            else alert(d.error || "Failed to save goals");
          }}
          whoopData={whoopData}
          targets={targets}
          onLogBody={logBody}
        />
      )}
    </div>
  );
}
