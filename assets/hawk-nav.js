/* ===========================================================================
   The nav, injected rather than copied into five files — the whole reason the
   old builder ended up with three styling systems is that its furniture was
   pasted into each page and then edited in only some of them.

   It lists what EXISTS in the new language and nothing else. The "v1" link
   that used to sit beside My bets has gone with the page it pointed at —
   builder/index.html is deleted. The engine it shared a folder with is not
   deleted and never could be: every page here loads builder/engine.js.
   =========================================================================== */
(() => {
  "use strict";

  // every page is one folder deep, so "../" reaches the site root
  /* Five, not nine. Picks is gone — it is reached from Scores like any other
     match. A match page is somewhere you ARRIVE, by tapping a game, so it is
     not a place to set off from either. Today stays, and it is not a second
     Scores: Scores is the day's football, Today is what YOU did with it. */
  const LINKS = [
    ["today", "../today/", "Today", "📅"],
    ["scores", "../scores/", "Scores", "⚽"],
    ["acca", "../acca/", "Acca", "📶"],
    ["board", "../board/", "Board", "📊"],
    ["vault", "../vault/", "Vault", "🏦"],
  ];

  // which page we are on, from the folder name
  const here = (location.pathname.replace(/\/+$/, "").split("/").pop() || "home").toLowerCase();

  /* The crest, inline rather than an <img>, so it takes the page's own colour
     variables and can lift on hover. Same two paths as assets/hawk-mark.svg
     and favicon.svg — one shape, three places, no second drawing of it. The
     gold diamond that used to sit here was a placeholder that outstayed its
     welcome: HAWK has a mark and the site was not using it. */
  const CREST = `<svg class="crest" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <path class="sh" d="M32 1 L62 10 V36 C62 50 48 60 32 63 C16 60 2 50 2 36 V10 Z"/>
      <path class="bd" d="M32 15 L36 21 L32 25 L28 21 Z M30 27 L6 17 L13 26 L6 28 L16 34 L30 39 Z
        M34 27 L58 17 L51 26 L58 28 L48 34 L34 39 Z M28 42 L32 54 L36 42 L32 45 Z"/>
    </svg>`;

  /* MY BETS — what you have running, with the count, on every page.
     v1 carried this and the rebuild dropped it: running tickets were on
     Today and behind a filter in the Vault, so nothing anywhere told you
     two were on. It is the one number you want visible without looking
     for it, so it lives in the bar. */
  const running = () => {
    try {
      const b = JSON.parse(localStorage.getItem("hawk_bets") || "[]");
      return Array.isArray(b) ? b.filter((x) => x && x.status === "PENDING").length : 0;
    } catch { return 0; }
  };
  const myBets = (n) => `<button type="button" class="mine${n ? " on" : ""}" id="mineBtn"
      title="${n ? `${n} ticket${n === 1 ? "" : "s"} running` : "Nothing running"}"><i
      class="ic">🎟️</i><b class="tx">My bets</b>${n ? `<i class="ct">${n}</i>` : ""}</button>`;

  /* ------------------------------------------------------- the bets drawer
     v1 opened My bets beside the page rather than navigating to it, and it
     was right to: you check what is running WHILE reading a match, and a
     page jump loses the slip you were building. Swings in from the right on
     a wide screen, covers the page on a phone. */
  const money = (n) => `${n < 0 ? "−" : ""}€${Math.abs(+n || 0).toFixed(2)}`;
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const bets = () => {
    try { const b = JSON.parse(localStorage.getItem("hawk_bets") || "[]"); return Array.isArray(b) ? b : []; }
    catch { return []; }
  };
  const bank = () => { const n = parseFloat(localStorage.getItem("hawk_bankroll")); return Number.isFinite(n) ? n : null; };

  /* THE RUNNING TICKET as paper, for the drawer below, Today and Live. It is the
     Vault's ticket (betRow in vault/index.html, .rcpt.tix in hawk-clean.css)
     without the buttons; if the paper changes there, change it here.
     Labels come in raw and are escaped here. A leg is { label, state } and on
     Live also { note, now }: what has happened so far, and its chance now. A
     match heading inside an acca is { group, when }. No href: not a link. */
  const TIXMARK = `<svg viewBox="0 0 64 64" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M32 1 62 10V36C62 50 48 60 32 63 16 60 2 50 2 36V10ZM32 15 28 21 32 25 36 21ZM30 27 6 17 13 26 6 28 16 34 30 39ZM34 27V39L48 34 58 28 51 26 58 17ZM28 42 32 54 36 42 32 45Z"/></svg>`;
  const TIXLEG = { won: ["w", "✓"], lost: ["l", "✗"], void: ["v", "∅"], unknown: ["u", "?"], live: ["o n", "·"] };
  const tixBars = (id) => {
    let x = 7, at = 0, d = "";
    for (const c of String(id)) x = (x * 31 + c.charCodeAt(0)) % 2147483647;
    for (let i = 0; i < 47; i++) {
      x = (x * 48271) % 2147483647;
      const w = 1 + (x >> 8) % 3;
      if (i % 2 === 0) d += `M${at} 0h${w}v10h-${w}z`;
      at += w;
    }
    return `<svg class="tix-bars" viewBox="0 0 ${at} 10" preserveAspectRatio="none" aria-hidden="true"><path fill="currentColor" d="${d}"/></svg>`;
  };
  function ticket(b, { href, head = "Running", live = false, title, sub = "", legs = [], foot = null, gone = false }) {
    const tag = href ? "a" : "div";
    return `<${tag} class="rcpt tix run ${gone ? "lost" : "pend"}${live ? " live" : ""}"${href ? ` href="${esc(href)}"` : ""}><div class="tix-p"><div class="tix-a">
      <div class="tix-h">${TIXMARK}<b>HAWK BET TICKET</b><span>${live ? "<i></i>" : ""}${esc(head)}</span></div>
      <div class="rhd"><h4>${esc(title || "Ticket")}</h4>${sub ? `<div class="rwhen">${esc(sub)}</div>` : ""}</div>
      ${legs.length ? `<ul class="rlegs">${legs.map((l) => {
        if (l.group) return `<li class="tix-g"><b>${esc(l.group)}</b><i>${esc(l.when || "")}</i></li>`;
        const [c, m] = TIXLEG[l.state] || ["o", "·"];
        return `<li><span class="rtk ${c}">${m}</span><span class="lb">${esc(l.label)}${
          l.note ? `<small>${esc(l.note)}</small>` : ""}</span>${l.now ? `<b class="tix-w ${c}">${esc(l.now)}</b>` : ""}</li>`;
      }).join("")}</ul>` : ""}
      </div><div class="tix-b"><div class="tix-n">
        <div><span>Stake</span><b>${money(b.stake)}</b></div>
        <div><span>Price</span><b>${(+b.odds || 0).toFixed(2)}</b></div>
        <div><span>To return</span><b>${money(gone ? 0 : b.potentialReturn)}</b></div>
      </div><div class="tix-c">${tixBars(b.id)}${foot
        ? `<div><span>${esc(foot[0])}</span><b>${esc(foot[1])}</b></div>` : ""}</div></div></div></${tag}>`;
  }

  let drawer = null;
  function drawerHTML() {
    const open = bets().filter((b) => b && b.status === "PENDING");
    const atRisk = open.reduce((a, b) => a + (+b.stake || 0), 0);
    const couldWin = open.reduce((a, b) => a + (+b.potentialReturn || 0), 0);
    const bk = bank();
    return `<div class="dhd"><h4>🎟 My bets</h4>
        <button type="button" class="x" data-dclose title="Close">✕</button></div>
      ${open.length ? `<div class="dsum">
          <div><span class="k">On</span><span class="v">${money(atRisk)}</span></div>
          <div><span class="k">Could return</span><span class="v g">${money(couldWin)}</span></div>
          <div><span class="k">Bankroll</span><span class="v">${bk == null ? "—" : money(bk)}</span></div>
        </div>` : ""}
      <div class="dlist">${open.length ? open.map((b) => {
        // a Vault leg is a whole match, so an acca is printed match by match
        const groups = (b.legs || []).map((l) => ({ name: l.fixture || "",
          legs: ((l.hawk && l.hawk.legs) || []).length
            ? l.hawk.legs.map((h) => ({ label: h.label || "—", state: h.result }))
            : String(l.selection || "").split(" & ").filter(Boolean).map((t) => ({ label: t })) }));
        const acca = groups.length > 1, all = groups.flatMap((g) => g.legs);
        const done = all.filter((h) => h.state === "won").length;
        return ticket(b, { href: "../vault/?mine=1",
          title: acca ? `${groups.length} matches` : (groups[0] || {}).name,
          sub: all.length > 1 ? `${all.length} legs${done ? ` · ${done} landed` : ""}` : "",
          legs: groups.flatMap((g) => (acca ? [{ group: g.name || "Match" }] : []).concat(g.legs)) });
      }).join("") : `<p class="dnone">Nothing running. Build one from a match and it shows up here
        wherever you are.</p>`}</div>
      <div class="dft"><a class="btn ghost btn-sm" href="../vault/?mine=1">Open the Vault</a></div>`;
  }
  function toggleDrawer(on) {
    if (!drawer) {
      drawer = document.createElement("aside");
      drawer.className = "bdrawer";
      document.body.appendChild(drawer);
      drawer.addEventListener("click", (e) => { if (e.target.closest("[data-dclose]")) toggleDrawer(false); });
      addEventListener("keydown", (e) => { if (e.key === "Escape") toggleDrawer(false); });
    }
    const want = on == null ? !drawer.classList.contains("on") : on;
    if (want) drawer.innerHTML = drawerHTML();
    drawer.classList.toggle("on", want);
    document.body.classList.toggle("drawn", want);
  }

  const nav = document.createElement("nav");
  nav.className = "nav";
  nav.innerHTML = `<div class="in">
      <a class="mark" href="../home/">${CREST}Hawk</a>
      <div class="links">${LINKS.map(([k, href, label, icon]) =>
        `<a href="${href}"${k === here ? ' aria-current="page"' : ""}><i>${icon}</i>${label}</a>`).join("")}</div>
      <div class="right">
        <span id="navMine">${myBets(running())}</span>
        <a class="btn gold btn-sm" href="../scores/">Build a bet</a>
      </div>
    </div>`;
  document.body.insertBefore(nav, document.body.firstChild);

  /* The count has to follow the Vault, not a page load: placing a bet here,
     settling one in another tab, or a sync arriving all change it. */
  const refresh = () => {
    const el = nav.querySelector("#navMine");
    if (el) el.innerHTML = myBets(running());
    if (drawer && drawer.classList.contains("on")) drawer.innerHTML = drawerHTML();
  };
  addEventListener("storage", (e) => { if (e.key === "hawk_bets") refresh(); });
  nav.addEventListener("click", (e) => { if (e.target.closest("#mineBtn")) toggleDrawer(); });
  window.HAWKNav = { refresh, openBets: () => toggleDrawer(true), ticket };

  // The bell goes in the nav rather than on one page, because the alerts run on
  // every page: the switch has to be wherever you are when you want it off.
  if (window.HAWKAlerts) window.HAWKAlerts.mountBell(nav.querySelector(".right"));

  /* IS THE DATA WORKING. One dot: green when the last build is recent and
     every source in it answered AND the live feed answers this browser now;
     red otherwise. Tap it for which. Gaps that are normal (a few squads with no
     player stats) are listed but do not turn it red. */
  const feed = document.createElement("button");
  feed.type = "button";
  feed.className = "dfeed";
  feed.title = "Checking the data…";
  feed.innerHTML = "<i></i>";
  nav.querySelector(".right").appendChild(feed);
  /* Every page is a fresh load, so without this the dot went dim on each tap
     and came back seconds later. It opens on the last answer (this tab only)
     and the check below corrects it. */
  try {
    const last = sessionStorage.getItem("hawk.feed");
    if (last === "ok" || last === "no") feed.classList.add(last);
  } catch { /* private */ }
  let feedRows = [["", "Checking…"]], feedPop = null;
  const age = (iso) => {
    const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    return !(m >= 0) ? "at an unknown time" : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} hours ago`;
  };
  const paintFeed = () => {
    if (feedPop) feedPop.innerHTML = feedRows.map(([st, text]) => `<p class="${st}">${esc(text)}</p>`).join("");
  };
  /* The names in the list say what you would lose, not which website it comes
     from. The build writes its notes in its own words, so they are translated
     here; anything not listed is shown as written, with the site names softened. */
  const SOURCE = { "365Scores": "Fixtures and match stats", "football-data": "Past results and prices", "player stats": "Player stats" };
  const plain = (t) => {
    let m;
    if ((m = /^no player stats at all for (\d+) of/.exec(t))) return `${m[1]} teams have no player data`;
    if ((m = /^365Scores fixtures unavailable for ([^—]+?)( —.*)?$/.exec(t))) return `${m[1]}: matches missing${m[2] ? " (showing the last known)" : ""}`;
    if ((m = /^player history still filling in — (\d+)/.exec(t))) return `Player history still filling in (${m[1]} matches to go)`;
    if ((m = /^365Scores gave no player stats for (\d+) of/.exec(t))) return `${m[1]} matches had no player stats`;
    if (/^football-data didn't answer|^no football-data ratings/.test(t)) return "Some past results and prices are missing";
    if ((m = /^365Scores gave no competitor ids: (.+)/.exec(t))) return `Team ids missing: ${m[1]}`;
    return t.replace(/365Scores/g, "the match feed").replace(/football-data/g, "the results feed");
  };
  async function checkFeed() {
    const get = (url) => fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10000) })
      .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
    const [meta, live] = await Promise.allSettled([
      get("../data/meta.json"),
      get("https://webws.365scores.com/web/games/fixtures/?appTypeId=5&langId=1&competitions=7")]);
    const rows = [];
    const add = (ok, text) => rows.push([ok ? "ok" : "no", text]);
    add(live.status === "fulfilled", live.status === "fulfilled"
      ? "Live scores: working" : "Live scores: not working");
    const m = meta.status === "fulfilled" && meta.value;
    if (!m) add(false, "HAWK’s data files: could not be read");
    else {
      // the build runs every 2 hours but GitHub often starts it late
      add(Date.now() - Date.parse(m.generated) < 12 * 3600e3, `Updated ${age(m.generated)}`);
      for (const [name, s] of Object.entries(m.sources || {}))
        add(!!s.ok, `${SOURCE[name] || name}: ${s.ok ? "working" : "not working"}`);
      const bad = ((m.health || {}).fixtures || {}).leagues_failed || 0;
      if (bad) add(false, `${bad} league${bad === 1 ? "" : "s"} missing their matches`);
      for (const p of (m.problems || []).slice(0, 3)) rows.push(["", plain(p)]);
    }
    feedRows = rows;
    const good = !rows.some((r) => r[0] === "no");
    feed.classList.toggle("ok", good);
    feed.classList.toggle("no", !good);
    try { sessionStorage.setItem("hawk.feed", good ? "ok" : "no"); } catch { /* private */ }
    feed.title = good ? "Data is working" : "Something is wrong with the data — tap to see";
    feed.setAttribute("aria-label", feed.title);
    paintFeed();
  }
  const shutFeed = () => { if (feedPop) { feedPop.remove(); feedPop = null; } };
  feed.addEventListener("click", (e) => {
    e.stopPropagation();
    if (feedPop) return shutFeed();
    feedPop = document.createElement("div");
    feedPop.className = "dfeedpop";
    nav.querySelector(".right").appendChild(feedPop);
    paintFeed();
    checkFeed();
  });
  addEventListener("click", (e) => { if (feedPop && !feedPop.contains(e.target)) shutFeed(); });
  addEventListener("keydown", (e) => { if (e.key === "Escape") shutFeed(); });
  checkFeed();
  setInterval(checkFeed, 10 * 60000);


  /* HOW TALL THE BAR ACTUALLY IS.
     The bar is fixed and every page clears it with one padding on .hero. That
     padding used to be a guess in CSS, and a guess cannot survive the bar
     WRAPPING: on a phone the five page links take a row of their own, and on a
     360px screen — the commonest Android width there is — the mark, My bets,
     Build a bet and the bell wrap to a row as well. Measured at 360px that is
     a 126px bar under a 130px padding: four pixels, with the headline sitting
     on top of the links.
     So it is measured instead of guessed. Nothing downstream can be wrong
     about it, whatever is added to the bar later, whatever the font scaling,
     at any width. The CSS keeps a sensible fallback for the moment before this
     runs and for the case where it never does. */
  const setNavH = () => document.documentElement.style
    .setProperty("--navh", `${Math.round(nav.getBoundingClientRect().height)}px`);
  setNavH();
  if (window.ResizeObserver) new ResizeObserver(setNavH).observe(nav);
  else addEventListener("resize", setNavH);

  // transparent over the hero, lit once you have scrolled past it
  const hero = document.querySelector(".hero");
  const lit = () => nav.classList.toggle("lit", scrollY > (hero ? 60 : 10));
  lit();
  addEventListener("scroll", lit, { passive: true });
})();
