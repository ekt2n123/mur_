// Просмотр фото свайпом, сохранение фото, порядок закреплённых, звук чата, «был в сети»
import { apiFetch } from "./api.js";
import { sheet, esc } from "./more.js";
import { soundEngine, SOUND_NAMES } from "./sound.js";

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

export function initPolish(getMe) { lightbox(); privacy(getMe); }
