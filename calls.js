// Звонки (WebRTC): каждый соединяется с каждым напрямую, до 4 человек
import { apiFetch } from "./api.js";

let call = null; // { id, chatId, name, group, video, mic, screen, peers: Map, joined }
let box = null;

const api = (action, c, extra = {}) =>
  apiFetch("/api/calls", { method: "POST", body: JSON.stringify({ action, chat_id: c.chatId, call_id: c.id, video: c.video, ...extra }) });

function show(status) {
  if (!box) {
    box = document.createElement("div");
    box.className = "call-screen";
    box.innerHTML = `<div class="call-grid"></div><video class="local" autoplay muted playsinline></video>
      <div class="call-name"></div><div class="call-status"></div>
      <div class="call-buttons">
        <button data-c="mute">Микрофон</button>
        <button data-c="screen">Показать экран</button>
        <button data-c="accept" class="green">Ответить</button>
        <button data-c="end" class="red">Завершить</button>
      </div>`;
    box.querySelector('[data-c="mute"]').onclick = (e) => {
      const track = call?.mic?.getAudioTracks()[0];
      if (!track) return;
      track.enabled = !track.enabled;
      e.target.textContent = track.enabled ? "Микрофон" : "Микрофон выкл";
    };
    box.querySelector('[data-c="screen"]').onclick = () => shareScreen().catch(() => {});
    box.querySelector('[data-c="accept"]').onclick = accept;
    box.querySelector('[data-c="end"]').onclick = hangup;
    document.body.append(box);
  }
  box.classList.toggle("with-video", !!call.video);
  box.querySelector(".call-name").textContent = call.name;
  if (status) box.querySelector(".call-status").textContent = status;
  box.querySelector('[data-c="accept"]').hidden = call.joined;
  box.querySelector('[data-c="screen"]').hidden = !(call.video && call.mic && navigator.mediaDevices?.getDisplayMedia);
}

function close(message) {
  if (!call) return;
  clearInterval(call.timer);
  clearTimeout(call.timeout);
  call.peers.forEach((p) => p.pc.close());
  call.mic?.getTracks().forEach((t) => t.stop());
  call.screen?.getTracks().forEach((t) => t.stop());
  call = null;
  const old = box;
  box = null;
  if (!old) return;
  if (message) old.querySelector(".call-status").textContent = message;
  old.querySelector(".call-buttons").remove();
  setTimeout(() => old.remove(), message ? 1500 : 0);
}

function hangup() {
  if (!call) return;
  // в группе отказ от входящего не касается остальных
  if (call.joined || !call.group) api("leave", call).catch(() => {});
  close("Звонок завершён");
}

addEventListener("pagehide", () => {
  if (!call?.joined) return;
  fetch("/api/calls", {
    method: "POST", keepalive: true,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("mur_token")}` },
    body: JSON.stringify({ action: "leave", chat_id: call.chatId, call_id: call.id }),
  });
});

async function media(c) {
  if (!navigator.mediaDevices || !window.RTCPeerConnection) throw new Error("Браузер не поддерживает звонки");
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: c.video ? { facingMode: "user" } : false }).catch(() => {
    throw new Error(c.video ? "Нет доступа к камере или микрофону" : "Нет доступа к микрофону");
  });
  if (call !== c) return mic.getTracks().forEach((t) => t.stop());
  c.mic = mic;
  if (c.video) box.querySelector(".local").srcObject = mic;
}

async function shareScreen() {
  const c = call;
  const swap = (track) => c.peers.forEach((p) => p.pc.getSenders().find((s) => s.track?.kind === "video")?.replaceTrack(track));
  const stop = () => {
    c.screen?.getTracks().forEach((t) => t.stop());
    c.screen = null;
    swap(c.mic.getVideoTracks()[0]);
    if (box) box.querySelector('[data-c="screen"]').textContent = "Показать экран";
  };
  if (c.screen) return stop();
  const screen = await navigator.mediaDevices.getDisplayMedia({ video: true });
  if (call !== c) return screen.getTracks().forEach((t) => t.stop());
  c.screen = screen;
  screen.getVideoTracks()[0].onended = () => call === c && stop();
  swap(screen.getVideoTracks()[0]);
  box.querySelector('[data-c="screen"]').textContent = "Остановить показ";
}

function removePeer(c, id) {
  const peer = c.peers.get(id);
  if (!peer) return;
  peer.pc.close();
  peer.el.remove();
  c.peers.delete(id);
}

function addPeer(c, id) {
  removePeer(c, id);
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
  const el = document.createElement("video");
  el.className = "remote";
  el.autoplay = true;
  el.playsInline = true;
  box.querySelector(".call-grid").append(el);
  c.peers.set(id, { pc, el });
  const screen = c.screen?.getVideoTracks()[0];
  c.mic.getTracks().forEach((t) => pc.addTrack(t.kind === "video" && screen ? screen : t, c.mic));
  pc.ontrack = (e) => {
    el.srcObject = e.streams[0];
    el.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (call !== c) return;
    if (pc.connectionState === "connected" && !c.timer) {
      clearTimeout(c.timeout);
      let sec = 0;
      const tick = () => show(`Разговор ${Math.floor(sec / 60)}:${String(sec++ % 60).padStart(2, "0")}`);
      tick();
      c.timer = setInterval(tick, 1000);
    }
    if (pc.connectionState === "failed") {
      if (c.group) return removePeer(c, id);
      api("leave", c).catch(() => {});
      close("Не удалось соединиться через эту сеть");
    }
  };
  return pc;
}

// ждём, пока браузер соберёт все сетевые адреса, и отправляем их одним сообщением
async function localSdp(pc, description) {
  await pc.setLocalDescription(description);
  await new Promise((done) => {
    if (pc.iceGatheringState === "complete") return done();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && done();
    setTimeout(done, 2500);
  });
  return pc.localDescription.sdp;
}

async function join(c) {
  c.joined = true;
  show("Соединение…");
  try {
    await media(c);
    if (call !== c) return;
    const room = await api("join", c);
    c.id = room.call_id;
    if (call !== c) return void api("leave", c).catch(() => {});
    show(room.peers.length ? "Соединение…" : "Вызов…");
    if (!room.peers.length) c.timeout = setTimeout(hangup, 45000);
    for (const peer of room.peers) {
      const pc = addPeer(c, peer.id);
      const sdp = await localSdp(pc, await pc.createOffer());
      if (call !== c) return;
      await api("signal", c, { kind: "offer", to: peer.id, sdp });
    }
  } catch (err) {
    if (call !== c) return;
    if (c.id && !c.group) api("leave", c).catch(() => {});
    close(err.message);
  }
}

export async function startCall(chat, video = false) {
  if (call || !chat) return;
  if (!["direct", "group"].includes(chat.type)) throw new Error("Звонить можно в личном чате или группе");
  call = { chatId: chat.id, name: chat.title, group: chat.type === "group", video, peers: new Map() };
  await join(call);
}

function accept() {
  clearTimeout(call.timeout);
  join(call);
}

export async function onCallSignal(signal, myId) {
  if (signal.type === "ring") {
    if (signal.from === myId || call) return;
    call = { id: signal.call_id, chatId: signal.chat_id, name: signal.name, group: signal.group, video: signal.video, peers: new Map(), joined: false };
    show(signal.video ? "Входящий видеозвонок" : "Входящий звонок");
    navigator.vibrate?.([400, 200, 400]);
    call.timeout = setTimeout(() => close("Пропущенный звонок"), 45000);
    return;
  }
  const c = call;
  if (!c || c.id !== signal.call_id) return;
  if (signal.type === "taken") { if (!c.joined) close("Ответили на другом устройстве"); }
  else if (signal.type === "end") close("Звонок завершён");
  else if (signal.type === "left") removePeer(c, signal.from);
  else if (!c.mic) return;
  else if (signal.type === "offer") {
    clearTimeout(c.timeout);
    const pc = addPeer(c, signal.from);
    await pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
    await api("signal", c, { kind: "answer", to: signal.from, sdp: await localSdp(pc, await pc.createAnswer()) });
  } else if (signal.type === "answer") {
    const pc = c.peers.get(signal.from)?.pc;
    if (pc?.signalingState === "have-local-offer") await pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
  }
}

/** Если Мур открыли уже после начала звонка (например, по уведомлению) */
export async function checkPendingCall(myId) {
  const { call: pending } = await apiFetch("/api/calls");
  if (pending) onCallSignal(pending, myId);
}
