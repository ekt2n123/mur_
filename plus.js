// Меню чата «⋯», свои папки, тихие часы, пароль на чат, копилка и анимации
import { apiFetch } from "./api.js";
import { sheet, esc } from "./more.js";

const $ = (id) => document.getElementById(id);
const read = (key) => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } };
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
const post = (url, body) => apiFetch(url, { method: "POST", body: JSON.stringify(body) });

/* ---- пароль на чат: замок на этом устройстве, не шифрование ---- */
const opened = new Set();
async function hash(text) {
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("mur:" + text));
  return [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function unlock(chatId) {
  const saved = read("mur_locks")[chatId];
  if (!saved || opened.has(chatId)) return true;
  const pin = prompt("Пароль этого чата");
  if (pin && (await hash(pin)) === saved) { opened.add(chatId); return true; }
  if (pin) alert("Неверный пароль");
  return false;
}
addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  opened.clear();
  const active = document.querySelector("#chat-list .chat-item.active")?.dataset.chatId;
  if (active && read("mur_locks")[active]) $("app-shell").classList.remove("mobile-chat-open");
});

/* ---- свои папки ---- */
let folder = "";
function filterList() {
  const folders = read("mur_folders");
  const locks = read("mur_locks");
  document.querySelectorAll("#chat-list [data-chat-id]").forEach((el) => {
    el.classList.toggle("folder-hidden", !!folder && !!folders[folder] && !folders[folder].includes(el.dataset.chatId));
    el.classList.toggle("locked", !!locks[el.dataset.chatId]);
  });
}
function chips() {
  let bar = $("my-folders");
  if (!bar) {
    bar = Object.assign(document.createElement("div"), { id: "my-folders" });
    $("chat-list").before(bar);
  }
  const names = Object.keys(read("mur_folders"));
  if (!names.includes(folder)) folder = "";
  bar.innerHTML = names.length ? ["", ...names].map((n) => `<button class="${n === folder ? "on" : ""}" data-f="${esc(n)}">${esc(n || "Все")}</button>`).join("") : "";
  bar.querySelectorAll("button").forEach((b) => (b.onclick = () => { folder = b.dataset.f; chips(); }));
  filterList();
}

function foldersSheet(chats) {
  const folders = read("mur_folders");
  const body = sheet("Мои папки", `
    ${Object.keys(folders).map((n) => `<div class="more-event"><b>${esc(n)}</b><button data-del="${esc(n)}">✕</button></div>`).join("")}
    <input class="field-input" placeholder="Название, например «Семья»" maxlength="20">
    ${chats.map((c) => `<label><input type="checkbox" value="${esc(c.id)}"> ${esc(c.title)}</label>`).join("")}
    <button class="more-btn">Создать папку</button>`);
  body.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
    delete folders[b.dataset.del];
    write("mur_folders", folders);
    chips();
    foldersSheet(chats);
  }));
  body.querySelector(".more-btn").onclick = () => {
    const name = body.querySelector("input.field-input").value.trim();
    const ids = [...body.querySelectorAll("input:checked")].map((i) => i.value);
    if (!name || !ids.length) return;
    folders[name] = ids;
    write("mur_folders", folders);
    chips();
    body.closest(".more-sheet").remove();
  };
}

/* ---- тихие часы ---- */
const time = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const minutes = (t) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
async function quietSheet(toast) {
  const { quiet } = await apiFetch("/api/quiet");
  const body = sheet("Тихие часы", `<p>Ночью сообщения приходят без уведомлений. Звонки и SOS проходят.</p>
    <label><input type="checkbox" ${quiet ? "checked" : ""}> Включить</label>
    <label>С <input type="time" class="field-input" value="${time(quiet?.start ?? 1380)}"></label>
    <label>До <input type="time" class="field-input" value="${time(quiet?.stop ?? 480)}"></label>
    <button class="more-btn">Сохранить</button>`);
  body.querySelector(".more-btn").onclick = async () => {
    const [from, to] = body.querySelectorAll('input[type="time"]');
    await post("/api/quiet", { on: body.querySelector('input[type="checkbox"]').checked, start: minutes(from.value), stop: minutes(to.value), offset: -new Date().getTimezoneOffset() });
    body.closest(".more-sheet").remove();
    toast("Сохранено");
  };
}

/* ---- копилка ---- */
async function goalsSheet(chat, toast, data) {
  const { goals } = data || (await apiFetch(`/api/chats/${chat.id}/goals`));
  const body = sheet("Копилка", `<p>Только учёт: настоящие деньги Мур не переводит.</p>
    ${goals.map((g) => {
      const sum = g.parts.reduce((a, p) => a + p.amount, 0);
      return `<div><b>${esc(g.title)}</b><div class="goal-bar"><i style="width:${Math.min(100, (sum / g.target) * 100)}%"></i></div>
        <small>${sum} из ${g.target} ₽ ${g.parts.map((p) => `· ${esc(p.name)}: ${p.amount}`).join(" ")}</small>
        <button class="more-btn" data-goal="${esc(g.id)}">Внести</button></div>`;
    }).join("")}
    <input class="field-input" data-title placeholder="На что копим?" maxlength="80">
    <input class="field-input" data-target type="number" inputmode="numeric" placeholder="Сколько нужно, ₽">
    <button class="more-btn" data-new>Новая цель</button>`);
  const send = (payload) => post(`/api/chats/${chat.id}/goals`, payload).then((res) => goalsSheet(chat, toast, res), (e) => toast(e.message));
  body.querySelectorAll("[data-goal]").forEach((b) => (b.onclick = () => {
    const amount = prompt("Сколько внесли, ₽?");
    if (amount) send({ goal_id: b.dataset.goal, amount });
  }));
  body.querySelector("[data-new]").onclick = () => send({ title: body.querySelector("[data-title]").value, amount: body.querySelector("[data-target]").value });
}

/* ---- поиск по дате ---- */
function dateSheet(chat, toast) {
  const body = sheet("Найти по дате", `<input type="date" class="field-input"><div data-out></div>`);
  body.querySelector("input").onchange = async (e) => {
    if (!e.target.value) return;
    try {
      const from = new Date(`${e.target.value}T00:00:00`).toISOString();
      const { messages } = await apiFetch(`/api/chats/${chat.id}/date?from=${encodeURIComponent(from)}`);
      body.querySelector("[data-out]").innerHTML = messages.map((m) =>
        `<p><b>${esc(m.name)}</b> <small>${new Date(m.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</small><br>${esc(m.content || "Вложение")}</p>`).join("") || "<p>В этот день сообщений нет</p>";
    } catch (err) {
      toast(err.message);
    }
  };
}

async function chatMenu(chat, toast) {
  const locks = read("mur_locks");
  const body = sheet(chat.title, `<p data-peer></p>
    <button class="more-btn" data-m="date">Найти по дате</button>
    <button class="more-btn" data-m="goals">Копилка</button>
    <button class="more-btn" data-m="lock">${locks[chat.id] ? "Снять пароль с чата" : "Пароль на чат"}</button>
    <button class="more-btn" data-m="weather">Показывать мою погоду собеседникам</button>
    ${chat.type === "direct" ? `<button class="more-btn red" data-m="block">Заблокировать / разблокировать</button>` : ""}`);
  const actions = {
    date: () => dateSheet(chat, toast),
    goals: () => goalsSheet(chat, toast),
    lock: async () => {
      if (locks[chat.id]) {
        opened.delete(chat.id);
        if (!(await unlock(chat.id))) return;
        delete locks[chat.id];
      } else {
        const pin = prompt("Придумайте пароль для этого чата (запомните его)");
        if (!pin) return;
        locks[chat.id] = await hash(pin);
        opened.add(chat.id);
      }
      write("mur_locks", locks);
      filterList();
      body.closest(".more-sheet").remove();
      toast("Готово");
    },
    weather: () => navigator.geolocation.getCurrentPosition(
      (p) => post("/api/place", { lat: p.coords.latitude, lon: p.coords.longitude, offset: -new Date().getTimezoneOffset() }).then(() => toast("Погода включена")),
      () => toast("Нет доступа к месту")),
    block: () => { body.closest(".more-sheet").remove(); $("block-btn").click(); },
  };
  body.querySelectorAll("[data-m]").forEach((b) => (b.onclick = () => actions[b.dataset.m]()));
  if (chat.type !== "direct") return;
  const info = await apiFetch(`/api/chats/${chat.id}/peer`).catch(() => null);
  if (info?.offset == null) return;
  const there = new Date(Date.now() + info.offset * 60000).toISOString().slice(11, 16);
  body.querySelector("[data-peer]").textContent = `У собеседника сейчас ${there}${info.temp == null ? "" : `, ${Math.round(info.temp)}°`}`;
}

export async function readersAction(msg, toast) {
  const { names } = await apiFetch(`/api/messages/${msg.id}/readers`);
  toast(names.length ? `Прочитали: ${names.join(", ")}` : "Пока никто не прочитал");
}

/* ---- голосовая заметка в «Избранном» превращается в текст ---- */
const noted = new Set();
export async function savedVoice(msg, chats) {
  if (msg.msg_type !== "voice" || !msg.media_url || noted.has(msg.id)) return;
  if (chats.find((c) => c.id === msg.chat_id)?.type !== "saved") return;
  noted.add(msg.id);
  try {
    const { text } = await post("/api/transcribe", { message_id: msg.id });
    await post(`/api/chats/${msg.chat_id}/messages`, { msg_type: "text", content: `📝 ${text}`, reply_to_id: msg.id });
  } catch { /* расшифровка не настроена или недоступна */ }
}

/* ---- анимации ---- */
function burst(chars, count) {
  if (document.body.classList.contains("reduce-motion") || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (let i = 0; i < count; i++) {
    const p = Object.assign(document.createElement("span"), { className: "burst", textContent: chars[i % chars.length] });
    p.style.left = `${Math.random() * 100}vw`;
    document.body.append(p);
    p.animate(
      [{ transform: "translateY(0) rotate(0)", opacity: 1 }, { transform: `translate(${Math.random() * 80 - 40}px, -105vh) rotate(${Math.random() * 540 - 270}deg)`, opacity: 0 }],
      { duration: 1800 + Math.random() * 1400, delay: Math.random() * 400, easing: "cubic-bezier(.2,.7,.3,1)", fill: "backwards" },
    ).onfinish = () => p.remove();
  }
}
const celebrated = new Set();
export function celebrate(msg) {
  if (celebrated.has(msg.id)) return;
  celebrated.add(msg.id);
  const text = (msg.content || "").toLowerCase();
  if (/с дн[её]м рожд|поздравля|с новым годом|ура!|🎉/.test(text)) burst(["🎉", "✨", "🎊", "⭐"], 45);
  else if (/люблю|❤|😘|🥰/.test(text)) burst(["❤️", "💖", "💕"], 30);
  else if (/мяу|мур-мур/.test(text)) burst(["🐾", "🐱"], 24);
}

/* ---- анимация, когда пишешь ты и когда пишут тебе ---- */
function typingEffects() {
  const input = $("composer-input");
  const still = () => document.body.classList.contains("reduce-motion") || matchMedia("(prefers-reduced-motion: reduce)").matches;
  let idle;
  let last = 0;
  input.addEventListener("input", () => {
    if (still() || !input.value) return;
    input.classList.add("writing");
    clearTimeout(idle);
    idle = setTimeout(() => input.classList.remove("writing"), 900);
    if (Date.now() - last < 130) return;
    last = Date.now();
    const box = input.getBoundingClientRect();
    const spark = Object.assign(document.createElement("span"), { className: "spark", textContent: ["✨", "🐾", "💫", "⭐"][Math.floor(Math.random() * 4)] });
    spark.style.left = `${box.left + Math.min(box.width - 20, 12 + (input.value.length % 30) * 8)}px`;
    spark.style.top = `${box.top - 6}px`;
    document.body.append(spark);
    spark.animate([{ transform: "translateY(0) scale(.5)", opacity: 1 }, { transform: `translate(${Math.random() * 30 - 15}px, -48px) scale(1.2)`, opacity: 0 }],
      { duration: 700, easing: "ease-out" }).onfinish = () => spark.remove();
  });

  // «пузырь с точками» внизу чата, пока собеседник печатает
  const status = document.querySelector(".chat-header-status");
  if (!status) return;
  const bubble = Object.assign(document.createElement("div"), { className: "typing-bubble", innerHTML: "<i></i><i></i><i></i>" });
  bubble.hidden = true;
  $("messages-scroll").append(bubble);
  new MutationObserver(() => {
    const typing = !!status.querySelector(".typing-dots");
    if (typing === !bubble.hidden) return;
    bubble.hidden = !typing;
    const scroll = $("messages-scroll");
    if (typing && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 150) scroll.scrollTop = scroll.scrollHeight;
  }).observe(status, { childList: true, subtree: true });
}

export function initPlus({ getChat, getChats, toast }) {
  typingEffects();
  chips();
  new MutationObserver(filterList).observe($("chat-list"), { childList: true });
  const button = Object.assign(document.createElement("button"), { className: "icon-btn", title: "Ещё", textContent: "⋯" });
  button.style.fontSize = "22px";
  $("block-btn").hidden = true;
  $("block-btn").after(button);
  button.onclick = () => getChat() && chatMenu(getChat(), toast);
  document.querySelector('[data-drawer-action="folders"]').onclick = () => foldersSheet(getChats());
  document.querySelector('[data-drawer-action="quiet"]').onclick = () => quietSheet(toast).catch((e) => toast(e.message));
  post("/api/place", { offset: -new Date().getTimezoneOffset() }).catch(() => {});
}
