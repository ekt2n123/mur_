// Просмотр фото свайпом, сохранение фото, порядок закреплённых, звук чата, «был в сети»
import { apiFetch } from "./api.js";
import { sheet, esc } from "./more.js";
import { soundEngine, SOUND_NAMES } from "./sound.js";
import { startCall, checkPendingCall } from "./calls.js";

const $ = (id) => document.getElementById(id);
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ok */ } };

/* порядок закреплённых */
export const pinOrder = () => read("mur_pin_order", []);
export function orderSheet(chats, done) {
  const draw = () => {
    const pinned = chats.filter((c) => c.is_pinned);
    const ids = pinned.map((c) => c.id);
    const body = sheet("Порядок закреплённых", pinned.map((c, i) => `<div class="more-event"><b>${esc(c.title)}</b>
      <span><button data-i="${i}" data-d="-1">↑</button> <button data-i="${i}" data-d="1">↓</button></span></div>`).join(""));
    body.querySelectorAll("button").forEach((b) => (b.onclick = () => {
      const i = +b.dataset.i, j = i + +b.dataset.d;
      if (j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j], ids[i]];
      write("mur_pin_order", ids);
      body.closest(".more-sheet").remove();
      done();
      draw();
    }));
  };
  const first = chats.filter((c) => c.is_pinned).map((c) => c.id);
  if (!pinOrder().length) write("mur_pin_order", first);
  else write("mur_pin_order", [...pinOrder().filter((id) => first.includes(id)), ...first.filter((id) => !pinOrder().includes(id))]);
  draw();
}

/* звук чата */
export const soundFor = (id) => read("mur_sounds", {})[id] || "default";
export function soundSheet(id, title) {
  const body = sheet("Звук: " + title, Object.entries(SOUND_NAMES).map(([k, n]) =>
    `<button class="more-btn" data-s="${k}">${soundFor(id) === k ? "✓ " : ""}${n}</button>`).join("") +
    "<p>Играет, пока Мур открыт. Когда закрыт — звук задаёт телефон.</p>");
  body.querySelectorAll("[data-s]").forEach((b) => (b.onclick = () => {
    const all = read("mur_sounds", {});
    all[id] = b.dataset.s;
    write("mur_sounds", all);
    soundEngine.playIncoming(b.dataset.s);
    body.closest(".more-sheet").remove();
  }));
}

/* фото: листать и сохранять */
const photos = () => [...document.querySelectorAll("[data-lightbox-src]")].map((i) => i.dataset.lightboxSrc);
function go(step) {
  const img = $("lightbox-img");
  if (/scale\((?!1\))/.test(img.style.transform || "")) return;
  const list = photos();
  const cur = list.findIndex((s) => img.src.endsWith(s) || s === img.getAttribute("src"));
  const next = list[cur + step];
  if (next) img.src = next;
}
async function save() {
  const src = $("lightbox-img").src;
  try {
    const blob = await (await fetch(src)).blob();
    const file = new File([blob], "mur-" + Date.now() + "." + ((blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg")), { type: blob.type });
    if (navigator.canShare?.({ files: [file] })) return void (await navigator.share({ files: [file] }));
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: file.name });
    document.body.append(a); a.click(); a.remove();
  } catch (e) { if (e.name !== "AbortError") alert("Не удалось сохранить"); }
}
function lightbox() {
  const box = $("lightbox");
  const mk = (cls, text, fn) => { const b = Object.assign(document.createElement("button"), { type: "button", className: "lb-btn " + cls, textContent: text }); b.onclick = (e) => { e.stopPropagation(); fn(); }; box.append(b); };
  mk("lb-prev", "‹", () => go(-1));
  mk("lb-next", "›", () => go(1));
  mk("lb-save", "Сохранить", save);
  let x0 = null;
  box.addEventListener("touchstart", (e) => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  box.addEventListener("touchend", (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    x0 = null;
    if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1);
  });
  addEventListener("keydown", (e) => { if (box.classList.contains("hidden")) return; if (e.key === "ArrowLeft") go(-1); if (e.key === "ArrowRight") go(1); });
}

/* «был в сети» */
function privacy(me) {
  const item = document.querySelector('[data-drawer-action="security"]');
  if (!item) return;
  const b = Object.assign(document.createElement("button"), { className: "drawer-item", type: "button", innerHTML: "<span>Скрыть «был в сети»</span>" });
  const label = () => (b.firstChild.textContent = (me()?.hide_seen ? "✓ " : "") + "Скрыть «был в сети»");
  b.onclick = async () => {
    const r = await apiFetch("/api/privacy", { method: "POST", body: JSON.stringify({ hide_seen: !me()?.hide_seen }) });
    me().hide_seen = r.hide_seen;
    label();
  };
  label(); new MutationObserver(label).observe($("app-shell"), { attributes: true });
  item.after(b);
}

/* опросы, пропущенные звонки, отложенные сообщения, тёмная тема по ночам */
const post = (url, body) => apiFetch(url, { method: "POST", body: JSON.stringify(body) });
const drawPoll = (row, data) => {
  const total = Object.values(data.counts).reduce((a, b) => a + b, 0);
  row.querySelectorAll("[data-opt]").forEach((b) => {
    const n = data.counts[b.dataset.opt] || 0;
    b.classList.toggle("mine", data.mine === +b.dataset.opt);
    b.querySelector("em").textContent = total ? `${Math.round((n * 100) / total)}% · ${n}` : "";
    b.style.setProperty("--p", total ? (n * 100) / total + "%" : "0%");
  });
};
export function pollUpdate(data) {
  const row = document.querySelector(`.msg-row[data-msg-id="${CSS.escape(data.message_id)}"]`);
  if (row) drawPoll(row, data);
}
function decorate(getChat) {
  const scan = () => document.querySelectorAll("#messages-inner .msg-row[data-msg-id] .msg-text:not([data-done])").forEach((t) => {
    t.dataset.done = 1;
    const row = t.closest(".msg-row");
    const text = t.innerText.trim();
    if (text.startsWith("📞 Пропущенный")) {
      const b = Object.assign(document.createElement("button"), { type: "button", className: "lb-inline", textContent: "Перезвонить" });
      b.onclick = () => startCall(getChat()).catch((e) => alert(e.message));
      t.after(b);
    } else if (text.startsWith("📊 ")) {
      const [q, ...opts] = t.innerText.trim().split("\n").map((x) => x.trim()).filter(Boolean);
      t.innerHTML = `<b>${esc(q)}</b><div class="poll">${opts.map((o, i) => `<button type="button" class="poll-opt" data-opt="${i}"><span>${esc(o)}</span><em></em></button>`).join("")}</div>`;
      t.querySelectorAll("[data-opt]").forEach((b) => (b.onclick = () => post(`/api/polls/${row.dataset.msgId}`, { opt: +b.dataset.opt }).then((d) => drawPoll(row, d))));
      apiFetch(`/api/polls/${row.dataset.msgId}`).then((d) => drawPoll(row, d)).catch(() => {});
    }
  });
  new MutationObserver(scan).observe($("messages-inner"), { childList: true });
}
const when = (h) => { const d = new Date(Date.now() + h * 3600000 - new Date().getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
function composerButtons(getChat, toast) {
  const mk = (icon, title, fn) => { const b = Object.assign(document.createElement("button"), { type: "button", className: "icon-btn", title, textContent: icon }); b.onclick = fn; $("attach-btn").after(b); };
  mk("⏰", "Отправить позже", () => {
    const chat = getChat(), text = $("composer-input").value.trim();
    if (!chat) return;
    const body = sheet("Отправить позже", `<textarea class="field-input" rows="3" placeholder="Текст сообщения">${esc(text)}</textarea>
      <input class="field-input" type="datetime-local" value="${when(1)}"><button class="more-btn">Запланировать</button>`);
    body.querySelector("button").onclick = async () => {
      const t = body.querySelector("textarea").value.trim(), at = body.querySelector("input").value;
      if (!t || !at) return toast("Напишите текст и выберите время");
      try {
        await post("/api/scheduled", { chat_id: chat.id, text: t, at: new Date(at).toISOString() });
        $("composer-input").value = "";
        body.closest(".more-sheet").remove();
        toast("Сообщение уйдёт в " + at.replace("T", " "));
      } catch (e) { toast(e.message); }
    };
  });
  mk("📊", "Опрос", () => {
    const chat = getChat();
    if (!chat) return;
    const body = sheet("Новый опрос", `<input class="field-input" placeholder="Вопрос" maxlength="200">
      ${[1, 2, 3, 4].map((i) => `<input class="field-input" data-o placeholder="Вариант ${i}" maxlength="80">`).join("")}<button class="more-btn">Отправить</button>`);
    body.querySelector("button").onclick = async () => {
      const q = body.querySelector("input").value.trim(), opts = [...body.querySelectorAll("[data-o]")].map((i) => i.value.trim()).filter(Boolean);
      if (!q || opts.length < 2) return toast("Нужен вопрос и минимум два варианта");
      await post(`/api/chats/${chat.id}/messages`, { msg_type: "text", content: `📊 ${q}\n${opts.join("\n")}` }).catch((e) => toast(e.message));
      body.closest(".more-sheet").remove();
    };
  });
}
function autoDark() {
  const item = document.querySelector('[data-drawer-action="toggle-theme"]');
  const b = Object.assign(document.createElement("button"), { className: "drawer-item", type: "button", innerHTML: "<span></span>" });
  const on = () => read("mur_autodark", false);
  const apply = () => {
    if (!on()) return;
    const h = new Date().getHours();
    document.documentElement.setAttribute("data-theme", h >= 21 || h < 7 ? "dark" : "light");
  };
  const label = () => (b.firstChild.textContent = (on() ? "✓ " : "") + "Тёмная тема по ночам");
  b.onclick = () => { write("mur_autodark", !on()); label(); apply(); };
  label(); apply(); setInterval(apply, 60000);
  item.after(b);
}

export function initPolish(getMe, getChat, toast) {
  lightbox(); privacy(getMe); decorate(getChat); composerButtons(getChat, toast); autoDark();
  document.addEventListener("visibilitychange", () => { if (!document.hidden && getMe()) checkPendingCall(getMe().id).catch(() => {}); });
}
