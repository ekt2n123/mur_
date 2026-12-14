const TOKEN_KEY = "mur_token";
let memoryToken = "";

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || memoryToken; } catch { return memoryToken; }
}

export function setToken(token) {
  memoryToken = token || "";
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
  let res;
  try {
    res = await fetch(url, { ...options, headers });
  } catch {
    throw new Error("Нет связи с сервером");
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
