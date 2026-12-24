// Звонки (WebRTC): каждый соединяется с каждым напрямую, до 4 человек
import { apiFetch, getToken } from "./api.js";

let call = null; // { id, chatId, name, group, video, mic, screen, peers: Map, joined }
let box = null;
let lastClosed = null;

const api = (action, c, extra = {}) =>
  apiFetch("/api/calls", { method: "POST", body: JSON.stringify({ action, chat_id: c.chatId, call_id: c.id, video: c.video, ...extra }) });

const IC = {
  mic: '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3"/>',
  cam: '<path d="M3 7h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H3zM16 11l5-3v8l-5-3"/>',
  flip: '<path d="M4 9a8 8 0 0 1 14-3l2 2M20 15a8 8 0 0 1-14 3l-2-2M20 4v4h-4M4 20v-4h4"/>',
  screen: '<path d="M3 5h18v11H3zM8 20h8M12 16v4"/>',
  end: '<path d="M3 15c5-5 13-5 18 0l-3 3-3-2v-2a10 10 0 0 0-6 0v2l-3 2z"/>',
  phone: '<path d="M5 4h4l2 5-2 1a11 11 0 0 0 5 5l1-2 5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
};
const btn = (c, icon, label, cls = "") => `<div class="cb"><button data-c="${c}" class="${cls}" aria-label="${label}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${IC[icon]}</svg></button><span>${label}</span></div>`;

// рингтон, пока звонит (без файлов)
let ringCtx = null, ringTimer = null;
function ring(on) {
  clearInterval(ringTimer);
  ringTimer = null;
  if (!on) return;
  const beep = () => {
    try {
      ringCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      if (ringCtx.state === "suspended") ringCtx.resume();
      [0, 0.25].forEach((d) => {
        const t = ringCtx.currentTime + d, o = ringCtx.createOscillator(), g = ringCtx.createGain();
        o.frequency.value = 440 + d * 400;
        g.gain.setValueAtTime(0.08, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
        o.connect(g).connect(ringCtx.destination);
        o.start(t);
        o.stop(t + 0.22);
      });
    } catch { /* ok */ }
  };
  beep();
  ringTimer = setInterval(beep, 2000);
}

let wake = null;
const keepAwake = async (on) => {
  try {
    if (on) {
      if (!wake || wake.released) wake = await navigator.wakeLock?.request("screen");
    }
    else { await wake?.release(); wake = null; }
  } catch { /* ok */ }
};

function show(status) {
  if (!box) {
    box = document.createElement("div");
    box.className = "call-screen";
    box.innerHTML = `<button class="call-mini" aria-label="Свернуть звонок">⌄</button><small class="call-quality"></small><div class="call-grid"></div><video class="local" autoplay muted playsinline></video>
      <div class="call-center"><div class="call-avatar"><i></i><i></i><b></b></div>
      <div class="call-name"></div><div class="call-status"></div></div>
      <div class="call-buttons">
        <div class="call-row call-row-in">${btn("end", "end", "Отклонить", "red")}${btn("accept", "phone", "Ответить", "green")}</div>
        <div class="call-row call-row-live">${btn("mute", "mic", "Микрофон")}${btn("cam", "cam", "Камера")}${btn("flip", "flip", "Перевернуть")}${btn("screen", "screen", "Экран")}${btn("end2", "end", "Завершить", "red")}</div>
      </div>`;
    const q = (n) => box.querySelector(`[data-c="${n}"]`);
    box.querySelector(".call-mini").onclick=e=>{
      e.stopPropagation();
      const small=box.classList.toggle("compact");
      box.classList.remove("hide-ui");
      e.currentTarget.textContent=small?"↗":"⌄";
      e.currentTarget.setAttribute("aria-label",small?"Развернуть звонок":"Свернуть звонок");
    };
    q("mute").onclick = (e) => {
      const track = call?.mic?.getAudioTracks()[0];
      if (!track) return;
      track.enabled = !track.enabled;
      e.currentTarget.classList.toggle("off", !track.enabled);
    };
    q("cam").onclick = async e => {
      const c=call,button=e.currentTarget;
      if(!c?.mic||c.screen)return;
      button.disabled=true;
      try{
        const old=c.mic.getVideoTracks()[0];
        let video=null;
        if(!old){
          const fresh=await navigator.mediaDevices.getUserMedia({video:{facingMode:"user"}});
          video=fresh.getVideoTracks()[0];
          if(call!==c){video.stop();return}
          c.mic.addTrack(video);
        }else{
          old.stop();c.mic.removeTrack(old);
        }
        c.video=!!video;
        button.classList.toggle("off",!video);
        box.querySelector(".local").srcObject=video?c.mic:null;
        show();
        await Promise.all([...c.peers.values()].map(({pc})=>pc.getTransceivers().find(t=>t.receiver.track.kind==="video")?.sender.replaceTrack(video)));
      }catch{if(call===c)show("Проверьте доступ к камере")}
      finally{button.disabled=false}
    };
    q("flip").onclick = () => flipCamera().catch(() => {});
    q("screen").onclick = () => shareScreen().catch(() => {});
    q("accept").onclick = accept;
    q("end").onclick = hangup;
    q("end2").onclick = hangup;
    box.addEventListener("click", (e) => { if (box?.classList.contains("with-video") && !box.classList.contains("compact") && call?.joined && !e.target.closest("button,.call-buttons")) box.classList.toggle("hide-ui"); });
    document.body.append(box);
  }
  box.classList.toggle("with-video", !!call.video || [...call.peers.values()].some(p=>p.visible));
  box.classList.toggle("incoming", !call.joined);
  box.querySelector(".call-name").textContent = call.name;
  box.querySelector(".call-avatar b").textContent = (call.name || "?").trim().charAt(0).toUpperCase();
  if (status) box.querySelector(".call-status").textContent = status;
  const q = (n) => box.querySelector(`[data-c="${n}"]`).closest(".cb");
  q("cam").hidden = !call.mic;
  q("cam").querySelector("button").classList.toggle("off", !call.video);
  q("flip").hidden = !(call.video && call.mic);
  q("screen").hidden = !(call.video && call.mic && navigator.mediaDevices?.getDisplayMedia && !/iPhone|iPad|Android/i.test(navigator.userAgent));
}

async function flipCamera() {
  const c = call;
  c.facing = c.facing === "environment" ? "user" : "environment";
  const fresh = await navigator.mediaDevices.getUserMedia({ video: { facingMode: c.facing } });
  const track = fresh.getVideoTracks()[0];
  c.mic.getVideoTracks().forEach((t) => { t.stop(); c.mic.removeTrack(t); });
  c.mic.addTrack(track);
  c.peers.forEach((p) => p.pc.getSenders().find((s) => s.track?.kind === "video")?.replaceTrack(track));
  box.querySelector(".local").srcObject = c.mic;
  box.querySelector(".local").style.transform = c.facing === "user" ? "scaleX(-1)" : "none";
}

function close(message) {
  ring(false);
  keepAwake(false);
  if (!call) return;
  lastClosed = call.id;
  clearInterval(call.timer);
  clearInterval(call.quality);
  clearInterval(call.syncTimer);
  clearTimeout(call.recoveryTimer);
  clearTimeout(call.timeout);
  call.peers.forEach((p) => p.pc.close());
  call.mic?.getTracks().forEach((t) => t.stop());
  call.screen?.getTracks().forEach((t) => t.stop());
  call = null;
  const old = box;
  box = null;
  if (!old) return;
  if (message) old.querySelector(".call-status").textContent = message;
  old.classList.add("ended");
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
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify({ action: "leave", chat_id: call.chatId, call_id: call.id }),
  });
  close();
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
  peer.retry?.remove();
  peer.el.remove();
  c.peers.delete(id);
}

let ice = [{ urls: "stun:stun.l.google.com:19302" }];
const loadIce = () => apiFetch("/api/ice").then((r) => { if (r.servers?.length) ice = r.servers; }).catch(() => {});

function addPeer(c, id, answering = false) {
  removePeer(c, id);
  const pc = new RTCPeerConnection({ iceServers: ice });
  const el = document.createElement("video");
  el.className = "remote";
  el.autoplay = true;
  el.playsInline = true;
  box.querySelector(".call-grid").append(el);
  c.peers.set(id, { pc, el });
  const screen = c.screen?.getVideoTracks()[0];
  c.mic.getTracks().forEach((t) => pc.addTrack(t.kind === "video" && screen ? screen : t, c.mic));
  const retry = document.createElement("button");
  c.peers.get(id).retry = retry;
  retry.className = "call-play";
  retry.textContent = "Включить звук";
  el.onplaying = () => retry.remove();
  retry.onclick = async () => {
    try {
      await el.play();
      retry.remove();
    } catch {
      if (call === c && c.peers.get(id)?.pc === pc && el.paused)
        box.querySelector(".call-center").append(retry);
    }
  };
  if (!answering && !c.mic.getVideoTracks().length) pc.addTransceiver("video",{direction:"sendrecv",streams:[c.mic]});
  const received=new MediaStream();
  pc.ontrack = (e) => {
    if (call !== c || c.peers.get(id)?.pc !== pc) return;
    if(!received.getTracks().includes(e.track))received.addTrack(e.track);
    if(el.srcObject!==received)el.srcObject=received;
    if(e.track.kind==="video"){
      const refresh=()=>{
        if(call!==c||c.peers.get(id)?.pc!==pc)return;
        c.peers.get(id).visible=!e.track.muted && e.track.readyState==="live";
        show();
      };
      e.track.onmute=e.track.onunmute=e.track.onended=refresh;
      refresh();
    }
    retry.onclick();
  };
  pc.onconnectionstatechange = () => {
    if (call !== c || c.peers.get(id)?.pc !== pc) return;
    if (pc.connectionState === "connected") {
      if (!c.group) {
        clearTimeout(c.recoveryTimer);
        c.recovering = false;
      }
      if (c.timer) return;
      clearTimeout(c.timeout);
      const started = Date.now();
      const tick = () => {
        if (c.recovering || call !== c) return;
        const sec = Math.floor((Date.now() - started) / 1000);
        show(`Разговор ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`);
      };
      tick();
      c.timer = setInterval(tick, 1000);
      c.quality=setInterval(async()=>{
        const peer=c.peers.values().next().value;
        if(!peer)return;
        const stats=await peer.pc.getStats().catch(()=>null);
        stats?.forEach(r=>{
          if(call===c&&r.type==="candidate-pair"&&r.nominated&&r.currentRoundTripTime!=null){
            const ms=Math.round(1000*r.currentRoundTripTime);
            box.querySelector(".call-quality").textContent=(ms<180?"Хорошая связь":ms<400?"Средняя связь":"Слабая связь")+" · "+ms+" мс";
          }
        });
      },2500);
    }
    if (["failed", "disconnected"].includes(pc.connectionState)) {
      if (c.group) {
        if (pc.connectionState === "failed") removePeer(c, id);
        return;
      }
      recover(c, id);
    }
  };
  return pc;
}

// Only the original offerer restarts ICE. Never let both ends send offers at once.
function recover(c, id) {
  if (c.recovering || call !== c) return;
  c.recovering = true;
  show("Восстановление связи…");
  c.recoveryTimer = setTimeout(() => {
    if (call !== c || !c.recovering) return;
    c.recoveryTimer = setTimeout(() => {
      if (call !== c || !c.recovering) return;
      api("leave", c).catch(() => {});
      close("Связь потеряна. Попробуйте перезвонить");
    }, 28000);
    if (c.offerer) {
      const reconnect = async () => {
        if (call !== c || !c.recovering) return;
        try {
          await offer(c, id);
        } catch {
          if (call !== c || !c.recovering) return;
          show("Ожидание сети…");
          setTimeout(reconnect, 3000);
        }
      };
      reconnect();
    }
  }, 3500);
}

async function offer(c, id) {
  const pc = addPeer(c, id);
  const sdp = await localSdp(pc, await pc.createOffer());
  if (call === c && c.peers.get(id)?.pc === pc)
    await api("signal", c, { kind: "offer", to: id, sdp });
}

async function syncCall(c) {
  if (c.syncing || !c.inRoom || call !== c) return;
  c.syncing = true;
  try {
    const state = await api("sync", c);
    if (call !== c) return;
    if (state.ended) return close("Звонок завершён");
    if (c.group && state.peers) {
      for (const id of c.peers.keys()) if (!state.peers.includes(id)) removePeer(c, id);
    }
    for (const signal of state.signals || []) {
      if (call !== c) return;
      await onCallSignal(signal);
    }
  } finally {
    c.syncing = false;
  }
}

// ждём, пока браузер соберёт все сетевые адреса, и отправляем их одним сообщением
async function localSdp(pc, description) {
  await pc.setLocalDescription(description);
  await new Promise((done) => {
    if (pc.iceGatheringState === "complete") return done();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && done();
    setTimeout(done, 8000);
  });
  return pc.localDescription.sdp;
}

function armTimeout(c, connecting) {
  clearTimeout(c.timeout);
  if (c.timer) return;
  c.timeout = setTimeout(() => {
    if (call !== c || c.timer) return;
    api("leave", c).catch(() => {});
    close(connecting ? "Не удалось установить соединение" : "Не ответили");
  }, connecting ? 35000 : 45000);
}

async function join(c) {
  c.joined = true;
  ring(false);
  keepAwake(true);
  show("Соединение…");
  try {
    await Promise.all([media(c), Promise.race([
      loadIce(), new Promise(resolve => setTimeout(resolve, 4000))
    ])]);
    if (call !== c) return;
    const room = await api("join", c);
    c.id = room.call_id;
    if (call !== c) return void api("leave", c).catch(() => {});
    show(room.peers.length ? "Соединение…" : "Вызываем…");
    armTimeout(c, room.peers.length > 0);
    c.inRoom = true;
    c.offerer = room.peers.length > 0;
    c.syncTimer = setInterval(() => {
      if (!c.timer || c.recovering) syncCall(c).catch(() => {});
    }, 3000);
    await Promise.all(room.peers.map(peer => offer(c, peer.id)));
  } catch (err) {
    if (call !== c) return;
    if (c.id && (c.inRoom || !c.group)) api("leave", c).catch(() => {});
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
  const current = call;
  try {
    await handleSignal(signal, myId);
  } catch (error) {
    if (!current || call !== current || current.id !== signal.call_id) return;
    if (current.group && current.timer) return removePeer(current, signal.from);
    api("leave", current).catch(() => {});
    close(error.message || "Ошибка соединения");
  }
}

async function handleSignal(signal, myId) {
  if (signal.type === "ring") {
    if (signal.from === myId || call || signal.call_id === lastClosed) return;
    call = { id: signal.call_id, chatId: signal.chat_id, name: signal.name, group: signal.group, video: signal.video, peers: new Map(), joined: false };
    show(signal.video ? "Входящий видеозвонок" : "Входящий звонок");
    ring(true);
    navigator.vibrate?.([400, 200, 400]);
    call.timeout = setTimeout(() => close("Пропущенный звонок"), 45000);
    return;
  }
  const c = call;
  if (!c || c.id !== signal.call_id) return;
  if (signal.seq && c.mic) {
    c.seen ||= new Map();
    if ((c.seen.get(signal.from) || 0) >= signal.seq) return;
    c.seen.set(signal.from, signal.seq);
  }
  if (signal.type === "taken") { if (!c.joined) close("Ответили на другом устройстве"); }
  else if (signal.type === "end") close("Звонок завершён");
  else if (signal.type === "left") removePeer(c, signal.from);
  else if (!c.mic) return;
  else if (signal.type === "offer") {
    armTimeout(c, true);
    const pc = addPeer(c, signal.from, true);
    await pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
    const video=pc.getTransceivers().find(t=>t.receiver.track.kind==="video");
    if(video && !video.stopped) video.direction="sendrecv";
    const sdp = await localSdp(pc, await pc.createAnswer());
    if (call === c && c.peers.get(signal.from)?.pc === pc)
      await api("signal", c, { kind: "answer", to: signal.from, sdp });
  } else if (signal.type === "answer") {
    const pc = c.peers.get(signal.from)?.pc;
    if (pc?.signalingState === "have-local-offer") await pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
  }
}

/** Если Мур открыли уже после начала звонка (например, по уведомлению) */
export async function checkPendingCall(myId) {
  if (call?.joined) {
    if (!document.hidden) {
      keepAwake(true);
      for (const { el, retry } of call.peers.values()) {
        if (el.paused && el.srcObject) retry.onclick();
      }
    }
    return syncCall(call);
  }
  const previous = call;
  const { call: pending } = await apiFetch("/api/calls");
  if (call !== previous || call?.joined) return;
  if (call && !pending) close("Звонок завершён");
  if (pending) onCallSignal(pending, myId);
}
