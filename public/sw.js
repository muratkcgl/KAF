// KAF service worker. Güvenlik gereği finansal veya kişisel sayfalar önbelleğe ALINMAZ.
// Yalnızca çevrimdışı uyarı sayfası saklanır ve bağlantı yokken gösterilir.
const CACHE = "kaf-cevrimdisi-v1";
const OFFLINE_URL = "/cevrimdisi";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.add(new Request(OFFLINE_URL, { cache: "reload" }))));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_URL)));
});
