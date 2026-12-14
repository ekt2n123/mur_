// Голосовые звонки (WebRTC): звук идёт напрямую между устройствами
import { apiFetch } from "./api.js";

let call = null; // { id, chatId, name, incoming, offer, pc, mic }
let box = null;

const send = (type, c, sdp) =>
  apiFetch("/api/calls", { method: "POST", body: JSON.stringify({ type, chat_id: c.chatId, call_id: c.id, sdp, video: c.video }) });

function show(status) {
  if (!box) {
    box = document.createElement("div");
    box.className = "call-screen";
    box.innerHTML = `<div class="call-name"></div><div class="call-status"></div><video class="remote" autoplay playsinline></video><video class="local" autoplay muted playsinline></video>
      <div class="call-buttons">
        <button data-c="mute">Микрофон</button>
        <button data-c="accept" class="green">Ответить</button>
        <button data-c="end" class="red">Завершить</button>
      </div>`;
    box.querySelector('[data-c="mute"]').onclick = (e) => {
      const track = call?.mic?.getAudioTracks()[0];
      if (!track) return;
      track.enabled = !track.enabled;
      e.target.textContent = track.enabled ? "Микрофон" : "Микрофон выкл";
    };
    box.querySelector('[data-c="accept"]').onclick = accept;
    box.querySelector('[data-c="end"]').onclick = hangup;
    document.body.append(box);
  }
  box.classList.toggle("with-video", !!call.video);
  box.querySelector(".call-name").textContent = call.name;
  box.querySelector(".call-status").textContent = status;
  box.querySelector('[data-c="accept"]').hidden = !(call.incoming && !call.pc);
}

function close(message) {
  if (!call) return;
  clearInterval(call.timer);
  clearTimeout(call.timeout);
  call.pc?.close();
  call.mic?.getTracks().forEach((t) => t.stop());
  call = null;
  const old = box;
  box = null;
  if (message) old.querySelector(".call-status").textContent = message;
  old.querySelector(".call-buttons").remove();
  setTimeout(() => old.remove(), message ? 1500 : 0);
}

function hangup() {
  if (!call) return;
  send("end", call).catch(() => {});
  close("Звонок завершён");
}

async function connect(c) {
  if (!navigator.mediaDevices || !window.RTCPeerConnection) throw new Error("Браузер не поддерживает звонки");
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: c.video ? { facingMode: "user" } : false }).catch(() => {
    throw new Error(c.video ? "Нет доступа к камере или микрофону" : "Нет доступа к микрофону");
  });
  if (call !== c) return mic.getTracks().forEach((t) => t.stop());
  c.mic = mic;
  if (c.video) box.querySelector(".local").srcObject = mic;
  c.pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
  mic.getTracks().forEach((t) => c.pc.addTrack(t, mic));
  c.pc.ontrack = (e) => {
    const audio = box.querySelector(".remote");
    audio.srcObject = e.streams[0];
    audio.play().catch(() => {});
  };
  c.pc.onconnectionstatechange = () => {
    if (call !== c) return;
    if (c.pc.connectionState === "connected" && !c.timer) {
      clearTimeout(c.timeout);
      let sec = 0;
      const tick = () => show(`Разговор ${Math.floor(sec / 60)}:${String(sec++ % 60).padStart(2, "0")}`);
      tick();
      c.timer = setInterval(tick, 1000);
    }
    if (c.pc.connectionState === "failed") {
      send("end", c).catch(() => {});
      close("Не удалось соединиться через эту сеть");
    }
  };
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

export async function startCall(chat, video = false) {
  if (call || !chat) return;
  if (chat.type !== "direct") throw new Error("Звонить можно только в личном чате");
  const c = (call = { id: crypto.randomUUID(), chatId: chat.id, name: chat.title, video });
  show("Вызов…");
  try {
    await connect(c);
    if (call !== c) return;
    const sdp = await localSdp(c.pc, await c.pc.createOffer());
    if (call !== c) return;
    await send("offer", c, sdp);
    c.timeout = setTimeout(hangup, 45000);
  } catch (err) {
    if (call === c) close(err.message);
  }
}

async function accept() {
  const c = call;
  c.incoming = false;
  show("Соединение…");
  try {
    await connect(c);
    if (call !== c) return;
    await c.pc.setRemoteDescription({ type: "offer", sdp: c.offer });
    await send("answer", c, await localSdp(c.pc, await c.pc.createAnswer()));
  } catch (err) {
    send("end", c).catch(() => {});
    if (call === c) close(err.message);
  }
}

export function onCallSignal(signal, myId) {
  const mine = signal.from.id === myId;
  if (signal.type === "offer") {
    if (mine || call?.id === signal.call_id) return;
    if (call) return void send("end", { chatId: signal.chat_id, id: signal.call_id }).catch(() => {});
    call = { id: signal.call_id, chatId: signal.chat_id, name: signal.from.display_name, incoming: true, offer: signal.sdp, video: signal.video };
    show(signal.video ? "Входящий видеозвонок" : "Входящий звонок");
    navigator.vibrate?.([400, 200, 400]);
    call.timeout = setTimeout(() => close("Пропущенный звонок"), 45000);
  } else if (call?.id === signal.call_id) {
    if (signal.type === "end") close("Звонок завершён");
    else if (mine) { if (call.incoming) close("Ответили на другом устройстве"); }
    else if (call.pc?.signalingState === "have-local-offer") {
      clearTimeout(call.timeout);
      show("Соединение…");
      call.pc.setRemoteDescription({ type: "answer", sdp: signal.sdp }).catch(console.error);
    }
  }
}

/** Если Мур открыли уже после начала звонка (например, по уведомлению) */
export async function checkPendingCall(myId) {
  const { call: pending } = await apiFetch("/api/calls");
  if (pending) onCallSignal(pending, myId);
}
