// Service worker: shows push notifications and opens the app when one is tapped.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = { title: "Trener", body: "Nowa wiadomość", url: "/" };
  try { data = { ...data, ...event.data.json() }; } catch {}
  event.waitUntil(Promise.all([
    self.registration.showNotification(data.title, {
      body: data.body, icon: "/static/icon-192.png", badge: "/static/icon-192.png", data: { url: data.url }, tag: data.tag || "coach",
    }),
    // a dot on the home-screen icon until the app is opened (iOS 16.4+ for apps added to the home screen)
    self.navigator.setAppBadge ? self.navigator.setAppBadge().catch(() => {}) : Promise.resolve(),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { if ("focus" in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
