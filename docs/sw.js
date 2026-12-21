// 앱 화면은 오프라인에서도 열리게 캐시하고, API·설정은 항상 네트워크로 받아옵니다.
const CACHE = "ecampus-cal-v5";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon-180.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())) });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  // 항상 서버에 새 버전이 있는지 먼저 확인 (GitHub Pages의 10분 캐시 무시)
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then(r => {
    if (r.ok && !url.pathname.endsWith("config.json")) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)) }
    return r;
  }).catch(() => caches.match(e.request)));
});

// 앱 알림 (웹 푸시)
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {} } catch (_) { d = { title: "e-캠린더", body: e.data ? e.data.text() : "" } }
  e.waitUntil(self.registration.showNotification(d.title || "e-캠린더", {
    body: d.body || "", icon: "icon-192.png", badge: "icon-192.png", tag: d.tag || undefined, data: { url: d.url || "./" },
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "./";
  e.waitUntil((async () => {
    const own = new URL("./", self.registration.scope).href;
    const list = await clients.matchAll({ type: "window", includeUncontrolled: true });
    if (url.startsWith(own)) { for (const c of list) { if ("focus" in c) return c.focus() } }
    return clients.openWindow(url);
  })());
});
