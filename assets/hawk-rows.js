/* One match row, drawn the same way on Home and Scores.

   It used to live inside scores/index.html. Home needed the same row, and a
   second copy of "who is the favourite" and "is this an upset" is exactly how
   this app ends up saying two things about one match, so both pages now read
   this file and neither has its own.

   Needs builder/engine.js first. window.HAWKRows. */
(() => {
  "use strict";
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const hhmm = (iso) => { const t = Date.parse(iso || ""); return Number.isFinite(t)
    ? new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : ""; };
  // whole percentages that add up to 100
  const pc100 = (a) => {
    const v = a.map((x) => 100 * (x || 0)), r = v.map(Math.round);
    let d = 100 - r.reduce((x, y) => x + y, 0);
    while (d) { const i = v.map((x, k) => [Math.abs(x - r[k]), k]).sort((p, q) => q[0] - p[0])[0][1];
      r[i] += d > 0 ? 1 : -1; d += d > 0 ? -1 : 1; }
    return r;
  };
  // 365Scores' statusGroup: 2 not started, 3 in play, 4 finished
  const band = (g) => {
    if (g.status === 3) return "live";
    if (g.status === 4) return "done";
    const t = Date.parse(g.kickoff || "");
    return Number.isFinite(t) && t - Date.now() <= 3600e3 ? "soon" : "next";
  };

  /* A colour per competition. Decoration only: it says which league, never
     how good. The big ones sit near their own branding; the rest take one by
     name, so it is the same colour every day. */
  const HUE = { "Premier League": "#a57bff", "La Liga": "#ff6b5e", "Serie A": "#4aa3ff", "Bundesliga": "#ff5470",
    "Ligue 1": "#5fd6c4", "Champions League": "#6f8bff", "Europa League": "#ff9a4d", "Conference League": "#4fd486",
    "Championship": "#ffb45e", "FA Cup": "#ff6b7f", "EFL Cup": "#5fd68f", "Maltese Premier League": "#ff6b6b" };
  const HUES = ["#4aa3ff", "#5fd6c4", "#ff9a4d", "#a57bff", "#4fd486", "#ff7fa8", "#6f8bff", "#ffb45e"];
  const hue = (name) => HUE[name]
    || HUES[[...String(name)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length];
  const IDS = Object.assign({}, ...((window.HAWK && window.HAWK.LEAGUE_GROUPS) || []).map((g) => g.ids || {}));
  const badge = (league) => (IDS[league]
    ? `<img class="lg-b" src="https://imagecache.365scores.com/image/upload/f_png,w_68,h_68,c_limit,q_auto:eco,dpr_2,d_Competitions:default.png/v3/Competitions/${
      encodeURIComponent(IDS[league])}" alt="" onerror="this.remove()">` : "");

  /* ===================================================== HAWK's picks
     Two places one can come from, and the later one wins:

     1. data/predictions.json, written by the data build. It covers matches
        within 14 hours and refreshes about every two, when GitHub runs it.
     2. A re-pick made HERE, in the last hour before kick-off, because that
        build routinely misses the hour in which the line-ups land and the
        prices move. It runs the same engine the match page runs.

     A re-pick is kept on this device so the finished row marks the pick you
     were actually shown. HAWK's official record (the Board) is still graded on
     the saved one. A re-pick is never made or used after kick-off. */
  const KEY = "hawk.repick", FRESH = 20 * 60e3, HOUR = 3600e3, MAX = 6;
  let saved = {}, again = {}, busy = false, loaded = 0;
  try { again = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { again = {}; }

  async function load() {
    if (loaded && Date.now() - loaded < 5 * 60e3) return;
    try {
      const r = await fetch("../data/predictions.json", { cache: "no-store" });
      if (!r.ok) return;
      const j = await r.json();
      saved = j.matches || j.m || {};
      savedAt = Date.parse(j.updated || "") || 0;
      loaded = Date.now();
    } catch { /* keep whatever we had */ }
  }
  let savedAt = 0;
  const pick = (id) => {
    const a = again[String(id)], s = saved[String(id)] || null;
    // a build that ran after the re-pick, and before kick-off, knows more
    if (a && !(s && savedAt > a.at && savedAt < a.ko)) return a;
    return s;
  };

  async function repick(games, done) {
    if (busy || document.hidden || !window.HAWK || !window.HAWK.match) return;
    const now = Date.now();
    const due = games.filter((g) => {
      const ko = Date.parse(g.kickoff || "");
      if (!Number.isFinite(ko) || ko <= now || ko - now > HOUR) return false;
      if (g.status === 3 || g.status === 4) return false;
      const a = again[String(g.id)];
      return !(a && now - a.at < FRESH);
    }).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff)).slice(0, MAX);
    if (!due.length) return;
    busy = true;
    try {
      for (const g of due) {
        const ko = Date.parse(g.kickoff);
        try {
          const m = await window.HAWK.match(g.league, g.id, true);
          const p = m && m.probs;
          if (p && p.home > 0 && Date.now() < ko) {
            // what it said before the last hour, kept from the first re-pick on
            const a0 = again[String(g.id)], s0 = saved[String(g.id)];
            const from = (a0 && a0.from) || (s0 && s0.probs
              ? { home: s0.probs.home, draw: s0.probs.draw, away: s0.probs.away } : null);
            again[String(g.id)] = { from, probs: { home: p.home, draw: p.draw, away: p.away },
              level: m.upset ? m.upset.level : null, at: Date.now(), ko };
            for (const k of Object.keys(again)) if (Date.now() - again[k].ko > 3 * 864e5) delete again[k];
            try { localStorage.setItem(KEY, JSON.stringify(again)); } catch { /* full: memory still has it */ }
            if (done) done(g);
          }
        } catch { /* no price yet: the saved pick stands */ }
        await new Promise((r) => setTimeout(r, 400));        // let the page breathe
      }
    } finally { busy = false; }
  }

  /* What HAWK says about a match, worked out once for every row.
     Under 40%, or within 5 points of the other side, nobody is favourite. */
  const lean = (p) => {
    const v = pc100([p.home, p.draw, p.away]), top = v.indexOf(Math.max(...v));
    return { v, top, toss: v[top] < 40 || (top !== 1 && Math.abs(v[0] - v[2]) <= 5) };
  };
  function say(g) {
    const pr = pick(g.id), p = pr && pr.probs;
    if (!p) return null;
    const { v, top, toss } = lean(p);
    /* "was …" only when the last hour really changed something: a different
       side, into or out of a toss-up, or the same side by three points. */
    const f = pr.at && pr.from ? lean(pr.from) : null;
    const was = f && (f.top !== top || f.toss !== toss || Math.abs(f.v[f.top] - v[top]) >= 3) ? f : null;
    const dogHome = (p.home || 0) < (p.away || 0);
    const lv = Number.isFinite(pr.level) ? pr.level : null;
    return { p, v, top, toss, was, lv, dogHome, at: pr.at || 0,
      dog: dogHome ? g.home : g.away,
      notLose: Math.round(100 * ((dogHome ? p.home : p.away) + (p.draw || 0))) };
  }

  const SHORT = { "Manchester United": "Man United", "Manchester City": "Man City", "Nottingham Forest": "Forest",
    "Newcastle United": "Newcastle", "Leeds United": "Leeds", "Borussia Dortmund": "Dortmund",
    "Borussia Mönchengladbach": "Gladbach", "Bayer Leverkusen": "Leverkusen", "Paris Saint-Germain": "PSG",
    "Atlético Madrid": "Atlético", "Atletico Madrid": "Atlético", "Eintracht Frankfurt": "Frankfurt" };
  const nm = (n) => SHORT[n] || n;
  const UPSET = ["", "", "High: the favourite is beatable here",
    "Very high: HAWK rates the underdog's chances well above the price"];

  // the badge itself, not an emoji: small, gold, and recognisably HAWK
  const MARK = `<svg class="mr-hk" viewBox="0 0 64 64" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M32 1 62 10V36C62 50 48 60 32 63 16 60 2 50 2 36V10ZM32 15 28 21 32 25 36 21ZM30 27 6 17 13 26 6 28 16 34 30 39ZM34 27V39L48 34 58 28 51 26 58 17ZM28 42 32 54 36 42 32 45Z"/></svg>`;

  // the minute mark blinks like a clock's colon; "HT" has none and stays still
  const clock = (c) => { const t = esc(c || "Live"); return t.endsWith("'") ? `${t.slice(0, -1)}<i class="ap">'</i>` : t; };

  function row(g, { tools = "" } = {}) {
    const b = band(g), [sh, sa] = g.score || [];
    // before kick-off the feed can carry -1/-1, which is not a score
    const have = (b === "live" || b === "done") && sh >= 0 && sa >= 0;
    const href = `${b === "live" ? "../live/" : "../match/"}?league=${
      encodeURIComponent(g.league || "")}&id=${encodeURIComponent(g.id)}`;
    const crest = (u) => (u ? `<img src="${esc(u)}" alt="" loading="lazy" onerror="this.remove()">` : "");
    const s = say(g);
    let bar = "", left = "", right = "";
    if (s) {
      const { p, v, top } = s;
      const tip = `HAWK before kick-off: ${esc(g.home)} ${v[0]}% · draw ${v[1]}% · ${esc(g.away)} ${v[2]}%`;
      bar = `<span class="mr-bar" title="${tip}"><i class="h" style="flex:${p.home || 0}"></i><i class="d" style="flex:${
        p.draw || 0}"></i><i class="a" style="flex:${p.away || 0}"></i></span>`;
      const who = [nm(g.home), "Draw", nm(g.away)][top];
      const over = b === "done" && have;
      left = `<span class="mr-pick" title="${tip}">${MARK}${over ? "<i>said</i>" : ""}<b>${
        s.toss && !over ? "Toss-up" : `${esc(who)} ${v[top]}%`}</b>${
        s.at && b !== "live" && !over ? `<i class="re" title="HAWK picked again in the last hour before kick-off">updated ${hhmm(new Date(s.at).toISOString())}</i>${
          s.was ? `<i class="was">was ${s.was.toss ? "Toss-up" : `${esc([nm(g.home), "Draw", nm(g.away)][s.was.top])} ${s.was.v[s.was.top]}%`}</i>` : ""}` : ""}</span>`;
      if (over) {
        /* A finished row reports instead of forecasting: right or wrong, in the
           open, every time. The radar is marked on its own claim, which is that
           the underdog does not LOSE, never that they win. */
        const hit = top === (sh > sa ? 0 : sh === sa ? 1 : 2);
        const alive = s.dogHome ? sh >= sa : sa >= sh;
        right = (s.lv >= 2 ? `<span class="mr-tag ${alive ? "ok" : "no"}" title="Upset radar: HAWK gave ${esc(s.dog)} ${
            s.notLose}% not to lose">⚡ ${alive ? "called it" : "missed"}</span>` : "")
          + `<span class="mr-tag ${hit ? "ok" : "no"}">${hit ? "✓ right" : "✗ wrong"}</span>`;
      } else if (s.lv >= 2) {
        right = `<span class="mr-tag up" title="Upset radar · ${esc(UPSET[s.lv] || UPSET[3])}">⚡ ${
          esc(nm(s.dog))} <b>${s.notLose}%</b> not to lose</span>`;
      }
    }
    const mid = have ? `${sh}–${sa}` : b === "done" ? "–" : hhmm(g.kickoff) || "TBC";
    const under = b === "live" ? `<small>${clock(g.clock)}</small>` : "";
    return `<a class="mr is-${b}" href="${href}">
      <span class="h${have && sh < sa ? " lost" : ""}"><span>${esc(nm(g.home))}</span>${crest(g.homeCrest)}</span>
      <span class="s"><b>${mid}</b>${under}</span>
      <span class="a${have && sa < sh ? " lost" : ""}">${crest(g.awayCrest)}<span>${esc(nm(g.away))}</span></span>
      ${bar}${left || right || tools ? `<span class="mr-l">${left}${
        right ? `<span class="mr-tags">${right}</span>` : ""}${tools ? `<span class="mr-tools">${tools}</span>` : ""}</span>` : ""}</a>`;
  }

  const section = (league, rows, side = "") => `<section class="lg-sec" style="--lc:${hue(league)}">
      <div class="lg-h">${badge(league)}<h3>${esc(league)}</h3>${side}</div>${rows}</section>`;

  window.HAWKRows = { load, pick, repick, row, section, band, hue, badge, nm, MARK };
})();
