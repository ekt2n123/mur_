import { apiFetch } from "./api.js";

const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const toBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const same = (a, b) => a && a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]);

async function subscribe() {
  await navigator.serviceWorker.register("/sw.js");
  const reg = await navigator.serviceWorker.ready;
  const key = toBytes((await apiFetch("/api/push/key")).key);
  let sub = await reg.pushManager.getSubscription();
  // после перезапуска сервера ключ может смениться — тогда подписываемся заново
  if (sub && !same(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await apiFetch("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub) });
}

/** По нажатию «Уведомления» в меню */
export async function enablePush() {
  if (!supported()) return "Браузер не поддерживает уведомления. На iPhone сначала добавьте Мур на экран «Домой»";
  if ((await Notification.requestPermission()) !== "granted") return "Уведомления запрещены в настройках браузера";
  await subscribe();
  return "Уведомления включены";
}

/** При каждом входе: восстановить подписку, если разрешение уже есть */
export async function syncPush() {
  if (supported() && Notification.permission === "granted") await subscribe();
}

export async function disablePush() {
  if (!supported()) return;
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (!sub) return;
  await apiFetch("/api/push/subscribe", { method: "DELETE", body: JSON.stringify(sub) });
  await sub.unsubscribe();
}

/** Окошко после входа. iPhone разрешает спрашивать только по нажатию кнопки */
export function askPush(toast) {
  if (!supported() || Notification.permission !== "default" || document.querySelector(".push-ask")) return;
  const box = document.createElement("div");
  box.className = "push-ask";
  box.innerHTML = `<div><b>Включить уведомления?</b><p>Чтобы приходили сообщения и звонки</p>
    <button data-yes>Разрешить</button><button data-no>Не сейчас</button></div>`;
  box.querySelector("[data-no]").onclick = () => box.remove();
  box.querySelector("[data-yes]").onclick = () => {
    enablePush().then(toast).catch((err) => toast(err.message));
    box.remove();
  };
  document.body.append(box);
}
