self.addEventListener("push", (event) => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!/iPhone|iPad/.test(navigator.userAgent) && windows.some((w) => w.focused)) return; // Мур открыт перед глазами
    await self.navigator.setAppBadge?.().catch(() => {});
    if (data.call) {
      return self.registration.showNotification(data.title, {
        body: data.body, tag: data.tag, renotify: true, requireInteraction: true, vibrate: [400, 200, 400, 200, 400],
        icon: "/static/icon-192.png?cat=1", data: { call: true, reply: data.reply, call_id: data.call_id },
        actions: [{ action: "answer", title: "Ответить" }, { action: "decline", title: "Отклонить" }],
      });
    }
    await self.registration.showNotification(data.title || "Мур", {
      body: data.body, tag: data.tag, renotify: true, icon: "/static/icon-192.png?cat=1", data: { reply: data.reply },
      actions: data.reply ? [{ action: "reply", type: "text", title: "Ответить", placeholder: "Сообщение" }] : [],
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  if (event.action === "decline" && event.notification.data?.call) {
    return event.waitUntil(fetch("/api/push/decline", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: event.notification.data.reply, call_id: event.notification.data.call_id }),
    }));
  }
  if (event.action === "reply" && event.reply) {
    return event.waitUntil(fetch("/api/push/reply", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: event.notification.data.reply, text: event.reply }),
    }));
  }
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!open) return self.clients.openWindow("/");
    await open.focus();
    if (event.notification.data?.call) open.postMessage({ type: "check-call" });
  })());
});

// Keep only the public app shell offline. Private requests never enter Cache Storage.
const shellName="mur-shell-v1";
const shellPaths=["/","/manifest.json","/static/mur-cat.svg","/static/icon-180.png","/static/icon-192.png","/static/icon-512.png",
  ...["animations","themes","main","telegram"].map(n=>"/static/css/"+n+".css"),
  ...["app","api","account","calls","extra","more","plus","polish","push","reliable","sound","stickers"].map(n=>"/static/js/"+n+".js")];
self.addEventListener("install",event=>event.waitUntil(caches.open(shellName).then(cache=>cache.addAll(shellPaths))));
self.addEventListener("activate",event=>event.waitUntil(self.clients.claim()));
self.addEventListener("fetch",event=>{
  const url=new URL(event.request.url);
  if(event.request.method!=="GET"||url.origin!==location.origin||!shellPaths.includes(url.pathname))return;
  event.respondWith((async()=>{
    const cache=await caches.open(shellName);
    try{
      const response=await fetch(event.request);
      if(response.ok&&!response.redirected)await cache.put(url.pathname,response.clone()).catch(()=>{});
      if(response.status<500)return response;
      return await cache.match(url.pathname)||response;
    }catch{ return await cache.match(url.pathname)||Response.error() }
  })());
});
