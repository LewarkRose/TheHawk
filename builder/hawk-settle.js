/* HAWK settle — reads a finished match from 365Scores and marks each HAWK leg
 * won or lost. Shared by the Vault (auto-settle, closing prices) and by
 * engine/grade.mjs, which grades HAWK's predictions for every match on
 * GitHub. Works in a browser and in Node 18+ (it only needs fetch).
 *
 *   HawkSettle.fetchMatchFacts(gameId) -> what happened (cached once finished)
 *   HawkSettle.legResult(leg, facts)   -> 'won' | 'lost' | 'void' | 'unknown'
 *   HawkSettle.closingPrice(leg, facts) -> Bet365's last price before kick-off
 */
(function (g) {
  "use strict";
  const S365 = "https://webws.365scores.com/web";
  const S365_PARAMS = { appTypeId: 5, langId: 1, timezoneName: "Europe/London", userCountryId: -1 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function s365(path, params) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(`${S365}/${path}/?${new URLSearchParams({ ...S365_PARAMS, ...params })}`);
        if (r.ok) return await r.json();
        if (r.status < 500 && r.status !== 429) return null;
      } catch (e) { /* throttled replies can arrive without CORS headers — wait and retry */ }
      await sleep(800 * (attempt + 1));
    }
    return null;
  }

  const facts = {};   // 365Scores game id -> what happened (finished games only)
  /* WHICH FEED FIELD EACH PLAYER LEG READS.

     `countOf` turns a missing value into 0, and legResult only ever answered
     "unknown" when the stat KEY was unrecognised -- never when the VALUE was
     absent. So for any player who took the field, a stat nobody counted
     settled as zero, and "1+ tackles" graded as a loss.

     Measured on the live board 2026-11-29. Player props in cup competitions:
     14,175 legs, said 35.0%, landed 19.5% -- off by 15.5 points. In the
     leagues, 112,757 legs, said 34.7%, landed 34.6%, off by a tenth. Team
     markets in the very same cup matches are off by 0.07. It was never about
     cup football being unpredictable; 365Scores publishes no per-player counts
     for ties against lower-division clubs, and every prop on them went down as
     a loss. FA Cup props said 32% and landed 8%.

     Not cosmetic either: abTally and slopeTally in grade.mjs run on every
     won/lost leg, so those false losses were feeding the learning gate and
     quietly pushing it to shrink player-prop chances across the model.

     `booked` reads the card events rather than a stat line, so it needs no
     field and is never withheld. */
  const STAT_FIELDS = {
    shots: ["Total Shots"], sot: ["Shots On Target"], score: ["Goals"],
    assist: ["Assists"], soa: ["Goals", "Assists"], booked: [],
    fouls: ["Fouls Made"], fouled: ["Was Fouled"], tackles: ["Tackles Won"],
    offsides: ["Offsides"], saves: ["Goalkeeper Saves"],
  };
  /* Counted in THIS match, by anybody? Presence is the test, not a non-zero
     value: a feed that writes "0" for every player HAS counted it, and those
     zeros are real results that must still settle. Only a field omitted for
     everyone who played means nobody was counting, and then the honest answer
     is that the leg cannot be judged -- which grade.mjs skips and the Vault
     leaves open, rather than recording a loss that never happened.

     MEASURED 2026-12-01, because an audit raised the obvious worry: a goalless
     match has nobody with a goal, so does this void every "to score" leg -- all
     of them guaranteed LOSERS -- and bias the record upward?

     It does not. 3,113 players with 60+ minutes, across 368 finished matches in
     30 competitions, counting how often each field has a row at all:

       Goals, Assists, Total Shots, Fouls Made, Was Fouled, Offsides
         a row on all 3,113, and 90% / 92% / 45% / 44% / 46% / 89% of those
         rows say zero. The feed writes the zero. So countedIn is true in a
         0-0 and the losers settle as losses.
       Shots On Target (853 rows) and Tackles Won (1,584 rows)
         NOT ONE row anywhere says zero. Those two are omitted exactly when the
         value is zero, so a missing row means he had none and countOf's 0 is
         the right answer, not a guess.

     At match level the guard fired on 11 of 368 matches (3.0%) -- all of them
     thin-feed cup ties with no per-player box score at all, which is the case
     it was built for. Goals and Assists: 0 of 368. */
  function countedIn(f, field) {
    for (const sd of ["home", "away"]) {
      for (const p of (f.players && f.players[sd]) || []) {
        if (!(p.minutes > 0)) continue;
        const v = p.stats ? p.stats[field] : undefined;
        if (v != null && v !== "") return true;
      }
    }
    return false;
  }

  const countOf = (v, total = false) => {
    if (v == null || v === "") return 0;
    const m = /^(\d+)\s*\/\s*(\d+)/.exec(String(v));
    if (m) return +(total ? m[2] : m[1]);   // "2/3 (67%)": won / attempted
    const n = parseFloat(v);
    return isNaN(n) ? 0 : n;
  };

  async function fetchMatchFacts(gameId) {
    if (facts[gameId]) return facts[gameId];
    const d = await s365("game", { gameId });
    const game = d && d.game;
    if (!game) return null;
    if (/postpon|cancel|abandon|suspend/i.test(game.statusText || "")) return (facts[gameId] = { finished: true, off: game.statusText });
    if (game.statusGroup !== 4) return { finished: false };
    const st = await s365("game/stats", { games: gameId });
    const homeId = game.homeCompetitor.id, awayId = game.awayCompetitor.id;
    const stage = (id) => (game.stages || []).find((s) => s.id === id);
    const s90 = stage(9) || stage(1), ht = stage(7);
    const regular = (e) => e.stageId == null || e.stageId === 7 || e.stageId === 9;   // 1st and 2nd half, not extra time
    const events = (game.events || []).filter((e) => e.eventType && regular(e));
    const goals = events.filter((e) => e.eventType.id === 1).sort((a, b) => (a.order || 0) - (b.order || 0));
    const cardEvents = events.filter((e) => /card/i.test(e.eventType.name || ""));
    const team = {}, tackles = [0, 0];
    for (const s of (st && st.statistics) || []) {
      const side = s.competitorId === homeId ? 0 : s.competitorId === awayId ? 1 : -1;
      if (side >= 0) (team[s.name] ||= [null, null])[side] = countOf(s.value);
      if (side >= 0 && s.name === "Tackles Won") tackles[side] = countOf(s.value, true);   // won or not
    }
    // Bet365's Early Payout: a Full Time Result leg is paid once that team has
    // been 2 goals ahead in normal time (only trusted when the goals add up).
    const ft90 = s90 ? [s90.homeCompetitorScore, s90.awayCompetitorScore] : [game.homeCompetitor.score, game.awayCompetitor.score];
    /* "JUST ENDED" IS NOT A SCORE YET. 365Scores publishes the End of 90
       Minutes stage the moment the whistle goes and fills its score in a
       minute or two later; until then it carries -1/-1, which is its "nothing
       here" sentinel and not a number. statusGroup is already 4, so every
       check above waves the match through, and -1 is a perfectly good number
       to compare against: Brentford Over 0.5 Goals read -1 > 0.5, settled
       LOST, and the match had finished 0-2 to Brentford. Fulham v Brentford,
       12 Dec 2026, checked four minutes after full time -- the whole ticket
       would have been settled LOST had it not been corrected by hand.

       Say unknown instead of inventing one, exactly as the cards block below
       does. The match is not "finished" to us until we can read its score,
       and the next run (or the next Check results) picks it up once the feed
       catches up, which it does within minutes. */
    if (!(ft90[0] >= 0 && ft90[1] >= 0)) return { finished: false };
    let twoUp = null;
    if (goals.filter((e) => e.competitorId === homeId).length === ft90[0] && goals.filter((e) => e.competitorId === awayId).length === ft90[1]) {
      twoUp = { home: false, away: false };
      let d = 0;
      for (const e of goals) { d += e.competitorId === homeId ? 1 : -1; if (d >= 2) twoUp.home = true; if (d <= -2) twoUp.away = true; }
    }
    const pair = (name) => (team[name] && team[name][0] != null && team[name][1] != null ? team[name] : null);
    const yellow = pair("Yellow Cards"), red = pair("Red Cards") || [0, 0];
    // Card markets settle in BOOKING POINTS, not card events: a yellow is 1 and a
    // red is 2, and no player can be charged more than 3 (his first yellow, then
    // 2 for the red — the second yellow itself adds nothing). The feed hands back
    // a plain count, so a red used to score 1 here and every match with a sending
    // off was graded a card short; "Over" legs that won were settled as losers.
    // Second yellows are found from the events: a player with two yellows AND a
    // red is one of them, so a point comes back off that side's total.
    const secondYellow = [homeId, awayId].map((id) => {
      const per = new Map();
      for (const e of cardEvents) {
        if (e.competitorId !== id || e.playerId == null) continue;
        const v = per.get(e.playerId) || { y: 0, r: 0 };
        /red/i.test(e.eventType.name || "") ? v.r++ : v.y++;
        per.set(e.playerId, v);
      }
      return [...per.values()].filter((v) => v.r > 0 && v.y >= 2).length;
    });
    // Booking points from the ITEMISED card events, per player, capped at 3.
    const fromEvents = [homeId, awayId].map((id) => {
      const per = new Map();
      for (const e of cardEvents) {
        if (e.competitorId !== id) continue;
        const key = e.playerId == null ? `x${per.size}` : e.playerId;
        const v = per.get(key) || { y: 0, r: 0 };
        /red/i.test(e.eventType.name || "") ? v.r++ : v.y++;
        per.set(key, v);
      }
      return [...per.values()].reduce((a, v) => a + Math.min(3, v.y + 2 * v.r), 0);
    });
    const fromStats = yellow ? [0, 1].map((k) => yellow[k] + 2 * red[k] - secondYellow[k]) : null;
    // The team-stats line and the event list DISAGREE, and the stats under-count.
    // Measured over 106 finished matches (16 Oct 2026): 17 disagreed — 16 of them
    // with MORE cards in the events, 1 the other way. Deportivo 1-1 Levante showed
    // 2-2 in the stats against five itemised bookings including two at 90'; Lech
    // Poznan v Leverkusen showed ONE yellow against four card events. The stats
    // read like a snapshot that misses late cards. Settling on them lost "Over"
    // legs that had won — and won "Under" legs that had lost.
    //
    // Neither feed is authoritative, but both fail the same way: by OMITTING a
    // card, never by inventing one. So take the higher per side. In those 106
    // matches there was not one where the two disagreed in opposite directions
    // across the two sides, so this never counts a card twice.
    /* "NO CARD DATA" AND "NO CARDS" ARE OPPOSITE ANSWERS — the same distinction
       `reds` below already makes, and which this line did not.

       `fromEvents` is always an array: [0, 0] when the event list carries no
       card events, which is identical to the value a genuine goalless-booking
       match produces. So a competition whose feed publishes neither a Yellow
       Cards stats row nor itemised card events settled every Over as a LOSS
       and every Under as a WIN, silently.

       Found 2026-12-01 by audit, and the board had been showing it the whole
       time. Coupe de France, Total Cards Over, 112 legs: said 39.8%, landed
       17.9% — a 22-point hole. Corners in the SAME matches read 40.4% against
       40.5%, because corners already had the unknown path this didn't. FA Cup
       -7.0, Internationals -9.5, Premier League unaffected. The model was
       never wrong about cards; the settler was inventing zeros.

       The cost of the fix is that a real 0-card match in a feed with no stats
       row now settles "unknown" instead of correctly. Football averages about
       four cards a game, so that is rare — and it is the right direction to be
       wrong in. This is the team-market twin of the prop bug at the top of
       this file. */
    const cardsCounted = !!fromStats || cardEvents.length > 0;
    const cards = !cardsCounted ? null
      : fromStats ? [0, 1].map((k) => Math.max(fromStats[k], fromEvents[k]))
      : fromEvents;
    const names = Object.fromEntries((game.members || []).map((m) => [m.id, m.name]));
    const bookedIds = new Set(cardEvents.map((e) => e.playerId));
    const players = {};
    for (const [side, key] of [["home", "homeCompetitor"], ["away", "awayCompetitor"]]) {
      players[side] = (((game[key] || {}).lineups || {}).members || []).map((m) => {
        const stats = Object.fromEntries((m.stats || []).map((s) => [s.name, s.value]));
        return { id: m.id, name: names[m.id] || "", minutes: countOf(stats["Minutes"]), stats, booked: bookedIds.has(m.id) };
      });
    }
    // Substitutions in normal time: who came on for whom (Bet365's Sub On Play On).
    const replacedBy = {};
    for (const e of events) if (/substitution/i.test(e.eventType.name || "")) for (const off of e.extraPlayers || []) replacedBy[off] = e.playerId;
    // Closing prices: once a match is over, 365Scores shows each Bet365 line at
    // its last price before kick-off (the opening price is kept separately).
    // Odds are geo-gated, and 365Scores MOVES which userCountryId serves which book.
    // This asked country 21 alone, which served Bet365 once and by 2026-10-18 served
    // 365Scores instead — so every closing price came back empty and nothing said so.
    // CLV was reading 131 legs out of 822 and looked like a limit of the data.
    //
    // Try each in turn and stop at the first that actually carries Bet365, rather
    // than trusting any single id to keep meaning what it meant. Same list as
    // ODDS_COUNTRIES in engine.js; Bet365 was also live at 8, 9, 10, 13, 28 and 39.
    const closing = {};
    for (const country of [1, 21, 31, 37]) {
      try {
        const lines = await s365("bets/lines", { games: gameId, userCountryId: country });
        const b365 = new Set(((lines && lines.bookmakers) || []).filter((b) => /bet365/i.test(b.name || "")).map((b) => b.id));
        if (!b365.size) continue;   // this country serves someone else — try the next
        for (const l of (lines && lines.lines) || []) {
          if (!b365.has(l.bookmakerId)) continue;
          closing[`${l.lineTypeId}|${l.internalOptionValue ?? ""}`] = Object.fromEntries((l.options || [])
            .map((o) => [String(o.name), o.rate && o.rate.decimal]).filter(([, v]) => v > 1));
        }
        if (Object.keys(closing).length) break;
      } catch (e) { /* try the next country */ }
    }
    return (facts[gameId] = {
      finished: true, homeId,
      ft: ft90, twoUp, tackles,
      ht: ht ? [ht.homeCompetitorScore, ht.awayCompetitorScore] : null,
      first: goals.length ? (goals[0].competitorId === homeId ? "home" : "away") : null,
      corners: pair("Corners"), sot: pair("Shots On Target"), cards, players, closing, replacedBy,
    // 365Scores publishes Offsides per team in the same stats block as Corners
    // (verified on a finished match: two rows, one per competitor). Without this the
    // builder's Over/Under Offsides legs settled "unknown" every time, so they were
    // never graded and never reached the board — the learnKey they were given on
    // 2026-10-17 could not have helped on its own.
    offsides: pair("Offsides"),
    // The RAW red-card pair, which is not the same as `red` above. That one carries a
    // `|| [0, 0]` fallback because booking points need a number and a missing red is
    // nearly always none — fine for counting cards, wrong for settling the red-card
    // market, where "no data" and "no red card" are opposite answers and the fallback
    // would mark every unknown match as "no red card shown".
    //
    // Verified on five finished matches with no sendings off: the stats block still
    // carries two "Red Cards" rows reading "0", so a real zero is distinguishable
    // from a missing block. A match with no statistics at all yields null here and
    // settles "unknown", which is correct.
    reds: pair("Red Cards"),
      // who went through (To Qualify legs: extra time and penalties included)
      qualified: game.homeCompetitor.isQualified ? "home" : game.awayCompetitor.isQualified ? "away" : null,
    });
  }

  // The Bet365 line a HAWK leg is on: [365Scores line type, value, option]
  // (same mapping as engine.js; handicap values are the home side's).
  const FIXED_BOOK_LINES = { "qual:home": [39, "", "1"], "qual:away": [39, "", "2"], "res:home": [1, "", "1"], "res:draw": [1, "", "X"], "res:away": [1, "", "2"], "dc:home": [14, "", "1X"],
    "dc:away": [14, "", "X2"], "btts:yes": [12, "", "Yes"], "btts:no": [12, "", "No"], "cs:home": [144, "", "Yes"], "cs:away": [145, "", "Yes"],
    "h1res:home": [5, "", "1"], "h1res:draw": [5, "", "X"], "h1res:away": [5, "", "2"], "first:home": [7, "", "Home"], "first:away": [7, "", "Away"] };
  const LINE_TYPES = { goals: 3, corners: 137, cards: 141, h1goals: 9, sot: 139 };
  function bookLine(id) {
    if (FIXED_BOOK_LINES[id]) return FIXED_BOOK_LINES[id];
    const [kind, rest, extra] = String(id).split(":");
    if (LINE_TYPES[kind] && rest && (rest[0] === "o" || rest[0] === "u")) return [LINE_TYPES[kind], rest.slice(1), rest[0] === "o" ? "Over" : "Under"];
    if (kind === "ah" && extra) { const h = parseFloat(extra); return [11, String(rest === "home" ? h : -h), rest === "home" ? "Home" : "Away"]; }
    if (kind === "cs" && /^\d-\d$/.test(rest || "")) return [126, rest, "Yes"];
    return null;
  }
  const closingPrice = (h, f) => { const b = bookLine(h.id); return b && f.closing ? (f.closing[`${b[0]}|${b[1]}`] || {})[b[2]] || null : null; };

  const normName = (s) => String(s || "").replace(/[øØ]/g, "o").replace(/ß/g, "ss").normalize("NFKD").replace(/\p{M}/gu, "")
    .toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  function findPlayer(list, name) {
    const n = normName(name);
    if (!n) return null;
    const exact = list.filter((p) => normName(p.name) === n);
    if (exact.length === 1) return exact[0];
    const parts = n.split(" "), last = parts[parts.length - 1];
    const byLast = list.filter((p) => { const q = normName(p.name).split(" "); return q[q.length - 1] === last && (parts.length === 1 || q[0][0] === parts[0][0]); });
    if (byLast.length === 1) return byLast[0];
    const within = list.filter((p) => { const q = normName(p.name); return q && (q.includes(n) || n.includes(q)); });
    return within.length === 1 ? within[0] : null;
  }

  // 'won' | 'lost' | 'void' (player didn't play) | 'unknown' (no data)
  // opts.earlyPayout: settle Full Time Result legs the way Bet365's Early
  // Payout does (the Vault, for your bets) — not for grading HAWK's chances.
  // opts.subOn: Bet365's Sub On Play On — a player subbed off before his leg
  // landed passes it to the player who came on for him (only the sub's own
  // numbers count; a sub of the sub carries it on).
  function legResult(h, f, opts = {}) {
    const id = h.id || "", W = (c) => (c ? "won" : "lost");
    const [H, A] = f.ft, side = (s) => (s === "home" ? [H, A] : [A, H]);
    const line = (ou, value, x) => (ou === "o" ? x > value : x < value);
    let m;
    if ((m = /^p:(home|away):\d+:([a-z]+?)(\d*)$/.exec(id))) {
      const [, sd, stat, k] = m, need = +k || 1;
      const who = h.player || String(h.label || "").split(/:| to /)[0];
      const pl = findPlayer(f.players[sd] || [], who);
      if (!pl) return (f.players[sd] || []).length ? "void" : "unknown";
      if (!(pl.minutes > 0)) return "void";
      const val = (p) => { const s = p.stats;
        return { shots: countOf(s["Total Shots"]), sot: countOf(s["Shots On Target"]), score: countOf(s["Goals"]),
                  assist: countOf(s["Assists"]), soa: countOf(s["Goals"]) + countOf(s["Assists"]), booked: p.booked ? 1 : 0,
                  fouls: countOf(s["Fouls Made"]), fouled: countOf(s["Was Fouled"]), tackles: countOf(s["Tackles Won"], true),
                  offsides: countOf(s["Offsides"]), saves: countOf(s["Goalkeeper Saves"]) }[stat]; };
      let v = val(pl);
      if (v === undefined) return "unknown";
      /* He fell short — but was anybody counting? Only a leg that MISSES needs
         this: one already past its line is settled by evidence in hand, and a
         man with two goals scored them whether or not the feed bothered with
         assists. Generalises the tackles guard twenty lines below, which has
         asked exactly this question about one stat since it was written. */
      if (v < need) {
        const fields = STAT_FIELDS[stat];
        if (!fields) return "unknown";
        for (const fld of fields) if (!countedIn(f, fld)) return "unknown";
      }
      if (opts.subOn && v < need && f.replacedBy) {
        const list = f.players[sd] || [];
        let cur = pl;
        for (let hop = 0; hop < 5 && f.replacedBy[cur.id]; hop++) {
          const nx = list.find((p) => p.id === f.replacedBy[cur.id]);
          if (!nx) break;
          cur = nx;
          if (val(cur) >= need || f.replacedBy[cur.id] == null) break;
        }
        if (cur !== pl) return W(val(cur) >= need);
      }
      const s = pl.stats;
      // 365Scores names a player's tackles only once he's won one; Bet365 also
      // counts the ones that lost the ball. If his team has tackles nobody is
      // named for, some may be his — HAWK can't tell, so it doesn't guess.
      if (stat === "tackles" && v < need && s["Tackles Won"] == null && f.tackles) {
        const sideIdx = sd === "home" ? 0 : 1;
        const named = (f.players[sd] || []).reduce((a, p) => a + countOf(p.stats["Tackles Won"], true), 0);
        if (f.tackles[sideIdx] > named) return "unknown";
      }
      return W(v >= need);
    }
    if ((m = /^qual:(home|away)$/.exec(id))) return f.qualified ? W(f.qualified === m[1]) : "unknown";
    if ((m = /^res:(home|away)$/.exec(id)) && opts.earlyPayout && f.twoUp && f.twoUp[m[1]]) return "won";
    if ((m = /^res:(home|draw|away)$/.exec(id))) return W(m[1] === "home" ? H > A : m[1] === "away" ? A > H : H === A);
    if ((m = /^dc:(home|away)$/.exec(id))) return W(m[1] === "home" ? H >= A : A >= H);
    if ((m = /^goals:([ou])([\d.]+)$/.exec(id))) return W(line(m[1], +m[2], H + A));
    if ((m = /^btts:(yes|no)$/.exec(id))) return W((H > 0 && A > 0) === (m[1] === "yes"));
    if ((m = /^team:(home|away):o([\d.]+)$/.exec(id))) return W(side(m[1])[0] > +m[2]);
    if ((m = /^cs:(home|away)$/.exec(id))) return W(side(m[1])[1] === 0);
    if ((m = /^cs:(\d+)-(\d+)$/.exec(id))) return W(H === +m[1] && A === +m[2]);
    if ((m = /^wtn:(home|away)$/.exec(id))) { const [gf, ga] = side(m[1]); return W(gf > 0 && ga === 0); }
    if ((m = /^margin:(home|away):(\d)$/.exec(id))) { const [gf, ga] = side(m[1]); return W(+m[2] === 3 ? gf - ga >= 3 : gf - ga === +m[2]); }
    if ((m = /^ah:(home|away):([+-][\d.]+)$/.exec(id))) { const [gf, ga] = side(m[1]); return W(gf - ga + parseFloat(m[2]) > 0); }
    if ((m = /^first:(home|away)$/.exec(id))) return W(f.first === m[1]);
    if ((m = /^h([12])(res|goals):(.+)$/.exec(id))) {
      if (!f.ht) return "unknown";
      const [hh, ha] = m[1] === "1" ? f.ht : [H - f.ht[0], A - f.ht[1]];
      if (m[2] === "res") return W(m[3] === "home" ? hh > ha : m[3] === "away" ? ha > hh : hh === ha);
      const gl = /^([ou])([\d.]+)$/.exec(m[3]);
      return gl ? W(line(gl[1], +gl[2], hh + ha)) : "unknown";
    }
    // `offs` is the leg-id prefix, `offsides` the facts key — the map bridges the two.
    const totals = { corners: f.corners, cards: f.cards, sot: f.sot, offs: f.offsides };
    if ((m = /^(corners|cards|sot|offs):([ou])([\d.]+)$/.exec(id))) {
      const t = totals[m[1]];
      return t ? W(line(m[2], +m[3], t[0] + t[1])) : "unknown";
    }
    if ((m = /^t(corners|cards):(home|away):([ou])([\d.]+)$/.exec(id))) {
      const t = totals[m[1]];
      return t ? W(line(m[3], +m[4], t[m[2] === "home" ? 0 : 1])) : "unknown";
    }
    // A red card anywhere in the match, either side. Both `redcard:yes` and the
    // retired `redcard:no` settle here: the Yes side is still offered and tickets
    // already placed carry the No side.
    if ((m = /^redcard:(yes|no)$/.exec(id))) {
      const r = f.reds;
      return r ? W((r[0] + r[1] > 0) === (m[1] === "yes")) : "unknown";
    }
    if ((m = /^mostcorners:(home|away)$/.exec(id))) {
      const t = f.corners;
      return t ? W(m[1] === "home" ? t[0] > t[1] : t[1] > t[0]) : "unknown";
    }
    return "unknown";
  }

  g.HawkSettle = { facts, fetchMatchFacts, legResult, closingPrice, bookLine };
})(typeof window !== "undefined" ? window : globalThis);
