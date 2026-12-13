/* Service worker: l'app si apre anche senza raggiungere la board (es. fuori casa senza VPN),
   usando gli ultimi dati scaricati. Mappe e ricerca restano servizi esterni. */
const VERSION = "metano-v23";
const SHELL = ["./", "index.html", "app.css", "app.js", "trip.js", "manifest.webmanifest", "vendor/maplibre-gl.js", "vendor/maplibre-gl.css",
  "icons/icon.svg", "icons/icon-192.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // tutto dalla rete se raggiungibile (dati e app sempre aggiornati), altrimenti dalla cache
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const res = await withTimeout(fetch(e.request, { cache: "no-cache" }), url.pathname.endsWith("stations.json") ? 6000 : 4000);
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true }) ||
        (e.request.mode === "navigate" ? await cache.match("index.html") : null);
      if (hit) return hit;
      throw err;
    }
  })());
});
