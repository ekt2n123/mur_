// Face ID / отпечаток, восстановление пароля, подпись к фото, увеличение фото, самообновление
import { apiFetch, setToken } from "./api.js";
import { sheet, esc } from "./more.js";

const $ = (id) => document.getElementById(id);
const post = (url, body) => apiFetch(url, { method: "POST", body: JSON.stringify(body) });
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const canKey = () => !!(window.PublicKeyCredential && navigator.credentials);
const challenge = async () => bytes((await apiFetch("/api/passkey/challenge")).challenge);

async function enableKey(me, password) {
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: await challenge(),
    rp: { name: "Мур" },
    user: { id: new TextEncoder().encode(me.id), name: me.username, displayName: me.display_name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" },
  } });
  await post("/api/passkey/register", {
    password, id: cred.id, clientData: b64(cred.response.clientDataJSON),
    authData: b64(cred.response.getAuthenticatorData()), publicKey: b64(cred.response.getPublicKey()),
  });
}

async function loginWithKey() {
  const cred = await navigator.credentials.get({ publicKey: { challenge: await challenge(), userVerification: "required" } });
  const data = await post("/api/passkey/login", {
    id: cred.id, clientData: b64(cred.response.clientDataJSON),
    authData: b64(cred.response.authenticatorData), signature: b64(cred.response.signature),
  });
  setToken(data.token);
  location.reload();
}

function forgotSheet() {
  const body = sheet("Забыли пароль", `<p>Попросите доверенного человека открыть чат с вами → ⋯ → «Код восстановления».</p>
    <input class="field-input" data-u placeholder="Ваш @username" autocapitalize="none" autocorrect="off">
    <input class="field-input" data-c placeholder="Код из 8 цифр" inputmode="numeric">
    <input class="field-input" data-p type="password" placeholder="Новый пароль" autocomplete="new-password">
    <button class="more-btn">Сменить пароль и войти</button><p data-e></p>`);
  body.querySelector("button").onclick = async () => {
    try {
      const data = await post("/api/recovery/reset", {
        username: body.querySelector("[data-u]").value, code: body.querySelector("[data-c]").value, password: body.querySelector("[data-p]").value,
      });
      setToken(data.token);
      location.reload();
    } catch (err) {
      body.querySelector("[data-e]").textContent = err.message;
    }
  };
}

async function securitySheet(me, toast) {
  const info = await apiFetch("/api/recovery");
  const body = sheet("Безопасность", `<input class="field-input" data-p type="password" placeholder="Ваш пароль (для изменений)" autocomplete="current-password">
    ${canKey() ? `<button class="more-btn" data-key>Включить вход по Face ID / отпечатку</button>` : "<p>Этот браузер не умеет входить по лицу или отпечатку</p>"}
    <label>Доверенный человек: поможет, если забудете пароль. Он сможет сменить ваш пароль, выбирайте только того, кому верите.
    <select class="field-input" data-t><option value="">Никто</option>${info.people.map((p) => `<option value="${esc(p.id)}" ${p.id === info.trusted ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
    <button class="more-btn" data-save>Сохранить доверенного</button>`);
  const password = () => body.querySelector("[data-p]").value;
  body.querySelector("[data-key]")?.addEventListener("click", () => {
    if (!password()) return toast("Сначала введите пароль");
    enableKey(me, password()).then(() => toast("Готово. Теперь можно входить без пароля"), (e) => toast(e.name === "NotAllowedError" ? "Отменено" : e.message));
  });
  body.querySelector("[data-save]").onclick = () =>
    post("/api/recovery", { password: password(), trusted_id: body.querySelector("[data-t]").value }).then(() => toast("Сохранено"), (e) => toast(e.message));
}

/** Кнопка «Код восстановления» в меню чата, если собеседник доверяет мне */
export async function chatExtra(chat, myId, body, toast) {
  if (chat.type !== "direct") return;
  const { trusts_me, people } = await apiFetch("/api/recovery");
  const peer = people.find((p) => trusts_me.includes(p.id) && p.name === chat.title);
  if (!peer) return;
  const button = Object.assign(document.createElement("button"), { className: "more-btn", textContent: "Код восстановления пароля" });
  button.onclick = async () => {
    if (!confirm("Давайте код только если уверены, что просит сам человек (лучше по телефону). Создать?")) return;
    try {
      const { code } = await post("/api/recovery/code", { user_id: peer.id });
      sheet("Код на 15 минут", `<p style="font-size:30px;text-align:center">${esc(code)}</p>`);
    } catch (err) {
      toast(err.message);
    }
  };
  body.append(button);
}

/** Окно с подписью перед отправкой фото. null — передумали */
export function askCaption(file) {
  return new Promise((done) => {
    const url = URL.createObjectURL(file);
    const body = sheet("Отправить фото", `<img src="${url}" alt="" style="max-height:45vh;object-fit:contain">
      <input class="field-input" placeholder="Подпись (не обязательно)" maxlength="1000"><button class="more-btn">Отправить</button>`);
    const box = body.closest(".more-sheet");
    let result = null;
    body.querySelector("button").onclick = () => { result = body.querySelector("input").value.trim(); box.remove(); };
    new MutationObserver((_, watch) => {
      if (box.isConnected) return;
      watch.disconnect();
      URL.revokeObjectURL(url);
      done(result);
    }).observe(document.body, { childList: true });
  });
}

/* ---- увеличение фото пальцами и двойным касанием ---- */
function zoom() {
  const img = $("lightbox-img");
  let scale = 1, x = 0, y = 0, start = null, tap = 0;
  const apply = () => (img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`);
  const reset = () => { scale = 1; x = y = 0; apply(); };
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  img.style.touchAction = "none";
  img.addEventListener("load", reset);
  img.addEventListener("dblclick", () => { if (scale > 1) reset(); else { scale = 2.5; apply(); } });
  img.addEventListener("touchstart", (e) => {
    start = { d: e.touches.length > 1 ? dist(e.touches) : 0, scale, x: e.touches[0].clientX - x, y: e.touches[0].clientY - y };
    if (e.touches.length === 1 && Date.now() - tap < 300) img.dispatchEvent(new Event("dblclick"));
    tap = Date.now();
  }, { passive: true });
  img.addEventListener("touchmove", (e) => {
    e.preventDefault();
    if (e.touches.length > 1 && start.d) scale = Math.min(5, Math.max(1, (start.scale * dist(e.touches)) / start.d));
    else if (scale > 1) { x = e.touches[0].clientX - start.x; y = e.touches[0].clientY - start.y; }
    apply();
  }, { passive: false });
  img.addEventListener("touchend", () => scale <= 1 && reset());
}

/* ---- новая версия подхватывается сама ---- */
async function autoUpdate() {
  const version = async () => (await apiFetch("/api/health")).started;
  const current = await version();
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden || document.querySelector(".call-screen, .more-sheet") || $("composer-input").value.trim()) return;
    if ((await version().catch(() => current)) !== current) location.reload();
  });
}

export function initAccount({ getMe, toast }) {
  zoom();
  autoUpdate().catch(console.error);
  document.querySelector('[data-drawer-action="security"]').onclick = () => securitySheet(getMe(), toast).catch((e) => toast(e.message));
}

// кнопки на экране входа
const form = $("auth-form");
for (const [text, run] of [["Войти по Face ID / отпечатку", canKey() && (() => loginWithKey().catch((e) => ($("auth-error").textContent = e.name === "NotAllowedError" ? "" : e.message)))], ["Забыли пароль?", forgotSheet]]) {
  if (!run) continue;
  const button = Object.assign(document.createElement("button"), { type: "button", className: "auth-link", textContent: text, onclick: run });
  form.after(button);
}
