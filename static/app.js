"use strict";
/* Metanow: mappa dei distributori di metano aperti adesso.
   Dati: stations.json (MIMIT Osservaprezzi + OpenStreetMap), stato calcolato qui in ora italiana. */

const DAY = ["", "Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica", "Festivi"];
const PEEK = 260, STALE_DAYS = 30, SOON_MIN = 45, NEAR_KM = 30, LIST_MAX = 40;
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isDesktop = () => matchMedia("(min-width: 860px)").matches;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const state = {
  data: null, byId: new Map(), mode: localStorage.getItem("mode") || "open", sort: "dist",
  me: null, meAcc: null, watchId: null, centeredOnMe: false, selected: null, snap: "peek",
};
// dati richiesti subito, in parallelo all'avvio della mappa (che tiene occupato il processore)
let early = {
  net: fetch("stations.json", { cache: "no-cache" }),
  cached: "caches" in window ? caches.match("stations.json", { ignoreSearch: true }).catch(() => null) : Promise.resolve(null),
};
early.net.catch(() => {});   // l'errore si gestisce in load(): qui solo per non segnalarlo due volte

/* ============================== ora italiana e festivi ============================== */
function romeNow(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(date).map(x => [x.type, x.value]));
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { y: +p.year, m: +p.month, d: +p.day, wd, min: +p.hour * 60 + +p.minute };
}
function easter(y) { // Meeus/Jones/Butcher
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4,
    f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30,
    i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451),
    month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day));
}
function isHoliday(t) {
  if (["1-1", "1-6", "4-25", "5-1", "6-2", "8-15", "11-1", "12-8", "12-25", "12-26"].includes(`${t.m}-${t.d}`)) return true;
  const em = easter(t.y); em.setUTCDate(em.getUTCDate() + 1);
  return em.getUTCMonth() + 1 === t.m && em.getUTCDate() === t.d;
}

/* ============================== orari e stato ============================== */
const hm = m => {
  if (m === 1440 || (m > 1440 && m % 1440 === 0)) return "24:00";
  const x = ((m % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`;
};
function dayValue(week, wd, holiday) {
  // In un festivo vale solo l'orario dei festivi. Senza quel dato non si usa il giorno della settimana.
  if (holiday) return week.days["8"] != null ? week.days["8"] : null;
  return week.days[String(wd)];
}
function addDays(t, n) {
  const dt = new Date(Date.UTC(t.y, t.m - 1, t.d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), wd: ((t.wd - 1 + n) % 7) + 1, min: 0 };
}
function holidayHoursMissing(week, t) {
  return isHoliday(t) && (!week || !week.days || week.days["8"] == null);
}
function usableIntervals(v) {
  return Array.isArray(v) ? v.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a) : [];
}
function describeDay(v) {
  if (v == null) return "Non comunicato";
  if (v === "closed") return "Chiuso";
  const iv = usableIntervals(v);
  if (!iv.length) return "Non comunicato";
  if (iv.length === 1 && iv[0][0] === 0 && iv[0][1] === 1440) return "24 ore";
  return iv.map(([a, b]) => `${hm(a)}–${hm(b)}`).join("  ·  ");
}
function prevDay(t) {
  const dt = new Date(Date.UTC(t.y, t.m - 1, t.d - 1));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), wd: t.wd === 1 ? 7 : t.wd - 1, min: t.min };
}
/* fascia del giorno precedente che sconfina dopo mezzanotte, es. 18:00-26:00 ancora aperta alle 01:00 */
function overnightSpill(week, t) {
  if (!week || !week.days) return null;
  const y = prevDay(t), v = dayValue(week, y.wd, isHoliday(y));
  for (const [, b] of usableIntervals(v)) {
    if (b > 1440 && t.min < b - 1440) return { close: b, left: (b - 1440) - t.min };
  }
  return null;
}
function todayHit(week, t, hol) {
  const v = dayValue(week, t.wd, hol);
  for (const [a, b] of usableIntervals(v)) {
    if (t.min >= a && t.min < Math.min(b, 1440)) return { close: b, left: b - t.min, v };
  }
  return { close: null, left: null, v };
}
function openAt(week, t, hol) {
  if (overnightSpill(week, t)) return true;
  const v = dayValue(week, t.wd, hol);
  if (v === "closed") return false;
  if (v == null || !Array.isArray(v)) return null;
  const iv = usableIntervals(v);
  if (!iv.length) return null;
  return iv.some(([a, b]) => t.min >= a && t.min < Math.min(b, 1440));
}
// prezzo valido adesso: se il distributore e' aperto solo in self-service vale il prezzo self
function curPrice(s) {
  if (s.prices && s._r && (s._r.st === "self" || s._r.unattended)) return s.prices.self.price;
  return s.price ? s.price.price : null;
}
function priceHtml(s, unit) {
  if (s.prices) return `<span class="pp"><i>Self</i> ${fmtPrice(s.prices.self.price)}</span><span class="pp"><i>Servito</i> ${fmtPrice(s.prices.serv.price)}</span>`;
  return s.price ? fmtPrice(s.price.price) + unit : "";
}
function priceAgeDays(s) {
  if (!s.price || !s.price.at) return null;
  const at = s.price.at.endsWith("Z") ? new Date(s.price.at) : new Date(s.price.at + "+01:00");
  return (Date.now() - at.getTime()) / 86400000;
}
function nextOpening(week, t) {
  let skippedUnknownHoliday = false;
  for (let i = 1; i <= 7; i++) {
    const day = addDays(t, i), hol = isHoliday(day), v = dayValue(week, day.wd, hol);
    const unknown = v == null || (Array.isArray(v) && !usableIntervals(v).length);
    if (unknown) {
      // Solo il festivo senza orario cambia il testo: un giorno feriale non comunicato resta come prima.
      if (hol) skippedUnknownHoliday = true;
      continue;
    }
    if (v === "closed") continue;
    const iv = usableIntervals(v);
    const when = i === 1 ? "domani" : DAY[day.wd].toLowerCase();
    // Se si salta un festivo senza orario, non si lascia intendere che quel giorno sia chiuso.
    if (skippedUnknownHoliday) return `Prossima apertura nota ${when} alle ${hm(iv[0][0])}`;
    return `${i === 1 ? "Riapre domani" : "Riapre " + when} alle ${hm(iv[0][0])}`;
  }
  return skippedUnknownHoliday ? "Nei prossimi giorni l'orario non è comunicato" : "";
}
/* Stato di un impianto all'istante t.
   st: open | soon | self | closed | unknown; head: frase principale; detail: frase secondaria; short: per l'elenco
   "self" = impianto con metano self-service ma senza orari del self: spesso attivo anche fuori orario, da verificare */
const SRC_NAME = { mimit: "Ministero", osm: "OpenStreetMap", osm_cng: "OpenStreetMap (metano)", self: "Federmetano (self-service)" };
function stationStatus(s, t) {
  const r = baseStatus(s, t);
  if (r.src && r.src.src === "self") {
    if (r.st === "open" || r.st === "soon") {
      const unWeek = r.src.week.unattended ? { days: r.src.week.unattended } : null;
      const unNow = !!(unWeek && openAt(unWeek, t, isHoliday(t)));
      r.head = r.head.replace(/^Aperto/, "Self-service aperto").replace(/^Chiude/, "Self-service: chiude");
      r.short = "Self · " + r.short.charAt(0).toLowerCase() + r.short.slice(1);
      if (unNow) r.detail += " · ora senza personale";
      r.unattended = unNow;
    }
    return r;
  }
  if (s.selfCng && (r.st === "closed" || r.st === "unknown")) {
    return { ...r, st: "self", head: "Metano self-service",
      detail: r.st === "closed" ? "L'impianto risulta chiuso, ma il self-service del metano è spesso attivo anche fuori orario"
        : "Orario del self-service non comunicato: spesso è attivo a ogni ora",
      short: "Self-service · orario da verificare" };
  }
  return r;
}
function baseStatus(s, t) {
  const warns = [...(s.warnings || [])];
  const age = priceAgeDays(s);
  if (age !== null && age > STALE_DAYS)
    warns.push(`Il prezzo del metano non viene aggiornato da ${Math.round(age)} giorni: l'erogazione potrebbe essere sospesa.`);
  const srcs = s.hours.filter(h => h.week), src = srcs[0] || null, hol = isHoliday(t);
  const openBy = h => openAt(h.week, t, hol);
  // il self-service ha orari propri (spesso h24): non va confrontato con l'orario dell'impianto
  const verdicts = srcs.filter(h => h.src !== "self").map(h => [h, openBy(h)]).filter(([, v]) => v !== null);
  if (verdicts.length > 1 && verdicts.some(([, v]) => v !== verdicts[0][1]))
    warns.push("Le fonti non concordano: " + verdicts.map(([h, v]) => `${SRC_NAME[h.src] || h.src} lo dà ${v ? "aperto" : "chiuso"}`).join(", ") + ".");
  const R = (st, head, detail, short, extra = {}) => ({ st, head, detail, short, warns, src, ...extra });
  if (!src) return R("unknown", "Orario non comunicato", "Il gestore non ha pubblicato gli orari", "Orario non comunicato");
  const spill = overnightSpill(src.week, t);
  const hit = todayHit(src.week, t, hol);
  const openHit = spill || (hit.close != null ? hit : null);
  if (openHit) {
    const todayIv = usableIntervals(hit.v);
    if (!spill && todayIv.length === 1 && todayIv[0][0] === 0 && todayIv[0][1] === 1440)
      return R("open", "Aperto 24 ore", "Aperto tutto il giorno", "Aperto 24 ore", { closesIn: Infinity });
    const left = openHit.left, close = openHit.close;
    if (left <= SOON_MIN) return R("soon", `Chiude tra ${left} min`, `Chiude alle ${hm(close)}`, `Chiude tra ${left} min`, { closesIn: left });
    return R("open", "Aperto ora", `Chiude alle ${hm(close)}`, `Aperto · chiude alle ${hm(close)}`, { closesIn: left });
  }
  const today = dayValue(src.week, t.wd, hol);
  if (today == null) return R("unknown", "Orario di oggi non comunicato", hol ? "Orario dei festivi non comunicato" : "Il gestore non ha pubblicato l'orario di oggi", "Orario non comunicato");
  if (today === "closed") { const n = nextOpening(src.week, t); return R("closed", "Chiuso oggi", n, n ? "Chiuso · " + n.toLowerCase() : "Chiuso oggi"); }
  const todayIv = usableIntervals(today);
  if (!todayIv.length) return R("unknown", "Orario non comunicato", "L'orario pubblicato non è interpretabile", "Orario non comunicato");
  const later = todayIv.find(([a]) => a > t.min);
  if (later) return R("closed", "Chiuso ora", `Apre alle ${hm(later[0])}`, `Chiuso · apre alle ${hm(later[0])}`);
  const n = nextOpening(src.week, t);
  return R("closed", "Chiuso ora", n, n ? "Chiuso · " + n.toLowerCase() : "Chiuso");
}

/* ============================== nomi e indirizzi leggibili ============================== */
const BRANDS = { "Agip Eni": "Eni", "Api-Ip": "IP", "ECOFUEL": "EcoFuel", "Eco Fuel": "EcoFuel", "KEROPETROL": "Keropetrol",
  "CONAD": "Conad", "Edison metano": "Edison Metano", "Dill s": "Dill's", "MacMarchettiCarburanti": "Mac Marchetti" };
const GENERIC = new Set(["Pompe Bianche", "Sostitutivo", ""]);
const KEEP_UP = new Set(["SS", "SP", "SR", "SC", "SPA", "SRL", "SNC", "IP", "Q8", "GPL", "GNL", "CNG", "II", "III", "IV", "VI", "VII", "VIII", "IX", "XI", "XX", "XXIV", "XXV"]);
const LOWER = new Set(["di", "del", "della", "dei", "delle", "da", "e", "in", "a", "al", "alla", "per", "km", "km."]);
function smartCase(str) {
  str = String(str || "").replace(/\s+/g, " ").trim();
  if (!str) return str;
  const hasLow = /[a-zà-ÿ]/.test(str), hasUp = /[A-ZÀ-Þ]/.test(str);
  if (hasLow && hasUp) return str;
  return str.toLowerCase().split(" ").map(w => {
    const up = w.toUpperCase();
    if (KEEP_UP.has(up.replace(/[.,]/g, "")) || /\d/.test(w)) return up;
    if (LOWER.has(w)) return w;
    const ap = w.match(/^(dell|dall|all|nell|sull)['’](.+)$/);
    if (ap) return ap[1] + "'" + ap[2].charAt(0).toUpperCase() + ap[2].slice(1);
    return w.replace(/(^|['’\-/(.])([a-zà-ÿ])/g, (m, p, c) => p + c.toUpperCase());
  }).join(" ").replace(/^./, c => c.toUpperCase());
}
const stripLegal = s => String(s || "")
  .replace(/\b(S\.?\s?R\.?\s?L\.?\s?S?|S\.?\s?P\.?\s?A\.?|S\.?\s?N\.?\s?C\.?|S\.?\s?A\.?\s?S\.?)(?=\s|$|[-,.])\.?/gi, "")
  .replace(/\s*SOCIETA['’].*$/i, "").replace(/\s+([-,])\s*$/, "").replace(/\s{2,}/g, " ").replace(/^\s*[-,]\s*|\s*[-,]\s*$/g, "").trim();
function stationTitle(s) {
  if (s._title) return s._title;
  let t;
  if (!GENERIC.has(s.brand)) t = BRANDS[s.brand] || smartCase(s.brand.replace(/([a-z])([A-Z])/g, "$1 $2"));
  else {
    const n = (s.name || "").trim();
    const junk = n.length < 4 || /^[\W\d_]+$/.test(n) || /^(pv|p\.v\.)\s*\d/i.test(n);
    t = smartCase(stripLegal(junk ? s.operator : n)) || "Distributore";
  }
  t = t.split(/\s+\|\s+/)[0].trim() || t;   // es. «Stoil Simple | gestori.prezzibenzina.it»
  return (s._title = t);
}
function stationAddress(s) {
  if (s._addr) return s._addr;
  let a = s.address
    .replace(/\b(s\.\s?n\.\s?c\.?|snc|sn)(?=\s|,|$)/gi, "")   // "senza numero civico"
    .replace(/\b\d{5}\b.*$/, "")                                // CAP e quanto segue (di solito il comune)
    .replace(/[\s,\-]+$/, "").replace(/\s+/g, " ").trim();
  a = smartCase(a);
  const c = city(s);
  if (c && !a.toLowerCase().includes(c.toLowerCase())) a += (a ? ", " : "") + c;
  return (s._addr = a || c);
}
const city = s => smartCase(s.city);

/* ============================== formattazione ============================== */
const fmtPrice = p => p.toLocaleString("it-IT", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const fmtKm = d => d < 1 ? `${Math.round(d * 100) * 10} m` : d < 10 ? `${d.toFixed(1).replace(".", ",")} km` : `${Math.round(d)} km`;
function fmtAge(days) {
  if (days == null) return "";
  if (days < 1) return "oggi";
  if (days < 2) return "ieri";
  return `${Math.round(days)} giorni fa`;
}
function distKm(a, b, c, d) {
  const p = Math.PI / 180, x = Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}
const driveMin = km => km * 1.35 / 50 * 60 + 3;   // stima prudente: strade non rettilinee, 50 km/h medi

/* ============================== mappa (MapLibre, disegno su GPU) ============================== */
const COLORS = { open: "#12a150", soon: "#e08600", self: "#1f3a9e", closed: "#8a929c", unknown: "#f0c400" };
const ATTR = 'Dati <a href="https://carburanti.mise.gov.it" target="_blank">MIMIT</a>';
const darkMQ = matchMedia("(prefers-color-scheme: dark)");
const styleCache = {};
async function italianStyle(name) {
  // stile OpenFreeMap con etichette in italiano dove disponibili
  if (styleCache[name]) return styleCache[name];
  const st = await (await fetch(`https://tiles.openfreemap.org/styles/${name}`)).json();
  for (const l of st.layers) {
    const tf = l.layout && l.layout["text-field"];
    if (tf && JSON.stringify(tf).includes("name")) l.layout["text-field"] = ["coalesce", ["get", "name:it"], ["get", "name"]];
  }
  if (name === "dark") crispRoads(st, true);   // chiaro: stile Bright cosi com e
  try { localStorage.setItem("style2-" + name, JSON.stringify(st)); } catch {}
  return (styleCache[name] = st);
}
/* strade piu nitide: autostrade arancio, bordi piu marcati, secondarie con contorno, nomi piu scuri */
function crispRoads(st, dark) {
  const C = dark
    ? { bg: null, mwCase: "#9a7433", mwIn: "#5c4721", mwSub: "#6e5628", majCase: "#4d535b", majIn: "#26292d", majSub: "#3a3e44", minor: "#232528", minCase: "#3b3f45", path: "#2e3135", text: "#bcc1c8" }
    : { bg: "#eef0ec", mwCase: "#d29a3c", mwIn: "#ffd88a", mwSub: "#e3b867", majCase: "#a3a9b1", majIn: "#ffffff", majSub: "#b5bac1", minor: "#ffffff", minCase: "#c3c7cc", path: "#d5d8dc", text: "#3a3f45" };
  const scale = (w, f) => typeof w === "number" ? w * f
    : Array.isArray(w) && w[0] === "interpolate" ? w.map((v, i) => i > 3 && i % 2 === 1 && typeof v === "number" ? v * f : v) : w;
  const paint = { highway_motorway_casing: C.mwCase, highway_motorway_bridge_casing: C.mwCase, tunnel_motorway_casing: C.majCase,
    highway_motorway_inner: C.mwIn, highway_motorway_bridge_inner: C.mwIn, highway_motorway_subtle: C.mwSub,
    highway_major_casing: C.majCase, highway_major_inner: C.majIn, highway_major_subtle: C.majSub, highway_minor: C.minor, highway_path: C.path };
  const wider = new Set(["highway_major_casing", "highway_major_inner", "highway_motorway_casing", "highway_motorway_inner",
    "highway_motorway_bridge_casing", "highway_motorway_bridge_inner", "highway_minor"]);
  const out = [];
  for (const l of st.layers) {
    if (l.id === "background" && C.bg) l.paint["background-color"] = C.bg;
    if (paint[l.id]) { l.paint["line-color"] = paint[l.id]; if (l.id === "highway_minor") l.paint["line-opacity"] = 1; }
    if (wider.has(l.id)) l.paint["line-width"] = scale(l.paint["line-width"], 1.25);
    if (l.id === "highway_minor") out.push({ ...l, id: "highway_minor_casing", paint: { "line-color": C.minCase, "line-width": scale(l.paint["line-width"], 1.6) } });
    if (l.type === "symbol" && l.paint && "text-color" in l.paint) l.paint["text-color"] = C.text;
    out.push(l);
  }
  st.layers = out;
}
/* stile salvato dall'ultima visita: la mappa si disegna una volta sola, subito con le etichette in italiano */
try { for (const k of ["style-positron", "style-dark", "style2-positron"]) localStorage.removeItem(k); } catch {}
function savedStyle(name) { try { return JSON.parse(localStorage.getItem("style2-" + name)); } catch { return null; } }
const blankStyle = () => ({ version: 8, glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
  layers: [{ id: "bg", type: "background", paint: { "background-color": darkMQ.matches ? "#0c0c0c" : "#f8f4f0" } }] });
const styleName = () => darkMQ.matches ? "dark" : "bright";
const savedView = JSON.parse(localStorage.getItem("view2") || "null");
const map = new maplibregl.Map({
  container: "map", style: savedStyle(styleName()) || blankStyle(),
  center: savedView ? [savedView.lng, savedView.lat] : [12.5, 41.9], zoom: savedView ? savedView.z : 4.6,
  minZoom: 4, maxZoom: 18, maxBounds: [[2, 33], [23, 50]], attributionControl: false,
  dragRotate: false, pitchWithRotate: false, touchPitch: false, fadeDuration: 0,
});
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: ATTR }), "bottom-left");
// crediti chiusi (resta il pulsante "i"): MapLibre li riapre da solo a ogni ridimensionamento, li apre solo il tocco
{
  const at = document.querySelector(".maplibregl-ctrl-attrib");
  let userTap = 0;
  at.addEventListener("click", () => { userTap = Date.now(); }, true);
  const close = () => { if (Date.now() - userTap > 600 && at.classList.contains("maplibregl-compact-show")) at.classList.remove("maplibregl-compact-show"); };
  new MutationObserver(close).observe(at, { attributes: true, attributeFilter: ["class"] }); close();
}
if (!savedView) map.fitBounds([[6.6, 36.6], [18.5, 47.1]], { padding: { top: 120, bottom: PEEK + 10, left: 10, right: 10 }, animate: false });
if (savedStyle(styleName())) italianStyle(styleName()).catch(() => {});   // aggiorna la copia per la prossima volta
else italianStyle(styleName()).then(st => map.setStyle(st, { diff: false })).catch(() => {});
darkMQ.addEventListener("change", () => {
  const cached = savedStyle(styleName());
  if (cached) map.setStyle(cached, { diff: false });
  else italianStyle(styleName()).then(st => map.setStyle(st, { diff: false })).catch(() => {});
});

/* immagini "pillola" per le etichette del prezzo (adattabili al testo) */
function pillImage(fill, stroke) {
  const r = 2, w = 34 * r, h = 24 * r, c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  g.beginPath(); g.roundRect(2 * r, 2 * r, w - 4 * r, h - 4 * r, (h - 4 * r) / 2);
  g.fillStyle = fill; g.fill(); g.lineWidth = 2 * r; g.strokeStyle = stroke; g.stroke();
  return { img: g.getImageData(0, 0, w, h), opts: { pixelRatio: r, stretchX: [[12 * r, 22 * r]], stretchY: [[11 * r, 13 * r]], content: [9 * r, 4 * r, 25 * r, 20 * r] } };
}
function addStationLayers() {
  if (map.getSource("st")) return;
  const pills = { open: [COLORS.open, "#fff"], soon: [COLORS.soon, "#fff"], self: [COLORS.self, "#fff"], closed: [COLORS.closed, "#fff"], unknown: [COLORS.unknown, "#fff"],
    "open-w": [COLORS.open, "#f08c00"], "soon-w": [COLORS.soon, "#f08c00"], "self-w": [COLORS.self, "#f08c00"], "closed-w": [COLORS.closed, "#f08c00"], "unknown-w": [COLORS.unknown, "#f08c00"] };
  for (const [k, [f, st]] of Object.entries(pills)) if (!map.hasImage("pill-" + k)) { const p = pillImage(f, st); map.addImage("pill-" + k, p.img, p.opts); }
  map.addSource("st", { type: "geojson", data: geojson() });
  map.addSource("me", { type: "geojson", data: meGeojson() });
  const st = ["get", "st"];
  // alone della stazione selezionata
  map.addLayer({ id: "st-sel", type: "circle", source: "st", filter: ["==", ["get", "sel"], 1],
    paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 13, 11, 18, 14, 26], "circle-color": "#1f5eff", "circle-opacity": .22 } });
  // pallini (zoom basso) e punto d'ancoraggio (zoom alto)
  map.addLayer({ id: "st-dot", type: "circle", source: "st", layout: { "circle-sort-key": ["get", "z"] },
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 4, ["match", st, "closed", 2.5, 3.5], 9, ["match", st, "closed", 4.5, 6.5], 11, ["match", st, "closed", 4.5, 6.5], 11.01, 3],
      "circle-color": ["match", st, "open", COLORS.open, "soon", COLORS.soon, "self", COLORS.self, "unknown", COLORS.unknown, COLORS.closed],
      "circle-stroke-color": ["case", ["==", ["get", "w"], 1], "#f08c00", "#ffffff"],
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 4, 1, 9, 2, 11.01, 1.5],
      "circle-opacity": ["match", st, "closed", .85, 1], "circle-stroke-opacity": ["match", st, "closed", .85, 1],
    } });
  // pillole col prezzo (zoom alto)
  map.addLayer({ id: "st-pill", type: "symbol", source: "st", minzoom: 11,
    layout: {
      "symbol-sort-key": ["get", "z"], "text-field": ["get", "label"], "text-font": ["Noto Sans Bold"], "text-size": 13,
      "text-anchor": "bottom", "text-offset": [0, -0.85], "icon-image": ["concat", "pill-", st, ["case", ["==", ["get", "w"], 1], "-w", ""]],
      "icon-text-fit": "both", "text-allow-overlap": true, "icon-allow-overlap": true, "text-ignore-placement": true, "icon-ignore-placement": true,
    },
    paint: { "text-color": ["match", st, "unknown", "#2f2800", "#ffffff"] } });
  // la mia posizione
  map.addLayer({ id: "me-acc", type: "circle", source: "me", paint: { "circle-color": "#1f5eff", "circle-opacity": state.me ? .12 : 0,
    "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 0, 0, 20, ["/", ["get", "acc"], 0.075]] } });
  map.addLayer({ id: "me-dot", type: "circle", source: "me", paint: { "circle-radius": 8, "circle-color": "#1f5eff", "circle-stroke-width": 3, "circle-stroke-color": "#fff",
    "circle-opacity": state.me ? 1 : 0, "circle-stroke-opacity": state.me ? 1 : 0 } });
}
map.on("style.load", addStationLayers);
let revealed = false, mapIdle = false;
function tryReveal(force) {
  if (revealed || !(force || (mapIdle && state.data))) return;
  revealed = true; $("#map").classList.add("ready");
}
const onIdle = () => { if (map.getStyle().layers.length > 1) { mapIdle = true; map.off("idle", onIdle); tryReveal(); } };
map.on("idle", onIdle);
setTimeout(() => tryReveal(true), 6000);   // mai una mappa vuota troppo a lungo

// in modalità viaggio la mappa mostra solo le soste del percorso
function visible(s) { return state.tripIds ? state.tripIds.has(s.id) : s === state.selected || state.mode === "all" || isAvail(s); }
const ZK = { open: 5, soon: 4, self: 3, unknown: 2, closed: 1 };
function mapZ(st) { return ZK[st] || 0; }
function geojson() {
  if (!state.data) return { type: "FeatureCollection", features: [] };
  return { type: "FeatureCollection", features: state.data.stations.filter(visible).map(s => ({
    type: "Feature", geometry: { type: "Point", coordinates: [s.lon, s.lat] },
    properties: { id: s.id, st: s._r.st, w: s._r.warns.length ? 1 : 0, sel: s === state.selected ? 1 : 0,
      z: s === state.selected ? 9 : ZK[s._r.st], label: s._r.st === "closed" ? "Chiuso" : s.price ? fmtPrice(curPrice(s)).slice(0, 4) : "?" },
  })) };
}
const meGeojson = () => ({ type: "FeatureCollection", features: state.me ? [{ type: "Feature",
  geometry: { type: "Point", coordinates: [state.me.lng, state.me.lat] }, properties: { acc: Math.min(state.meAcc || 0, 2000) / Math.cos(state.me.lat * Math.PI / 180) } }] : [] });
function refreshMarkers() {
  const src = map.getSource("st");
  if (src) src.setData(geojson());
}

map.on("movestart", e => { if (e.originalEvent) state.followMe = false; });
map.on("moveend", () => {
  const c = map.getCenter();
  localStorage.setItem("view2", JSON.stringify({ lat: c.lat, lng: c.lng, z: map.getZoom() }));
  if (!state.selected) renderList();
});
/* tocco sulla mappa: apre il distributore più vicino al dito (tolleranza ampia), altrimenti chiude */
map.on("click", e => {
  const tol = 18, p = e.point;
  const feats = map.getSource("st") ? map.queryRenderedFeatures([[p.x - tol, p.y - tol], [p.x + tol, p.y + tol + 10]], { layers: ["st-pill", "st-dot"] }) : [];
  if (feats.length) {
    const best = feats.map(f => { const q = map.project(f.geometry.coordinates); return [Math.hypot(q.x - p.x, q.y - 6 - p.y) - f.properties.z * 3, f]; })
      .sort((a, b) => a[0] - b[0])[0][1];
    openDetail(best.properties.id); return;
  }
  if (state.selected) closeDetail(); else setSnap("peek");
});
map.on("mouseenter", "st-dot", () => { map.getCanvas().style.cursor = "pointer"; });
map.on("mouseleave", "st-dot", () => { map.getCanvas().style.cursor = ""; });

/* ============================== posizione ============================== */
function onPosition(p) {
  const first = !state.me;
  state.me = { lat: p.coords.latitude, lng: p.coords.longitude };
  state.meAcc = p.coords.accuracy;
  if (map.getSource("me")) map.getSource("me").setData(meGeojson());
  if (first && map.getLayer("me-dot")) {
    map.setPaintProperty("me-acc", "circle-opacity", .12);
    map.setPaintProperty("me-dot", "circle-opacity", 1); map.setPaintProperty("me-dot", "circle-stroke-opacity", 1);
  }
  stopSpin(); $("#locate").classList.add("active");
  state.locating = false;
  if (first && !state.centeredOnMe && !state.selected && state.data) { fitNearby(!revealed); state.centeredOnMe = true; }
  if (!state.selected) renderList(); else renderDetail();
}
/* l'icona smette di girare alla fine del giro, senza scatto all'indietro */
function locatingDone() {
  if (!state.locating) return;
  state.locating = false; clearTimeout(locatingDone.t);
  if (!state.selected) renderList();
}
function stopSpin() {
  const b = $("#locate");
  if (!b.classList.contains("busy") || b.dataset.stopping) return;
  b.dataset.stopping = "1";
  const done = () => { b.classList.remove("busy"); delete b.dataset.stopping; };
  b.querySelector("svg").addEventListener("animationiteration", done, { once: true });
  setTimeout(() => { if (b.dataset.stopping) done(); }, 1100);
}
function onPositionError(err) {
  locatingDone();
  $("#locate").classList.remove("busy", "active");
  if (err.code === 1) toast("Posizione non consentita. Attivala nelle impostazioni del browser per vedere i distributori vicini a te.", 6000);
  else if (!state.me) toast("Non riesco a trovare la tua posizione. Cerca un luogo dalla barra in alto.", 5000);
}
function startLocating(userAction) {
  if (!("geolocation" in navigator)) { if (userAction) toast("Questo browser non fornisce la posizione."); return; }
  if (!window.isSecureContext) { if (userAction) toast("La posizione funziona solo dall'indirizzo https."); return; }
  if (state.watchId === null) {
    $("#locate").classList.add("busy");
    state.watchId = navigator.geolocation.watchPosition(onPosition, e => {
      navigator.geolocation.clearWatch(state.watchId); state.watchId = null; onPositionError(e);
    }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
  }
  if (userAction && state.me) { closeDetail(true); setSnap("peek"); fitNearby(); }
}
$("#locate").onclick = () => startLocating(true);

/* margini della parte di mappa non coperta da barra superiore e pannello */
function mapPadding(extra = 0) {
  const h = window.innerHeight;
  if (isDesktop()) return { top: 30 + extra, bottom: 30 + extra, left: 400 + extra, right: 30 + extra };
  const covered = state.snap === "peek" ? PEEK : sheet.offsetHeight - snapY(state.snap);
  return { top: 120 + extra, bottom: Math.min(covered, h - 360) + extra, left: 16 + extra, right: 16 + extra };
}
/* inquadra la mia posizione e i 3 distributori visibili più vicini (entro 40 km) */
function fitNearby(instant) {
  if (state.tripOpen) return;   // in modalità viaggio la mappa resta sul percorso
  const me = state.me;
  state.followMe = true;
  const near = state.data.stations.filter(visible).map(s => [distKm(me.lat, me.lng, s.lat, s.lon), s])
    .sort((a, b) => a[0] - b[0]).slice(0, 3).filter(([d]) => d < 40);
  if (!near.length) { if (instant) map.jumpTo({ center: [me.lng, me.lat], zoom: 11 }); else centerOn(me, 11); state.followMe = true; return; }
  const b = new maplibregl.LngLatBounds([me.lng, me.lat], [me.lng, me.lat]);
  for (const [, s] of near) b.extend([s.lon, s.lat]);
  map.fitBounds(b, { padding: mapPadding(30), maxZoom: 14, duration: instant ? 0 : 700, essential: true });
}
function centerOn(ll, zoom) {
  state.followMe = false;
  // "offset" (non "padding"): in MapLibre il padding di flyTo resta memorizzato e falsa i fitBounds successivi
  const p = mapPadding();
  map.flyTo({ center: [ll.lng ?? ll.lon, ll.lat], zoom: zoom ?? map.getZoom(), offset: [(p.left - p.right) / 2, (p.top - p.bottom) / 2],
    duration: 600, essential: true });
}

/* ============================== pannello (bottom sheet) ============================== */
const sheet = $("#sheet"), body = $("#sheetBody");
function snapY(name) {
  const H = sheet.offsetHeight;
  return { full: 0, half: Math.round(H * 0.46), peek: H - PEEK }[name];
}
function setSnap(name) {
  if (isDesktop()) { body.style.paddingBottom = ""; return; }
  state.snap = name; sheet.dataset.snap = name;
  const ty = snapY(name);
  sheet.style.transform = `translateY(calc(${ty}px - var(--safe-b)))`;
  body.style.paddingBottom = `calc(${ty}px + var(--safe-b) + 16px)`;
  if (name === "peek") body.scrollTop = 0;
}
(function dragSheet() {
  let startY = 0, startT = 0, lastY = 0, lastT = 0, vel = 0, dragging = false, moved = false, fromBody = false;
  const currentT = () => new DOMMatrix(getComputedStyle(sheet).transform).m42;
  sheet.addEventListener("pointerdown", e => {
    if (isDesktop() || e.button > 0 || e.target.closest("button, a, input, summary")) return;
    fromBody = body.contains(e.target);
    if (fromBody && state.snap === "full" && body.scrollTop > 0) return;
    dragging = true; moved = false; startY = lastY = e.clientY; startT = currentT(); lastT = performance.now(); vel = 0;
  });
  window.addEventListener("pointermove", e => {
    if (!dragging) return;
    const dy = e.clientY - startY;
    if (!moved) {
      if (Math.abs(dy) < 8) return;
      // nel pannello aperto del tutto, trascinare in su fa scorrere l'elenco
      if (fromBody && state.snap === "full" && dy < 0) { dragging = false; return; }
      moved = true; sheet.classList.add("dragging");
    }
    const now = performance.now();
    vel = (e.clientY - lastY) / Math.max(1, now - lastT); lastY = e.clientY; lastT = now;
    sheet.style.transform = `translateY(${Math.max(0, Math.min(snapY("peek") + 40, startT + dy))}px)`;
  }, { passive: true });
  const up = () => {
    if (!dragging) return;
    dragging = false; sheet.classList.remove("dragging");
    if (!moved) return;
    suppressClick = true; setTimeout(() => { suppressClick = false; }, 50);
    const t = currentT(), opts = ["full", "half", "peek"].map(n => [n, snapY(n)]);
    let target;
    if (vel < -0.4) target = opts.filter(([, y]) => y < t - 10).pop() || opts[0];
    else if (vel > 0.4) target = opts.find(([, y]) => y > t + 10) || opts[2];
    else target = opts.reduce((a, b) => Math.abs(b[1] - t) < Math.abs(a[1] - t) ? b : a);
    setSnap(target[0]);
  };
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  $("#grab").addEventListener("click", () => setSnap(state.snap === "peek" ? "half" : state.snap === "half" ? "full" : "half"));
})();
let suppressClick = false;
sheet.addEventListener("click", e => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } }, true);
window.addEventListener("resize", () => setSnap(state.snap));

/* ============================== elenco ============================== */
function refPoint() {
  if (state.me && state.followMe) return { p: state.me, me: true };
  const c = map.getCenter();
  if (state.me && (distKm(c.lat, c.lng, state.me.lat, state.me.lng) < 12 || map.getZoom() < 8)) return { p: state.me, me: true };
  return { p: c, me: false };
}
function isOpen(s) { return s._r.st === "open" || s._r.st === "soon"; }
function isUnknown(s) { return s._r.st === "unknown"; }
// "Aperti ora" mostra anche i self-service da verificare e chi non ha comunicato l'orario
function isAvail(s) { return isOpen(s) || s._r.st === "self" || isUnknown(s); }
function countKinds(stations) {
  return {
    nOpen: stations.filter(isOpen).length,
    nSelf: stations.filter(s => s._r.st === "self").length,
    nUnk: stations.filter(isUnknown).length,
  };
}
function openSummary(nOpen, nSelf, nUnk, where) {
  const bits = [`${nOpen} ${nOpen === 1 ? "aperto" : "aperti"}`];
  if (nSelf) bits.push(`${nSelf} self-service`);
  if (nUnk) bits.push(`${nUnk} con orario non comunicato`);
  return bits.join(" + ") + (where ? " " + where : "");
}
function italySummary(nOpen, nSelf, nUnk) {
  let t = `${nOpen} ${nOpen === 1 ? "aperto" : "aperti"} in Italia`;
  if (nSelf) t += ` + ${nSelf} self-service`;
  if (nUnk) t += ` + ${nUnk} senza orario`;
  return t;
}
function listTitleText(mode, me) {
  if (mode === "open") return me ? "Vicino a te" : "In quest'area";
  return me ? "Distributori vicino a te" : "Distributori in quest'area";
}
function emptyListHtml(mode) {
  if (mode === "open")
    return `<li class="empty"><b>Nessun distributore aperto o con orario non comunicato qui vicino</b>Allarga la mappa o passa a Tutti per vedere anche i chiusi.</li>`;
  return `<li class="empty"><b>Nessun distributore qui vicino</b>Allarga la mappa o cerca un altro luogo.</li>`;
}
let lastListKey = null;
/* la lista entra in dissolvenza solo quando cambia davvero (titolo diverso); gli aggiornamenti successivi restano fermi */
function animateList(key) {
  $("#cards").removeAttribute("aria-busy");
  const now = performance.now();
  if (key === lastListKey) {
    // ridisegno subito dopo un cambio: le schede nuove proseguono l'animazione da dove era arrivata
    const el = now - animateList.at;
    if (el < 400) [...$("#cards").children].forEach((e, i) => { e.style.animationDelay = (Math.min(i + 1, 5) * 40 - el) + "ms"; e.classList.add("in"); });
    return;
  }
  lastListKey = key; animateList.at = now;
  const items = [$("#listTitle"), $("#listSub"), ...$("#cards").children];
  items.forEach(e => e.classList.remove("in")); void $("#listView").offsetWidth;
  items.forEach((e, i) => { e.style.animationDelay = i > 1 ? Math.min(i - 1, 5) * 40 + "ms" : ""; e.classList.add("in"); });
}
function renderList() {
  if (!state.data || (state.locating && !state.me)) return;
  const el = $("#cards");
  if (!state.me && map.getZoom() < 8) {
    $("#listTitle").textContent = "Metano aperto adesso";
    const nat = countKinds(state.data.stations);
    $("#listSub").textContent = italySummary(nat.nOpen, nat.nSelf, nat.nUnk);
    el.innerHTML = `<li class="empty"><b>Dove sei?</b>Attiva la posizione o cerca un luogo per vedere i distributori più vicini.
      <div style="margin-top:12px"><button class="btn primary small" data-locate>Usa la mia posizione</button></div></li>`;
    animateList("where");
    return;
  }
  const { p, me } = refPoint();
  const all = state.data.stations.map(s => [distKm(p.lat, p.lng, s.lat, s.lon), s]);
  const near = all.filter(([d]) => d <= NEAR_KM);
  const { nOpen, nSelf, nUnk } = countKinds(near.map(([, s]) => s));
  let rows = all.filter(([, s]) => state.mode === "all" || isAvail(s));
  if (state.sort === "price") {
    let r = rows.filter(([d, s]) => d <= NEAR_KM && s.price);
    if (r.length < 3) r = rows.filter(([d, s]) => d <= NEAR_KM * 2 && s.price);
    rows = r.sort((a, b) => curPrice(a[1]) - curPrice(b[1]) || a[0] - b[0]);
  } else rows.sort((a, b) => a[0] - b[0]);
  rows = rows.slice(0, LIST_MAX);
  $("#listTitle").textContent = listTitleText(state.mode, me);
  $("#listSub").textContent = openSummary(nOpen, nSelf, nUnk, `entro ${NEAR_KM} km`);
  let html = rows.map(([d, s]) => cardHtml(s, d)).join("");
  if (!rows.length) html = emptyListHtml(state.mode);
  el.innerHTML = html;
  animateList($("#listTitle").textContent);
}
function cardHtml(s, d) {
  const r = s._r;
  const late = r.st === "soon" && driveMin(d) > r.closesIn;
  return `<li class="card" data-id="${s.id}">
    <div class="t">${esc(stationTitle(s))}</div><div class="d">${fmtKm(d)}</div>
    <div class="a">${esc(stationAddress(s))}</div><div class="pr">${priceHtml(s, " €/kg")}</div>
    <div class="s"><span class="pill ${r.st}">${esc(r.short)}</span>${late ? '<span class="flag">Potresti non arrivare in tempo</span>' : ""}${r.warns.length ? '<span class="flag">Da verificare</span>' : ""}${s.type === "Autostradale" ? '<span class="tag">Autostrada</span>' : ""}</div>
  </li>`;
}
$("#cards").addEventListener("click", e => {
  if (e.target.closest("[data-locate]")) { startLocating(true); return; }
  const c = e.target.closest(".card"); if (c) openDetail(+c.dataset.id);
});

/* ============================== dettaglio ============================== */
function openDetail(id, fromHistory) {
  const s = state.byId.get(id); if (!s) return;
  const prev = state.selected;
  state.selected = s;
  if (!fromHistory) {
    if (prev) history.replaceState({ d: id }, "", `#d${id}`);
    else history.pushState({ d: id }, "", `#d${id}`);
  }
  $("#listView").hidden = true; $("#tripView").hidden = true; $("#detailView").hidden = false;
  renderDetail(); body.scrollTop = 0;
  if (state.snap !== "full") setSnap("half");
  refreshMarkers();
  if (prev !== s) setTimeout(() => centerOn({ lat: s.lat, lng: s.lon }, Math.max(map.getZoom(), 13)), 30);
}
function closeDetail(skipHistory) {
  if (!state.selected) return;
  if (!skipHistory && history.state && history.state.d) { history.back(); return; }
  if (location.hash) history.replaceState(null, "", location.pathname);
  showList();
}
function showList() {
  state.selected = null;
  $("#detailView").hidden = true;
  if (state.tripOpen) { $("#tripView").hidden = false; refreshMarkers(); return; }
  $("#listView").hidden = false;
  refreshMarkers(); renderList();
}
window.addEventListener("popstate", e => {
  if (e.state && e.state.d) openDetail(e.state.d, true); else showList();
});
const IC = {
  back: '<svg class="ico" viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  close: '<svg class="ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  nav: '<svg viewBox="0 0 24 24"><path d="M3 11l18-8-8 18-2-8z"/></svg>',
  call: '<svg viewBox="0 0 24 24"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>',
};
/* navigatore per le indicazioni: Google Maps o Mappe di Apple, a scelta (ricordata se vuoi) */
const NAV = {
  google: { name: "Google Maps", url: s => `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}&travelmode=driving` },
  apple: { name: "Mappe di Apple", url: s => `https://maps.apple.com/?daddr=${s.lat},${s.lon}&dirflg=d` },
};
const navPref = () => NAV[localStorage.getItem("navApp")] ? localStorage.getItem("navApp") : null;
function setNavPref(v) {
  if (v) localStorage.setItem("navApp", v); else localStorage.removeItem("navApp");
  syncNavSetting();
  if (state.selected) renderDetail();
}
function syncNavSetting() {
  const p = navPref();
  document.querySelectorAll("#navSetting button").forEach(b => b.setAttribute("aria-checked", String(b.dataset.nav === (p || "ask"))));
}
function openNavPick() {
  const s = state.selected; if (!s) return;
  const d = $("#navPick");
  // l'app predefinita (o quella tipica del telefono) in cima
  const first = navPref() || (isIOS ? "apple" : "google");
  const order = first === "apple" ? ["apple", "google"] : ["google", "apple"];
  d.querySelector(".nav-opts").innerHTML = order.map(k => `<a class="btn wide${k === first ? " primary" : ""}" data-nav="${k}" href="${NAV[k].url(s)}" target="_blank" rel="noopener">${IC.nav} ${NAV[k].name}</a>`).join("");
  $("#navRemember").checked = true;
  d.showModal();
}
$("#navPick").addEventListener("click", e => {
  const a = e.target.closest("a[data-nav]");
  if (a) { if ($("#navRemember").checked) setNavPref(a.dataset.nav); $("#navPick").close(); return; }
  if (e.target === $("#navPick")) $("#navPick").close();
});
document.querySelectorAll("#navSetting button").forEach(b => b.onclick = () => setNavPref(b.dataset.nav === "ask" ? null : b.dataset.nav));
syncNavSetting();

function renderDetail() {
  const s = state.selected; if (!s) return;
  const t = romeNow(), r = s._r, hol = isHoliday(t);
  const d = state.me ? distKm(state.me.lat, state.me.lng, s.lat, s.lon) : null;
  const age = priceAgeDays(s);
  const tel = s.phone ? s.phone.replace(/[^\d+]/g, "") : "";
  const late = d != null && r.st === "soon" && driveMin(d) > r.closesIn;
  let h = `<div class="dt-head"><button class="icon-btn back" data-close aria-label="Torna all'elenco">${IC.back}</button>
    <h2>${esc(stationTitle(s))}</h2><button class="icon-btn" data-close aria-label="Chiudi">${IC.close}</button></div>
    <p class="dt-sub">${esc(stationAddress(s))}${s.prov ? ` (${esc(s.prov)})` : ""}${d != null ? " · " + fmtKm(d) : ""}</p>
    <div class="dt-status ${r.st}"><div><b>${esc(r.head)}</b><span>${esc(r.detail)}</span></div>
      ${s.prices ? `<div class="dt-price two"><b><i>Self</i> ${fmtPrice(s.prices.self.price)} €</b><b><i>Servito</i> ${fmtPrice(s.prices.serv.price)} €</b><small>al kg · ${fmtAge(age)}</small></div>` : s.price ? `<div class="dt-price"><b>${fmtPrice(s.price.price)} €</b><small>al kg · ${fmtAge(age)}</small></div>` : ""}</div>`;
  const tags = [];
  if (s.type === "Autostradale") tags.push("Autostrada");
  if (s.only_cng) tags.push("Solo metano");
  if (s.selfCng) tags.push("Metano self-service");
  if (tags.length) h += `<div class="tags">${tags.map(x => `<span class="tag">${x}</span>`).join("")}</div>`;
  if (late) h += `<div class="alert">A ${fmtKm(d)} di distanza potresti non arrivare prima della chiusura.</div>`;
  for (const w of r.warns) h += `<div class="alert">${esc(w)}</div>`;
  const pref = navPref();
  const navBtn = pref ? `<a class="btn primary" href="${NAV[pref].url(s)}" target="_blank" rel="noopener">${IC.nav} Indicazioni</a>`
    : `<button class="btn primary" data-nav-pick>${IC.nav} Indicazioni</button>`;
  h += `<div class="actions${tel ? "" : " one"}">${navBtn}${tel ? `<a class="btn" href="tel:${esc(tel)}">${IC.call} Chiama</a>` : ""}</div>`;
  if (pref) h += `<p class="nav-pref">Con ${NAV[pref].name} · <button class="link" data-nav-pick>Cambia</button></p>`;
  h += `<div class="sec"><h3>Orari</h3>`;
  if (r.src) {
    const holMissing = holidayHoursMissing(r.src.week, t);
    const todayKey = hol ? 8 : t.wd;
    const keys = [1, 2, 3, 4, 5, 6, 7].concat(hol || r.src.week.days["8"] != null ? [8] : []);
    h += `<table class="hours">${keys.map(k => `<tr class="${k === todayKey ? "today" : ""}"><td>${DAY[k]}</td><td>${esc(describeDay(k === 8 && holMissing ? null : r.src.week.days[String(k)]))}</td></tr>`).join("")}</table>`;
    if (holMissing) {
      const usual = describeDay(r.src.week.days[String(t.wd)]);
      h += `<p class="note">Oggi è festivo e l'orario dei festivi non è comunicato. Nei giorni normali, ${DAY[t.wd].toLowerCase()}: ${esc(usual)}. Questo è l'orario dei giorni normali, non quello dei festivi.</p>`;
    }
    const note = r.src.src === "self" ? "Orari del metano self-service (con e senza personale), dalla mappa self-service di Federmetano."
      : r.src.src === "osm_cng" ? "Orari di erogazione del metano, da OpenStreetMap."
      : r.src.src === "mimit" ? "Orari dell'impianto comunicati dal gestore al Ministero. L'erogazione del metano può avere orari più ridotti."
      : "Orari dell'impianto da OpenStreetMap. L'erogazione del metano può avere orari più ridotti.";
    h += `<p class="note">${note}${r.src.checked ? ` Verificati il ${esc(r.src.checked)}.` : ""}</p>`;
  } else {
    h += `<p class="note">Il gestore non ha comunicato gli orari${tel ? ": chiama prima di andare." : "."}</p>`;
  }
  if (s.selfCng || (r.src && r.src.src === "self"))
    h += `<p class="note"><b>Self-service del metano:</b> la prima volta serve il tutorial e l'abilitazione (<a href="https://www.iovadoametano.it" target="_blank" rel="noopener">iovadoametano.it</a>); si paga solo con carta o bancomat.</p>`;
  const others = s.hours.filter(x => x !== r.src && (x.raw || x.week));
  if (others.length) {
    h += `<details class="src"><summary>Altre fonti di orario</summary>${others.map(o => {
      if (o.raw) return `<p><b>${SRC_NAME[o.src] || o.src}:</b> ${esc(o.raw)}</p>`;
      const miss = holidayHoursMissing(o.week, t);
      const ks = [1, 2, 3, 4, 5, 6, 7].concat(hol || (o.week && o.week.days["8"] != null) ? [8] : []);
      const txt = ks.map(k => DAY[k].slice(0, 3) + " " + describeDay(k === 8 && miss ? null : o.week.days[String(k)])).join(", ");
      return `<p><b>${SRC_NAME[o.src] || o.src}:</b> ${esc(txt)}</p>`;
    }).join("")}</details>`;
  }
  h += `</div><div class="foot">${s.name ? `Impianto «${esc(smartCase(s.name))}» · ` : ""}${esc(smartCase(stripLegal(s.operator)))}<br>
    Fonte: ${s.fm ? "Federmetano, mappa dei distributori self-service" : `MIMIT Osservaprezzi Carburanti (ID ${s.id})`}${s.osm ? ` · <a href="https://www.openstreetmap.org/${esc(s.osm)}" target="_blank" rel="noopener">OpenStreetMap</a>` : ""}</div>`;
  $("#detailView").innerHTML = h;
}
$("#detailView").addEventListener("click", e => {
  if (e.target.closest("[data-close]")) closeDetail();
  else if (e.target.closest("[data-nav-pick]")) openNavPick();
});

/* ============================== filtri ============================== */
function setMode(m) {
  state.mode = m; localStorage.setItem("mode", m);
  document.querySelectorAll("#top .seg button").forEach(b => b.setAttribute("aria-checked", String(b.dataset.mode === m)));
  if (state.data) { refreshMarkers(); renderList(); }
}
document.querySelectorAll("#top .seg button").forEach(b => b.onclick = () => setMode(b.dataset.mode));
document.querySelectorAll(".sort button").forEach(b => b.onclick = () => {
  state.sort = b.dataset.sort;
  document.querySelectorAll(".sort button").forEach(x => x.setAttribute("aria-checked", String(x === b)));
  renderList(); body.scrollTop = 0;
});

/* ============================== ricerca (Photon, adatto all'autocompletamento) ============================== */
let searchTimer = null, searchSeq = 0, results = [];
const q = $("#q"), sug = $("#suggestions");
q.addEventListener("input", () => {
  $("#clearQ").hidden = !q.value;
  clearTimeout(searchTimer);
  if (q.value.trim().length < 3) { sug.hidden = true; results = []; return; }
  if (!results.length || sug.hidden) { sug.innerHTML = `<li><small>Cerco…</small></li>`; sug.hidden = false; }
  searchTimer = setTimeout(search, 280);
});
q.addEventListener("focus", () => { if (results.length && q.value) sug.hidden = false; });
$("#clearQ").onclick = () => { q.value = ""; results = []; $("#clearQ").hidden = true; sug.hidden = true; q.focus(); };
async function search() {
  const my = ++searchSeq, text = q.value.trim();
  if (text.length < 2) return;
  try {
    const c = map.getCenter();
    const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&lang=default&limit=8&bbox=6.6,35.4,18.6,47.1&layer=city&layer=district&layer=locality&layer=street&layer=house&layer=county&lat=${c.lat.toFixed(3)}&lon=${c.lng.toFixed(3)}`);
    const j = await r.json();
    if (my !== searchSeq) return;
    const rank = f => ({ city: 0, town: 0, village: 1, hamlet: 2, suburb: 2, locality: 3 }[f.properties.osm_value] ??
      (f.properties.osm_key === "place" ? 3 : f.properties.type === "house" ? 4 : 5));
    results = j.features.filter(f => (!f.properties.countrycode || f.properties.countrycode === "IT") &&
        !["railway", "public_transport", "amenity", "shop", "tourism"].includes(f.properties.osm_key))
      .map((f, k) => [f, k]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([f]) => f).slice(0, 6);
    sug.innerHTML = results.length ? results.map((f, i) => {
      const p = f.properties;
      const main = p.name || [p.street, p.housenumber].filter(Boolean).join(" ") || p.city;
      const parts = [p.name && p.street ? [p.street, p.housenumber].filter(Boolean).join(" ") : "", p.city, p.county, p.state];
      const sec = parts.filter((x, k) => x && x !== main && parts.indexOf(x) === k).slice(0, 2).join(", ");
      return `<li role="option" data-i="${i}">${esc(main)}<small>${esc(sec)}</small></li>`;
    }).join("") : `<li><small>Nessun risultato</small></li>`;
    sug.hidden = false;
  } catch {
    if (my === searchSeq) { results = []; sug.innerHTML = `<li><small>Ricerca non disponibile al momento</small></li>`; sug.hidden = false; }
  }
}
function pickResult(i) {
  const f = results[i]; if (!f) return;
  const [lon, lat] = f.geometry.coordinates;
  q.value = f.properties.name || f.properties.city || q.value; $("#clearQ").hidden = false;
  sug.hidden = true; q.blur();
  closeDetail(true);
  const ext = f.properties.extent;
  setSnap("peek");
  if (ext) map.fitBounds([[ext[0], ext[3]], [ext[2], ext[1]]], { padding: mapPadding(20), maxZoom: 12, minZoom: 9, duration: 600 });
  else centerOn({ lat, lng: lon }, 12);
}
sug.addEventListener("click", e => { const li = e.target.closest("li[data-i]"); if (li) pickResult(+li.dataset.i); });
$("#searchForm").addEventListener("submit", async e => {
  e.preventDefault();
  clearTimeout(searchTimer);
  if (!results.length || sug.hidden) await search();
  pickResult(0);
});
document.addEventListener("pointerdown", e => { if (!e.target.closest("#top")) sug.hidden = true; });

/* ============================== varie ============================== */
let toastTimer = null;
function toast(msg, ms = 3500) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
$("#infoBtn").onclick = () => { const d = $("#info"); d.showModal(); d.scrollTop = 0; d.querySelector(".dlg").scrollTop = 0; };
$("#info").addEventListener("click", e => { if (e.target === $("#info")) $("#info").close(); });

function recompute() {
  if (!state.data) return;
  const t = romeNow();
  for (const s of state.data.stations) s._r = stationStatus(s, t);
  refreshMarkers();
  if (state.selected) renderDetail(); else renderList();
}

async function load() {
  const req = early || { net: fetch("stations.json", { cache: "no-cache" }), cached: Promise.resolve(null) };
  early = null;
  if (!state.data) {   // ultimi dati salvati: lista e mappa pronte subito, poi arrivano quelli nuovi
    try { const hit = await req.cached; if (hit) applyData(await hit.json(), true); } catch {}
  }
  try {
    const r = await req.net;
    if (!r.ok) throw new Error(r.status);
    applyData(await r.json(), false);
  } catch (e) {
    if (!state.data) $("#cards").innerHTML = `<li class="empty"><b>Dati non disponibili</b>Controlla la connessione e riprova.
      <div style="margin-top:12px"><button class="btn primary small" onclick="load()">Riprova</button></div></li>`;
  }
}
function applyData(data, fromCache) {
  {
    const selId = state.selected && state.selected.id;
    state.data = data;
    state.byId = new Map(data.stations.map(s => [s.id, s]));
    if (selId) state.selected = state.byId.get(selId) || null;
    const gen = new Date(data.generated);
    const when = gen.toLocaleString("it-IT", { timeZone: "Europe/Rome", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    let info = `${data.count} distributori di metano.`;
    if (data.mimit_extraction) {
      const ex = new Date(data.mimit_extraction + "T12:00:00");
      const exWhen = ex.toLocaleDateString("it-IT", { day: "numeric", month: "long", year: "numeric" });
      info += ` Elenco MIMIT del ${exWhen}.`;
    }
    info += ` Pagina aggiornata il ${when}.`;
    if (data.mimit_fallback) info += " Il Ministero non era raggiungibile: elenco e prezzi vengono dall'ultima estrazione disponibile.";
    $("#dataInfo").textContent = info;
    if (!fromCache && data.mimit_fallback) toast("Dati MIMIT dall'ultima estrazione disponibile: il download non è riuscito.", 6000);
    else if (!fromCache && (Date.now() - gen) / 3600000 > 20) toast(`Stai vedendo i dati salvati del ${when}.`, 5000);
    const autoFit = state.me && !state.centeredOnMe && !location.hash.startsWith("#d");
    if (autoFit) state.followMe = true;   // la lista parla subito di "vicino a te", senza passare da "in quest'area"
    recompute();
    if (autoFit) { fitNearby(!revealed); state.centeredOnMe = true; }
    tryReveal();
    const m = location.hash.match(/^#d(\d+)/);
    if (m && !state.selected && state.byId.has(+m[1])) { history.replaceState({ d: +m[1] }, "", location.hash); openDetail(+m[1], true); }
  }
}

/* ============================== avvio ============================== */
document.querySelectorAll("#top .seg button").forEach(b => b.setAttribute("aria-checked", String(b.dataset.mode === state.mode)));
requestAnimationFrame(() => setSnap("peek"));
state.locating = "geolocation" in navigator && window.isSecureContext;
locatingDone.t = setTimeout(locatingDone, 4000);
load();
(async () => {
  try {
    const p = navigator.permissions && await navigator.permissions.query({ name: "geolocation" });
    if (!p || p.state !== "denied") startLocating(false); else locatingDone();
  } catch { startLocating(false); }
})();
setInterval(recompute, 30000);
setInterval(load, 3 * 3600 * 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) recompute(); });
if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
