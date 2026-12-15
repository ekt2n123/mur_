// Короткие звуки, синтезированные через Web Audio — без файлов
let ctx = null;

function tone(from, to, duration, volume = 0.06, delay = 0) {
  if (!soundEngine.enabled) return;
  try {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === "suspended") ctx.resume();
    const start = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.setValueAtTime(from, start);
    osc.frequency.exponentialRampToValueAtTime(to, start + duration);
    gain.gain.setValueAtTime(volume, start);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + duration);
  } catch { /* звук не критичен */ }
}

export const SOUND_NAMES = { default: "Обычный", drop: "Капля", bell: "Колокольчик", duck: "Кря", low: "Низкий" };
const SOUNDS = {
  default: () => { tone(660, 700, 0.1); tone(880, 930, 0.14, 0.05, 0.09); },
  drop: () => tone(1200, 500, 0.15, 0.08),
  bell: () => { tone(1320, 1300, 0.35, 0.06); tone(1980, 1960, 0.3, 0.03, 0.05); },
  duck: () => { tone(300, 200, 0.08, 0.08); tone(300, 200, 0.08, 0.08, 0.12); },
  low: () => tone(220, 260, 0.25, 0.1),
};

export const soundEngine = {
  enabled: true,
  playSend: () => tone(520, 880, 0.11),
  playIncoming: (name = "default") => (SOUNDS[name] || SOUNDS.default)(),
  playPop: () => tone(900, 300, 0.08),
};
