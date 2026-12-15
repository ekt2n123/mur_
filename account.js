// Face ID / отпечаток, подпись к фото, увеличение фото, самообновление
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

function securitySheet(me, toast) {
  const body = sheet("Безопасность", canKey()
    ? `<input class="field-input" data-p type="password" placeholder="Ваш пароль" autocomplete="current-password">
       <button class="more-btn">Включить вход по Face ID / отпечатку</button>`
    : "<p>Этот браузер не умеет входить по лицу или отпечатку</p>");
  body.querySelector("button")?.addEventListener("click", () => {
    const password = body.querySelector("[data-p]").value;
    if (!password) return toast("Сначала введите пароль");
    enableKey(me, password).then(() => toast("Готово. Теперь можно входить без пароля"), (e) => toast(e.name === "NotAllowedError" ? "Отменено" : e.message));
  });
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
  document.querySelector('[data-drawer-action="security"]').onclick = () => securitySheet(getMe(), toast);
}

// кнопка на экране входа
if (canKey()) {
  const button = Object.assign(document.createElement("button"), { type: "button", className: "auth-link", textContent: "Войти по Face ID / отпечатку" });
  button.onclick = () => loginWithKey().catch((e) => ($("auth-error").textContent = e.name === "NotAllowedError" ? "" : e.message));
  $("auth-form").after(button);
}
