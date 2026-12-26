/* ===========================================================================
   Club colours, read off the badge.

   HAWK stores no club colours. Each side's colour is sampled from the crest
   the page is already showing, so it matches the badge beside it and needs no
   table of 200 clubs. 365Scores' image host sends CORS headers, which is what
   makes the canvas readable; if that ever stops, or a badge will not load,
   that side keeps HAWK's own gold or navy.

   Brought back from the old builder (deleted 26 Oct 2026) with three things it
   did not have: colours are lightened until they read on black, two clubs that
   look alike are told apart, and FIX corrects badges that do not show the
   shirt colour.

   Usage: HAWKKit.paint(homeCrest, awayCrest)
   sets --hc / --ac (the colours) and --hk / --ak (ink on them) on <html>.
   =========================================================================== */
(() => {
  "use strict";
  const HOME = "#d4a94e", AWAY = "#6b8fe0", WHITE = "#eceef2", GREY = "#aeb4c0";
  const KEY = "hawk.kit";

  /* badges that do not show the shirt colour, by 365Scores club id. Checked by
     eye against a sheet of about 250 clubs on 26 Dec 2026. */
  const CLARET = "#b5426b", RED = "#e5333d", BLUE = "#3378f0", YELLOW = "#efd32b", GREEN = "#3bb56a";
  const FIX = {
    24: "#74bdf0", 110: "#74bdf0", 116: WHITE,       // Coventry and Man City sky blue, Newcastle
    109: CLARET, 12: CLARET, 113: CLARET,            // Aston Villa, Burnley, West Ham
    75: RED, 7549: YELLOW,                           // Wrexham, Al Nassr
    131: WHITE, 139: WHITE, 156: WHITE,              // Real Madrid, Valencia, Elche
    133: YELLOW, 143: RED, 144: RED, 174: RED,       // Villarreal, Osasuna, Athletic Bilbao, Rayo
    148: BLUE, 152: "#5ab0ee",                       // Deportivo, Malaga
    229: WHITE, 308: "#ed7212", 470: RED,            // Udinese, Venezia, Nice
    888: RED, 909: YELLOW, 7573: GREEN, 946: YELLOW, // Benfica, Estoril, Moreirense, Fenerbahce
    690: RED, 702: RED, 706: RED, 722: YELLOW,       // Ajax, Sparta Rotterdam, Willem II, Fortuna Sittard
    1170: RED, 1185: YELLOW, 1176: YELLOW, 1200: YELLOW, // Standard, Sint-Truiden, Westerlo, Beveren
    1788: CLARET, 762: WHITE, 767: BLUE, 14989: RED, // Sparta Praha, St. Mirren, St. Johnstone, Hamrun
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
     A deep blue turns purple as it is lightened, so it is nudged back. */
  const lift = (h) => {
    if (chroma(h) < 0.15) return lum(h) < 0.1 ? GREY : WHITE;
    const c = toHsl(h);
    if (c[0] > 220 && c[0] < 250) c[0] = 218;
    c[1] = Math.min(c[0] > 95 && c[0] < 175 ? 0.6 : 0.86, c[1]);   // full green is neon
    c[2] = Math.max(0.5, Math.min(0.68, c[2]));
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

  /* [colour, second colour] as they should be shown, or null. Never throws. */
  async function of(url) {
    if (!url) return null;
    let k = load()[url];
    if (!k) {
      try { k = await read(url); } catch { return null; }
      store[url] = k; save();
    }
    const fix = FIX[(/Competitors\/(\d+)/.exec(url) || [])[1]], first = lift(fix || k[0]);
    return [first, k.filter(Boolean).map(lift).find((c) => apart(c, first) > ALIKE) || null];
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
  async function paint(homeCrest, awayCrest) {
    const me = ++turn;
    const [H, A] = await Promise.all([of(homeCrest), of(awayCrest)]);
    if (me !== turn) return;                                   // a newer match is on the page
    const [h, a] = pair(H, A), s = document.documentElement.style;
    const ink = (c) => (lum(c) > 0.18 ? "#0c0d11" : "#fff");
    s.setProperty("--hc", h); s.setProperty("--ac", a);
    s.setProperty("--hk", ink(h)); s.setProperty("--ak", ink(a));
  }

  window.HAWKKit = { paint, of, pair };
})();
