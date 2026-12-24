import { apiFetch, getToken, MurEventStream, setToken } from "./api.js";
import { enablePush, syncPush, disablePush, askPush } from "./push.js";
import { startCall, onCallSignal, checkPendingCall } from "./calls.js";
import { initExtra, shrinkImage, profileSettings } from "./extra.js";
import { sheet, messageItems, messageAction, drawerAction } from "./more.js";
import { initPlus, unlock, readersAction, savedVoice, celebrate } from "./plus.js";
import { sendText, flush } from "./reliable.js";
import { initAccount, askCaption } from "./account.js";
import { pollUpdate, initPolish, pinOrder, orderSheet, soundFor, soundSheet } from "./polish.js";
import { soundEngine } from "./sound.js";
import { EMOJI_LIST, getStickerSvg, MUR_MASCOT_SVG, MUR_STICKERS, QUICK_REACTIONS } from "./stickers.js";

const TICK1 = '<svg class="tick" viewBox="0 0 17 12"><path d="M3 6.5l3.500 3.500L14 2"/></svg>';
const TICK2 = '<svg class="tick" viewBox="0 0 17 12"><path d="M1 6.500L4.500 10L12 2M8 9.500l.5.500L16 2"/></svg>';
const PREFS_KEY = "mur_ui_prefs_v2";

const DEFAULT_PREFS = {
  theme: window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark",
  wallpaper: "minimal",
  fontSize: 15,
  animations: true,
  sounds: true,
};

function loadPrefs() {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

const state = {
  me: null,
  chats: [],
  activeChatId: null,
  messages: [],
  folder: "all",
  globalSearch: "",
  globalSearchUsers: [],
  globalSearchMessages: [],
  typingMap: {}, // chat_id -> { user_id -> { display_name, timer } }
  replyTo: null,
  editingMsg: null,
  selectedMsgIds: new Set(),
  selectionMode: false,
  infoOpen: false,
  infoTab: "media",
  emojiTab: "emoji",
  chatSearchMatches: [],
  chatSearchIndex: -1,
  prefs: loadPrefs(),
  voiceRec: null,
  playingAudio: null,
  playingMsgId: null,
  voiceSpeed: 1,
  newWhileScrolled: 0,
  authMode: "login",
  stream: null,
  inviteUsername: new URLSearchParams(window.location.search).get("invite") || "",
};

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return String(name || "?").slice(0, 2).toUpperCase();
}

function formatTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function formatDateLabel(iso) {
  const d = new Date(iso);
  const now = new Date();
  const dayKey = (dt) => `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
  if (dayKey(d) === dayKey(now)) return "Сегодня";
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(yest)) return "Вчера";
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  if (!bytes) return "0 Б";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatRichText(raw) {
  let text = esc(raw);
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  text = text.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
  text = text.replace(/(^|\s)(@[a-zA-Z0-9_]{3,32})/g, '$1<span style="color:var(--accent);font-weight:600;">$2</span>');
  return text;
}

function showToast(msg) {
  const container = $("toast-container");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s";
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

function spawnReactionParticles(originEl, emoji) {
  if (!state.prefs.animations || !originEl) return;
  const rect = originEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  for (let i = 0; i < 6; i++) {
    const p = document.createElement("span");
    p.className = "reaction-particle";
    p.textContent = emoji;
    const angle = (Math.PI * 2 * i) / 6 + (Math.random() * 0.4 - 0.2);
    const dist = 26 + Math.random() * 24;
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    p.style.setProperty("--dx", `${Math.cos(angle) * dist}px`);
    p.style.setProperty("--dy", `${Math.sin(angle) * dist - 14}px`);
    p.style.setProperty("--rot", `${Math.round(Math.random() * 40 - 20)}deg`);
    document.body.appendChild(p);
    setTimeout(() => p.remove(), 680);
  }
}

function applyPrefs() {
  if (!["dark", "light"].includes(state.prefs.theme)) state.prefs.theme = "dark";
  document.documentElement.setAttribute("data-theme", state.prefs.theme);
  document.documentElement.style.setProperty("--msg-font-size", `${state.prefs.fontSize}px`);
  $("chat-stage").setAttribute("data-wallpaper", state.prefs.wallpaper);
  if(state.activeChatId)chatLook();
  document.body.classList.toggle("reduce-motion", !state.prefs.animations);
  soundEngine.enabled = !!state.prefs.sounds;
}

function renderAvatarHtml(obj, sizeClass = "") {
  const isSaved = obj?.type === "saved";
  const color = obj?.avatar_color || "#5B8DEF";
  const online = obj?.online && !isSaved && obj?.type !== "channel";
  const inner = isSaved
    ? `<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="#fff" stroke-width="2.2"><path d="M6 4h12v17l-6-4-6 4V4z"/></svg>`
    : obj?.avatar_url
      ? `<img src="${esc(obj.avatar_url)}" alt="" />`
      : esc(initials(obj?.title || obj?.display_name || "?"));

  return `
    <div class="avatar ${sizeClass}" style="background:${esc(color)}">
      ${inner}
      ${online ? `<span class="online-dot"></span>` : ""}
    </div>
  `;
}

function getActiveChat() {
  return state.chats.find((c) => c.id === state.activeChatId) || null;
}

function getChatTypingNames(chatId) {
  const map = state.typingMap[chatId];
  if (!map) return [];
  return Object.values(map).map((v) => v.display_name);
}

// ---------------- AUTH ---------------- #
function initAuthUI() {
  $("auth-logo-wrap").innerHTML = MUR_MASCOT_SVG;
  $("empty-mascot-wrap").innerHTML = MUR_MASCOT_SVG;

  document.querySelectorAll("[data-auth-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.authMode = btn.dataset.authMode;
      document.querySelectorAll("[data-auth-mode]").forEach((b) => b.classList.toggle("active", b === btn));
      $("auth-display-group").classList.toggle("hidden", state.authMode === "login");
      $("auth-submit-btn").textContent = state.authMode === "login" ? "Войти" : "Создать аккаунт";
      $("auth-password").autocomplete = state.authMode === "login" ? "current-password" : "new-password";
      $("auth-error").textContent = "";
    });
  });

  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = $("auth-submit-btn");
    if (button.disabled) return; // второе нажатие не нужно
    $("auth-error").textContent = "";
    const username = $("auth-username").value.trim();
    const password = $("auth-password").value;
    const display_name = $("auth-display-name").value.trim();

    try {
      const endpoint = state.authMode === "login" ? "/api/auth/login" : "/api/auth/register";
      button.disabled = true;
      button.classList.add("loading");
      let waited = false;
      const options = {
        method: "POST",
        body: JSON.stringify({ username, password, display_name }),
        onWait: () => { waited = true; $("auth-error").textContent = "Сервер просыпается, подождите до минуты…"; },
      };
      // если ответ потерялся, аккаунт мог уже создаться — тогда просто входим
      const data = await apiFetch(endpoint, options).catch((err) => {
        if (err.status === 409 && waited) return apiFetch("/api/auth/login", options);
        throw err;
      });
      $("auth-error").textContent = "";
      setToken(data.token);
      state.me = data.user;
      await enterApp();
    } catch (err) {
      $("auth-error").textContent = err.message;
    } finally {
      button.disabled = false;
      button.classList.remove("loading");
    }
  });

  $("guest-btn").addEventListener("click", async () => {
    $("auth-error").textContent = "";
    try {
      const data = await apiFetch("/api/auth/guest", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setToken(data.token);
      state.me = data.user;
      await enterApp();
      showToast("Добро пожаловать в Мур! 🐾");
    } catch (err) {
      $("auth-error").textContent = err.message;
    }
  });
}

async function initInviteBanner() {
  if (!state.inviteUsername) return;
  try {
    const res = await fetch(`/api/users/invite/${encodeURIComponent(state.inviteUsername)}`);
    if (!res.ok) return;
    const data = await res.json();
    const u = data.user;
    const banner = $("auth-invite-banner");
    banner.innerHTML = `<span>Вас приглашает <strong>${esc(u.display_name)}</strong> (@${esc(u.username)})</span>`;
    banner.classList.remove("hidden");
  } catch {
    // ignore
  }
}

async function enterApp() {
  $("auth-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  renderDrawerHeader();
  await loadChats();
  connectStream();
  syncPush().catch(console.error);
  askPush(showToast);
  checkPendingCall(state.me.id).catch(console.error);

  if (state.inviteUsername && state.me && state.inviteUsername.toLowerCase() !== state.me.username) {
    const inv = state.inviteUsername;
    state.inviteUsername = "";
    history.replaceState({}, "", window.location.pathname);
    try {
      const created = await apiFetch("/api/chats", {
        method: "POST",
        body: JSON.stringify({ type: "direct", peer_username: inv }),
      });
      await loadChats();
      await openChat(created.chat.id);
      showToast(`Чат с @${inv} открыт!`);
      return;
    } catch {
      // fall through to default chat
    }
  }

  if (state.activeChatId) await resync();
  if (state.chats.length && !state.activeChatId) {
    if (window.innerWidth > 760) {
      const baton = state.chats.find((c) => c.peer?.id === "bot-baton") || state.chats[0];
      if (baton) await openChat(baton.id);
    }
  }
}

function connectStream() {
  if (state.stream) state.stream.disconnect();
  state.stream = new MurEventStream(handleRealtimeEvent);
  state.stream.connect();
  const badge=$("network-status");
  badge.hidden=false;
  state.stream.source.onopen=()=>badge.hidden=true;
  state.stream.source.onerror=()=>{badge.hidden=false;badge.textContent=navigator.onLine?"Подключение…":"Нет сети · текст отправим позже"};
}

// Safari moves the visual viewport when the keyboard opens.
if (window.visualViewport) {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  let frame;
  function fitChat() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (viewport.scale !== 1) return;
      const list = document.getElementById("messages-scroll");
      const atEnd = list && list.scrollHeight - list.scrollTop - list.clientHeight < 48;
      root.style.setProperty("--visible-height", viewport.height + "px");
      root.style.setProperty("--visible-top", viewport.offsetTop + "px");
      root.classList.toggle("keyboard-up", innerHeight - viewport.height > 100);
      if (atEnd) list.scrollTop = list.scrollHeight;
    });
  }
  viewport.addEventListener("resize", fitChat);
  viewport.addEventListener("scroll", fitChat);
  addEventListener("pageshow", fitChat);
  fitChat();
}

// ---------------- REALTIME SSE ---------------- #
// после обрыва связи или возвращения в приложение догоняем пропущенное
async function resync() {
  if (!state.me) return;
  await flush(state.me.id, showToast);
  await loadChats();
  const chatId = state.activeChatId;
  if (!chatId) return;
  const data = await apiFetch(`/api/chats/${chatId}/messages`);
  if (state.activeChatId !== chatId) return;
  if(state.messages.length>300 && data.messages.length){
    const index=state.messages.findIndex(m=>m.id===data.messages[0].id);
    if(index>0)data.messages=[...state.messages.slice(0,index),...data.messages];
  }
  const last = (list) => JSON.stringify(list.map((m) => [m.id, m.content, m.reactions]));
  if (last(data.messages) === last(state.messages)) return;
  const list = $("messages-scroll");
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const top = list.scrollTop;
  state.messages = data.messages;
  renderMessages();
  if (pinned) scrollToBottom(true);
  else list.scrollTop = top;
}
addEventListener("online", () => resync().catch(console.error));
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !state.me) return;
  connectStream(); // iPhone обрывает соединение в фоне
  checkPendingCall(state.me.id).catch(console.error);
});
navigator.serviceWorker?.addEventListener("message", e => {
  if (e.data?.type === "check-call" && state.me) checkPendingCall(state.me.id).catch(console.error);
});
setInterval(() => state.me && flush(state.me.id, showToast), 15000);

function handleRealtimeEvent(evt) {
  const { type, payload } = evt || {};
  if (!type) return;
  if (type === "connected") {
    if (state.me) checkPendingCall(state.me.id).catch(console.error);
    return void resync().catch(console.error);
  }
  if (type === "call") return onCallSignal(payload, state.me.id);
  if (type === "poll") return pollUpdate(payload);

  if (type === "new_message") {
    if (state.activeChatId === payload.chat_id) celebrate(payload);
    if (payload.sender_id === state.me.id) savedVoice(payload, state.chats);
    const chat = state.chats.find((c) => c.id === payload.chat_id);
    if (chat) {
      chat.last_message = payload;
      if (payload.sender_id !== state.me.id && (state.activeChatId !== payload.chat_id || (innerWidth<=760&&!$("app-shell").classList.contains("mobile-chat-open")))) {
        chat.unread_count = (chat.unread_count || 0) + 1;
        if (!chat.is_muted) soundEngine.playIncoming(soundFor(chat.id));
      }
      sortChats();
      renderChatList();
    } else {
      loadChats();
    }

    if (state.activeChatId === payload.chat_id) {
      if (!state.messages.some((m) => m.id === payload.id)) {
        const scroller = $("messages-scroll");
        const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
        state.messages.push(payload);
        renderMessages({ animateLastId: payload.id });
        if (nearBottom || payload.sender_id === state.me.id) {
          scrollToBottom();
          if (payload.sender_id !== state.me.id && (innerWidth>760||$("app-shell").classList.contains("mobile-chat-open"))) {
            apiFetch(`/api/chats/${payload.chat_id}/read`, { method: "POST" }).catch(() => {});
            soundEngine.playIncoming();
          }
        } else {
          state.newWhileScrolled += 1;
          updateScrollFab();
        }
      }
    }
  } else if (type === "message_updated") {
    const idx = state.messages.findIndex((m) => m.id === payload.id);
    if (idx !== -1) {
      state.messages[idx] = payload;
      renderMessages();
    }
    const chat = state.chats.find((c) => c.id === payload.chat_id);
    if (chat && chat.last_message?.id === payload.id) {
      chat.last_message = payload;
      renderChatList();
    }
  } else if (type === "message_deleted") {
    state.messages = state.messages.filter((m) => m.id !== payload.id);
    renderMessages();
    loadChats();
  } else if (type === "chat_created" || type === "chat_updated") {
    const idx = state.chats.findIndex((c) => c.id === payload.id);
    if (idx !== -1) state.chats[idx] = payload;
    else state.chats.push(payload);
    sortChats();
    renderChatList();
    if (state.activeChatId === payload.id) {
      renderChatHeader();
      renderPinnedBar();
      if (state.infoOpen) renderInfoPanel();
    }
  } else if (type === "chat_read") {
    if (state.activeChatId === payload.chat_id && payload.user_id !== state.me.id) {
      state.messages.forEach((m) => {
        if (m.sender_id === state.me.id) m.is_read = true;
      });
      renderMessages();
    }
  } else if (type === "typing") {
    const { chat_id, user_id, display_name, is_typing } = payload;
    if (!state.typingMap[chat_id]) state.typingMap[chat_id] = {};
    const existing = state.typingMap[chat_id][user_id];
    if (existing?.timer) clearTimeout(existing.timer);
    if (is_typing) {
      const timer = setTimeout(() => {
        if (state.typingMap[chat_id]) {
          delete state.typingMap[chat_id][user_id];
          renderChatList();
          if (state.activeChatId === chat_id) renderChatHeader();
        }
      }, 4000);
      state.typingMap[chat_id][user_id] = { display_name, timer };
    } else {
      delete state.typingMap[chat_id][user_id];
    }
    renderChatList();
    if (state.activeChatId === chat_id) renderChatHeader();
  } else if (type === "presence") {
    state.chats.forEach((c) => {
      if (c.peer && c.peer.id === payload.user_id) {
        c.peer.online = payload.online;
        c.peer.last_seen = payload.last_seen;
        c.online = payload.online;
      }
    });
    renderChatList();
    renderChatHeader();
  }
}

// ---------------- CHATS ---------------- #
function sortChats() {
  state.chats.sort((a, b) => {
    if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
    if (a.is_pinned) { const o = pinOrder(); const d = (o.indexOf(a.id) + 1 || 999) - (o.indexOf(b.id) + 1 || 999); if (d) return d; }
    const ta = new Date(a.last_message?.created_at || a.created_at).getTime();
    const tb = new Date(b.last_message?.created_at || b.created_at).getTime();
    return tb - ta;
  });
}

async function loadChats() {
  const data = await apiFetch("/api/chats");
  state.chats = data.chats || [];
  if(state.me){
    const locks=JSON.parse(localStorage.getItem("mur_locks")||"{}");
    remember("cache.chats",state.chats.filter(c=>!locks[c.id]).slice(0,100));
    remember("cache.me",state.me);
    try { localStorage.setItem("mur.last",state.me.id); } catch {}
  }
  sortChats();
  renderChatList();
  updateFolderBadges();
}

function updateFolderBadges() {
  const counts = { all: 0, direct: 0, group: 0, channel: 0, unread: 0 };
  state.chats.forEach((c) => {
    const u = c.unread_count || 0;
    if (u > 0) {
      counts.all += u;
      counts.unread += 1;
      if (c.type === "direct" || c.type === "saved") counts.direct += u;
      if (c.type === "group") counts.group += u;
      if (c.type === "channel") counts.channel += u;
    }
  });
  if (counts.all) navigator.setAppBadge?.(counts.all)?.catch(() => {});
  else navigator.clearAppBadge?.()?.catch(() => {});
  Object.entries(counts).forEach(([folder, cnt]) => {
    const el = document.querySelector(`[data-folder-badge="${folder}"]`);
    if (!el) return;
    el.textContent = cnt > 99 ? "99+" : String(cnt);
    el.classList.toggle("hidden", cnt === 0);
  });
}

function getPreviewText(chat) {
  const typing = getChatTypingNames(chat.id);
  if (typing.length) {
    return `<span class="typing-dots"><span></span><span></span><span></span></span><span style="color:var(--accent)">${esc(typing[0])} печатает...</span>`;
  }
  if (chat.draft && chat.id !== state.activeChatId) {
    return `<span class="draft-tag">Черновик:</span> ${esc(chat.draft)}`;
  }
  const m = chat.last_message;
  if (!m) return `<span style="color:var(--text-muted)">Нет сообщений</span>`;
  let body = "";
  if (m.msg_type === "sticker") body = "Стикер";
  else if (m.msg_type === "voice") body = `Голосовое (${formatDuration(m.duration)})`;
  else if (m.msg_type === "circle") body = "Видеосообщение";
  else if (m.msg_type === "image") body = m.content ? `${esc(m.content)}` : "Фотография";
  else if (m.msg_type === "file") body = `${esc(m.media_name || "Файл")}`;
  else body = esc(m.content.replace(/[*`]/g, ""));

  if (chat.type === "group" && m.msg_type !== "system" && m.sender) {
    const prefix = m.sender_id === state.me.id ? "Вы" : m.sender.display_name.split(" ")[0];
    return `<span class="sender-tag">${esc(prefix)}:</span> ${body}`;
  }
  return body;
}

function renderChatList() {
  updateFolderBadges();
  const list = $("chat-list");
  const q = state.globalSearch.trim().toLowerCase();

  let filtered = state.chats.filter((c) => {
    if (!q && !!c.is_archived !== (state.folder === "archive")) return false;
    if (state.folder === "direct" && c.type !== "direct" && c.type !== "saved") return false;
    if (state.folder === "group" && c.type !== "group") return false;
    if (state.folder === "channel" && c.type !== "channel") return false;
    if (state.folder === "unread" && !(c.unread_count > 0)) return false;
    if (q) {
      return c.title.toLowerCase().includes(q) || (c.username || "").toLowerCase().includes(q);
    }
    return true;
  });

  let html = "";
  if (q && filtered.length) {
    html += `<div class="search-section-label">Чаты</div>`;
  }

  html += filtered
    .map((c) => {
      const typeIcon =
        c.type === "group"
          ? `<svg class="chat-type-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="8" r="3"/><path d="M3 19c1-3 3.5-4.5 6-4.5s5 1.5 6 4.5"/></svg>`
          : c.type === "channel"
            ? `<svg class="chat-type-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 11v2h3l5 4V7L6 11H3z"/><path d="M16 9a4 4 0 0 1 0 6"/></svg>`
            : "";

      const lastTime = c.last_message ? formatTime(c.last_message.created_at) : "";
      const outChecks =
        c.last_message && c.last_message.sender_id === state.me.id && c.type !== "saved"
          ? `<span style="color:${c.last_message.is_read ? "var(--accent)" : "var(--text-muted)"}">${c.last_message.is_read ? TICK2 : TICK1}</span>`
          : "";

      return `
        <div class="chat-item ${c.id === state.activeChatId ? "active" : ""}" data-chat-id="${esc(c.id)}">
          ${renderAvatarHtml(c)}
          <div class="chat-meta">
            <div class="chat-top-row">
              <div class="chat-title-wrap">
                ${typeIcon}
                <span class="chat-title">${esc(c.title)}</span>
                ${c.is_muted ? `<span style="font-size:11px;color:var(--text-muted);" title="Без звука">🔕</span>` : ""}
              </div>
              <div class="chat-time-row">
                ${outChecks}
                <span>${esc(lastTime)}</span>
              </div>
            </div>
            <div class="chat-bottom-row">
              <div class="chat-preview">${getPreviewText(c)}</div>
              <div class="chat-badges">
                ${c.is_pinned ? `<span class="pin-indicator" title="Закреплён"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5M5 17h14l-3-5V4H8v8z"/></svg></span>` : ""}
                ${c.unread_count > 0 ? `<span class="unread-pill ${c.is_muted ? "muted" : ""}">${c.unread_count}</span>` : ""}
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  if (q && state.globalSearchUsers.length) {
    html += `<div class="search-section-label">Люди и боты</div>`;
    html += state.globalSearchUsers
      .map(
        (u) => `
        <div class="chat-item" data-start-dm="${esc(u.id)}">
          ${renderAvatarHtml(u)}
          <div class="chat-meta">
            <div class="chat-top-row"><span class="chat-title">${esc(u.display_name)}</span></div>
            <div class="chat-bottom-row"><div class="chat-preview">@${esc(u.username)}</div></div>
          </div>
        </div>
      `
      )
      .join("");
  }

  if (q && state.globalSearchMessages.length) {
    html += `<div class="search-section-label">Сообщения</div>`;
    html += state.globalSearchMessages
      .map((m) => {
        const ch = state.chats.find((c) => c.id === m.chat_id);
        return `
          <div class="chat-item" data-jump-chat="${esc(m.chat_id)}" data-jump-msg="${esc(m.id)}">
            ${renderAvatarHtml(ch || m.sender)}
            <div class="chat-meta">
              <div class="chat-top-row">
                <span class="chat-title">${esc(ch?.title || "Чат")}</span>
                <span class="chat-time-row">${formatTime(m.created_at)}</span>
              </div>
              <div class="chat-bottom-row"><div class="chat-preview">${esc(m.content)}</div></div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  if (!html) {
    html = `<div style="padding:36px 16px;text-align:center;color:var(--text-muted);font-size:13.5px;">Пока пусто</div>`;
  }

  list.innerHTML = html;

  list.querySelectorAll("[data-chat-id]").forEach((el) => {
    el.addEventListener("click", () => openChat(el.dataset.chatId));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openChatContextMenu(e.clientX, e.clientY, el.dataset.chatId);
    });
  });

  list.querySelectorAll("[data-start-dm]").forEach((el) => {
    el.addEventListener("click", async () => {
      const res = await apiFetch("/api/chats", {
        method: "POST",
        body: JSON.stringify({ type: "direct", peer_id: el.dataset.startDm }),
      });
      await loadChats();
      clearGlobalSearch();
      await openChat(res.chat.id);
    });
  });

  list.querySelectorAll("[data-jump-chat]").forEach((el) => {
    el.addEventListener("click", async () => {
      const cid = el.dataset.jumpChat;
      const mid = el.dataset.jumpMsg;
      await openChat(cid);
      setTimeout(() => jumpToMessage(mid), 120);
    });
  });
}

// ---------------- ACTIVE CHAT ---------------- #
async function openChat(chatId) {
  if(state.voiceRec||voicePending)return showToast("Сначала завершите запись");
  if (!(await unlock(chatId))) return;
  savePosition();
  const prev = getActiveChat();
  if (prev && prev.id !== chatId) {
    const draft = $("composer-input").value.trim();
    if (draft !== (prev.draft || "")) {
      prev.draft = draft;
      apiFetch(`/api/chats/${prev.id}/preferences`, {
        method: "PATCH",
        body: JSON.stringify({ draft }),
      }).catch(() => {});
    }
  }

  if (state.activeChatId !== chatId) {
    state.messages = [];
    $("messages-inner").replaceChildren();
  }
  state.activeChatId = chatId;
  oldestReached=false;
  chatLook();
  state.replyTo = null;
  state.editingMsg = null;
  state.newWhileScrolled = 0;
  exitSelectionMode();
  updateComposerContext();

  const chat = getActiveChat();
  if (!chat) return;

  $("empty-stage").classList.add("hidden");
  $("active-chat-view").classList.remove("hidden");
  $("app-shell").classList.add("mobile-chat-open");

  if (!prev || prev.id !== chatId) $("composer-input").value = remembered("draft."+chatId,chat.draft||"");
  localStorage.removeItem(localKey("draft."+chatId));
  autoGrowComposer();
  updateSendOrMicIcon();

  const canWrite = !(chat.type === "channel" && !["owner", "admin"].includes(chat.my_role));
  $("composer-row").classList.toggle("hidden", !canWrite);
  $("channel-readonly-note").classList.toggle("hidden", canWrite);

  renderChatHeader();
  renderPinnedBar();
  renderChatList();

  const cached=remembered("cache."+chatId,[]);
  if(cached.length&&!state.messages.length){state.messages=cached;renderMessages();restorePosition(chatId)}
  if(!navigator.onLine)return;
  const data = await apiFetch(`/api/chats/${chatId}/messages`);
  if (state.activeChatId !== chatId) return;
  state.messages = data.messages || [];
  oldestReached=state.messages.length<300;
  renderMessages();
  restorePosition(chatId);

  if (chat.unread_count > 0) {
    chat.unread_count = 0;
    renderChatList();
    apiFetch(`/api/chats/${chatId}/read`, { method: "POST" }).catch(() => {});
  }
  if (state.infoOpen) renderInfoPanel();
}

function renderChatHeader() {
  const chat = getActiveChat();
  if (!chat) return;
  $("chat-header-avatar").outerHTML = renderAvatarHtml(chat, "sm").replace('<div class="avatar', '<div id="chat-header-avatar" class="avatar');
  $("chat-header-title").textContent = chat.title;
  const callable = chat.type === "group" || (chat.type === "direct" && !chat.peer?.id?.startsWith("bot-"));
  $("chat-call-btn").hidden = $("chat-video-btn").hidden = !callable;

  const statusEl = $("chat-header-status");
  const typing = getChatTypingNames(chat.id);
  if (typing.length) {
    statusEl.className = "chat-header-status online";
    statusEl.innerHTML = `<span class="typing-dots"><span></span><span></span><span></span></span> ${esc(typing.join(", "))} печатает...`;
    return;
  }

  if (chat.type === "saved") {
    statusEl.className = "chat-header-status";
    statusEl.textContent = "облачное хранилище заметок";
  } else if (chat.type === "direct") {
    if (chat.peer?.is_bot) {
      statusEl.className = "chat-header-status online";
      statusEl.textContent = "бот • всегда на связи";
    } else if (chat.online) {
      statusEl.className = "chat-header-status online";
      statusEl.textContent = "в сети";
    } else {
      statusEl.className = "chat-header-status";
      statusEl.textContent = chat.peer?.last_seen ? `был(а) в ${formatTime(chat.peer.last_seen)}` : "не в сети";
    }
  } else if (chat.type === "group") {
    const onlineCnt = (chat.members || []).filter((m) => m.online).length;
    statusEl.className = "chat-header-status";
    statusEl.textContent = `${chat.member_count} участн., ${onlineCnt} в сети`;
  } else {
    statusEl.className = "chat-header-status";
    statusEl.textContent = `${chat.member_count} подписч.`;
  }
}

function renderPinnedBar() {
  const chat = getActiveChat();
  const bar = $("pinned-bar");
  if (!chat?.pinned_message) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  const pm = chat.pinned_message;
  $("pinned-bar-text").textContent = pm.content || (pm.msg_type === "sticker" ? "Стикер" : pm.media_name || "Вложение");
}

function renderMessages({ animateLastId = null } = {}) {
  const inner = $("messages-inner");
  const chat = getActiveChat();
  if (!chat) return;

  // Only the last two rows can change grouping on append. Keep older media playing.
  const messages = state.messages;
  const append = animateLastId && messages.length >= 3 &&
    messages.at(-1).id === animateLastId &&
    inner.lastElementChild?.dataset.msgId === messages.at(-2).id;
  const start = append ? messages.length - 2 : 0;
  let html = "";
  let prevDate = start ? formatDateLabel(messages[start - 1].created_at) : "";

  messages.slice(start).forEach((m, offset) => {
    const idx = start + offset;
    const dLabel = formatDateLabel(m.created_at);
    if (dLabel !== prevDate) {
      html += `<div class="date-divider">${esc(dLabel)}</div>`;
      prevDate = dLabel;
    }

    const animClass = animateLastId === m.id ? "anim-new" : "";
    if (m.msg_type === "system") {
      html += `<div class="msg-row system ${animClass}" data-msg-id="${esc(m.id)}"><div class="system-pill">${esc(m.content)}</div></div>`;
      return;
    }

    const isOut = m.sender_id === state.me.id;
    const prev = state.messages[idx - 1];
    const next = state.messages[idx + 1];
    const samePrev = prev && prev.msg_type !== "system" && prev.sender_id === m.sender_id && formatDateLabel(prev.created_at) === dLabel;
    const sameNext = next && next.msg_type !== "system" && next.sender_id === m.sender_id && formatDateLabel(next.created_at) === dLabel;
    const showGroupAvatar = !isOut && chat.type === "group" && !sameNext;
    const showSenderName = !isOut && chat.type === "group" && !samePrev;
    const isSelected = state.selectedMsgIds.has(m.id);

    let bodyHtml = "";
    if (showSenderName && m.sender) {
      bodyHtml += `<div class="msg-sender-name" style="color:${esc(m.sender.avatar_color)}">${esc(m.sender.display_name)}</div>`;
    }
    if (m.forwarded_from) {
      bodyHtml += `<div class="msg-forwarded">↪ Переслано от ${esc(m.forwarded_from)}</div>`;
    }
    if (m.reply_to) {
      bodyHtml += `
        <div class="msg-reply-box" data-jump-msg="${esc(m.reply_to.id)}">
          <div class="msg-reply-author">${esc(m.reply_to.sender_name)}</div>
          <div class="msg-reply-text">${esc(m.reply_to.content)}</div>
        </div>
      `;
    }

    if (m.msg_type === "sticker") {
      bodyHtml += `<div class="msg-sticker">${getStickerSvg(m.sticker_id)}</div>`;
    } else if (m.msg_type === "image") {
      const album=albumImages(m);
      if(album.length)bodyHtml+='<div class="mur-gallery">'+album.map(url=>'<img data-lightbox-src="'+esc(url)+'" src="'+esc(url)+'" alt="Фото">').join("")+'</div>';
      else bodyHtml += `<img class="msg-image" src="${esc(m.media_url)}" alt="${esc(m.media_name)}" data-lightbox-src="${esc(m.media_url)}" />`;
      if (m.content) bodyHtml += `<div class="msg-text">${formatRichText(m.content)}</div>`;
    } else if (m.msg_type === "circle") {
      bodyHtml += `<video class="msg-circle" src="${esc(m.media_url)}#t=0.1" playsinline preload="metadata" onclick="this.paused ? this.play() : this.pause()"></video>`;
    } else if (m.msg_type === "file") {
      bodyHtml += `
        <a class="msg-file-card" href="${esc(m.media_url)}" download="${esc(m.media_name)}" style="color:inherit;text-decoration:none;">
          <div class="msg-file-icon"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2h8l5 5v15H6zM14 2v5h5"/></svg></div>
          <div class="msg-file-info">
            <div class="msg-file-name">${esc(m.media_name || "Документ")}</div>
            <div class="msg-file-size">${formatBytes(m.media_size)} • Скачать</div>
          </div>
        </a>
      `;
      if (m.content) bodyHtml += `<div class="msg-text">${formatRichText(m.content)}</div>`;
    } else if (m.msg_type === "voice") {
      const bars = m.waveform?.length ? m.waveform : [0.3, 0.7, 0.45, 0.9, 0.6, 0.8, 0.35, 0.65, 0.85, 0.5, 0.75, 0.4, 0.7, 0.55, 0.8, 0.4, 0.6, 0.35];
      const isPlaying = state.playingMsgId === m.id;
      bodyHtml += `
        <div class="voice-player" data-voice-id="${esc(m.id)}" data-voice-url="${esc(m.media_url)}">
          <button class="voice-play-btn" type="button" data-voice-play="${esc(m.id)}">${isPlaying ? "❚❚" : "▶"}</button>
          <div class="voice-body">
            <div class="voice-bars">
              ${bars.map((v, i) => `<div class="voice-bar" data-bar-idx="${i}" style="height:${Math.max(4, Math.round(v * 24))}px"></div>`).join("")}
            </div>
            <div class="voice-meta">
              <span class="voice-dur">${formatDuration(m.duration)}</span>
              <button class="voice-speed-btn" type="button" data-voice-speed>${state.voiceSpeed}x</button>
            </div>
          </div>
        </div>
      `;
    } else {
      if(m.content==="🐾 Вам помурчали!")bodyHtml+='<img class="purr" src="/static/mur-cat.svg" alt="">';
      bodyHtml += `<div class="msg-text">${formatRichText(m.content)}</div>`;
    }

    if (m.reactions?.length) {
      bodyHtml += `<div class="msg-reactions">`;
      m.reactions.forEach((r) => {
        bodyHtml += `<button class="reaction-pill ${r.me ? "me" : ""}" data-react-msg="${esc(m.id)}" data-react-emoji="${esc(r.emoji)}">${esc(r.emoji)} <span>${r.count}</span></button>`;
      });
      bodyHtml += `</div>`;
    }

    const checks = isOut && chat.type !== "saved"
      ? `<span class="msg-checks ${m.is_read ? "read" : ""}">${m.is_read ? TICK2 : TICK1}</span>`
      : "";
    const viewsHtml = chat.type === "channel" ? `<span>👁 ${m.views}</span>` : "";

    bodyHtml += `
      <div class="msg-footer">
        ${viewsHtml}
        ${m.is_edited ? `<span>изм.</span>` : ""}
        <span>${formatTime(m.created_at)}</span>
        ${checks}
      </div>
    `;

    const avatarSlot =
      !isOut && chat.type === "group"
        ? `<div class="msg-avatar-slot">${showGroupAvatar && m.sender ? renderAvatarHtml(m.sender, "sm") : ""}</div>`
        : "";

    html += `
      <div class="msg-row ${isOut ? "outgoing" : "incoming"} ${!samePrev ? "group-gap" : ""} ${!sameNext ? "group-end" : ""} ${isSelected ? "is-selected" : ""} ${animClass}" data-msg-id="${esc(m.id)}">
        ${state.selectionMode ? `<div class="msg-select-check">${isSelected ? "✓" : ""}</div>` : ""}
        ${avatarSlot}
        <div class="msg-bubble ${m.msg_type === "sticker" ? "is-sticker" : ""}">
          ${bodyHtml}
        </div>
      </div>
    `;
  });

  const template = document.createElement("template");
  template.innerHTML = html;
  const rows = template.content;
  if (append) {
    const last = inner.lastElementChild;
    const divider = last.previousElementSibling;
    if (divider?.classList.contains("date-divider")) divider.remove();
    last.remove();
  } else inner.replaceChildren();

  // Bind message interactions
  rows.querySelectorAll(".msg-row[data-msg-id]").forEach((row) => {
    const mid = row.dataset.msgId;
    row.addEventListener("click", (e) => {
      if (state.selectionMode) {
        e.preventDefault();
        toggleSelectMessage(mid);
      }
    });
    row.addEventListener("contextmenu", (e) => {
      if (row.classList.contains("system")) return;
      e.preventDefault();
      openMessageContextMenu(e.clientX, e.clientY, mid);
    });
    row.addEventListener("dblclick", () => {
      if (row.classList.contains("system") || state.selectionMode) return;
      const msg = state.messages.find((m) => m.id === mid);
      if (msg) toggleReaction(mid,remembered("reaction",QUICK_REACTIONS[0]),row.querySelector(".msg-bubble"));
    });
  });

  rows.querySelectorAll("[data-jump-msg]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      jumpToMessage(el.dataset.jumpMsg);
    });
  });

  rows.querySelectorAll("[data-lightbox-src]").forEach((img) => {
    img.addEventListener("click", (e) => {
      e.stopPropagation();
      $("lightbox-img").src = img.dataset.lightboxSrc;
      $("lightbox").classList.remove("hidden");
    });
  });

  rows.querySelectorAll("[data-react-msg]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleReaction(btn.dataset.reactMsg, btn.dataset.reactEmoji, btn);
    });
  });

  rows.querySelectorAll("[data-voice-play]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePlayVoice(btn.dataset.voicePlay);
    });
  });

  rows.querySelectorAll("[data-voice-speed]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const speeds = [1, 1.5, 2];
      state.voiceSpeed = speeds[(speeds.indexOf(state.voiceSpeed) + 1) % speeds.length];
      if (state.playingAudio) state.playingAudio.playbackRate = state.voiceSpeed;
      inner.querySelectorAll("[data-voice-speed]").forEach((b) => (b.textContent = `${state.voiceSpeed}x`));
    });
  });
  inner.append(rows);
  cacheThread();
}

function scrollToBottom(instant = false) {
  const s = $("messages-scroll");
  s.scrollTo({ top: s.scrollHeight, behavior: instant ? "auto" : "smooth" });
  state.newWhileScrolled = 0;
  updateScrollFab();
}

function updateScrollFab() {
  const s = $("messages-scroll");
  const dist = s.scrollHeight - s.scrollTop - s.clientHeight;
  $("scroll-bottom-fab").classList.toggle("hidden", dist < 180);
  const badge = $("fab-unread-badge");
  badge.textContent = String(state.newWhileScrolled);
  badge.classList.toggle("hidden", state.newWhileScrolled === 0);
}

function jumpToMessage(msgId) {
  const el = document.querySelector(`.msg-row[data-msg-id="${CSS.escape(msgId)}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("is-highlighted");
  void el.offsetWidth;
  el.classList.add("is-highlighted");
}

// ---------------- COMPOSER & SENDING ---------------- #
function autoGrowComposer() {
  const inp = $("composer-input");
  const list = $("messages-scroll");
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  inp.style.height = "auto";
  inp.style.height = inp.scrollHeight + "px";
  if (pinned) list.scrollTop = list.scrollHeight;
}

function updateSendOrMicIcon() {
  const hasText = $("composer-input").value.trim().length > 0 || state.editingMsg;
  const btn = $("send-or-mic-btn");
  btn.classList.toggle("mic-mode", !hasText);
  $("mic-icon").classList.toggle("hidden", hasText);
  $("send-icon").classList.toggle("hidden", !hasText);
  btn.title = hasText ? "Отправить" : "Записать голосовое сообщение";
}

function setReplyTo(msg) {
  state.editingMsg = null;
  state.replyTo = msg;
  updateComposerContext();
  $("composer-input").focus();
}

function setEditing(msg) {
  state.replyTo = null;
  state.editingMsg = msg;
  $("composer-input").value = msg.content;
  autoGrowComposer();
  updateSendOrMicIcon();
  updateComposerContext();
  $("composer-input").focus();
}

function updateComposerContext() {
  const bar = $("composer-context");
  if (state.editingMsg) {
    bar.classList.add("visible");
    $("composer-context-title").textContent = "Редактирование сообщения";
    $("composer-context-text").textContent = state.editingMsg.content;
  } else if (state.replyTo) {
    bar.classList.add("visible");
    $("composer-context-title").textContent = `Ответ для ${state.replyTo.sender?.display_name || "пользователя"}`;
    $("composer-context-text").textContent = state.replyTo.content || "Вложение";
  } else {
    bar.classList.remove("visible");
  }
}

let typingThrottle = 0;
function notifyTyping() {
  const now = Date.now();
  if (!state.activeChatId || now - typingThrottle < 2200) return;
  typingThrottle = now;
  apiFetch(`/api/chats/${state.activeChatId}/typing`, {
    method: "POST",
    body: JSON.stringify({ is_typing: true }),
  }).catch(() => {});
}

async function sendCurrentMessage() {
  const chat = getActiveChat();
  if (!chat) return;
  const text = $("composer-input").value.trim();
  if (!text) return;

  if (state.editingMsg) {
    const mid = state.editingMsg.id;
    state.editingMsg = null;
    $("composer-input").value = "";
    autoGrowComposer();
    updateSendOrMicIcon();
    updateComposerContext();
    await apiFetch(`/api/messages/${mid}`, {
      method: "PATCH",
      body: JSON.stringify({ content: text }),
    });
    soundEngine.playPop();
    return;
  }

  const replyId = state.replyTo?.id || null;
  state.replyTo = null;
  $("composer-input").value = "";
  autoGrowComposer();
  updateSendOrMicIcon();
  updateComposerContext();
  soundEngine.playSend();

  const owner=state.me.id;
  if(remembered("undo",false) && !await cancelWindow(text,chat)) return;
  if(owner!==state.me?.id)return;
  const res = await sendText(state.me.id, chat.id, { msg_type: "text", content: text, reply_to_id: replyId }, showToast);
  if (!res || state.activeChatId !== chat.id) return;
  if (!state.messages.some((m) => m.id === res.message.id)) {
    state.messages.push(res.message);
    renderMessages({ animateLastId: res.message.id });
    scrollToBottom();
  }
}

async function sendSticker(stickerId) {
  const chat = getActiveChat();
  if (!chat) return;
  $("emoji-popover").classList.add("hidden");
  soundEngine.playSend();
  const res = await apiFetch(`/api/chats/${chat.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ msg_type: "sticker", sticker_id: stickerId, reply_to_id: state.replyTo?.id || null }),
  });
  state.replyTo = null;
  updateComposerContext();
  if (!state.messages.some((m) => m.id === res.message.id)) {
    state.messages.push(res.message);
    renderMessages({ animateLastId: res.message.id });
    scrollToBottom();
  }
}

async function handleFileUpload(file) {
  const chat = getActiveChat();
  if (!chat || !file) return;
  let caption = "";
  if (/^image\//.test(file.type)) {
    caption = await askCaption(file);
    if (caption === null) return;
  }
  const form = new FormData();
  form.append("file", await shrinkImage(file));
  showToast("Загрузка файла...");
  const uploaded = await apiFetch("/api/upload", { method: "POST", body: form });
  soundEngine.playSend();
  const res = await apiFetch(`/api/chats/${chat.id}/messages`, {
    method: "POST",
    body: JSON.stringify({
      msg_type: uploaded.kind === "image" ? "image" : "file",
      media_url: uploaded.url,
      media_name: uploaded.name,
      media_size: uploaded.size,
      content: caption,
    }),
  });
  if (state.activeChatId === chat.id && !state.messages.some((m) => m.id === res.message.id)) {
    state.messages.push(res.message);
    renderMessages({ animateLastId: res.message.id });
    scrollToBottom();
  }
}

// ---------------- VOICE RECORDING & PLAYBACK ---------------- #
let voicePending=false;
async function startVoiceRecording() {
  if(voicePending||state.voiceRec)return;
  voicePending=true;
  try{await recordVoice()}finally{voicePending=false}
}
async function recordVoice() {
  const chat = getActiveChat();
  if (!chat) return;

  $("composer-row").classList.add("hidden");
  $("voice-record-bar").classList.remove("hidden");

  const barsWrap = $("voice-live-bars");
  barsWrap.innerHTML = Array.from({ length: 28 }, () => `<div class="voice-live-bar" style="height:5px"></div>`).join("");
  const barEls = Array.from(barsWrap.children);

  let stream = null;
  let recorder = null;
  const chunks = [];
  const waveform = [];
  let startedAt;

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.start();startedAt=Date.now();
  } catch {
    stream?.getTracks().forEach(t=>t.stop());
    $("voice-record-bar").classList.add("hidden");
    $("composer-row").classList.remove("hidden");
    showToast("Нет доступа к микрофону");
    return;
  }

  let context,analyser,samples;
  try {
    context=new AudioContext();
    analyser=context.createAnalyser();
    analyser.fftSize=512;
    samples=new Uint8Array(512);
    context.createMediaStreamSource(stream).connect(analyser);
  }catch{analyser=null}
  const timer = setInterval(() => {
    const sec = (Date.now() - startedAt) / 1000;
    $("voice-timer").textContent = formatDuration(sec);
    let amp=0.15;
    if(analyser){
      analyser.getByteTimeDomainData(samples);
      amp=Math.min(1,Math.max(...samples.map(v=>Math.abs(v-128)))/48);
    }
    waveform.push(Number(amp.toFixed(2)));
    barEls.forEach((b, i) => {
      const h = i === barEls.length - 1 ? amp : Number(b.dataset.amp || 0.2);
      b.dataset.amp = i < barEls.length - 1 ? (barEls[i + 1].dataset.amp || 0.2) : amp;
      b.style.height = `${Math.max(4, Math.round(h * 24))}px`;
    });
  }, 110);

  state.voiceRec = { stream, recorder, chunks, waveform, startedAt, timer,chat,context };
}

async function finishVoiceRecording(send) {
  const rec = state.voiceRec;
  if (!rec) return;
  state.voiceRec = null;
  clearInterval(rec.timer);
  rec.context?.close().catch(()=>{});
  $("voice-record-bar").classList.add("hidden");
  $("composer-row").classList.remove("hidden");

  const duration = Math.max(1, (Date.now() - rec.startedAt) / 1000);
  let mediaUrl = "";

  if (rec.recorder && rec.recorder.state !== "inactive") {
    await new Promise((resolve) => {
      rec.recorder.onstop = resolve;
      rec.recorder.stop();
    });
  }
  if (rec.stream) rec.stream.getTracks().forEach((t) => t.stop());

  if (!send || !rec.chunks.length) return;
  const chat = rec.chat;
  const mime=rec.recorder.mimeType||rec.chunks[0].type;
  const blob=new Blob(rec.chunks,{type:mime});
  const url=URL.createObjectURL(blob);
  const page=sheet("Голосовое для «"+chat.title+"»",'<audio controls style="width:100%" src="'+url+'"></audio><button class="more-btn">Отправить</button>');
  const box=page.closest(".more-sheet");
  const cleanup=new MutationObserver(()=>{if(!box.isConnected){URL.revokeObjectURL(url);cleanup.disconnect()}});
  cleanup.observe(document.body,{childList:true});
  page.querySelector("button").onclick=async e=>{
  const button=e.currentTarget;
  button.disabled=true;
  try {
  const form=new FormData();
  form.append("file",blob,"voice_"+Date.now()+(mime.includes("mp4")?".m4a":mime.includes("ogg")?".ogg":".webm"));
  mediaUrl=(await apiFetch("/api/upload",{method:"POST",body:form})).url;
  if(!box.isConnected)return;

  // Normalize waveform to 22 bars
  const raw = rec.waveform.length ? rec.waveform : [0.3, 0.6, 0.8, 0.5, 0.7, 0.4, 0.9, 0.5];
  const sampled = Array.from({ length: 22 }, (_, i) => raw[Math.floor((i / 22) * raw.length)] || 0.4);

  soundEngine.playSend();
  const res = await apiFetch(`/api/chats/${chat.id}/messages`, {
    method: "POST",
    body: JSON.stringify({
      msg_type: "voice",
      duration: Number(duration.toFixed(1)),
      waveform: sampled,
      media_url: mediaUrl,
      media_name: "Голосовое сообщение",
    }),
  });
  box.remove();
  if (state.activeChatId===chat.id && !state.messages.some((m) => m.id === res.message.id)) {
    state.messages.push(res.message);
    renderMessages({ animateLastId: res.message.id });
    scrollToBottom();
  }
  }finally{button.disabled=false}
  };
}

function togglePlayVoice(msgId) {
  const msg = state.messages.find((m) => m.id === msgId);
  if (!msg) return;

  if (state.playingMsgId === msgId) {
    if (state.playingAudio) {
      state.playingAudio.pause();
      state.playingAudio = null;
    }
    clearInterval(state._simVoiceTimer);
    state.playingMsgId = null;
    renderMessages();
    return;
  }

  if (state.playingAudio) {
    state.playingAudio.pause();
    state.playingAudio = null;
  }
  clearInterval(state._simVoiceTimer);

  state.playingMsgId = msgId;
  renderMessages();

  const playerEl = document.querySelector(`.voice-player[data-voice-id="${CSS.escape(msgId)}"]`);
  const bars = playerEl ? Array.from(playerEl.querySelectorAll(".voice-bar")) : [];

  if (msg.media_url) {
    const audio = new Audio(msg.media_url);
    audio.playbackRate = state.voiceSpeed;
    state.playingAudio = audio;
    audio.ontimeupdate = () => {
      const ratio = audio.duration ? audio.currentTime / audio.duration : 0;
      const lit = Math.floor(ratio * bars.length);
      bars.forEach((b, i) => b.classList.toggle("played", i <= lit));
    };
    audio.onended = () => {
      state.playingMsgId = null;
      state.playingAudio = null;
      renderMessages();
    };
    audio.play().catch(() => {});
  } else {
    // Visual playback when recorded without real mic
    const totalMs = Math.max(1000, (msg.duration || 2) * 1000 / state.voiceSpeed);
    const start = Date.now();
    state._simVoiceTimer = setInterval(() => {
      const ratio = Math.min(1, (Date.now() - start) / totalMs);
      const lit = Math.floor(ratio * bars.length);
      bars.forEach((b, i) => b.classList.toggle("played", i <= lit));
      if (ratio >= 1) {
        clearInterval(state._simVoiceTimer);
        state.playingMsgId = null;
        renderMessages();
      }
    }, 60);
  }
}

// ---------------- REACTIONS & CONTEXT MENUS ---------------- #
async function toggleReaction(msgId, emoji, originEl = null) {
  spawnReactionParticles(originEl, emoji);
  soundEngine.playPop();
  const res = await apiFetch(`/api/messages/${msgId}/react`, {
    method: "POST",
    body: JSON.stringify({ emoji }),
  });
  const idx = state.messages.findIndex((m) => m.id === msgId);
  if (idx !== -1) {
    state.messages[idx] = res.message;
    renderMessages();
    const pill = document.querySelector(`[data-react-msg="${CSS.escape(msgId)}"][data-react-emoji="${CSS.escape(emoji)}"]`);
    if (pill) pill.classList.add("anim-pop");
  }
}

function closeContextMenu() {
  const menu = $("context-menu");
  menu.classList.add("hidden");
  menu.classList.remove("open");
}

function positionMenu(menu, x, y) {
  menu.classList.remove("hidden");
  menu.classList.add("open");
  const w = menu.offsetWidth || 220;
  const h = menu.offsetHeight || 280;
  const left = Math.min(x, window.innerWidth - w - 12);
  const top = Math.min(y,(window.visualViewport?.height || innerHeight)+(window.visualViewport?.offsetTop||0)-h-12);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

function openMessageContextMenu(x, y, msgId) {
  const msg = state.messages.find((m) => m.id === msgId);
  const chat = getActiveChat();
  if (!msg || !chat) return;
  const isMine = msg.sender_id === state.me.id;
  const canDelete = isMine || ["owner", "admin"].includes(chat.my_role);

  const menu = $("context-menu");
  menu.innerHTML = `
    <div class="context-quick-reacts">
      ${QUICK_REACTIONS.map((em) => `<button class="quick-react-btn" data-qreact="${em}">${em}</button>`).join("")}
    </div>
    <button class="context-item" data-act="reply"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5M4 9h9a7 7 0 0 1 7 7v4"/></svg>Ответить</button>
    ${isMine && msg.msg_type === "text" ? `<button class="context-item" data-act="edit"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3l5 5L8 21H3v-5z"/></svg>Редактировать</button>` : ""}
    ${messageItems(msg)}
    ${isMine && chat.type === "group" ? `<button class="context-item" data-act="readers">Кто прочитал</button>` : ""}
    <button class="context-item" data-act="pin"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5M5 17h14l-3-5V4H8v8z"/></svg>${chat.pinned_message?.id === msg.id ? "Открепить" : "Закрепить"}</button>
    <button class="context-item" data-act="forward"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14l5-5-5-5M20 9h-9a7 7 0 0 0-7 7v4"/></svg>Переслать</button>
    ${msg.content ? `<button class="context-item" data-act="copy"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 9h11v11H9zM5 15H4V4h11v1"/></svg>Копировать текст</button>` : ""}
    <button class="context-item" data-act="select"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>Выбрать</button>
    <button class="context-item danger" data-act="hide">Удалить у себя</button>
    ${canDelete ? `<button class="context-item danger" data-act="delete"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14"/></svg>Удалить у всех</button>` : ""}
  `;
  positionMenu(menu, x, y);

  menu.querySelectorAll("[data-qreact]").forEach((b) => {
    b.addEventListener("click", () => {
      closeContextMenu();
      toggleReaction(msgId, b.dataset.qreact, b);
    });
  });

  menu.querySelectorAll("[data-act]").forEach((b) => {
    b.addEventListener("click", async () => {
      const act = b.dataset.act;
      closeContextMenu();
      if (act.startsWith("x-")) await messageAction(act, msg, showToast);
      else if (act === "readers") await readersAction(msg, showToast);
      else if (act === "hide") {
        await apiFetch(`/api/messages/${msg.id}/hide`, { method: "POST" });
        state.messages = state.messages.filter((m) => m.id !== msg.id);
        renderMessages();
        await loadChats();
      }
      else if (act === "reply") setReplyTo(msg);
      else if (act === "edit") setEditing(msg);
      else if (act === "copy") {
        await navigator.clipboard?.writeText(msg.content);
        showToast("Скопировано в буфер обмена");
      } else if (act === "pin") {
        const nextPin = chat.pinned_message?.id === msg.id ? null : msg.id;
        await apiFetch(`/api/chats/${chat.id}/pin`, { method: "POST", body: JSON.stringify({ message_id: nextPin }) });
      } else if (act === "forward") {
        openForwardModal([msg]);
      } else if (act === "select") {
        enterSelectionMode(msg.id);
      } else if (act === "delete") {
        await apiFetch(`/api/messages/${msg.id}`, { method: "DELETE" });
      }
    });
  });
}

function openChatContextMenu(x, y, chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return;
  const menu = $("context-menu");
  menu.innerHTML = `
    <button class="context-item" data-cact="preview">Предпросмотр</button>
    <button class="context-item" data-cact="archive">${chat.is_archived?"Вернуть из архива":"В архив"}</button>
    <button class="context-item" data-cact="pin"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5M5 17h14l-3-5V4H8v8z"/></svg>${chat.is_pinned ? "Открепить" : "Закрепить"}</button>
    <button class="context-item" data-cact="mute">${chat.is_muted ? '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 21h4"/></svg>Включить звук' : '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 21h4"/></svg>Без звука'}</button>
    ${chat.is_pinned ? '<button class="context-item" data-cact="order">Порядок закреплённых</button>' : ""}
    <button class="context-item" data-cact="sound">Звук этого чата</button>
    <button class="context-item" data-cact="read"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>Пометить прочитанным</button>
    ${chat.type !== "saved" ? `<button class="context-item danger" data-cact="delete"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14"/></svg>Удалить чат</button>` : ""}
  `;
  positionMenu(menu, x, y);

  menu.querySelectorAll("[data-cact]").forEach((b) => {
    b.addEventListener("click", async () => {
      const act = b.dataset.cact;
      closeContextMenu();
      if (act === "preview") {
        if(!await unlock(chatId))return;
        const page=sheet(chat.title,"Загрузка…");
        const data=await apiFetch("/api/chats/"+chatId+"/messages");
        page.textContent="";
        for(const m of data.messages.slice(-8)){
          const p=document.createElement("p");
          p.textContent=(m.sender?.display_name||"")+" · "+(m.content||m.media_name||"Вложение");
          page.append(p);
        }
        if(!page.childElementCount)page.textContent="Пока пусто";
      } else if(act==="archive"){
        await apiFetch("/api/chats/"+chatId+"/preferences",{method:"PATCH",body:JSON.stringify({is_archived:!chat.is_archived})});
        await loadChats();
      } else if (act === "pin") {
        await apiFetch(`/api/chats/${chatId}/preferences`, { method: "PATCH", body: JSON.stringify({ is_pinned: !chat.is_pinned }) });
        await loadChats();
      } else if (act === "mute") {
        await apiFetch(`/api/chats/${chatId}/preferences`, { method: "PATCH", body: JSON.stringify({ is_muted: !chat.is_muted }) });
        await loadChats();
      } else if (act === "order") {
        orderSheet(state.chats, () => { sortChats(); renderChatList(); });
      } else if (act === "sound") {
        soundSheet(chat.id, chat.title);
      } else if (act === "read") {
        await apiFetch(`/api/chats/${chatId}/read`, { method: "POST" });
        chat.unread_count = 0;
        renderChatList();
      } else if (act === "delete") {
        if(!confirm("Удалить чат «"+chat.title+"»?"))return;
        await apiFetch(`/api/chats/${chatId}`, { method: "DELETE" });
        localStorage.removeItem(localKey("cache."+chatId));
        if (state.activeChatId === chatId) {
          state.activeChatId = null;
          $("active-chat-view").classList.add("hidden");
          $("empty-stage").classList.remove("hidden");
        }
        await loadChats();
      }
    });
  });
}

// ---------------- MULTI-SELECT ---------------- #
function enterSelectionMode(firstMsgId) {
  state.selectionMode = true;
  state.selectedMsgIds.clear();
  if (firstMsgId) state.selectedMsgIds.add(firstMsgId);
  updateSelectionBar();
  renderMessages();
}

function exitSelectionMode() {
  state.selectionMode = false;
  state.selectedMsgIds.clear();
  $("selection-bar").classList.add("hidden");
  renderMessages();
}

function toggleSelectMessage(msgId) {
  if (state.selectedMsgIds.has(msgId)) state.selectedMsgIds.delete(msgId);
  else state.selectedMsgIds.add(msgId);
  if (state.selectedMsgIds.size === 0) exitSelectionMode();
  else {
    updateSelectionBar();
    renderMessages();
  }
}

function updateSelectionBar() {
  $("selection-bar").classList.toggle("hidden", !state.selectionMode);
  $("selection-count").textContent = `Выбрано: ${state.selectedMsgIds.size}`;
}

// ---------------- RIGHT INFO PANEL ---------------- #
function toggleInfoPanel(force) {
  state.infoOpen = typeof force === "boolean" ? force : !state.infoOpen;
  $("info-panel").classList.toggle("closed", !state.infoOpen);
  $("chat-info-toggle").classList.toggle("active", state.infoOpen);
  if (state.infoOpen) renderInfoPanel();
}

function renderInfoPanel() {
  const chat = getActiveChat();
  if (!chat) return;
  const body = $("info-panel-body");

  const mediaImgs = state.messages.filter((m) => m.msg_type === "image");
  const files = state.messages.filter((m) => m.msg_type === "file");
  const voices = state.messages.filter((m) => m.msg_type === "voice");

  let tabContent = "";
  if (state.infoTab === "media") {
    tabContent = mediaImgs.length
      ? `<div class="media-grid">${mediaImgs.map((m) => `<div class="media-thumb" data-open-img="${esc(m.media_url)}"><img src="${esc(m.media_url)}" alt="" /></div>`).join("")}</div>`
      : `<div style="color:var(--text-muted);font-size:13px;text-align:center;padding:18px;">Нет фотографий</div>`;
  } else if (state.infoTab === "files") {
    tabContent = files.length
      ? files.map((m) => `<a class="drawer-item" href="${esc(m.media_url)}" download="${esc(m.media_name)}">📄 <span style="overflow:hidden;text-overflow:ellipsis;">${esc(m.media_name)}</span></a>`).join("")
      : `<div style="color:var(--text-muted);font-size:13px;text-align:center;padding:18px;">Нет файлов</div>`;
  } else if (state.infoTab === "voice") {
    tabContent = voices.length
      ? voices.map((m) => `<div class="drawer-item">🎙️ <span>Голосовое (${formatDuration(m.duration)}) • ${formatTime(m.created_at)}</span></div>`).join("")
      : `<div style="color:var(--text-muted);font-size:13px;text-align:center;padding:18px;">Нет голосовых</div>`;
  } else if (state.infoTab === "members") {
    tabContent = (chat.members || [])
      .map(
        (m) => `
        <div class="chat-item" style="cursor:default;">
          ${renderAvatarHtml(m, "sm")}
          <div class="chat-meta">
            <div class="chat-top-row"><span class="chat-title">${esc(m.display_name)}</span></div>
            <div class="chat-bottom-row"><span class="chat-preview">@${esc(m.username)} • ${m.online ? "в сети" : "не в сети"}</span></div>
          </div>
        </div>
      `
      )
      .join("");
    if (chat.type === "group") {
      tabContent += `<button id="add-member-btn" class="btn-secondary" style="margin-top:8px;">+ Добавить участника</button>`;
    }
  }

  body.innerHTML = `
    <div class="info-profile">
      ${renderAvatarHtml(chat, "lg")}
      <div class="info-name">${esc(chat.title)}</div>
      <div class="info-sub">${chat.username ? "@" + esc(chat.username) : (chat.type === "group" ? `${chat.member_count} участников` : "личный чат")}</div>
    </div>
    <div class="info-rows">
      ${chat.description ? `<div><div class="info-row-label">Описание</div><div class="info-row-val">${esc(chat.description)}</div></div>` : ""}
      <div class="toggle-row">
        <span style="font-size:14px;">Уведомления</span>
        <button id="info-mute-switch" class="switch ${chat.is_muted ? "" : "on"}"></button>
      </div>
    </div>
    <div class="info-tabs">
      <button class="info-tab ${state.infoTab === "media" ? "active" : ""}" data-itab="media">Медиа</button>
      <button class="info-tab ${state.infoTab === "files" ? "active" : ""}" data-itab="files">Файлы</button>
      <button class="info-tab ${state.infoTab === "voice" ? "active" : ""}" data-itab="voice">Голос</button>
      ${chat.type === "group" ? `<button class="info-tab ${state.infoTab === "members" ? "active" : ""}" data-itab="members">Люди</button>` : ""}
    </div>
    <div class="info-tab-body">${tabContent}</div>
  `;

  chatTools(chat,body);
  body.querySelector("#info-mute-switch")?.addEventListener("click", async () => {
    await apiFetch(`/api/chats/${chat.id}/preferences`, {
      method: "PATCH",
      body: JSON.stringify({ is_muted: !chat.is_muted }),
    });
    await loadChats();
    renderInfoPanel();
  });

  body.querySelectorAll("[data-itab]").forEach((t) => {
    t.addEventListener("click", () => {
      state.infoTab = t.dataset.itab;
      renderInfoPanel();
    });
  });

  body.querySelectorAll("[data-open-img]").forEach((t) => {
    t.addEventListener("click", () => {
      $("lightbox-img").src = t.dataset.openImg;
      $("lightbox").classList.remove("hidden");
    });
  });

  body.querySelector("#add-member-btn")?.addEventListener("click", () => openAddMemberModal(chat));
}

// ---------------- DRAWER & MODALS ---------------- #
function renderDrawerHeader() {
  if (!state.me) return;
  $("drawer-header").innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;">
      ${renderAvatarHtml(state.me)}
      <div style="min-width:0;">
        <div style="font-weight:750;font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(state.me.display_name)}</div>
        <div style="font-size:12.5px;color:var(--text-secondary);">@${esc(state.me.username)}</div>
      </div>
    </div>
  `;
}

function openDrawer() {
  renderDrawerHeader();
  $("drawer-backdrop").classList.add("open");
  $("nav-drawer").classList.add("open");
}

function closeDrawer() {
  $("drawer-backdrop").classList.remove("open");
  $("nav-drawer").classList.remove("open");
}

function openModal(html) {
  $("modal-card").innerHTML = html;
  $("modal-backdrop").classList.remove("hidden");
  $("modal-backdrop").classList.add("open");
}

function closeModal() {
  $("modal-backdrop").classList.add("hidden");
  $("modal-backdrop").classList.remove("open");
}

function openSettingsModal() {
  const p = state.prefs;
  openModal(`
    <div class="modal-header">
      <span class="modal-title">Настройки Мур</span>
      <button id="m-close" class="icon-btn">✕</button>
    </div>
    <div class="modal-body">
      <div class="field-group">
        <label>Ваше имя</label>
        <input id="set-name" class="field-input" value="${esc(state.me.display_name)}" />
      </div>
      <div class="field-group">
        <label>@username</label>
        <input id="set-username" class="field-input" value="${esc(state.me.username)}" />
      </div>
      <div class="field-group">
        <label>О себе</label>
        <input id="set-bio" class="field-input" value="${esc(state.me.bio)}" maxlength="160" />
      </div>
      <div>
        <div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">Тема оформления</div>
        <div class="theme-grid">
          <button class="theme-chip ${p.theme === "dark" ? "active" : ""}" data-set-theme="dark"><span class="theme-swatch" style="background:#161b26"></span>Тёмная</button>
          <button class="theme-chip ${p.theme === "light" ? "active" : ""}" data-set-theme="light"><span class="theme-swatch" style="background:#eef2fb"></span>Светлая</button>
        </div>
      </div>
      <div>
        <div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">Обои чата</div>
        <div class="theme-grid">
          <button class="theme-chip ${p.wallpaper === "paws" ? "active" : ""}" data-set-wall="paws">Лапки</button>
          <button class="theme-chip ${p.wallpaper === "aurora" ? "active" : ""}" data-set-wall="aurora">Сияние</button>
          <button class="theme-chip ${p.wallpaper === "stars" ? "active" : ""}" data-set-wall="stars">Звёзды</button>
          <button class="theme-chip ${p.wallpaper === "minimal" ? "active" : ""}" data-set-wall="minimal">Узор</button>
        </div>
      </div>
      <div class="toggle-row">
        <span>Плавные анимации</span>
        <button id="set-anim-sw" class="switch ${p.animations ? "on" : ""}"></button>
      </div>
      <div class="toggle-row">
        <span>Звуки сообщений</span>
        <button id="set-snd-sw" class="switch ${p.sounds ? "on" : ""}"></button>
      </div>
    </div>
    <div class="modal-footer">
      <button id="m-cancel" class="pill-btn">Закрыть</button>
      <button id="m-save" class="pill-btn primary">Сохранить профиль</button>
    </div>
  `);

  $("m-close").onclick = closeModal;
  $("m-cancel").onclick = closeModal;
  storageTools($("modal-card").querySelector(".modal-body"));
  profileSettings($("modal-card").querySelector(".modal-body"), state.me, (u) => { state.me = u; renderDrawerHeader(); }, showToast);

  document.querySelectorAll("[data-set-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.prefs.theme = btn.dataset.setTheme;
      savePrefs(state.prefs);
      applyPrefs();
      openSettingsModal();
    });
  });

  document.querySelectorAll("[data-set-wall]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.prefs.wallpaper = btn.dataset.setWall;
      savePrefs(state.prefs);
      applyPrefs();
      openSettingsModal();
    });
  });

  $("set-anim-sw").onclick = () => {
    state.prefs.animations = !state.prefs.animations;
    savePrefs(state.prefs);
    applyPrefs();
    $("set-anim-sw").classList.toggle("on", state.prefs.animations);
  };

  $("set-snd-sw").onclick = () => {
    state.prefs.sounds = !state.prefs.sounds;
    savePrefs(state.prefs);
    applyPrefs();
    $("set-snd-sw").classList.toggle("on", state.prefs.sounds);
  };

  $("m-save").onclick = async () => {
    try {
      const res = await apiFetch("/api/me", {
        method: "PATCH",
        body: JSON.stringify({
          display_name: $("set-name").value.trim(),
          username: $("set-username").value.trim(),
          bio: $("set-bio").value.trim(),
        }),
      });
      state.me = res.user;
      renderDrawerHeader();
      closeModal();
      showToast("Профиль обновлён ✨");
    } catch (err) {
      showToast(err.message);
    }
  };
}

function openInviteModal() {
  if (!state.me) return;
  const link = `${window.location.origin}/?invite=${encodeURIComponent(state.me.username)}`;
  openModal(`
    <div class="modal-header">
      <span class="modal-title">Пригласить друга онлайн</span>
      <button id="m-close" class="icon-btn">✕</button>
    </div>
    <div class="modal-body">
      <p style="font-size:13.5px;color:var(--text-secondary);line-height:1.5;">
        Отправь эту ссылку другу — как только он перейдёт и войдёт (можно даже гостем в 1 клик), у вас сразу откроется личный онлайн-чат.
      </p>
      <div class="field-group" style="margin-bottom:0;">
        <label>Твоя ссылка-приглашение</label>
        <input id="invite-link-input" class="field-input" value="${esc(link)}" readonly />
      </div>
      <div style="font-size:12.5px;color:var(--text-muted);">
        Или друг может найти тебя по логину: <strong style="color:var(--text-primary);">@${esc(state.me.username)}</strong>
      </div>
    </div>
    <div class="modal-footer">
      <button id="m-cancel" class="pill-btn">Закрыть</button>
      <button id="copy-invite-btn" class="pill-btn primary">Скопировать ссылку</button>
    </div>
  `);
  $("m-close").onclick = closeModal;
  $("m-cancel").onclick = closeModal;
  $("invite-link-input").onclick = () => $("invite-link-input").select();
  $("copy-invite-btn").onclick = async () => {
    try {
      await navigator.clipboard.writeText(link);
      showToast("Ссылка скопирована! Отправь другу 🐾");
    } catch {
      $("invite-link-input").select();
      document.execCommand("copy");
      showToast("Ссылка скопирована!");
    }
  };
}

async function openNewChatModal(mode = "direct") {
  const res = await apiFetch("/api/users/search");
  const users = res.users || [];
  let searchNo = 0;
  const selected = new Set();
  let filterText = "";

  const renderModal = (m) => {
    const isDirect = m === "direct";
    const visibleUsers = users.filter(
      (u) =>
        !filterText ||
        u.display_name.toLowerCase().includes(filterText) ||
        u.username.toLowerCase().includes(filterText)
    );
    openModal(`
      <div class="modal-header">
        <span class="modal-title">${isDirect ? "Новый диалог" : m === "group" ? "Новая группа" : "Новый канал"}</span>
        <button id="m-close" class="icon-btn">✕</button>
      </div>
      <div class="modal-body">
        <div class="auth-tabs" style="margin-bottom:4px;">
          <button class="auth-tab ${m === "direct" ? "active" : ""}" data-nc-mode="direct">Личный</button>
          <button class="auth-tab ${m === "group" ? "active" : ""}" data-nc-mode="group">Группа</button>
          <button class="auth-tab ${m === "channel" ? "active" : ""}" data-nc-mode="channel">Канал</button>
        </div>
        ${!isDirect ? `
          <div class="field-group" style="margin-bottom:0;">
            <label>Название</label>
            <input id="nc-title" class="field-input" placeholder="${m === "group" ? "Например, Котики и код" : "Например, Блог Мура"}" />
          </div>
          <div class="field-group" style="margin-bottom:0;">
            <label>Описание</label>
            <input id="nc-desc" class="field-input" placeholder="О чём этот чат..." />
          </div>
        ` : ""}
        ${m !== "channel" ? `
          <input id="nc-filter" class="field-input" style="padding:8px 12px;font-size:13px;" placeholder="Поиск по имени или @username..." value="${esc(filterText)}" />
          <div style="font-size:12px;font-weight:600;color:var(--text-secondary);">
            ${isDirect ? "Пользователи и боты:" : "Выберите участников:"}
          </div>
          <div id="nc-user-list" style="max-height:220px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;">
            ${visibleUsers.map((u) => `
              <div class="chat-item" data-pick-user="${esc(u.id)}">
                ${renderAvatarHtml(u, "sm")}
                <div class="chat-meta">
                  <div class="chat-title">${esc(u.display_name)}</div>
                  <div class="chat-preview">@${esc(u.username)} • ${u.is_bot ? "бот" : (u.online ? "<span style='color:var(--online)'>в сети</span>" : "не в сети")}</div>
                </div>
                ${!isDirect ? `<span class="nc-check" style="font-weight:700;color:var(--accent);">${selected.has(u.id) ? "✓" : ""}</span>` : ""}
              </div>
            `).join("") || `<div style="color:var(--text-muted);text-align:center;padding:12px;font-size:13px;">Никого не найдено</div>`}
          </div>
        ` : ""}
      </div>
      ${!isDirect ? `
        <div class="modal-footer">
          <button id="m-cancel" class="pill-btn">Отмена</button>
          <button id="nc-create" class="pill-btn primary">Создать</button>
        </div>
      ` : ""}
    `);

    $("m-close").onclick = closeModal;
    if ($("m-cancel")) $("m-cancel").onclick = closeModal;

    if ($("nc-filter")) {
      $("nc-filter").oninput = async (e) => {
        filterText = e.target.value.trim().toLowerCase().replace(/^@/, "");
        const no = ++searchNo;
        const found = await apiFetch(`/api/users/search?q=${encodeURIComponent(filterText)}`).catch(() => ({ users: [] }));
        if (no !== searchNo || !$("nc-filter")) return;
        found.users.filter((u) => !users.some((x) => x.id === u.id)).forEach((u) => users.push(u));
        renderModal(m);
        const f = $("nc-filter");
        f.focus();
        f.setSelectionRange(f.value.length, f.value.length);
      };
    }

    document.querySelectorAll("[data-nc-mode]").forEach((b) => {
      b.onclick = () => renderModal(b.dataset.ncMode);
    });

    document.querySelectorAll("[data-pick-user]").forEach((el) => {
      el.onclick = async () => {
        const uid = el.dataset.pickUser;
        if (isDirect) {
          const created = await apiFetch("/api/chats", {
            method: "POST",
            body: JSON.stringify({ type: "direct", peer_id: uid }),
          });
          closeModal();
          await loadChats();
          await openChat(created.chat.id);
        } else {
          if (selected.has(uid)) selected.delete(uid);
          else selected.add(uid);
          el.querySelector(".nc-check").textContent = selected.has(uid) ? "✓" : "";
        }
      };
    });

    if ($("nc-create")) {
      $("nc-create").onclick = async () => {
        try {
          const created = await apiFetch("/api/chats", {
            method: "POST",
            body: JSON.stringify({
              type: m,
              title: $("nc-title").value.trim(),
              description: $("nc-desc").value.trim(),
              member_ids: Array.from(selected),
            }),
          });
          closeModal();
          await loadChats();
          await openChat(created.chat.id);
        } catch (err) {
          showToast(err.message);
        }
      };
    }
  };

  renderModal(mode);
}

async function openAddMemberModal(chat) {
  const res = await apiFetch("/api/users/search");
  const existing = new Set((chat.members || []).map((m) => m.id));
  const candidates = (res.users || []).filter((u) => !existing.has(u.id));
  openModal(`
    <div class="modal-header">
      <span class="modal-title">Добавить участника</span>
      <button id="m-close" class="icon-btn">✕</button>
    </div>
    <div class="modal-body">
      ${candidates.length ? candidates.map((u) => `
        <div class="chat-item" data-add-u="${esc(u.id)}">
          ${renderAvatarHtml(u, "sm")}
          <div class="chat-meta">
            <div class="chat-title">${esc(u.display_name)}</div>
            <div class="chat-preview">@${esc(u.username)}</div>
          </div>
        </div>
      `).join("") : `<div style="color:var(--text-muted);text-align:center;">Все пользователи уже в группе</div>`}
    </div>
  `);
  $("m-close").onclick = closeModal;
  document.querySelectorAll("[data-add-u]").forEach((el) => {
    el.onclick = async () => {
      await apiFetch(`/api/chats/${chat.id}/members`, {
        method: "POST",
        body: JSON.stringify({ user_id: el.dataset.addU }),
      });
      closeModal();
      await loadChats();
      renderInfoPanel();
      showToast("Участник добавлен");
    };
  });
}

function openForwardModal(msgs) {
  openModal(`
    <div class="modal-header">
      <span class="modal-title">Переслать (${msgs.length})</span>
      <button id="m-close" class="icon-btn">✕</button>
    </div>
    <div class="modal-body">
      ${state.chats.map((c) => `
        <div class="chat-item" data-fwd-chat="${esc(c.id)}">
          ${renderAvatarHtml(c, "sm")}
          <div class="chat-meta">
            <div class="chat-title">${esc(c.title)}</div>
          </div>
        </div>
      `).join("")}
    </div>
  `);
  $("m-close").onclick = closeModal;
  document.querySelectorAll("[data-fwd-chat]").forEach((el) => {
    el.onclick = async () => {
      const targetId = el.dataset.fwdChat;
      for (const m of msgs) {
        await apiFetch(`/api/chats/${targetId}/messages`, {
          method: "POST",
          body: JSON.stringify({
            msg_type: m.msg_type === "system" ? "text" : m.msg_type,
            content: m.content,
            media_url: m.media_url,
            media_name: m.media_name,
            media_size: m.media_size,
            sticker_id: m.sticker_id,
            duration: m.duration,
            waveform: m.waveform,
            forwarded_from: m.sender?.display_name || "Пользователь",
          }),
        });
      }
      closeModal();
      exitSelectionMode();
      await openChat(targetId);
      showToast("Переслано 🐾");
    };
  });
}

// ---------------- EMOJI & STICKERS ---------------- #
function renderEmojiPopover() {
  const content = $("emoji-content");
  if (state.emojiTab === "emoji") {
    content.innerHTML = `<div class="emoji-grid">${EMOJI_LIST.map((e) => `<button class="emoji-btn" data-ins-emoji="${e}">${e}</button>`).join("")}</div>`;
    content.querySelectorAll("[data-ins-emoji]").forEach((b) => {
      b.onclick = () => {
        const inp = $("composer-input");
        inp.value += b.dataset.insEmoji;
        autoGrowComposer();
        updateSendOrMicIcon();
        inp.focus();
      };
    });
  } else {
    content.innerHTML = `<div class="sticker-grid">${MUR_STICKERS.map((s) => `<button class="sticker-card" data-send-sticker="${esc(s.id)}" title="${esc(s.label)}">${s.svg}</button>`).join("")}</div>`;
    content.querySelectorAll("[data-send-sticker]").forEach((b) => {
      b.onclick = () => sendSticker(b.dataset.sendSticker);
    });
  }
}

// ---------------- SEARCH ---------------- #
let searchTimer = null;
function clearGlobalSearch() {
  state.globalSearch = "";
  state.globalSearchUsers = [];
  state.globalSearchMessages = [];
  $("global-search-input").value = "";
  $("global-search-clear").classList.add("hidden");
  renderChatList();
}

function updateInChatSearch() {
  const q = $("chat-search-input").value.trim().toLowerCase();
  if (!q) {
    state.chatSearchMatches = [];
    state.chatSearchIndex = -1;
    $("chat-search-count").textContent = "0/0";
    return;
  }
  state.chatSearchMatches = state.messages.filter((m) => (m.content || "").toLowerCase().includes(q)).map((m) => m.id);
  state.chatSearchIndex = state.chatSearchMatches.length ? state.chatSearchMatches.length - 1 : -1;
  renderInChatSearchPos();
}

function renderInChatSearchPos() {
  const total = state.chatSearchMatches.length;
  const idx = state.chatSearchIndex;
  $("chat-search-count").textContent = total ? `${idx + 1}/${total}` : "0/0";
  if (total && idx >= 0) jumpToMessage(state.chatSearchMatches[idx]);
}

// ---------------- GLOBAL WIREUP ---------------- #
function wireEvents() {
  // Folder rail & mobile pills
  $("mobile-folder-tabs").insertAdjacentHTML("beforeend",'<button class="mobile-folder-pill" data-folder="archive">Архив</button>');
  const settings=document.querySelector('[data-drawer-action="settings"]');
  const historyLink=document.createElement("button");
  historyLink.className="drawer-item";historyLink.textContent="История звонков";
  historyLink.onclick=()=>{closeDrawer();historySheet()};
  settings.before(historyLink);
  gestures();
  document.querySelectorAll("[data-folder]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.folder = btn.dataset.folder;
      document.querySelectorAll("[data-folder]").forEach((b) => b.classList.toggle("active", b.dataset.folder === state.folder));
      renderChatList();
    });
  });

  // Theme toggle on rail
  $("rail-theme-btn").addEventListener("click", () => {
    const order = ["dark", "light"];
    state.prefs.theme = order[(order.indexOf(state.prefs.theme) + 1) % order.length];
    savePrefs(state.prefs);
    applyPrefs();
    showToast(`Тема: ${state.prefs.theme === "dark" ? "Тёмная" : state.prefs.theme === "light" ? "Светлая" : state.prefs.theme === "midnight" ? "Полночь" : "Персик"}`);
  });

  // Drawer
  $("rail-menu-btn").onclick = openDrawer;
  $("mobile-menu-btn").onclick = openDrawer;
  $("drawer-backdrop").onclick = closeDrawer;

  document.querySelectorAll("[data-drawer-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.drawerAction;
      closeDrawer();
      if (drawerAction(act, state.chats, showToast)) return;
      if (act === "invite") openInviteModal();
      else if (act === "saved") {
        const saved = state.chats.find((c) => c.type === "saved");
        if (saved) await openChat(saved.id);
      } else if (act === "new-group") openNewChatModal("group");
      else if (act === "new-channel") openNewChatModal("channel");
      else if (act === "new-direct") openNewChatModal("direct");
      else if (act === "settings") openSettingsModal();
      else if (act === "notify") enablePush().then(showToast).catch((err) => showToast(err.message));
      else if (act === "toggle-theme") $("rail-theme-btn").click();
      else if (act === "logout") {
        await disablePush().catch(() => {});
        await apiFetch("/api/auth/logout", { method: "POST" }).catch(() => {});
        if (state.stream) state.stream.disconnect();
        document.querySelectorAll(".undo-send").forEach(el=>el.click());
        clearSnapshots();recent=[];recentPhotos();
        $("messages-inner").replaceChildren();
        $("composer-input").value="";
        $("active-chat-view").classList.add("hidden");
        $("app-shell").classList.remove("mobile-chat-open");
        state.messages=[];
        localStorage.removeItem("mur.last");
        setToken("");
        state.me = null;
        state.chats = [];
        state.activeChatId = null;
        $("app-shell").classList.add("hidden");
        $("auth-screen").classList.remove("hidden");
      }
    });
  });

  // New chat & invite friend buttons
  $("invite-friend-btn").onclick = openInviteModal;
  $("new-chat-btn").onclick = () => openNewChatModal("direct");

  // Global search
  $("global-search-input").addEventListener("input", () => {
    const val = $("global-search-input").value;
    state.globalSearch = val;
    $("global-search-clear").classList.toggle("hidden", !val);
    clearTimeout(searchTimer);
    if (!val.trim()) {
      state.globalSearchUsers = [];
      state.globalSearchMessages = [];
      renderChatList();
      return;
    }
    renderChatList();
    searchTimer = setTimeout(async () => {
      const [uRes, mRes] = await Promise.all([
        apiFetch(`/api/users/search?q=${encodeURIComponent(val.trim())}`),
        apiFetch(`/api/search?q=${encodeURIComponent(val.trim())}`),
      ]);
      state.globalSearchUsers = uRes.users || [];
      state.globalSearchMessages = mRes.messages || [];
      renderChatList();
    }, 220);
  });
  $("global-search-clear").onclick = clearGlobalSearch;

  // Resizable sidebar
  let resizing = false;
  $("sidebar-resizer").addEventListener("mousedown", () => (resizing = true));
  window.addEventListener("mousemove", (e) => {
    if (!resizing) return;
    const width = Math.min(480, Math.max(260, e.clientX));
    $("sidebar").style.width = `${width}px`;
  });
  window.addEventListener("mouseup", () => (resizing = false));

  // Mobile back button
  $("mobile-back-btn").onclick = () => {
    savePosition();
    $("app-shell").classList.remove("mobile-chat-open");
    $("composer-input").blur();
    attachments(false);
    $("emoji-popover").classList.add("hidden");
  };

  // Header actions
  $("chat-header-left").onclick = () => toggleInfoPanel();
  $("chat-info-toggle").onclick = () => toggleInfoPanel();
  $("info-close-btn").onclick = () => toggleInfoPanel(false);
  $("chat-call-btn").onclick = () => startCall(getActiveChat()).catch((err) => showToast(err.message));
  $("chat-video-btn").onclick = () => startCall(getActiveChat(), true).catch((err) => showToast(err.message));
  initAccount({ getMe: () => state.me, toast: showToast });
  initPolish(() => state.me, getActiveChat, showToast);
  initPlus({ getChat: getActiveChat, getChats: () => state.chats, toast: showToast });
  initExtra({
    getChat: getActiveChat,
    reply: (id) => { const msg = state.messages.find((m) => m.id === id); if (msg) setReplyTo(msg); },
    toast: showToast,
  });

  // Pinned bar
  $("pinned-bar").onclick = (e) => {
    if (e.target.id === "unpin-bar-btn") return;
    const chat = getActiveChat();
    if (chat?.pinned_message) jumpToMessage(chat.pinned_message.id);
  };
  $("unpin-bar-btn").onclick = async (e) => {
    e.stopPropagation();
    const chat = getActiveChat();
    if (chat) await apiFetch(`/api/chats/${chat.id}/pin`, { method: "POST", body: JSON.stringify({ message_id: null }) });
  };

  // In-chat search
  $("chat-search-toggle").onclick = () => {
    const bar = $("chat-search-bar");
    bar.classList.toggle("hidden");
    if (!bar.classList.contains("hidden")) $("chat-search-input").focus();
  };
  $("chat-search-close").onclick = () => $("chat-search-bar").classList.add("hidden");
  $("chat-search-input").addEventListener("input", updateInChatSearch);
  $("chat-search-prev").onclick = () => {
    if (!state.chatSearchMatches.length) return;
    state.chatSearchIndex = (state.chatSearchIndex - 1 + state.chatSearchMatches.length) % state.chatSearchMatches.length;
    renderInChatSearchPos();
  };
  $("chat-search-next").onclick = () => {
    if (!state.chatSearchMatches.length) return;
    state.chatSearchIndex = (state.chatSearchIndex + 1) % state.chatSearchMatches.length;
    renderInChatSearchPos();
  };

  // Multi-selection actions
  $("selection-cancel-btn").onclick = exitSelectionMode;
  $("selection-forward-btn").onclick = () => {
    const msgs = state.messages.filter((m) => state.selectedMsgIds.has(m.id));
    if (msgs.length) openForwardModal(msgs);
  };
  $("selection-delete-btn").onclick = async () => {
    for (const mid of Array.from(state.selectedMsgIds)) {
      await apiFetch(`/api/messages/${mid}`, { method: "DELETE" }).catch(() => {});
    }
    exitSelectionMode();
  };

  // Scroll & FAB
  $("messages-scroll").addEventListener("scroll", updateScrollFab);
  $("messages-scroll").addEventListener("scroll",olderMessages);
  addEventListener("pagehide",savePosition);
  $("composer-input").addEventListener("input",()=>localStorage.removeItem(localKey("draft."+state.activeChatId)));
  $("scroll-bottom-fab").onclick = () => scrollToBottom();

  // Composer
  $("composer-input").addEventListener("input", () => {
    autoGrowComposer();
    updateSendOrMicIcon();
    notifyTyping();
  });

  $("composer-input").addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey && (!matchMedia("(pointer: coarse)").matches || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendCurrentMessage();
    } else if (e.key === "Escape" && (state.replyTo || state.editingMsg)) {
      state.replyTo = null;
      state.editingMsg = null;
      updateComposerContext();
    }
  });

  $("composer-context-close").onclick = () => {
    if (state.editingMsg) $("composer-input").value = "";
    state.replyTo = null;
    state.editingMsg = null;
    autoGrowComposer();
    updateSendOrMicIcon();
    updateComposerContext();
  };

  // Keep the software keyboard open when sending consecutive messages.
  $("send-or-mic-btn").addEventListener("mousedown", e => {
    if (document.activeElement === $("composer-input")) e.preventDefault();
  });
  $("send-or-mic-btn").onclick = () => {
    const hasText = $("composer-input").value.trim().length > 0 || state.editingMsg;
    if (hasText) sendCurrentMessage();
    else startVoiceRecording();
  };

  $("voice-cancel-btn").onclick = () => finishVoiceRecording(false);
  $("voice-send-btn").title="Прослушать запись";
  $("voice-send-btn").innerHTML='<svg viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>';
  $("voice-send-btn").onclick = () => finishVoiceRecording(true);
  const mic=$("send-or-mic-btn");
  let press;
  mic.addEventListener("touchstart",e=>{
    if(!mic.classList.contains("mic-mode"))return;
    e.preventDefault();
    press={y:e.touches[0].clientY,at:Date.now(),ready:startVoiceRecording()};
  },{passive:false});
  mic.addEventListener("touchmove",e=>{
    if(press&&press.y-e.touches[0].clientY>45&&!press.locked){press.locked=true;showToast("Запись закреплена")}
  });
  mic.addEventListener("touchend",async()=>{
    const p=press;press=null;
    if(p&&!p.locked&&Date.now()-p.at>350){await p.ready;finishVoiceRecording(true)}
  });
  mic.addEventListener("touchcancel",async()=>{const p=press;press=null;if(p){await p.ready;finishVoiceRecording(false)}});
  $("voice-cancel-btn").onclick=async()=>{if(press)await press.ready;finishVoiceRecording(false)};

  // File attach & drag-drop
  $("attach-panel").insertAdjacentHTML("afterbegin",'<div id="recent-photos"></div>');
  $("attach-panel").insertAdjacentHTML("beforeend",'<button id="geo-btn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22S4 14 4 9a8 8 0 0 1 16 0q0 5-8 13Z"/><circle cx="12" cy="9" r="3"/></svg>Геопозиция</button>');
  $("geo-btn").onclick=sharePosition;
  const clip = $("attach-btn");
  const panel = $("attach-panel");
  function attachments(open) {
    panel.hidden = !open;
    clip.setAttribute("aria-expanded", String(open));
    if (open) {
      $("emoji-popover").classList.add("hidden");
      if (document.activeElement === $("composer-input")) document.activeElement.blur();
      recentPhotos();
      panel.scrollTop = 0;
    }
  }
  clip.onclick = (event) => {
    attachments(panel.hidden);
    if (!panel.hidden && event.detail === 0) panel.querySelector("button").focus();
  };
  panel.addEventListener("click", e => {
    if (e.target.closest("button")) attachments(false);
  }, true);
  document.addEventListener("pointerdown", e => {
    if (!panel.hidden && !clip.contains(e.target) && !panel.contains(e.target)) attachments(false);
  }, true);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !panel.hidden) {
      attachments(false);
      clip.focus();
    }
  });
  document.addEventListener("focusin", e => {
    if (!panel.hidden && e.target !== clip && !panel.contains(e.target)) attachments(false);
  });
  $("media-btn").onclick = () => $("media-input").click();
  $("document-btn").onclick = () => $("file-input").click();
  for (const picker of [$("file-input"), $("media-input")]) picker.addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if(files.length && files.every(f=>f.type.startsWith("image/"))){
      if(files.length>10)return showToast("В альбоме до 10 фото");
      recent=[...files,...recent].slice(0,8);
      return choosePhotos(files);
    }
    const chatId = state.activeChatId;
    (async () => {
      for (const f of files) {
        if (state.activeChatId !== chatId) break;
        await handleFileUpload(f);
      }
    })().catch((err) => showToast(err.message));
  });

  $("composer-input").addEventListener("paste", (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
    if (!file) return;
    e.preventDefault();
    handleFileUpload(file).catch((err) => showToast(err.message));
  });

  $("chat-stage").addEventListener("dragover", (e) => e.preventDefault());
  $("chat-stage").addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.[0] && state.activeChatId) {
      handleFileUpload(e.dataTransfer.files[0]);
    }
  });

  // Emoji & Sticker popover
  $("emoji-toggle-btn").onclick = (e) => {
    e.stopPropagation();
    attachments(false);
    const pop = $("emoji-popover");
    const open = pop.classList.contains("hidden");
    if (open) {
      renderEmojiPopover();
      pop.classList.remove("hidden");
      pop.classList.add("open");
    } else {
      pop.classList.add("hidden");
    }
  };

  document.querySelectorAll("[data-emoji-tab]").forEach((t) => {
    t.onclick = () => {
      state.emojiTab = t.dataset.emojiTab;
      document.querySelectorAll("[data-emoji-tab]").forEach((x) => x.classList.toggle("active", x === t));
      renderEmojiPopover();
    };
  });

  // Lightbox & global dismiss
  $("lightbox-close").onclick = () => $("lightbox").classList.add("hidden");
  $("lightbox").onclick = (e) => {
    if (e.target === $("lightbox")) $("lightbox").classList.add("hidden");
  };
  $("modal-backdrop").onclick = (e) => {
    if (e.target === $("modal-backdrop")) {
      closeModal();
    }
  };

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#context-menu")) closeContextMenu();
    if (!e.target.closest("#emoji-popover") && !e.target.closest("#emoji-toggle-btn")) {
      $("emoji-popover").classList.add("hidden");
    }
  });
}

async function restoreSession() {
  let data;
  try {
    data = await apiFetch("/api/me");
  } catch (err) {
    if (err.status === 401) {
      if(state.me)clearSnapshots();
      localStorage.removeItem("mur.last");
      setToken("");location.reload();return;
    }
    $("auth-error").textContent = "Сервер просыпается, подождите…";
    return void setTimeout(restoreSession, 4000);
  }
  $("auth-error").textContent = "";
  state.me = data.user;
  await enterApp();
}

async function boot() {
  applyPrefs();
  initAuthUI();
  initInviteBanner();
  const badge=document.createElement("div");
  badge.id="network-status";badge.textContent=navigator.onLine?"Подключение…":"Нет сети · текст отправим позже";
  badge.hidden=!getToken();document.body.append(badge);
  addEventListener("offline",()=>{badge.hidden=false;badge.textContent="Нет сети · текст отправим позже"});
  addEventListener("online",()=>{badge.textContent="Подключение…";if(state.me)connectStream()});
  wireEvents();

  navigator.serviceWorker?.register("/sw.js").catch(()=>{});
  if (getToken()) {
    let id;try{id=localStorage.getItem("mur.last")}catch{}
    if(id){
      state.me={id};
      state.me=remembered("cache.me");
      if(state.me){
        state.chats=remembered("cache.chats",[]);
        $("auth-screen").classList.add("hidden");
        $("app-shell").classList.remove("hidden");
        renderDrawerHeader();
        renderChatList();
      }
    }
    await restoreSession();
  }
}

﻿
// Short, account-scoped snapshots. Do not cache media bytes or session credentials.
const localKey = suffix => "mur.v3."+state.me.id+"."+suffix;
function remembered(key, fallback=null) {
  try { return JSON.parse(localStorage.getItem(localKey(key))) ?? fallback; } catch { return fallback; }
}
function remember(key, value) {
  try { localStorage.setItem(localKey(key), JSON.stringify(value)); } catch {}
}
function clearSnapshots() {
  const keys = Object.keys(localStorage).filter(k=>k.startsWith(localKey("cache.")));
  keys.forEach(k=>localStorage.removeItem(k));
}
function cacheThread() {
  const id = state.activeChatId;
  if (!id || !state.me || !state.messages.length || state.messages.some(m=>m.chat_id!==id)) return;
  const ids = [id,...remembered("cache.index",[]).filter(x=>x!==id)];
  for (const old of ids.slice(10)) localStorage.removeItem(localKey("cache."+old));
  remember("cache.index",ids.slice(0,10));
  if(JSON.parse(localStorage.getItem("mur_locks")||"{}")[id])localStorage.removeItem(localKey("cache."+id));
  else remember("cache."+id,state.messages.slice(-50));
}
function savePosition() {
  if (!state.me || !state.activeChatId) return;
  const list=$("messages-scroll");
  if (!list.clientHeight) return;
  const top=list.getBoundingClientRect().top;
  const row=Array.from($("messages-inner").querySelectorAll("[data-msg-id]")).find(r=>r.getBoundingClientRect().bottom>top);
  remember("position."+state.activeChatId, row && list.scrollHeight-list.scrollTop-list.clientHeight>80 ?
    [row.dataset.msgId,row.getBoundingClientRect().top-top] : null);
}
function restorePosition(id) {
  const pos=remembered("position."+id);
  const el=pos && $("messages-inner").querySelector('[data-msg-id="'+CSS.escape(pos[0])+'"]');
  const list=$("messages-scroll");
  if (!el) return scrollToBottom(true);
  list.scrollTop+=el.getBoundingClientRect().top-list.getBoundingClientRect().top-pos[1];
}
let fetchingOlder=false, oldestReached=false;
async function olderMessages() {
  const list=$("messages-scroll"), first=state.messages[0], id=state.activeChatId;
  if (!first || list.scrollTop>40 || fetchingOlder || oldestReached || !navigator.onLine) return;
  fetchingOlder=true;
  try {
    const data=await apiFetch("/api/chats/"+id+"/messages?before="+encodeURIComponent(first.id));
    if (id!==state.activeChatId || state.messages[0]!==first) return;
    const known=new Set(state.messages.map(m=>m.id));
    const page=data.messages.filter(m=>!known.has(m.id));
    oldestReached=page.length<60;
    if (!page.length) return;
    const offset=list.scrollHeight-list.scrollTop;
    state.messages.unshift(...page);
    renderMessages();
    list.scrollTop=list.scrollHeight-offset;
  } finally { fetchingOlder=false; }
}
function chatLook(){
  const cfg=remembered("look."+state.activeChatId,{});
  const stage=$("chat-stage");
  stage.dataset.wallpaper=cfg.wall || state.prefs.wallpaper;
  stage.dataset.tint=cfg.tint || "";
}
function chatTools(chat,body){
  const cfg=remembered("look."+chat.id,{});
  const tools=document.createElement("div");
  tools.className="mur-tools";
  tools.innerHTML='<button data-look>Оформление</button><button data-history>Звонки</button>'+
    (chat.type==="direct"?'<button data-purr>Помурчать</button>':'');
  body.prepend(tools);
  tools.querySelector("[data-look]").onclick=()=>{
    const page=sheet("Оформление чата",'<label>Фон <select name="wall"><option value="">Общий</option><option value="minimal">Узор</option><option value="paws">Лапки</option><option value="stars">Звёзды</option><option value="aurora">Сияние</option></select></label><label>Мои сообщения <select name="tint"><option value="">Как в теме</option><option value="sea">Море</option><option value="mint">Мята</option><option value="plum">Слива</option></select></label>');
    page.querySelectorAll("select").forEach(s=>{
      s.value=cfg[s.name]||"";
      s.onchange=()=>{cfg[s.name]=s.value;remember("look."+chat.id,cfg);chatLook()};
    });
  };
  tools.querySelector("[data-history]").onclick=()=>historySheet(chat.id);
  const purr=tools.querySelector("[data-purr]");
  if (purr) purr.onclick=async()=>{
    purr.disabled=true;
    try {
      await apiFetch("/api/chats/"+chat.id+"/messages",{method:"POST",body:JSON.stringify({msg_type:"text",content:"🐾 Вам помурчали!"})});
      showToast("Мурчание отправлено");
    } finally {purr.disabled=false}
  };
}
async function historySheet(id=""){
  const page=sheet("Звонки","Загрузка…");
  try {
    const data=await apiFetch("/api/call-history");
    page.textContent="";
    for(const entry of data.calls.filter(x=>!id||x.chat_id===id)){
      const chat=state.chats.find(x=>x.id===entry.chat_id);
      if(!chat || JSON.parse(localStorage.getItem("mur_locks")||"{}")[chat.id] && !id)continue;
      const btn=document.createElement("button");
      btn.className="history-entry";
      btn.textContent=chat.title+" · "+new Date(entry.created_at).toLocaleString("ru")+"\n"+entry.content;
      btn.onclick=async()=>{if(await unlock(chat.id)){page.closest(".more-sheet").remove();openChat(chat.id)}};
      page.append(btn);
    }
    if(!page.childElementCount)page.textContent="Звонков пока нет";
  }catch{page.textContent="Не удалось загрузить историю"}
}
function storageTools(body){
  const keys=Object.keys(localStorage).filter(k=>k.startsWith(localKey("cache.")));
  const bytes=keys.reduce((sum,k)=>sum+new Blob([localStorage.getItem(k)]).size,0);
  const tools=document.createElement("div");
  tools.className="mur-storage";
  tools.innerHTML='<label>Быстрая реакция <select>'+QUICK_REACTIONS.map(e=>'<option>'+esc(e)+'</option>').join("")+'</select></label><label><input type="checkbox"> 5 секунд на отмену отправки текста</label><button>Очистить кеш чатов · '+formatBytes(bytes)+'</button>';
  const sel=tools.querySelector("select"),box=tools.querySelector("input");
  sel.value=remembered("reaction",QUICK_REACTIONS[0]);sel.onchange=()=>remember("reaction",sel.value);
  box.checked=remembered("undo",false);box.onchange=()=>remember("undo",box.checked);
  tools.querySelector("button").onclick=e=>{clearSnapshots();e.currentTarget.textContent="Кеш очищен"};
  body.prepend(tools);
}
function cancelWindow(text,chat){
  return new Promise(resolve=>{
    const button=document.createElement("button");
    button.className="undo-send";button.textContent="Отправка через 5 с · Отменить";
    $("composer-row").parentElement.prepend(button);
    const timer=setTimeout(()=>{button.remove();resolve(true)},5000);
    button.onclick=()=>{
      clearTimeout(timer);button.remove();
      if(chat.id===state.activeChatId){
        const input=$("composer-input");
        input.value=[text,input.value].filter(Boolean).join("\n");input.dispatchEvent(new Event("input"));
      }else{chat.draft=text;remember("draft."+chat.id,text)}
      resolve(false);
    };
  });
}
function albumImages(m){
  if (m.msg_type!=="image" || !m.media_name?.startsWith("mur-album:")) return [];
  try{return JSON.parse(m.media_name.slice(10)).filter(x=>typeof x==="string"&&/^\/uploads\/[\w.-]+$/.test(x)).slice(0,10)}catch{return []}
}
let recent=[];
function choosePhotos(files){
  const chat=getActiveChat();
  if(!chat)return;
  const urls=files.map(f=>URL.createObjectURL(f));
  const page=sheet("Фото",'<div class="mur-gallery">'+urls.map(u=>'<img src="'+u+'" alt="">').join("")+'</div><input class="field-input" placeholder="Подпись" maxlength="1000"><select><option>Обычное качество</option><option>Высокое качество</option><option>Оригинал</option></select><button class="more-btn">'+(files.length>1?"Отправить альбом":"Отправить")+'</button>');
  const sheetBox=page.closest(".more-sheet");
  const cleanup=new MutationObserver(()=>{if(!sheetBox.isConnected){urls.forEach(u=>URL.revokeObjectURL(u));cleanup.disconnect()}});
  cleanup.observe(document.body,{childList:true});
  const send=page.querySelector("button");
  send.onclick=async()=>{
    const mode=page.querySelector("select").selectedIndex;
    const uploaded=[];
    send.disabled=true;
    try{
      for(const file of files){
        send.textContent="Загрузка "+(uploaded.length+1)+" из "+files.length;
        const form=new FormData();
        form.append("file",mode===2?file:await shrinkImage(file,mode?3200:1600));
        uploaded.push(await apiFetch("/api/upload",{method:"POST",body:form}));
        if(!sheetBox.isConnected)return;
      }
      const first=uploaded[0];
      const body={msg_type:"image",content:page.querySelector("input").value,media_url:first.url,
        media_name:files.length>1?"mur-album:"+JSON.stringify(uploaded.map(x=>x.url)):first.name,media_size:first.size};
      const res=await apiFetch("/api/chats/"+chat.id+"/messages",{method:"POST",body:JSON.stringify(body)});
      sheetBox.remove();
      if(state.activeChatId===chat.id&&!state.messages.some(m=>m.id===res.message.id)){
        state.messages.push(res.message);renderMessages();scrollToBottom();
      }
    }finally{send.disabled=false;send.textContent="Отправить"}
  };
}
function recentPhotos(){
  const wrap=$("recent-photos");
  wrap.querySelectorAll("img").forEach(img=>URL.revokeObjectURL(img.src));
  wrap.replaceChildren();
  for(const file of recent){
    const button=document.createElement("button"),img=new Image();
    img.src=URL.createObjectURL(file);img.alt="Выбрать фото";
    button.append(img);button.onclick=()=>choosePhotos([file]);wrap.append(button);
  }
}
function sharePosition(){
 const chat=getActiveChat();
 if(!chat || !navigator.geolocation)return showToast("Геолокация недоступна");
 navigator.geolocation.getCurrentPosition(({coords})=>{
   const url="https://maps.apple.com/?ll="+coords.latitude.toFixed(5)+","+coords.longitude.toFixed(5);
   const page=sheet("Геопозиция",'<p>Отправить точку в чат «'+esc(chat.title)+'»?</p><button class="more-btn">Отправить</button>');
   page.querySelector("button").onclick=async e=>{
     e.target.disabled=true;
     await sendText(state.me.id,chat.id,{msg_type:"text",content:url},showToast);
     page.closest(".more-sheet").remove();
   };
 },()=>showToast("Не удалось определить местоположение"),{timeout:10000});
}
function gestures(){
  let touch,hold,ignore=0;
  const root=$("app-shell");
  root.addEventListener("touchstart",e=>{
    clearTimeout(hold);
    if(e.touches.length!==1)return touch=null;
    const t=e.touches[0],row=e.target.closest(".msg-row:not(.system)"),item=e.target.closest(".chat-item[data-chat-id]");
    const back=innerWidth<=760&&t.clientX<35&&e.target.closest("#chat-stage");
    if(!item&&!row&&!back)return touch=null;
    touch={x:t.clientX,y:t.clientY,item,row,back};
    if(item||row)hold=setTimeout(()=>{
      ignore=Date.now()+650;
      if(item)openChatContextMenu(t.clientX,t.clientY,item.dataset.chatId);
      else openMessageContextMenu(t.clientX,t.clientY,row.dataset.msgId);
    },500);
  },{passive:true});
  root.addEventListener("touchmove",e=>{
    if(!touch)return;
    const dx=e.touches[0].clientX-touch.x,dy=e.touches[0].clientY-touch.y;
    if(Math.hypot(dx,dy)>9)clearTimeout(hold);
    if(Math.abs(dx)<=Math.abs(dy)*1.5)return;
    if(touch.back&&dx>0){touch.back.style.transition="none";touch.back.style.transform="translateX("+dx+"px)"}
    if(touch.item&&dx<0)touch.item.style.transform="translateX("+Math.max(-65,dx)+"px)";
  },{passive:true});
  function finish(e){
    clearTimeout(hold);
    if(!touch)return;
    const {x,y,item,back}=touch;touch=null;
    if(back){back.style.transition="";back.style.transform=""}
    if(!item)return;
    item.style.transform="";
    const t=e.changedTouches[0];
    if(e.type==="touchend"&&x-t.clientX>55&&x-t.clientX>Math.abs(y-t.clientY)*1.5){
      ignore=Date.now()+500;openChatContextMenu(t.clientX,y,item.dataset.chatId);
    }
  }
  root.addEventListener("touchend",finish);root.addEventListener("touchcancel",finish);
  root.addEventListener("click",e=>{if(Date.now()<ignore&&e.target.closest(".chat-item,.msg-row")){e.preventDefault();e.stopPropagation()}},true);
}


boot();

// показать причину, если действие не удалось
addEventListener("unhandledrejection", (e) => { showToast(e.reason?.message || "Что-то пошло не так"); });
