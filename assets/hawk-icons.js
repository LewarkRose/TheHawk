/* ===========================================================================
   Line icons in place of emoji.

   An emoji is the operating system's picture, so the same page looked
   different on a phone and a PC and every one arrived in its own colours.
   The code still WRITES emoji -- they are keys in the Vault, titles and
   notifications, where a character is what is needed -- and this swaps the
   ones that reach the page for a drawn icon that takes the text's colour.

   It only touches text already on screen. It never touches what is stored,
   what is sent as a notification, or anything inside a form control. If this
   file fails to load the emoji simply show as they always did.

   Yellow and red cards keep their colour, because there the colour is the
   information.
   =========================================================================== */
(() => {
  "use strict";
  const P = {
    cal: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4"/>',
    ball: '<circle cx="12" cy="12" r="8.5"/><path d="M12 8l3.8 2.8-1.5 4.4H9.700L8.200 10.800zM12 3.500V8M20 9.800l-4.200 1M17.200 18.700l-2.900-3.500M6.800 18.700l2.900-3.500M4 9.800l4.200 1"/>',
    net: '<path d="M4 19V6h16v13M4 11h16M4 15.500h16M9.300 6v13M14.700 6v13"/>',
    bars: '<path d="M6 20v-7M12 20V5M18 20V10"/>',
    vault: '<path d="M4 8.500h14a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM4 8.500V7a2 2 0 0 1 2-2h10v3.500M16 13.700h.01"/>',
    stack: '<path d="M12 4l8 4-8 4-8-4zM4 12l8 4 8-4M4 16l8 4 8-4"/>',
    ticket: '<path d="M4 7h16v3.500a1.500 1.500 0 0 0 0 3V17H4v-3.500a1.500 1.500 0 0 0 0-3zM14 7v2M14 11.500v1M14 15v2"/>',
    bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.500 2h-15zM10 21h4"/>',
    belloff: '<path d="M6 16v-5a6 6 0 0 1 9.500-4.900M18 11v5l1.500 2h-15M10 21h4M4 4l16 16"/>',
    pen: '<path d="M5 19l1-4L16 5l3 3L9 18zM14 7l3 3"/>',
    scale: '<path d="M12 4v16M8 20h8M5 7h14M5 7l-2.500 6a2.600 2.600 0 0 0 5 0zM19 7l-2.500 6a2.600 2.600 0 0 0 5 0z"/>',
    spark: '<path d="M12 4l1.900 5.100L19 11l-5.100 1.900L12 18l-1.900-5.100L5 11l5.100-1.900zM19 17v3M17.500 18.500h3"/>',
    globe: '<circle cx="12" cy="12" r="8.500"/><path d="M3.500 12h17M12 3.500c3 3 3 14 0 17M12 3.500c-3 3-3 14 0 17"/>',
    tool: '<path d="M15 5a4.500 4.500 0 0 0-4.200 6L5 16.800 7.200 19l5.800-5.800A4.500 4.500 0 0 0 19 8.500L16.300 11 13 7.700z"/>',
    clock: '<circle cx="12" cy="12" r="8.500"/><path d="M12 7.500V12l3 2"/>',
    tag: '<path d="M4 5h7l9 9-6.500 6.500L4 11.500zM8 9h.01"/>',
    flask: '<path d="M10 4v6L5 18.500A1.200 1.200 0 0 0 6 20h12a1.200 1.200 0 0 0 1-1.500L14 10V4M8.500 4h7M8 15h8"/>',
    money: '<rect x="3.500" y="6.500" width="17" height="11" rx="2"/><circle cx="12" cy="12" r="2.500"/>',
    target: '<circle cx="12" cy="12" r="8.500"/><circle cx="12" cy="12" r="4.500"/><path d="M12 12h.01"/>',
    wall: '<path d="M4 6h16v12H4zM4 12h16M12 6v6M8 12v6M16 12v6"/>',
    dice: '<rect x="4.500" y="4.500" width="15" height="15" rx="3"/><path d="M9 9h.01M15 15h.01M12 12h.01M15 9h.01M9 15h.01"/>',
    ban: '<circle cx="12" cy="12" r="8.500"/><path d="M6 6l12 12"/>',
    crown: '<path d="M4 8l4 4 4-7 4 7 4-4-1.500 10h-13z"/>',
    cup: '<path d="M8 4h8v6a4 4 0 0 1-8 0zM8 6H4.500c0 3 1.500 4.500 3.800 4.500M16 6h3.500c0 3-1.500 4.500-3.800 4.500M12 14v4M8.500 20h7M9.500 18h5"/>',
    medal: '<circle cx="12" cy="14.500" r="5"/><path d="M9.500 10L7 4M14.500 10L17 4M11 13.500l1.200-.8v4"/>',
    shirt: '<path d="M9 4L4 7l1.500 4L8 10v10h8V10l2.500 1L20 7l-5-3a3 3 0 0 1-6 0z"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M15.500 15.500L20 20"/>',
    bolt: '<path d="M13 3L6 13.500h5L10.500 21 18 10.500h-5z"/>',
    plus: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.500v7M8.500 12h7"/>',
    versus: '<path d="M4 9h13l-3-3.500M20 15H7l3 3.500"/>',
    list: '<rect x="5" y="4" width="14" height="16" rx="2.500"/><path d="M9 9h6M9 12.500h6M9 16h3.500"/>',
    sliders: '<path d="M4 8h9M17 8h3M4 16h3M11 16h9"/><circle cx="15" cy="8" r="2"/><circle cx="9" cy="16" r="2"/>',
    pin: '<path d="M9 4h6l-1 6 3 3.500H7L10 10zM12 13.500V20"/>',
    link: '<path d="M10 14l4-4M8.500 11.500L6 14a3 3 0 0 0 4.200 4.200l2.500-2.500M15.500 12.500L18 10a3 3 0 0 0-4.200-4.200l-2.500 2.500"/>',
    person: '<circle cx="12" cy="8" r="3.500"/><path d="M5 20c.5-4 3-6 7-6s6.500 2 7 6"/>',
    hash: '<path d="M9.500 5L8 19M16 5l-1.500 14M5 9.500h14.500M4.500 14.500H19"/>',
    up: '<path d="M4 17l5.500-5.500 3.500 3.500L20 8M15 8h5v5"/>',
    down: '<path d="M4 7l5.500 5.500L13 9l7 7M15 16h5v-5"/>',
    swap: '<path d="M19 9a7.500 7.500 0 0 0-13.500-1.500M5 4v4h4M5 15a7.500 7.500 0 0 0 13.500 1.500M19 20v-4h-4"/>',
    ok: '<circle cx="12" cy="12" r="8.500"/><path d="M8.500 12.200l2.500 2.500 4.700-5"/>',
    no: '<circle cx="12" cy="12" r="8.500"/><path d="M9 9l6 6M15 9l-6 6"/>',
    warn: '<path d="M12 4.500L3.500 19h17zM12 10v4M12 16.700h.01"/>',
    pause: '<path d="M9 6v12M15 6v12"/>',
    flag: '<path d="M6 21V4l12 4.500L6 13"/>',
    glove: '<path d="M8 20v-4l-2.500-4c-.6-1.400 1-2.200 1.900-1L9 13V6a1.200 1.200 0 0 1 2.400 0V5a1.200 1.200 0 0 1 2.400 0v1.500a1.200 1.200 0 0 1 2.400 0V15l-1 5z"/>',
    assist: '<circle cx="12" cy="12" r="8.500"/><path d="M9 16l3-8 3 8M10 13.500h4"/>',
    ask: '<circle cx="12" cy="12" r="8.500"/><path d="M9.700 9.700a2.400 2.400 0 1 1 3.300 2.200c-.7.300-1 .8-1 1.600M12 16.500h.01"/>',
    fresh: '<path d="M12 4l2 5.500 6 .500-4.500 4 1.500 6-5-3.300L7 20l1.500-6L4 10l6-.500z"/>',
    device: '<rect x="7" y="3.500" width="10" height="17" rx="2.500"/><path d="M11 17.500h2"/>',
    save: '<path d="M12 4v10M8 10.500l4 4 4-4M5 19h14"/>',
    folder: '<path d="M4 18V6h5.500l2 2.500H20V18z"/>',
    box: '<path d="M4 5h16v4H4zM5.500 9v10h13V9M10 13h4"/>',
    fire: '<path d="M12 3.500c.5 3.500 5.500 5.500 5.500 10.500a5.500 5.500 0 0 1-11 0c0-2 1-3.500 2.200-4.500.3 1.500 1 2.300 2 2.500C10 8.500 10.500 6 12 3.500z"/>',
    shield: '<path d="M12 4l7 2.500V12c0 4-3 6.700-7 8-4-1.300-7-4-7-8V6.500z"/>',
    home: '<path d="M4 11.500L12 5l8 6.500M6.500 10v9h11v-9"/>',
    away: '<path d="M4 12h15M13.500 6.500L19 12l-5.500 5.500"/>',
    equal: '<path d="M6 9.500h12M6 14.500h12"/>',
    ruler: '<path d="M4 19V5l15 14zM8 15v-2.500L10.700 15z"/>',
    foul: '<path d="M4 13h7l2.500-3 6 1.500L16 18H4zM8 6v3M12 5v2"/>',
    // the HAWK badge itself, filled: the outline version read as a plain shield
    hawk: '<path transform="translate(1.5 1.2) scale(.328)" fill="currentColor" stroke="none" fill-rule="evenodd" d="M32 1 62 10V36C62 50 48 60 32 63 16 60 2 50 2 36V10ZM32 15 28 21 32 25 36 21ZM30 27 6 17 13 26 6 28 16 34 30 39ZM34 27V39L48 34 58 28 51 26 58 17ZM28 42 32 54 36 42 32 45Z"/>',
    puzzle: '<path d="M5 9h4a2 2 0 1 1 4 0h5v4a2 2 0 1 0 0 4v3H5z"/>',
    whistle: '<circle cx="9" cy="14" r="5"/><path d="M9 9h11v3.500h-6M12 4v2"/>',
    screen: '<rect x="4" y="6" width="16" height="11" rx="2"/><path d="M9 20h6"/>',
  };
  const M = {
    "📅": "cal", "🗓": "cal", "⚽": "ball", "🥅": "net", "📊": "bars", "🏦": "vault", "📶": "stack",
    "🎟": "ticket", "🧾": "list", "🔔": "bell", "🔕": "belloff", "📝": "pen", "✏": "pen", "⚖": "scale",
    "🤖": "spark", "🧠": "spark", "🌍": "globe", "🌎": "globe", "🌐": "globe", "🔧": "tool", "⏳": "clock",
    "⏱": "clock", "🕒": "clock", "🏷": "tag", "🧪": "flask", "💷": "money", "💰": "money", "🎯": "target",
    "🧱": "wall", "🎲": "dice", "🚫": "ban", "👑": "crown", "🏆": "cup", "🥇": "medal", "🥈": "medal",
    "🏅": "medal", "👕": "shirt", "🔍": "search", "⚡": "bolt", "🩹": "plus", "⚔": "versus", "📋": "list",
    "📜": "list", "⚙": "sliders", "📌": "pin", "🔗": "link", "👤": "person", "🧑‍⚖": "whistle", "🔢": "hash",
    "📈": "up", "📉": "down", "🔄": "swap", "✅": "ok", "❌": "no", "✖": "no", "⚠": "warn", "⏸": "pause",
    "🚩": "flag", "🧤": "glove", "🅰": "assist", "❓": "ask", "🆕": "fresh", "✚": "plus", "📲": "device",
    "💾": "save", "📥": "save", "📂": "folder", "🗄": "box", "🔥": "fire", "🎉": "cup", "🛡": "shield",
    "🏠": "home", "✈": "away", "🤝": "equal", "📐": "ruler", "🥊": "foul", "🦅": "hawk", "🧩": "puzzle",
    "📺": "screen",
  };
  const CARD = { "🟨": "#f0c93d", "🟥": "#e5384f" };
  // longest first, so the referee's joined emoji is not read as a scale
  const RE = new RegExp("(" + [...Object.keys(M), ...Object.keys(CARD)]
    .sort((a, b) => b.length - a.length).join("|") + ")\\uFE0F?", "gu");
  const SKIP = new Set(["SCRIPT", "STYLE", "TEXTAREA", "OPTION", "SELECT", "TITLE", "svg"]);

  const tpl = {};
  function icon(ch) {
    if (!tpl[ch]) {
      const s = document.createElement("span");
      s.className = CARD[ch] ? "ico ico-card" : `ico i-${M[ch]}`;   // the name lets the sheet colour it
      s.setAttribute("aria-hidden", "true");
      s.innerHTML = CARD[ch]
        ? `<svg viewBox="0 0 24 24"><rect x="6.5" y="4" width="11" height="16" rx="2" fill="${CARD[ch]}"/></svg>`
        : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[M[ch]]}</svg>`;
      tpl[ch] = s;
    }
    return tpl[ch].cloneNode(true);
  }

  function text(n) {
    const v = n.data;
    RE.lastIndex = 0;
    if (!v || !RE.test(v)) return;
    const p = n.parentNode;
    if (!p || SKIP.has(p.nodeName) || p.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
    const f = document.createDocumentFragment();
    let at = 0;
    v.replace(RE, (all, ch, i) => {
      if (i > at) f.append(v.slice(at, i));
      f.append(icon(ch));
      at = i + all.length;
      return all;
    });
    if (at < v.length) f.append(v.slice(at));
    p.replaceChild(f, n);
  }
  function sweep(root) {
    if (root.nodeType === 3) return text(root);
    if (root.nodeType !== 1 || SKIP.has(root.nodeName)) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const all = [];
    while (w.nextNode()) all.push(w.currentNode);
    all.forEach(text);
  }

  sweep(document.body);
  // runs before the next paint, so nobody sees the emoji first
  new MutationObserver((ms) => {
    for (const m of ms) {
      if (m.type === "characterData") text(m.target);
      else for (const n of m.addedNodes) if (n.isConnected) sweep(n);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
})();
