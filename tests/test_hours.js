#!/usr/bin/env node
"use strict";
/* Test della logica orari di static/app.js. Nessuna dipendenza: Node e vm. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

function stubEl() {
  const el = {
    style: {}, dataset: {}, classList: { add() {}, remove() {}, contains() { return false; } },
    hidden: false, innerHTML: "", textContent: "", value: "",
    addEventListener() {}, appendChild() {}, querySelector() { return stubEl(); },
    querySelectorAll() { return []; }, setAttribute() {}, getAttribute() { return null; },
    closest() { return null; }, showModal() {}, close() {}, focus() {}, blur() {},
    scrollTop: 0, offsetHeight: 600, children: [],
  };
  return el;
}

function loadApp() {
  const src = fs.readFileSync(path.join(__dirname, "..", "static", "app.js"), "utf8");
  const document = {
    querySelector() { return stubEl(); },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement() { return stubEl(); },
  };
  const context = {
    console, document,
    addEventListener() {},
    navigator: { userAgent: "test", platform: "Linux", maxTouchPoints: 0 },
    location: { hash: "", pathname: "/", search: "" },
    history: { state: null, pushState() {}, replaceState() {}, back() {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    matchMedia() { return { matches: false, addEventListener() {} }; },
    fetch() { return Promise.resolve({ ok: false, json: async () => ({}) }); },
    caches: { match() { return Promise.resolve(null); } },
    maplibregl: {
      Map: function () {
        return {
          touchZoomRotate: { disableRotation() {} }, addControl() {}, on() {}, off() {},
          getSource() { return null; }, getLayer() { return null; }, getCenter() { return { lat: 41.9, lng: 12.5 }; },
          getZoom() { return 6; }, fitBounds() {}, flyTo() {}, jumpTo() {}, setStyle() {},
          setMaxBounds() {}, getMaxBounds() { return null; }, getCanvas() { return { style: {} }; },
          queryRenderedFeatures() { return []; }, project() { return { x: 0, y: 0 }; },
        };
      },
      AttributionControl: function () {},
      Marker: function () { return { setLngLat() { return this; }, addTo() { return this; }, remove() {} }; },
      LngLatBounds: function () { this.extend = function () {}; },
    },
    Intl, Date, Math, JSON, URL, URLSearchParams, Promise, setTimeout, clearTimeout,
    setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame(fn) { fn(); },
    performance: { now() { return 0; } },
    MutationObserver: function () { this.observe = function () {}; },
    getComputedStyle() { return { transform: "none" }; },
    DOMMatrix: function () { this.m42 = 0; },
  };
  context.window = context;
  context.self = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(src, context, { filename: "app.js" });
  return context;
}

const app = loadApp();

function week(days) { return { days }; }
function station(days, extra = {}) {
  return { id: 1, hours: [{ src: extra.src || "osm", week: week(days), raw: extra.raw || "" }], warnings: [], selfCng: !!extra.selfCng, price: null };
}
function at(y, m, d, wd, hh, mm) { return { y, m, d, wd, min: hh * 60 + mm }; }

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("ok", name);
}

test("orario normale", () => {
  const s = station({ 1: [[420, 1200]], 2: [[420, 1200]], 3: [[420, 1200]], 4: [[420, 1200]], 5: [[420, 1200]], 6: [[420, 1200]], 7: [[420, 1200]] });
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 10, 0)).st, "open");
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 21, 0)).st, "closed");
  assert.equal(app.describeDay([[420, 1200]]), "07:00–20:00");
});

test("pausa pranzo", () => {
  const s = station({ 1: [[420, 750], [900, 1170]] });
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 13, 0)).st, "closed");
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 13, 0)).detail, "Apre alle 15:00");
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 16, 0)).st, "open");
});

test("24 ore", () => {
  const s = station({ 1: [[0, 1440]] });
  const r = app.stationStatus(s, at(2026, 12, 21, 1, 1, 0));
  assert.equal(r.st, "open");
  assert.equal(r.head, "Aperto 24 ore");
  assert.equal(app.describeDay([[0, 1440]]), "24 ore");
});

test("chiusura alle 24:00", () => {
  const s = station({ 1: [[420, 1440]], 2: [[420, 1440]] });
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 23, 59)).st, "soon");
  assert.equal(app.stationStatus(s, at(2026, 12, 22, 2, 0, 0)).st, "closed");
  assert.equal(app.describeDay([[420, 1440]]), "07:00–24:00");
});

test("chiusura oltre mezzanotte", () => {
  const s = station({ 1: [[1080, 1560]], 2: [[1080, 1560]] });
  const open = app.stationStatus(s, at(2026, 12, 22, 2, 1, 0));
  assert.equal(open.st, "open");
  assert.equal(open.detail, "Chiude alle 02:00");
  const soon = app.stationStatus(s, at(2026, 12, 22, 2, 1, 30));
  assert.equal(soon.st, "soon");
  assert.equal(app.stationStatus(s, at(2026, 12, 22, 2, 2, 0)).st, "closed");
  assert.equal(app.describeDay([[1080, 1560]]), "18:00–02:00");
});

test("passaggio domenica-lunedi", () => {
  const s = station({ 7: [[1080, 1560]], 1: [[420, 1200]] });
  const mon = app.stationStatus(s, at(2026, 12, 21, 1, 1, 0));
  assert.equal(mon.st, "open");
  assert.equal(mon.detail, "Chiude alle 02:00");
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 3, 0)).detail, "Apre alle 07:00");
});

test("giorno chiuso dopo una notte aperta", () => {
  const s = station({ 6: [[1080, 1560]], 7: "closed", 1: [[420, 1200]] });
  assert.equal(app.stationStatus(s, at(2026, 12, 20, 7, 1, 0)).st, "open");
  const after = app.stationStatus(s, at(2026, 12, 20, 7, 3, 0));
  assert.equal(after.st, "closed");
  assert.equal(after.head, "Chiuso oggi");
});

test("festivi", () => {
  const s = station({ 5: [[420, 1200]], 8: "closed" });
  // 25 dicembre 2026 e' venerdi e festivo
  const r = app.stationStatus(s, at(2026, 12, 25, 5, 10, 0));
  assert.equal(r.st, "closed");
  assert.equal(r.head, "Chiuso oggi");
});

test("sconfinamento nella notte del festivo", () => {
  // giovedi 24 dicembre 18:00-02:00, venerdi 25 festivo chiuso: alle 01:00 di Natale e' ancora aperto
  const s = station({ 4: [[1080, 1560]], 5: "closed", 8: "closed" });
  assert.equal(app.isHoliday(at(2026, 12, 25, 5, 1, 0)), true);
  assert.equal(app.stationStatus(s, at(2026, 12, 25, 5, 1, 0)).st, "open");
  assert.equal(app.stationStatus(s, at(2026, 12, 25, 5, 3, 0)).st, "closed");
});

test("valori mancanti", () => {
  const s = { id: 1, hours: [], warnings: [], selfCng: false, price: null };
  assert.equal(app.stationStatus(s, at(2026, 12, 21, 1, 10, 0)).st, "unknown");
  const s2 = station({ 1: null });
  assert.equal(app.stationStatus(s2, at(2026, 12, 21, 1, 10, 0)).st, "unknown");
});

test("valori non interpretabili e cache precedente", () => {
  const s = station({ 1: [[0, 0]], 2: [[0, 0]] });
  const r = app.stationStatus(s, at(2026, 12, 21, 1, 1, 0));
  assert.equal(r.st, "unknown");
  assert.equal(app.describeDay([[0, 0]]), "Non comunicato");
  const s2 = station({ 1: [[480, 480]] });
  assert.equal(app.stationStatus(s2, at(2026, 12, 21, 1, 8, 0)).st, "unknown");
});

test("dati vecchi troncati a 24:00 restano chiusi dopo mezzanotte", () => {
  // formato precedente: 06:10-00:45 salvato come 06:10-24:00. Senza lo sconfinamento non si inventa l'apertura.
  const s = station({ 1: [[370, 1440]], 2: [[370, 1440]] });
  assert.equal(app.stationStatus(s, at(2026, 12, 22, 2, 0, 30)).st, "closed");
});

console.log(passed + " test JS superati");
