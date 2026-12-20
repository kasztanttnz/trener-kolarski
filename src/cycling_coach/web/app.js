"use strict";
const $ = (s) => document.querySelector(s);
let token = null;
let lastId = 0;
let pollTimer = null;
let busy = false;
let currentTab = "today";
const allMessages = [];

function storageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function storageSet(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }

// --- unreleased features: shown only with developer mode on (the server decides; cached so the theme applies at once) ---
let FEATURES = {};
try { FEATURES = JSON.parse(storageGet("features") || "{}"); } catch { FEATURES = {}; }
const feature = (k) => !!FEATURES[k];
// The dark looks share one structure: "glow" (glass, colour) and "lime" (black, one lime accent) on top of it.
const uiSp = () => feature("sp_ui");
const uiSoft = () => feature("soft_ui") || uiSp();
const uiSq = () => feature("sq_ui") || uiSoft();
const uiLime = () => feature("lime_ui") && !uiSq();
const uiGlow = () => feature("glow_ui") || feature("lime_ui") || uiSq();
async function loadFeatures() {
  try { FEATURES = await api("/api/features"); storageSet("features", JSON.stringify(FEATURES)); } catch { return; }
  applyTheme();
  const li = document.getElementById("li-theme");
  if (li) li.hidden = !feature("dark_mode");
  const lw = document.getElementById("li-wahoo");
  if (lw) lw.hidden = !feature("wahoo");
}

// --- appearance: light / dark / like the phone (per device) ---
const THEMES = { auto: "Jak w telefonie", light: "Jasny", dark: "Ciemny" };
function themePref() { return THEMES[storageGet("theme")] ? storageGet("theme") : "auto"; }
function applyTheme() {
  const root = document.documentElement;
  if (feature("dark_mode")) root.dataset.theme = themePref(); else delete root.dataset.theme;
  root.classList.toggle("center-popups", feature("center_popups"));
  root.classList.toggle("glow", uiGlow() && !uiSoft());
  root.classList.toggle("soft", uiSoft());
  root.classList.toggle("sp", uiSp());
  root.classList.toggle("lime", uiLime());
  root.classList.toggle("sq", uiSq());
  const dark = (uiGlow() && !uiSoft()) || root.dataset.theme === "dark" || (root.dataset.theme === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", uiSp() ? "#E6E6E4" : uiSoft() ? "#7E9A80" : uiSq() ? "#070606" : uiLime() ? "#0D0E10" : uiGlow() ? "#0A0C1B" : dark ? "#0E151C" : "#F5F7F9");
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", dark ? "dark" : "light");
  document.querySelectorAll("[data-theme-pick]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.themePick === themePref())));
  const st = document.getElementById("st-theme");
  if (st) st.textContent = THEMES[themePref()];
}
applyTheme();
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", applyTheme);
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-theme-pick]");
  if (b) { storageSet("theme", b.dataset.themePick); applyTheme(); }
});

let appVersion = "", newVersion = false;
// After an update the server reports a new version; reload when nothing is being typed or shown in a sheet.
function reloadIfUpdated() {
  if (!newVersion || $("#input")?.value.trim() || document.querySelector("dialog[open]") || document.activeElement?.matches("input, textarea")) return;
  location.reload();
}
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  const ver = res.headers.get("X-App-Version");
  if (ver) { if (!appVersion) appVersion = ver; else if (ver !== appVersion) newVersion = true; }
  if (res.status === 401 && !path.startsWith("/api/session")) { showLogin(); throw new Error("Zaloguj się ponownie."); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
  return res.json();
}

// --- tiny, safe Markdown renderer (escape first, then a few constructs) ---
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function inline(s) {
  return s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
          .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, "$1<em>$2</em>")
          .replace(/`([^`]+)`/g, "<code>$1</code>");
}
function md(text) {
  const lines = esc(text || "").split("\n");
  let html = "", list = null;
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    let m;
    if ((m = line.match(/^#{1,3}\s+(.*)/))) { close(); html += `<h3>${inline(m[1])}</h3>`; }
    else if ((m = line.match(/^\s*[-•*]\s+(.*)/))) { if (list !== "ul") { close(); html += "<ul>"; list = "ul"; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== "ol") { close(); html += "<ol>"; list = "ol"; } html += `<li>${inline(m[1])}</li>`; }
    else if (line.trim() === "") { close(); }
    else { close(); html += `<p>${inline(line)}</p>`; }
  }
  close();
  return html;
}

// --- "Jeśli…" notes in a workout description: a marked box each, folded to a teaser; ticked off ones shrink to a ✓ line
const COND_RE = /^(jeśli|jeżeli|gdy|gdyby|kiedy|w razie|przy\s|poniżej|powyżej|tylko\s|inaczej|zamiast)/i;
function splitConditions(text) {
  // Whole lines that start with a condition, and condition sentences inside later lines (the first line is the goal).
  const body = [], conds = [];
  (text || "").split("\n").forEach((raw, n) => {
    const bullet = raw.match(/^\s*[-•*]\s+/)?.[0] || "", line = raw.slice(bullet.length).trim();
    if (COND_RE.test(line)) { conds.push(line); return; }
    if (n === 0) { body.push(raw); return; }
    const sentences = line.split(/(?<=[^\s.]{4,}[.!?])\s+(?=\p{Lu})/u), keep = [];
    for (const t of sentences) (COND_RE.test(t) && !/^przy okazji/i.test(t) ? conds : keep).push(t);
    if (keep.length) body.push(bullet + keep.join(" "));
  });
  return { body: body.join("\n"), conds };
}
function condParts(c) {
  // Title = the "if" part; split at the strongest break first, and never after an abbreviation like "ok." or "st."
  const tries = [/:\s/g, /\s[-–]\s/g, /;\s/g, /(?<=\p{L}{4,}\)?)\.\s/gu, /,\s/g];
  const balanced = (t) => (t.match(/\(/g) || []).length === (t.match(/\)/g) || []).length;
  for (const re of tries) {
    for (const m of c.slice(0, 100).matchAll(re)) {
      const head = c.slice(0, m.index);
      if (m.index > 8 && balanced(head)) return [head, c.slice(m.index + m[0].length)];
    }
  }
  return [c, ""];
}
const condKey = (date, c) => { let h = 0; for (const ch of c) h = (h * 31 + ch.codePointAt(0)) | 0; return `${date}|${(h >>> 0).toString(36)}`; };
function condsMet() { try { return JSON.parse(storageGet("conds_met") || "{}"); } catch { return {}; } }
function condsHTML(date, conds) {
  if (!conds.length) return "";
  const met = condsMet();
  return `<div class="conds">${conds.map((c) => {
    const k = condKey(date, c), [title, rest] = condParts(c), m = !!met[k];
    return `<details class="cond${m ? " met" : ""}" data-cond="${esc(k)}"><summary>
        <span class="cond-mark" aria-hidden="true">${m ? "✓" : "?"}</span>
        <span class="cond-text"><b>${inline(esc(title))}</b>${rest ? `<span class="cond-teaser">${inline(esc(rest))}</span>` : ""}</span>
        <span class="chev" aria-hidden="true"></span></summary>
      <div class="cond-body">${rest ? `<p>${inline(esc(rest))}</p>` : ""}
        <button class="linkish cond-toggle" type="button">${m ? "Cofnij oznaczenie" : "Oznacz jako spełniony"}</button></div></details>`;
  }).join("")}</div>`;
}
// Description of a planned workout: plain prose, or (with the plan_conditions feature) prose plus the condition boxes.
function planDescHTML(p) {
  if (!feature("plan_conditions")) return `<div class="prose">${md(p.description)}</div>`;
  let { body, conds } = splitConditions(p.description);
  if (conds.length) body = body.replace(/^#{1,3}\s*Warunki:?\s*$/gim, "");
  return `${body.trim() ? `<div class="prose">${md(body)}</div>` : ""}${condsHTML(p.date, conds)}`;
}
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".cond-toggle");
  if (!btn) return;
  const box = btn.closest(".cond"), met = condsMet(), k = box.dataset.cond, on = !met[k];
  if (on) met[k] = 1; else delete met[k];
  storageSet("conds_met", JSON.stringify(met));
  box.classList.toggle("met", on);
  box.querySelector(".cond-mark").textContent = on ? "✓" : "?";
  btn.textContent = on ? "Cofnij oznaczenie" : "Oznacz jako spełniony";
  if (on) box.open = false;
});

// --- dates ---
const localISO = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function fmtTime(ts) {
  return new Date(ts).toLocaleString("pl-PL", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
function fmtDay(iso) {
  return new Date(iso + "T12:00:00").toLocaleDateString("pl-PL", { weekday: "long", day: "numeric", month: "long" });
}
function daysUntil(iso) {
  const ms = new Date(iso + "T12:00:00") - new Date(localISO() + "T12:00:00");
  const n = Math.round(ms / 86400000);
  return n === 0 ? "dziś" : n === 1 ? "jutro" : `za ${n} dni`;
}
function planBadges(p) {
  const d = p.details ? JSON.parse(p.details) : {};
  const b = [];
  if (d.indoor === false) b.push(["Na zewnątrz", ""]); else if (d.indoor) b.push(["Trenażer", ""]);
  if (d.planned_tss) b.push([`TSS ${d.planned_tss}`, ""]);
  if (p.garmin_workout_id) b.push(["Wgrano do Garmina", "ok"]);
  return b.length ? `<div class="badges">${b.map(([t, c]) => `<span class="badge ${c}">${c === "ok" ? CHECK : ""}${esc(t)}</span>`).join("")}</div>` : "";
}
// plan_v2: titles without the coach's bracketed asides ("30/30 2x6 (repeatability)" -> "30/30 2x6")
const cleanTitle = (t) => { if (!feature("plan_v2")) return t; const c = String(t || "").replace(/\s*\([^()]*\)/g, "").trim(); return c || t; };
const CHECK = '<svg viewBox="0 0 16 16" class="chk" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';

// --- workout profile: intervals drawn by power zone (Coggan zones, % of FTP) ---
const ZONES = [[55, "Z1", "Regeneracja", "#A7B1BC"], [75, "Z2", "Wytrzymałość", "#4C8DF6"], [90, "Z3", "Tempo", "#22A574"],
  [105, "Z4", "Próg", "#E2A400"], [120, "Z5", "VO2max", "#F2711C"], [150, "Z6", "Beztlenowa", "#DB3B33"], [999, "Z7", "Sprint", "#7D3FD3"]];
const zoneOf = (pct) => ZONES.find(([max]) => pct <= max);
const KIND = { warmup: "Rozgrzewka", cooldown: "Schłodzenie", recovery: "Odpoczynek", interval: "Interwał" };
const dur = (s) => s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60) ? Math.round((s % 3600) / 60) + " min" : ""}` : s >= 60 ? `${Math.round(s / 60 * 10) / 10} min`.replace(".", ",") : `${s} s`;

function stepWatts(st, ftp) {
  let lo = st.low_w, hi = st.high_w;
  if (lo == null && st.low_pct != null && ftp) { lo = Math.round(ftp * st.low_pct / 100); hi = Math.round(ftp * st.high_pct / 100); }
  return lo != null ? [lo, hi ?? lo] : null;
}
function flatten(steps, ftp) {
  const out = [];
  for (const st of steps || []) {
    if (st.kind === "repeat") for (let i = 0; i < (st.times || 1); i++) out.push(...flatten(st.steps, ftp));
    else out.push({ ...st, w: stepWatts(st, ftp), s: Number(st.duration_s) || 0 });
  }
  return out;
}

// Faint power-zone bands behind a chart, with Z1..Z7 labels on the right edge.
const ZONE_EDGES = [0, 55, 75, 90, 105, 120, 150, 1000];
function zoneBackdrop(plotW, W, top, base, ftp, maxW) {
  const y = (w) => base - (w / maxW) * (base - top);
  let out = "";
  for (let i = 0; i < 7; i++) {
    const lo = ftp * ZONE_EDGES[i] / 100, hi = Math.min(maxW, ftp * ZONE_EDGES[i + 1] / 100);
    if (lo >= maxW) break;
    const y1 = y(hi), y2 = y(lo), [, z, name, c] = ZONES[i];
    out += `<rect x="0" y="${y1.toFixed(1)}" width="${plotW}" height="${(y2 - y1).toFixed(1)}" fill="${c}" opacity="${i % 2 ? .10 : .06}"/>`;
    if (i) out += `<line x1="0" x2="${plotW}" y1="${y2.toFixed(1)}" y2="${y2.toFixed(1)}" class="zline"/>`;
    if (y2 - y1 >= 11) out += `<g data-tip="${z} ${name}: ${Math.round(lo)}–${i === 6 ? "…" : Math.round(ftp * ZONE_EDGES[i + 1] / 100)} W"><rect x="${plotW + 3}" y="${((y1 + y2) / 2 - 5).toFixed(1)}" width="3" height="10" rx="1.5" fill="${c}"/>
      <text x="${plotW + 9}" y="${((y1 + y2) / 2 + 4).toFixed(1)}" class="zlabel">${z}</text></g>`;
  }
  return out;
}

function workoutTotal(p) {
  const d = p.details ? JSON.parse(p.details) : {};
  return flatten(d.steps, d.ftp || p.ftp).reduce((a, x) => a + x.s, 0);
}

// Each flat segment remembers which step of the list it came from (top index, and child index inside a repeat).
function flattenTagged(steps, ftp) {
  const out = [], seg = (st, top, child) => ({ ...st, w: stepWatts(st, ftp), s: Number(st.duration_s) || 0, top, child });
  (steps || []).forEach((st, i) => {
    if (st.kind !== "repeat") { out.push(seg(st, i, null)); return; }
    for (let r = 0; r < (st.times || 1); r++) (st.steps || []).forEach((c, j) =>
      c.kind === "repeat" ? flatten([c], ftp).forEach((x) => out.push({ ...x, top: i, child: j })) : out.push(seg(c, i, j)));
  });
  return out;
}
const mmss = (s) => { const m = Math.floor(s / 60), r = Math.round(s % 60); return r ? `${m}′${String(r).padStart(2, "0")}″` : `${m}′`; };

// sel = {top, child}: zoom the chart to that step (plan_v2) - the step in full colour, its neighbours faded.
function workoutViz(p, part = "all", sel = null) {
  const d = p.details ? JSON.parse(p.details) : {};
  const ftp = d.ftp || p.ftp;
  const segs = flattenTagged(d.steps, ftp).filter((x) => x.s > 0);
  if (!segs.length || !ftp) return "";
  const total = segs.reduce((a, x) => a + x.s, 0);
  const W = 320, PW = 296, H = 142, top = 6, base = 138;
  const maxW = Math.max(ftp * 1.3, ...segs.map((x) => (x.w ? x.w[1] * 1.05 : 0)));
  const y = (w) => base - (w / maxW) * (base - top);
  { let t0 = 0; for (const x of segs) { x.t0 = t0; t0 += x.s; } }
  const isSel = (x) => sel && x.top === sel.top && (sel.child == null || x.child === sel.child);
  let from = 0, to = total;
  if (sel && segs.some(isSel)) {
    // a step inside a repeat: its first round (the others stay visible, faded, around it); the "4×" head: the whole block
    const picked = segs.filter(isSel), lastP = sel.child != null ? picked[0] : picked[picked.length - 1];
    const a = picked[0].t0, b = lastP.t0 + lastP.s;
    const pad = Math.max(sel.child != null ? 60 : 20, (b - a) * 0.35);
    from = Math.max(0, a - pad); to = Math.min(total, b + pad);
  } else sel = null;
  const X = (t) => (t - from) / (to - from) * PW;
  const shown = segs.filter((x) => x.t0 + x.s > from && x.t0 < to);
  const bars = shown.map((x) => {
    const x0 = Math.max(0, X(x.t0)), w = Math.max(1, Math.min(PW, X(x.t0 + x.s)) - x0 - (shown.length > 40 ? 0.5 : 1));
    const hiW = x.w ? x.w[1] : ftp * 0.5, pct = Math.round((x.w ? (x.w[0] + x.w[1]) / 2 : ftp * 0.5) / ftp * 100);
    const z = zoneOf(pct);
    const tipText = `${KIND[x.kind] || "Krok"} ${dur(x.s)}${x.w ? `: ${x.w[0]}–${x.w[1]} W (${Math.round(x.w[0] / ftp * 100)}–${Math.round(x.w[1] / ftp * 100)}% FTP)` : ""}${x.cadence_low ? `, kadencja ${x.cadence_low}–${x.cadence_high}` : ""}`;
    return `<path d="M${x0.toFixed(1)},${base} V${(y(hiW) + 2).toFixed(1)} q0,-2 2,-2 h${Math.max(0, w - 4).toFixed(1)} q2,0 2,2 V${base} z" fill="${z[3]}"${sel && !isSel(x) ? ' opacity=".28"' : ""} data-tip="${esc(tipText)}"/>`;
  }).join("");
  // time in zones, for the legend
  const inZone = {};
  for (const x of segs) { const pct = x.w ? (x.w[0] + x.w[1]) / 2 / ftp * 100 : 50; const z = zoneOf(pct)[1]; inZone[z] = (inZone[z] || 0) + x.s; }
  const legend = ZONES.filter(([, z]) => inZone[z]).map(([, z, name, c]) => `<li><i style="background:${c}"></i>${z} ${name}<b>${dur(inZone[z])}</b></li>`).join("");
  const chart = `<svg class="chart${sel ? " zoomed" : ""}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${sel ? `Przybliżony fragment ${mmss(from)}–${mmss(to)}` : `Profil treningu, ${dur(total)}`}">
      ${zoneBackdrop(PW, W, top, base, ftp, maxW)}${bars}
      <line x1="0" x2="${PW}" y1="${y(ftp)}" y2="${y(ftp)}" class="ref"/>
      <text x="2" y="${y(ftp) - 3}" class="ref-label">FTP ${Math.round(ftp)} W</text>
      <line x1="0" x2="${PW}" y1="${base}" y2="${base}" class="baseline"/>
      ${sel ? `<text x="3" y="${base - 4}" class="zoom-t">${mmss(from)}</text><text x="${PW - 3}" y="${base - 4}" text-anchor="end" class="zoom-t">${mmss(to)}</text>` : ""}
    </svg>`;
  const details = `<ul class="legend zones">${legend}</ul>${stepsList(d.steps, ftp)}`;
  if (part === "chart") return `<div class="wviz">${chart}</div>`;
  if (part === "details") return details;
  return `<div class="wviz">${chart}${details}</div>`;
}

// --- a finished ride: 30 s power over time, coloured by zone, on the same zone bands ---
function rideChartHTML(r) {
  if (!r.points?.length) return `<p class="muted small">${esc(r.note || "Brak danych mocy.")}</p>`;
  const ftp = r.ftp || 250, W = 320, PW = 296, H = 142, top = 6, base = 138;
  const maxW = Math.max(ftp * 1.3, ...r.points) * 1.05;
  const y = (w) => base - (w / maxW) * (base - top);
  const bw = PW / r.points.length;
  const bars = r.points.map((w, i) => {
    const z = zoneOf(w / ftp * 100), t = i * r.step_s;
    return `<rect x="${(i * bw).toFixed(2)}" y="${y(w).toFixed(1)}" width="${(bw + 0.3).toFixed(2)}" height="${(base - y(w)).toFixed(1)}" fill="${z[3]}" data-tip="${Math.floor(t / 60)}′: ${w} W (${Math.round(w / ftp * 100)}% FTP, ${z[1]})"/>`;
  }).join("");
  const legend = r.zones_s.map((s, i) => s >= 30 ? `<li><i style="background:${ZONES[i][3]}"></i>${ZONES[i][1]} ${ZONES[i][2]}<b>${dur(Math.round(s / 60) * 60)}</b></li>` : "").join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Moc w trakcie jazdy">
      ${zoneBackdrop(PW, W, top, base, ftp, maxW)}${bars}
      <line x1="0" x2="${PW}" y1="${y(ftp)}" y2="${y(ftp)}" class="ref"/>
      <text x="2" y="${y(ftp) - 3}" class="ref-label">FTP ${Math.round(ftp)} W</text>
      <line x1="0" x2="${PW}" y1="${base}" y2="${base}" class="baseline"/></svg>
    <ul class="legend zones">${legend}</ul>`;
}

const rideCache = new Map();
async function loadRideCharts(root) {
  for (const el of root.querySelectorAll("[data-ride]:not([data-loaded])")) {
    el.dataset.loaded = "1";
    const [src, id] = el.dataset.ride.split(":");
    try {
      if (!rideCache.has(el.dataset.ride)) rideCache.set(el.dataset.ride, await api(`/api/ride/${src}/${id}`));
      el.innerHTML = el.dataset.mode === "hr" ? hrChartHTML(rideCache.get(el.dataset.ride)) : rideChartHTML(rideCache.get(el.dataset.ride));
    } catch (e) { el.innerHTML = `<p class="muted small">Nie udało się wczytać wykresu: ${esc(e.message)}</p>`; }
  }
}

function stepsList(steps, ftp) {
  const line = (st) => {
    const w = stepWatts(st, ftp), z = w ? zoneOf((w[0] + w[1]) / 2 / ftp * 100) : null;
    return `<span class="sw" style="background:${z ? z[3] : "#A7B1BC"}"></span><span class="sd">${dur(Number(st.duration_s) || 0)}</span>
      <span class="st">${w ? `${w[0]}–${w[1]} W` : KIND[st.kind] || ""}${st.cadence_low ? ` <em>${st.cadence_low}–${st.cadence_high} rpm</em>` : ""}</span>
      <span class="sk">${esc(KIND[st.kind] || "")}${st.note && cleanTitle(st.note) ? ` · ${esc(cleanTitle(st.note))}` : ""}</span>`;
  };
  return `<ol class="steps-list">${(steps || []).map((st, i) => st.kind === "repeat"
    ? `<li class="rep"><div class="rep-head" data-step="${i}">${st.times}×</div><ol>${(st.steps || []).map((c, j) => `<li data-step="${i}.${j}">${line(c)}</li>`).join("")}</ol></li>`
    : `<li data-step="${i}">${line(st)}</li>`).join("")}</ol>`;
}

// --- messages: chat (everything except notes) and notes (note + coach answer underneath) ---
function whoLabel(m) {
  if (m.role === "user") return [m.kind === "note" ? "Twoja notatka" : "Ty", ""];
  return ["Trener", { morning: "Raport poranny", activity: "Analiza jazdy", note: "Odpowiedź" }[m.kind] || ""];
}
function fmtClock(ts) {
  const d = new Date(ts), today = localISO() === localISO(d);
  return today ? d.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" }) : fmtTime(ts);
}
function msgHTML(m, extraClass = "") {
  const [name, tag] = whoLabel(m);
  const pics = (m.images || []).length
    ? `<div class="pics">${m.images.map((n) => `<img data-upload="${esc(n)}" alt="Zdjęcie" class="pic">`).join("")}</div>` : "";
  return `<div class="msg ${m.role} kind-${m.kind} ${extraClass}">
    <div class="who"><span class="name">${name}</span>${tag ? `<span class="tag">${tag}</span>` : ""}<time>${esc(fmtClock(m.ts))}</time></div>
    <div class="bubble">${pics}${md(m.content)}</div></div>`;
}

// Photos need the auth header, so they are fetched as blobs instead of plain <img src>.
const blobUrls = new Map();
async function loadPics(root) {
  for (const img of root.querySelectorAll("img[data-upload]:not([src])")) {
    const name = img.dataset.upload;
    try {
      if (!blobUrls.has(name)) {
        const res = await fetch(`/api/uploads/${encodeURIComponent(name)}`, { credentials: "same-origin", headers: token ? { Authorization: `Bearer ${token}` } : {} });
        if (!res.ok) throw new Error(res.status);
        blobUrls.set(name, URL.createObjectURL(await res.blob()));
      }
      img.src = blobUrls.get(name);
      img.addEventListener("load", () => { if (currentTab === "chat" && img.closest("#messages")) scrollBottomIfNear(); }, { once: true });
    } catch { img.alt = "Nie udało się wczytać zdjęcia"; img.src = "data:,"; }
  }
}
document.addEventListener("click", (e) => { if (e.target.matches("img.pic")) e.target.classList.toggle("full"); });

function appendChat(m) {
  $("#messages").insertAdjacentHTML("beforeend", msgHTML(m));
  loadPics($("#messages").lastElementChild);
}

function renderNotes() {
  const threads = [];
  for (const m of allMessages.filter((x) => x.kind === "note")) {
    if (m.role === "user") threads.push({ note: m, replies: [] });
    else if (threads.length) threads[threads.length - 1].replies.push(m);
  }
  const box = $("#notes");
  if (!threads.length) { box.innerHTML = '<p class="muted">Napisz pierwszą notatkę na dole ekranu, np. „W czerwcu chcę pojechać maraton 150 km, a w sierpniu kryterium”.</p>'; return; }
  box.innerHTML = threads.reverse().map((t) => `<article class="note-thread">${msgHTML(t.note, "note-q")}${
    t.replies.length ? t.replies.map((r) => msgHTML(r, "note-a")).join("") : '<p class="muted note-wait">Trener jeszcze nie odpowiedział.</p>'
  }</article>`).join("");
}

function fmtNum(v) { return v === null || v === undefined ? "?" : Number.isInteger(v) ? String(v) : v.toFixed(1); }
function goalsHTML(goals) {
  if (!goals.length) return '<p class="muted">Napisz w notatce, co chcesz osiągnąć i do kiedy, albo poproś trenera o propozycję celu.</p>';
  return `<ul class="list goals">${goals.map((g) => {
    const base = g.baseline ?? g.current, cur = g.current ?? g.baseline;
    let pct = null;
    if (base !== null && cur !== null && g.target !== base) pct = Math.max(0, Math.min(1, (cur - base) / (g.target - base)));
    return `<li>
      <div class="t">${esc(g.name)}: ${fmtNum(base)} → ${fmtNum(g.target)} ${esc(g.unit)}</div>
      <div class="meta"><span>Teraz ${fmtNum(cur)} ${esc(g.unit)}</span><span>do ${esc(fmtDay(g.target_date).replace(/^\S+ /, ""))}, ${daysUntil(g.target_date)}</span></div>
      ${pct !== null ? `<div class="bar" role="progressbar" aria-valuenow="${Math.round(pct * 100)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${Math.round(pct * 100)}%"></span></div><div class="bar-label">${Math.round(pct * 100)}% drogi</div>` : ""}
    </li>`;
  }).join("")}</ul>`;
}

async function loadGoals() {
  $("#goals").innerHTML = goalsHTML(await api("/api/goals"));
}

async function loadEvents() {
  const events = await api("/api/events");
  $("#events").innerHTML = events.length
    ? eventsHTML(events, true)
    : '<p class="muted">Napisz w notatce, jakie starty planujesz w sezonie. Trener zapisze je tutaj.</p>';
}

function eventsHTML(events, withNotes = false) {
  return `<ul class="list events">${events.map((e) => `<li>
      <div class="t">${esc(e.name)}<span class="prio ${esc(e.priority)}" title="Priorytet ${esc(e.priority)}">${esc(e.priority)}</span></div>
      <div class="meta"><span>${esc(fmtDay(e.date))}</span><span>${daysUntil(e.date)}</span></div>
      ${withNotes && e.notes ? `<div class="event-notes">${esc(e.notes)}</div>` : ""}</li>`).join("")}</ul>`;
}

// Don't yank the chat to the bottom while the user is scrolling through it.
let touching = false;
document.addEventListener("touchstart", () => { touching = true; }, { passive: true });
document.addEventListener("touchend", () => { touching = false; }, { passive: true });
document.addEventListener("touchcancel", () => { touching = false; }, { passive: true });
const userScrolling = () => touching;
function scrollBottom(force = false) { if (!force && userScrolling()) return; const t = $("#tab-chat"); t.scrollTop = t.scrollHeight; }
function scrollBottomIfNear() { const t = $("#tab-chat"); if (t.scrollHeight - t.scrollTop - t.clientHeight < 400) scrollBottom(); }

async function refresh() {
  try {
    const wasBusy = busy;
    const data = await api(`/api/messages?after=${lastId}`);
    const chatEl = $("#tab-chat");
    const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 120;
    let notesChanged = false, chatChanged = false;
    for (const m of data.messages) {
      allMessages.push(m); lastId = Math.max(lastId, m.id);
      if (m.kind === "note") notesChanged = true; else { appendChat(m); chatChanged = true; }
    }
    if (notesChanged) renderNotes();
    if (chatChanged && (nearBottom || data.messages.some((m) => m.role === "user"))) scrollBottom();
    busy = data.busy;
    $("#typing").hidden = !busy || !["chat", "notes"].includes(currentTab);
    if (wasBusy && !busy) {  // the coach finished: refresh screens that may have changed
      if (currentTab === "today") loadToday();
      if (currentTab === "notes") { loadEvents(); loadGoals(); }
      if (currentTab === "plan") loadPlans();
    }
  } catch (e) { console.warn(e); }
  loadBadges();
  reloadIfUpdated();
  schedule();
}

// --- unread dots on the tab bar (and the app icon) ---
function paintBadges(unread) {
  let count = 0;
  document.querySelectorAll("nav.tabbar button").forEach((b) => {
    const on = !!unread[b.dataset.tab];
    b.querySelector(".dot").hidden = !on;
    b.classList.toggle("unread", on);
    b.setAttribute("aria-label", b.querySelector("span").textContent + (on ? ", nowe" : ""));
    if (on) count++;
  });
  try { if (navigator.setAppBadge) count ? navigator.setAppBadge(count) : navigator.clearAppBadge(); } catch (e) { /* not supported */ }
}

async function loadBadges() {
  try {
    let unread = await api("/api/badges");
    if (unread[currentTab] && !document.hidden) unread = await api(`/api/badges/${currentTab}/seen`, { method: "POST" });
    paintBadges(unread);
  } catch (e) { console.warn(e); }
}

async function markSeen(tab) {
  try { paintBadges(await api(`/api/badges/${tab}/seen`, { method: "POST" })); } catch (e) { console.warn(e); }
}

function schedule() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(refresh, document.hidden ? 60000 : busy ? 3000 : 15000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { refresh(); if (currentTab === "today") loadToday(); } });

// --- Today screen ---
const STATUS = {
  zielone: ["green", "Zielone", "Trenuj zgodnie z planem"],
  "żółte": ["amber", "Żółte", "Trenuj ostrożnie, plan zmieniony"],
  czerwone: ["red", "Czerwone", "Odpoczynek albo bardzo lekko"],
};

function ringHTML(score, tone) {
  const r = 56, c = 2 * Math.PI * r, p = Math.max(0, Math.min(1, (score || 0) / 10));
  return `<div class="ring tone-${tone}" role="img" aria-label="Gotowość ${score || "brak"} na 10">
    <svg viewBox="0 0 132 132"><circle class="track" cx="66" cy="66" r="${r}" fill="none" stroke-width="11"/>
    <circle class="value" cx="66" cy="66" r="${r}" fill="none" stroke-width="11" stroke-dasharray="${c}" stroke-dashoffset="${c}" data-offset="${c * (1 - p)}"/></svg>
    <div class="ring-num"><b>${score || "–"}</b><span>na 10</span></div></div>`;
}

let todayData = null;

// --- Green-cards look (sq_ui): Today's top as large rounded cards, one of them green ---
const SQ_TONE = { green: "good", amber: "mid", red: "bad" };
function sqStat(v, unit, label, pct, tone) {
  return `<div class="sq-stat"><p><b class="t-${tone}" data-count="${v}">${v}</b><small>${unit}</small></p><span>${label}</span>
    <div class="mbar" aria-hidden="true"><i class="t-${tone}" style="--x:0%" data-x="${Math.max(4, Math.min(96, pct)).toFixed(0)}%"></i></div></div>`;
}
const CAP_ARROW = `<span class="cap" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="M4 10h11M11 5.5L15.5 10 11 14.5"/></svg></span>`;
const CAP_DOTS = `<span class="cap cap-dots" aria-hidden="true"><svg viewBox="0 0 20 20"><circle cx="10" cy="4.5" r="1.4"/><circle cx="10" cy="10" r="1.4"/><circle cx="10" cy="15.5" r="1.4"/></svg></span>`;
const CAP = { toString: () => (uiSoft() ? CAP_DOTS : CAP_ARROW) };
function sqTop(t) {
  const s = t.summary || {}, h = t.sync?.health || {}, hist = t.history || [];
  const garmin = h.readiness_score != null, v = garmin ? h.readiness_score : (s.readiness_score || 0), max = garmin ? 100 : 10;
  const stat = (val, unit, label, tone) => `<div class="sq-stat"><p><b class="t-${tone}" data-count="${val}">${val}</b><small>${unit}</small></p><span>${label}</span></div>`;
  const stats = [];
  if (h.sleep_score != null) stats.push(stat(h.sleep_score, "%", "Sen", h.sleep_score >= 80 ? "good" : h.sleep_score >= 60 ? "mid" : "bad"));
  const hv = metricState("hrv", h, hist);
  if (hv) stats.push(stat(hv.v, "ms", "HRV", SQ_TONE[hv.tone]));
  if (h.stress_avg != null) stats.push(stat(h.stress_avg, "", "Stres", h.stress_avg <= 25 ? "good" : h.stress_avg <= 50 ? "mid" : "bad"));
  const R = 58, len = 2 * Math.PI * R, p = Math.max(0.01, Math.min(1, v / max));
  if (uiSp()) return spTop(t);
  if (uiSoft()) return softTop(t, { v, max, garmin, stats, h, hist });
  let html = `<button class="sq-card sq-hero" ${garmin ? 'data-info="ready"' : "data-hero-info"} aria-label="Gotowość ${v} na ${max}. Szczegóły">
    <div class="sq-head"><div><h2>Gotowość</h2><p>${garmin ? "Garmin" : "ocena trenera"}</p></div>${CAP}</div>
    <div class="sq-ready">
      <div class="sq-ring"><svg viewBox="0 0 140 140" aria-hidden="true"><defs><linearGradient id="sqrg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#F59A5A"/><stop offset="1" stop-color="#E25A4B"/></linearGradient></defs>
        <circle class="sq-ring-track" cx="70" cy="70" r="${R}"/>
        <circle class="sq-ring-val" cx="70" cy="70" r="${R}" stroke-dasharray="${len.toFixed(1)}" stroke-dashoffset="${len.toFixed(1)}" data-off="${(len * (1 - p)).toFixed(1)}"/></svg>
        <div class="sq-ring-num"><b data-count="${v}">${v}</b><small>/${max}</small></div></div>
      ${stats.length ? `<div class="sq-stats sq-stats-v">${stats.join("")}</div>` : ""}
    </div></button>`;
  const r = recoveryLeft(h), cards = [];
  if (h.body_battery != null) {
    const used = (h.body_battery_high || h.body_battery) - h.body_battery;
    cards.push(`<button class="sq-card sq-mini sq-green" data-info="battery" aria-label="Body Battery ${h.body_battery}. Szczegóły">
      <h2>Body Battery</h2><p>zapas energii</p>
      <div class="sq-num"><b data-count="${h.body_battery}">${h.body_battery}</b><small>%</small>${used > 0 ? `<em>−${used} <small>od rana</small></em>` : ""}</div></button>`);
  }
  if (r) {
    const hrs = Math.ceil(r.left / 60), done = new Date(Date.now() + r.left * 60000);
    const when = r.left ? done.toLocaleString("pl-PL", localISO(done) === localISO() ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
    cards.push(`<button class="sq-card sq-mini" data-recovery-info aria-label="Czas regeneracji ${hrs} godzin${when ? `, do ${when}` : ""}. Szczegóły">
      <h2>Regeneracja</h2><p>do pełnej formy</p>
      <div class="sq-num"><b data-count="${r.left ? hrs : 0}">${r.left ? hrs : 0}</b><small>h</small></div>
      <p class="sq-when">${r.left ? `pełna regeneracja<br><b>${esc(when)}</b>` : "<b>zregenerowany</b>"}</p></button>`);
  }
  if (cards.length) html += `<div class="sq-pair">${cards.join("")}</div>`;
  if (feature("plan_v2")) html += `<button class="sq-card sq-week" data-go-plan aria-label="Ten tydzień: przejdź do planu" hidden>
      <div class="sq-head"><div><h2>Ten tydzień</h2><p>obciążenie treningowe</p></div>${CAP}</div><div class="sq-week-body"></div></button>`;
  return html;
}
// --- dotted look (sp_ui) ---------------------------------------------------------------------------------------------
// Numbers drawn as dots: one single-stroke path per digit, stroked with round dots (dash 0, gap 5 px).
const DOT_DIGIT = {
  "0": "M15,2 C25,2 28,12 28,24 C28,36 25,46 15,46 C5,46 2,36 2,24 C2,12 5,2 15,2 Z",
  "1": "M6,10 L16,2 L16,46",
  "2": "M3,12 C3,5 9,2 15,2 C22,2 27,6 27,13 C27,22 18,29 3,46 L28,46",
  "3": "M4,6 C7,3 11,2 15,2 C22,2 26,6 26,12 C26,19 21,23 13,23 C22,23 28,27 28,34 C28,42 22,46 15,46 C10,46 5,44 2,40",
  "4": "M21,46 L21,2 L2,32 L29,32",
  "5": "M26,2 L7,2 L4,21 C7,19 11,18 15,18 C23,18 28,24 28,31 C28,40 22,46 14,46 C9,46 5,44 2,41",
  "6": "M25,5 C22,3 19,2 16,2 C7,2 3,12 3,26 C3,39 8,46 16,46 C23,46 28,41 28,33 C28,25 23,20 16,20 C9,20 4,25 3,30",
  "7": "M2,2 L28,2 L11,46",
  "8": "M15,23 C8,23 4,19 4,12.5 C4,6 9,2 15,2 C21,2 26,6 26,12.5 C26,19 22,23 15,23 C7,23 2,28 2,34.5 C2,41 8,46 15,46 C22,46 28,41 28,34.5 C28,28 23,23 15,23 Z",
  "9": "M27,18 C26,23 21,28 14,28 C7,28 2,23 2,15 C2,7 8,2 15,2 C23,2 27,9 27,22 C27,36 23,46 14,46 C11,46 8,45 5,43",
  ",": "M7,40 L4,50", "-": "M4,26 L20,26", ":": "M8,16 L8,17 M8,34 L8,35",
};
const DOT_ADV = { "1": 24, ",": 13, "-": 26, ":": 14, " ": 12 };
function dotNum(v, cls = "") {
  const s = num(v);
  let x = 0;
  const paths = [];
  for (const ch of s) { if (DOT_DIGIT[ch]) paths.push(`<path d="${DOT_DIGIT[ch]}" transform="translate(${x} 0)"/>`); x += DOT_ADV[ch] ?? 34; }
  return `<svg class="dn ${cls}" viewBox="-3 -3 ${x + 2} 56" aria-hidden="true">${paths.join("")}</svg><span class="sr-only">${esc(s)}</span>`;
}
// fine grain laid over the gradient cards
const GRAIN = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .55 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")`;
const SP_ICON = {
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
  moon: '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/>',
  pulse: '<path d="M3 12h4l2-5 4 10 2-5h6"/>',
  battery: '<rect x="3" y="7" width="16" height="10" rx="3"/><path d="M21 10.5v3"/>',
  gauge: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/>',
  wave: '<path d="M3 15c3 0 3-6 6-6s3 6 6 6 3-6 6-6"/>',
  flame: '<path d="M12 21c-4 0-6-3-6-6 0-4 4-6 4-11 3 2 8 6 8 11 0 3-2 6-6 6z"/>',
  bolt: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/>',
  trend: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  down: '<path d="M3 7l6 6 4-4 8 8"/><path d="M15 17h6v-6"/>',
};
const spIcon = (k) => `<svg class="sp-ico" viewBox="0 0 24 24" aria-hidden="true">${SP_ICON[k] || ""}</svg>`;
// small graphics for the metric cards
function spRuler(p, n = 24) {
  const k = Math.round(Math.max(0, Math.min(1, p)) * (n - 1));
  return `<svg class="sp-ruler" viewBox="0 0 ${n * 8} 40" aria-hidden="true">${Array.from({ length: n }, (_, i) =>
    `<line x1="${i * 8 + 4}" x2="${i * 8 + 4}" y1="${i === k ? 4 : 14 + (i % 2) * 6}" y2="38" class="${i === k ? "on" : ""}"/>`).join("")}</svg>`;
}
function spWave(p) {
  const x = 10 + Math.max(0, Math.min(1, p)) * 180, y = 22 + 12 * Math.sin((x - 10) / 180 * Math.PI * 2);
  return `<svg class="sp-wave" viewBox="0 0 200 44" aria-hidden="true"><path d="M0,22 C30,-2 60,46 100,22 C140,-2 170,46 200,22" class="w1"/>
    <path d="M0,24 C35,6 65,42 100,24 C135,6 165,42 200,24" class="w2"/><path d="M${x.toFixed(1)},${(y - 3).toFixed(1)} l-5,-8 h10 z" class="mk"/></svg>`;
}
function spDots(vals, max = 100, rows = 6) {
  // a dot-matrix column per value: more dots for a higher value
  return `<svg class="sp-dots" viewBox="0 0 ${vals.length * 12} ${rows * 9}" aria-hidden="true">${vals.map((v, i) => {
    const n = v == null ? 0 : Math.max(1, Math.round(v / max * rows));
    return Array.from({ length: rows }, (_, r) => `<circle cx="${i * 12 + 6}" cy="${rows * 9 - 5 - r * 9}" r="2" class="${r < n ? "on" : ""}"/>`).join("");
  }).join("")}</svg>`;
}
function spTimeline(hist) {
  // the last 14 days: a column of dots per day (sleep, HRV, readiness), coloured by how good they were
  const days = hist.slice(-14), q = (v, good, ok) => v == null ? "" : v >= good ? "g" : v >= ok ? "o" : "b";
  const cols = days.map((r, i) => {
    const marks = [q(r.sleep_score, 80, 60), r.hrv_ms && r.hrv_low ? (r.hrv_ms >= r.hrv_low ? "g" : "b") : "", q(r.readiness_score, 70, 40)];
    const d = new Date(r.date + "T12:00:00"), label = i === 0 || d.getDate() === 1 || d.getDay() === 1 ? d.toLocaleDateString("pl-PL", { day: "numeric", month: "short" }) : "";
    return `<div class="tl-col">${marks.map((m) => `<i class="${m ? `tl-${m}` : ""}"></i>`).join("")}${label ? `<span>${esc(label)}</span>` : ""}${d.getDay() === 1 ? `<b class="tl-wk"></b>` : ""}</div>`;
  }).join("");
  const hv = days.filter((r) => r.hrv_ms).map((r) => r.hrv_ms), last = hv.slice(-3), prev = hv.slice(-7, -3);
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const diff = last.length && prev.length ? avg(last) - avg(prev) : 0;
  const [word, icon] = diff > 1.5 ? ["Forma rośnie", "trend"] : diff < -1.5 ? ["Forma spada", "down"] : ["Forma stabilna", "pulse"];
  return `<div class="sp-line" aria-label="Ostatnie 14 dni: sen, HRV i gotowość">
    <div class="tl-cols">${cols}</div>
    <div class="tl-pill">${spIcon(icon)}<div><b>${word}</b><small>HRV ${diff >= 0 ? "+" : "−"}${num(Math.abs(Math.round(diff * 10) / 10))} ms, ostatnie 3 dni</small></div></div></div>`;
}
function spTop(t) {
  const s = t.summary || {}, h = t.sync?.health || {}, hist = t.history || [];
  const garmin = h.readiness_score != null, rv = garmin ? h.readiness_score : (s.readiness_score || 0), rmax = garmin ? 100 : 10;
  const word = garmin ? (READY[h.readiness_level] || band(rv, [[24, "słaba"], [49, "niska"], [74, "umiarkowana"], [100, "wysoka"]]))[0] : (STATUS[s.status] || [])[1] || "";
  const hv = metricState("hrv", h, hist), rh = metricState("rhr", h, hist);
  let html = "";
  // a list of every value with its state (shown as a sidebar on a computer)
  const rows = [
    ["gauge", "Gotowość", `${rv}/${rmax}`, garmin ? 'data-info="ready"' : "data-hero-info"],
    h.sleep_score != null && ["moon", "Sen", `${h.sleep_score}/100`, 'data-info="sleep"'],
    hv && ["pulse", "HRV w nocy", hv.word, 'data-metric="hrv"'],
    rh && ["heart", "Tętno spoczynkowe", `${rh.v} bpm`, 'data-metric="rhr"'],
    h.body_battery != null && ["battery", "Body Battery", `${h.body_battery}/100`, 'data-info="battery"'],
    h.stress_avg != null && ["wave", "Stres", `${h.stress_avg}`, 'data-info="stress"'],
    h.vo2max && ["flame", "VO2max", num(h.vo2max), "data-vo2-info"],
    h.training_status && ["bolt", "Status treningowy", tstatus(h.training_status)[0], "data-status-info"],
  ].filter(Boolean);
  const tip = (s.tips || []).find((x) => !/^\s*jutro\b/i.test(x));
  html += `<aside class="sp-side"><div class="sp-side-tabs"><b>Dane</b><button type="button" class="linkish" data-go-plan>Plan</button></div>
    <div class="sp-all">${spIcon("spark")}<span>Wszystkie dane</span></div>
    ${rows.map(([ic, k, v, attr]) => `<button type="button" class="sp-row" ${attr}>${spIcon(ic)}<span>${k}</span><em>${esc(String(v))}</em></button>`).join("")}
    ${tip ? `<div class="sp-tip"><span class="sp-lime">Wskazówka</span><p>${esc(tip)}</p></div>` : ""}</aside>`;
  // the four numbers on top, with small tags
  const stat = (v, tag, lime = false) => `<div class="sp-stat"><span class="sp-num">${dotNum(v)}</span><span class="${lime ? "sp-lime" : "sp-tag"}">${tag}</span></div>`;
  html += `<div class="sp-main"><div class="sp-stats">${stat(rv, "Gotowość", true)}${h.sleep_score != null ? stat(h.sleep_score, "Sen") : ""}${hv ? stat(hv.v, "HRV") : ""}${h.stress_avg != null ? stat(h.stress_avg, "Stres") : ""}</div>`;
  if (hist.length >= 3) html += spTimeline(hist);
  // the big cards: readiness (green), Body Battery (orange), recovery (pending), today's ride (pink)
  const r = recoveryLeft(h), cards = [];
  const rhist = hist.slice(-12).map((x) => x.readiness_score);
  cards.push(`<button class="sp-card sp-green" ${garmin ? 'data-info="ready"' : "data-hero-info"} aria-label="Gotowość ${rv} na ${rmax}, ${word}. Szczegóły">
    <span class="sp-ctitle">Gotowość${garmin ? " Garmin" : ""}</span><span class="sp-big">${dotNum(rv)}</span><span class="sp-sub">${esc(word)}</span>
    ${garmin && rhist.length > 2 ? spDots(rhist) : ""}</button>`);
  if (h.body_battery != null) {
    const hi = h.body_battery_high || h.body_battery;
    cards.push(`<button class="sp-card sp-orange" data-info="battery" aria-label="Body Battery ${h.body_battery}, rano ${hi}. Szczegóły">
      <span class="sp-ctitle">Body Battery</span><span class="sp-big">${dotNum(h.body_battery)}</span><span class="sp-sub">rano ${hi}, zużyte ${hi - h.body_battery}</span>
      ${spRuler(h.body_battery / 100, 30)}</button>`);
  }
  if (r) {
    const hrs = Math.ceil(r.left / 60), done = new Date(Date.now() + r.left * 60000), p = r.total ? 1 - r.left / r.total : 1;
    const when = r.left ? done.toLocaleString("pl-PL", { weekday: "long", hour: "2-digit", minute: "2-digit" }) : "";
    cards.push(`<button class="sp-card sp-pend" data-recovery-info aria-label="Czas regeneracji ${hrs} godzin. Szczegóły">
      <span class="sp-ptitle">${r.left ? "Regeneracja trwa" : "Organizm zregenerowany"}</span>
      <span class="sp-pnum"><b>${r.left ? hrs : 0}</b><small>godz.</small></span>
      <span class="sp-track" style="--p:${p.toFixed(2)}"><i class="sp-start"></i><i class="sp-node"></i></span>
      <span class="sp-pnote">${r.left ? `Pełna regeneracja: ${esc(when)}.` : "Możesz trenować mocniej."}</span></button>`);
  }
  const doneRide = t.done, plan = t.plan;
  cards.push(`<button class="sp-card sp-pink" ${doneRide ? 'id="sp-ride"' : plan ? 'id="sp-plan"' : 'data-go-plan'} aria-label="${doneRide ? "Trening zrobiony" : plan ? `Trening na dziś: ${esc(plan.title)}` : "Plan"}. Szczegóły">
    <span class="sp-ctitle">${doneRide ? "Trening zrobiony" : plan ? "Trening na dziś" : "Dziś wolne"}</span><span class="sp-plus" aria-hidden="true">+</span>
    <span class="sp-target" aria-hidden="true"><i></i><i></i><i></i></span>
    <span class="sp-sub">${esc(doneRide ? `${cleanTitle(doneRide.name || "")} · ${doneRide.min || "?"} min` : plan ? cleanTitle(plan.title) : "odpoczynek")}</span>
    <span class="sp-rings" aria-hidden="true">((((〇))))</span></button>`);
  html += `<div class="sp-cards">${cards.join("")}</div>`;
  // metric cards ("Biomarkers")
  const mc = [];
  if (hv) mc.push(`<button class="sp-m" data-metric="hrv"><span class="sp-mh">${spIcon("pulse")}<small>Regeneracja</small></span><span class="sp-mv">${dotNum(hv.v)}<small>ms</small></span><span class="sp-ml">HRV w nocy, ${esc(hv.word)}</span>
    ${spRuler(hv.lo ? (hv.v - (hv.lo - 10)) / ((hv.hi + 10) - (hv.lo - 10)) : .5)}</button>`);
  if (rh) mc.push(`<button class="sp-m" data-metric="rhr"><span class="sp-mh">${spIcon("heart")}<small>Serce</small></span><span class="sp-mv">${dotNum(rh.v)}<small>bpm</small></span><span class="sp-ml">Tętno spoczynkowe</span>
    ${spWave(rh.lo != null ? (rh.v - (rh.lo - 6)) / 16 : .5)}</button>`);
  const nights = hist.slice(-10).map((x) => x.sleep_score);
  if (h.sleep_h) mc.push(`<button class="sp-m" data-info="sleep"><span class="sp-mh">${spIcon("moon")}<small>Sen</small></span><span class="sp-mv">${dotNum(num(h.sleep_h))}<small>h</small></span><span class="sp-ml">wynik ${h.sleep_score ?? "–"}</span>
    ${spDots(nights)}</button>`);
  if (h.vo2max) mc.push(`<button class="sp-m vo2-tile" data-vo2-info><span class="sp-mh">${spIcon("flame")}<small>Wydolność</small></span><span class="sp-mv">${dotNum(num(h.vo2max))}<small>ml/kg</small></span><span class="sp-ml">VO2max</span></button>`);
  if (h.training_status) { const [w, c] = tstatus(h.training_status);
    mc.push(`<button class="sp-m" data-status-info><span class="sp-mh">${spIcon("bolt")}<small>Obciążenie</small></span><span class="sp-mv sp-word" style="color:${c}">${esc(w)}</span><span class="sp-ml">${h.acute_load ? `obciążenie ${h.acute_load}` : "status treningowy"}</span>
      ${h.acwr ? spRuler(Math.min(1, h.acwr / 2)) : ""}</button>`); }
  if (mc.length) html += `<section class="sp-sec"><div class="sp-sech"><div><h2>Pomiary</h2><p>Co dzieje się w Twoim organizmie.</p></div></div><div class="sp-mgrid">${mc.join("")}</div></section>`;
  // the week as product-style cards
  if (feature("plan_v2")) html += `<section class="sp-sec sp-weeksec" hidden><div class="sp-sech"><div><h2>Ten tydzień</h2><p class="sp-weeksub"></p></div><button type="button" class="sp-see" data-go-plan>Plan</button></div><div class="sp-week"></div></section>`;
  html += `</div>`;
  return html;
}
async function fillSpWeek(box) {
  const sec = box.querySelector(".sp-weeksec");
  if (!sec) return;
  let w;
  try { w = await api("/api/week"); } catch { return; }
  const tag = { done: ["sp-lime", "Zrobione"], missed: ["sp-tag pink", "Pominięte"], today: ["sp-tag", "Dziś"], ahead: ["sp-tag", "Wkrótce"], extra: ["sp-lime", "Poza planem"] };
  sec.querySelector(".sp-weeksub").textContent = `${w.tss} z ${w.planned_tss} TSS · ${w.rides} z ${w.planned_rides} jazd`;
  sec.querySelector(".sp-week").innerHTML = (w.days || []).map((d) => {
    const [cls, word] = tag[d.state], dd = new Date(d.date + "T12:00:00");
    return `<div class="sp-day s-${d.state}"><span class="${cls}">${word}</span><span class="sp-orb" aria-hidden="true"></span>
      <span class="sp-dname">${esc(dd.toLocaleDateString("pl-PL", { weekday: "long", day: "numeric" }))}</span><span class="sp-dtitle">${esc(cleanTitle(d.title) || "jazda")}</span>
      <span class="sp-dtss">${d.tss ? `${d.tss}<small> TSS</small>` : "–"}</span></div>`;
  }).join("");
  sec.hidden = false;
}

// --- soft look (soft_ui): light cards; readiness as a thin arc, Body Battery on a pastel card with a scale ---
function softArc(p) {
  // a 220° arc opening at the bottom; the value runs from the left end
  const C = 120, R = 96, a0 = 160, sweep = 220, pt = (k) => { const a = (a0 + sweep * k) * Math.PI / 180; return [C + R * Math.cos(a), C + R * Math.sin(a)]; };
  const arc = (k1, k2) => { const [x1, y1] = pt(k1), [x2, y2] = pt(k2); return `M${x1.toFixed(1)},${y1.toFixed(1)} A${R},${R} 0 ${sweep * (k2 - k1) > 180 ? 1 : 0} 1 ${x2.toFixed(1)},${y2.toFixed(1)}`; };
  const len = Math.PI * 2 * R * sweep / 360, [dx, dy] = pt(p);
  return `<svg class="soft-arc" viewBox="0 0 240 150" aria-hidden="true"><path d="${arc(0, 1)}" class="sa-track"/>
    <path d="${arc(0, Math.max(0.01, p))}" class="sa-val" stroke-dasharray="${(len * p).toFixed(1)} ${len.toFixed(1)}" stroke-dashoffset="${(len * p).toFixed(1)}" data-off="0"/>
    <circle cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="5" class="sa-dot"/></svg>`;
}
// Body Battery as a rolling scale: a strip of 100…0 slides up from above the morning value and settles on now.
const WHEEL_ROW = 40;
function softWheel(now, morning) {
  const from = Math.min(100, Math.max(now + 15, morning + 10)), y = (n) => -(100 - n) * WHEEL_ROW;  // row of number n at the centre
  const rows = Array.from({ length: 101 }, (_, i) => 100 - i).map((n) => `<span class="${n === now ? "cur" : ""}" style="--d:${Math.abs(n - now)}">${n}</span>`).join("");
  return `<div class="soft-wheel" aria-label="Teraz ${now}, rano ${morning}" role="img">
    <div class="wheel-strip" style="--wy:${y(from)}px" data-wheel="${y(now)}px" aria-hidden="true">${rows}</div></div>`;
}
function softTop(t, { v, max, garmin, stats, h, hist }) {
  const s = t.summary || {};
  const word = garmin ? (READY[h.readiness_level] || band(v, [[24, "słaba"], [49, "niska"], [74, "umiarkowana"], [100, "wysoka"]]))[0] : (STATUS[s.status] || [])[1] || "";
  const at = t.sync?.synced ? new Date(t.sync.synced) : new Date();
  const time = at.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" }), day = at.toLocaleDateString("pl-PL", { day: "numeric", month: "short" });
  let html = `<button class="sq-card soft-score" ${garmin ? 'data-info="ready"' : "data-hero-info"} aria-label="Gotowość ${v} na ${max}, ${word}. Szczegóły">
    <div class="sq-head"><div><h2>Gotowość</h2><p>${garmin ? "Garmin" : "ocena trenera"}</p></div>${CAP}</div>
    <div class="soft-gauge">${softArc(v / max)}<div class="soft-gnum"><b data-count="${v}">${v}</b><small>na ${max}</small></div></div>
    <div class="soft-foot"><span>${esc(time)}</span><em>${esc(word)}</em><span>${esc(day)}</span></div></button>`;
  // Sen / HRV / Stres like the "Measurements" card: values over a dotted baseline, one dash per value
  const cells = [];
  if (h.sleep_score != null) cells.push(["Sen", h.sleep_score, "%", h.sleep_score / 100]);
  const hv = metricState("hrv", h, hist);
  if (hv) cells.push(["HRV", hv.v, "ms", hv.lo ? Math.max(0, Math.min(1, (hv.v - (hv.lo - 10)) / ((hv.hi + 10) - (hv.lo - 10)))) : .5]);
  if (h.stress_avg != null) cells.push(["Stres", h.stress_avg, "", 1 - h.stress_avg / 100]);
  if (cells.length) html += `<section class="sq-card soft-meas" aria-label="Pomiary z nocy">
    <div class="sq-head"><div><h2>Pomiary</h2><p>ostatnia noc</p></div></div>
    <div class="soft-cells">${cells.map(([k, val, u, q]) => `<div class="soft-cell"><b data-count="${val}">${val}</b><small>${u}</small><span>${k}</span>
      <i class="soft-dash" style="--q:${q.toFixed(2)}"></i></div>`).join("")}</div></section>`;
  const r = recoveryLeft(h), cards = [];
  if (h.body_battery != null) {
    const hi = h.body_battery_high || h.body_battery;
    cards.push(`<button class="sq-card soft-pastel" data-info="battery" aria-label="Body Battery ${h.body_battery}, rano ${hi}. Szczegóły">
      <span class="soft-tag">Body Battery</span>
      ${softWheel(h.body_battery, hi)}<i class="soft-ticks l"></i><i class="soft-ticks r"></i></button>`);
  }
  if (r) {
    const hrs = Math.ceil(r.left / 60), done = new Date(Date.now() + r.left * 60000);
    const when = r.left ? done.toLocaleString("pl-PL", { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "";
    cards.push(`<button class="sq-card soft-rec" data-recovery-info aria-label="Czas regeneracji ${hrs} godzin${when ? `, do ${when}` : ""}. Szczegóły">
      <span class="soft-tag dark">Regeneracja</span>
      <div class="soft-rnum"><b data-count="${r.left ? hrs : 0}">${r.left ? hrs : 0}</b><small>godz.</small></div>
      <p class="sq-when">${r.left ? `pełna regeneracja<br><b>${esc(when)}</b>` : "<b>zregenerowany</b>"}</p></button>`);
  }
  if (cards.length) html += `<div class="sq-pair">${cards.join("")}</div>`;
  if (feature("plan_v2")) html += `<button class="sq-card sq-week" data-go-plan aria-label="Ten tydzień: przejdź do planu" hidden>
      <div class="sq-head"><div><h2>Ten tydzień</h2><p>obciążenie treningowe</p></div>${CAP}</div><div class="sq-week-body"></div></button>`;
  return html;
}
// The week as one segment per planned ride: lit = ridden (extra rides beyond the plan get their own outlined segment).
function weekSegs(w) {
  // One cell per planned ride, in date order: ridden, missed (a past day without a ride), today, still ahead;
  // a ride on a day without a plan gets its own "extra" cell.
  const days = w.days || [];
  if (!days.length) return "";
  const word = { done: "zrobione", missed: "nie zrobione", today: "dziś", ahead: "jeszcze przed Tobą", extra: "jazda poza planem" };
  const label = (d) => `${dayShort(d.date)} ${new Date(d.date + "T12:00:00").getDate()}: ${d.title ? `${d.title}, ` : ""}${word[d.state]}`;
  if (uiSoft()) return `<div class="soft-cells soft-rides" style="--n:${days.length}" role="list" aria-label="${w.rides} z ${w.planned_rides} zaplanowanych jazd">${days.map((d) =>
    `<div class="soft-cell s-${d.state}" role="listitem" aria-label="${esc(label(d))}" data-tip="${esc(label(d))}"><i class="soft-dash" style="--q:${d.state === "done" || d.state === "extra" ? .6 : .3}"></i><span class="soft-day">${dayShort(d.date)}</span></div>`).join("")}</div>`;
  return `<div class="sq-rides" style="--n:${days.length}" role="list" aria-label="${w.rides} z ${w.planned_rides} zaplanowanych jazd">${days.map((d, i) =>
    `<i class="r-${d.state}${d.state === "done" || d.state === "extra" ? " on" : ""}${d.state === "extra" ? " extra" : ""}" role="listitem" aria-label="${esc(label(d))}" data-tip="${esc(label(d))}" style="--d:${i * 90}ms"></i>`).join("")}</div>`;
}
async function fillVo2(box) {
  const tile = box.querySelector(".vo2-tile");
  if (!tile || !feature("vo2max_detail")) return;
  let rows;
  try { rows = (await api("/api/vo2max")).rows || []; } catch { return; }
  const since = localISO(new Date(Date.now() - 60 * 86400000)), pts = rows.filter((r) => r.date >= since);
  const before = rows.filter((r) => r.date < since).pop();
  if (before) pts.unshift({ ...before, date: since });
  if (pts.length < 2) return;
  const vals = pts.map((p) => p.vo2max), lo = Math.min(...vals) - 0.3, hi = Math.max(...vals) + 0.3, W = 120, H = 30;
  const t0 = new Date(pts[0].date), t1 = new Date(localISO());
  const x = (d) => ((new Date(d) - t0) / Math.max(1, t1 - t0)) * W, y = (v) => H - 3 - (v - lo) / (hi - lo) * (H - 6);
  let path = "", lastY = y(vals[0]);
  pts.forEach((p, i) => { const X = x(p.date).toFixed(1), Y = y(p.vo2max).toFixed(1); path += i ? ` H${X} V${Y}` : `M0,${Y}`; lastY = Y; });
  path += ` H${W}`;
  tile.insertAdjacentHTML("beforeend", `<svg class="vo2-spark" viewBox="0 0 ${W} ${H}" aria-hidden="true"><path d="${path}"/><circle cx="${W}" cy="${lastY}" r="3"/></svg>`);
}
async function fillWeek(box) {
  const card = box.querySelector(".sq-week");
  if (!card) return;
  let w;
  try { w = await api("/api/week"); } catch { return; }
  const pct = w.planned_tss ? Math.round(w.tss / w.planned_tss * 100) : 0;
  card.querySelector(".sq-week-body").innerHTML = `<div class="sq-big"><p><b data-count="${w.tss}">${w.tss}</b><small>${w.planned_tss ? `/${w.planned_tss}` : ""} TSS</small></p>
      <em>${w.rides} ${w.planned_rides ? `z ${w.planned_rides} ` : ""}jazd · ${hm(w.min * 60)}</em></div>${weekSegs(w)}`;
  card.hidden = false;
  animateIn(card);
}
document.addEventListener("click", (e) => { if (e.target.closest?.("[data-go-plan]")) showTab("plan"); });

// Small motion: numbers count up, markers slide to their place. Skipped when the phone asks for reduced motion.
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function animateIn(root) {
  root.querySelectorAll("[data-x]").forEach((el) => requestAnimationFrame(() => requestAnimationFrame(() => el.style.setProperty("--x", el.dataset.x))));
  root.querySelectorAll("[data-wheel]").forEach((el) => {
    const card = el.closest(".soft-pastel"), land = () => card?.classList.add("landed");
    if (calm()) { el.style.setProperty("--wy", el.dataset.wheel); land(); return; }
    el.addEventListener("transitionend", land, { once: true });
    requestAnimationFrame(() => requestAnimationFrame(() => { el.style.setProperty("--wy", el.dataset.wheel); card?.classList.add("rolling"); }));
  });
  root.querySelectorAll("[data-off]").forEach((el) => requestAnimationFrame(() => requestAnimationFrame(() => (el.style.strokeDashoffset = el.dataset.off))));
  if (calm()) return;
  root.querySelectorAll("[data-count]").forEach((el) => {
    const end = parseFloat(el.dataset.count);
    if (!Number.isFinite(end) || el.dataset.counted) return;
    el.dataset.counted = "1";
    const dec = (String(el.dataset.count).split(".")[1] || "").length, t0 = performance.now(), D = 900;
    const step = (now) => { const k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
      el.textContent = num((end * e).toFixed(dec)); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}

// Glow look: one glowing gradient ring hugging the readiness number; the advice under it.
function glowHero(s, h, advice, tone) {
  const C = 80, R = 68, W = 9, len = 2 * Math.PI * R, p = Math.max(0.02, Math.min(1, (s.readiness_score || 0) / 10));
  const word = { green: "gotowy", amber: "ostrożnie", red: "odpoczynek" }[tone] || "";
  const col = { green: uiLime() ? ["#D6F8FF", "#3FBFE0", "#66E3FF"] : ["#C2F5DE", "#62D3A8", "#7EE2B8"], amber: ["#FCE6BC", "#E9A75A", "#F5C07A"], red: ["#FBCAD7", "#E8789A", "#F38BA8"] }[tone] || ["#B6AAFF", "#6A5BFF", "#9B8CFF"];
  return `<section class="glow-hero">
    <button class="ring glow-rings" data-hero-info aria-label="Gotowość ${s.readiness_score || "brak"} na 10. Szczegóły">
      <svg viewBox="0 0 ${2 * C} ${2 * C}"><defs><linearGradient id="hr0" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${col[0]}"/><stop offset="1" stop-color="${col[1]}"/></linearGradient></defs>
        <circle class="track" cx="${C}" cy="${C}" r="${R}" fill="none" stroke-width="${W}"/>
        <circle class="value" cx="${C}" cy="${C}" r="${R}" fill="none" stroke-width="${W}" style="stroke:url(#hr0);--glow:${col[2]}"
          stroke-dasharray="${len}" stroke-dashoffset="${len}" data-offset="${len * (1 - p)}"/></svg>
      <div class="ring-num"><b>${s.readiness_score || "–"}</b><span>na 10</span></div></button>
    <span class="hero-state tone-${tone}"><i></i>${word}</span>
    <h2>${esc(advice)}</h2></section>`;
}
function openHeroInfo() {
  const s = todayData?.summary || {};
  const [tone] = STATUS[s.status] || ["green"];
  const word = { green: "gotowy", amber: "ostrożnie", red: "odpoczynek" }[tone] || "";
  openSheet(`<div class="k sheet-k">Gotowość od trenera</div>
    ${bigGauge({ v: s.readiness_score || 0, min: 0, max: 10, unit: "na 10", word, tone, tint: `var(--${tone === "green" ? "teal" : tone === "amber" ? "gold" : "rose"})` })}
    ${s.verdict ? `<h3>Ocena trenera</h3><p>${esc(s.verdict)}</p>` : ""}
    <h3>Co to jest</h3><p>Ocena trenera z rana, od 1 do 10: łączy sen, HRV, tętno spoczynkowe, Body Battery i obciążenie z ostatnich dni. Od niej zależy, czy dzisiejszy trening zostaje, czy trener go łagodzi.</p>`);
}
document.addEventListener("click", (e) => { if (e.target.closest?.("[data-hero-info]")) openHeroInfo(); });

// "Synchronizacja dziś 14:34" on top of Today; pull down to sync again.
function syncLineHTML(ts) {
  if (!ts) return `<p class="sync-line" id="sync-line">Pociągnij w dół, żeby pobrać dane</p>`;
  const d = new Date(ts), today = localISO() === localISO(d);
  const when = today ? `dziś ${d.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" })}` : fmtTime(ts);
  const rep = uiSq() && todayData?.summary?.updated ? new Date(todayData.summary.updated) : null;
  const repWhen = rep ? (localISO(rep) === localISO() ? rep.toLocaleTimeString("pl-PL", { hour: "2-digit", minute: "2-digit" }) : fmtTime(rep)) : "";
  return `<p class="sync-line" id="sync-line"><span class="sync-dot" aria-hidden="true"></span>Synchronizacja ${esc(when)}${repWhen ? ` · raport ${esc(repWhen)}` : ""}</p>`;
}

function openWorkout(t, wasPlan = false) {
  const pp = { ...t.plan, ftp: t.ftp }, total = workoutTotal(pp);
  $("#workout-body").innerHTML = `<p class="muted small">${wasPlan ? "Co było w planie" : "Trening na dziś"}</p><h2 id="workout-title" class="sheet-title">${esc(cleanTitle(t.plan.title))}</h2>
    ${total ? `<div class="plan-meta">${dur(total)}</div>` : ""}${planBadges(t.plan)}
    ${feature("plan_v2") ? `<div class="zoom-wrap">${zoomBox(pp)}${workoutViz(pp, "details")}</div>` : workoutViz(pp, "all")}<h3>Opis trenera</h3>${planDescHTML({ ...t.plan, date: t.plan.date || localISO() })}`;
  zoomPlans.today = pp; $("#workout-body").dataset.zoomPlan = "today";
  $("#workout-sheet").showModal();
}
document.addEventListener("click", (e) => { if (e.target.id === "workout-sheet") e.target.close(); });

// Pull to refresh on Today: drag down from the top, release to sync with Garmin/Strava.
(() => {
  const tab = $("#tab-today"), box = $("#today");
  let y0 = null, pull = 0, syncing = false;
  const label = (txt) => { const l = $("#sync-line"); if (l) l.innerHTML = `<span class="sync-dot spin" aria-hidden="true"></span>${txt}`; };
  tab.addEventListener("touchstart", (e) => { y0 = tab.scrollTop <= 0 && !syncing ? e.touches[0].clientY : null; pull = 0; }, { passive: true });
  tab.addEventListener("touchmove", (e) => {
    if (y0 === null) return;
    pull = Math.max(0, e.touches[0].clientY - y0);
    if (pull <= 0) return;
    box.style.transform = `translateY(${Math.min(90, pull * 0.45)}px)`;
    label(pull > 110 ? "Puść, żeby zsynchronizować" : "Pociągnij, żeby zsynchronizować");
  }, { passive: true });
  tab.addEventListener("touchend", async () => {
    if (y0 === null) return;
    y0 = null;
    box.style.transition = "transform .2s ease-out"; box.style.transform = "";
    setTimeout(() => (box.style.transition = ""), 220);
    if (pull <= 110) { if (pull > 0 && todayData) $("#sync-line").outerHTML = syncLineHTML(todayData.sync?.synced); return; }
    syncing = true; label("Synchronizuję…");
    try { await api("/api/sync", { method: "POST" }); await loadToday(); }
    catch (e) { label(`Nie udało się: ${esc(e.message)}`); }
    finally { syncing = false; }
  });
})();

async function loadToday() {
  const box = $("#today");
  let t;
  try { t = await api("/api/today"); } catch (e) { box.innerHTML = `<p class="error">Nie udało się wczytać ekranu: ${esc(e.message)}</p>`; return; }
  if (!t.onboarded) { box.innerHTML = welcomeHTML(); bindWelcome(); return; }
  const s = t.summary, v2 = feature("today_layout");
  // New layout: tips go on top, and tips for tomorrow's ride wait until that day.
  const tips = (s?.tips || []).filter((x) => !(v2 && /^\s*jutro\b/i.test(x)));
  todayData = t;
  if (!claudeState) { try { claudeState = await api("/api/claude"); } catch { /* shown in Profil */ } }
  let html = syncLineHTML(t.sync?.synced);
  html += claudeState && !claudeState.logged_in ? `<section class="empty-state pw-nudge claude-nudge"><h2>Połącz trenera z Claude</h2>
    <p>Trener myśli dzięki Claude. Zaloguj się swoim kontem Claude (Pro lub Max) albo użyj klucza API – bez tego nie odpowie.</p>
    <button id="go-claude">Połącz z Claude</button></section>` : "";
  html += passwordSet ? "" : `<section class="empty-state pw-nudge"><h2>Ustaw hasło</h2>
    <p>Wtedy zalogujesz się na telefonie hasłem zamiast tokenu, a każde urządzenie pamięta logowanie przez rok.</p>
    <button class="ghost" id="go-password">Ustaw hasło w Profilu</button></section>`;

  if (s) {
    const [tone, label, advice] = STATUS[s.status] || ["green", s.status, ""];
    if (uiSq()) html += sqTop(t);
    else html += uiGlow() ? glowHero(s, t.sync?.health || {}, advice || label, tone) : `<section class="hero">${ringHTML(s.readiness_score, tone)}
      <div><h2>${esc(advice || label)}</h2></div></section>
      ${v2 && t.done ? "" : `<p class="verdict">${esc(s.verdict)}</p>`}`;
    if (!uiSq()) html += reportFacts(v2 ? (s.metrics || []).filter((m) => !/^\s*(trening|tydzień)\s*:/i.test(m)) : s.metrics, t.sync?.health);
    if (v2 && !uiSq()) html += recoveryCard(t.sync?.health);
    if (v2 && tips.length) html += `<section class="group tips-top"><h2>Wskazówki</h2><ul class="tips">${tips.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>`;
  } else {
    html += `<section class="empty-state">
      <h2>Raport na dziś jeszcze nie jest gotowy</h2>
      <p>Przyjdzie sam, gdy zegarek zsynchronizuje sen. Możesz też poprosić o niego teraz.</p>
      <button data-action="morning" id="today-report">Przygotuj raport</button>
    </section>`;
  }

  if (!t.sync || (!t.sync.health && !t.sync.garmin_activities && !t.sync.strava_activities)) {
    html += `<section class="group"><div class="empty-state">
      <h2>Połącz Garmin albo Stravę</h2>
      <p>Wtedy trener zobaczy Twój sen, HRV i treningi.</p>
      <button class="ghost" id="go-profile">Przejdź do połączeń</button></div></section>`;
  }

  if (t.sync?.health) { const st = statusHTML(t.sync.health, t.history || []); if (!(uiSq() && s)) html += st; }  // also fills the detail sheets

  if (t.done && v2) {
    const a = t.done, stat = (v, u, k) => v ? `<div><p><b>${num(v)}</b>${u ? `<small>${u}</small>` : ""}</p><span>${k}</span></div>` : "";
    html += `<section class="group"><div class="done-card">
      <div class="done-head"><span class="done-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9"/></svg></span>
        <div><h2>Wszystko zrobione na dziś</h2><p>${esc(cleanTitle(a.name || "Trening"))}</p></div></div>
      ${rideSwitch()}
      <div class="act-stats">${stat(a.min, "min", "czas")}${stat(a.km, "km", "dystans")}${stat(a.np_w || a.avg_w, "W", a.np_w ? "NP" : "średnio")}${stat(a.avg_hr, "bpm", "tętno")}${stat(a.tss, "", "TSS")}</div>
      <div class="ride-chart" data-ride="${esc(a.source)}:${esc(a.id)}"><p class="muted small">Wczytuję wykres…</p></div>
      <div class="done-actions"><button class="ghost" id="done-ride">Szczegóły</button>${t.plan ? `<button class="ghost" id="done-plan" aria-pressed="false">Plan</button>` : ""}</div>
    </div></section>`;
  } else if (t.done) {
    const a = t.done, stat = (v, u, k) => v ? `<div><p><b>${num(v)}</b>${u ? `<small>${u}</small>` : ""}</p><span>${k}</span></div>` : "";
    html += `<section class="group"><div class="done-card">
      <div class="done-head"><span class="done-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9"/></svg></span>
        <div><h2>Wszystko zrobione na dziś</h2><p>${esc(a.name || "Trening")}${t.plan ? ` · plan: ${esc(t.plan.title)}` : ""}</p></div></div>
      <div class="act-stats">${stat(a.min, "min", "czas")}${stat(a.km, "km", "dystans")}${stat(a.np_w || a.avg_w, "W", a.np_w ? "NP" : "średnio")}${stat(a.avg_hr, "bpm", "tętno")}${stat(a.tss, "", "TSS")}</div>
      <div class="ride-chart" data-ride="${esc(a.source)}:${esc(a.id)}"><p class="muted small">Wczytuję wykres mocy…</p></div>
      ${t.plan ? `<details class="more"><summary>Co było w planie</summary>${workoutViz({ ...t.plan, ftp: t.ftp })}<div class="prose">${md(t.plan.description)}</div></details>` : ""}
    </div></section>`;
  } else {
  html += `<section class="group"><h2>Trening na dziś</h2>`;
  html += t.plan
    ? (() => { const pp = { ...t.plan, ftp: t.ftp }, total = workoutTotal(pp), chart = workoutViz(pp, "chart");
        return `<div class="workout"><div class="title">${esc(t.plan.title)}</div>${total ? `<div class="plan-meta">${dur(total)}</div>` : ""}${planBadges(t.plan)}${chart}
          <button class="linkish more-btn" id="workout-more">Szczegóły</button></div>`; })()
    : '<p class="muted">Nic nie zaplanowano. Poproś trenera na czacie o trening na dziś.</p>';
  html += `</section>`;
  }

  if (!v2 && s?.tips?.length) html += `<section class="group"><h2>Wskazówki</h2><ul class="tips">${s.tips.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></section>`;
  if (t.sync?.health && !uiSp()) html += `<section class="group"><h2>Sen i trendy</h2>${recoveryHTML(t.sync.health, t.history || [], true)}</section>`;
  if (!v2 && t.events?.length) html += `<section class="group"><h2>Najbliższe starty</h2>${eventsHTML(t.events)}</section>`;
  if (t.goals?.length) html += `<section class="group"><h2>Cele</h2>${goalsHTML(t.goals)}</section>`;
  if (s?.updated && !uiSq()) html += `<p class="updated">Raport z ${esc(fmtTime(s.updated))}</p>`;
  box.innerHTML = html;
  loadRideCharts(box);
  if (uiSq()) { animateIn(box); fillWeek(box); fillVo2(box); if (uiSp()) fillSpWeek(box); }
  $("#sp-ride")?.addEventListener("click", () => openDoneRide(t.done));
  $("#sp-plan")?.addEventListener("click", () => openWorkout(t));
  const rings = box.querySelectorAll(".ring .value");
  if (rings.length) requestAnimationFrame(() => requestAnimationFrame(() => rings.forEach((r) => (r.style.strokeDashoffset = r.dataset.offset))));
  const btn = $("#today-report");
  if (btn) btn.addEventListener("click", () => runAction(btn));
  $("#go-password")?.addEventListener("click", () => { showTab("profile"); showSub("settings"); showSub("security"); setTimeout(() => $("#pw-new").focus(), 300); });
  $("#go-claude")?.addEventListener("click", openClaudeChoice);
  $("#workout-more")?.addEventListener("click", () => openWorkout(t));
  $("#done-plan")?.addEventListener("click", () => toggleDonePlan(t));
  $("#done-ride")?.addEventListener("click", () => openDoneRide(t.done));
  const go = $("#go-profile");
  if (go) go.addEventListener("click", () => { showTab("profile"); showSub("settings"); });
}

// --- recovery charts (sleep, HRV, resting HR, Body Battery) ---
const STAGES = [["deep_s", "Głęboki", "#162868"], ["light_s", "Lekki", "#2E55E6"], ["rem_s", "REM", "#6A8AEC"], ["awake_s", "Wybudzenia", "#9CB2F3"]];
const hm = (sec) => { const m = Math.round(sec / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
const dayShort = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("pl-PL", { weekday: "short" }).replace(".", "");
const dayLong = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("pl-PL", { weekday: "long", day: "numeric", month: "short" });
const num = (v) => String(v).replace(".", ",");

// Tapping a day on a trend chart shows that day in the card's header; today's bar/dot is marked "dziś".
const trendSel = { sleep: null, hrv: null, rhr: null };
const isToday = (iso) => iso === localISO();
function dayRow(hist, iso) { return hist.find((r) => r.date === iso) || {}; }
function dayTag(key, sel) {
  return sel && !isToday(sel) ? `<button class="day-tag" data-pick="${key}" data-date="">${esc(dayLong(sel))}<span aria-hidden="true">×</span><span class="sr-only">, pokaż dziś</span></button>` : "";
}

const GLOW_STAGE = { deep_s: "#2C40B8", light_s: "#86A6FF", rem_s: "#5274F2", awake_s: "#CCD8FF" };
const LIME_STAGE = { deep_s: "#1D5566", light_s: "#66E3FF", rem_s: "#2F8FAB", awake_s: "#D4F7FF" };
const SQ_STAGE = { deep_s: "#9C3A2F", light_s: "#F0904F", rem_s: "#E25A4B", awake_s: "#F2E6DF" };
const stageC = (k, c) => (uiSq() ? SQ_STAGE[k] : uiLime() ? LIME_STAGE[k] : uiGlow() ? GLOW_STAGE[k] : c);
function sleepChart(h, hist) {
  const sel = trendSel.sleep, past = sel && !isToday(sel);
  const d = past ? dayRow(hist, sel) : h;
  const total = STAGES.reduce((a, [k]) => a + (d[k] || 0), 0);
  let html = `<div class="viz-card" data-card="sleep">
    <div class="viz-head"><div><div class="k">Sen ${dayTag("sleep", sel)}</div><div class="big">${d.sleep_h ? hm(d.sleep_h * 3600) : "–"}</div></div>
      <div class="viz-side">${d.sleep_score ? `<div><b>${d.sleep_score}</b> wynik</div>` : ""}${d.sleep_start ? `<div>${d.sleep_start}–${d.sleep_end}</div>` : ""}</div></div>`;
  if (total && uiSq()) {
    html += `<div class="sq-phases">${STAGES.filter(([k]) => d[k]).map(([k, label]) =>
      `<div><b>${hm(d[k])}</b><span>${label}</span><i style="--x:${(d[k] / total * 100).toFixed(0)}%"></i></div>`).join("")}</div>`;
  } else if (total) {
    html += `<div class="stack-bar" role="img" aria-label="Fazy snu">${STAGES.filter(([k]) => d[k]).map(([k, label, c]) =>
      `<span style="flex:${d[k]};background:${stageC(k, c)}" data-tip="${label}: ${hm(d[k])}"></span>`).join("")}</div>
      <ul class="legend">${STAGES.filter(([k]) => d[k]).map(([k, label, c]) =>
      `<li><i style="background:${stageC(k, c)}"></i>${label}<b>${hm(d[k])}</b></li>`).join("")}</ul>`;
  } else if (past) html += `<p class="muted small">Brak faz snu dla tej nocy.</p>`;
  const nights = hist.filter((r) => r.sleep_h).slice(-7);
  if (nights.length >= 3) {
    const W = 320, H = 96, top = 16, base = 74, max = Math.max(9, ...nights.map((r) => r.sleep_h));
    const y = (v) => base - (v / max) * (base - top), bw = 26, step = W / nights.length;
    const target = 7.5, shown = past ? sel : localISO();
    html += `<div class="k sub">Ostatnie noce <span class="hint">dotknij słupka</span></div><svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Długość snu w ostatnich nocach">
      <line x1="0" x2="${W}" y1="${y(target)}" y2="${y(target)}" class="ref"/><text x="0" y="${y(target) - 4}" class="ref-label">cel 7,5 h</text>
      ${nights.map((r, i) => {
        const x = i * step + (step - bw) / 2, hgt = base - y(r.sleep_h), today = isToday(r.date), on = r.date === shown;
        // new layout: each night coloured by sleep quality (Garmin score): green good, orange so-so, red poor
        const q = feature("today_layout") && r.sleep_score ? (r.sleep_score >= 80 ? "good" : r.sleep_score >= 60 ? "ok" : "bad") : "";
        const cls = q ? `bar-q q-${q}${on ? " on" : ""}` : today ? (past ? "bar-now dim" : "bar-now") : on ? "bar-sel" : "bar";
        return `<g class="pick" data-pick="sleep" data-date="${r.date}" role="button" aria-label="${dayLong(r.date)}: ${num(r.sleep_h)} h">
          <rect x="${i * step}" y="0" width="${step}" height="${H}" fill="transparent"/>
          <path d="M${x},${base} v${-(hgt - 4)} q0,-4 4,-4 h${bw - 8} q4,0 4,4 v${hgt - 4} z" class="${cls}"/>
          ${on ? `<text x="${x + bw / 2}" y="${y(r.sleep_h) - 5}" text-anchor="middle" class="val">${num(r.sleep_h)}</text>` : ""}
          <text x="${x + bw / 2}" y="${H - 4}" text-anchor="middle" class="axis${today ? " today" : ""}">${today ? "dziś" : dayShort(r.date)}</text></g>`;
      }).join("")}
      <line x1="0" x2="${W}" y1="${base}" y2="${base}" class="baseline"/></svg>
      ${feature("today_layout") && nights.some((r) => r.sleep_score) ? `<ul class="legend sleep-q"><li><i class="q-good"></i>dobry sen</li><li><i class="q-ok"></i>przeciętny</li><li><i class="q-bad"></i>słaby</li></ul>` : ""}`;
  }
  return html + `</div>`;
}

function lineChart(points, { label, band, unit, key, sel }) {
  // points: [{date, v}] ; band: [low, high] shaded "normal" range ; sel: the tapped day (or null = today)
  const W = 320, H = 92, top = 14, bottom = 70, left = 6, right = 30;
  const vals = points.map((p) => p.v).concat(band || []);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max(2, (hi - lo) * 0.15); lo -= pad; hi += pad;
  const x = (i) => left + (i / Math.max(1, points.length - 1)) * (W - left - right);
  const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const path = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const shownIdx = Math.max(0, sel ? points.findIndex((p) => p.date === sel) : points.length - 1);
  const sp = points[shownIdx], step = (W - left - right) / Math.max(1, points.length - 1);
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">
    ${band ? `<rect x="${left}" y="${y(band[1])}" width="${W - left - right}" height="${y(band[0]) - y(band[1])}" class="band" rx="4"/>
      <text x="${W}" y="${y(band[1]) + 4}" text-anchor="end" class="axis">${band[1]}</text><text x="${W}" y="${y(band[0]) + 4}" text-anchor="end" class="axis">${band[0]}</text>` : ""}
    <path d="${path}" class="line"/>
    ${points.map((p, i) => {
      const today = isToday(p.date), on = i === shownIdx;
      return `<g class="pick" data-pick="${key}" data-date="${p.date}" role="button" aria-label="${dayLong(p.date)}: ${num(p.v)} ${unit}">
        <rect x="${x(i) - step / 2}" y="0" width="${step}" height="${H}" fill="transparent"/>
        <circle cx="${x(i)}" cy="${y(p.v)}" r="${on ? 5.5 : today ? 4.5 : 3}" class="${on && !today ? "dot-sel" : today ? "dot-now" : "dot"}"/></g>`;
    }).join("")}
    <text x="${Math.min(x(shownIdx), W - right - 4)}" y="${y(sp.v) - 10}" text-anchor="middle" class="val">${num(sp.v)}</text>
    <text x="${left}" y="${H - 4}" class="axis">${dayShort(points[0].date)}</text>
    ${isToday(points[points.length - 1].date) ? `<text x="${x(points.length - 1)}" y="${H - 4}" text-anchor="middle" class="axis today">dziś</text>` : ""}
  </svg>`;
}

function hrvChart(h, hist) {
  const sel = trendSel.hrv, past = sel && !isToday(sel), d = past ? dayRow(hist, sel) : h;
  const pts = hist.filter((r) => r.hrv_ms).map((r) => ({ date: r.date, v: r.hrv_ms }));
  const band = d.hrv_low && d.hrv_high ? [d.hrv_low, d.hrv_high] : h.hrv_low && h.hrv_high ? [h.hrv_low, h.hrv_high] : null;
  let state = "";
  if (band && d.hrv_ms < band[0]) state = "poniżej normy";
  if (band && d.hrv_ms > band[1]) state = "powyżej normy";
  return `<div class="viz-card" data-card="hrv">
    <div class="viz-head"><div><div class="k">HRV w nocy ${dayTag("hrv", sel)}</div><div class="big">${d.hrv_ms ?? "–"}<small>ms</small></div></div>
      <div class="viz-side">${state ? `<span class="pill tone-amber">${state}</span>` : ""}${band ? `<div>norma ${band[0]}–${band[1]}</div>` : ""}</div></div>
    ${pts.length >= 3 ? lineChart(pts, { label: "HRV w ostatnich dniach", band, unit: "ms", key: "hrv", sel: past ? sel : null }) : ""}</div>`;
}

function rhrChart(h, hist) {
  const sel = trendSel.rhr, past = sel && !isToday(sel), d = past ? dayRow(hist, sel) : h;
  const pts = hist.filter((r) => r.resting_hr).map((r) => ({ date: r.date, v: r.resting_hr }));
  const prev = pts.filter((p) => !isToday(p.date)).map((p) => p.v), avg = prev.length ? Math.round(prev.reduce((a, b) => a + b, 0) / prev.length) : null;
  const diff = avg && d.resting_hr ? d.resting_hr - avg : null;
  return `<div class="viz-card" data-card="rhr">
    <div class="viz-head"><div><div class="k">Tętno spoczynkowe ${dayTag("rhr", sel)}</div><div class="big">${d.resting_hr ?? "–"}<small>bpm</small></div></div>
      <div class="viz-side">${avg ? `<div>średnio ${avg}</div>` : ""}${diff && diff >= 3 ? `<span class="pill tone-amber">+${diff} bpm</span>` : ""}</div></div>
    ${pts.length >= 3 ? lineChart(pts, { label: "Tętno spoczynkowe w ostatnich dniach", unit: "bpm", key: "rhr", sel: past ? sel : null }) : ""}</div>`;
}

const CARDS = { sleep: sleepChart, hrv: hrvChart, rhr: rhrChart };
document.addEventListener("click", (e) => {
  const g = e.target.closest?.("[data-pick]");
  if (!g || !todayData?.sync?.health) return;
  const key = g.dataset.pick, date = g.dataset.date;
  trendSel[key] = !date || isToday(date) || trendSel[key] === date ? null : date;
  const card = document.querySelector(`.viz-card[data-card="${key}"]`);
  if (card) card.outerHTML = CARDS[key](todayData.sync.health, todayData.history || []);
});

function batteryHTML(h) {
  if (!h.body_battery) return "";
  const lo = h.body_battery_low, hi = h.body_battery_high, now = h.body_battery;
  return `<div class="viz-card">
    <div class="viz-head"><div><div class="k">Body Battery</div><div class="big">${now}<small>/ 100</small></div></div>
      <div class="viz-side">${hi ? `<div>max dziś ${hi}</div>` : ""}${lo ? `<div>min ${lo}</div>` : ""}</div></div>
    <div class="meter" role="img" aria-label="Body Battery ${now} na 100, dziś od ${lo ?? "?"} do ${hi ?? "?"}">
      ${lo && hi ? `<span class="range" style="left:${lo}%;width:${hi - lo}%" data-tip="Dziś od ${lo} do ${hi}"></span>` : ""}
      <span class="now" style="width:${now}%" data-tip="Teraz ${now}"></span></div>
    <div class="meter-scale"><span>0</span><span>50</span><span>100</span></div></div>`;
}

function recoveryHTML(h, hist, skipGauged = false) {
  const low = (x) => esc(String(x).replace(/_\d+$/, "").replace(/_/g, " ").toLowerCase());
  const rest = [
    !skipGauged && h.readiness_score && `<div class="tile"><div class="k">Gotowość Garmin</div><div class="v">${h.readiness_score}</div>${h.readiness_level ? `<div class="s">${low(h.readiness_level)}</div>` : ""}</div>`,
    !skipGauged && h.stress_avg && `<div class="tile"><div class="k">Stres</div><div class="v">${h.stress_avg}</div><div class="s">średnio dziś</div></div>`,
    h.training_status && (() => { const [w, c] = tstatus(h.training_status);
      return `<button class="tile status-tile" style="--st:${c}" data-status-info aria-label="Status treningowy: ${esc(w)}. Szczegóły"><div class="k">Status treningowy</div><div class="v word">${esc(w)}</div>${h.acute_load ? `<div class="s">obciążenie ${h.acute_load}</div>` : ""}</button>`; })(),
    h.vo2max && (feature("vo2max_detail")
      ? `<button class="tile vo2-tile" data-vo2-info aria-label="VO2max ${num(h.vo2max)}. Wykres i opis"><div class="k">VO2max</div><div class="v">${num(h.vo2max)}</div><div class="s">ml/kg/min</div><span class="chev-r" aria-hidden="true"></span></button>`
      : `<div class="tile"><div class="k">VO2max</div><div class="v">${num(h.vo2max)}</div></div>`),
  ].filter(Boolean);
  const viz = feature("today_layout") ? recoveryVizV2(h, hist) : `${sleepChart(h, hist)}${hrvChart(h, hist)}<div class="viz-pair">${rhrChart(h, hist)}${batteryHTML(h)}</div>`;
  return `<div class="viz">${viz}</div>
    ${rest.length ? `<div class="tiles${feature("vo2max_detail") ? " half-status" : ""}">${rest.join("")}</div>` : ""}`;
}

// One tooltip for every chart: hover with a mouse, tap on the phone.
const tip = document.createElement("div");
tip.className = "tip"; tip.hidden = true; document.body.appendChild(tip);
function showTip(el, x, y) {
  tip.textContent = el.dataset.tip; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x - r.width / 2)) + "px";
  tip.style.top = Math.max(8, y - r.height - 12) + "px";
}
document.addEventListener("pointerover", (e) => { const el = e.target.closest?.("[data-tip]"); if (el && e.pointerType === "mouse") showTip(el, e.clientX, e.clientY); });
document.addEventListener("pointerout", (e) => { if (e.pointerType === "mouse" && e.target.closest?.("[data-tip]")) tip.hidden = true; });
document.addEventListener("click", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el) { if (el.closest("summary")) e.preventDefault(); showTip(el, e.clientX, e.clientY); } else tip.hidden = true;
});
document.addEventListener("scroll", () => (tip.hidden = true), true);

// --- "Stan organizmu": every number with a ring or a scale, plus a word for what it means ---
const READY = { POOR: ["słaba", "red"], LOW: ["niska", "amber"], MODERATE: ["umiarkowana", "amber"], HIGH: ["wysoka", "green"], PRIME: ["optymalna", "green"] };
function band(v, steps) { for (const [max, word, tone] of steps) if (v <= max) return [word, tone]; return steps[steps.length - 1].slice(1); }

function miniRing(v, max, tone) {
  const r = 24, c = 2 * Math.PI * r, p = Math.max(0, Math.min(1, v / max));
  return `<svg class="mring tone-${tone}" viewBox="0 0 60 60" aria-hidden="true">
    <circle cx="30" cy="30" r="${r}" class="track"/><circle cx="30" cy="30" r="${r}" class="value" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p)}"/></svg>`;
}

function scaleBar(v, lo, hi, min, max, tone) {
  const pos = (x) => Math.max(0, Math.min(100, ((x - min) / (max - min)) * 100));
  return `<div class="scale" aria-hidden="true"><span class="norm" style="left:${pos(lo)}%;width:${pos(hi) - pos(lo)}%"></span>
    <span class="mark tone-${tone}" style="left:${pos(v)}%"></span></div>
    <div class="scale-labels"><span style="left:${pos(lo)}%">${lo}</span><span style="left:${pos(hi)}%">${hi}</span></div>`;
}

// What each body metric means, for the detail sheet opened by tapping a gauge.
const INFO = {
  ready: {
    title: "Gotowość Garmin", unit: "na 100",
    what: "Garmin łączy sen z ostatniej nocy, HRV, obciążenie treningowe z ostatnich dni, czas regeneracji i stres. Wynik mówi, na ile organizm jest dziś gotowy na wysiłek.",
    scale: [[0, 24, "słaba"], [25, 49, "niska"], [50, 74, "umiarkowana"], [75, 94, "wysoka"], [95, 100, "optymalna"]],
  },
  sleep: {
    title: "Sen", unit: "na 100",
    what: "Wynik snu od Garmina: długość snu, czas w fazie głębokiej i REM, przebudzenia oraz stres w nocy. Wykres faz snu jest niżej, w sekcji „Sen i trendy”.",
    scale: [[0, 59, "słaby"], [60, 79, "przeciętny"], [80, 89, "dobry"], [90, 100, "doskonały"]],
  },
  battery: {
    title: "Body Battery", unit: "na 100",
    what: "Szacunek zapasu energii. Ładuje się w czasie snu i odpoczynku, spada przy wysiłku i stresie. Liczba na kole to stan teraz, „rano” to szczyt po nocy.",
    scale: [[0, 25, "bardzo niska"], [26, 50, "niska"], [51, 75, "średnia"], [76, 100, "wysoka"]],
  },
  stress: {
    title: "Stres", unit: "na 100",
    what: "Średni poziom stresu z dzisiejszego dnia, liczony z HRV, gdy jesteś w spoczynku. Trening się nie wlicza. Tu niżej znaczy lepiej.",
    scale: [[0, 25, "spokój"], [26, 50, "niski"], [51, 75, "średni"], [76, 100, "wysoki"]],
  },
  hrv: {
    title: "HRV w nocy", unit: "ms",
    what: "Zmienność rytmu serca mierzona w czasie snu. Liczy się porównanie z Twoją normą, nie sama liczba, bo każdy ma inną. Spadek poniżej normy często oznacza zmęczenie, chorobę albo słaby sen.",
  },
  rhr: {
    title: "Tętno spoczynkowe", unit: "bpm",
    what: "Najniższe tętno w ciągu doby. Wzrost o 3 lub więcej uderzeń ponad zwykłą wartość często zapowiada zmęczenie albo infekcję. Spadek przy dobrym samopoczuciu to zwykle znak dobrej formy.",
  },
};
const ADVICE = {
  green: "Organizm jest gotowy. Trenuj zgodnie z planem.",
  amber: "Trenuj, ale bez forsowania. Intensywne interwały tylko wtedy, gdy samopoczucie się zgadza.",
  red: "Sygnał zmęczenia. Lepiej lekka jazda albo odpoczynek, trener weźmie to pod uwagę w planie.",
};
let infoNow = {};

function infoSheet(key) {
  const i = INFO[key], n = infoNow[key];
  if (!i || !n) return;
  const scale = i.scale ? `<h3>Skala</h3><ul class="info-scale">${i.scale.map(([lo, hi, w]) =>
    `<li class="${n.v >= lo && n.v <= hi ? "now" : ""}"><span>${lo}–${hi}</span><b>${w}</b>${n.v >= lo && n.v <= hi ? `<em>Ty dziś</em>` : ""}</li>`).join("")}</ul>` : "";
  $("#info-body").innerHTML = `
    ${uiGlow() && i.scale ? `<div class="k sheet-k">${i.title}</div>${bigGauge({ v: n.v, min: 0, max: 100, unit: i.unit, word: n.word, tone: n.tone, tint: TINT[key] })}`
      : `<div class="info-head"><div><div class="k">${i.title}</div><b>${n.v}</b><small>${i.unit}</small></div><span class="pill tone-${n.tone}">${n.word}</span></div>`}
    ${n.sub ? `<p class="info-sub">${esc(n.sub)}</p>` : ""}
    <h3>Co to jest</h3><p>${i.what}</p>
    ${scale}
    <h3>Co to znaczy dziś</h3><p>${ADVICE[n.tone]}</p>`;
  const d = $("#info-sheet");
  d.showModal();
}
document.addEventListener("click", (e) => {
  const g = e.target.closest?.("[data-info]");
  if (g) { infoSheet(g.dataset.info); return; }
  if (e.target.id === "info-sheet") e.target.close();  // tap on the backdrop
});

function statusHTML(h, hist) {
  infoNow = {};
  const ring = (key, label, v, max, word, tone, sub) => {
    infoNow[key] = { v, word, tone, sub };
    return `<button class="gauge" data-info="${key}" aria-label="${label} ${v}, ${word}. Szczegóły">
    <div class="gring">${miniRing(v, max, tone)}<b>${v}</b></div>
    <div class="gtext"><div class="k">${label}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div></button>`;
  };
  const out = [];
  if (h.readiness_score != null) {
    const [w, tone] = READY[h.readiness_level] || band(h.readiness_score, [[24, "słaba", "red"], [49, "niska", "amber"], [74, "umiarkowana", "amber"], [100, "wysoka", "green"]]);
    out.push(feature("today_layout") ? ring("ready", "Gotowość", h.readiness_score, 100, w, tone, "") : ring("ready", "Gotowość Garmin", h.readiness_score, 100, w, tone, "z 100"));
  }
  if (h.sleep_score != null) {
    const [w, tone] = band(h.sleep_score, [[59, "słaby", "red"], [79, "przeciętny", "amber"], [89, "dobry", "green"], [100, "doskonały", "green"]]);
    out.push(ring("sleep", "Sen", h.sleep_score, 100, w, tone, h.sleep_h ? hm(h.sleep_h * 3600) : ""));
  }
  if (h.body_battery != null) {
    const [w, tone] = band(h.body_battery, [[25, "bardzo niska", "red"], [50, "niska", "amber"], [75, "średnia", "green"], [100, "wysoka", "green"]]);
    out.push(ring("battery", "Body Battery", h.body_battery, 100, w, tone, h.body_battery_high ? `rano ${h.body_battery_high}` : ""));
  }
  if (h.stress_avg != null) {
    const [w, tone] = band(h.stress_avg, [[25, "spokój", "green"], [50, "niski", "green"], [75, "średni", "amber"], [100, "wysoki", "red"]]);
    out.push(ring("stress", "Stres", h.stress_avg, 100, w, tone, feature("today_layout") ? "" : "średnio dziś"));
  }
  const bars = [];
  if (h.hrv_ms != null && h.hrv_low && h.hrv_high) {
    const below = h.hrv_ms < h.hrv_low, above = h.hrv_ms > h.hrv_high;
    const [w, tone] = below ? ["poniżej normy", h.hrv_ms < h.hrv_low - 5 ? "red" : "amber"] : above ? ["powyżej normy", "amber"] : ["w normie", "green"];
    infoNow.hrv = { v: h.hrv_ms, word: w, tone, sub: `Twoja norma z ostatnich tygodni: ${h.hrv_low}–${h.hrv_high} ms.` };
    bars.push(`<button class="gbar" data-info="hrv" aria-label="HRV ${h.hrv_ms} ms, ${w}. Szczegóły"><div class="gbar-head"><div><div class="k">HRV w nocy</div><b>${h.hrv_ms}</b><small>ms</small></div>${w === "w normie" ? "" : `<span class="pill tone-${tone}">${w}</span>`}</div>
      ${scaleBar(h.hrv_ms, h.hrv_low, h.hrv_high, Math.min(h.hrv_ms, h.hrv_low) - 10, Math.max(h.hrv_ms, h.hrv_high) + 10, tone)}
      <div class="s">Twoja norma ${h.hrv_low}–${h.hrv_high} ms</div></button>`);
  }
  const rhrPrev = hist.filter((r) => r.resting_hr && r.date !== localISO()).map((r) => r.resting_hr);
  if (h.resting_hr != null && rhrPrev.length >= 3) {
    const avg = Math.round(rhrPrev.reduce((a, b) => a + b, 0) / rhrPrev.length), diff = h.resting_hr - avg;
    const [w, tone] = diff >= 6 ? ["wyraźnie podwyższone", "red"] : diff >= 3 ? ["podwyższone", "amber"] : diff <= -3 ? ["niższe niż zwykle", "green"] : ["w normie", "green"];
    infoNow.rhr = { v: h.resting_hr, word: w, tone, sub: `Zwykle ok. ${avg} bpm (średnia z ${rhrPrev.length} dni), dziś ${diff > 0 ? "+" : ""}${diff}.` };
    bars.push(`<button class="gbar" data-info="rhr" aria-label="Tętno spoczynkowe ${h.resting_hr} bpm, ${w}. Szczegóły"><div class="gbar-head"><div><div class="k">Tętno spoczynkowe</div><b>${h.resting_hr}</b><small>bpm</small></div>${w === "w normie" ? "" : `<span class="pill tone-${tone}">${w}</span>`}</div>
      ${scaleBar(h.resting_hr, avg - 2, avg + 2, Math.min(h.resting_hr, avg) - 6, Math.max(h.resting_hr, avg) + 6, tone)}
      <div class="s">Zwykle ok. ${avg} bpm (${diff > 0 ? "+" : ""}${diff} dziś)</div></button>`);
  }
  if (feature("today_layout")) {
    const ms = ["hrv", "rhr"].map((k) => metricState(k, h, hist)).filter(Boolean);
    if (!out.length && !ms.length) return "";
    return `<section class="group"><h2>Stan organizmu</h2><div class="gauges">${out.join("")}</div>
      ${ms.length ? `<div class="gauges half">${ms.map(halfTile).join("")}</div>` : ""}<p class="hint-tap">Dotknij, żeby zobaczyć, co oznacza każdy wynik.</p></section>`;
  }
  if (!out.length && !bars.length) return "";
  return `<section class="group"><h2>Stan organizmu</h2><div class="gauges">${out.join("")}</div>${bars.join("")}<p class="hint-tap">Dotknij, żeby zobaczyć, co oznacza każdy wynik.</p></section>`;
}

// Coach's report lines that the gauges don't already show, as label + value rows. "Obciążenie" opens an explanation.
const COVERED = /^(sen|hrv|gotowo|body battery|tętno spocz|stres)/i;
function reportFacts(metrics, h) {
  const rows = (metrics || []).filter((m) => !COVERED.test(m.trim()));
  if (!rows.length) return "";
  return `<ul class="facts-list">${rows.map((m) => {
    const i = m.indexOf(":");
    const [k, v] = i > 0 && i < 30 ? [m.slice(0, i), m.slice(i + 1).trim()] : ["", m];
    const inner = `${k ? `<span>${esc(k)}</span>` : ""}<b>${esc(v)}</b>`;
    return /obciąż|acwr/i.test(m) ? `<li><button class="fact-btn" data-load-info aria-label="${esc(m)}. Co to znaczy">${inner}<span class="chev-r" aria-hidden="true"></span></button></li>` : `<li>${inner}</li>`;
  }).join("")}</ul>`;
}

// --- training load and training status, explained the way Garmin shows them ---
// Opening a popup focuses its first button (the ×) and the browser draws a focus ring around it, as if pointing at it.
// Focus the popup itself instead: Escape still closes it, Tab still reaches the × (with its ring, for keyboard users).
{ const open = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    open.call(this);
    if (document.activeElement?.closest?.(".sheet-close") || document.activeElement === this.querySelector("button")) {
      this.setAttribute("tabindex", "-1"); this.focus({ preventScroll: true });
    }
  }; }
function openSheet(html) { $("#info-body").innerHTML = html; $("#info-sheet").showModal(); }
// Red-cards look: everything before the first subheading stays put, the rest scrolls under it.
new MutationObserver(() => {
  const body = $("#info-body");
  if (!uiSq() || body.firstElementChild?.classList.contains("sheet-top")) return;
  const first = body.querySelector(":scope > h3");
  if (!first) return;
  const top = document.createElement("div"), rest = document.createElement("div");
  top.className = "sheet-top"; rest.className = "sheet-scroll";
  let n = body.firstChild;
  while (n && n !== first) { const next = n.nextSibling; top.appendChild(n); n = next; }
  while (body.firstChild) rest.appendChild(body.firstChild);
  body.append(top, rest);
}).observe(document.getElementById("info-body"), { childList: true });

const ACWR_SCALE = [[0, 0.79, "za mało bodźca", "amber"], [0.8, 1.3, "optymalnie", "green"], [1.31, 1.5, "wysoko, uważaj", "amber"], [1.51, 9, "za szybki wzrost", "red"]];
function openLoadInfo() {
  const h = todayData?.sync?.health || {};
  const r = h.acwr, cur = r != null ? ACWR_SCALE.find(([lo, hi]) => r >= lo && r <= hi) : null;
  openSheet(`<div class="info-head"><div><div class="k">Obciążenie treningowe</div>${r != null ? `<b>${num(r)}</b><small>ACWR</small>` : ""}</div>
      ${cur ? `<span class="pill tone-${cur[3]}">${cur[2]}</span>` : ""}</div>
    <h3>Co to jest</h3>
    <p>ACWR to stosunek obciążenia z ostatnich 7 dni (ostre) do średniego obciążenia z ostatnich 4 tygodni (przewlekłe).
      Pokazuje, czy ostatnio trenujesz dużo więcej, niż organizm jest przyzwyczajony.</p>
    ${h.acute_load ? `<h3>Twoje liczby</h3><ul class="kv-list">
      <li><span>Obciążenie ostre (7 dni)</span><b>${h.acute_load}</b></li>
      ${h.chronic_load ? `<li><span>Obciążenie przewlekłe (4 tyg.)</span><b>${h.chronic_load}</b></li>` : ""}
      ${h.acute_opt_min ? `<li><span>Optymalny zakres ostrego</span><b>${h.acute_opt_min}–${h.acute_opt_max}</b></li>` : ""}</ul>` : ""}
    <h3>Skala</h3><ul class="info-scale">${ACWR_SCALE.map(([lo, hi, w]) => {
      const now = cur && cur[0] === lo;
      return `<li class="${now ? "now" : ""}"><span>${hi > 5 ? `powyżej ${num(lo - 0.01)}` : `${num(lo)}–${num(hi)}`}</span><b>${w}</b>${now ? "<em>Ty dziś</em>" : ""}</li>`;
    }).join("")}</ul>
    <h3>Co z tym zrobić</h3><p>Między 0,8 a 1,3 forma rośnie bezpiecznie. Powyżej 1,5 rośnie ryzyko przetrenowania i kontuzji, więc trener
      doda lżejsze dni. Poniżej 0,8 bodziec jest za mały, żeby budować formę.</p>`);
}

// Garmin's training status, with Garmin's colours.
const TSTATUS = {
  PEAKING: ["Szczyt formy", "#8A4FD8", "Jesteś w idealnej formie na start. Obciążenie spadło, a forma została – to dobry moment na zawody."],
  PRODUCTIVE: ["Produktywny", "#1F9D6B", "Obciążenie i forma rosną razem. Trening działa – tak trzymaj."],
  MAINTAINING: ["Utrzymanie", "#C9A400", "Obciążenie wystarcza, żeby utrzymać formę, ale za mało, żeby ją podnieść."],
  RECOVERY: ["Regeneracja", "#2E8FD8", "Lżejsze obciążenie pozwala organizmowi odpocząć. Dobre przed ważnym blokiem albo startem."],
  UNPRODUCTIVE: ["Nieproduktywny", "#E8772E", "Obciążenie jest w porządku, ale forma (VO2max) spada. Często to sygnał zmęczenia, słabego snu albo stresu."],
  DETRAINING: ["Roztrenowanie", "#8A97A5", "Od tygodnia lub dłużej trenujesz dużo mniej niż zwykle, więc forma zaczyna spadać."],
  OVERREACHING: ["Przeciążenie", "#D6453D", "Obciążenie jest za wysokie i nieproduktywne. Organizm potrzebuje odpoczynku."],
  STRAINED: ["Nadwyrężenie", "#D6453D", "Regeneracja jest zaburzona (HRV, sen), więc trudno o postęp. Zwolnij na kilka dni."],
  NO_STATUS: ["Brak statusu", "#8A97A5", "Garmin potrzebuje więcej treningów z tętnem lub mocą i pomiarów VO2max."],
};
const GLOW_ST = { "#8A4FD8": "#B4A2FF", "#1F9D6B": "#7EE2B8", "#C9A400": "#F5C07A", "#2E8FD8": "#7FB2FF", "#E8772E": "#F4A988", "#D6453D": "#F38BA8", "#8A97A5": "#9AA3C7" };
const tstatusRaw = (phrase) => TSTATUS[Object.keys(TSTATUS).find((k) => String(phrase || "").toUpperCase().startsWith(k))] || [String(phrase || "").replace(/_\d+$/, "").replace(/_/g, " ").toLowerCase(), "#8A97A5", ""];
const LIME_ST = { "#8A4FD8": "#D4F7FF", "#1F9D6B": "#66E3FF", "#C9A400": "#F2D16B", "#2E8FD8": "#66E3FF", "#E8772E": "#F2D16B", "#D6453D": "#FF7A66", "#8A97A5": "#868A90" };
const SQ_ST = { "#8A4FD8": "#F2E6DF", "#1F9D6B": "#F0904F", "#C9A400": "#F2E6DF", "#2E8FD8": "#F0904F", "#E8772E": "#F2E6DF", "#D6453D": "#FF3D5E", "#8A97A5": "#7E837F" };
const SOFT_ST = { "#8A4FD8": "#0F1B2D", "#1F9D6B": "#6F8E72", "#C9A400": "#B98AAA", "#2E8FD8": "#6F8E72", "#E8772E": "#B98AAA", "#D6453D": "#D26A64", "#8A97A5": "#8C929B" };
const tstatus = (phrase) => { const r = tstatusRaw(phrase); return uiSoft() ? [r[0], SOFT_ST[r[1]] || r[1], r[2]] : uiSq() ? [r[0], SQ_ST[r[1]] || r[1], r[2]] : uiLime() ? [r[0], LIME_ST[r[1]] || r[1], r[2]] : uiGlow() ? [r[0], GLOW_ST[r[1]] || r[1], r[2]] : r; };

const FOCUS = [["load_low", "Niski aerobowy", "baza, strefa 1–2", "#33B5E5"], ["load_high", "Wysoki aerobowy", "tempo i próg, strefa 3–4", "#F08C2A"],
  ["load_anaer", "Beztlenowy", "VO2max i sprinty, strefa 5+", "#8A4FD8"]];
const BALANCE = {
  BALANCED: "Obciążenie jest dobrze rozłożone.",
  AEROBIC_LOW_SHORTAGE: "Brakuje bazy – dodaj długie, spokojne jazdy w strefie 2.",
  AEROBIC_HIGH_SHORTAGE: "Brakuje tempa i progu – dodaj interwały w strefie 3–4.",
  ANAEROBIC_SHORTAGE: "Brakuje intensywnych bodźców – dodaj krótkie, mocne interwały.",
  AEROBIC_LOW_FOCUS: "Skupiasz się na bazie.", AEROBIC_HIGH_FOCUS: "Skupiasz się na tempie i progu.", ANAEROBIC_FOCUS: "Skupiasz się na intensywności.",
};
function openStatus() {
  const h = todayData?.sync?.health || {};
  const [word, color, what] = tstatus(h.training_status);
  const max = Math.max(1, ...FOCUS.map(([k]) => Math.max(h[k] || 0, h[k + "_max"] || 0))) * 1.08;
  const pct = (v) => `${Math.min(100, (v / max) * 100).toFixed(1)}%`;
  const focus = h.load_low != null ? `<h3>Ukierunkowanie obciążenia (4 tygodnie)</h3>
    <div class="focus">${FOCUS.map(([k, label, sub, c]) => {
      const v = h[k] || 0, lo = h[k + "_min"], hi = h[k + "_max"];
      const state = hi == null ? "" : v < lo ? "za mało" : v > hi ? "powyżej celu" : "w celu";
      return `<div class="focus-row"><div class="focus-head"><span><b>${label}</b><small>${sub}</small></span><span><b>${Math.round(v)}</b><small>${state}</small></span></div>
        <div class="focus-bar">${hi != null ? `<span class="target" style="left:${pct(lo)};width:calc(${pct(hi)} - ${pct(lo)})"></span>` : ""}
          <span class="fill" style="width:${pct(v)};background:${c}"></span></div></div>`;
    }).join("")}</div>
    <p class="muted small">Szare pole to zakres, którego Garmin oczekuje przy Twojej formie.</p>
    ${BALANCE[h.load_balance] ? `<p class="balance">${BALANCE[h.load_balance]}</p>` : ""}` : "";
  openSheet(`<div class="k">Status treningowy</div>
    <div class="status-big" style="--st:${color}">${esc(word)}</div>
    ${what ? `<p>${what}</p>` : ""}
    ${h.acute_load ? `<h3>Obciążenie</h3><ul class="kv-list">
      <li><span>Ostre (7 dni)</span><b>${h.acute_load}${h.acute_opt_min ? ` <small>optymalnie ${h.acute_opt_min}–${h.acute_opt_max}</small>` : ""}</b></li>
      ${h.acwr ? `<li><span>ACWR</span><b>${num(h.acwr)}</b></li>` : ""}
      ${h.vo2max ? `<li><span>VO2max</span><b>${num(h.vo2max)}</b></li>` : ""}</ul>` : ""}
    ${focus}`);
}
document.addEventListener("click", (e) => {
  if (e.target.closest?.("[data-load-info]")) openLoadInfo();
  if (e.target.closest?.("[data-status-info]")) openStatus();
  if (e.target.closest?.("[data-vo2-info]")) openVo2();
  const r = e.target.closest?.("[data-vo2-range]");
  if (r) { vo2Range = +r.dataset.vo2Range; renderVo2(); }
});

// --- VO2max: trend chart (2 weeks / month / 3 months) and what it means ---
let vo2Rows = null, vo2Range = 30, vo2Err = "";
async function openVo2() {
  openSheet(`<p class="muted small">VO2max</p><h2 class="sheet-title">Wydolność tlenowa</h2><p class="muted">Wczytuję…</p>`);
  try { const r = await api("/api/vo2max"); vo2Rows = r.rows || []; vo2Err = r.error || ""; }
  catch (e) { vo2Rows = []; vo2Err = e.message; }
  renderVo2();
}
function vo2Chart(rows, days) {
  const end = new Date(localISO() + "T12:00:00"), start = new Date(end - days * 86400000);
  const t = (d) => new Date(d + "T12:00:00");
  const inside = rows.filter((r) => t(r.date) >= start);
  const before = rows.filter((r) => t(r.date) < start).pop();  // the value that was valid when the window starts
  const pts = [...(before ? [{ ...before, date: localISO(start), carried: true }] : []), ...inside];
  if (!pts.length) return { svg: '<p class="muted">Brak pomiarów w tym okresie.</p>', pts };
  const last = pts[pts.length - 1];
  if (last.date !== localISO()) pts.push({ ...last, date: localISO(), carried: true });  // holds until the next estimate
  const W = 320, H = 150, L = 30, R = 8, T = 12, B = 22;
  const vals = pts.map((p) => p.vo2max), lo = Math.floor(Math.min(...vals) - 0.6), hi = Math.ceil(Math.max(...vals) + 0.6);
  const x = (d) => L + (t(d) - start) / (end - start) * (W - L - R), y = (v) => T + (hi - v) / (hi - lo) * (H - T - B);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(p.date).toFixed(1)},${y(p.vo2max).toFixed(1)}`).join(" ");
  const ticks = [lo, (lo + hi) / 2, hi].map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="vo2-grid"/>
    <text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="vo2-ax">${num(Math.round(v * 10) / 10)}</text>`).join("");
  const dlabel = (d) => d.toLocaleDateString("pl-PL", { day: "numeric", month: "short" });
  const dots = pts.filter((p) => !p.carried).map((p) => `<g data-tip="${esc(dlabel(t(p.date)))}: ${num(p.vo2max)}">
      <circle cx="${x(p.date).toFixed(1)}" cy="${y(p.vo2max).toFixed(1)}" r="12" fill="transparent"/>
      <circle cx="${x(p.date).toFixed(1)}" cy="${y(p.vo2max).toFixed(1)}" r="4" class="vo2-dot"/></g>`).join("");
  return { pts, svg: `<svg class="vo2-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="VO2max w ostatnich ${days} dniach: od ${num(pts[0].vo2max)} do ${num(last.vo2max)}">
    ${ticks}<path d="${path}" class="vo2-line"/>${dots}
    <text x="${L}" y="${H - 4}" class="vo2-ax">${esc(dlabel(start))}</text><text x="${W - R}" y="${H - 4}" text-anchor="end" class="vo2-ax">dziś</text></svg>` };
}
function renderVo2() {
  const h = todayData?.sync?.health || {};
  const rows = vo2Rows || [], cur = h.vo2max || rows[rows.length - 1]?.vo2max;
  const { svg, pts } = vo2Chart(rows, vo2Range);
  const first = pts[0]?.vo2max, diff = first != null && cur != null ? Math.round((cur - first) * 10) / 10 : null;
  const trend = diff == null ? "" : diff <= -1 ? ["spada", "amber"] : diff >= 1 ? ["rośnie", "green"] : ["stabilnie", "green"];
  const ranges = [[14, "2 tygodnie"], [30, "Miesiąc"], [90, "3 miesiące"]];
  const mean = diff == null ? "" : diff <= -1
    ? "Wartość spada. Często to zmęczenie, słaby sen, stres, choroba albo mało intensywnych jazd – dlatego Garmin może pokazywać status „Nieproduktywny”. Krótkie spadki o 1–2 punkty po ciężkim tygodniu są normalne; liczy się trend z kilku tygodni."
    : diff >= 1 ? "Wartość rośnie – trening działa: serce i mięśnie lepiej wykorzystują tlen."
    : "Wartość trzyma się w miejscu. Żeby ją podnieść, potrzebne są regularne interwały w strefie 5 (3–8 min) i dużo spokojnej jazdy w Z2.";
  $("#info-body").innerHTML = `<p class="muted small">VO2max</p>
    <div class="vo2-head"><div><b class="vo2-num">${cur != null ? num(cur) : "–"}</b><small>ml/kg/min</small></div>
      ${trend ? `<span class="pill tone-${trend[1]}">${trend[0]}${diff ? ` ${diff > 0 ? "+" : "−"}${num(Math.abs(diff))}` : ""}</span>` : ""}</div>
    <div class="vo2-ranges" role="group" aria-label="Okres">${ranges.map(([d, l]) => `<button class="${d === vo2Range ? "on" : ""}" data-vo2-range="${d}" aria-pressed="${d === vo2Range}">${l}</button>`).join("")}</div>
    ${svg}${vo2Err ? `<p class="error">${esc(vo2Err)}</p>` : ""}
    <p class="muted small">Garmin przelicza VO2max po jazdach z mocą i tętnem; punkty to dni, w których wartość się zmieniła.</p>
    <h3>Co to jest</h3>
    <p>Największa ilość tlenu, jaką organizm potrafi zużyć w minucie na kilogram masy ciała. To „pojemność silnika”: im wyższa, tym mocniej możesz jechać na długich podjazdach i w ucieczkach, zanim zabraknie tchu.</p>
    <h3>Co to znaczy u Ciebie</h3><p>${mean}</p>
    <h3>Jak ją podnieść</h3>
    <p>Interwały w strefie 5 (np. 4–5 × 4 min na 106–120% FTP), regularna Z2, dobry sen. Spadek wagi też podnosi VO2max, bo liczy się na kilogram.</p>`;
}

// --- Today, new layout (today_layout feature): HRV and resting HR as half-circle gauges and small trend tiles ---
function metricState(key, h, hist) {
  if (key === "hrv") {
    if (h.hrv_ms == null) return null;
    const lo = h.hrv_low, hi = h.hrv_high, v = h.hrv_ms;
    const [word, tone] = lo && v < lo ? ["poniżej normy", v < lo - 5 ? "red" : "amber"] : hi && v > hi ? ["powyżej normy", "amber"] : ["w normie", "green"];
    return { key, title: "HRV w nocy", v, unit: "ms", lo, hi, word, tone, norm: lo ? `norma ${lo}–${hi}` : "",
      sub: lo ? `Twoja norma z ostatnich tygodni: ${lo}–${hi} ms.` : "",
      pts: hist.filter((r) => r.hrv_ms).map((r) => ({ date: r.date, v: r.hrv_ms })) };
  }
  if (h.resting_hr == null) return null;
  const prev = hist.filter((r) => r.resting_hr && !isToday(r.date)).map((r) => r.resting_hr);
  const avg = prev.length >= 3 ? Math.round(prev.reduce((a, b) => a + b, 0) / prev.length) : null;
  const v = h.resting_hr, diff = avg != null ? v - avg : 0;
  const [word, tone] = diff >= 6 ? ["wyraźnie podwyższone", "red"] : diff >= 3 ? ["podwyższone", "amber"] : diff <= -3 ? ["niższe niż zwykle", "green"] : ["w normie", "green"];
  return { key: "rhr", title: "Tętno spoczynkowe", v, unit: "bpm", lo: avg != null ? avg - 2 : null, hi: avg != null ? avg + 2 : null, word, tone,
    norm: avg != null ? `zwykle ok. ${avg}` : "",
    sub: avg != null ? `Zwykle ok. ${avg} bpm (średnia z ${prev.length} dni), dziś ${diff > 0 ? "+" : ""}${diff}.` : "",
    pts: hist.filter((r) => r.resting_hr).map((r) => ({ date: r.date, v: r.resting_hr })) };
}

let hgSeq = 0;
// Half circle: grey track, the normal range in soft green, a dot at today's value; the number sits inside.
function halfGauge(m) {
  const vals = [m.v, m.lo ?? m.v, m.hi ?? m.v], span = Math.max(8, Math.max(...vals) - Math.min(...vals));
  const min = Math.min(...vals) - span * 0.4, max = Math.max(...vals) + span * 0.4;
  const cx = 60, cy = 58, r = 46;
  const pt = (v) => { const a = Math.PI * (1 - Math.max(0, Math.min(1, (v - min) / (max - min)))); return [cx + r * Math.cos(a), cy - r * Math.sin(a)]; };
  const arc = (a, b) => { const [x1, y1] = pt(a), [x2, y2] = pt(b); return `M${x1.toFixed(1)},${y1.toFixed(1)} A${r},${r} 0 0 1 ${x2.toFixed(1)},${y2.toFixed(1)}`; };
  const [vx, vy] = pt(m.v), id = `hgf${++hgSeq}`;
  const ticks = Array.from({ length: 29 }, (_, i) => { const tv = min + (max - min) * i / 28, a = Math.PI * (1 - i / 28), r1 = r - 7, r2 = r + (i % 7 ? 5 : 8);
    const cls = tv <= m.v ? "on" : m.lo != null && tv >= m.lo && tv <= m.hi ? "norm" : "";
    return `<line class="${cls}" x1="${(cx + r1 * Math.cos(a)).toFixed(1)}" y1="${(cy - r1 * Math.sin(a)).toFixed(1)}" x2="${(cx + r2 * Math.cos(a)).toFixed(1)}" y2="${(cy - r2 * Math.sin(a)).toFixed(1)}"/>`; }).join("");
  return `<svg class="hgauge" viewBox="0 0 120 66" aria-hidden="true">
    <defs><linearGradient id="${id}g" x1="0" x2="120" y1="0" y2="0" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".2" stop-color="#fff"/><stop offset=".8" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
      <mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="120" height="66"><rect width="120" height="66" fill="url(#${id}g)"/></mask></defs>
    <g class="hg-ticks">${ticks}</g>
    <g mask="url(#${id})"><path d="${arc(min, max)}" class="hg-track"/>${m.lo != null ? `<path d="${arc(m.lo, m.hi)}" class="hg-norm"/>` : ""}</g>
    <circle cx="${vx.toFixed(1)}" cy="${vy.toFixed(1)}" r="7" class="hg-dot tone-${m.tone}"/>
    <text x="60" y="52" text-anchor="middle" class="hg-num">${m.v}</text><text x="60" y="64" text-anchor="middle" class="hg-unit">${m.unit}</text></svg>`;
}
function halfTile(m) {
  return `<button class="htile" data-metric="${m.key}" aria-label="${m.title} ${m.v} ${m.unit}, ${m.word}. Szczegóły">
    <div class="k">${m.title}</div>${halfGauge(m)}</button>`;
}
// A glance at the last few days: line, normal range, today's dot in the state colour.
function sparkTile(m) {
  const pts = m.pts.slice(uiSq() ? -4 : -5), W = 140, H = 46, L = 6, R = 6, T = 8, B = 8;
  const vals = pts.map((p) => p.v).concat(m.lo != null ? [m.lo, m.hi] : []);
  let lo = Math.min(...vals), hi = Math.max(...vals); const pad = Math.max(1.5, (hi - lo) * 0.15); lo -= pad; hi += pad;
  const x = (i) => L + (i / Math.max(1, pts.length - 1)) * (W - L - R), y = (v) => T + (hi - v) / (hi - lo) * (H - T - B);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const last = pts.length - 1;
  return `<button class="htile spark" data-metric="${m.key}" aria-label="${m.title}: ostatnie ${pts.length} dni, dziś ${m.v} ${m.unit}. Szczegóły">
    <div class="k">${m.title}</div><div class="big">${m.v}<small>${m.unit}</small></div>
    <svg class="spark-svg" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      ${m.lo != null ? `<rect x="0" y="${y(m.hi).toFixed(1)}" width="${W}" height="${(y(m.lo) - y(m.hi)).toFixed(1)}" rx="3" class="band"/>` : ""}
      ${uiGlow() ? `<defs><linearGradient id="sp${m.key}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="s0"/><stop offset="1" class="s1"/></linearGradient></defs>
        <path d="${line} L${x(last).toFixed(1)},${H} L${x(0).toFixed(1)},${H} Z" fill="url(#sp${m.key})" class="area"/>` : ""}
      <path d="${line}" class="line"/>${pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="${i === last ? 4.5 : 2.5}" class="${i === last ? `hg-dot tone-${m.tone}` : "dot"}"/>`).join("")}</svg>
    <div class="s spark-days"><span>${dayShort(pts[uiSq() && pts.length > 3 ? 1 : 0].date)}</span><span>${isToday(pts[last].date) ? "dziś" : dayShort(pts[last].date)}</span></div></button>`;
}
// Detail sheet: the gauge, every day we have with its value, what the number means.
function metricChart(m) {
  const pts = m.pts, W = 320, H = 150, L = 8, R = 8, T = 22, B = 24;
  const vals = pts.map((p) => p.v).concat(m.lo != null ? [m.lo, m.hi] : []);
  let lo = Math.min(...vals), hi = Math.max(...vals); const pad = Math.max(2, (hi - lo) * 0.12); lo -= pad; hi += pad;
  const x = (i) => L + (i / Math.max(1, pts.length - 1)) * (W - L - R), y = (v) => T + (hi - v) / (hi - lo) * (H - T - B);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  return `<svg class="chart metric-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${m.title} w ostatnich ${pts.length} dniach">
    ${m.lo != null ? `<rect x="0" y="${y(m.hi).toFixed(1)}" width="${W}" height="${(y(m.lo) - y(m.hi)).toFixed(1)}" rx="4" class="band"/>` : ""}
    <path d="${line}" class="line"/>
    ${pts.map((p, i) => { const now = isToday(p.date);
      return `<g data-tip="${esc(dayLong(p.date))}: ${p.v} ${m.unit}"><rect x="${(x(i) - 14).toFixed(1)}" y="0" width="28" height="${H}" fill="transparent"/>
        <circle cx="${x(i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="${now ? 5 : 3}" class="${now ? `hg-dot tone-${m.tone}` : "dot"}"/>
        <text x="${x(i).toFixed(1)}" y="${(y(p.v) - 9).toFixed(1)}" text-anchor="middle" class="val${now ? "" : " soft"}">${p.v}</text>
        <text x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" class="axis${now ? " today" : ""}">${now ? "dziś" : dayShort(p.date)}</text></g>`; }).join("")}
  </svg>${m.lo != null ? `<p class="muted small">Zielone pole: ${m.key === "hrv" ? "Twoja norma HRV" : "Twoje zwykłe tętno spoczynkowe"}.</p>` : ""}`;
}
// A big 270° gauge, like a watch face: dim track, the normal range as a soft band, the value as a glowing arc and dot.
let bgSeq = 0;
function bigGauge({ v, min, max, lo = null, hi = null, unit = "", word = "", tone = "", tint = "var(--accent)", shown = v }) {
  const C = 120, R = 96, W = 14, a0 = 135, sweep = 270, id = `bg${++bgSeq}`;
  const t = (x) => Math.max(0, Math.min(1, (x - min) / (max - min)));
  const pt = (x, r = R) => { const a = (a0 + sweep * t(x)) * Math.PI / 180; return [C + r * Math.cos(a), C + r * Math.sin(a)]; };
  const arc = (x1, x2, r = R) => { const [sx, sy] = pt(x1, r), [ex, ey] = pt(x2, r), big = sweep * (t(x2) - t(x1)) > 180 ? 1 : 0;
    return `M${sx.toFixed(1)},${sy.toFixed(1)} A${r},${r} 0 ${big} 1 ${ex.toFixed(1)},${ey.toFixed(1)}`; };
  const ticks = Array.from({ length: 41 }, (_, i) => { const a = (a0 + sweep * i / 40) * Math.PI / 180, r1 = R + 15, r2 = R + (i % 5 ? 19 : 22);
    return `<line x1="${(C + r1 * Math.cos(a)).toFixed(1)}" y1="${(C + r1 * Math.sin(a)).toFixed(1)}" x2="${(C + r2 * Math.cos(a)).toFixed(1)}" y2="${(C + r2 * Math.sin(a)).toFixed(1)}"/>`; }).join("");
  const [dx, dy] = pt(v);
  return `<div class="big-gauge" style="--tint:${tint}" role="img" aria-label="${shown} ${unit}${word ? `, ${word}` : ""}">
    <svg viewBox="0 0 240 240"><defs><linearGradient id="${id}" x1="0" y1="1" x2="1" y2="0"><stop offset="0" class="bg0"/><stop offset="1" class="bg1"/></linearGradient></defs>
      <g class="bg-ticks">${ticks}</g>
      <path d="${arc(min, max)}" class="bg-track"/>
      ${lo != null && hi != null ? `<path d="${arc(Math.max(min, lo), Math.min(max, hi))}" class="bg-norm"/>` : ""}
      <path d="${arc(min, Math.max(min + (max - min) * 0.01, v))}" class="bg-val" style="stroke:url(#${id})"/>
      <circle cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="9" class="bg-dot"/>
    </svg>
    <div class="bg-center"><b>${uiSp() ? dotNum(shown) : shown}</b>${unit ? `<small>${unit}</small>` : ""}${word ? `<span class="tone-${tone || "green"}">${word}</span>` : ""}</div>
    <div class="bg-ends"><span>${min}</span><span>${max}</span></div></div>`;
}
const TINT = { ready: "var(--teal)", sleep: "var(--violet)", battery: "var(--gold)", stress: "var(--magenta)", hrv: "var(--teal)", rhr: "var(--rose)" };
function openMetric(key) {
  const m = metricState(key, todayData?.sync?.health || {}, todayData?.history || []);
  if (!m) return;
  const span = Math.max(10, Math.max(m.v, m.hi ?? m.v) - Math.min(m.v, m.lo ?? m.v));
  const head = uiGlow()
    ? `<div class="k sheet-k">${m.title}</div>${bigGauge({ v: m.v, min: Math.floor(Math.min(m.v, m.lo ?? m.v) - span * 0.6), max: Math.ceil(Math.max(m.v, m.hi ?? m.v) + span * 0.6),
        lo: m.lo, hi: m.hi, unit: m.unit, word: m.word, tone: m.tone, tint: TINT[key] })}`
    : `<div class="info-head"><div><div class="k">${m.title}</div><b>${m.v}</b><small>${m.unit}</small></div><span class="pill tone-${m.tone}">${m.word}</span></div>`;
  openSheet(`${head}
    ${m.sub ? `<p class="info-sub">${esc(m.sub)}</p>` : ""}
    ${m.pts.length >= 2 ? `<h3>Ostatnie dni</h3><div style="--tint:var(--${key === "hrv" ? "teal" : "rose"}, var(--accent))">${metricChart(m)}</div>` : ""}
    <h3>Co to jest</h3><p>${INFO[key].what}</p>
    <h3>Co to znaczy dziś</h3><p>${ADVICE[m.tone]}</p>`);
}
document.addEventListener("click", (e) => { const b = e.target.closest?.("[data-metric]"); if (b) openMetric(b.dataset.metric); });

function batteryV2(h) {
  if (h.body_battery == null) return "";
  const now = h.body_battery, hi = Math.max(h.body_battery_high || now, now), used = hi - now;
  return `<div class="viz-card bb-card">
    <div class="viz-head"><div><div class="k">Body Battery</div><div class="big">${now}<small>/ 100</small></div></div>
      <div class="viz-side">${used > 0 ? `<div>rano ${hi}</div><div>zużyte ${used}</div>` : ""}</div></div>
    <div class="bb-bar" role="img" aria-label="Body Battery: zostało ${now}, zużyte od rana ${used}">
      <span class="bb-left" style="width:${now}%" data-tip="Zostało ${now}"></span>${used > 0 ? `<span class="bb-used" style="width:${used}%" data-tip="Zużyte od rana: ${used}"></span>` : ""}</div>
    <div class="meter-scale"><span>0</span><span>50</span><span>100</span></div>
</div>`;
}
function recoveryVizV2(h, hist) {
  const ms = ["hrv", "rhr"].map((k) => metricState(k, h, hist)).filter((m) => m && m.pts.length >= 2);
  return `${sleepChart(h, hist)}${ms.length ? `<div class="viz-pair">${ms.map(sparkTile).join("")}</div>` : ""}${uiSq() ? "" : batteryV2(h)}`;
}

// --- a finished ride's heart rate, for the Moc / Tętno switch ---
function hrChartHTML(r) {
  const raw = r.hr_points || [];
  if (!raw.some(Boolean)) return `<p class="muted small">Brak danych tętna w tej jeździe.</p>`;
  // short dropouts of the strap: carry the last reading over, so the line and the area stay one piece
  let lastV = raw.find(Boolean);
  const pts = raw.map((v) => (v ? (lastV = v) : lastV));
  const W = 320, PW = 290, H = 142, top = 12, base = 124, step = r.hr_step_s || 1;
  const vals = pts.filter(Boolean), lo = Math.floor((Math.min(...vals) - 5) / 10) * 10, hi = Math.ceil((Math.max(...vals) + 5) / 10) * 10;
  const x = (i) => (i / Math.max(1, pts.length - 1)) * PW, y = (v) => base - (v - lo) / (hi - lo) * (base - top);
  let line = "", pen = false;
  pts.forEach((v, i) => { if (v) { line += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true; } else pen = false; });
  const first = pts.findIndex(Boolean), lastI = pts.length - 1 - [...pts].reverse().findIndex(Boolean);
  const area = `${line} L${x(lastI).toFixed(1)},${base} L${x(first).toFixed(1)},${base} Z`;
  const grid = []; for (let g = Math.ceil(lo / 20) * 20; g <= hi; g += 20) grid.push(g);
  const iMax = pts.indexOf(Math.max(...vals)), avg = r.hr_avg;
  const bins = 32, per = Math.ceil(pts.length / bins);
  const hits = Array.from({ length: Math.ceil(pts.length / per) }, (_, b) => {
    const chunk = pts.slice(b * per, (b + 1) * per).filter(Boolean);
    if (!chunk.length) return "";
    const v = Math.round(chunk.reduce((a, c) => a + c, 0) / chunk.length), t = Math.floor(b * per * step / 60);
    return `<rect x="${x(b * per).toFixed(1)}" y="0" width="${(PW / bins + 1).toFixed(1)}" height="${base}" fill="transparent" data-tip="${t}′: ${v} bpm"/>`;
  }).join("");
  const mins = Math.round(pts.length * step / 60);
  return `<svg class="chart hr-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Tętno w trakcie jazdy: średnio ${avg}, maksymalnie ${r.hr_max} bpm">
      ${grid.map((g) => `<line x1="0" x2="${PW}" y1="${y(g).toFixed(1)}" y2="${y(g).toFixed(1)}" class="zline"/><text x="${PW + 4}" y="${(y(g) + 3.5).toFixed(1)}" class="zlabel">${g}</text>`).join("")}
      <path d="${area}" class="hr-area"/><path d="${line}" class="hr-line"/>
      ${avg ? `<line x1="0" x2="${PW}" y1="${y(avg).toFixed(1)}" y2="${y(avg).toFixed(1)}" class="ref"/><text x="2" y="${(y(avg) - 4).toFixed(1)}" class="ref-label">śr. ${avg}</text>` : ""}
      <circle cx="${x(iMax).toFixed(1)}" cy="${y(pts[iMax]).toFixed(1)}" r="3.5" class="hr-max"/>
      <text x="${Math.min(PW - 2, Math.max(30, x(iMax))).toFixed(1)}" y="${(y(pts[iMax]) - 6).toFixed(1)}" text-anchor="middle" class="val">maks. ${r.hr_max}</text>
      ${hits}
      <line x1="0" x2="${PW}" y1="${base}" y2="${base}" class="baseline"/>
      <text x="0" y="${H - 3}" class="axis">0′</text><text x="${PW}" y="${H - 3}" text-anchor="end" class="axis">${mins}′</text></svg>`;
}
const rideSwitch = () => `<div class="seg ride-seg" role="group" aria-label="Wykres"><button type="button" class="on" data-ride-mode="power" aria-pressed="true">Moc</button><button type="button" data-ride-mode="hr" aria-pressed="false">Tętno</button></div>`;
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-ride-mode]");
  if (!b) return;
  const box = b.closest(".done-card, #history-body, #ride-body"), el = box?.querySelector(".ride-chart");
  b.parentElement.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", x === b); });
  if (!el) return;
  box.querySelector("#done-plan")?.setAttribute("aria-pressed", "false"); box.querySelector("#done-plan")?.classList.remove("on");
  el.dataset.mode = b.dataset.rideMode;
  const r = rideCache.get(el.dataset.ride);
  if (r) el.innerHTML = el.dataset.mode === "hr" ? hrChartHTML(r) : rideChartHTML(r);
});
// --- Garmin recovery time, counted down like on the watch ---
function recoveryLeft(h) {
  if (h?.recovery_min == null) return null;
  const at = h.recovery_at ? new Date(h.recovery_at) : null;
  const passed = at && !isNaN(at) ? Math.max(0, (Date.now() - at) / 60000) : 0;
  return { left: Math.max(0, Math.round(h.recovery_min - passed)), total: h.recovery_min };
}
function recoveryCard(h) {
  const r = recoveryLeft(h);
  if (!r) return "";
  const hrs = Math.ceil(r.left / 60), done = new Date(Date.now() + r.left * 60000);
  const tone = r.left === 0 ? "green" : hrs > 48 ? "red" : hrs > 24 ? "amber" : "green";
  const when = done.toLocaleString("pl-PL", localISO(done) === localISO() ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `<button class="rec-card tone-${tone}" data-recovery-info aria-label="Czas regeneracji: ${r.left ? `${hrs} godzin` : "zregenerowany"}. Szczegóły">
    <div><div class="k">Czas regeneracji</div><div class="big">${r.left ? `${hrs}<small>h</small>` : "Gotowy"}</div></div>
    <div class="rec-side">${r.left ? `<div>pełna regeneracja</div><b>${esc(when)}</b>` : "<div>organizm zregenerowany</div>"}</div>
    <span class="chev-r" aria-hidden="true"></span></button>`;
}
function openRecovery() {
  const r = recoveryLeft(todayData?.sync?.health);
  if (!r) return;
  const hrs = Math.ceil(r.left / 60);
  const tone = r.left === 0 ? "green" : hrs > 48 ? "red" : hrs > 24 ? "amber" : "green";
  openSheet(`${uiGlow() ? `<div class="k sheet-k">Czas regeneracji</div>${bigGauge({ v: Math.min(72, r.left / 60), shown: r.left ? hrs : 0, min: 0, max: 72, unit: "h",
      word: r.left ? "do pełnej regeneracji" : "zregenerowany", tone, tint: `var(--${tone === "green" ? "teal" : tone === "amber" ? "gold" : "rose"})` })}`
    : `<div class="info-head"><div><div class="k">Czas regeneracji</div><b>${r.left ? hrs : 0}</b><small>h</small></div></div>`}
    <h3>Co to jest</h3><p>Garmin liczy, ile godzin organizm potrzebuje do pełnej regeneracji po ostatnich treningach. Po każdej jeździe czas rośnie, potem z godziny na godzinę spada – tak samo jak na zegarku. Dobry sen i spokojny dzień skracają go, stres i krótka noc wydłużają.</p>
    <h3>Co z tym zrobić</h3><p>${hrs > 48 ? "Ponad 2 doby: dziś tylko luźno albo wolne, nawet jeśli w planie jest coś mocniejszego. Trener weźmie to pod uwagę." : hrs > 24 ? "Ponad doba: luźna Z2 jest w porządku, mocne interwały lepiej przesunąć, aż czas spadnie poniżej doby." : r.left ? "Mniej niż doba: możesz trenować zgodnie z planem." : "Organizm jest zregenerowany – to dobry dzień na mocniejszy trening."}</p>
    <p class="muted small">Ostatnia aktualizacja z zegarka: ${esc(fmtTime(todayData.sync.health.recovery_at))}.</p>`);
}
document.addEventListener("click", (e) => { if (e.target.closest?.("[data-recovery-info]")) openRecovery(); });

// "Plan" on the finished-ride card: the planned workout replaces the ride chart in place; Moc / Tętno brings the ride back.
function toggleDonePlan(t) {
  const card = $("#done-plan").closest(".done-card"), el = card.querySelector(".ride-chart"), btn = $("#done-plan");
  const on = btn.getAttribute("aria-pressed") !== "true";
  btn.setAttribute("aria-pressed", on); btn.classList.toggle("on", on);
  card.querySelectorAll("[data-ride-mode]").forEach((x) => { const sel = !on && x.dataset.rideMode === (el.dataset.mode || "power"); x.classList.toggle("on", sel); x.setAttribute("aria-pressed", sel); });
  const r = rideCache.get(el.dataset.ride);
  el.innerHTML = on ? workoutViz({ ...t.plan, ftp: t.ftp }, "chart") || `<p class="muted small">Plan bez wykresu.</p>`
    : r ? (el.dataset.mode === "hr" ? hrChartHTML(r) : rideChartHTML(r)) : "";
}
// "Zobacz trening": the ride with the coach's summary (from Plan → Historia when that's on).
async function openDoneRide(a) {
  const body = $("#history-body");
  body.innerHTML = `<p class="muted">Wczytuję…</p>`;
  $("#history-sheet").showModal();
  let full = a, list = false;
  try { historyRides = await api("/api/history"); full = historyRides.find((r) => String(r.id) === String(a.id)) || a; list = true; } catch { /* history off: ride only */ }
  historyRide(full);
  if (!list) body.querySelector("[data-hist-back]")?.remove();
  const t = todayData;
  if (!t?.plan) return;
  // a switch on top: what was ridden / what was planned
  const back = body.querySelector("[data-hist-back]"), done = document.createElement("div"), plan = document.createElement("div");
  done.className = "dv-done";
  [...body.childNodes].filter((n) => n !== back).forEach((n) => done.appendChild(n));
  const pp = { ...t.plan, ftp: t.ftp };
  zoomPlans.today = pp;
  plan.className = "dv-plan"; plan.hidden = true; plan.dataset.zoomPlan = "today";
  plan.innerHTML = `<p class="muted small">Co było w planie</p><h2 class="sheet-title">${esc(cleanTitle(t.plan.title))}</h2>
    ${workoutTotal(pp) ? `<div class="plan-meta">${dur(workoutTotal(pp))}</div>` : ""}
    ${feature("plan_v2") ? `<div class="zoom-wrap">${zoomBox(pp)}${workoutViz(pp, "details")}</div>` : workoutViz(pp, "all")}
    <h3>Opis trenera</h3>${planDescHTML({ ...t.plan, date: t.plan.date || localISO() })}`;
  const seg = document.createElement("div");
  seg.className = "seg dv-seg"; seg.setAttribute("role", "group"); seg.setAttribute("aria-label", "Widok");
  seg.innerHTML = `<button type="button" class="on" data-dv="done" aria-pressed="true">Zrobione</button><button type="button" data-dv="plan" aria-pressed="false">Plan</button>`;
  body.append(seg, done, plan);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-dv]");
  if (!b) return;
  const body = b.closest("#history-body");
  b.parentElement.querySelectorAll("button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", x === b); });
  body.querySelector(".dv-done").hidden = b.dataset.dv !== "done";
  body.querySelector(".dv-plan").hidden = b.dataset.dv !== "plan";
});

// --- first launch: a short questionnaire; the coach turns it into a profile, goals and a first week ---
function welcomeHTML() {
  return `<section class="welcome">
    <h2>Cześć! Poznajmy się</h2>
    <p>Kilka odpowiedzi wystarczy, żeby trener ułożył pierwszy tydzień. Wszystko możesz później zmienić na czacie.</p>
    <form id="welcome-form" class="stack panel">
      <label for="w-name">Imię</label><input id="w-name" autocomplete="given-name">
      <div class="grid2">
        <div class="stack"><label for="w-ftp">FTP <span class="hint">jeśli znasz</span></label><input id="w-ftp" inputmode="numeric" placeholder="np. 250 W"></div>
        <div class="stack"><label for="w-weight">Waga</label><input id="w-weight" inputmode="decimal" placeholder="np. 75 kg"></div>
      </div>
      <label for="w-goals">Twój cel</label>
      <textarea id="w-goals" required placeholder="np. FTP 280 W do kwietnia, schudnąć 4 kg, ukończyć maraton MTB"></textarea>
      <label for="w-hours">Ile czasu masz na trening?</label>
      <input id="w-hours" placeholder="np. 6-8 h tygodniowo, 4 dni, wieczorami">
      <label for="w-devices">Sprzęt</label>
      <input id="w-devices" placeholder="np. Garmin Edge, zegarek, trenażer, pomiar mocy">
      <label for="w-strengths">W czym jesteś mocny?</label>
      <input id="w-strengths" placeholder="np. długie podjazdy, równe tempo">
      <label for="w-limiters">Co Ci najbardziej przeszkadza?</label>
      <input id="w-limiters" placeholder="np. odpadam przy szarpaniu tempa">
      <label for="w-races">Starty w sezonie <span class="hint">nazwa i data</span></label>
      <textarea id="w-races" placeholder="np. Maraton Kraków 14.06, kryterium 20.08"></textarea>
      <label for="w-life">Coś jeszcze? <span class="hint">praca, rodzina, zdrowie</span></label>
      <input id="w-life">
      <button type="submit">Zacznij z trenerem</button>
      <p class="error" id="w-err" hidden></p>
    </form></section>`;
}

function bindWelcome() {
  $("#welcome-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true; btn.textContent = "Zapisuję…";
    const v = (id) => $(id).value;
    try {
      await api("/api/onboarding", { method: "POST", body: JSON.stringify({
        name: v("#w-name"), ftp: v("#w-ftp"), weight: v("#w-weight"), goals: v("#w-goals"), hours: v("#w-hours"),
        devices: v("#w-devices"), strengths: v("#w-strengths"), limiters: v("#w-limiters"), races: v("#w-races"), life: v("#w-life"),
      }) });
      showBusy();
      showTab("chat");
    } catch (err) { btn.disabled = false; btn.textContent = "Zacznij z trenerem"; $("#w-err").textContent = err.message; $("#w-err").hidden = false; }
  });
}

// --- Plan & profile ---
// --- plan_v2: this week's score, and zooming the chart to a step of the list ---
const zoomPlans = {};
function weekHTML(w) {
  if (uiSq()) {
    const pct = w.planned_tss ? Math.round(w.tss / w.planned_tss * 100) : 0, d = (x) => new Date(x + "T12:00:00").toLocaleDateString("pl-PL", { day: "numeric", month: "short" });
    return `<section class="sq-card sq-week sq-static" aria-label="Ten tydzień">
      <div class="sq-head"><div><h2>Ten tydzień</h2><p>${d(w.start)} – ${d(w.end)}</p></div><span class="sq-pct">${pct}<small>%</small></span></div>
      <div class="sq-big"><p><b ${uiSp() ? "" : `data-count="${w.tss}"`}>${uiSp() ? dotNum(w.tss) : w.tss}</b><small>${w.planned_tss ? `/${w.planned_tss}` : ""} TSS</small></p><em>${w.rides} ${w.planned_rides ? `z ${w.planned_rides} ` : ""}jazd · ${hm(w.min * 60)}</em></div>
      ${weekSegs(w)}</section>`;
  }
  const pct = w.planned_tss ? Math.round(w.tss / w.planned_tss * 100) : 0;
  const tone = !w.planned_tss ? "" : pct >= 85 ? "green" : pct >= 50 ? "amber" : "";
  return `<section class="week-card" aria-label="Ten tydzień">
    <div class="wk-top"><div><div class="k">Ten tydzień</div>
      <div class="big">${w.tss}${w.planned_tss ? `<small>/ ${w.planned_tss} TSS</small>` : "<small>TSS</small>"}</div></div>
      <div class="wk-side"><div><b>${w.rides}</b>${w.planned_rides ? ` z ${w.planned_rides}` : ""} ${w.rides === 1 && !w.planned_rides ? "jazda" : "jazd"}</div>${w.min ? `<div>${hm(w.min * 60)}</div>` : ""}</div></div>
    ${w.planned_tss ? `<div class="wk-bar" role="img" aria-label="${pct}% planu tygodnia"><span class="${tone ? `tone-${tone}` : ""}" style="width:${Math.min(100, pct)}%"></span></div>
      <div class="wk-foot"><span>${pct}% planu</span><span>${new Date(w.start + "T12:00:00").toLocaleDateString("pl-PL", { day: "numeric", month: "short" })} – ${new Date(w.end + "T12:00:00").toLocaleDateString("pl-PL", { day: "numeric", month: "short" })}</span></div>` : ""}
  </section>`;
}
const zoomBox = (p) => `<div class="zoom-chart" data-sel="">${workoutViz(p, "chart")}<p class="zoom-hint">Dotknij kroku, żeby go przybliżyć, albo przytrzymaj i przesuwaj po liście.</p></div>`;
function zoomStep(li, toggle = true) {
  const host = li.closest("[data-zoom-plan]"), box = host?.querySelector(".zoom-chart");
  const p = zoomPlans[host?.dataset.zoomPlan];
  if (!box || !p) return;
  const key = li.dataset.step, off = toggle && box.dataset.sel === key;
  const [top, child] = key.split(".").map(Number);
  box.dataset.sel = off ? "" : key;
  box.innerHTML = workoutViz(p, "chart", off ? null : { top, child: Number.isNaN(child) || child === undefined ? null : child })
    + (off ? `<p class="zoom-hint">Dotknij kroku, żeby go przybliżyć, albo przytrzymaj i przesuwaj po liście.</p>`
      : `<button type="button" class="linkish zoom-reset">Pokaż cały trening</button>`);
  host.querySelectorAll(".steps-list .on").forEach((x) => x.classList.remove("on"));
  if (!off) li.classList.add("on");
}
let scrubbing = false, scrubEnded = 0;
document.addEventListener("click", (e) => {
  if (e.target.closest?.(".zoom-reset")) {
    const host = e.target.closest("[data-zoom-plan]"), on = host.querySelector(".steps-list .on");
    if (on) zoomStep(on);
    return;
  }
  const li = e.target.closest?.(".steps-list [data-step]");
  if (!li || !feature("plan_v2") || Date.now() - scrubEnded < 400) return;
  zoomStep(li);
});
// Press and hold a step, then slide along the list: the zoom follows the finger.
(() => {
  let timer = null, sx = 0, sy = 0, lastKey = "";
  document.addEventListener("touchstart", (e) => {
    const li = e.target.closest?.(".steps-list [data-step]");
    if (!li || !feature("plan_v2") || !li.closest("[data-zoom-plan]")?.querySelector(".zoom-chart")) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    timer = setTimeout(() => {
      timer = null; scrubbing = true; lastKey = li.dataset.step;
      li.closest(".steps-list").classList.add("scrubbing"); zoomStep(li, false);
    }, 320);
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (scrubbing) {
      e.preventDefault();
      const el = document.elementFromPoint(t.clientX, t.clientY)?.closest?.(".steps-list [data-step]");
      if (el && el.dataset.step !== lastKey) { lastKey = el.dataset.step; zoomStep(el, false); }
    } else if (timer && (Math.abs(t.clientY - sy) > 8 || Math.abs(t.clientX - sx) > 8)) { clearTimeout(timer); timer = null; }
  }, { passive: false });
  const end = () => {
    clearTimeout(timer); timer = null;
    if (!scrubbing) return;
    scrubbing = false; scrubEnded = Date.now();
    document.querySelectorAll(".steps-list.scrubbing").forEach((x) => x.classList.remove("scrubbing"));
  };
  document.addEventListener("touchend", end); document.addEventListener("touchcancel", end);
})();

async function loadPlans() {
  const box = $("#plans");
  const v2 = feature("plan_v2");
  const [plans, week] = await Promise.all([api("/api/plans"), v2 ? api("/api/week").catch(() => null) : null]);
  for (const p of plans) zoomPlans[p.date] = p;
  if (!plans.length) { box.innerHTML = '<p class="muted">Plan jest pusty. Napisz na czacie: „Ułóż plan na ten tydzień”.</p>'; return; }
  const today = localISO(), showDone = feature("plan_done");
  const dayHTML = (p) => {
    const d = new Date(p.date + "T12:00:00");
    const total = workoutTotal(p);
    const chart = workoutViz(p, "chart");
    const rest = !((p.details ? JSON.parse(p.details) : {}).planned_tss > 0) && !total;
    // Past days get a compact row with a verdict after the title: green ✓ done, orange ! only partly done, red ✕ missed or far too short.
    const planned = (p.details ? JSON.parse(p.details) : {}).planned_tss || 0;
    let verdict = null;
    if (showDone && p.done) {
      const r = Math.max(total ? (p.done.min || 0) * 60 / total : 0, planned && p.done.tss ? p.done.tss / planned : 0);
      verdict = r >= 0.75 || (!total && !planned) ? "ok" : r >= 0.4 ? "part" : "bad";
    } else if (showDone && p.date < today && !rest) verdict = "missed";
    const V = { ok: ["✓", "Zrobione"], part: ["!", "Zrobione częściowo"], bad: ["✕", "Zrobione dużo krócej niż w planie"], missed: ["✕", "Nie zrobione"] };
    const icon = verdict ? `<span class="plan-verdict v-${verdict}" role="img" aria-label="${V[verdict][1]}">${V[verdict][0]}</span>` : "";
    const compact = !!verdict;
    return `<details class="plan-day ${p.date === today ? "today" : ""} ${compact ? "compact" : ""} ${verdict === "missed" ? "missed" : ""}" data-zoom-plan="${p.date}">
      <summary>
        <div class="plan-date"><div class="d">${d.getDate()}</div><div class="w">${esc(d.toLocaleDateString("pl-PL", { weekday: "short" }))}</div></div>
        <div class="plan-body"><div class="title">${esc(cleanTitle(p.title))}${icon}</div>
          ${compact ? "" : `${total ? `<div class="plan-meta">${dur(total)}</div>` : ""}${planBadges(p)}${chart}`}</div>
        <span class="chev" aria-hidden="true"></span>
      </summary>
      <div class="plan-detail">${chart ? `<h4>Przebieg treningu</h4>${v2 ? `<div class="zoom-wrap">${zoomBox(p)}${workoutViz(p, "details")}</div>` : workoutViz(p, "details")}` : ""}
        <h4>Opis trenera</h4>${planDescHTML(p)}</div>
    </details>`;
  };
  const past = plans.filter((p) => p.date < today), next = plans.filter((p) => p.date >= today);
  const doneN = past.filter((p) => p.done).length;
  setTimeout(() => uiSq() && animateIn(box), 0);
  box.innerHTML = (v2 && week ? weekHTML(week) : "") + (past.length ? `<details class="plan-past"><summary><span>Wcześniej w tym tygodniu</span><em>${doneN ? `✓ ${doneN} ${doneN === 1 ? "jazda" : doneN < 5 ? "jazdy" : "jazd"}` : ""}</em><span class="chev" aria-hidden="true"></span></summary>${past.map(dayHTML).join("")}</details>` : "")
    + next.map(dayHTML).join("");
}

async function loadProfile() {
  loadConnections();
  loadUpdate();
  loadClaude();
  loadTP();
  updatePushStatus();
  loadPushPrefs().catch(console.warn);
  loadSecurity();
  const { profile } = await api("/api/profile");
  const inline = feature("plan_history");  // history moved to Plan, so Profil shows what the coach knows directly
  $("#knows-inline").hidden = !inline; $("#acts-group").hidden = inline; $("#knows-group").hidden = inline;
  $(inline ? "#profile-inline" : "#profile").innerHTML = profileHTML(profile);
  const ftp = profile.match(/FTP[^\n:]*:\s*\**\s*(\d{2,3})\s*W/i);
  setStatus("knows", ftp ? `FTP ${ftp[1]} W` : "");
}

// --- what the coach knows: key numbers on top, then each profile section as its own card ---
function profileHTML(text) {
  const pick = (re) => { const m = text.match(re); return m ? m[1].replace(".", ",") : null; };
  const facts = [
    ["FTP", pick(/FTP[^\n:]*:\s*\**\s*(\d{2,3})\s*W/i), "W"],
    ["Waga", pick(/Waga[^\n:]*:\s*\**\s*(\d{2,3}(?:[.,]\d)?)\s*kg/i), "kg"],
    ["VO2max", (text.match(/VO2max[^\n]*/i)?.[0].replace(/\([^)]*\)/g, "").match(/\b\d{2},\d\b/g) || []).pop() || null, ""],
    [uiSq() ? "HR max" : "Tętno maks.", pick(/[Tt]ętno maks[^\n:]*:\s*\**\s*(\d{3})/), "bpm"],
  ].filter(([, v]) => v);
  const sections = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (/^#\s/.test(line)) continue;  // document title
    const h = line.match(/^#{2,3}\s+(.*)/);
    if (h) { cur = { title: h[1].replace(/\s*\(.*?\)\s*$/, ""), body: [] }; sections.push(cur); continue; }
    if (cur) cur.body.push(line); else if (line.trim()) (sections[0] ||= { title: "Ogólne", body: [] }).body.push(line);
  }
  const count = (s) => s.body.filter((l) => /^\s*[-•*]|^\s*\d+[.)]/.test(l)).length;
  return `${facts.length ? `<div class="facts">${facts.map(([k, v, u]) => `<div><span>${k}</span><b>${v}</b><small>${u}</small></div>`).join("")}</div>` : ""}
    <div class="psections">${sections.filter((s) => s.body.join("").trim()).map((s) => `<details class="psec">
      <summary><span>${esc(s.title)}</span>${count(s) ? `<em>${count(s)}</em>` : ""}</summary>
      <div class="prose">${factList(s.body)}</div></details>`).join("")}</div>
    <p class="muted small">Trener sam aktualizuje te informacje, gdy piszesz mu coś nowego.</p>`;
}

// A profile bullet like "- Waga: 75 kg ..." becomes a small heading ("Waga") with the text under it.
function factList(lines) {
  const html = md(lines.join("\n"));
  return html.replace(/<li>(?:<strong>)?([^<:]{2,42}?)(?:<\/strong>)?:\s*/g, (m, label) => `<li><span class="lbl">${label.replace(/\*\*/g, "")}</span>`);
}

// --- app version: a small note at the bottom of Ustawienia; updates install themselves ---
async function loadUpdate() {
  const box = $("#version-note");
  let u;
  try { u = await api("/api/update"); } catch { box.textContent = ""; return; }
  if (!u.available) { box.textContent = `Wersja ${u.current}${u.mode === "git" ? ", aktualizuje się sama" : ""}`; return; }
  box.innerHTML = `Wersja ${esc(u.current)}. Dostępna nowa wersja. <button class="linkish" id="upd-apply">Aktualizuj teraz</button>`;
  $("#upd-apply").addEventListener("click", async (e) => {
    const btn = e.currentTarget; btn.disabled = true; btn.textContent = "Aktualizuję…";
    try {
      await api("/api/update/apply", { method: "POST" });
      box.textContent = "Zaktualizowano. Aplikacja uruchamia się ponownie…";
      for (let i = 0; i < 60; i++) {  // wait for the restarted server, then load the new code
        await new Promise((ok) => setTimeout(ok, 2000));
        try { const res = await fetch("/", { cache: "no-store" }); if (res.ok) { location.reload(); return; } } catch {}
      }
    } catch (err) { btn.disabled = false; btn.textContent = "Aktualizuj teraz"; flash(err.message, true); }
  });
}

// --- connections: Garmin Connect + Strava, and the synced data ---
let garminStep = "login";  // login | mfa
let lastHistory = [];

function healthHTML(h) {
  const tile = (k, v, unit, sub) => v ? `<div class="tile"><div class="k">${k}</div><div class="v${typeof v === "string" && /[a-z]/i.test(v) ? " word" : ""}">${v}${unit ? `<small>${unit}</small>` : ""}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>` : "";
  const low = (x) => esc(String(x).replace(/_\d+$/, "").replace(/_/g, " ").toLowerCase());
  const tiles = [
    tile("Sen", h.sleep_h, "h", h.sleep_score ? `wynik ${h.sleep_score}` : ""),
    tile("HRV", h.hrv_ms, "ms", [h.hrv_weekly_ms && `tydzień ${h.hrv_weekly_ms}`, h.hrv_status && low(h.hrv_status)].filter(Boolean).join(", ")),
    tile("Tętno spoczynkowe", h.resting_hr, "bpm", ""),
    tile("Body Battery", h.body_battery, "", h.body_battery_high ? `max dziś ${h.body_battery_high}` : ""),
    tile("Gotowość Garmin", h.readiness_score, "", h.readiness_level ? low(h.readiness_level) : ""),
    tile("Stres", h.stress_avg, "", "średnio"),
    tile("Status treningowy", h.training_status ? low(h.training_status) : "", "", h.acute_load ? `obciążenie ${h.acute_load}` : ""),
    tile("VO2max", h.vo2max, "", ""),
  ].filter(Boolean);
  return tiles.length ? `<div class="tiles">${tiles.join("")}</div>` : '<p class="muted">Brak danych na dziś. Zegarek pewnie jeszcze się nie zsynchronizował.</p>';
}

function flash(text, isError = false) {
  const f = $("#conn-flash");
  f.textContent = text; f.hidden = false; f.classList.toggle("error", isError);
}

async function loadConnections() {
  let c;
  try { c = await api("/api/connections"); } catch (e) { flash(`Nie udało się wczytać połączeń: ${e.message}`, true); return; }
  const g = c.garmin, st = c.strava;

  if (g.connected) {
    $("#garmin-box").innerHTML = `<div class="connected"><p>Połączono${g.name ? ` jako ${esc(g.name)}` : ""}</p>
      <button class="danger small-btn" id="garmin-off">Rozłącz</button></div>`;
    $("#garmin-off").addEventListener("click", (e) => confirmClick(e.target, "Na pewno rozłączyć?", async () => {
      await api("/api/garmin/disconnect", { method: "POST" }); garminStep = "login"; loadConnections();
    }));
  } else if (garminStep === "mfa") {
    $("#garmin-box").innerHTML = `<form id="garmin-form" class="stack">
      <label for="g-code">Kod z e-maila lub aplikacji Garmin</label>
      <input id="g-code" inputmode="numeric" autocomplete="one-time-code" required>
      <button type="submit">Potwierdź kod</button>
      <button type="button" class="ghost" id="g-back">Wróć</button>
      <p class="error" id="g-err" hidden></p></form>`;
    $("#g-back").addEventListener("click", () => { garminStep = "login"; loadConnections(); });
    $("#garmin-form").addEventListener("submit", (e) => garminSubmit(e, "/api/garmin/mfa", { code: $("#g-code").value }));
    $("#g-code").focus();
  } else {
    $("#garmin-box").innerHTML = `<form id="garmin-form" class="stack">
      <label for="g-email">E-mail konta Garmin</label>
      <input id="g-email" type="email" autocomplete="username" required>
      <label for="g-pass">Hasło</label>
      <input id="g-pass" type="password" autocomplete="current-password" required>
      <button type="submit">Połącz z Garmin</button>
      <p class="muted small">Hasło nie jest zapisywane. Aplikacja zachowuje tylko token dostępu na Twoim serwerze. Jeśli masz weryfikację dwuetapową, za chwilę poprosimy o kod.</p>
      <p class="error" id="g-err" hidden></p></form>`;
    $("#garmin-form").addEventListener("submit", (e) => garminSubmit(e, "/api/garmin/login", { email: $("#g-email").value, password: $("#g-pass").value }));
  }

  if (st.connected) {
    $("#strava-box").innerHTML = `<div class="connected"><p>Połączono${st.name ? ` jako ${esc(st.name)}` : ""}</p>
      <button class="danger small-btn" id="strava-off">Rozłącz</button></div>`;
    $("#strava-off").addEventListener("click", (e) => confirmClick(e.target, "Na pewno rozłączyć?", async () => {
      await api("/api/strava/disconnect", { method: "POST" }); loadConnections();
    }));
  } else if (st.configured) {
    $("#strava-box").innerHTML = `<div class="row-btns"><button id="strava-on">Połącz ze Stravą</button>
      <button class="ghost" id="strava-keys">Zmień klucze</button></div><p class="error" id="s-err" hidden></p>`;
    $("#strava-on").addEventListener("click", async () => {
      try { goToStrava((await api("/api/strava/authorize")).url); }
      catch (e) { $("#s-err").textContent = e.message; $("#s-err").hidden = false; }
    });
    $("#strava-keys").addEventListener("click", () => stravaKeysForm(st));
  } else {
    stravaKeysForm(st);
  }

  if (c.wahoo) renderWahoo(c.wahoo);
  setStatus("garmin", g.connected ? "Połączono" : "Niepołączony", g.connected);
  setStatus("strava", st.connected ? "Połączono" : "Niepołączona", st.connected);
  api("/api/dev").then((d) => setStatus("dev", d.enabled ? "Włączony" : "", d.enabled)).catch(() => {});
  api("/api/checkin/settings").then((c) => {
    $("#li-stats").hidden = c.home || !c.active;  // the author's own install receives the check-ins, it doesn't send any
    setStatus("stats", c.enabled ? "Włączone" : "Wyłączone", false);
  }).catch(() => {});
  renderActs(c.sync);
  lastHistory = c.history;
}

function setStatus(key, text, ok) {
  const el = $(`#st-${key}`);
  if (el) { el.textContent = text; el.classList.toggle("ok", !!ok); }
}

// --- Profile: recent rides as a short list; details open in a sheet ---
let shownActs = [];
function renderActs(s) {
  const box = $("#acts-box");
  if (!s) { box.innerHTML = '<p class="muted">Jeszcze nic nie pobrano. Połącz Garmin lub Stravę.</p>'; return; }
  // Garmin has priority: the same ride is usually on both, so Strava is shown only without Garmin.
  shownActs = (s.garmin_activities?.length ? s.garmin_activities : s.strava_activities || [])
    .slice().sort((a, b) => String(b.start).localeCompare(String(a.start))).slice(0, 8);
  const when = (a) => a.start ? new Date(a.start.replace(" ", "T")).toLocaleString("pl-PL", { weekday: "short", day: "numeric", month: "short" }) : "";
  let html = shownActs.length ? `<ul class="act-list">${shownActs.map((a, i) => `<li><button data-act="${i}" aria-label="${esc(a.name || "Trening")}, szczegóły">
      <span class="a-t">${esc(a.name || "Trening")}</span>
      <span class="a-m">${esc(when(a))}${a.min ? ` · ${num(a.min)} min` : ""}</span>
      <span class="plus" aria-hidden="true">+</span></button></li>`).join("")}</ul>`
    : '<p class="muted">Brak treningów z ostatnich dni.</p>';
  for (const [src, err] of Object.entries(s.errors || {})) html += `<p class="error">Błąd ${src === "strava" ? "Strava" : "Garmin"}: ${esc(err)}</p>`;
  box.innerHTML = html + `<p class="updated">Synchronizacja ${esc(fmtTime(s.synced))}, co 30 minut.</p>`;
}

function openRide(a) {
  const when = a.start ? new Date(a.start.replace(" ", "T")).toLocaleString("pl-PL", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) : "";
  const bike = /cycl|ride|bik/i.test(a.type || "");
  const stat = (v, u, k) => v ? `<div><p><b>${num(v)}</b>${u ? `<small>${u}</small>` : ""}</p><span>${k}</span></div>` : "";
  $("#ride-body").innerHTML = `<p class="muted small">${esc(when)}</p><h2 id="ride-title" class="sheet-title">${esc(a.name || "Trening")}</h2>
    <div class="act-stats">${stat(a.min, "min", "czas")}${stat(a.km, "km", "dystans")}${stat(a.np_w || a.avg_w, "W", a.np_w ? "NP" : "średnio")}${stat(a.avg_hr, "bpm", "tętno")}${stat(a.tss, "", "TSS")}</div>
    ${bike ? `<h3>Moc i strefy</h3><div class="ride-chart" data-ride="${esc(a.source)}:${esc(a.id)}"><p class="muted small">Wczytuję wykres…</p></div>` : ""}`;
  $("#ride-sheet").showModal();
  if (bike) loadRideCharts($("#ride-body"));
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-act]");
  if (b) openRide(shownActs[+b.dataset.act]);
  if (e.target.id === "ride-sheet") e.target.close();
});

// --- Plan → Historia: past rides; each opens with its power chart, numbers and the coach's summary from the chat ---
let historyRides = [];
const rideWhen = (a, long) => a.start ? new Date(a.start.replace(" ", "T")).toLocaleString("pl-PL", long
  ? { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" } : { weekday: "short", day: "numeric", month: "short" }) : "";
function shortSummary(text) {
  // The first part of the coach's analysis: its headline and opening paragraph(s), up to the next heading.
  const parts = (text || "").split(/\n(?=#{1,3}\s)/);
  return parts[0].length < 120 && parts[1] ? parts[0] + "\n" + parts[1] : parts[0];
}
async function openHistory() {
  const body = $("#history-body");
  body.innerHTML = `<h2 id="history-title" class="sheet-title">Historia treningów</h2><p class="muted">Wczytuję…</p>`;
  if (!$("#history-sheet").open) $("#history-sheet").showModal();
  try { historyRides = await api("/api/history"); } catch (e) { body.innerHTML += `<p class="error">${esc(e.message)}</p>`; return; }
  historyList();
}
function historyList() {
  $("#history-body").innerHTML = `<h2 id="history-title" class="sheet-title">Historia treningów</h2>` + (historyRides.length
    ? `<ul class="act-list hist-list">${historyRides.map((a, i) => `<li><button data-hist="${i}" aria-label="${esc(a.name || "Trening")}, szczegóły">
        <span class="a-t">${esc(a.name || "Trening")}</span>
        <span class="a-m">${esc(rideWhen(a))}${a.min ? ` · ${num(a.min)} min` : ""}${a.tss ? ` · TSS ${num(a.tss)}` : ""}${a.summary ? ` · <span class="hist-coach">opis trenera</span>` : ""}</span>
        <span class="chev-r" aria-hidden="true"></span></button></li>`).join("")}</ul>`
    : '<p class="muted">Brak jazd. Połącz Garmin lub Stravę w Ustawieniach.</p>');
  $("#history-sheet").scrollTop = 0;
}
function historyRide(a) {
  const stat = (v, u, k) => v ? `<div><p><b>${num(v)}</b>${u ? `<small>${u}</small>` : ""}</p><span>${k}</span></div>` : "";
  const short = a.summary ? shortSummary(a.summary) : "";
  $("#history-body").innerHTML = `<button class="linkish hist-back" data-hist-back><span class="chev-l" aria-hidden="true"></span>Historia</button>
    <p class="muted small">${esc(rideWhen(a, true))}</p><h2 id="history-title" class="sheet-title">${esc(a.name || "Trening")}</h2>
    <div class="act-stats">${stat(a.min, "min", "czas")}${stat(a.km, "km", "dystans")}${stat(a.np_w || a.avg_w, "W", a.np_w ? "NP" : "średnio")}${stat(a.avg_hr, "bpm", "tętno")}${stat(a.tss, "", "TSS")}</div>
    ${a.source === "wahoo" ? "" : `<h3>${feature("today_layout") ? "Wykres" : "Moc i strefy"}</h3>${feature("today_layout") ? rideSwitch() : ""}<div class="ride-chart" data-ride="${esc(a.source)}:${esc(a.id)}"><p class="muted small">Wczytuję wykres…</p></div>`}
    <h3>Podsumowanie trenera</h3>${a.summary
      ? `<div class="prose hist-summary">${md(short)}</div>${short.length < a.summary.length ? `<details class="more"><summary>Całe podsumowanie</summary><div class="prose">${md(a.summary.slice(short.length))}</div></details>` : ""}`
      : '<p class="muted">Trener nie opisał tej jazdy na czacie.</p>'}`;
  $("#history-sheet").scrollTop = 0;
  loadRideCharts($("#history-body"));
}
$("#history-btn").addEventListener("click", openHistory);
document.addEventListener("click", (e) => {
  const h = e.target.closest?.("[data-hist]");
  if (h) historyRide(historyRides[+h.dataset.hist]);
  if (e.target.closest?.("[data-hist-back]")) historyList();
  if (e.target.id === "history-sheet") e.target.close();
});

// --- Developer mode: diagnostics behind a password (checked on the server) ---
async function loadDev() {
  const box = $("#dev-box");
  let d;
  try { d = await api("/api/dev"); } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
  setStatus("dev", d.enabled ? "Włączony" : "", d.enabled);
  if (!d.enabled) {
    box.innerHTML = `<div class="panel"><form id="dev-form" class="stack">
      <label for="dev-pw">Hasło dewelopera</label>
      <input id="dev-pw" type="password" autocomplete="off" required>
      <button type="submit">Włącz tryb deweloperski</button>
      <p class="error" id="dev-err" hidden></p></form></div>`;
    $("#dev-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector("button"); btn.disabled = true;
      try { await api("/api/dev/unlock", { method: "POST", body: JSON.stringify({ password: $("#dev-pw").value }) }); loadDev(); loadFeatures(); }
      catch (err) { $("#dev-err").textContent = err.message; $("#dev-err").hidden = false; btn.disabled = false; }
    });
    return;
  }
  const u = d.usage_today, k = (n) => num(Math.round(n / 100) / 10) + "k";
  const row = (a, b) => `<div><dt>${a}</dt><dd>${b}</dd></div>`;
  box.innerHTML = `<div class="panel"><h3>System</h3><dl class="dev-grid">
      ${row("Wersja", `${esc(d.version)} (${esc(d.commit)})`)}${row("Aktualizacje", esc(d.update_mode))}
      ${row("Silnik", esc(d.engine))}${row("Model", esc(d.model))}
      ${row("Trener pracuje", d.busy ? "tak" : "nie")}${row("Działa od", `${num(d.uptime_min)} min`)}
      ${row("Python", esc(d.python))}${row("System", esc(d.os))}
      ${row("Strefa czasowa", esc(d.timezone))}${row("Baza danych", `${num(d.db_mb)} MB`)}</dl></div>
    <div class="panel"><h3>Tokeny dzisiaj</h3><dl class="dev-grid">
      ${row("Zapytania", num(u.runs))}${row("Wejście", k(u.in))}${row("Cache odczyt", k(u.cache_read))}
      ${row("Cache zapis", k(u.cache_write))}${row("Wyjście", k(u.out))}</dl></div>
    <div class="panel"><h3>Nowe funkcje</h3>
      <p class="muted small">Widzisz je tylko Ty (w trybie deweloperskim). Pozostali zobaczą je dopiero po wydaniu.</p>
      <div class="toggles">${d.features.map((f) => `<label class="toggle"><span><b>${esc(f.title)}</b>${f.released ? " <small class=\"muted\">wydane</small>" : ""}<br><small class="muted">${esc(f.desc)}</small></span>
        <input type="checkbox" role="switch" data-feature="${esc(f.key)}" ${f.on ? "checked" : ""} ${f.released ? "disabled" : ""}><i aria-hidden="true"></i></label>`).join("") || '<p class="muted">Brak niewydanych zmian.</p>'}</div></div>
    <div class="panel"><h3>Użytkownicy: ${d.users.length}</h3>
      <ul class="dev-users">${d.users.map((u) => `<li><div><strong>${u.me ? "Ty" : esc(u.name || "Bez imienia")}</strong>
        <span class="muted small">${esc(u.claude)} · wersja ${esc(u.version)}</span></div>
        <div class="du-r"><span>${num(u.replies_week)} odp. / 7 dni</span>
        <span class="muted small">aktywny ${esc(u.last_active || "–")}${u.me ? "" : `, zgłoszenie ${esc(fmtTime(u.seen))}`}</span>
        ${u.me ? "" : `<button class="ghost small-btn" data-forget="${esc(u.id)}">Usuń</button>`}</div></li>`).join("")}</ul>
      <p class="muted small">${d.home ? "Inne instalacje zgłaszają się raz dziennie, gdy ten Mac jest włączony. Osoby, które wyłączyły wysyłanie, nie są tu widoczne." : "Ta instalacja wysyła statystyki autorowi – listę wszystkich widzi tylko on."}</p></div>
    <div class="panel"><h3>Zadania w tle</h3><dl class="dev-grid">
      ${d.jobs.map((j) => row(esc(j.id), `następne ${esc(j.next)}`)).join("")}</dl>
      <div class="row-btns dev-actions">
        <button class="ghost small-btn" data-dev-run="sync">Synchronizuj</button>
        <button class="ghost small-btn" data-dev-run="activities">Nowe treningi</button>
        <button class="ghost small-btn" data-dev-run="morning">Raport poranny</button>
        <button class="ghost small-btn" data-dev-run="updates">Aktualizacja</button>
      </div><p class="muted small" id="dev-msg">Raport poranny zużywa tokeny i wysyła powiadomienie.</p></div>
    <div class="panel"><div class="group-head"><h3>Log</h3><button class="ghost small-btn" id="dev-refresh">Odśwież</button></div>
      <pre class="dev-log">${esc(d.log.join("\n")) || "Pusto."}</pre></div>
    <button class="danger" id="dev-off">Wyłącz tryb deweloperski</button>`;
  const log = box.querySelector(".dev-log"); log.scrollTop = log.scrollHeight;
  $("#dev-refresh").addEventListener("click", loadDev);
  $("#dev-off").addEventListener("click", async () => { await api("/api/dev/lock", { method: "POST" }); loadDev(); loadFeatures(); });
  box.querySelectorAll("[data-feature]").forEach((c) => c.addEventListener("change", async () => {
    await api("/api/dev/features", { method: "POST", body: JSON.stringify({ key: c.dataset.feature, on: c.checked }) });
    loadFeatures();
  }));
  box.querySelectorAll("[data-forget]").forEach((b) => b.addEventListener("click", () => confirmClick(b, "Na pewno?", async () => {
    await api(`/api/dev/users/${b.dataset.forget}`, { method: "DELETE" }); loadDev();
  })));
  box.querySelectorAll("[data-dev-run]").forEach((b) => b.addEventListener("click", async () => {
    try { $("#dev-msg").textContent = (await api(`/api/dev/run/${b.dataset.devRun}`, { method: "POST" })).ok; }
    catch (e) { $("#dev-msg").textContent = e.message; }
  }));
}

// --- Statystyki dla autora: what this install reports once a day, with a switch ---
async function loadStats() {
  const box = $("#stats-box");
  let c;
  try { c = await api("/api/checkin/settings"); } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
  setStatus("stats", c.enabled ? "Włączone" : "Wyłączone", false);
  const s = c.sends;
  box.innerHTML = `<p><strong>${c.enabled ? "Wysyłanie jest włączone" : "Wysyłanie jest wyłączone"}</strong></p>
    <p class="muted small">Wysyłane dane: imię z profilu (${esc(s.name || "brak")}), ostatni dzień korzystania (${esc(s.last_active || "–")}),
    liczba odpowiedzi trenera w tym tygodniu (${num(s.replies_week)}), sposób połączenia z Claude (${esc(s.claude)}) i wersja aplikacji.</p>
    <button id="stats-toggle" class="${c.enabled ? "ghost" : ""}">${c.enabled ? "Wyłącz wysyłanie" : "Włącz wysyłanie"}</button>`;
  $("#stats-toggle").addEventListener("click", async () => {
    await api("/api/checkin/settings", { method: "POST", body: JSON.stringify({ enabled: !c.enabled }) });
    loadStats();
  });
}

// --- Profile sub-screens ---
function showSub(name, push = true, then = null) {
  const sub = $(`#sub-${name}`);
  if (!sub) return;
  $("#profile-home").hidden = true;
  document.querySelectorAll(".subpage").forEach((x) => (x.hidden = x !== sub));
  $("#title").textContent = sub.dataset.title;
  $("#eyebrow").textContent = "";
  const parent = sub.dataset.parent;
  $("#back-btn").hidden = false;
  $("#back-label").textContent = parent ? $(`#sub-${parent}`).dataset.title : "Profil";
  $("#settings-btn").hidden = true;
  $("#tab-profile").scrollTop = 0;
  if (name === "settings") loadUpdate();
  if (name === "claude") loadClaude().then(() => then && then());
  if (name === "tp") loadTP();
  if (name === "dev") loadDev();
  if (name === "stats") loadStats();
  if (name === "theme") applyTheme();
  if (push) history.pushState({ sub: name }, "");
}
function closeSub() {
  document.querySelectorAll(".subpage").forEach((x) => (x.hidden = true));
  $("#profile-home").hidden = false;
  $("#back-btn").hidden = true;
  $("#settings-btn").hidden = currentTab !== "profile";
  if (currentTab === "profile") $("#title").textContent = TITLES.profile;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-sub]");
  if (!b) return;
  if (b.dataset.sub === "claude" && claudeState && !claudeState.logged_in) { openClaudeChoice(); return; }
  showSub(b.dataset.sub);
});
$("#settings-btn").addEventListener("click", () => showSub("settings"));
$("#back-btn").addEventListener("click", () => {
  if (history.state?.sub) { history.back(); return; }
  const open = document.querySelector(".subpage:not([hidden])");
  if (open?.dataset.parent) showSub(open.dataset.parent, false); else closeSub();
});
window.addEventListener("popstate", (e) => { if (e.state?.sub) showSub(e.state.sub, false); else closeSub(); });

// --- Konto Claude: which account the coach thinks with; sign in from the phone ---
let claudeState = null;  // last known: is the coach connected to Claude (own account or API key)?

async function loadClaude(refresh = false) {
  const box = $("#claude-box");
  let c;
  try { c = await api(`/api/claude${refresh ? "?refresh=1" : ""}`); } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
  claudeState = c;
  const plan = c.plan ? ` (plan ${esc(String(c.plan).replace(/^./, (x) => x.toUpperCase()))})` : "";
  setStatus("claude", c.via_api ? "Klucz API" : c.logged_in ? "Połączono" : "Nie połączono", c.logged_in);
  if (c.via_api) {
    box.innerHTML = `<div class="connected"><p>Trener używa <strong>klucza API</strong> (…${esc(c.key_end)}), model ${esc(c.model_name)}</p></div>
      <p class="muted small">Płatność za użycie na koncie, do którego należy klucz (console.anthropic.com).</p>
      <div class="row-btns"><button class="ghost" id="cl-change">Zmień sposób połączenia</button>
      <button class="danger small-btn" id="cl-key-off">Usuń klucz API</button></div>`;
    $("#cl-key-off").addEventListener("click", (e) => confirmClick(e.currentTarget, "Na pewno usunąć klucz?", async () => {
      await api("/api/claude/apikey", { method: "DELETE" }); loadClaude(true);
    }));
  } else if (c.logged_in) {
    box.innerHTML = `<div class="connected"><p>${c.email ? `Zalogowano jako <strong>${esc(c.email)}</strong>${plan}` : `Zalogowano kontem Claude${plan}`}</p></div>
      <p class="muted small">${c.via_app ? "Konto dodane w aplikacji." : "Używane jest konto, którym zalogowano Claude Code na komputerze z trenerem."}</p>
      <div class="row-btns"><button class="ghost" id="cl-change">Zmień sposób połączenia</button>
      ${c.via_app ? '<button class="danger small-btn" id="cl-out">Wyloguj z aplikacji</button>' : ""}</div>`;
    $("#cl-out")?.addEventListener("click", (e) => confirmClick(e.currentTarget, "Na pewno wylogować?", async () => {
      await api("/api/claude/logout", { method: "POST" }); loadClaude(true);
    }));
  } else {
    box.innerHTML = `<p><b>Trener nie jest jeszcze połączony z Claude</b> – bez tego nie odpowie na żadną wiadomość.</p>
      <div class="row-btns"><button id="cl-change">Połącz z Claude</button></div>`;
  }
  $("#cl-change").addEventListener("click", openClaudeChoice);
}

// The choice: own Claude account (Pro/Max) or an API key.
function openClaudeChoice() { $("#claude-sheet").showModal(); }
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-claude]");
  if (b) {
    $("#claude-sheet").close();
    if (currentTab !== "profile") showTab("profile");
    showSub("claude", true, b.dataset.claude === "account" ? claudeLogin : claudeKeyForm);
  }
  if (e.target.id === "claude-sheet") e.target.close();
});

async function claudeLogin() {
  const box = $("#claude-box");
  box.innerHTML = '<p class="muted">Przygotowuję logowanie do Claude…</p>';
  let url;
  try { url = (await api("/api/claude/login", { method: "POST" })).url; }
  catch (err) {
    if (err.message === "WINDOWS") { claudeTokenForm(); return; }
    box.innerHTML = `<p class="error">${esc(err.message)}</p><div class="row-btns"><button class="ghost" id="cl-retry">Spróbuj ponownie</button></div>`;
    $("#cl-retry").addEventListener("click", openClaudeChoice); return;
  }
  box.innerHTML = `<ol class="steps-howto">
      <li><a href="${esc(url)}" target="_blank" rel="noopener">Otwórz stronę logowania Claude</a> i zaloguj się kontem z planem Pro lub Max (swoim, nie cudzym).</li>
      <li>Po zalogowaniu Claude pokaże kod. Skopiuj go.</li>
      <li>Wróć tutaj i wklej kod:</li></ol>
    <form id="cl-form" class="stack"><label for="cl-code" class="sr-only">Kod z Claude</label>
      <input id="cl-code" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Wklej kod" required>
      <button type="submit">Zapisz konto</button><button type="button" class="ghost" id="cl-cancel">Anuluj</button>
      <p class="error" id="cl-err" hidden></p></form>`;
  $("#cl-cancel").addEventListener("click", () => loadClaude());
  box.insertAdjacentHTML("beforeend", '<button type="button" class="linkish" id="cl-token">Mam token z terminala (claude setup-token)</button>');
  $("#cl-token").addEventListener("click", claudeTokenForm);
  $("#cl-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const b = ev.submitter || $("#cl-form button[type=submit]"); b.disabled = true; b.textContent = "Sprawdzam…";
    try { await api("/api/claude/code", { method: "POST", body: JSON.stringify({ code: $("#cl-code").value }) }); loadClaude(true); flash("Konto Claude zapisane. Trener używa teraz tego konta."); }
    catch (err) { $("#cl-err").textContent = err.message; $("#cl-err").hidden = false; b.disabled = false; b.textContent = "Zapisz konto"; }
  });
}

// An API key given by the person who shared the app: the coach runs on their API account (paid per use).
function claudeKeyForm() {
  const box = $("#claude-box");
  box.innerHTML = `<p class="small">Klucz API daje dostęp do Claude z płatnością za faktyczne użycie, bez planu Pro/Max.
      Trener działa wtedy na modelu Sonnet.</p>
    <ol class="steps-howto">
      <li>Zaloguj się na <a href="https://console.anthropic.com" target="_blank" rel="noopener">console.anthropic.com</a>
        (albo użyj klucza od osoby, która udostępniła Ci aplikację).</li>
      <li><b>Billing</b>: doładuj konto. W <b>Limits</b> możesz ustawić miesięczny limit wydatków.</li>
      <li><b>API Keys → Create Key</b>, skopiuj klucz (zaczyna się od <code>sk-ant-api</code>) i wklej poniżej.</li></ol>
    <form id="key-form" class="stack"><label for="api-key" class="sr-only">Klucz API</label>
      <input id="api-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-ant-api…" required>
      <button type="submit">Zapisz klucz</button><button type="button" class="ghost" id="key-cancel">Anuluj</button>
      <p class="error" id="key-err" hidden></p></form>`;
  $("#key-cancel").addEventListener("click", () => loadClaude());
  $("#key-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const b = ev.submitter || $("#key-form button[type=submit]"); b.disabled = true; b.textContent = "Sprawdzam klucz…";
    try { await api("/api/claude/apikey", { method: "POST", body: JSON.stringify({ code: $("#api-key").value }) }); loadClaude(true); flash("Klucz API zapisany. Trener działa na nim od teraz."); }
    catch (err) { $("#key-err").textContent = err.message; $("#key-err").hidden = false; b.disabled = false; b.textContent = "Zapisz klucz"; }
  });
}

// Fallback sign-in (Windows, or when the link doesn't work): paste the token printed by `claude setup-token`.
function claudeTokenForm() {
  const box = $("#claude-box");
  box.innerHTML = `<ol class="steps-howto">
      <li>Na komputerze z trenerem otwórz Terminal (Windows: PowerShell) i wpisz <code>claude setup-token</code>.</li>
      <li>Zaloguj się w przeglądarce <b>swoim</b> kontem Claude Pro lub Max.</li>
      <li>Terminal pokaże długi token zaczynający się od <code>sk-ant-oat</code>. Skopiuj go i wklej tutaj:</li></ol>
    <form id="clt-form" class="stack"><label for="clt" class="sr-only">Token Claude</label>
      <textarea id="clt" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-ant-oat…" required></textarea>
      <button type="submit">Zapisz konto</button><button type="button" class="ghost" id="clt-cancel">Anuluj</button>
      <p class="error" id="clt-err" hidden></p></form>`;
  $("#clt-cancel").addEventListener("click", () => loadClaude());
  $("#clt-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const b = ev.submitter || $("#clt-form button[type=submit]"); b.disabled = true; b.textContent = "Sprawdzam…";
    try { await api("/api/claude/token", { method: "POST", body: JSON.stringify({ code: $("#clt").value }) }); loadClaude(true); flash("Konto Claude zapisane. Trener używa teraz tego konta."); }
    catch (err) { $("#clt-err").textContent = err.message; $("#clt-err").hidden = false; b.disabled = false; b.textContent = "Zapisz konto"; }
  });
}

// --- TrainingPeaks (optional, read-only) ---
async function loadTP() {
  const box = $("#tp-box");
  let t;
  try { t = await api("/api/trainingpeaks"); } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; return; }
  setStatus("tp", t.connected ? "Połączono" : "Opcjonalnie", t.connected);
  if (t.connected) {
    box.innerHTML = `<div class="connected"><p>Połączono${t.name ? ` jako ${esc(t.name)}` : ""}</p><button class="danger small-btn" id="tp-off">Rozłącz</button></div>
      <p class="muted small">Trener czyta Twój kalendarz i biblioteki treningów. Jeśli TrainingPeaks Cię wyloguje (zwykle po kilku tygodniach), połącz ponownie.</p>`;
    $("#tp-off").addEventListener("click", (e) => confirmClick(e.currentTarget, "Na pewno rozłączyć?", async () => {
      await api("/api/trainingpeaks", { method: "DELETE" }); loadTP();
    }));
    return;
  }
  box.innerHTML = `<p class="small">TrainingPeaks udostępnia API tylko firmom partnerskim, dlatego łączymy się tak jak strona TrainingPeaks – Twoim ciasteczkiem logowania. Zrób to na komputerze:</p>
    <ol class="steps-howto">
      <li>Zaloguj się na <a href="https://app.trainingpeaks.com" target="_blank" rel="noopener">app.trainingpeaks.com</a>.</li>
      <li>Otwórz narzędzia przeglądarki (Chrome: <kbd>F12</kbd> albo <kbd>⌥⌘I</kbd>) → <b>Application</b> → <b>Cookies</b> → <b>https://app.trainingpeaks.com</b>.</li>
      <li>Skopiuj wartość ciasteczka <b>Production_tpAuth</b> i wklej poniżej.</li></ol>
    <form id="tp-form" class="stack"><label for="tp-cookie" class="sr-only">Ciasteczko Production_tpAuth</label>
      <textarea id="tp-cookie" rows="3" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Wartość Production_tpAuth" required></textarea>
      <button type="submit">Połącz z TrainingPeaks</button>
      <p class="muted small">Ciasteczko zostaje tylko w Twojej instalacji i jest wysyłane wyłącznie do TrainingPeaks. Trener niczego tam nie zmienia.</p>
      <p class="error" id="tp-err" hidden></p></form>`;
  $("#tp-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const b = ev.submitter || $("#tp-form button"); b.disabled = true; b.textContent = "Łączę…";
    try { await api("/api/trainingpeaks", { method: "POST", body: JSON.stringify({ cookie: $("#tp-cookie").value }) }); flash("TrainingPeaks połączony."); loadTP(); }
    catch (err) { $("#tp-err").textContent = err.message; $("#tp-err").hidden = false; b.disabled = false; b.textContent = "Połącz z TrainingPeaks"; }
  });
}

// Strava's login page refuses to open inside a frame (e.g. the iPhone mockup), so use a new window there.
const inFrame = (() => { try { return window.self !== window.top; } catch { return true; } })();
function goToStrava(url) {
  if (inFrame) {
    const w = window.open(url, "_blank");
    flash(w ? "Dokończ logowanie w nowym oknie Stravy. Po powrocie połączenie pojawi się tutaj." : "Przeglądarka zablokowała nowe okno - zezwól na wyskakujące okna dla tej strony.", !w);
  } else {
    location.href = url;
  }
}

function stravaKeysForm(st) {
  $("#strava-box").innerHTML = `<p>Strava wymaga jednorazowego utworzenia własnej „aplikacji API” (2 minuty):</p>
    <ol class="steps">
      <li>Otwórz <a href="https://www.strava.com/settings/api" target="_blank" rel="noopener">strava.com/settings/api</a> i zaloguj się.</li>
      <li>Nazwa aplikacji: dowolna (np. „Trener”). Kategoria: Training. Strona: dowolna (np. http://localhost).</li>
      <li>W polu <strong>Authorization Callback Domain</strong> wpisz: <code>${esc(st.callback_domain || "localhost")}</code></li>
      <li>Skopiuj tutaj <strong>Client ID</strong> i <strong>Client Secret</strong>.</li>
    </ol>
    <form id="strava-form" class="stack">
      <label for="s-id">Client ID</label>
      <input id="s-id" inputmode="numeric" autocomplete="off" value="${esc(st.client_id || "")}" required>
      <label for="s-secret">Client Secret</label>
      <input id="s-secret" type="password" autocomplete="off" required>
      <button type="submit">Zapisz i połącz ze Stravą</button>
      <p class="error" id="s-err" hidden></p></form>`;
  $("#strava-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true;
    try {
      await api("/api/strava/app", { method: "POST", body: JSON.stringify({ client_id: $("#s-id").value, client_secret: $("#s-secret").value }) });
      goToStrava((await api("/api/strava/authorize")).url);
    } catch (err) { $("#s-err").textContent = err.message; $("#s-err").hidden = false; btn.disabled = false; }
  });
}

// --- Wahoo (wahoo feature): own Wahoo developer app, like Strava ---
function renderWahoo(w) {
  const box = $("#wahoo-box");
  setStatus("wahoo", w.connected ? "Połączono" : "Niepołączony", w.connected);
  if (w.connected) {
    box.innerHTML = `<div class="connected"><p>Połączono${w.name ? ` jako ${esc(w.name)}` : ""}</p>
      <button class="danger small-btn" id="wahoo-off">Rozłącz</button></div>`;
    $("#wahoo-off").addEventListener("click", (e) => confirmClick(e.target, "Na pewno rozłączyć?", async () => {
      await api("/api/wahoo/disconnect", { method: "POST" }); loadConnections();
    }));
  } else if (w.configured) {
    box.innerHTML = `<div class="row-btns"><button id="wahoo-on">Połącz z Wahoo</button>
      <button class="ghost" id="wahoo-keys">Zmień klucze</button></div><p class="error" id="w-err" hidden></p>`;
    $("#wahoo-on").addEventListener("click", async () => {
      try { goToStrava((await api("/api/wahoo/authorize")).url); }
      catch (e) { $("#w-err").textContent = e.message; $("#w-err").hidden = false; }
    });
    $("#wahoo-keys").addEventListener("click", () => wahooKeysForm(w));
  } else wahooKeysForm(w);
}
function wahooKeysForm(w) {
  $("#wahoo-box").innerHTML = `<p>Wahoo wymaga jednorazowego utworzenia własnej aplikacji API:</p>
    <ol class="steps">
      <li>Otwórz <a href="https://developers.wahooligan.com/applications" target="_blank" rel="noopener">developers.wahooligan.com</a>, załóż konto i dodaj aplikację (np. „Trener”).</li>
      <li>Uprawnienia: <strong>user_read</strong>, <strong>workouts_read</strong>, <strong>offline_data</strong>.</li>
      <li>W polu <strong>Redirect URI</strong> wpisz: <code>${esc(w.redirect_uri || "")}</code></li>
      <li>Wyślij aplikację do zatwierdzenia. Dopóki Wahoo jej nie zatwierdzi, połączenie zadziała, ale treningi się nie pobiorą.</li>
      <li>Skopiuj tutaj <strong>Client ID</strong> i <strong>Client Secret</strong>.</li>
    </ol>
    <form id="wahoo-form" class="stack">
      <label for="wa-id">Client ID</label>
      <input id="wa-id" autocomplete="off" value="${esc(w.client_id || "")}" required>
      <label for="wa-secret">Client Secret</label>
      <input id="wa-secret" type="password" autocomplete="off" required>
      <button type="submit">Zapisz i połącz z Wahoo</button>
      <p class="error" id="w-err" hidden></p></form>`;
  $("#wahoo-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true;
    try {
      await api("/api/wahoo/app", { method: "POST", body: JSON.stringify({ client_id: $("#wa-id").value, client_secret: $("#wa-secret").value }) });
      goToStrava((await api("/api/wahoo/authorize")).url);
    } catch (err) { $("#w-err").textContent = err.message; $("#w-err").hidden = false; btn.disabled = false; }
  });
}

async function garminSubmit(e, path, body) {
  e.preventDefault();
  const btn = e.submitter; const old = btn.textContent;
  btn.disabled = true; btn.textContent = "Łączę z Garmin…";
  try {
    const r = await api(path, { method: "POST", body: JSON.stringify(body) });
    if (r.status === "needs_mfa") { garminStep = "mfa"; loadConnections(); return; }
    garminStep = "login";
    flash("Połączono z Garmin. Pobieram sen, HRV i ostatnie treningi…");
    await loadConnections();
    setTimeout(loadConnections, 8000); setTimeout(loadConnections, 20000);  // the first sync runs in the background
  } catch (err) {
    btn.disabled = false; btn.textContent = old;
    $("#g-err").textContent = err.message; $("#g-err").hidden = false;
  }
}

function confirmClick(btn, question, fn) {
  if (btn.dataset.confirm !== "1") { btn.dataset.confirm = "1"; btn.dataset.label = btn.textContent; btn.textContent = question; return; }
  btn.disabled = true;
  fn().catch((e) => flash(e.message, true)).finally(() => { btn.disabled = false; });
}

// --- tabs ---
const TITLES = { today: "Dzisiaj", chat: "Trener", notes: "Notatki", plan: "Plan", profile: "Profil" };
function showTab(name) {
  currentTab = name;
  $("#title").textContent = TITLES[name];
  const now = new Date();
  $("#eyebrow").textContent = name === "today" ? now.toLocaleDateString("pl-PL", { weekday: "long", day: "numeric", month: "long" }).replace(/^./, (c) => c.toUpperCase())
    : name === "plan" ? "Najbliższe dwa tygodnie" : "";
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  const composing = name === "chat" || name === "notes";
  $("#composer").hidden = !composing;
  $("#mic-btn").hidden = !feature("voice_input");
  $("#quick").hidden = name !== "chat";
  $("#typing").hidden = !busy || !composing;
  $("#input").placeholder = name === "notes"
    ? "Twoje przemyślenia: starty, zawody, cele, pomysły na trening…"
    : "Napisz do trenera…";
  $("#input").rows = name === "notes" ? 3 : 1;
  $("#send-btn").setAttribute("aria-label", name === "notes" ? "Zapisz notatkę" : "Wyślij");
  if (name === "today") loadToday();
  if (name === "notes") { loadGoals(); loadEvents(); $("#tab-notes").scrollTop = 0; }
  if (name === "plan") loadPlans();
  $("#settings-btn").hidden = true;
  $("#history-btn").hidden = !(name === "plan" && feature("plan_history"));
  if (name === "profile") { closeSub(); loadProfile(); }
  if (name === "chat") scrollBottom(true);
  markSeen(name);
}

// --- push notifications ---
function b64ToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const s = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function updatePushStatus() {
  const st = $("#push-status");
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    st.textContent = window.isSecureContext
      ? "Ta przeglądarka nie obsługuje powiadomień. Na iPhonie: dodaj aplikację do ekranu głównego (Udostępnij → Do ekranu początkowego) i otwórz ją z ikony."
      : "Powiadomienia wymagają HTTPS.";
    $("#push-enable").hidden = true; return;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  st.textContent = sub && Notification.permission === "granted" ? "Włączone na tym urządzeniu." : "Wyłączone.";
  setStatus("push", sub && Notification.permission === "granted" ? "Włączone" : "Wyłączone", sub && Notification.permission === "granted");
  $("#push-enable").hidden = !!(sub && Notification.permission === "granted");
}

async function loadPushPrefs(change) {
  const r = await api("/api/push/prefs", change ? { method: "POST", body: JSON.stringify(change) } : {});
  $("#push-prefs").innerHTML = `<p class="k-small">Powiadamiaj mnie o:</p>` + Object.entries(r.labels).map(([k, label]) =>
    `<label class="toggle"><span>${esc(label)}</span><input type="checkbox" role="switch" data-pref="${k}" ${r.prefs[k] ? "checked" : ""}><i aria-hidden="true"></i></label>`).join("");
  $("#push-prefs").querySelectorAll("[data-pref]").forEach((c) => c.addEventListener("change", () => loadPushPrefs({ [c.dataset.pref]: c.checked })));
}

async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") { $("#push-status").textContent = "Brak zgody na powiadomienia (zmień w ustawieniach telefonu)."; return; }
  const { key } = await api("/api/push/key");
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
  await api("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub.toJSON()) });
  updatePushStatus();
}

// --- actions ---
function showBusy() { busy = true; $("#typing").hidden = !["chat", "notes"].includes(currentTab); schedule(); }

async function runAction(btn) {
  btn.disabled = true;
  try {
    await api(`/api/actions/${btn.dataset.action}`, { method: "POST" });
    showBusy();
    if (currentTab === "today") btn.textContent = "Trener przygotowuje raport…";
  } catch (err) { alertMsg(err.message); btn.disabled = false; }
  finally { if (currentTab !== "today") setTimeout(() => (btn.disabled = false), 3000); }
}

function alertMsg(text) {
  const m = { role: "coach", kind: "info", content: `Błąd: ${text}`, ts: new Date().toISOString() };
  appendChat(m); scrollBottom(true);
}

// --- auth ---
let passwordSet = true;
function showLogin(message = "") {
  $("#app").hidden = true; $("#login").hidden = false;
  $("#login-error").textContent = message; $("#login-error").hidden = !message;
  loginMode(passwordSet ? "password" : "token");
}
function loginMode(mode) {
  $("#login-form").hidden = mode !== "password"; $("#token-form").hidden = mode !== "token";
  $("#login-switch").textContent = mode === "password" ? "Nie mam hasła – użyj tokenu" : "Mam hasło";
  $("#login-switch").hidden = !passwordSet && mode === "token";
  (mode === "password" ? $("#password") : $("#token")).focus();
}
$("#login-switch").addEventListener("click", () => loginMode($("#login-form").hidden ? "password" : "token"));

async function start() {
  $("#login").hidden = true; $("#app").hidden = false;
  $("#messages").innerHTML = ""; allMessages.length = 0; lastId = 0;
  loadFeatures();
  showTab(startTab);
  if (stravaResult === "ok") flash("Połączono ze Stravą. Pobieram ostatnie treningi…");
  if (stravaResult === "error") flash(`Strava: ${hashParams.get("msg") || "nie udało się połączyć."}`, true);
  if (stravaResult) setTimeout(loadConnections, 6000);
  if (wahooResult === "ok") flash("Połączono z Wahoo. Pobieram ostatnie jazdy…");
  if (wahooResult === "error") flash(`Wahoo: ${hashParams.get("msg") || "nie udało się połączyć."}`, true);
  if (wahooResult) setTimeout(loadConnections, 6000);
  await refresh();
  renderNotes();
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.submitter; btn.disabled = true;
  try { await api("/api/session/login", { method: "POST", body: JSON.stringify({ password: $("#password").value }) }); $("#password").value = ""; start(); }
  catch (err) { showLogin(err.message); }
  finally { btn.disabled = false; }
});
$("#token-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = e.submitter; btn.disabled = true;
  try {
    const r = await api("/api/session/token", { method: "POST", body: JSON.stringify({ token: $("#token").value.trim() }) });
    $("#token").value = ""; passwordSet = r.password_set; start();
  } catch (err) { showLogin(err.message); loginMode("token"); }
  finally { btn.disabled = false; }
});

// Password + devices (Profil), and a nudge on Dzisiaj to set a password after logging in with the token.
async function loadSecurity() {
  $("#pw-label").textContent = passwordSet ? "Zmień hasło" : "Ustaw hasło";
  try { const d = await api("/api/session/devices"); $("#dev-count").textContent = `Zalogowane urządzenia: ${d.count}`;
    setStatus("security", passwordSet ? `${d.count} ${d.count === 1 ? "urządzenie" : d.count < 5 ? "urządzenia" : "urządzeń"}` : "Ustaw hasło", passwordSet); } catch {}
}
$("#pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#pw-msg");
  try {
    await api("/api/session/password", { method: "POST", body: JSON.stringify({ password: $("#pw-new").value }) });
    $("#pw-new").value = ""; passwordSet = true; msg.textContent = "Hasło zapisane. Następnym razem zaloguj się nim."; msg.className = "small ok-text";
    document.querySelector(".pw-nudge")?.remove(); loadSecurity();
  } catch (err) { msg.textContent = err.message; msg.className = "small error"; }
  msg.hidden = false;
});
$("#logout-all").addEventListener("click", (e) => confirmClick(e.currentTarget, "Na pewno? Kliknij jeszcze raz", async () => {
  await api("/api/session/logout-all", { method: "POST" });
  storageSet("coach_token", null); token = null; showLogin();
}));

// --- photos: shrink on the phone (max 1600 px, JPEG) so uploads are fast and fit the model ---
const pending = [];  // data URLs waiting to be sent
const MAX_SIDE = 1600, MAX_PHOTOS = 4;

function shrink(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`Nie można odczytać pliku ${file.name}`)); };
    img.src = url;
  });
}

function renderAttachments() {
  const box = $("#attachments");
  box.hidden = !pending.length;
  box.innerHTML = pending.map((d, i) => `<div class="thumb"><img src="${d}" alt="Zdjęcie ${i + 1}"><button type="button" data-remove="${i}" aria-label="Usuń zdjęcie ${i + 1}">×</button></div>`).join("");
  box.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", () => { pending.splice(+b.dataset.remove, 1); renderAttachments(); }));
}

$("#attach-btn").addEventListener("click", () => $("#file-input").click());
$("#file-input").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  for (const f of files) {
    if (pending.length >= MAX_PHOTOS) { alertMsg(`Maksymalnie ${MAX_PHOTOS} zdjęcia w jednej wiadomości.`); break; }
    try { pending.push(await shrink(f)); } catch (err) { alertMsg(err.message); }
  }
  renderAttachments();
});

$("#send-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#input").value.trim();
  if (!text && !pending.length) return;
  const kind = currentTab === "notes" ? "note" : "chat";
  const images = pending.splice(0);
  const btn = $("#send-btn"); btn.disabled = true;
  $("#input").value = ""; $("#input").style.height = ""; renderAttachments();
  try {
    await api("/api/messages", { method: "POST", body: JSON.stringify({ text, kind, images }) });
    showBusy();
    await refresh();
    if (kind === "note") $("#tab-notes").scrollTop = $("#notes").offsetTop - 60;
  } catch (err) {
    alertMsg(err.message);
    $("#input").value = text; pending.push(...images); renderAttachments();
  } finally { btn.disabled = false; }
});
// --- Mic: record a voice message, the Mac turns it into text in the input (voice_input feature) ---
let rec = null;
async function startRec() {
  const btn = $("#mic-btn");
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { showToastOrAlert("Brak dostępu do mikrofonu. Zezwól na mikrofon w ustawieniach telefonu."); return; }
  const type = ["audio/mp4", "audio/aac", "audio/webm"].find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || "";
  const mr = new MediaRecorder(stream, type ? { mimeType: type } : undefined), chunks = [];
  mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const t0 = Date.now();
  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - t0) / 1000);
    btn.querySelector(".mic-time").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    if (s >= 180) stopRec();
  }, 250);
  mr.onstop = async () => {
    clearInterval(tick);
    stream.getTracks().forEach((t) => t.stop());
    btn.classList.remove("recording"); $("#send-form").classList.remove("recording"); $("#mic-cancel").hidden = true;
    btn.querySelector(".mic-time").textContent = "";
    if (recCancelled) { recCancelled = false; rec = null; btn.setAttribute("aria-label", "Nagraj wiadomość głosową"); btn.focus(); return; }
    btn.classList.add("busy"); btn.disabled = true;
    btn.setAttribute("aria-label", "Rozpoznaję mowę…");
    try {
      const blob = new Blob(chunks, { type: mr.mimeType || type });
      const audio = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
      const { text } = await api("/api/transcribe", { method: "POST", body: JSON.stringify({ audio }) });
      if (text) {
        const input = $("#input");
        input.value = (input.value.trim() ? input.value.trimEnd() + " " : "") + text;
        input.dispatchEvent(new Event("input")); input.focus();
      } else showToastOrAlert("Nic nie usłyszałem. Spróbuj jeszcze raz, bliżej telefonu.");
    } catch (e) { showToastOrAlert(e.message); }
    finally { btn.classList.remove("busy"); btn.disabled = false; btn.setAttribute("aria-label", "Nagraj wiadomość głosową"); rec = null; }
  };
  mr.start();
  rec = mr;
  btn.classList.add("recording"); $("#send-form").classList.add("recording"); $("#mic-cancel").hidden = false;
  btn.querySelector(".mic-time").textContent = "0:00";
  btn.setAttribute("aria-label", "Zakończ nagrywanie i wpisz tekst");
}
let recCancelled = false;
function stopRec() { if (rec?.state === "recording") rec.stop(); }
function cancelRec() { if (rec?.state === "recording") { recCancelled = true; rec.stop(); } }
function showToastOrAlert(msg) {
  const el = $("#mic-msg");
  if (!el) return alert(msg);
  el.textContent = msg; el.hidden = false;
  clearTimeout(showToastOrAlert.t); showToastOrAlert.t = setTimeout(() => (el.hidden = true), 5000);
}
$("#mic-btn").addEventListener("click", () => (rec ? stopRec() : startRec()));
$("#mic-cancel").addEventListener("click", cancelRec);

$("#input").addEventListener("input", (e) => { e.target.style.height = ""; e.target.style.height = Math.min(e.target.scrollHeight, 200) + "px"; });
$("#input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && currentTab === "chat" && window.matchMedia("(pointer: fine)").matches) { e.preventDefault(); $("#send-form").requestSubmit(); }
});

document.querySelectorAll("#quick [data-action]").forEach((b) => b.addEventListener("click", () => runAction(b)));
document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
$("#push-enable").addEventListener("click", () => enablePush().catch((e) => ($("#push-status").textContent = `Błąd: ${e.message}`)));
$("#push-test").addEventListener("click", async () => { const r = await api("/api/push/test", { method: "POST" }); $("#push-status").textContent = `Wysłano do ${r.sent} urządzeń.`; });
$("#logout").addEventListener("click", async () => {
  await fetch("/api/session/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  storageSet("coach_token", null); token = null; showLogin();
});
$("#reset").addEventListener("click", async (e) => {
  if (e.target.dataset.confirm !== "1") { e.target.dataset.confirm = "1"; e.target.textContent = "Na pewno? Kliknij jeszcze raz"; return; }
  await api("/api/actions/reset", { method: "POST" });
  e.target.dataset.confirm = ""; e.target.textContent = "Wyczyść historię czatu i notatek";
  $("#messages").innerHTML = ""; allMessages.length = 0; lastId = 0; renderNotes(); showTab("chat");
});

$("#sync-now").addEventListener("click", async (e) => {
  const btn = e.currentTarget; btn.disabled = true; btn.textContent = "Pobieram…";
  try { renderActs(await api("/api/sync", { method: "POST" })); }
  catch (err) { flash(err.message, true); }
  finally { btn.disabled = false; btn.textContent = "Synchronizuj"; }
});

// After Strava login finished in a separate window: tell the app that opened it, then close.
window.addEventListener("message", (e) => {
  if (e.origin === location.origin && e.data?.wahoo) {
    flash(e.data.wahoo === "ok" ? "Połączono z Wahoo. Pobieram ostatnie jazdy…" : `Wahoo: ${e.data.msg || "nie udało się połączyć."}`, e.data.wahoo !== "ok");
    setTimeout(loadConnections, 6000); return;
  }
  if (e.origin !== location.origin || !e.data?.strava) return;
  showTab("profile");
  flash(e.data.strava === "ok" ? "Połączono ze Stravą. Pobieram ostatnie treningi…" : `Strava: ${e.data.msg || "nie udało się połączyć."}`, e.data.strava !== "ok");
  setTimeout(loadConnections, 6000);
});
window.addEventListener("focus", () => { if (token && currentTab === "profile") loadConnections(); });

// Tapping a notification while the app is open only changes the #tab=… part of the address.
window.addEventListener("hashchange", () => {
  const tab = new URLSearchParams(location.hash.slice(1)).get("tab");
  if (token && ["today", "chat", "notes", "plan", "profile"].includes(tab)) showTab(tab);
  history.replaceState(null, "", location.pathname);
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(console.warn);
const hashParams = new URLSearchParams(location.hash.slice(1));
const hashToken = hashParams.get("token");
const startTab = ["today", "chat", "notes", "plan", "profile"].includes(hashParams.get("tab")) ? hashParams.get("tab") : "today";
const stravaResult = hashParams.get("strava");
const wahooResult = hashParams.get("wahoo");
if (stravaResult && window.opener) {
  try { window.opener.postMessage({ strava: stravaResult, msg: hashParams.get("msg") }, location.origin); window.close(); } catch {}
}
if (wahooResult && window.opener) {
  try { window.opener.postMessage({ wahoo: wahooResult, msg: hashParams.get("msg") }, location.origin); window.close(); } catch {}
}
if (location.hash) history.replaceState(null, "", location.pathname);
(async () => {
  // A #token link (setup link, desktop mockup) logs this device in and is remembered; otherwise use the session cookie.
  if (hashToken) {
    storageSet("coach_token", hashToken);
    try { await fetch("/api/session/token", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: hashToken }) }); } catch {}
  }
  token = hashToken || storageGet("coach_token");
  let st = { authenticated: false, password_set: true };
  try { st = await api("/api/session"); } catch {}
  passwordSet = st.password_set;
  if (st.authenticated) start(); else showLogin();
})();
