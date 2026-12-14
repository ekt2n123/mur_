self.addEventListener("push", (event) => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!/iPhone|iPad/.test(navigator.userAgent) && windows.some((w) => w.focused)) return; // Мур открыт перед глазами
    await self.navigator.setAppBadge?.().catch(() => {});
    await self.registration.showNotification(data.title || "Мур", {
      body: data.body, tag: data.tag, renotify: true, icon: "/static/icon-192.png", data: { reply: data.reply },
      actions: data.reply ? [{ action: "reply", type: "text", title: "Ответить", placeholder: "Сообщение" }] : [],
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  if (event.action === "reply" && event.reply) {
    return event.waitUntil(fetch("/api/push/reply", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: event.notification.data.reply, text: event.reply }),
    }));
  }
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    return open ? open.focus() : self.clients.openWindow("/");
  })());
});
