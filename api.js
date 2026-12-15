const TOKEN_KEY = "mur_token";
let memoryToken = "";

export function getToken() {
  let saved = "";
  try { saved = localStorage.getItem(TOKEN_KEY) || ""; } catch { /* нет доступа */ }
  return saved || memoryToken || document.cookie.match(/(?:^|; )mur_token=([^;]+)/)?.[1] || "";
}

export function setToken(token) {
  memoryToken = token || "";
  const secure = location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `mur_token=${token || ""}; Path=/; Max-Age=${token ? 31536000 : 0}; SameSite=Strict${secure}`;
  if (token) navigator.storage?.persist?.().catch(() => {});
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* хранилище недоступно — токен живёт до перезагрузки */ }
}

export async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  // пока сервер просыпается или обновляется, повторяем запрос сами
  const safe = !options.method || options.method === "GET" || url.startsWith("/api/auth/");
  const waits = safe ? [1000, 2000, 4000, 8000, 12000, 15000, 20000] : [];
  let res;
  for (let i = 0; ; i++) {
    try {
      res = await fetch(url, { ...options, headers });
    } catch {
      res = null;
    }
    if (res && ![502, 503, 504].includes(res.status)) break;
    if (i >= waits.length) {
      throw Object.assign(new Error("Нет связи с сервером. Проверьте интернет и попробуйте ещё раз"), res ? { status: res.status } : {});
    }
    options.onWait?.();
    await new Promise((done) => setTimeout(done, waits[i]));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Ошибка ${res.status}`), { status: res.status });
  return data;
}

/** Поток событий сервера (SSE). EventSource переподключается сам. */
export class MurEventStream {
  constructor(handler) {
    this.handler = handler;
    this.source = null;
  }
  connect() {
    this.disconnect();
    this.source = new EventSource(`/api/events?token=${encodeURIComponent(getToken())}`);
    this.source.onmessage = (e) => {
      try { this.handler(JSON.parse(e.data)); } catch (err) { console.error(err); }
    };
  }
  disconnect() {
    this.source?.close();
    this.source = null;
  }
}
