#!/usr/bin/env node
"use strict";
/* Test del filtro «Aperti ora» e dei conteggi. Nessuna dipendenza: Node e vm. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

function stubEl() {
  return {
    style: {}, dataset: {}, classList: { add() {}, remove() {}, contains() { return false; } },
    hidden: false, innerHTML: "", textContent: "", value: "",
    addEventListener() {}, appendChild() {}, querySelector() { return stubEl(); },
    querySelectorAll() { return []; }, setAttribute() {}, getAttribute() { return null; },
    closest() { return null; }, showModal() {}, close() {}, focus() {}, blur() {},
    scrollTop: 0, offsetHeight: 600, children: [],
  };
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
function station(id, days, extra = {}) {
  return {
    id, name: extra.name || "", brand: extra.brand || "IP", hours: days ? [{ src: "osm", week: week(days), raw: "" }] : [],
    warnings: [], selfCng: !!extra.selfCng, price: extra.price || { price: 1.5 },
    lat: extra.lat || 43.1, lon: extra.lon || 12.4,
  };
}
function at(y, m, d, wd, hh, mm) { return { y, m, d, wd, min: hh * 60 + mm }; }
function withStatus(s, t) { s._r = app.stationStatus(s, t); return s; }

const t = at(2026, 12, 24, 4, 13, 0);
const open = withStatus(station(1, { 4: [[0, 1440]] }), t);
const soon = withStatus(station(2, { 4: [[420, 820]] }), t); // chiude alle 13:40
const closed = withStatus(station(3, { 4: [[420, 720]] }), t);
const unknown = withStatus(station(4, null, { name: "IP BALANZANO 24 ORE" }), t);
const self = withStatus(station(5, { 4: "closed" }, { selfCng: true }), t);

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log("ok", name);
}

test("stati di prova", () => {
  assert.equal(open._r.st, "open");
  assert.equal(soon._r.st, "soon");
  assert.equal(closed._r.st, "closed");
  assert.equal(unknown._r.st, "unknown");
  assert.equal(self._r.st, "self");
});

test("il nome con 24 ore non rende aperto un impianto senza orario", () => {
  assert.equal(unknown._r.st, "unknown");
  assert.equal(unknown._r.head, "Orario non comunicato");
  assert.equal(app.isOpen(unknown), false);
});

test("Aperti ora tiene aperti, self e orario non comunicato", () => {
  assert.equal(app.isAvail(open), true);
  assert.equal(app.isAvail(soon), true);
  assert.equal(app.isAvail(self), true);
  assert.equal(app.isAvail(unknown), true);
  assert.equal(app.isAvail(closed), false);
});

test("orario non comunicato non e' contato come aperto", () => {
  assert.equal(app.isOpen(unknown), false);
  assert.equal(app.isUnknown(unknown), true);
  assert.equal(app.isOpen(open), true);
  assert.equal(app.isOpen(soon), true);
  assert.equal(app.isUnknown(open), false);
});

test("conteggi separati", () => {
  const c = app.countKinds([open, soon, closed, unknown, self, unknown]);
  assert.equal(c.nOpen, 2);
  assert.equal(c.nSelf, 1);
  assert.equal(c.nUnk, 2);
});

test("riepilogo non chiama aperti quelli senza orario", () => {
  const text = app.openSummary(8, 1, 11, "entro 30 km");
  assert.equal(text, "8 aperti + 1 self-service + 11 con orario non comunicato entro 30 km");
  assert.equal(app.openSummary(1, 0, 1, ""), "1 aperto + 1 con orario non comunicato");
  assert.equal(app.italySummary(508, 0, 826), "508 distributori aperti in Italia + 826 senza orario");
  assert.ok(!app.italySummary(508, 2, 826).includes("828 aperti"));
  assert.ok(app.italySummary(166, 66, 1279).includes("1279 senza orario"));
  assert.ok(!app.italySummary(166, 66, 1279).includes("1279 aperti"));
});

test("titoli e messaggio di elenco vuoto restano veri", () => {
  assert.equal(app.listTitleText("open", true), "Vicino a te");
  assert.equal(app.listTitleText("open", false), "In quest'area");
  assert.equal(app.listTitleText("all", true), "Distributori vicino a te");
  const empty = app.emptyListHtml("open");
  assert.ok(empty.includes("Nessun distributore aperto o con orario non comunicato qui vicino"));
  assert.ok(!empty.includes("mostra anche quelli senza orario"));
});

test("in Aperti ora un giallo resta visibile, un chiuso no", () => {
  app.setMode("open");
  assert.equal(app.visible(unknown), true);
  assert.equal(app.visible(open), true);
  assert.equal(app.visible(self), true);
  assert.equal(app.visible(closed), false);
  app.setMode("all");
  assert.equal(app.visible(closed), true);
  app.setMode("open");
});

test("sulla mappa l'aperto sta sopra l'orario non comunicato", () => {
  assert.ok(app.mapZ("open") > app.mapZ("unknown"));
  assert.ok(app.mapZ("soon") > app.mapZ("unknown"));
  assert.ok(app.mapZ("self") > app.mapZ("unknown"));
  assert.ok(app.mapZ("unknown") > app.mapZ("closed"));
});

console.log(passed + " test filtro superati");
