// Перевод, расшифровка, SOS, календарь, семейный альбом, крупный режим
import { apiFetch } from "./api.js";
import { showInstall } from "./extra.js";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function sheet(title, html) {
  document.querySelector(".more-sheet")?.remove();
  const box = document.createElement("div");
  box.className = "more-sheet";
  box.innerHTML = `<div class="more-card"><div class="more-head"><b>${esc(title)}</b><button data-x>✕</button></div><div class="more-body">${html}</div></div>`;
  box.onclick = (e) => (e.target === box || e.target.closest("[data-x]")) && box.remove();
  document.body.append(box);
  return box.querySelector(".more-body");
}

export function messageItems(msg) {
  let html = "";
  if (msg.content) html += `<button class="context-item" data-act="x-translate">Перевести</button>`;
  if (msg.msg_type === "voice" && msg.media_url) html += `<button class="context-item" data-act="x-transcribe">В текст</button>`;
  return html;
}

export async function messageAction(act, msg, toast) {
  const [url, title] = act === "x-translate" ? ["/api/translate", "Перевод"] : ["/api/transcribe", "Голосовое текстом"];
  toast("Секунду…");
  try {
    const { text } = await apiFetch(url, { method: "POST", body: JSON.stringify({ message_id: msg.id }) });
    sheet(title, `<p>${esc(text)}</p>`);
  } catch (err) {
    toast(err.message);
  }
}

async function sos(toast) {
  const { targets } = await apiFetch("/api/sos");
  if (!targets.length) return toast("Сначала начните личный чат с близкими");
  const body = sheet("SOS", `<p>Отправить «Позвони мне!» и место на карте:</p>
    ${targets.map((t) => `<label><input type="checkbox" checked value="${esc(t.chat_id)}"> ${esc(t.name)}</label>`).join("")}
    <button class="more-btn red">Отправить SOS</button>`);
  body.querySelector("button").onclick = async (e) => {
    const ids = [...body.querySelectorAll("input:checked")].map((i) => i.value);
    if (!ids.length) return;
    e.target.disabled = true;
    e.target.textContent = "Определяю место…";
    const place = await new Promise((done) => {
      if (!navigator.geolocation) return done(null);
      navigator.geolocation.getCurrentPosition(done, () => done(null), { timeout: 8000, enableHighAccuracy: true });
    });
    const where = place ? ` Я здесь: https://maps.google.com/?q=${place.coords.latitude},${place.coords.longitude}` : "";
    const results = await Promise.allSettled(ids.map((id) =>
      apiFetch(`/api/chats/${id}/messages`, { method: "POST", body: JSON.stringify({ msg_type: "text", content: `🆘 Позвони мне!${where}` }) })));
    const sent = results.filter((r) => r.status === "fulfilled").length;
    body.innerHTML = `<p>Отправлено: ${sent} из ${ids.length}${place ? "" : ". Место определить не удалось"}</p>`;
  };
}

async function calendar(toast, chats) {
  const { events } = await apiFetch("/api/calendar");
  const body = sheet("Календарь", `
    ${events.map((e) => `<div class="more-event"><div><b>${esc(e.title)}</b><small>${new Date(e.at).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })} · ${esc(e.author)}</small></div><button data-del="${esc(e.id)}">✕</button></div>`).join("") || "<p>Пока пусто</p>"}
    <input class="field-input" data-title placeholder="Что за событие?" maxlength="120">
    <input class="field-input" data-at type="datetime-local">
    <select class="field-input" data-chat>${chats.filter((c) => ["group", "direct", "saved"].includes(c.type)).map((c) => `<option value="${esc(c.id)}">Кто увидит: ${esc(c.title)}</option>`).join("")}</select>
    <button class="more-btn">Добавить</button>`);
  body.querySelectorAll("[data-del]").forEach((b) => {
    b.onclick = () => apiFetch(`/api/calendar/${b.dataset.del}`, { method: "DELETE" }).then(() => calendar(toast, chats), (e) => toast(e.message));
  });
  body.querySelector(".more-btn").onclick = async () => {
    const at = body.querySelector("[data-at]").value;
    if (!at) return toast("Укажите дату и время");
    try {
      await apiFetch("/api/calendar", { method: "POST", body: JSON.stringify({
        title: body.querySelector("[data-title]").value, at: new Date(at).toISOString(), chat_id: body.querySelector("[data-chat]").value,
      }) });
      await calendar(toast, chats);
    } catch (err) {
      toast(err.message);
    }
  };
}

async function album() {
  const { photos } = await apiFetch("/api/album");
  let day = "";
  const html = photos.map((p) => {
    const d = new Date(p.at).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
    const head = d === day ? "" : `<h4>${d}</h4>`;
    day = d;
    return `${head}<a href="${esc(p.url)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(p.url)}" alt=""></a>`;
  }).join("");
  sheet("Семейный альбом", html || "<p>Фотографий пока нет</p>").classList.add("album");
}

function setBig(on) {
  localStorage.setItem("mur_big", on ? "1" : "");
  document.documentElement.classList.toggle("big", on);
}
setBig(localStorage.getItem("mur_big") === "1");

export function drawerAction(act, chats, toast) {
  const run = {
    sos: () => sos(toast),
    calendar: () => calendar(toast, chats),
    album,
    big: () => {
      setBig(!document.documentElement.classList.contains("big"));
      toast(document.documentElement.classList.contains("big") ? "Крупный режим включён" : "Крупный режим выключен");
    },
    android: showInstall,
  }[act];
  if (!run) return false;
  Promise.resolve(run()).catch((err) => toast(err.message));
  return true;
}
