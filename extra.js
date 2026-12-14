// Удобства: установка на Android, свайпы, черновики, сжатие фото, кружочки, пароль, блокировка
import { apiFetch } from "./api.js";

const $ = (id) => document.getElementById(id);
const el = (html) => Object.assign(document.createElement("div"), { innerHTML: html }).firstElementChild;

/* ---- окно установки для Android ---- */
let installPrompt = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; });

/** Плашка «Скачать»: сама при открытии на Android и по пункту меню */
export function showInstall() {
  if (document.querySelector(".install-bar")) return;
  navigator.serviceWorker?.register("/sw.js").catch(() => {});
  const box = el(`<div class="install-bar"><img src="/static/icon-192.png" alt="">
    <div><b>Мур для Android</b><span>Установите как приложение</span></div>
    <button data-yes>Скачать</button><button data-no aria-label="Закрыть">✕</button></div>`);
  addEventListener("appinstalled", () => box.remove());
  box.querySelector("[data-no]").onclick = () => box.remove();
  box.querySelector("[data-yes]").onclick = async () => {
    if (!installPrompt) {
      box.querySelector("span").textContent = "Меню ⋮ в Chrome → «Установить приложение»";
      return;
    }
    installPrompt.prompt();
    if ((await installPrompt.userChoice).outcome === "accepted") box.remove();
    installPrompt = null;
  };
  document.body.append(box);
}

function installBanner() {
  if (/Android/i.test(navigator.userAgent) && !matchMedia("(display-mode: standalone)").matches) showInstall();
}

/* ---- свайпы: влево по сообщению — ответить, от левого края вправо — назад ---- */
function swipes(reply) {
  let start = null;
  const stage = $("chat-stage");
  stage.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    start = { x: t.clientX, y: t.clientY, row: e.target.closest(".msg-row[data-msg-id]") };
  }, { passive: true });
  stage.addEventListener("touchmove", (e) => {
    if (!start?.row) return;
    const dx = e.touches[0].clientX - start.x;
    const dy = e.touches[0].clientY - start.y;
    start.row.style.transform = dx < 0 && Math.abs(dx) > Math.abs(dy) ? `translateX(${Math.max(dx, -70)}px)` : "";
  }, { passive: true });
  stage.addEventListener("touchend", (e) => {
    if (!start) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (start.row) start.row.style.transform = "";
    if (Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (start.x < 35 && dx > 80) $("app-shell").classList.remove("mobile-chat-open");
      else if (dx < -60 && start.row) reply(start.row.dataset.msgId);
    }
    start = null;
  });
}

/* ---- черновик сохраняется, пока печатаешь ---- */
function drafts(getChat) {
  let timer;
  $("composer-input").addEventListener("input", () => {
    const chat = getChat();
    if (!chat) return;
    const draft = $("composer-input").value;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (getChat()?.id !== chat.id || $("composer-input").value !== draft) return;
      chat.draft = draft;
      apiFetch(`/api/chats/${chat.id}/preferences`, { method: "PATCH", body: JSON.stringify({ draft }) }).catch(() => {});
    }, 700);
  });
}

/* ---- сжатие фото перед отправкой ---- */
export async function shrinkImage(file, max = 1600) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type)) return file;
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, max / Math.max(img.width, img.height));
    const canvas = Object.assign(document.createElement("canvas"), { width: img.width * k, height: img.height * k });
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.82));
    if (!blob || (k === 1 && blob.size >= file.size)) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ---- видеокружочки ---- */
async function recordCircle(chat, toast) {
  if (document.querySelector(".circle-rec")) return;
  if (!window.MediaRecorder) throw new Error("Браузер не умеет записывать видео");
  const stream = await navigator.mediaDevices
    .getUserMedia({ audio: true, video: { facingMode: "user", width: 480, height: 480 } })
    .catch(() => { throw new Error("Нет доступа к камере"); });
  const box = el(`<div class="call-screen circle-rec"><video class="circle-live" autoplay muted playsinline></video>
    <div class="call-status">0:00</div><div class="call-buttons"><button data-no>Отмена</button><button data-yes class="green">Отправить</button></div></div>`);
  box.querySelector("video").srcObject = stream;
  document.body.append(box);
  const mp4 = MediaRecorder.isTypeSupported("video/mp4");
  const recorder = new MediaRecorder(stream, { mimeType: mp4 ? "video/mp4" : "video/webm", videoBitsPerSecond: 800000 });
  const chunks = [];
  let sec = 0;
  let send = false;
  const timer = setInterval(() => {
    sec += 1;
    box.querySelector(".call-status").textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    if (sec >= 60) finish(true);
  }, 1000);
  const finish = (ok) => {
    if (recorder.state === "inactive") return;
    send = ok;
    recorder.stop();
  };
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = async () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    box.remove();
    if (!send) return;
    try {
      const form = new FormData();
      form.append("file", new Blob(chunks, { type: recorder.mimeType }), `circle.${mp4 ? "mp4" : "webm"}`);
      const up = await apiFetch("/api/upload", { method: "POST", body: form });
      await apiFetch(`/api/chats/${chat.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ msg_type: "circle", media_url: up.url, media_name: "Кружок", duration: sec }),
      });
    } catch (err) {
      toast(err.message);
    }
  };
  box.querySelector("[data-no]").onclick = () => finish(false);
  box.querySelector("[data-yes]").onclick = () => finish(true);
  recorder.start();
}

/* ---- фото профиля и пароль в настройках ---- */
export function profileSettings(body, me, onUser, toast) {
  const box = el(`<div class="field-group">
    <label>Фото профиля</label><input type="file" accept="image/*" data-ava>
    <label style="margin-top:12px">Сменить пароль</label>
    <input type="password" class="field-input" data-old placeholder="Старый пароль" autocomplete="current-password">
    <input type="password" class="field-input" data-new placeholder="Новый пароль" autocomplete="new-password">
    <button class="pill-btn" data-pass>Сменить пароль</button></div>`);
  box.querySelector("[data-ava]").onchange = async (e) => {
    try {
      const form = new FormData();
      form.append("file", await shrinkImage(e.target.files[0], 400));
      const up = await apiFetch("/api/upload", { method: "POST", body: form });
      onUser((await apiFetch("/api/me", { method: "PATCH", body: JSON.stringify({ avatar_url: up.url }) })).user);
      toast("Фото обновлено");
    } catch (err) {
      toast(err.message);
    }
  };
  box.querySelector("[data-pass]").onclick = () =>
    apiFetch("/api/me/password", {
      method: "POST",
      body: JSON.stringify({ old: box.querySelector("[data-old]").value, new: box.querySelector("[data-new]").value }),
    }).then(() => toast("Пароль изменён"), (err) => toast(err.message));
  body.prepend(box);
}

export function initExtra({ getChat, reply, toast }) {
  installBanner();
  swipes(reply);
  drafts(getChat);
  $("circle-btn").onclick = () => getChat() && recordCircle(getChat(), toast).catch((err) => toast(err.message));
  // кнопка блокировки в меню шапки личного чата
  $("block-btn").onclick = async () => {
    const chat = getChat();
    if (!chat || chat.type !== "direct") return toast("Блокировать можно только в личном чате");
    try {
      const { blocked } = await apiFetch(`/api/chats/${chat.id}/block`);
      if (!confirm(blocked ? "Разблокировать пользователя?" : "Заблокировать пользователя? Он не сможет писать и звонить.")) return;
      await apiFetch(`/api/chats/${chat.id}/block`, { method: "POST" });
      toast(blocked ? "Разблокирован" : "Заблокирован");
    } catch (err) {
      toast(err.message);
    }
  };
}
