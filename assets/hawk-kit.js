/* ===========================================================================
   Club colours: 365Scores' own, with the badge as the second opinion.

   365Scores sends a home and an away colour for every club, in the payload the
   page already loads. Where that is a real colour it is used. Where it is
   plain white or black (how it publishes most striped shirts) the colour is
   sampled from the crest instead, which works because its image host sends
   CORS headers. If neither gives an answer, that side keeps HAWK's own gold
   or navy.

   Everything is lightened until it reads on black, and when two clubs look
   alike the away side switches to its away shirt.

   Usage: HAWKKit.paint(homeCrest, awayCrest, homeColors, awayColors)
   sets --hc / --ac (the colours) and --hk / --ak (ink on them) on <html>.
   =========================================================================== */
(() => {
  "use strict";
  const HOME = "#d4a94e", AWAY = "#6b8fe0", WHITE = "#eceef2";
  const KEY = "hawk.kit";

  /* The clubs 365Scores' own colour does not settle, by 365Scores club id.
     WHITES play in white: 365Scores and ESPN both say so. FIX is for a striped
     or two-tone shirt published as plain white whose badge misreads too.
     Checked by eye against a sheet of 293 clubs on 26 Dec 2026. */
  const WHITES = new Set([3, 23, 28, 36, 114, 118, 120, 116,     // Derby, Preston, Swansea, Leeds, Spurs, Bolton, Fulham, Newcastle
    131, 135, 139, 156, 174, 226, 229,                           // Real Madrid, Sevilla, Valencia, Elche, Rayo, Juventus, Udinese
    338, 349, 350, 358, 7171, 465, 469, 476,                     // Stuttgart, Gladbach, Koln, Augsburg, Leipzig, Lyon, Marseille, Auxerre
    762, 889, 947, 11172]);                                      // St. Mirren, Guimaraes, Besiktas, Famalicao
  const FIX = {
    10: "#3f74e0",                                   // Crystal Palace, blue and red
    132: "#2f74e4", 134: "#e5333d",                  // Barcelona, Atletico Madrid
    148: "#3378f0", 152: "#5ab0ee",                  // Deportivo, Malaga
    308: "#ed7212", 7573: "#3bb56a",                 // Venezia, Moreirense
    702: "#e5333d", 706: "#e5333d",                  // Sparta Rotterdam, Willem II
  };

  /* ---------------------------------------------------------- colour maths */
  const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
  const hex = (c) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = (h) => { const [r, g, b] = rgb(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const chroma = (h) => { const c = rgb(h); return (Math.max(...c) - Math.min(...c)) / 255; };
  const toHsl = (h) => {
    const [r, g, b] = rgb(h).map((v) => v / 255), x = Math.max(r, g, b), n = Math.min(r, g, b);
    const l = (x + n) / 2, d = x - n;
    if (!d) return [0, 0, l];
    const u = x === r ? ((g - b) / d) % 6 : x === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(u * 60 + 360) % 360, d / (1 - Math.abs(2 * l - 1)), l];
  };
  const fromHsl = ([h, s, l]) => {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => { const k = (n + h / 30) % 12; return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))); };
    return hex([f(0), f(8), f(4)]);
  };
  /* distance the eye agrees with (OKLab), so sky blue and royal blue count as
     different and two reds do not */
  const lab = (h) => {
    const [r, g, b] = rgb(h).map(lin);
    const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0515 * b), m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b),
      s = Math.cbrt(0.0883 * r + 0.2817 * g + 0.63 * b);
    return [0.2105 * l + 0.7936 * m - 0.0041 * s, 1.978 * l - 2.4286 * m + 0.4506 * s, 0.0259 * l + 0.7828 * m - 0.8087 * s];
  };
  const apart = (a, b) => { const p = lab(a), q = lab(b); return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); };
  const ALIKE = 0.13;

  /* the same colour, softened and then lightened until it reads on black.
     Lightening bends some of them, so those are steered back: deep blue goes
     purple, claret goes hot pink, pure yellow and green go neon. White and
     black both come out white, because grey is the draw. */
  const lift = (h) => {
    if (chroma(h) < 0.15) return WHITE;
    const c = toHsl(h), dark = c[2] < 0.4;
    let cap = 0.86;
    if (c[0] > 220 && c[0] < 250) c[0] = 218;
    else if (c[0] > 320 && c[0] < 355) { if (dark) cap = 0.45; else c[0] = 355; }
    else if (c[0] > 52 && c[0] < 70) c[0] = 50;
    else if (c[0] > 95 && c[0] < 185) cap = 0.6;
    c[1] = Math.min(cap, c[1]); c[2] = Math.max(0.5, Math.min(0.68, c[2]));
    let o = fromHsl(c);
    while (lum(o) < 0.2 && c[2] < 0.8) { c[2] += 0.01; o = fromHsl(c); }
    return o;
  };

  /* ------------------------------------------------------ reading a badge */
  let store = null;
  const load = () => {
    if (!store) { try { store = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { store = {}; } }
    return store;
  };
  const save = () => {
    try {
      const keys = Object.keys(store);
      if (keys.length > 400) keys.slice(0, keys.length - 300).forEach((k) => delete store[k]);
      localStorage.setItem(KEY, JSON.stringify(store));
    } catch { /* private window, or full */ }
  };
  const read = (url) => new Promise((resolve, reject) => {
    const im = new Image();
    im.crossOrigin = "anonymous";
    const bail = setTimeout(() => reject(new Error("timeout")), 8000);
    im.onerror = () => { clearTimeout(bail); reject(new Error("load")); };
    im.onload = () => {
      clearTimeout(bail);
      try {
        const c = document.createElement("canvas");
        c.width = im.naturalWidth; c.height = im.naturalHeight;
        const x = c.getContext("2d", { willReadFrequently: true });
        x.drawImage(im, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data, bins = new Map();
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 160) continue;                        // transparent surround
          const k = (d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | d[i + 2] >> 4;
          const e = bins.get(k) || [0, 0, 0, 0];
          e[0]++; e[1] += d[i]; e[2] += d[i + 1]; e[3] += d[i + 2]; bins.set(k, e);
        }
        /* Most badges are white fill and black outline. Those are weighted
           down so the shirt colour wins, but never to nothing: some clubs
           really do play in white. */
        const all = [...bins.values()].map(([n, r, g, b]) => {
          const h = hex([r / n, g / n, b / n]), light = (r + g + b) / n / 765;
          return { h, w: n * (chroma(h) > 0.2 ? 1 : light > 0.85 ? 0.22 : light < 0.12 ? 0.2 : 0.4) };
        }).sort((p, q) => q.w - p.w);
        if (!all.length) return reject(new Error("empty"));
        const first = all[0].h, next = all.find((e) => apart(lift(e.h), lift(first)) > ALIKE);
        resolve([first, next ? next.h : null]);
      } catch (e) { reject(e); }                               // tainted canvas
    };
    im.src = url;
  });

  /* [colour, second colour] as they should be shown, or null. Never throws.
     `official` is 365Scores' [home, away]. Its home colour is trusted when it
     IS a colour. White or black is not taken at its word, because a striped
     shirt is published as its white half (Sunderland, Atletico, Juventus), so
     those are read off the badge, and the clubs that do play in white are in
     FIX. The second colour is the official away shirt. */
  async function of(url, official) {
    const [home, away] = (official || []).map((c) => (/^#[0-9a-f]{6}$/i.test(c || "") ? c.toLowerCase() : null));
    const id = (/Competitors\/(\d+)/.exec(url || "") || [])[1];
    let first = (WHITES.has(+id) && WHITE) || FIX[id] || (home && chroma(home) >= 0.15 ? home : null), badge = null;
    if (!first && url) {
      badge = load()[url];
      if (!badge) {
        try { badge = await read(url); store[url] = badge; save(); } catch { badge = null; }
      }
    }
    first = first || (badge && badge[0]) || home;
    if (!first) return null;
    const f = lift(first);
    return [f, [away, home, ...(badge || [])].filter(Boolean).map(lift).find((c) => apart(c, f) > ALIKE) || null];
  }

  /* home keeps its own colour; away gives way when the two look alike */
  function pair(H, A) {
    const h = H ? H[0] : HOME;
    let a = A ? A[0] : AWAY;
    if (apart(h, a) < ALIKE)
      a = [A && A[1], WHITE, AWAY].find((c) => c && apart(h, c) >= ALIKE);
    return [h, a];
  }

  let turn = 0;
  async function paint(homeCrest, awayCrest, homeColors, awayColors) {
    const me = ++turn;
    const [H, A] = await Promise.all([of(homeCrest, homeColors), of(awayCrest, awayColors)]);
    if (me !== turn) return;                                   // a newer match is on the page
    const [h, a] = pair(H, A), s = document.documentElement.style;
    const ink = (c) => (lum(c) > 0.18 ? "#0c0d11" : "#fff");
    s.setProperty("--hc", h); s.setProperty("--ac", a);
    s.setProperty("--hk", ink(h)); s.setProperty("--ak", ink(a));
  }

  window.HAWKKit = { paint, of, pair };
})();
