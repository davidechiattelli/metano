"use strict";
/* Metanow · Viaggio: percorso con le soste per il metano già pianificate.
   Percorso: OSRM (OpenStreetMap). Soste: distributori lungo il percorso, aperti all'ora in cui ci arrivi,
   scelti per arrivare sempre con una riserva; ogni deviazione è verificata col navigatore stradale.
   Il viaggio si apre in Google Maps o Mappe di Apple con tutte le tappe già inserite. */

const ROUTERS = ["https://routing.openstreetmap.de/routed-car/route/v1/driving/", "https://router.project-osrm.org/route/v1/driving/"];
const CORRIDOR_KM = 4;      // distributori fino a 4 km dal percorso
const STOP_MIN = 12;        // tempo di una sosta per il pieno (minuti)
const MAX_STOPS = 9;        // massimo di tappe intermedie che Google Maps accetta in un link
const trip = { from: null, to: null, plan: null, markers: [], busy: false };
state.tripOpen = false;

/* ---------------- servizi ---------------- */
// servizi pubblici gratuiti: una richiesta alla volta e con calma, per non farsi bloccare
let routerQueue = Promise.resolve(), lastCall = 0;
const routerDown = {};
const pause = ms => new Promise(r => setTimeout(r, ms));
// alts: chiede anche i percorsi alternativi (restituisce l'elenco, il più veloce per primo)
function osrm(points, annotations, alts) {
  const run = routerQueue.then(async () => {
    const wait = 350 - (Date.now() - lastCall); if (wait > 0) await pause(wait);
    try { const rs = await osrmNow(points, annotations, alts); return alts ? rs : rs[0]; } finally { lastCall = Date.now(); }
  });
  routerQueue = run.catch(() => {});
  return run;
}
async function osrmNow(points, annotations, alts) {
  const coords = points.map(p => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(";");
  const qs = `?overview=full&geometries=geojson&steps=${alts ? "true&alternatives=3" : "false"}${annotations ? "&annotations=distance,duration" : ""}`;
  let last;
  for (const base of ROUTERS) {
    if (routerDown[base] > Date.now()) continue;   // irraggiungibile da poco: passo al successivo
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 20000);
        const r = await fetch(base + coords + qs, { signal: ctl.signal }); clearTimeout(tm);
        if (r.status === 429 || r.status >= 500) { last = new Error("HTTP " + r.status); await pause(1500); continue; }
        const j = await r.json();
        if (j.code === "Ok" && j.routes && j.routes.length) return j.routes;
        if (j.code === "NoRoute") throw Object.assign(new Error("Nessun percorso stradale tra questi punti"), { final: true });
        last = new Error(j.message || j.code); break;
      } catch (e) { if (e.final) throw e; last = e; routerDown[base] = Date.now() + 10 * 60000; break; }
    }
  }
  try { return await valhalla(points, annotations, alts); } catch (e) { last = e; }
  throw Object.assign(new Error("Il servizio dei percorsi non risponde. Riprova tra poco."), { cause: last });
}
// riserva: Valhalla (sempre OpenStreetMap), convertito nel formato OSRM usato qui
async function valhalla(points, annotations, alts) {
  const body = { locations: points.map(p => ({ lat: p.lat, lon: p.lon, type: "break" })), costing: "auto", units: "kilometers" };
  if (alts && points.length === 2) body.alternates = 2;
  const r = await fetch("https://valhalla1.openstreetmap.de/route?json=" + encodeURIComponent(JSON.stringify(body)));
  const j = await r.json(); if (!j.trip) throw new Error(j.error || "valhalla");
  const decode = str => { // polyline a 6 decimali
    const out = []; let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (const k of [0, 1]) {
        let b, shift = 0, res = 0;
        do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = res & 1 ? ~(res >> 1) : res >> 1;
        if (k === 0) lat += d; else lon += d;
      }
      out.push([lon / 1e6, lat / 1e6]);
    }
    return out;
  };
  const conv = trip => {
    const legs = trip.legs.map(l => ({ distance: l.summary.length * 1000, duration: l.summary.time, coords: decode(l.shape) }));
    const coordinates = legs.flatMap((l, k) => k ? l.coords.slice(1) : l.coords);
    return { distance: trip.summary.length * 1000, duration: trip.summary.time, geometry: { type: "LineString", coordinates },
      legs: legs.map(l => ({ distance: l.distance, duration: l.duration })) };
  };
  return [conv(j.trip), ...(j.alternates || []).map(a => conv(a.trip))];
}
// nome breve del percorso dalle strade principali (es. «A21 · A1»), come nei navigatori
// tratti autostradali che su OpenStreetMap hanno solo il nome
const ROAD_NAMES = { "Autostrada dei Vini": "A21", "Autostrada del Sole": "A1", "Autostrada Serenissima": "A4", "Autostrada Torino-Milano": "A4",
  "Autostrada Adriatica": "A14", "Autostrada dei Fiori": "A10", "Autostrada Azzurra": "A12", "Autostrada Torino-Savona": "A6",
  "Autostrada dei Laghi": "A8", "Autostrada del Brennero": "A22", "Autostrada dei Parchi": "A24", "Autostrada del Mediterraneo": "A2",
  "Autostrada La Verdemare": "A26", "Autostrada Firenze-Mare": "A11", "Autostrada della Cisa": "A15", "Autostrada dei Due Mari": "A16" };
function routeLabel(route) {
  const steps = (route.legs[0] && route.legs[0].steps) || [];
  const by = new Map();
  for (const st of steps) {
    let ref = (st.ref || "").split(";")[0].trim() || ROAD_NAMES[(st.name || "").trim()] || "";
    if (ref === "A1var") ref = "A1 Variante";
    if (!ref) continue;
    const e = by.get(ref) || { d: 0, first: by.size }; e.d += st.distance; by.set(ref, e);
  }
  const top = [...by.entries()].filter(([, e]) => e.d > 15000).sort((a, b) => b[1].d - a[1].d).slice(0, 3)
    .sort((a, b) => a[1].first - b[1].first).map(([r]) => r);
  return top.length ? top.join(" · ") : (route.legs[0] && route.legs[0].summary) || "";
}

async function photon(text) {
  const c = state.me || map.getCenter();
  const lat = c.lat, lon = c.lng ?? c.lon;
  const base = `https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&lang=default&limit=8&bbox=6.6,35.4,18.6,47.1`;
  // due ricerche: vicino a te (vie, locali) e in tutta Italia (le città lontane, es. «Bari» partendo da Torino)
  const [near, all] = await Promise.all([`${base}&lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`, base]
    .map(u => fetch(u).then(r => r.json()).then(j => j.features).catch(() => [])));
  const rank = f => ({ city: 0, town: 0, village: 1, hamlet: 2, suburb: 2, locality: 3 }[f.properties.osm_value] ??
    (f.properties.osm_key === "place" ? 3 : f.properties.type === "house" ? 4 : 5));
  const big = f => f.properties.osm_key === "place" && ["city", "town"].includes(f.properties.osm_value);
  const seen = new Set(), out = [];
  for (const f of [...all.filter(big), ...near, ...all]) {
    const k = f.properties.osm_type + f.properties.osm_id;
    if (seen.has(k) || (f.properties.countrycode && f.properties.countrycode !== "IT")) continue;
    seen.add(k); out.push(f);
  }
  if (!out.length && !near.length && !all.length) throw new Error("Ricerca dei luoghi non disponibile al momento");
  return out.map((f, k) => [f, k]).sort((x, y) => (big(y[0]) - big(x[0])) || (rank(x[0]) - rank(y[0])) * 0.5 + (x[1] - y[1]) * 0.1).map(([f]) => f).slice(0, 6).map(f => {
    const p = f.properties;
    const main = p.name || [p.street, p.housenumber].filter(Boolean).join(" ") || p.city;
    const parts = [p.name && p.street ? [p.street, p.housenumber].filter(Boolean).join(" ") : "", p.city, p.county, p.state];
    const sec = parts.filter((x, k) => x && x !== main && parts.indexOf(x) === k).slice(0, 2).join(", ");
    const isStreet = p.osm_key === "highway" || p.type === "street";
    return { name: main, sub: sec, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
      street: p.street || (isStreet ? p.name : null), hn: p.housenumber || null, city: p.city || p.town || p.village || p.county || "" };
  }).map((f, k) => [f, k])
    // prima i risultati la cui via (o nome) è proprio quella scritta: «Via dell'Astronauta 12» non deve dare «Via dell'Arco 12a»
    .sort((x, y) => (matches(text, y[0]) - matches(text, x[0])) || x[1] - y[1]).map(([f]) => f)
    .filter((f, k, all) => all.findIndex(g => norm(g.name) === norm(f.name) && g.city === f.city) === k);   // stessa via in più tratti
}
const norm = t => (t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const matches = (text, f) => { const q = norm(text), n = norm(f.street || f.name); return n && q.includes(n) ? 1 : 0; };
// numero civico scritto dall'utente ma assente su OpenStreetMap: lo teniamo. Il percorso usa la posizione della via,
// mentre Google Maps e Mappe di Apple ricevono l'indirizzo scritto e trovano il civico da soli
function houseNumber(text) { const m = text.match(/(?:^|[\s,])(\d{1,4}\s?[a-zA-Z]?(?:\/\d+)?)(?=$|[\s,])/); return m ? m[1].replace(/\s+/g, "") : null; }
function withNumber(f, text) {
  const n = houseNumber(text);
  if (!n || f.hn || !f.street || f.street.includes(n)) return f;
  const name = `${f.street} ${n}`;
  return { ...f, name, sub: [f.city, "civico non in mappa: va alla via"].filter(Boolean).join(" · "), query: f.city ? `${name}, ${f.city}` : name };
}
const placeLabel = f => f.name + (f.city ? ", " + f.city : f.sub ? ", " + f.sub.split(",")[0] : "");

/* ---------------- geometria del percorso ---------------- */
// punti campione ogni ~250 m, ciascuno con km e secondi dalla partenza, in una griglia per trovarli in fretta
function routeIndex(route) {
  const co = route.geometry.coordinates, ann = route.legs[0].annotation;
  const pts = [], grid = new Map(), G = 0.05;
  let km = 0, sec = 0;
  const add = (lon, lat, k, s) => {
    const i = pts.length; pts.push([lat, lon, k, s]);
    const key = Math.floor(lat / G) + "," + Math.floor(lon / G);
    (grid.get(key) || grid.set(key, []).get(key)).push(i);
  };
  add(co[0][0], co[0][1], 0, 0);
  for (let i = 1; i < co.length; i++) {
    const dk = (ann && ann.distance[i - 1] != null ? ann.distance[i - 1] / 1000 : distKm(co[i - 1][1], co[i - 1][0], co[i][1], co[i][0]));
    const ds = ann && ann.duration[i - 1] != null ? ann.duration[i - 1] : dk / 80 * 3600;
    const n = Math.max(1, Math.ceil(dk / 0.25));
    for (let k = 1; k <= n; k++) {
      const f = k / n;
      add(co[i - 1][0] + (co[i][0] - co[i - 1][0]) * f, co[i - 1][1] + (co[i][1] - co[i - 1][1]) * f, km + dk * f, sec + ds * f);
    }
    km += dk; sec += ds;
  }
  const scaleS = route.duration / (sec || 1);   // le durate dei tratti sommano a quella del percorso
  for (const p of pts) p[3] *= scaleS;
  return { pts, grid, G, km, sec: route.duration };
}
function nearestOnRoute(idx, lat, lon) {
  const { grid, G, pts } = idx, ci = Math.floor(lat / G), cj = Math.floor(lon / G);
  let best = null, bd = Infinity;
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
    const list = grid.get((ci + a) + "," + (cj + b)); if (!list) continue;
    for (const i of list) { const d = distKm(lat, lon, pts[i][0], pts[i][1]); if (d < bd) { bd = d; best = i; } }
  }
  return best == null ? null : { i: best, off: bd, km: pts[best][2], sec: pts[best][3] };
}
const atKm = (idx, km) => { // punto del percorso al km dato
  const pts = idx.pts; let lo = 0, hi = pts.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m][2] < km) lo = m + 1; else hi = m; }
  return pts[lo];
};

/* ---------------- pianificazione delle soste ---------------- */
function statusAt(s, date) { return stationStatus(s, romeNow(date)); }
function usableAt(s, date) {
  const r = statusAt(s, date);
  if (r.st === "open") return { r, pen: 0 };
  if (r.st === "soon") return r.closesIn >= 15 ? { r, pen: 8 } : null;
  if (r.st === "self") return { r, pen: 25 };
  if (r.st === "unknown") return { r, pen: 60 };
  return null;   // chiuso a quell'ora
}
// deviazione reale: percorso da 5 km prima a 5 km dopo passando dal distributore, meno lo stesso tratto senza sosta
async function realDetour(idx, c) {
  const a = atKm(idx, Math.max(0, c.km - 5)), b = atKm(idx, Math.min(idx.km, c.km + 5));
  const r = await osrm([{ lat: a[0], lon: a[1] }, { lat: c.s.lat, lon: c.s.lon }, { lat: b[0], lon: b[1] }]);
  return { km: Math.max(0, r.distance / 1000 - (b[2] - a[2])), sec: Math.max(0, r.duration - (b[3] - a[3])) };
}
// percorsi possibili tra partenza e arrivo (il più veloce per primo, poi le alternative)
async function tripRoutes(from, to) {
  const rs = await osrm([from, to], true, true);
  return rs.slice(0, 3).map((route, i) => ({ route, label: routeLabel(route), plan: null, i }));
}
async function planTrip(from, to, rangeNow, rangeFull, progress, departAt = Date.now(), route = null) {
  if (!route) { progress("Calcolo il percorso…"); route = await osrm([from, to], true); }
  const idx = routeIndex(route);
  const reserve = Math.min(50, Math.max(25, rangeFull * 0.1));
  // distributori nel corridoio del percorso
  const lats = idx.pts.map(p => p[0]), lons = idx.pts.map(p => p[1]);
  const box = [Math.min(...lats) - 0.06, Math.max(...lats) + 0.06, Math.min(...lons) - 0.08, Math.max(...lons) + 0.08];
  const cands = [];
  for (const s of state.data.stations) {
    if (s.lat < box[0] || s.lat > box[1] || s.lon < box[2] || s.lon > box[3]) continue;
    const n = nearestOnRoute(idx, s.lat, s.lon);
    if (!n || n.off > CORRIDOR_KM) continue;
    cands.push({ s, km: n.km, sec: n.sec, off: n.off, est: n.off < 0.3 ? 0.6 : 2.6 * n.off + 1 });
  }
  const start = departAt, stops = [], warnings = [];   // orari d'arrivo e aperture calcolati dall'ora di partenza
  let pos = { km: 0, sec: 0 }, range = rangeNow, extraSec = 0, extraKm = 0;
  if (rangeNow < reserve) warnings.push(`Parti con meno della riserva consigliata (${Math.round(reserve)} km): la prima sosta è vicina.`);
  const rejected = new Set();
  while (idx.km - pos.km > range - reserve) {
    if (stops.length >= MAX_STOPS) { warnings.push("Viaggio molto lungo: oltre 9 soste non entrano in un solo link del navigatore."); break; }
    const minRes = stops.length === 0 && rangeNow < reserve ? 5 : reserve;
    const limit = pos.km + range - minRes;
    const minPrice = Math.min(...cands.map(c => c.s.price ? curPrice(c.s) : 9));
    const scoreAll = () => {
      const out = [];
      for (const c of cands) {
        if (rejected.has(c) || c.km <= pos.km + 3 || c.km + c.est / 2 > limit) continue;
        const eta = new Date(start + (c.sec + extraSec) * 1000);
        const u = usableAt(c.s, eta); if (!u) continue;
        const priceGap = c.s.price ? Math.max(0, curPrice(c.s) - minPrice) : 0.15;
        const stale = c.s._r.warns.length ? 30 : 0;
        // il più lontano raggiungibile (meno soste), poco fuori strada, aperto con certezza, poi il prezzo
        out.push({ c, eta, u, base: c.km - pos.km - u.pen - stale - priceGap * 60, score: c.km - pos.km - 4 * c.est - u.pen - stale - priceGap * 60 });
      }
      return out.sort((a, b) => b.score - a.score);
    };
    const span = limit - pos.km;
    let chosen = null;
    for (let round = 0; round < 3 && !chosen; round++) {
      const scored = scoreAll(); if (!scored.length) break;
      // deviazione vera dei candidati migliori (aperti di sicuro e non), misurata in parallelo col navigatore stradale:
      // scarta la carreggiata opposta e le uscite lontane, che dalla mappa sembrano a due passi
      const pool = [...new Set([...scored.filter(x => x.u.pen <= 8).slice(0, 2), ...scored.slice(0, 2), ...scored.slice(2, 4)])].slice(0, 4);
      progress(`Scelgo la sosta ${stops.length + 1}: verifico ${pool.length} distributori…`);
      const results = await Promise.all(pool.map(x => realDetour(idx, x.c).then(det => ({ ...x, det }), () => null)));
      const measured = [];
      results.forEach((x, k) => {
        if (x && x.c.km + x.det.km / 2 <= limit && x.det.km <= 25) measured.push(x);
        else rejected.add(pool[k].c);   // non raggiungibile davvero: non lo riprovo
      });
      for (const x of measured) x.real = x.base - 3 * x.det.km;
      measured.sort((a, b) => b.real - a.real);
      // preferito: aperto di sicuro, abbastanza avanti da non costringere a una sosta in più, poco fuori strada
      chosen = measured.find(x => x.u.pen <= 8 && x.c.km - pos.km >= 0.4 * span && x.det.km <= 8) || measured[0] || null;
    }
    if (!chosen) {
      const gap = Math.round(pos.km + range - minRes);
      warnings.push(`Dopo il km ${Math.round(pos.km)} non trovo distributori di metano aperti raggiungibili con l'autonomia indicata (fino al km ${gap}).`);
      break;
    }
    const c = chosen.c;
    const arriveRange = range - (c.km - pos.km) - chosen.det.km / 2;
    const eta = new Date(start + (c.sec + extraSec + chosen.det.sec / 2) * 1000);
    stops.push({ s: c.s, km: c.km + extraKm + chosen.det.km / 2, arriveRange, eta, r: statusAt(c.s, eta), detour: chosen.det.km });
    extraSec += chosen.det.sec + STOP_MIN * 60; extraKm += chosen.det.km;
    pos = { km: c.km, sec: c.sec }; range = rangeFull - chosen.det.km / 2;
  }
  // percorso finale passando dalle soste (quello che vedrai nel navigatore)
  progress("Preparo il percorso con le soste…");
  const final = stops.length ? await osrm([from, ...stops.map(x => ({ lat: x.s.lat, lon: x.s.lon })), to]) : route;
  // autonomia all'arrivo di ogni tappa, sui km reali dei tratti
  let r = rangeNow, km = 0, sec = 0;
  final.legs.forEach((leg, i) => {
    km += leg.distance / 1000; sec += leg.duration; r -= leg.distance / 1000;
    if (i < stops.length) {
      Object.assign(stops[i], { km, arriveRange: r, eta: new Date(start + (sec + i * STOP_MIN * 60) * 1000) });
      stops[i].r = statusAt(stops[i].s, stops[i].eta);
      r = rangeFull;
    }
  });
  const arrive = { km, range: r, eta: new Date(start + (sec + stops.length * STOP_MIN * 60) * 1000) };
  if (r < 0) warnings.push("Con l'autonomia indicata non arrivi a destinazione: servono altre soste che non ho trovato.");
  else if (r < reserve && !warnings.length) warnings.push(`Arrivi con circa ${Math.round(r)} km di autonomia, sotto la riserva consigliata.`);
  return { route: final, base: route, stops, arrive, warnings, reserve, from, to, rangeNow, rangeFull, start };
}

/* ---------------- link per i navigatori ---------------- */
const ll = p => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
// tappe da passare al navigatore: soste metano più l'eventuale punto di passaggio, nell'ordine di percorrenza
const navStops = p => [...p.stops.map(x => ({ lat: x.s.lat, lon: x.s.lon, km: x.km })), ...(p.via ? [p.via] : [])].sort((a, b) => a.km - b.km);
function googleTripUrl(p) {
  const u = new URLSearchParams({ api: "1", destination: p.to.query || ll(p.to), travelmode: "driving" });
  if (!p.from.me) u.set("origin", p.from.query || ll(p.from));
  const w = navStops(p); if (w.length) u.set("waypoints", w.map(ll).join("|"));
  return "https://www.google.com/maps/dir/?" + u.toString();
}
function appleTripUrl(p) {
  const u = new URLSearchParams();
  if (!p.from.me) u.set("source", p.from.query || ll(p.from));
  u.set("destination", p.to.query || ll(p.to));
  for (const x of navStops(p)) u.append("waypoint", ll(x));
  u.set("mode", "driving");
  return "https://maps.apple.com/directions?" + u.toString();
}

/* ---------------- interfaccia ---------------- */
const fmtDur = s => { const m = Math.round(s / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`; };
function fmtEta(d) {
  const t = romeNow(d), today = romeNow();
  const day = t.wd === today.wd ? "" : (t.wd === today.wd % 7 + 1 ? "domani " : DAY[t.wd].toLowerCase() + " ");
  return day + hm(t.min);
}
function placeField(id, label, ph) {
  return `<label class="tp-field"><span>${label}</span><div class="tp-in"><input id="${id}" type="text" placeholder="${ph}" autocomplete="off" enterkeyhint="next"><ul class="tp-sug" hidden></ul></div></label>`;
}
function tripFormHtml() {
  const full = localStorage.getItem("tripFull") || "";
  return `<div class="dt-head"><button class="icon-btn back" data-trip-close aria-label="Torna all'elenco">${IC.back}</button>
    <h2>Viaggio con soste metano <span class="beta">Beta</span></h2><button class="icon-btn" data-trip-close aria-label="Chiudi">${IC.close}</button></div>
    <p class="dt-sub">Ti dico dove fare il pieno lungo la strada. Preferisco i distributori aperti quando ci arrivi; se l'orario non è comunicato, lo segnalo in giallo.</p>
    <p class="beta-note">Funzione in prova: controlla le soste prima di partire e segnalaci se qualcosa non torna.</p>
    <form id="tripForm" class="tp-form" autocomplete="off">
      ${placeField("tpFrom", "Partenza", "La mia posizione")}
      ${placeField("tpTo", "Destinazione", "Dove vai?")}
      <label class="tp-field"><span>Orario di partenza <small>(vuoto = adesso)</small></span>
        <div class="tp-when"><input id="tpWhen" type="datetime-local"><button type="button" class="btn small" data-when-now>Adesso</button></div></label>
      <div class="tp-row">
        <label class="tp-field"><span>Km che puoi fare adesso</span><input id="tpNow" type="number" inputmode="numeric" min="0" max="2000" placeholder="es. 180" required></label>
        <label class="tp-field"><span>Km con il pieno</span><input id="tpFull" type="number" inputmode="numeric" min="50" max="2000" placeholder="es. 350" value="${esc(full)}" required></label>
      </div>
      <button class="btn primary wide" id="tpGo">Calcola il percorso</button>
      <p class="note" id="tpMsg" role="status"></p>
    </form>
    <div id="tripResult"></div>`;
}
function wirePlace(input, key) {
  const ul = input.parentElement.querySelector(".tp-sug");
  let timer, seq = 0, res = [];
  input.addEventListener("input", () => {
    trip[key] = null; clearTimeout(timer);
    if (input.value.trim().length < 3) { ul.hidden = true; return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      const text = input.value.trim();
      try { res = (await photon(text)).map(f => withNumber(f, text)); } catch { res = []; }
      if (my !== seq) return;
      ul.innerHTML = meItem() + (res.length ? res.map((f, i) => `<li data-i="${i}">${esc(f.name)}<small>${esc(f.sub)}</small></li>`).join("") : `<li><small>Nessun risultato</small></li>`);
      ul.hidden = false;
    }, 280);
  });
  // partenza: «La mia posizione» sempre a portata di dito, anche dopo aver scritto altro
  const meItem = () => key === "from" ? `<li data-me><span>📍 La mia posizione</span><small>${state.me ? "Parti da dove sei adesso" : "Serve il permesso di localizzazione"}</small></li>` : "";
  if (key === "from") input.addEventListener("focus", () => {
    if (input.value.trim().length < 3) { ul.innerHTML = meItem(); ul.hidden = false; }
  });
  ul.addEventListener("click", e => {
    if (e.target.closest("li[data-me]")) {
      trip[key] = null; input.value = ""; ul.hidden = true;   // vuoto = la mia posizione
      if (!state.me) startLocating(false);   // chiede la posizione senza spostare mappa e pannello
      return;
    }
    const li = e.target.closest("li[data-i]"); if (!li) return;
    const f = res[+li.dataset.i]; trip[key] = f; input.value = placeLabel(f); ul.hidden = true;
    localStorage.setItem("trip-" + key, JSON.stringify({ ...f, label: input.value }));
  });
  input.addEventListener("blur", () => setTimeout(() => { ul.hidden = true; }, 200));
  input.resolve = async () => {
    if (trip[key]) return trip[key];
    const text = input.value.trim(); if (!text) return null;
    if (/^la mia posizione$/i.test(text)) return null;
    const r = await photon(text); if (!r.length) throw new Error(`Non trovo «${text}»`);
    const f = withNumber(r[0], text);
    trip[key] = f; input.value = placeLabel(f);
    return f;
  };
}
function openTrip(fromHistory) {
  if (!state.data) return;
  if (state.selected) { state.selected = null; $("#detailView").hidden = true; refreshMarkers(); }
  state.tripOpen = true;
  if (!fromHistory && !(history.state && history.state.trip)) history.pushState({ trip: 1 }, "", "#viaggio");
  $("#listView").hidden = true; $("#tripView").hidden = false;
  if (!$("#tripForm")) {
    $("#tripView").innerHTML = tripFormHtml();
    wirePlace($("#tpFrom"), "from"); wirePlace($("#tpTo"), "to");
    try { const t = JSON.parse(localStorage.getItem("trip-to")); if (t) { trip.to = t; $("#tpTo").value = t.label || t.name; } } catch {}
    $("#tripForm").addEventListener("submit", e => { e.preventDefault(); runTrip(); });
  }
  if (trip.plan) drawTrip();
  setSnap(isDesktop() ? "full" : "full"); body.scrollTop = 0;
}
function closeTrip(skipHistory) {
  if (!state.tripOpen) return;
  if (!skipHistory && history.state && history.state.trip) { history.back(); return; }
  state.tripOpen = false; clearTripMap();
  $("#tripView").hidden = true; $("#listView").hidden = false;
  renderList(); setSnap("half");
}
async function runTrip() {
  if (trip.busy) return;
  const msg = $("#tpMsg"), btn = $("#tpGo");
  const now = +$("#tpNow").value, full = +$("#tpFull").value;
  if (!(full >= 50)) { msg.textContent = "Indica quanti km fai con il pieno."; return; }
  if (!(now >= 0) || $("#tpNow").value === "") { msg.textContent = "Indica quanti km puoi fare adesso."; return; }
  localStorage.setItem("tripFull", String(full));
  trip.busy = true; btn.disabled = true; $("#tripResult").innerHTML = "";
  try {
    let from;
    if ($("#tpFrom").value.trim()) from = await $("#tpFrom").resolve();
    if (!from && state.me) from = { lat: state.me.lat, lon: state.me.lng, name: "La mia posizione", me: true };
    else if (!from) throw new Error("Non conosco la tua posizione: scrivi da dove parti.");
    const to = await $("#tpTo").resolve();
    if (!to) throw new Error("Scrivi la destinazione.");
    if (distKm(from.lat, from.lon, to.lat, to.lon) < 1) throw new Error("Partenza e destinazione coincidono.");
    const when = $("#tpWhen").value ? new Date($("#tpWhen").value).getTime() : Date.now();
    if (when < Date.now() - 10 * 60000) throw new Error("L'orario di partenza è già passato: scegli adesso o un orario futuro.");
    msg.textContent = "Calcolo il percorso…";
    trip.ctx = { from, to, rangeNow: Math.min(now, full), rangeFull: full, departAt: Math.max(when, Date.now()) };
    trip.options = await tripRoutes(from, to);
    trip.sel = 0;
    await planOption(0, t => { msg.textContent = t; });
    msg.textContent = "";
    renderTripResult(); drawTrip(true);
  } catch (e) {
    msg.textContent = e.message || "Qualcosa è andato storto. Riprova.";
  } finally { trip.busy = false; btn.disabled = false; }
}
// punto di passaggio che tiene il navigatore sul percorso alternativo scelto: nel tratto che solo questo percorso fa,
// a meno che una sosta non ci passi già (Google e Apple ricalcolano il loro percorso più veloce tra una tappa e l'altra)
function viaPoint(o) {
  const fastIdx = routeIndex(trip.options[0].route), co = o.route.geometry.coordinates;
  const step = Math.max(1, Math.floor(co.length / 400)), far = [];
  for (let k = 0; k < co.length; k += step) if (!nearestOnRoute(fastIdx, co[k][1], co[k][0])) far.push(k);
  if (far.length < 3) return null;
  const altIdx = routeIndex(o.route);
  const onAlt = p => nearestOnRoute(altIdx, p.lat, p.lon);
  const farPts = far.map(k => ({ lat: co[k][1], lon: co[k][0] }));
  if (o.plan.stops.some(x => farPts.some(q => distKm(q.lat, q.lon, x.s.lat, x.s.lon) < 5))) return null;
  const mid = farPts[Math.floor(farPts.length / 2)], n = onAlt(mid);
  return { lat: mid.lat, lon: mid.lon, km: n ? n.km : 0 };
}
async function planOption(i, progress) {
  const o = trip.options[i], c = trip.ctx;
  if (!o.plan) {
    o.plan = await planTrip(c.from, c.to, c.rangeNow, c.rangeFull, progress, c.departAt, o.route);
    if (i > 0) o.plan.via = viaPoint(o);
  }
  trip.sel = i; trip.plan = o.plan;
}
// scelta di un percorso alternativo: le soste si calcolano la prima volta che lo scegli
async function selectOption(i) {
  if (trip.busy || !trip.options || i === trip.sel || !trip.options[i]) return;
  trip.busy = true;
  const box = $("#tpAltMsg"); if (box) box.textContent = "Calcolo le soste per questo percorso…";
  document.querySelectorAll(".tp-alts button").forEach(b => b.classList.toggle("sel", +b.dataset.alt === i));
  try { await planOption(i, t => { if (box) box.textContent = t; }); renderTripResult(); drawTrip(false); }
  catch (e) { if (box) box.textContent = e.message || "Non riesco a calcolare questo percorso."; }
  finally { trip.busy = false; }
}
function altsHtml() {
  const os = trip.options || []; if (os.length < 2) return "";
  const fastest = os[0].route.duration;
  return `<div class="tp-alts" role="radiogroup" aria-label="Percorsi">${os.map((o, i) => {
    const dur = o.route.duration, km = o.route.distance / 1000;   // stesso metro per tutti: guida senza soste
    const diff = Math.round((o.route.duration - fastest) / 60);
    return `<button type="button" role="radio" aria-checked="${i === trip.sel}" class="${i === trip.sel ? "sel" : ""}" data-alt="${i}">
      <b>${esc(o.label || `Percorso ${i + 1}`)}</b><small>${fmtDur(dur)} · ${Math.round(km)} km</small><small>${o.plan ? (o.plan.stops.length ? `${o.plan.stops.length} ${o.plan.stops.length === 1 ? "sosta" : "soste"} metano` : "nessuna sosta") : "tocca per le soste"}</small>
      <em>${i === 0 ? "Più veloce" : `+${diff} min di guida`}</em></button>`;
  }).join("")}</div><p class="note" id="tpAltMsg" role="status"></p>`;
}
function renderTripResult() {
  const p = trip.plan, st = p.stops;
  const total = p.route.distance / 1000, dur = p.route.duration + st.length * STOP_MIN * 60;
  const extra = total - p.base.distance / 1000;
  let h = `<div class="tp-sum"><div><b>${Math.round(total)} km</b><small>${fmtDur(dur)}${st.length ? " soste incluse" : ""}</small></div>
    <div><b>${st.length ? st.length + (st.length === 1 ? " sosta" : " soste") : "Nessuna sosta"}</b><small>${st.length ? (extra > 0.5 ? `+${fmtKm(extra)} rispetto alla strada diretta` : "senza allungare la strada") : "arrivi con l'autonomia attuale"}</small></div>
    <div><b>${fmtEta(p.arrive.eta)}</b><small>arrivo</small></div></div>`;
  const first = navPref() || (isIOS ? "apple" : "google");
  const order = first === "apple" ? ["apple", "google"] : ["google", "apple"];
  const url = { google: googleTripUrl(p), apple: appleTripUrl(p) };
  h += `<div class="tp-go">${order.map((k, i) => `<a class="btn${i === 0 ? " primary" : ""}" data-nav-open="${k}" href="${esc(url[k])}" target="_blank" rel="noopener">${IC.nav} ${i === 0 ? "Avvia con " : ""}${NAV[k].name}</a>`).join("")}</div>`;
  for (const w of p.warnings) h += `<div class="alert">${esc(w)}</div>`;
  h += `<ol class="tp-steps"><li class="tp-a"><i>A</i><div><b>${esc(p.from.name || "Partenza")}</b><small>Parti ${p.start > Date.now() + 5 * 60000 ? `${fmtEta(new Date(p.start)).replace(/(\d\d:\d\d)$/, "alle $1")} ` : "adesso "}con ${Math.round(p.rangeNow)} km di autonomia</small></div></li>`;
  st.forEach((x, i) => {
    const r = x.r;
    h += `<li class="tp-stop ${r.st}" data-id="${x.s.id}"><i>${i + 1}</i><div>
      <b>${esc(stationTitle(x.s))}${x.s.type === "Autostradale" ? ' <span class="tag">Autostrada</span>' : ""}</b>
      <small>${esc(stationAddress(x.s))}</small>
      <small>Km ${Math.round(x.km)} · arrivi alle ${fmtEta(x.eta)} con ~${Math.max(0, Math.round(x.arriveRange))} km${x.detour > 0.8 ? ` · fuori strada, +${fmtKm(x.detour)} tra andata e ritorno` : " · sul percorso"}</small>
      <span class="pill ${r.st}">${esc(r.st === "self" ? "Self-service" : r.short)}</span>${x.s.price ? `<span class="tp-pr">${priceHtml(x.s, " €/kg")}</span>` : ""}
    </div></li>`;
  });
  if (p.via) h += `<li class="tp-via"><i>·</i><div><b>Punto di passaggio</b><small>Nel navigatore compare come tappa: serve a restare su questo percorso invece del più veloce.</small></div></li>`;
  h += `<li class="tp-b"><i>B</i><div><b>${esc(p.to.name)}</b><small>Arrivi alle ${fmtEta(p.arrive.eta)} con ~${Math.max(0, Math.round(p.arrive.range))} km di autonomia</small></div></li></ol>`;
  h += `<p class="note">Il navigatore riceve partenza, soste e destinazione già in ordine: tocca Avvia. Le soste sono scelte tra i distributori aperti all'ora in cui ci arrivi, con una riserva di ${Math.round(p.reserve)} km. Se una sosta ha l'orario non comunicato, compare in giallo: non è data per aperta. Tempi senza traffico: il navigatore li aggiorna.${st.length && isIOS ? " Su iPhone le tappe multiple richiedono iOS 18.4 o successivo." : ""}</p>`;
  const head = `<div class="tp-head"><div><b>${esc(p.from.name || "Partenza")} → ${esc(p.to.name)}</b>
    <small>${p.start > Date.now() + 5 * 60000 ? `Partenza ${fmtEta(new Date(p.start))} · ` : ""}${Math.round(p.rangeNow)} km di autonomia · ${Math.round(p.rangeFull)} km con il pieno</small></div>
    <button class="btn small" type="button" data-trip-edit>Modifica</button></div>`;
  $("#tripForm").hidden = true;
  $("#tripResult").innerHTML = head + altsHtml() + h;
}
function clearTripMap() {
  for (const m of trip.markers) m.remove(); trip.markers = [];
  if (state.tripIds) { state.tripIds = null; refreshMarkers(); }
  if (trip.savedMaxBounds) { map.setMaxBounds(trip.savedMaxBounds); trip.savedMaxBounds = null; }
  for (const id of ["trip-alt-line", "trip-alt-case"]) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource("trip-alt")) map.removeSource("trip-alt");
  if (map.getLayer("trip-line")) map.removeLayer("trip-line");
  if (map.getLayer("trip-case")) map.removeLayer("trip-case");
  if (map.getSource("trip")) map.removeSource("trip");
}
function drawTrip(fit = true) {
  const p = trip.plan; if (!p || !state.tripOpen) return;
  clearTripMap();
  state.tripIds = new Set(p.stops.map(x => x.s.id)); refreshMarkers();
  const others = (trip.options || []).filter(o => o.i !== trip.sel);
  map.addSource("trip-alt", { type: "geojson", data: { type: "FeatureCollection", features: others.map(o => ({ type: "Feature",
    geometry: (o.plan ? o.plan.route : o.route).geometry, properties: { i: o.i } })) } });
  map.addSource("trip", { type: "geojson", data: { type: "Feature", geometry: p.route.geometry, properties: {} } });
  const before = map.getLayer("st-sel") ? "st-sel" : undefined;
  map.addLayer({ id: "trip-alt-case", type: "line", source: "trip-alt", layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#ffffff", "line-opacity": .9, "line-width": ["interpolate", ["linear"], ["zoom"], 5, 5, 12, 9] } }, before);
  map.addLayer({ id: "trip-alt-line", type: "line", source: "trip-alt", layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#8fa3c7", "line-width": ["interpolate", ["linear"], ["zoom"], 5, 3, 12, 5] } }, before);
  map.addLayer({ id: "trip-case", type: "line", source: "trip", layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 5, 6, 12, 10] } }, before);
  map.addLayer({ id: "trip-line", type: "line", source: "trip", layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#1f5eff", "line-width": ["interpolate", ["linear"], ["zoom"], 5, 3.5, 12, 6] } }, before);
  const mk = (lat, lon, txt, cls) => {
    const el = document.createElement("div"); el.className = "tp-mk " + cls; el.textContent = txt;
    trip.markers.push(new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map));
  };
  mk(p.from.lat, p.from.lon, "A", "a");
  p.stops.forEach((x, i) => mk(x.s.lat, x.s.lon, String(i + 1), "s " + (x.r && x.r.st ? x.r.st : "")));
  mk(p.to.lat, p.to.lon, "B", "b");
  setSnap("half"); state.followMe = false;   // la posizione non deve riportare la mappa su di te
  if (!fit) { if (!trip.savedMaxBounds) trip.savedMaxBounds = map.getMaxBounds(); map.setMaxBounds(null); return; }
  const co = [p.route, ...others.map(o => o.route)].flatMap(r => r.geometry.coordinates);
  const b = co.reduce((acc, c) => [[Math.min(acc[0][0], c[0]), Math.min(acc[0][1], c[1])], [Math.max(acc[1][0], c[0]), Math.max(acc[1][1], c[1])]], [[180, 90], [-180, -90]]);
  if (!trip.savedMaxBounds) trip.savedMaxBounds = map.getMaxBounds();
  map.setMaxBounds(null);   // col pannello a metà il percorso intero deve poter stare nella parte visibile
  map.fitBounds(b, { padding: { ...mapPadding(30), right: isDesktop() ? 30 : 64 }, duration: 600, maxZoom: 13 });
}
map.on("style.load", () => { if (state.tripOpen && trip.plan) setTimeout(() => drawTrip(false), 0); });
map.on("click", "trip-alt-line", e => { if (e.features && e.features.length) selectOption(e.features[0].properties.i); });
map.on("mouseenter", "trip-alt-line", () => { map.getCanvas().style.cursor = "pointer"; });
map.on("mouseleave", "trip-alt-line", () => { map.getCanvas().style.cursor = ""; });

$("#tripBtn").addEventListener("click", () => openTrip());
$("#tripView").addEventListener("click", e => {
  if (e.target.closest("[data-trip-close]")) { closeTrip(); return; }
  if (e.target.closest("[data-when-now]")) { $("#tpWhen").value = ""; return; }
  if (e.target.closest("[data-trip-edit]")) {
    trip.plan = null; trip.options = null; clearTripMap(); $("#tripResult").innerHTML = ""; $("#tripForm").hidden = false;
    setSnap("full"); body.scrollTop = 0; return;
  }
  const alt = e.target.closest("[data-alt]");
  if (alt) { selectOption(+alt.dataset.alt); return; }
  const stop = e.target.closest(".tp-stop");
  if (stop) { const s = state.byId.get(+stop.dataset.id); if (s) centerOn({ lat: s.lat, lng: s.lon }, 13); }
});
window.addEventListener("popstate", e => {
  if (e.state && e.state.trip) openTrip(true);
  else if (state.tripOpen && !(e.state && e.state.d)) closeTrip(true);
});
if (location.hash === "#viaggio") { const wait = setInterval(() => { if (state.data) { clearInterval(wait); openTrip(true); } }, 200); }
