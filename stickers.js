// Стикеры и маскот: собственный котик, нарисованный в SVG
const INK = "#2b2233";

function cat({ eyes = "open", mouth = "smile", extra = "", tilt = 0, fur = ["#8fa6ff", "#a77bff"] }) {
  const id = `g${fur[0].slice(1)}`;
  const eye = {
    open: `<circle cx="46" cy="62" r="4.5" fill="${INK}"/><circle cx="74" cy="62" r="4.5" fill="${INK}"/>`,
    happy: `<path d="M40 64q6-8 12 0M68 64q6-8 12 0" stroke="${INK}" stroke-width="3.5" fill="none" stroke-linecap="round"/>`,
    wink: `<circle cx="46" cy="62" r="4.5" fill="${INK}"/><path d="M68 63q6-6 12 0" stroke="${INK}" stroke-width="3.5" fill="none" stroke-linecap="round"/>`,
  }[eyes];
  const lips = mouth === "open"
    ? `<path d="M50 74q10 16 20 0z" fill="${INK}"/>`
    : `<path d="M52 75q4 5 8 0q4 5 8 0" stroke="${INK}" stroke-width="2.8" fill="none" stroke-linecap="round"/>`;
  return `<svg viewBox="0 0 120 120" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${fur[0]}"/><stop offset="1" stop-color="${fur[1]}"/></linearGradient></defs>
    <g transform="rotate(${tilt} 60 66)">
      <path d="M24 54L18 20l30 16zM96 54l6-34-30 16z" fill="url(#${id})" stroke="url(#${id})" stroke-width="6" stroke-linejoin="round"/>
      <ellipse cx="60" cy="68" rx="42" ry="36" fill="url(#${id})"/>
      ${eye}
      <circle cx="36" cy="74" r="6" fill="#ff8fb1" opacity=".55"/><circle cx="84" cy="74" r="6" fill="#ff8fb1" opacity=".55"/>
      <path d="M57 69h6l-3 3z" fill="${INK}"/>
      ${lips}
      <path d="M30 70L12 66M30 77l-18 3M90 70l18-4M90 77l18 3" stroke="${INK}" stroke-width="1.8" opacity=".45" stroke-linecap="round"/>
    </g>
    ${extra}
  </svg>`;
}

const heart = (x, y, s) => `<path transform="translate(${x} ${y}) scale(${s})" d="M0 6C-10-2-7-12 0-6C7-12 10-2 0 6z" fill="#ff5d8f"/>`;

export const MUR_STICKERS = [
  { id: "purr_heart", label: "Люблю", svg: cat({ eyes: "happy", extra: heart(98, 26, 1.5) + heart(20, 100, 1) }) },
  { id: "purr_wave", label: "Привет", svg: cat({ mouth: "open", tilt: -6, fur: ["#ffb45e", "#f0803c"], extra: `<circle cx="102" cy="92" r="12" fill="#f0803c"/><path d="M106 72q8 4 10 12" stroke="#f0803c" stroke-width="3" fill="none" stroke-linecap="round"/>` }) },
  { id: "purr_coffee", label: "Кофе", svg: cat({ eyes: "happy", fur: ["#c9a184", "#9c7259"], extra: `<path d="M44 92h30v14a10 10 0 0 1-10 10H54a10 10 0 0 1-10-10z" fill="#fff"/><path d="M74 96h5a6 6 0 0 1 0 12h-5" stroke="#fff" stroke-width="3" fill="none"/><path d="M52 88q-4-6 0-11M64 88q-4-6 0-11" stroke="#fff" stroke-width="2.5" fill="none" opacity=".8"/>` }) },
  { id: "purr_dance", label: "Танцую", svg: cat({ eyes: "happy", mouth: "open", tilt: 12, fur: ["#59d6b0", "#2fa98a"], extra: `<text x="92" y="34" font-size="22" fill="#2fa98a">♪</text><text x="10" y="40" font-size="18" fill="#2fa98a">♫</text>` }) },
  { id: "purr_wink", label: "Подмигиваю", svg: cat({ eyes: "wink", tilt: -5, fur: ["#ff9ec0", "#e06c9f"] }) },
  { id: "purr_laugh", label: "Смешно", svg: cat({ eyes: "happy", mouth: "open", fur: ["#ffd666", "#f2a93b"] }) },
];

export function getStickerSvg(id) {
  return (MUR_STICKERS.find((s) => s.id === id) || MUR_STICKERS[0]).svg;
}

export const MUR_MASCOT_SVG = `<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M4 11V4l5 3h6l5-3v7c0 5-3.500 8-8 8s-8-3-8-8z"/><path d="M9 12v1M15 12v1"/></svg>`;

export const QUICK_REACTIONS = ["❤️", "👍", "😂", "🔥", "🐾", "😢"];

export const EMOJI_LIST = ("😀 😃 😄 😁 😆 😅 😂 🤣 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😜 🤪 🤗 🤔 🤫 😐 🙄 😏 😬 😌 😴 🥳 😎 🤓 😮 🥺 😢 😭 😱 😤 😡 🤯 " +
  "😺 😸 😹 😻 😼 😽 🙀 😿 😾 🐱 🐈 🐾 👍 👎 👌 ✌️ 🤞 👋 👏 🙌 🤝 🙏 💪 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕 🔥 ✨ ⭐ 🎉 🎁 ☕ 🍕 🍓").split(" ");
