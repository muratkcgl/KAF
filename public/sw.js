// KAF service worker. Güvenlik gereği finansal veya kişisel sayfalar önbelleğe ALINMAZ.
// Yalnızca çevrimdışı uyarı sayfası saklanır ve bağlantı yokken gösterilir.
const CACHE = "kaf-cevrimdisi-v2";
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

// PWA push bildirimi: içerik sunucudan şifreli gelir; yalnızca başlık ve kısa metin gösterilir.
self.addEventListener("push", (event) => {
  let data = { title: "KAF", body: "Yeni bildiriminiz var.", url: "/" };
  try { data = { ...data, ...event.data.json() }; } catch { /* boş veya düz metin */ }
  event.waitUntil(self.registration.showNotification(data.title, { body: data.body, icon: "/icons/icon-192.png", data: { url: data.url } }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(self.clients.matchAll({ type: "window" }).then((list) => {
    for (const c of list) if (c.url.startsWith(self.location.origin)) { c.navigate(url.href); return c.focus(); }
    return self.clients.openWindow(url.href);
  }));
});
