// Плохая связь: очередь неотправленных сообщений
import { apiFetch } from "./api.js";

const KEY = "mur_outbox";
const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
const write = (list) => localStorage.setItem(KEY, JSON.stringify(list));
let busy = false;

/** Отправить текст; если связи нет — запомнить и отправить позже. Возвращает null, если отложено */
export async function sendText(userId, chatId, body, toast) {
  const item = { userId, chatId, body: { ...body, client_id: crypto.randomUUID() } };
  try {
    return await apiFetch(`/api/chats/${chatId}/messages`, { method: "POST", body: JSON.stringify(item.body) });
  } catch (err) {
    if (err.status && err.status < 500) throw err;
    write([...read(), item]);
    toast("Нет связи. Отправлю, когда появится");
    return null;
  }
}

export async function flush(userId, toast) {
  if (busy || !userId) return;
  busy = true;
  try {
    for (const item of read().filter((i) => i.userId === userId)) {
      try {
        await apiFetch(`/api/chats/${item.chatId}/messages`, { method: "POST", body: JSON.stringify(item.body) });
      } catch (err) {
        if (!err.status || err.status >= 500) return; // связи всё ещё нет
        toast(`Сообщение не отправлено: ${err.message}`);
      }
      write(read().filter((i) => i.body.client_id !== item.body.client_id));
    }
  } finally {
    busy = false;
  }
}
