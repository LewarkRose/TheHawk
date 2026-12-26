/* HAWK engine — the browser version of the Python engine (sources.py,
 * model.py, builder.py, sim.py), so the site runs on GitHub Pages with no
 * server.
 *
 * Live, straight from the browser (these sources allow it):
 *   365Scores — fixtures, odds from 6 bookmakers, lineups, referee, table, form
 *   Polymarket — crowd prices for the match result
 * Pre-built every few hours by the GitHub Action (engine/build_data.py),
 * because StatsHub and football-data block cross-site requests:
 *   data/fixtures.json, data/profiles/<code>.json, data/players/<id>.json
 *
 * The maths mirrors the Python version; see those files for the reasoning
 * behind each constant.
 */
(function (global) {
  "use strict";

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------
  // Every competition, grouped the way the site shows them, with its 365Scores
  // id. Keep in step with COMPETITIONS in engine/sources.py (which builds the
  // data files for the same list).
  const LEAGUE_GROUPS = [
    { key: "top5", name: "Top 5", icon: "👑", ids: { "Premier League": 7, "La Liga": 11, "Serie A": 17, "Bundesliga": 25, "Ligue 1": 35 } },
    { key: "europe", name: "Europe", icon: "🏆", ids: { "Champions League": 572, "Europa League": 573, "Conference League": 7685 } },
    { key: "more", name: "More Europe", icon: "🌍", ids: { "Eredivisie": 57, "Liga Portugal": 73, "Scottish Premiership": 61, "Belgian Pro League": 98,
        "Süper Lig": 78, "Greek Super League": 84, "Austrian Bundesliga": 111, "Swiss Super League": 95, "Danish Superliga": 119, "Allsvenskan": 122,
        // Added 2026-11-01. 365Scores publishes no lineups and no player stats
        // for Malta, so this shipped as team markets only — and stopped being
        // team markets only on 12 Nov 2026, when the Malta FA turned out to send
        // CORS. The federation's XI is fetched below (MALTA'S XI, LIVE) and its
        // per-player history is built by engine/malta.py, so a Maltese page
        // prices a scorer and a booking off the right eleven.
        //
        // What it will never price is a shot, a tackle, a foul or an offside:
        // nobody in Malta counts them, the MFA's own /statistics endpoint is
        // empty on every finished match, and those rows hold null rather than
        // zero. hasShotCounts and hasExtras are what keep a null out of a leg.
        "Maltese Premier League": 5653 } },
    // The Championship alone. League One, 2. Bundesliga, Serie B, LaLiga 2 and
    // Ligue 2 were removed on 2026-10-31 — HAWK is for the leagues it is used on.
    // Those clubs still arrive through the domestic cups, which resolve them via
    // _CUP_ONLY_SH in engine/sources.py; this list is only what HAWK SHOWS.
    { key: "second", name: "Second tier", icon: "🥈", ids: { "Championship": 1 } },
    { key: "cups", name: "Cups", icon: "🏅", ids: { "FA Cup": 8, "EFL Cup": 9, "Copa del Rey": 13, "Coppa Italia": 20, "Supercoppa Italiana": 23, "DFB-Pokal": 28, "Coupe de France": 37,
        // Malta's cup, added 2026-11-01 — the one place the Challenge League
        // clubs are reachable, since that league is not in the feed at all.
        "Maltese FA Trophy": 6248 } },
    { key: "world", name: "World", icon: "🌎", ids: { "MLS": 104, "Brasileirão": 113, "Argentina Primera": 72, "Liga MX": 141, "Saudi Pro League": 649,
        "Copa Libertadores": 102, "Intercontinental Cup": 8268 } },
    // National teams. HAWK has no ratings or player files for them — those are
    // built per club league — so an international runs on the bookmakers' prices
    // alone: result and goals markets are sound, but there are no player props
    // and the corner/card lines fall back to league-average rates. See INTL.
    { key: "intl", name: "International", icon: "🌐", ids: { "World Cup": 5930, "Euro": 6316, "Nations League": 7016,
        "World Cup Qualifiers": 5421, "Copa America": 595, "Internationals": 570 } },
  ].map((g) => ({ ...g, leagues: Object.keys(g.ids) }));
  // Competitions between national teams: no club data file will ever match them.
  const INTL = new Set(["World Cup", "Euro", "Nations League", "World Cup Qualifiers", "Copa America", "Internationals"]);
  // 365Scores writes -1 for a shirt number it doesn't know, and -1 shown on a
  // player's badge looks like a rating rather than a missing number.
  const shirt = (n) => (+n > 0 ? +n : null);
  const COMPETITIONS = Object.assign({}, ...LEAGUE_GROUPS.map((g) => g.ids));
  const LEAGUES = Object.keys(COMPETITIONS);
  const S365 = "https://webws.365scores.com/web";
  // Your device's time zone (e.g. Europe/Malta), so a "day" of scores runs midnight to midnight for you.
  const LOCAL_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/London"; } catch { return "Europe/London"; } })();
  const S365_PARAMS = { appTypeId: 5, langId: 1, timezoneName: LOCAL_TZ, userCountryId: -1 };
  // Each id exposes a different bookmaker set, and 365Scores reshuffles them: 21, 31
  // and 37 served Bet365, BWIN and STS when this was written, and by 2026-10-01 they
  // served 365Scores, BWIN and STS — no Bet365 at all. PRICE_BOOK is Bet365, so every
  // leg's bookPrice silently went null, and with it the pick card, the value rows, the
  // singles, the builder's preference for priced legs and the underdog double-chance
  // swap (which needs a real price on both sides). Nothing errored; the pages just
  // quietly had nothing in them. Bet365 is still served at 1, 8, 9, 10, 13, 28 and 39,
  // all with identical coverage, so 1 goes back in front. priceBookMissing below is
  // the guard: if this happens again it says so instead of emptying the pages.
  const ODDS_COUNTRIES = [1, 21, 31, 37];
  const PM_BASE = "https://gamma-api.polymarket.com";
  const DATA_URL = new URL("../data/", document.baseURI).href;
  const PRICE_BOOK = "Bet365";

  // model.py
  const MARKET_WEIGHT = 0.7, DC_RHO = -0.10, MAX_GOALS = 10, REF_SHRINK_GAMES = 10;
  // builder.py
  const CONSENSUS_ONLY = new Set(["Betfair Exchange", "Polymarket"]);
  const CONSENSUS_WEIGHT = { "Betfair Exchange": 2.0 };
  const SNAPSHOT_WEIGHT = 0.5;
  const OPTION_TOTAL = { 14: 2.0 };
  const DEEP_MARKET_SOURCES = 5, DEEP_MARKET_WEIGHT = 0.85, MAX_LOGIT_GAP = 0.5;
  const STAT_TYPES = { 137: "corners", 141: "cards", 139: "sot" };
  // A card market settles in booking points — a yellow is 1, a red is 2 — but the
  // team data counts cards, so a red is one there. The bookmakers' own card lines
  // are already in points, so only HAWK's side of the blend needs the difference
  // added: the extra point a sending-off brings, times how often one happens
  // (about a quarter of matches across the big leagues). Without it the model
  // aims at a smaller number than the one the bet is settled on, and for matches
  // where no card line is published it is the ONLY number, so nothing corrects it.
  const RED_POINTS = 0.25;
  // sim.py
  const N_SIMS = 12000, SCAN_SIMS = 4000, PRIOR_MINUTES = 450, REST_SHARE = 0.05, XG_WEIGHT = 0.6;
  const START_PROB = { true: { Starting: 1.0, Substitute: 0.0 }, false: { Starting: 1.0, Substitute: 0.08 } };
  const SUB_APPEAR_PROB = 0.35, SUB_MINUTES = 22, DOUBTFUL_START = 0.45;
  const START_MINUTES = { F: 78, M: 82, D: 88, G: 90 }, PRIOR_STARTS = 4;
  const POSITIONS = { Goalkeeper: "G", Defender: "D", Midfielder: "M", Attacker: "F" };
  const DEFAULT_RATES = { F: [2.6, 1.0, 0.40, 0.15], M: [1.2, 0.40, 0.12, 0.20], D: [0.6, 0.18, 0.05, 0.20], G: [0, 0, 0, 0.05] };
  const STYLES = { Banker: [0.72, 0.95], Balanced: [0.55, 0.90], Punchy: [0.35, 0.78] };
  // "Stats" is Match without the result market. Result and double chance are
  // short and likely, so they win the leg scoring every time — 49 builds out of
  // 49 had one, even with "start with the favourite" turned off. That makes
  // every ticket the same shape: a favourite, then an under. Stats bans the
  // group outright so goals, cards, corners and shots have to carry the ticket.
  const FOCUS = { Mix: [2, 4], Players: [4, 2], Match: [0, 99], Stats: [0, 99] };
  const NO_RESULT = new Set(["Stats"]);
  const MAX_LEGS_PER_PLAYER = 3, MIN_LEG_P = 0.04, MAX_LEG_P = 0.97, MIN_AUTO_MINUTES = 270;
  const MATCH_TTL = 10 * 60 * 1000;
  // Extra player stats, per 90 (position averages until the data says
  // otherwise). Assists are shared out from the simulated goals; the others
  // are counted per player. Saves come from the opponent's shots on target.
  const ASSIST_SHARE = 0.72; // share of goals with an assist (top leagues ~70–75%)
  const EXTRA_STATS = ["assists", "fouls", "fouled", "tackles", "offsides"];
  const EXTRA_DEFAULTS = {
    F: { assists: 0.14, fouls: 1.2, fouled: 1.3, tackles: 0.6, offsides: 0.55 },
    M: { assists: 0.14, fouls: 1.1, fouled: 1.2, tackles: 1.6, offsides: 0.15 },
    D: { assists: 0.07, fouls: 1.0, fouled: 0.7, tackles: 1.8, offsides: 0.05 },
    G: { assists: 0.005, fouls: 0.05, fouled: 0.3, tackles: 0.02, offsides: 0 },
  };
  // Legs the auto-builder leaves out unless asked: counted per player with no
  // link to the opponent or the referee, so they're the least certain.
  const EXTRA_MARKETS = new Set(["Player Fouls Committed", "Player Fouls Won", "Player Tackles", "Player Offsides"]);
  // How much higher a player's real tackle count runs than the rate built from his
  // StatsHub history. The reason first given here — that StatsHub counts tackles WON
  // while the lines settle on challenges MADE — is wrong: sources.py reads
  // `totalTackle`, which IS challenges made, and joining the published logs against
  // 365Scores over 405 player-matches gave 562 against 564. The units were never the
  // problem. What is low is the RATE: `rates()` shrinks every per-90 towards a
  // position prior with PRIOR_MINUTES of 450, five full matches of it, and those
  // priors (1.8 a defender, 1.6 a midfielder) sit below what players actually do.
  // So the correction is real but it is compensating for shrinkage, not for a
  // mismatch in what is being counted.
  // The size of it is now measured rather than reasoned. statFit records the unscaled
  // rate against what settled, on the very legs being graded, and over 102 matches
  // wants 1.586. Two other routes agree: projecting each player's rate from his prior
  // matches in LaLiga 2 gave 1.562, and totalTackle + challengeLost over a full squad
  // gave 1.561 — a number dismissed as coincidence at the time, wrongly. 1.57 is the
  // middle of the three. Earlier attempts at this constant (1.5, then 1.4) were fitted
  // to samples that were never the graded legs, which is why they never reconciled.
  const TACKLE_SCALE = 1.57;
  // What the graded board has learned about a market is only true of the model
  // that produced it. Change how a market is worked out and the correction sitting
  // on it is measuring something that no longer exists — it would be applied on
  // top of the fix and overshoot, and since the board only ever adds, it would
  // take as many fresh legs again to wash out. Bumping the number here tells
  // grade.mjs to start that market's tally over.
  //
  //   2 — Player Tackles, 2026-09-27. StatsHub counts tackles won; the lines are
  //       settled on challenges made, so HAWK's rate ran about a third low.
  //       (That reason turned out to be wrong — see TACKLE_SCALE — but the
  //       direction was right and the reset was still the correct call.)
  //   3 — Player Tackles, 2026-10-06. TACKLE_SCALE 1.4 -> 1.57, this time measured
  //       by statFit on the graded legs themselves rather than reasoned from a
  //       sample. The v2 record (1,842 legs saying +5.8 points at z=+5.1) was
  //       measuring the 1.4 model and would overshoot if left on top of 1.57.
  //   2 — Player Offsides, 2026-10-09. The extras prior is now keyed on the position
  //       a player's record was built in rather than the one he is listed at today.
  //       The old record (5,447 legs at -1.8, z=-3.6) was measuring a model that gave
  //       a forward's offside prior to midfielders; roughly 14% of those legs were
  //       repriced, so the correction standing on them no longer describes anything.
  //   2 — the four card TOTALS markets, 2026-10-17. Not a model change but a
  //       GRADING one, which costs their record the same way: hawk-settle counted
  //       cards from 365Scores' team-stats line, and that line under-counts.
  //       Measured over 106 finished matches: 17 disagreed with the itemised card
  //       events, 16 of them with MORE cards in the events (Deportivo 1-1 Levante
  //       read 2-2 against five bookings; Lech Poznan v Leverkusen read ONE yellow
  //       against four). So ~16% of matches were graded a card or more short —
  //       "Over" legs marked lost that had won, "Under" legs marked won that had
  //       lost. The records below were built on those totals and describe a
  //       counter that no longer exists.
  //       Player to be Booked is deliberately NOT here: it settles from the card
  //       events per player, never from the team totals, so it was never wrong.
  /* BUMPED 2026-12-01 for the card markets, because what a card leg SETTLES AS
     changed underneath them.

     hawk-settle.js counted a match with no card data as a 0-0 booking match, so
     in every thin-feed competition each Over lost and each Under won. Coupe de
     France Total Cards Over read said 39.8% / landed 17.9% across 112 legs,
     while corners in the same matches sat at 40.4% / 40.5%. Those records are
     not a measurement of HAWK, they are a measurement of the bug, and
     learnShifts fits corrections to them.

     This is the case the comment below describes as justified: the derby factor
     was deliberately NOT bumped because it repriced under 2% of card legs, and
     the previous reset was justified by 14%. Here the affected share is every
     card leg in every competition whose feed is thin — and the direction is
     known and large. A stale correction standing on invented zeros would
     outlive the bug by as many legs again.

     Player to be Booked is NOT bumped: a booking leg settles off that player's
     own card row, which the same fix did not touch. */
  /* 4, not 3, for the card markets — and the bump is the FIX, not a new
     measurement. They went to 3 yesterday when the settler stopped inventing
     zeros, which restarted byKey but left T.ab holding the old era's legs, so
     the gate waved a shift through on evidence about a model that no longer
     exists. grade.mjs now clears the A/B alongside the record; this bump is
     what makes that branch run again for these six keys, since the version
     has already changed once and would otherwise match. */
  //   Player Tackles was briefly bumped to 4 on 2026-12-02 and put back the same
  //       day. The claim was that engine/sources.py had been storing tackles WON
  //       since the 31 Oct feed switch while TACKLE_SCALE was fitted to MADE.
  //       Measuring the stored rows across that date killed it: 0.918 per 90
  //       before the switch against 0.981 after, a ratio of 0.936 where a
  //       WON/MADE step would be 0.70. Nothing changed unit, so there was nothing
  //       to retire — and bumping the version would have thrown away 55,083 legs
  //       of sound record and, with it, the +0.1102 shift the walk-forward had
  //       earned at 8.3 sigma. See the long note in sources.py.
  const MODEL_VERSION = { "Player Tackles": 3, "Player Offsides": 2,
                          "Total Cards · Over": 4, "Total Cards · Under": 4,
                          "Team Cards · Over": 4, "Team Cards · Under": 4 };
  // ---------------------------------------------------------------------------
  // Derbies
  // ---------------------------------------------------------------------------
  // Measured 2026-10-24 over 3,106 finished matches (the five big leagues plus
  // the three European competitions), with cards counted from the itemised card
  // EVENTS rather than the team-stats line that under-counts. Across 62 derbies
  // the effect is almost exactly one extra card, and it hardly moves whichever
  // way it is controlled:
  //     raw, derby 5.15 v baseline 4.15   +1.00   z +3.29
  //     against those clubs' own average   +1.06   z +3.66
  //     against that referee's own average +1.00   z +3.81
  //     against both (the baseline below)  +1.01   z +3.97
  // So it is not card-prone clubs and not strict officials. It is the fixture.
  //
  // Why a multiplier and not an addition: the same 62 derbies came in at 1.229x
  // expected (z +3.70 against 1.0), and the excess grew with the base — +1.18
  // cards where expectation was 4 or more, +0.78 below it. An addition would
  // over-correct a cagey fixture and under-correct a fiery one.
  //
  // It multiplies the MODEL total only, at the same point the referee factor
  // applies, and that placement is the whole safety argument. Where Bet365
  // publishes a card line the total is 0.7 market / 0.3 model, so a market that
  // already prices the derby holds this to roughly a 5% uplift and it cannot
  // double-count. Where no card line is published the model is the only number —
  // precisely the case RED_POINTS above warns that nothing corrects.
  //
  // Nine other context factors were measured the same day and every one failed:
  // rest days (five bands, all flat), European midweek (+0.10, z +0.88 once the
  // sample doubled from a false +0.37), manager changes (346 of them, effect
  // -0.02), attendance (identical in all three bands, so no gradient), head to
  // head (r +0.04), last-5 form (r +0.118 against the season rate's +0.229, so
  // the short window is WORSE), travel distance (was this derby effect in
  // disguise — remove derbies and it falls to z +1.09), weather, and the derby
  // effect on GOALS (+0.08, z +0.37). Derbies are cardier without being cagier,
  // so this touches the card markets and nothing else.
  //
  // MODEL_VERSION is deliberately NOT bumped. Only 62 of 3,106 matches are
  // derbies, so under 2% of card legs are repriced, where the last reset was
  // justified by 14%. Throwing away corrections standing on 17,469 Player to be
  // Booked legs and some 7,500 card-total legs to fix one match in fifty would
  // cost far more than it buys.
  //
  // The list below is a football judgement and cannot be refined by the numbers:
  // at three matches per fixture against a residual spread of 2.2 cards, Chelsea
  // v Arsenal reading +2.45 and the Manchester derby reading -0.40 are both
  // noise. Add and remove on football grounds only.
  const DERBY_CARD_FACTOR = 1.23;
  // Fragments, not full names: 365Scores writes "Newcastle United", "Real Betis",
  // "Borussia Dortmund". Each one was checked against all 340 club names the feed
  // actually used across 3,106 matches, because a fragment that matches nothing
  // is a derby that silently never fires, and one that matches two clubs is worse.
  // Audited 2026-10-24, which caught: "Paris" matching Paris FC and not PSG (so
  // three "Le Classique" fixtures in the measurement were a different match
  // entirely), "Koln" missing "1. FC Köln" on the umlaut, and "Saint-Etienne"
  // missing "Saint-Étienne" on the accent.
  const DERBIES = [
    ["Manchester United", "Manchester City"], ["Arsenal", "Tottenham"],
    ["Liverpool", "Everton"], ["Liverpool", "Manchester United"],
    ["Chelsea", "Tottenham"], ["Chelsea", "Arsenal"],
    ["Newcastle", "Sunderland"], ["Aston Villa", "Birmingham"],
    ["Crystal Palace", "Brighton"], ["West Ham", "Tottenham"],
    ["Real Madrid", "Barcelona"], ["Real Madrid", "Atletico"],
    ["Atletico", "Barcelona"], ["Sevilla", "Betis"],
    ["Athletic Bilbao", "Real Sociedad"], ["Espanyol", "Barcelona"],
    // Valencia's two: Levante is the city derby, Villarreal the Derbi de la
    // Comunitat — both clubs in the Valencian Community, about 65km apart. Added
    // 2026-10-24 after Valencia v Villarreal produced 6+ cards and HAWK priced it
    // without the lift. One match is not evidence (per-fixture noise here is 2.2
    // cards wide); it is in because it is a derby, which is the only test this
    // list applies.
    ["Valencia", "Levante"], ["Valencia", "Villarreal"],
    // "Inter" alone also matches Inter Turku and Inter Escaldes, both of which
    // play European ties, so the Milan club is named in full.
    ["Inter Milan", "AC Milan"], ["Inter Milan", "Juventus"],
    ["AS Roma", "Lazio"], ["Juventus", "Torino"], ["Napoli", "AS Roma"],
    ["Genoa", "Sampdoria"],
    ["Bayern", "Dortmund"], ["Dortmund", "Schalke"],
    // "Gladbach" sits inside "Mönchengladbach" with a letter before it, and
    // "Hamburg" inside "Hamburger SV" with one after, so both are spelled the way
    // the feed does — word boundaries would otherwise miss these two entirely.
    ["Köln", "Mönchengladbach"], ["Hamburger", "Werder"],
    ["PSG", "Marseille"], ["Lyon", "Saint-Étienne"],
    ["Nice", "Monaco"], ["Lille", "Lens"],
  ];
  // Accents are stripped from both sides before comparing, so "Koln" finds
  // "1. FC Köln" and "Saint-Etienne" finds "Saint-Étienne" — the feed is not
  // consistent about either. The match is then on WORD BOUNDARIES rather than a
  // bare substring, which is what stops "Lille" claiming Lillestrom and "Roma"
  // claiming Romania. Boundaries are tested after stripping, so they work on
  // plain ASCII and JavaScript's \b behaves predictably.
  const deburr = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const DERBY_RE = new Map();
  const fragRe = (frag) => {
    let re = DERBY_RE.get(frag);
    if (!re) {
      re = new RegExp(`(^|[^a-z0-9])${deburr(frag).replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}([^a-z0-9]|$)`);
      DERBY_RE.set(frag, re);
    }
    return re;
  };
  function derbyOf(home, away) {
    const h = deburr(home), a = deburr(away);
    if (!h || !a) return null;
    for (const [x, y] of DERBIES) {
      const rx = fragRe(x), ry = fragRe(y);
      if ((rx.test(h) && ry.test(a)) || (ry.test(h) && rx.test(a))) return `${x} v ${y}`;
    }
    return null;
  }

  // Simulated matches kept in memory: each holds ~12 MB of legs, so a phone keeps
  // fewer — eight of them was enough to crash the tab on a phone browser.
  const MATCHES_KEPT = typeof matchMedia === "function" && matchMedia("(max-width:820px)").matches ? 3 : 6;

  // ---------------------------------------------------------------------------
  // HTTP with retries and a small cache
  // ---------------------------------------------------------------------------
  const cache = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getJSON(url, ttlMs = 0) {
    const hit = ttlMs && cache.get(url);
    if (hit && Date.now() - hit.t < ttlMs) return hit.v;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000 * (attempt + 1));
      try {
        const r = await fetch(url, { signal: ctrl.signal });
        if (r.status === 429 || r.status >= 500) { await sleep(800 * (attempt + 1)); continue; }
        if (!r.ok) return null;
        const v = await r.json();
        if (ttlMs) cache.set(url, { t: Date.now(), v });
        return v;
      } catch (e) {
        // Network errors include throttled replies that arrive without CORS
        // headers (seen from 365Scores during fast scans): back off, then retry.
        if (attempt === 2) { console.warn("[hawk] request failed:", url, e.message); return null; }
        await sleep(700 * (attempt + 1));
      } finally { clearTimeout(timer); }
    }
    return null;
  }
  const s365 = (path, params, ttlMs = 0) =>
    getJSON(`${S365}/${path}/?${new URLSearchParams({ ...S365_PARAMS, ...params })}`, ttlMs);
  const data = (path) => getJSON(DATA_URL + path, 30 * 60 * 1000);

  /* One side's player-stats file, during the move off StatsHub.
     Player stats used to be keyed on a StatsHub team id (meta.sh); they are
     keyed on a 365Scores competitor id now (meta.cid), because that one comes
     with the fixture instead of being looked up by name — which is what stopped
     working when StatsHub went behind a challenge on 29 Oct.
     The fallback is for national squads ONLY. engine/intl_squads.py runs after
     build_data and writes players/intl_<competitorId>.json, setting meta.sh to
     the string "intl_5029" for a fixture that has no cid at all — so that is
     what keeps internationals working, and it cannot go until intl_squads moves
     over too.
     It deliberately does NOT fall back on a numeric sh. Those were StatsHub team
     ids, and no StatsHub-keyed player file exists any more: build_data stopped
     writing them and Pages replaces the whole data directory each deploy, so a
     numeric fallback can only 404 — or, worse, hit a real file, because the two
     id spaces overlap (29 of the sh ids in fixtures.json are also somebody's
     competitor id). Serving another club's squad is far worse than serving none,
     since a missing file degrades a market and a wrong one silently reprices it. */
  async function playerFile(meta, side) {
    const cid = meta && meta.cid && meta.cid[side];
    const sh = meta && meta.sh && meta.sh[side];
    const intl = typeof sh === "string" && sh.startsWith("intl_") ? sh : null;
    return (cid ? await data(`players/${cid}.json`) : null) || (intl ? await data(`players/${intl}.json`) : null);
  }

  // ---------------------------------------------------------------------------
  // Name matching (sources.py)
  // ---------------------------------------------------------------------------
  const STOPWORDS = new Set(["fc", "afc", "cf", "sc", "ac", "as", "ss", "ssc", "club", "cd", "ud", "rc", "sd", "sv", "vfb",
    "vfl", "tsg", "the", "de", "calcio", "and", "hove", "albion", "1"]);
  const ALIASES = {  // same list as sources.py
    "man united": "manchester united", "man utd": "manchester united", "man city": "manchester city",
    "nottm forest": "nottingham forest", "spurs": "tottenham", "tottenham hotspur": "tottenham",
    "wolves": "wolverhampton", "wolverhampton wanderers": "wolverhampton",
    "sheffield weds": "sheffield wednesday", "qpr": "queens park rangers",
    "ath madrid": "atletico madrid", "atletico de madrid": "atletico madrid",
    "ath bilbao": "athletic bilbao", "athletic": "athletic bilbao",
    "espanol": "espanyol", "la coruna": "deportivo la coruna", "deportivo": "deportivo la coruna",
    "mgladbach": "monchengladbach", "borussia monchengladbach": "monchengladbach", "gladbach": "monchengladbach",
    "borussia mgladbach": "monchengladbach", "stade rennais": "rennes",
    "ein frankfurt": "eintracht frankfurt", "koln": "koln", "cologne": "koln",
    "bayern munchen": "bayern munich", "bayern": "bayern munich",
    "paris sg": "paris saint germain", "psg": "paris saint germain",
    "inter milan": "inter", "internazionale": "inter",
  };
  const SPECIAL_LETTERS = { "ø": "o", "Ø": "O", "æ": "ae", "Æ": "AE", "ß": "ss", "đ": "d", "Đ": "D", "ł": "l", "Ł": "L",
                            "ı": "i", "œ": "oe", "Œ": "OE", "þ": "th" };
  function norm(name) {
    // ø, æ, ß... don't break down into base letter + accent, so map them first ("Højlund" -> "hojlund").
    let s = String(name || "").replace(/[øØæÆßđĐłŁıœŒþ]/g, (c) => SPECIAL_LETTERS[c])
      .normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    s = s.replace(/&/g, " and ").replace(/['.]/g, "").replace(/[^a-z0-9 ]+/g, " ");
    s = s.split(/\s+/).filter((t) => t && !STOPWORDS.has(t)).join(" ");
    return ALIASES[s] || s;
  }
  function bigramRatio(a, b) {  // stand-in for difflib's ratio
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
    const ga = grams(a), gb = grams(b);
    let shared = 0;
    for (const [g, n] of ga) shared += Math.min(n, gb.get(g) || 0);
    return (2 * shared) / (a.length + b.length - 2);
  }
  const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  function nameSimilarity(a, b) {
    const na = norm(a), nb = norm(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (new RegExp(`\\b${reEscape(na)}\\b`).test(nb) || new RegExp(`\\b${reEscape(nb)}\\b`).test(na)) return 0.9;
    const ta = na.split(" ").filter((t) => t.length >= 3), tb = nb.split(" ").filter((t) => t.length >= 3);
    let token = 0;
    if (ta.length && tb.length) {
      const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
      const hits = short.filter((s) => long.some((l) => s.startsWith(l) || l.startsWith(s))).length;
      token = hits === short.length ? 0.85 : (0.5 * hits) / short.length;
    }
    return Math.max(token, 0.8 * bigramRatio(na, nb));
  }
  function bestMatch(name, candidates, threshold = 0.7) {
    const scored = candidates.map((c) => [nameSimilarity(name, c), c]).sort((x, y) => y[0] - x[0]);
    if (!scored.length || scored[0][0] < threshold) return null;
    if (scored.length > 1 && scored[1][0] === scored[0][0] && scored[1][1] !== scored[0][1]) return null;
    return scored[0][1];
  }

  // ---------------------------------------------------------------------------
  // Live sources: 365Scores and Polymarket
  // ---------------------------------------------------------------------------
  // 365Scores' own shirt colours for a club: [home, away], either may be missing
  const kitColors = (c) => [(c && c.color) || null, (c && c.awayColor) || null];
  const crest = (c) => `https://imagecache.365scores.com/image/upload/f_png,w_64,h_64,c_limit,q_auto:eco,dpr_2,d_Competitors:default1.png/v${c.imageVersion || 1}/Competitors/${c.id}`;
  const athletePhoto = (m) => `https://imagecache.365scores.com/image/upload/f_png,w_64,h_64,c_limit,q_auto:eco,dpr_2,d_Athletes:default.png/v${m.imageVersion || 1}/Athletes/${m.athleteId}`;

  const rawFixtures = new Map(); // game id -> {league, game}
  const CUPS = new Set(LEAGUE_GROUPS.find((g) => g.key === "cups").leagues);
  const DATA_DAYS = 8;   // build_data.py's DAYS_AHEAD
  // "Spain U21", "Brazil U20", "U.A.E. U19" — an age-group side.
  // These are dropped everywhere: the fixture list, the Scores page and the graded
  // board all come through here. HAWK has no ratings and no player files for them,
  // no book prices their corners or cards, so every stat falls back to a senior
  // average that doesn't carry. Measured over 26 such matches: HAWK expected 9.28
  // corners and 4.20 cards against 6.92 and 3.27 that happened — about 25% high on
  // every stat at once. They were 18% of recently graded matches, so they were also
  // dragging the corrections for every market towards a kind of football that is not
  // the kind being bet. Senior internationals are unaffected: Nations League grades
  // at 1.015 on corners because the lines actually exist there.
  const YOUTH_TEAM = /\bU-?\d{2}\b/i;
  const youthGame = (g) => YOUTH_TEAM.test((g.homeCompetitor || {}).name || "") ||
                           YOUTH_TEAM.test((g.awayCompetitor || {}).name || "");
  async function fixtures(league) {
    const d = await s365("games/fixtures", { competitions: COMPETITIONS[league] }, 5 * 60 * 1000);
    if (!d) throw new Error("365Scores didn't return fixtures — try again in a moment");
    const now = Date.now();
    // Domestic cups: only ties HAWK's data files kept (at least one league
    // club — early qualifying rounds between amateur clubs have no data or
    // bet builders), plus ties too far ahead to be in the files yet.
    const kept = CUPS.has(league) ? ((await data("fixtures.json")) || {}).fixtures : null;
    const keep = (g) => !kept || kept[String(g.id)] || !g.startTime || Date.parse(g.startTime) - now > DATA_DAYS * 86400e3;
    return (d.games || []).filter((g) => g.statusGroup !== 4 && keep(g) && !youthGame(g))
      .sort((a, b) => (a.startTime || "").localeCompare(b.startTime || ""))
      .map((g) => {
        rawFixtures.set(String(g.id), { league, game: g });
        const ko = g.startTime ? new Date(g.startTime) : null;
        return { id: g.id, home: g.homeCompetitor.name, away: g.awayCompetitor.name, homeCrest: crest(g.homeCompetitor),
                 awayCrest: crest(g.awayCompetitor), kickoff: g.startTime, started: !!(ko && ko.getTime() < now) };
      });
  }

  async function odds365(gameId) {
    const batches = await Promise.all(ODDS_COUNTRIES.map((c) => s365("bets/lines", { userCountryId: c, games: gameId })));
    const quotes = [];
    for (const d of batches) {
      if (!d) continue;
      const names = Object.fromEntries((d.bookmakers || []).map((b) => [b.id, b.name]));
      for (const line of d.lines || []) {
        const prices = {}, opens = {};   // opens = the bookmaker's opening price for each option
        for (const o of line.options || []) {
          const price = o.rate && o.rate.decimal, open = o.originalRate && o.originalRate.decimal;
          if (o.name && price > 1) prices[String(o.name)] = +price;
          if (o.name && open > 1) opens[String(o.name)] = +open;
        }
        if (Object.keys(prices).length) quotes.push({
          book: names[line.bookmakerId] || `Book ${line.bookmakerId}`, type: line.lineTypeId,
          market: (line.lineType || {}).name || "", value: String(line.internalOptionValue || ""), prices, opens, source: "365Scores" });
      }
    }
    return dedupeQuotes(quotes);
  }
  // The feed answering fine while carrying no Bet365 at all is the failure that hid
  // for days: every price-led feature empties out and nothing anywhere says why.
  const priceBookMissing = (quotes) =>
    quotes.some((q) => q.source === "365Scores") && !quotes.some((q) => q.book === PRICE_BOOK);
  function dedupeQuotes(quotes) {
    const seen = new Set();
    return quotes.filter((q) => { const k = `${q.book}|${q.type}|${q.value}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }
  async function standings(league) {
    const d = await s365("standings", { competitions: COMPETITIONS[league] }, 10 * 60 * 1000);
    const rows = {};
    for (const t of (d && d.standings) || []) for (const r of t.rows || []) if (r.competitor) rows[r.competitor.id] = r;
    return rows;
  }
  // Full league tables (365Scores), for the live table view: every table of the
  // competition (groups too), where each place leads (Champions League,
  // relegation…), and each club's next match — so a game being played right now
  // can be added to the table as it stands.
  // where = "all" | "home" | "away". A side's home and away records are two
  // different teams as far as a bet is concerned — Brighton are 2nd at home and
  // 9th away on the same points — and the split adds back to the full table
  // exactly, so nothing is being estimated here.
  const TABLE_TYPE = { all: 1, home: 2, away: 3 };
  async function tables(league, where = "all") {
    const d = await s365("standings", { competitions: COMPETITIONS[league], type: TABLE_TYPE[where] || 1 }, 60 * 1000);
    if (!d) throw new Error("365Scores didn't return the table — try again in a moment");
    // recentForm is NEWEST-first: 1 won, 2 drew, 0 lost. It saves a request per
    // team — form used to mean one call each, twenty of them for a league table.
    // This said "oldest-first", and "checked against six teams' own W/D/L
    // records", and was wrong: re-measured 2026-12-02 against City's, Arsenal's
    // and Liverpool's actual results, every one of them reversed. Whoever reads
    // this field has to reverse it; assets/hawk-table.js is the only one, and it
    // was not, so every league table drew its form backwards. The direction is
    // the whole content of this comment, so getting it wrong here was enough.
    const FORM = { 1: "W", 2: "D", 0: "L" };
    return (d.standings || []).filter((t) => (t.rows || []).length).map((t) => ({
      name: t.displayName || null,
      // "League A - Group 1" and the rest. A competition without them (a normal
      // league) has none, and the whole table is one group.
      groups: Object.fromEntries((t.groups || []).map((g) => [g.num, g.name])),
      // How ties are broken here — head to head, goal difference, away goals.
      // 365Scores only states them where they aren't the obvious ones.
      rules: t.competitionRules && t.competitionRules.title
        ? { title: t.competitionRules.title, points: t.competitionRules.descriptions || [] } : null,
      dest: Object.fromEntries((t.destinations || []).map((x) => [x.num, { name: x.name, color: x.color }])),
      rows: t.rows.filter((r) => r.competitor).map((r) => ({
        id: String(r.competitor.id), name: r.competitor.name, crest: crest(r.competitor), pos: r.position,
        group: r.groupNum || null,
        p: r.gamePlayed || 0, w: r.gamesWon || 0, d: r.gamesEven || 0, l: r.gamesLost || 0, gf: r.for || 0, ga: r.against || 0,
        pts: Math.round(r.points || 0), dest: r.destinationNum || null, next: r.nextMatch ? String(r.nextMatch.id) : null,
        form: (r.recentForm || []).map((c) => FORM[c] || "").join("") || null })) }));
  }
  // A cup has no table to show, so it showed nothing at all. What it has is
  // rounds: every tie played and still to play, which is the same information a
  // bracket carries. The draw is made round by round, so the later rounds have no
  // pairings yet — a tree drawn in advance would be invented.
  async function cupRounds(league) {
    const id = COMPETITIONS[league];
    if (!id) return [];
    const [fx, rs] = await Promise.all([
      s365("games/fixtures", { competitions: id }, 5 * 60 * 1000).catch(() => null),
      s365("games/results", { competitions: id }, 5 * 60 * 1000).catch(() => null),
    ]);
    const all = [...((fx || {}).games || []), ...((rs || {}).games || [])];
    const seen = new Set(), rounds = new Map();
    for (const g of all) {
      if (!g || seen.has(g.id) || !g.homeCompetitor || !g.awayCompetitor) continue;
      seen.add(g.id);
      // Stage only. In a knockout, groupNum is the slot in the bracket — the
      // 4th Round's eight ties carry eight different ones — so keying on it
      // split a single round into eight rounds of one tie each.
      const key = String(g.stageNum);
      /* NO STAGE AT ALL IS NOT ROUND NaN. `g.stageName || `Round ${g.stageNum}``
         printed "Round undefined" as the heading over the Maltese FA Trophy's
         whole Rounds view -- all 19 ties -- because 365Scores sends that
         competition stageNum: null and stageName: null. Measured across all
         seven cups on 2026-12-02: the other six send a real stageName ("4th
         Qualifying Round", "Round of 64", "Quarter Finals"); competition 6248
         sends neither, and its 19 games are genuinely one undifferentiated
         round, so grouping them together is right and naming the group is not.

         Do NOT reach for roundName to fix this. It is the literal string
         "Round" on every game in all seven competitions, the FA Cup's included
         -- a label for a field, not the round. roundNum is null in all seven.
         There is no second source for this; a null name is the honest answer
         and the renderer drops the heading. */
      if (!rounds.has(key))
        rounds.set(key, { name: g.stageName || (g.stageNum != null ? `Round ${g.stageNum}` : null), games: [] });
      const hs = g.homeCompetitor.score, as = g.awayCompetitor.score;
      const done = g.statusGroup === 4;
      rounds.get(key).games.push({
        id: String(g.id), kickoff: g.startTime || null,
        home: g.homeCompetitor.name, away: g.awayCompetitor.name,
        homeCrest: crest(g.homeCompetitor), awayCrest: crest(g.awayCompetitor),
        score: done && hs >= 0 && as >= 0 ? [Math.trunc(hs), Math.trunc(as)] : null,
        live: g.statusGroup === 3, status: g.statusText || "", clock: g.gameTimeDisplay || null,
        agg: g.aggregateText || null,
        // Who went through, where 365Scores says so.
        won: g.homeCompetitor.isQualified ? "home" : g.awayCompetitor.isQualified ? "away" : null,
      });
    }
    const first = (r) => r.games.map((g) => g.kickoff || "").sort()[0] || "";
    const out = [...rounds.values()];
    for (const r of out) r.games.sort((a, b) => (a.kickoff || "").localeCompare(b.kickoff || ""));
    return out.sort((a, b) => first(a).localeCompare(first(b)));
  }
  async function form(competitorId, games = 6) {
    const d = await s365("games/results", { competitors: competitorId }, 30 * 60 * 1000);
    if (!d) return null;
    const out = [];
    for (const g of (d.games || []).slice().sort((a, b) => (b.startTime || "").localeCompare(a.startTime || ""))) {
      const status = (g.statusText || "").toLowerCase();
      if (g.statusGroup !== 4 || /cancel|postpon|abandon/.test(status)) continue;
      if ((g.competitionDisplayName || "").toLowerCase().includes("friendl")) continue;
      const hs = Math.trunc(g.homeCompetitor.score), as = Math.trunc(g.awayCompetitor.score);
      if (!(hs >= 0 && as >= 0)) continue;
      const [mine, theirs] = g.homeCompetitor.id === competitorId ? [hs, as] : [as, hs];
      out.push(mine > theirs ? "W" : mine < theirs ? "L" : "D");
      if (out.length === games) break;
    }
    return out.join("") || null;
  }
  // Form for the upset radar: competitive games in the last 60 days only (in
  // August, last season's results aren't form). Same cached request as form().
  async function recentForm(competitorId, days = 60) {
    const d = await s365("games/results", { competitors: competitorId }, 30 * 60 * 1000);
    if (!d) return null;
    const since = Date.now() - days * 86400e3, out = [];
    for (const g of (d.games || []).slice().sort((a, b) => (b.startTime || "").localeCompare(a.startTime || ""))) {
      if (g.statusGroup !== 4 || /cancel|postpon|abandon/i.test(g.statusText || "") || /friendl/i.test(g.competitionDisplayName || "")) continue;
      if (Date.parse(g.startTime) < since) break;
      const hs = Math.trunc(g.homeCompetitor.score), as = Math.trunc(g.awayCompetitor.score);
      if (!(hs >= 0 && as >= 0)) continue;
      const [mine, theirs] = g.homeCompetitor.id === competitorId ? [hs, as] : [as, hs];
      out.push(mine > theirs ? "W" : mine < theirs ? "L" : "D");
      if (out.length === 6) break;
    }
    return out.join("");
  }
  // ---------------------------------------------------------------------------
  // Second lineup source: ESPN's public API, readable from the page like
  // 365Scores. It publishes the official XIs (about an hour before kick-off)
  // for every competition HAWK covers. Used when 365Scores hasn't confirmed a
  // lineup yet, and to double-check it when both have.
  // ---------------------------------------------------------------------------
  const ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer";
  const ESPN_SLUGS = { "Premier League": "eng.1", "La Liga": "esp.1", "Serie A": "ita.1", "Bundesliga": "ger.1", "Ligue 1": "fra.1",
    "Champions League": "uefa.champions", "Europa League": "uefa.europa", "Conference League": "uefa.europa.conf",
    "Eredivisie": "ned.1", "Liga Portugal": "por.1", "Scottish Premiership": "sco.1", "Belgian Pro League": "bel.1", "Süper Lig": "tur.1",
    "Greek Super League": "gre.1", "Austrian Bundesliga": "aut.1", "Swiss Super League": "sui.1", "Danish Superliga": "den.1", "Allsvenskan": "swe.1",
    "Championship": "eng.2",
    // No mlt.1. It was added on 1 Nov 2026 and taken out the same day: the slug
    // resolves and the scoreboard answers, which is what "verified live" wrongly
    // meant — but ESPN's last Maltese season is 2024/25 (seasons list ends at
    // 2024; its idea of the current game is Birkirkara at Hamrun, 10 May 2025)
    // and every recent date returns zero events. A slug that answers is not a
    // slug that covers. Check the seasons list, not the response code.
    "FA Cup": "eng.fa", "EFL Cup": "eng.league_cup", "Copa del Rey": "esp.copa_del_rey", "Coppa Italia": "ita.coppa_italia",
    "DFB-Pokal": "ger.dfb_pokal", "Coupe de France": "fra.coupe_de_france",
    "MLS": "usa.1", "Brasileirão": "bra.1", "Argentina Primera": "arg.1", "Liga MX": "mex.1", "Saudi Pro League": "ksa.1",
    "Copa Libertadores": "conmebol.libertadores" };
  const espnCache = new Map();
  async function espnJSON(url, ttl) {
    const hit = espnCache.get(url);
    if (hit && Date.now() - hit.t < ttl) return hit.v;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(url);
        if (r.ok) { const v = await r.json(); espnCache.set(url, { t: Date.now(), v }); return v; }
        if (r.status < 500) return null;
      } catch { /* network hiccup: try once more */ }
      await sleep(600);
    }
    return null;
  }
  const ymdUTC = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, "");
  const espnPos = (abbr) => {
    const a = String(abbr || "").toUpperCase();
    if (a === "G" || a === "GK") return "G";
    if (/^(CD|CB|LB|RB|D|LWB|RWB|SW)/.test(a)) return "D";
    if (/^(CM|LM|RM|DM|AM|M|CDM|CAM)/.test(a)) return "M";
    return "F";
  };
  // {confirmed, home: {formation, starters, subs}, away: …} or null (not on ESPN).
  async function espnLineups(league, home, away, kickoff) {
    const slug = ESPN_SLUGS[league];
    if (!slug || !kickoff) return null;
    const t = kickoff.getTime();
    for (const day of new Set([ymdUTC(t), ymdUTC(t - 86400e3), ymdUTC(t + 86400e3)])) {
      const sb = await espnJSON(`${ESPN}/${slug}/scoreboard?dates=${day}`, 10 * 60e3);
      const ev = ((sb && sb.events) || []).find((e) => {
        const cs = ((e.competitions || [])[0] || {}).competitors || [];
        const h = cs.find((c) => c.homeAway === "home"), a = cs.find((c) => c.homeAway === "away");
        return h && a && Math.abs(Date.parse(e.date) - t) < 6 * 3600e3
          && nameSimilarity(home, h.team.displayName) >= 0.6 && nameSimilarity(away, a.team.displayName) >= 0.6;
      });
      if (!ev) continue;
      const s = await espnJSON(`${ESPN}/${slug}/summary?event=${ev.id}`, 90e3);
      const out = { id: ev.id };
      for (const r of (s && s.rosters) || []) {
        const nm = (r.team || {}).displayName || "";
        const side = r.homeAway === "home" || r.homeAway === "away" ? r.homeAway : nameSimilarity(home, nm) >= nameSimilarity(away, nm) ? "home" : "away";
        const players = (r.roster || []).map((p) => { const a = p.athlete || {};
          return { name: a.displayName || "?", num: shirt(p.jersey), pos: espnPos((p.position || {}).abbreviation), starter: !!p.starter,
                   photo: (a.headshot && a.headshot.href) || (a.id ? `https://a.espncdn.com/i/headshots/soccer/players/full/${a.id}.png` : null) }; });
        out[side] = { formation: r.formation || null, starters: players.filter((p) => p.starter), subs: players.filter((p) => !p.starter) };
      }
      out.confirmed = ["home", "away"].every((sd) => out[sd] && out[sd].starters.length >= 11);
      return out;
    }
    return null;
  }
  /* ======================================================= MALTA'S XI, LIVE
     The Malta FA publishes a confirmed eleven for every Maltese league match.
     365Scores carries one for about one game in five and ESPN dropped Malta
     after 2024/25, so without this a Maltese page falls back to HAWK's guessed
     XI -- which also prices the goalscorer and booking legs on the wrong men.

     This used to ride the build, because a comment in engine/malta.py said
     api.mfa.com.mt sends no CORS header. That was wrong. Measured 12 Nov 2026:
     `Access-Control-Allow-Origin: *` on both endpoints, a 204 preflight with
     `Access-Control-Allow-Methods: GET`, and a browser on the live origin
     fetched an 11+11 line-up. One wrong fact had cost four decisions -- XI into
     the pipeline, pipeline needs a build near kick-off, cron to hourly, prop
     budget halved to pay for it -- and the feature never once fired in eleven
     days, because GitHub delivers about four scheduled runs a day whatever the
     cron says. Fetched here it does not care about any of that: the page asks
     when you open it, so the XI is as fresh as the page.

     Window matches ESPN's in spirit but runs past kick-off as well: the XI goes
     up about an hour before, and an in-play page wants the real eleven too. */
  const MFA = "https://api.mfa.com.mt/api";
  const MFA_COMPETITIONS = { "Maltese Premier League": 58539, "Maltese FA Trophy": 58545 };
  // MFA competitor id -> 365Scores competitor id. Hand-checked; see TEAM_365 in
  // engine/malta.py, which this mirrors. Fuzzy matching is the wrong tool on
  // this list: Balzan/Balzan Youths FC and Zabbar St.Patrick/Zabbar SP read as
  // different, while Birkirkara and Birzebbuga St.Peter's read as the same.
  const MFA_TEAM_365 = { 39612: 14611, 39636: 14610, 40417: 16528, 39637: 8489, 39615: 14800,
    39639: 14989, 39640: 12820, 39617: 5647, 39606: 14607, 39646: 5973, 39648: 5590, 40419: 28173 };
  /* The MFA prints the HOME side "Diego CAMARA CALLEJA" and the AWAY side
     "MARCHEGIANI Gabriele" -- given name first at home, surname first away, the
     same player in the same competition. The capitals are the rule: the surname
     is upper-cased in both layouts. engine/malta.py keys its history by this
     spelling, so matching it here is what lets a starter find his own record. */
  const mfaName = (name) => {
    const words = String(name || "").split(/\s+/).filter(Boolean);
    if (!words.length) return "";
    const caps = words.filter((w) => w === w.toUpperCase() && w !== w.toLowerCase());
    const rest = words.filter((w) => !(w === w.toUpperCase() && w !== w.toLowerCase()));
    return caps.length && rest.length ? `${rest.join(" ")} ${caps.join(" ")}` : words.join(" ");
  };
  const mfaJSON = (url, ttl) => getJSON(url, ttl).catch(() => null);
  async function mfaLineups(league, homeId, awayId, kickoff) {
    const comp = MFA_COMPETITIONS[league];
    if (!comp || !kickoff || !homeId || !awayId) return null;
    const t = kickoff.getTime();
    // THREE lists, because a match in play is in neither of the obvious two.
    // It leaves upcomingMatches the moment it kicks off, and it does not enter
    // pastMatches until the federation enters a RESULT -- which is not the same
    // as the final whistle and can be a long time after it. This code used to
    // say pastMatches carried it meanwhile, marked SCHEDULED. It does not.
    // Measured 20 Nov 2026, 20:05 UTC, twenty minutes into Balzan v Mosta: the
    // fixture was absent from both lists while /matches/<id>/lineup was still
    // serving all eleven. So the window that was written to run three hours PAST
    // kick-off, precisely so an in-play page gets the real XI, could never once
    // have fired in play -- the lineup was there and the id was unfindable.
    //
    // `matches` is that third list: the competition's matches in play, status
    // RUNNING. Short cache, since it is the one that turns over in minutes. It
    // is additive -- the hit filter below is unchanged and still demands both
    // team ids and a six-hour window, so an extra list can only find a fixture,
    // never mis-match one.
    const rows = [];
    for (const [path, ttl] of [["matches?pageSize=50", 60e3], ["upcomingMatches?pageSize=50", 10 * 60e3], ["pastMatches?pageSize=50", 5 * 60e3]]) {
      const got = await mfaJSON(`${MFA}/competitions/${comp}/${path}`, ttl);
      if (Array.isArray(got)) rows.push(...got);
    }
    /* ONE side identified is enough, and demanding two broke the cup.
       MFA_TEAM_365 holds the twelve Premier League clubs only, so in the FA
       Trophy the minnow maps to `undefined` and `String(undefined) === cid` is
       false — no fixture found, no confirmed XI, ever. Measured on the round of
       32 (18 Dec 2026): of 15 ties exactly ONE has both clubs mapped and TEN
       have one, so the old filter covered 1 of the 11 HAWK actually serves.

       The anti-mismatch property the old comment claimed is kept: at least one
       side must map AND match its own end of the fixture, and neither side may
       map to a DIFFERENT club. Within one competition and a six-hour window a
       club plays at most one match, so a single positively-identified side is
       unambiguous — an unmapped opponent cannot make it the wrong game. What is
       NOT allowed is zero positive identification, which would match any tie in
       the window. The eleven-starters bar below still applies. */
    const side = (mfaId, cid) => {
      const m365 = MFA_TEAM_365[mfaId];
      return m365 === undefined ? "unknown" : String(m365) === String(cid) ? "match" : "clash";
    };
    const hit = rows.find((m) => {
      if (!m || m.status === "PLAYED") return false;
      const h = side((m.homeTeam || {}).id, homeId), a = side((m.awayTeam || {}).id, awayId);
      if (h === "clash" || a === "clash") return false;
      if (h !== "match" && a !== "match") return false;
      return Math.abs(Date.parse(m.startDate) - t) < 6 * 3600e3;
    });
    if (!hit) return null;
    const lu = await mfaJSON(`${MFA}/matches/${hit.id}/lineup`, 60e3);
    if (!lu) return null;
    const out = { id: String(hit.id), fetched: Date.now(),
                  referees: (hit.referees || []).filter((r) => (r.role || "") === "Referee").map((r) => r.name) };
    for (const [side, key] of [["home", "homeTeam"], ["away", "awayTeam"]]) {
      const players = ((lu[key] || {}).players || []).filter((p) => (p.name || "").trim());
      out[side] = players.map((p) => ({ name: mfaName(p.name), num: shirt(p.number),
        start: !!p.startingLineup, gk: !!p.isGoalkeeper, cap: !!p.isCaptain }));
    }
    // Eleven starters a side or it is not a line-up. The same bar engine.js puts
    // on ESPN, and it is sufficient on its own: a match whose XI is not out yet
    // returns an EMPTY players list, never a provisional or carried-over side.
    out.confirmed = ["home", "away"].every((sd) => out[sd].filter((p) => p.start).length === 11);
    return out.confirmed ? out : null;
  }

  // Same player in both sources? ("Carl Rushworth" / "C. Rushworth" / accents.)
  const lastName = (n) => norm(n).split(" ").filter(Boolean).pop() || "";
  const samePlayer = (a, b) => nameSimilarity(a, b) >= 0.75 || (lastName(a).length > 2 && lastName(a) === lastName(b));

  // Unibet's player-prop prices (Kambi's public odds feed, the one Unibet's
  // own site reads): to score, assist, score or assist, and shots on target —
  // the big leagues mostly; smaller ones often only have scorers. A real
  // bookmaker's price for the leg, used where Bet365's isn't available.
  const KAMBI = "https://eu-offering-api.kambicdn.com/offering/v2018/ub", KAMBI_Q = "lang=en_GB&market=GB", REF_BOOK = "Unibet";
  const KAMBI_PATH = {
    "Premier League": "england", "Championship": "england", "FA Cup": "england", "EFL Cup": "england",
    "La Liga": "spain", "Copa del Rey": "spain", "Serie A": "italy", "Coppa Italia": "italy", "Supercoppa Italiana": "italy",
    "Bundesliga": "germany", "DFB-Pokal": "germany", "Ligue 1": "france", "Coupe de France": "france",
    "Champions League": "champions_league", "Europa League": "europa_league", "Conference League": "conference_league",
    "Eredivisie": "netherlands", "Liga Portugal": "portugal", "Scottish Premiership": "scotland", "Belgian Pro League": "belgium",
    "Süper Lig": "turkey", "Greek Super League": "greece", "Austrian Bundesliga": "austria", "Swiss Super League": "switzerland",
    "Danish Superliga": "denmark", "Allsvenskan": "sweden", "MLS": "usa", "Brasileirão": "brazil", "Argentina Primera": "argentina",
    "Liga MX": "mexico", "Saudi Pro League": "saudi_arabia", "Copa Libertadores": "copa_libertadores",
  };
  const KAMBI_STAT = [[/^To Score$/i, "score"], [/^To give an assist/i, "assist"], [/^To score or give an assist/i, "soa"], [/^Player's shots on target/i, "sot"]];
  // {event, rows: [{player, key ("score", "sot1", …), price}]} or null.
  async function kambiEvent(league, home, away, kickoff) {
    const path = KAMBI_PATH[league];
    if (!path || !kickoff) return null;
    const list = await getJSON(`${KAMBI}/listView/football/${path}.json?${KAMBI_Q}`, 10 * 60e3);
    let ev = null, best = 0;
    // Not the club's U21 / reserves / women's side playing the same evening.
    const youth = /\b(u\d{2}|reserves|women|ladies)\b|\(w\)/i, grown = !youth.test(`${home} ${away}`);
    for (const e of (list && list.events) || []) {
      const x = e.event || {};
      if (Math.abs(Date.parse(x.start) - kickoff.getTime()) > 3 * 3600e3) continue;
      if (grown && youth.test(`${x.homeName || ""} ${x.awayName || ""} ${x.group || ""}`)) continue;
      const s = nameSimilarity(home, x.homeName || "") + nameSimilarity(away, x.awayName || "");
      if (s > best) { best = s; ev = x; }
    }
    return ev && best >= 1.2 ? ev : null;
  }
  // In play: Unibet's "Next Goal" (home / no more goals / away) and "Next Goal
  // Scorer" prices, with the bookmaker's margin taken out so they read as chances.
  async function kambiNextGoal(league, home, away, kickoff) {
    const ev = await kambiEvent(league, home, away, kickoff);
    if (!ev) return null;
    const j = await getJSON(`${KAMBI}/betoffer/event/${ev.id}.json?${KAMBI_Q}`, 20 * 1000);
    const offers = (j && j.betOffers) || [], open = (o) => (o.outcomes || []).filter((x) => x.status === "OPEN" && x.odds > 1000);
    const fair = (outs) => { const inv = outs.map((x) => 1000 / x.odds), s = inv.reduce((a, b) => a + b, 0); return inv.map((v) => v / s); };
    const ng = offers.find((o) => /^Next Goal \(\d+\)/i.test((o.criterion || {}).englishLabel || (o.criterion || {}).label || ""));
    const sc = offers.find((o) => /^Next Goal Scorer/i.test((o.criterion || {}).englishLabel || (o.criterion || {}).label || ""));
    let team = null, scorers = [];
    if (ng && open(ng).length === 3) {
      const outs = open(ng), p = fair(outs), by = Object.fromEntries(outs.map((x, i) => [x.label, p[i]]));
      if (by["1"] != null && by.X != null && by["2"] != null) team = { home: by["1"], none: by.X, away: by["2"] };
    }
    if (sc && open(sc).length > 2) {
      const outs = open(sc), p = fair(outs);
      scorers = outs.map((x, i) => ({ player: x.participant || x.label, p: p[i], none: /no goal/i.test(x.label) }))
        .filter((x) => !x.none).sort((a, b) => b.p - a.p).slice(0, 5);
    }
    return team || scorers.length ? { book: REF_BOOK, team, scorers } : null;
  }
  // Live scores straight from Unibet's feed for the matches you follow: a 1 KB
  // file per match that changes within seconds of a goal (a bookmaker has to
  // stop betting at once) — usually well before the score apps.
  const kambiIds = new Map();   // 365Scores game id -> Unibet event id (or null)
  async function kambiEventId(game) {
    const k = String(game.id);
    if (!kambiIds.has(k)) {
      const ev = await kambiEvent(game.league, game.home, game.away, game.kickoff ? new Date(game.kickoff) : null).catch(() => null);
      kambiIds.set(k, ev ? ev.id : null);
    }
    return kambiIds.get(k);
  }
  async function kambiLive(games) {
    const pairs = [];
    for (const g of games) { const id = await kambiEventId(g); if (id) pairs.push([String(g.id), id]); }
    if (!pairs.length) return {};
    const j = await getJSON(`${KAMBI}/event/livedata/${pairs.map(([, id]) => id).join(",")}.json?${KAMBI_Q}`);
    const by = Object.fromEntries(((j && j.liveData) || []).map((x) => [x.eventId, x]));
    const out = {};
    for (const [gid, id] of pairs) {
      const x = by[id], st = x && x.statistics && x.statistics.football;
      if (x && x.score) out[gid] = { score: [+x.score.home || 0, +x.score.away || 0], minute: x.matchClock ? x.matchClock.minute : null,
                                      reds: st ? [(st.home || {}).redCards || 0, (st.away || {}).redCards || 0] : null };
    }
    return out;
  }
  /* TEAM CORNERS, WHICH NO FEED HAWK READS CARRIES AT ALL.

     365Scores returns twenty markets a match from Bet365, BWIN and STS, Total
     Corners among them -- but only for the MATCH. Nothing in it is by team. So
     `Bologna Over 2.5 Corners` had never had a bookmaker's price of any kind,
     and the slip quoted HAWK's own fair odds back at itself: 1.39 against a
     chance of 72.0%, which is 1.39. Priced that way a leg can never be bad
     value, because the thing it is being compared to IS the thing. Measured on
     4 Dec: Unibet were 1.25 and 1.40 where HAWK showed 1.39 and 1.51, so the
     two slips carrying one read -21% and -28% rather than -12% and -23%.

     The chances were fine -- 72.0% against Unibet's de-margined 73.4%, and
     66.3% against 65.4%. It was only ever the price.

     `lifetime` is what separates the full match from the halves: the full-time
     market is "Total Corners by Bologna" and carries FULL_TIME, the half ones
     are "Total Corners By Bologna - 1st Half" and carry no lifetime at all.
     Matching on the label alone would have taken both. */
  const KAMBI_TCORNERS = /^total corners by (.+)$/i;
  async function kambiProps(league, home, away, kickoff) {
    const ev = await kambiEvent(league, home, away, kickoff);
    if (!ev) return null;
    const j = await getJSON(`${KAMBI}/betoffer/event/${ev.id}.json?${KAMBI_Q}`, 5 * 60e3);
    const rows = [], corners = [];
    // Unibet's own names for the two sides, not HAWK's, with HAWK's as the
    // fallback -- the label being matched is Unibet's.
    const sideOf = (nm) => {
      const h = nameSimilarity(ev.homeName || home, nm), a = nameSimilarity(ev.awayName || away, nm);
      return h === a ? null : h > a ? "home" : "away";
    };
    for (const o of (j && j.betOffers) || []) {
      const label = (o.criterion || {}).englishLabel || (o.criterion || {}).label || "";
      const tc = (o.criterion || {}).lifetime === "FULL_TIME" ? KAMBI_TCORNERS.exec(label) : null;
      if (tc) {
        const side = sideOf(tc[1].trim());
        if (side) for (const x of o.outcomes || []) {
          if (x.status !== "OPEN" || !(x.odds > 1000) || !(x.line > 0)) continue;
          if (x.type === "OT_OVER" || x.type === "OT_UNDER")
            corners.push({ side, over: x.type === "OT_OVER", line: x.line / 1000, price: x.odds / 1000 });
        }
        continue;
      }
      const stat = (KAMBI_STAT.find(([re]) => re.test(label)) || [])[1];
      if (!stat) continue;
      for (const x of o.outcomes || []) {
        if (x.status !== "OPEN" || !x.participant || !(x.odds > 1000)) continue;
        if (stat === "sot") { if (x.type === "OT_OVER") rows.push({ player: x.participant, key: `sot${Math.floor(x.line / 1000) + 1}`, price: x.odds / 1000 }); }
        else if (x.type === "OT_YES") rows.push({ player: x.participant, key: stat, price: x.odds / 1000 });
      }
    }
    return { event: ev.name, rows, corners };
  }

  async function polymarket(slug, home, away) {
    const events = await getJSON(`${PM_BASE}/events?slug=${encodeURIComponent(slug)}`, 2 * 60 * 1000);
    const ev = events && events[0];
    if (!ev) return null;
    const probs = {};
    let liquidity = 0;
    for (const mk of ev.markets || []) {
      let price = null;
      const bid = parseFloat(mk.bestBid), ask = parseFloat(mk.bestAsk);
      if (bid > 0 && ask >= bid && ask < 1) price = (bid + ask) / 2;
      else { try { price = parseFloat(JSON.parse(mk.outcomePrices || "[]")[0]); } catch { price = null; } }
      if (!(price > 0)) continue;
      liquidity += parseFloat(mk.liquidity) || 0;
      const title = mk.groupItemTitle || "";
      if ((mk.question || "").toLowerCase().includes("draw")) probs.draw = price;
      else if (nameSimilarity(home, title) >= nameSimilarity(away, title)) probs.home = price;
      else probs.away = price;
    }
    if (!("home" in probs && "draw" in probs && "away" in probs)) return null;
    const total = probs.home + probs.draw + probs.away;
    return { home: probs.home / total, draw: probs.draw / total, away: probs.away / total, liquidity, title: ev.title };
  }

  // ---------------------------------------------------------------------------
  // Model (model.py)
  // ---------------------------------------------------------------------------
  const LOGFACT = [0];
  for (let k = 1; k < 200; k++) LOGFACT[k] = LOGFACT[k - 1] + Math.log(k);
  const pmf = (lam, k) => Math.exp(-lam + k * Math.log(lam) - LOGFACT[k]);
  const pmfRow = (lam) => Array.from({ length: MAX_GOALS + 1 }, (_, k) => pmf(lam, k));

  function scoreMatrix(lh, la) {
    const ph = pmfRow(lh), pa = pmfRow(la);
    const M = ph.map((x) => pa.map((y) => x * y));
    M[0][0] *= 1 - lh * la * DC_RHO; M[0][1] *= 1 + lh * DC_RHO; M[1][0] *= 1 + la * DC_RHO; M[1][1] *= 1 - DC_RHO;
    let s = 0; for (const row of M) for (const v of row) s += v;
    return M.map((row) => row.map((v) => v / s));
  }
  const sumCells = (M, test) => { let s = 0; for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) if (test(i, j)) s += M[i][j]; return s; };

  // P(home win, draw, away win, over each line) for one (lh, la), Dixon-Coles adjusted.
  function outcomeProbs(ph, pa, lh, la, lines) {
    let home = 0, draw = 0, away = 0;
    const over = lines.map(() => 0);
    for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) {
      const p = ph[i] * pa[j];
      if (i > j) home += p; else if (i === j) draw += p; else away += p;
      for (let k = 0; k < lines.length; k++) if (i + j > lines[k]) over[k] += p;
    }
    const d00 = ph[0] * pa[0] * (-lh * la * DC_RHO), d01 = ph[0] * pa[1] * (lh * DC_RHO);
    const d10 = ph[1] * pa[0] * (la * DC_RHO), d11 = ph[1] * pa[1] * (-DC_RHO);
    draw += d00 + d11; away += d01; home += d10;
    for (let k = 0; k < lines.length; k++) {
      if (0 > lines[k]) over[k] += d00;
      if (1 > lines[k]) over[k] += d01 + d10;
      if (2 > lines[k]) over[k] += d11;
    }
    return { home, draw, away, over };
  }
  function fitGoalLambdas(p1x2, totals) {
    if (!p1x2 && !totals.length) return null;
    const lines = totals.map((t) => t[0]);
    const rows = new Map();
    const row = (lam) => { const k = lam.toFixed(4); if (!rows.has(k)) rows.set(k, pmfRow(lam)); return rows.get(k); };
    const solve = (gh, ga) => {
      let best = null, bestLoss = Infinity;
      for (const lh of gh) for (const la of ga) {
        const o = outcomeProbs(row(lh), row(la), lh, la, lines);
        let loss = 0;
        if (p1x2) loss += (o.home - p1x2[0]) ** 2 + (o.draw - p1x2[1]) ** 2 + (o.away - p1x2[2]) ** 2;
        totals.forEach(([, pOver], k) => { loss += (o.over[k] - pOver) ** 2; });
        if (loss < bestLoss) { bestLoss = loss; best = [lh, la]; }
      }
      return best;
    };
    const range = (a, b, step) => { const out = []; for (let x = a; x <= b + 1e-9; x += step) out.push(+x.toFixed(4)); return out; };
    const [lh, la] = solve(range(0.1, 4.0, 0.05), range(0.1, 4.0, 0.05));
    return solve(range(Math.max(0.02, lh - 0.06), lh + 0.06, 0.005), range(Math.max(0.02, la - 0.06), la + 0.06, 0.005));
  }
  const poissonOver = (lam, line) => { let c = 0; for (let k = 0; k <= Math.floor(line); k++) c += pmf(lam, k); return 1 - c; };
  function fitTotalLambda(lines) {
    if (!lines.length) return null;
    const solve = (a, b, step) => {
      let best = null, bestLoss = Infinity;
      for (let lam = a; lam <= b + 1e-9; lam += step) {
        let loss = 0;
        for (const [line, pOver] of lines) loss += (poissonOver(lam, line) - pOver) ** 2;
        if (loss < bestLoss) { bestLoss = loss; best = lam; }
      }
      return best;
    };
    const lam = solve(0.2, 40, 0.05);
    return solve(Math.max(0.05, lam - 0.06), lam + 0.06, 0.005);
  }
  const blend = (model, market, w = MARKET_WEIGHT) => (model == null ? market : market == null ? model : w * market + (1 - w) * model);

  function expectedPair(profH, h, profA, a, stat) {
    try {
      const th = profH.teams[h][stat], ta = profA.teams[a][stat];
      const avgH = (profH.avg[stat][0] + profA.avg[stat][0]) / 2, avgA = (profH.avg[stat][1] + profA.avg[stat][1]) / 2;
      if (!th || !ta) return null;
      return [avgH * th.att * ta.def, avgA * ta.att * th.def];
    } catch { return null; }
  }
  /* THE TWO HALVES OF EVERY EXPECTATION, KEPT.

     expectedPair multiplies one side's attack strength by the other's defence
     and returns a number. Both halves say something the product cannot: 2.6
     goals from a strong attack against a strong defence is a different match
     from 2.6 between two average sides, and the page has only ever been shown
     the product.

     Ranked inside the team's own league, because "20% above average" means
     nothing until you know whether that is second or twelfth. Ranked only
     against sides with three league games this season — the profile files
     carry last season's clubs too, which is why Serie A reads 23 teams, and
     a rank out of 23 in a 20-team league is a wrong sentence, not a rounding
     error. */
  const STRENGTH_STATS = ["goals", "shots", "sot", "corners", "cards"];
  function strengthOf(prof, name) {
    if (!prof || !prof.teams || !prof.teams[name]) return null;
    const me = prof.teams[name];
    const live = Object.values(prof.teams).filter((t) => (t.games_this_season || 0) >= 3);
    if (live.length < 6) return null;         // too few for a rank to mean anything
    const out = { games: me.games_this_season || 0, of: live.length, stats: {} };
    for (const stat of STRENGTH_STATS) {
      if (!me[stat]) continue;
      const row = {};
      for (const side of ["att", "def"]) {
        const v = me[stat][side];
        if (typeof v !== "number") continue;
        // 1 = the most in the league, whichever end that is good for
        const vals = live.map((t) => (t[stat] || {})[side]).filter((x) => typeof x === "number");
        vals.sort((a, b) => b - a);
        row[side] = v;
        row[side + "Rank"] = vals.indexOf(v) + 1 || null;
      }
      if (row.att != null || row.def != null) out.stats[stat] = row;
    }
    return Object.keys(out.stats).length ? out : null;
  }

  /* HOW MUCH OF A SIDE ONE PLAYER IS.

     The founding request for this whole app was "imagine Haaland is injured,
     I want HAWK to know and say Arsenal have a chance". It still does not.
     `an.missing` is read in exactly one place — the upset radar, as a soft
     nudge — and the model never sees it: a team's expected goals comes from
     expectedPair(), a season rating of the CLUB. Take the top scorer out and
     the total does not move; the simulation just hands his goals to somebody
     else.

     This does not fix that. Moving the rating needs a measurement nobody has
     run — how far a side actually drops without a regular — and a guessed
     constant in a model that is currently calibrated would be worse than the
     gap. What it does is put the size of the hole on the page, which is what
     an analyst says out loud and HAWK never has: Haaland is 36% of City's
     goals, and Arsenal's most relied-on man is 18%.

     Shares are OF THE LISTED SQUAD, not of the club's league total: players
     who have since left still have goals in the season and are not here to
     be counted, so a share of the real total would read low and drift. Said
     that way on the page too. */
  /* Off the FULL roster, not the squad. The first version read `squads`,
     which holds the XI and the bench — so every injured player came back
     with no share at all, which is the one case this exists for.

     One common window for everybody, rather than each man's own last 20:
     a player with twenty games stored reaches further back than one with
     six, and summing those into a team total compares different slices of
     the season. RELIANCE_DAYS from the newest match in the file. */
  const RELIANCE_DAYS = 150;
  function relianceOf(rows) {
    if (!rows || !rows.length) return null;
    const newest = Math.max(0, ...rows.flatMap((p) => (p.matches || []).map((m) => m.ts || 0)));
    if (!newest) return null;
    const from = newest - RELIANCE_DAYS * 86400;
    const tally = rows.map((p) => {
      let goals = 0, shots = 0, apps = 0;
      for (const m of p.matches || []) {
        if (!m.ts || m.ts < from) continue;
        apps++;
        goals += m.goals || 0;
        shots += m.shots || 0;
      }
      return { name: p.name, goals, shots, apps };
    });
    const tot = tally.reduce((a, r) => ({ goals: a.goals + r.goals, shots: a.shots + r.shots }),
                             { goals: 0, shots: 0 });
    if (!(tot.goals > 0)) return null;
    const share = {};
    for (const r of tally) {
      if (!r.apps) continue;
      share[r.name] = { goals: r.goals / tot.goals, shots: tot.shots > 0 ? r.shots / tot.shots : null,
                        goalsScored: r.goals, apps: r.apps };
    }
    const top = tally.slice().sort((a, b) => b.goals - a.goals)[0];
    return { share, squadGoals: tot.goals, days: RELIANCE_DAYS,
             top: top && top.goals > 0 ? { name: top.name, goals: top.goals / tot.goals,
                                           goalsScored: top.goals } : null };
  }

  function refereeFactor(avg, games, leagueAvg) {
    if (!avg || !games || !leagueAvg) return 1;
    return ((games * avg + REF_SHRINK_GAMES * leagueAvg) / (games + REF_SHRINK_GAMES)) / leagueAvg;
  }
  function refereeFromProfile(name, profile) {
    if (!name || !profile) return null;
    const parts = name.split(/\s+/);
    for (const [ref, [cards, games]] of Object.entries(profile.referees || {})) {
      const rp = ref.split(/\s+/);
      if (rp.length && rp[rp.length - 1].toLowerCase() === parts[parts.length - 1].toLowerCase() && rp[0][0].toLowerCase() === parts[0][0].toLowerCase())
        return [cards / games, games];
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Market consensus and trust (builder.py)
  // ---------------------------------------------------------------------------
  function consensus(quotes) {
    const groups = {};
    for (const q of quotes) {
      const opts = Object.entries(q.prices);
      if (opts.length < 2) continue;
      const inv = opts.map(([o, p]) => [o, 1 / p]);
      const overround = inv.reduce((s, [, x]) => s + x, 0) / (OPTION_TOTAL[q.type] || 1);
      if (overround < 0.98) continue;
      const w = (CONSENSUS_WEIGHT[q.book] || 1) * (q.source === "football-data" ? SNAPSHOT_WEIGHT : 1);
      const g = (groups[`${q.type}|${q.value}`] ||= { w: 0, probs: {}, books: new Set() });
      g.w += w; g.books.add(q.book);
      for (const [o, x] of inv) g.probs[o] = (g.probs[o] || 0) + (w * x) / overround;
    }
    const out = {};
    for (const [k, g] of Object.entries(groups))
      out[k] = { probs: Object.fromEntries(Object.entries(g.probs).map(([o, v]) => [o, v / g.w])), books: g.books.size };
    return out;
  }
  const logit = (p) => { p = Math.min(Math.max(p, 1e-4), 1 - 1e-4); return Math.log(p / (1 - p)); };
  function marketTrust(pModel, pMarket, sources) {
    if (sources < DEEP_MARKET_SOURCES) return [MARKET_WEIGHT, false];
    if (pModel != null && pMarket != null && Math.abs(logit(pModel) - logit(pMarket)) > MAX_LOGIT_GAP) return [1, true];
    return [DEEP_MARKET_WEIGHT, false];
  }
  const halfLine = (v) => { const x = parseFloat(v); return Number.isFinite(x) && x !== Math.trunc(x) ? x : null; };

  // ---------------------------------------------------------------------------
  // Analysis of one fixture (builder.analyse)
  // ---------------------------------------------------------------------------
  async function analyse(league, game) {
    const id = String(game.id), hc = game.homeCompetitor, ac = game.awayCompetitor;
    const home = hc.name, away = ac.name, kickoff = game.startTime ? new Date(game.startTime) : null;
    let meta = ((await data("fixtures.json")) || { fixtures: {} }).fixtures[id] || null;
    // Not in the copy this page has? A match in the next week should be in the files, so that
    // copy is old or didn't load properly (a phone that was offline, a slow connection): fetch them fresh.
    if (!meta && kickoff && kickoff.getTime() - Date.now() < 7 * 86400e3) {
      const fresh = await getJSON(`${DATA_URL}fixtures.json?t=${Date.now()}`);
      if (fresh && fresh.fixtures) { cache.set(DATA_URL + "fixtures.json", { t: Date.now(), v: fresh }); meta = fresh.fixtures[id] || null; }
    }
    const fd = (meta && meta.fd) || {};
    const [quotes365, detailResp, table, formH, formA, pm, profH, profA, playersH, playersA, recentH, recentA, espn, mfa, learnFile, depthFile] = await Promise.all([
      odds365(id), s365("game", { gameId: id }), standings(league), form(hc.id), form(ac.id),
      meta && meta.pm_slug ? polymarket(meta.pm_slug, home, away) : null,
      fd.home ? data(`profiles/${fd.home[0]}.json`) : null, fd.away ? data(`profiles/${fd.away[0]}.json`) : null,
      // Either side may be null on its own: a national squad is built from its
      // players' club records and one side can resolve while the other doesn't, so
      // a fixture can carry ["intl_5029", null]. Asking for players/null.json would
      // just 404, but the guard says what is going on.
      playerFile(meta, 0), playerFile(meta, 1),
      recentForm(hc.id), recentForm(ac.id),
      // ESPN's lineups only matter close to kick-off (they're published about an hour before).
      kickoff && kickoff.getTime() - Date.now() < 4 * 3600e3 ? espnLineups(league, home, away, kickoff).catch(() => null) : null,
      // Malta's own federation, in the browser. Runs from four hours before
      // kick-off until three after, so an in-play page gets the real eleven too.
      kickoff && kickoff.getTime() - Date.now() < 4 * 3600e3 && Date.now() - kickoff.getTime() < 3 * 3600e3
        ? mfaLineups(league, hc.id, ac.id, kickoff).catch(() => null) : null,
      // The corrections the record has EARNED — data/learn.json, written by
      // engine/grade.mjs, which publishes a market's shift only once its own
      // walk-forward A/B has watched that shift help. Fetched here, with the
      // other data files and on their 30-minute cache, because this has to be in
      // hand before a single leg is priced: legsOf() reads `learning` and the
      // first thing to price anything in this page comes out of this function.
      // Missing or 404 (an old deploy, a page opened offline) leaves the table
      // empty, which is exactly how HAWK priced before this existed.
      //
      // Skipped entirely once a table is set, which also keeps it out of node:
      // grade.mjs sets {} up front, so this never fires there. It mattered —
      // getJSON retries three times with backoff and caches only successes, so
      // on a box with nothing on 127.0.0.1:8000 this would have burned about
      // two seconds and three warnings on EVERY graded match.
      learningSet ? null : data("learn.json"),
      // Measured per league, so it must be in hand before a single leg is
      // priced -- the same reason learn.json is fetched here, on the same
      // 30-minute cache. Unlike learn.json this is NOT skipped under
      // learningSet: grade.mjs wants it too, because a leg it cannot price is
      // a leg it should not be recording builds for either.
      data("bookdepth.json"),
    ]);
    // Only a table that actually arrived counts, so a transient 404 leaves the
    // engine uncorrected (today's behaviour) and lets the next match retry.
    if (!learningSet && learnFile && learnFile.shifts) setLearning(learnFile.shifts);
    if (depthFile && depthFile.absent) setBookDepth(depthFile.absent);
    // The same file carries which markets the builder should reach for LAST.
    // setTrust had existed since the rebuild with no caller at all, so `trust`
    // was always {} and every market scored alike — a market whose correction
    // is measured to make things WORSE was picked as readily as one HAWK has
    // never been wrong about. Guarded the same way: an absent table leaves the
    // builder choosing exactly as it did before.
    if (learnFile && learnFile.trust) setTrust(learnFile.trust);
    const detail = (detailResp && detailResp.game) || {};
    const fdH = fd.home && fd.home[1], fdA = fd.away && fd.away[1];
    const warnings = [];
    if (!meta) warnings.push("This fixture isn't in HAWK's data files yet (they refresh every few hours) — using bookmaker prices only, no player legs.");
    // A source that was down leaves last-good files behind: say how old they are.
    const builtAt = (files, hours) => files.map((f) => f && f.built && Date.parse(f.built)).filter((t) => t && Date.now() - t > hours * 3600e3);
    const when = (t) => new Date(t).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    /* WHAT STALE ACTUALLY MEANS HERE, because the old test got it wrong in
       both halves.

       It read "player file older than 12 hours" and reported it as an outage
       naming StatsHub. A club's player file is only rewritten WHEN THAT CLUB
       PLAYS, so "older than 12 hours" is true of nearly every fixture on the
       card: Arsenal's read "from Tue 24 Nov" for five days because Arsenal
       last played on the 24th, which is not a fault and not news. And StatsHub
       stopped being the source on 2026-10-29, when the pipeline moved to
       365Scores' own per-match stats (engine/sources.py, s365_players) keyed on
       the game id rather than a club name. Checked 29 Nov: 365Scores serves
       them live, Toulouse's file was rebuilt on the 28th and Rennes' on the
       27th. Nothing was broken; a warning fired on every match for a month
       saying it was.

       The profile file IS rewritten every run -- its `built` equals
       meta.generated -- so it is the one thing here that tracks the BUILD
       rather than the fixture list. One warning off that covers both: if the
       build has not run, nothing is fresh; if it has, a club's old player file
       just means they have not played. */
    const oldBuild = builtAt([profH, profA], 6);
    if (oldBuild.length) warnings.push(`HAWK's data files were last rebuilt ${
      when(Math.min(...oldBuild))} — anything played since may not be in them.`);

    let quotes = dedupeQuotes([...quotes365, ...((meta && meta.uk) || [])]);
    if (pm) quotes.push({ book: "Polymarket", type: 1, market: "Full Time Result", value: "", source: "Polymarket",
                          prices: { 1: 1 / pm.home, X: 1 / pm.draw, 2: 1 / pm.away } });
    /* A FINAL HAS NO "TO QUALIFY". Bet365 prices the one-off Super Cup final as
       "To Lift Trophy" -- 365Scores line type 40, Inter 1.44 / Lazio 2.62 on
       22 Dec 2026 -- not as To Qualify (39). It is the same question, who goes
       through when extra time and penalties count, with the same two options,
       so the type-40 prices are copied under 39 when 39 is absent and every
       To Qualify leg, price and settlement works unchanged. `lift` only picks
       the wording. */
    const lift = !quotes.some((q) => q.type === 39) && quotes.some((q) => q.type === 40 && q.book === PRICE_BOOK);
    if (lift) for (const q of quotes.filter((x) => x.type === 40)) quotes.push({ ...q, type: 39, market: "To Qualify" });
    const cons = consensus(quotes);
    // priceBookMissing only ever asked whether the book is in the feed AT ALL,
    // which is yes for every league HAWK carries. This is the other half of the
    // question: it is here, and it does not price some of what HAWK models.
    const offBookHere = bookDepth[league] || [];
    if (offBookHere.length)
      warnings.push(`${PRICE_BOOK} doesn't price ${offBookHere.join(", ").toLowerCase()} in this league — HAWK still works those out, but there is no price to back them at, so they are kept out of builds.`);
    if (!quotes.length) warnings.push("No odds found for this game on any source yet.");
    else if (priceBookMissing(quotes))
      warnings.push(`${PRICE_BOOK} isn't in the odds feed for this game — other bookmakers are, so the chances are fine, but anything that needs ${PRICE_BOOK}'s own price (the value rows, the pick, single bets) will be empty.`);

    const lineups = {}, lineupCheck = {};
    const memberName = Object.fromEntries((detail.members || []).map((m) => [m.id, m.name]));
    const memberNum = Object.fromEntries((detail.members || []).map((m) => [m.id, m.jerseyNumber]));
    for (const [side, key] of [["home", "homeCompetitor"], ["away", "awayCompetitor"]]) {
      const lu = (detail[key] || {}).lineups || {};
      lineups[side] = { status: lu.status || "Not published", formation: lu.formation || null, source: lu.status === "Confirmed" ? "365Scores" : null };
      const e = espn && espn[side];
      if (!e || e.starters.length < 11) continue;
      if (lineups[side].status !== "Confirmed") {
        // 365Scores hasn't confirmed it yet — ESPN has: use ESPN's XI.
        lineups[side] = { status: "Confirmed", formation: e.formation || lineups[side].formation, source: "ESPN" };
      } else {
        // Both have it: do they name the same XI? The same player can be spelt
        // two ways ("Fabrício Garcia" / "Fabrício Andrade" — one man, two
        // surnames), so the shirt number settles it, and a single leftover name
        // on each side with the same first name is the same player too.
        const xi365 = (lu.members || []).filter((m) => m.statusText === "Starting").map((m) => ({ name: memberName[m.id], num: shirt(memberNum[m.id]) })).filter((x) => x.name);
        const same = (a, b) => samePlayer(a.name, b.name) || (a.num && b.num && a.num === b.num);
        let only365 = xi365.filter((a) => !e.starters.some((b) => same(a, b)));
        let onlyEspn = e.starters.filter((b) => !xi365.some((a) => same(a, b)));
        const first = (n) => norm(n).split(" ")[0] || "";
        const firsts = (list) => list.map((x) => first(x.name)).sort().join("|");
        if (only365.length && only365.length === onlyEspn.length && firsts(only365) === firsts(onlyEspn)) { only365 = []; onlyEspn = []; }
        lineupCheck[side] = { agree: !only365.length && !onlyEspn.length, only365: only365.map((a) => a.name), onlyEspn: onlyEspn.map((b) => b.name) };
        lineups[side].source = "365Scores + ESPN";
      }
    }
    // Malta's XI, from the federation that publishes it — fetched right here,
    // in the browser, the same way ESPN's is. Lowest of the three in priority:
    // it only speaks where 365Scores and ESPN are both silent, which on a
    // Maltese match is four games in five.
    const mfaXi = {};
    for (const side of ["home", "away"]) {
      const xi = mfa && mfa[side];
      if (!xi || lineups[side].status === "Confirmed") continue;
      if (xi.filter((p) => p.start).length !== 11) continue;
      mfaXi[side] = xi;
      // `fetched` is now "a moment ago" rather than "whenever the build last
      // ran", but it is kept because the card prints it and an honest stamp
      // costs nothing.
      lineups[side] = { status: "Confirmed", formation: lineups[side].formation, source: "Malta FA",
                        fetched: mfa.fetched || null };
    }

    const confirmed = lineups.home.status === "Confirmed" && lineups.away.status === "Confirmed";
    // (If they still name someone different, HAWK goes with 365Scores' XI — the lineup card says so quietly.)
    if (!confirmed) warnings.push("Lineups not confirmed yet — HAWK rule: don't lock the ticket until they are.");

    // 365Scores names no official for a Maltese game; the federation does. The
    // name alone, with no average beside it — HAWK has no card history for any
    // Maltese referee, so refFactor stays neutral and the card model is unmoved.
    let refName = ((detail.officials || [])[0] || {}).name
      || (mfa && (mfa.referees || [])[0]) || null;
    let refAvg = null, refGames = null, refSource = null;
    if (meta && meta.ref && meta.ref.avg_cards) { refName = meta.ref.name; refAvg = meta.ref.avg_cards; refGames = meta.ref.games; refSource = "StatsHub"; }
    else if (refName) { const r = refereeFromProfile(refName, profH); if (r) { [refAvg, refGames] = r; refSource = "football-data"; } }
    const refFactor = refereeFactor(refAvg, refGames, profH && profH.avg_cards_total);

    const lamModel = profH && profA ? expectedPair(profH, fdH, profA, fdA, "goals") : null;
    // A national side has no league to be rated in, so saying "their league isn't
    // in HAWK's ratings" reads as a fault when it is simply how internationals
    // work — and saying it once per team said it twice for the same reason.
    if (INTL.has(league) && !fdH && !fdA && meta)
      warnings.push("National teams have no season ratings in HAWK — the result, goals, corner and card chances come from the bookmakers' prices.");
    else for (const [team, fdName, p] of [[home, fdH, profH], [away, fdA, profA]]) {
      if (!fdName && meta) warnings.push(`${team}: their league isn't in HAWK's team ratings (football-data covers the main European leagues) — their chances come from the bookmakers' prices.`);
      else if (p && ((p.teams[fdName] || {}).games_this_season || 0) < 3)
        warnings.push(`${team}: under 3 league games this season, ratings lean on last season${(p.teams[fdName] || {}).promoted ? " (promoted — starts from a below-average prior)" : ""}.`);
    }
    const c1x2 = cons["1|"];
    const p1x2 = c1x2 && ["1", "X", "2"].every((k) => k in c1x2.probs) ? [c1x2.probs["1"], c1x2.probs.X, c1x2.probs["2"]] : null;
    const totals = Object.entries(cons).filter(([k, c]) => k.startsWith("3|") && halfLine(k.slice(2)) != null && "Over" in c.probs)
      .map(([k, c]) => [parseFloat(k.slice(2)), c.probs.Over]);
    const lamMarket = p1x2 || totals.length ? fitGoalLambdas(p1x2, totals) : null;
    let lamBlend = null, ignored = false, marketW = null;
    if (lamModel || lamMarket) {
      let weight = MARKET_WEIGHT;
      if (lamModel && p1x2) {
        const Mm = scoreMatrix(...lamModel);
        const pm1x2 = [sumCells(Mm, (i, j) => i > j), sumCells(Mm, (i, j) => i === j), sumCells(Mm, (i, j) => i < j)];
        const trust = pm1x2.map((p, k) => marketTrust(p, p1x2[k], c1x2.books));
        weight = Math.max(...trust.map((t) => t[0]));
        ignored = trust.some((t) => t[1]);
      }
      lamBlend = [0, 1].map((k) => blend(lamModel ? lamModel[k] : null, lamMarket ? lamMarket[k] : null, weight));
      marketW = !lamMarket ? 0 : !lamModel ? 1 : weight;   // how much of HAWK's number is the bookmakers'
    }
    if (ignored) warnings.push("HAWK's goal model disagrees strongly with the bookmakers on this match (usually a big favourite it underrates) — trusting the market instead.");

    const derby = derbyOf(home, away);
    const statModel = {}, statMarket = {}, statBlend = {};
    for (const [t, stat] of Object.entries(STAT_TYPES)) {
      const pair = profH && profA ? expectedPair(profH, fdH, profA, fdA, stat) : null;
      let total = pair ? pair[0] + pair[1] : null;
      // The derby multiplier sits beside the referee's, on the model total only:
      // see DERBY_CARD_FACTOR above for why here and not on the blended number.
      if (total && stat === "cards") total = total * refFactor * (derby ? DERBY_CARD_FACTOR : 1) + RED_POINTS;
      statModel[stat] = total;
      const lines = Object.entries(cons).filter(([k, c]) => k.startsWith(`${t}|`) && halfLine(k.split("|")[1]) != null && "Over" in c.probs)
        .map(([k, c]) => [parseFloat(k.split("|")[1]), c.probs.Over]);
      statMarket[stat] = lines.length ? fitTotalLambda(lines) : null;
      statBlend[stat] = blend(total, statMarket[stat]);
    }
    return {
      id, league, home, away, homeComp: hc, awayComp: ac, kickoff, inPlay: !!(kickoff && kickoff < new Date()),
      // inPlay only means the kick-off has passed, and now that a finished match
      // can be opened at all that is no longer enough to label one: the hero read
      // "Live" on a game that ended three hours ago. statusGroup 4 is 365Scores'
      // own word for finished. inPlay is left alone because other callers read it.
      finished: game.statusGroup === 4,
      quotes, cons, lift, polymarket: pm, lineups, confirmed, espn, mfaXi, lineupCheck, detail, table, form: { home: formH, away: formA }, recentForm: { home: recentH, away: recentA },
      referee: { name: refName, avg: refAvg, games: refGames, source: refSource, factor: refFactor },
      // The fixture's name when it is a derby, else null. Carried so the card can
      // say why the card lines moved, and so grading can score derby matches apart.
      derby, derbyFactor: derby ? DERBY_CARD_FACTOR : 1,
      profiles: [profH, fdH, profA, fdA], lamModel, lamMarket, lamBlend, M: lamBlend ? scoreMatrix(...lamBlend) : null, marketW, ignored,
      // Both teams rated within the same league: only then can HAWK's own
      // ratings be compared head to head (a League One side isn't "45%" v Brentford).
      sameLeague: !!(fd.home && fd.away && fd.home[0] === fd.away[0]),
      statModel, statMarket, statBlend, players: [playersH, playersA], warnings,
    };
  }

  // ---------------------------------------------------------------------------
  // Squads (sim.py)
  // ---------------------------------------------------------------------------
  function playerRows(file) {
    if (!file) return [];
    const f = file.fields;
    return file.players.map((p) => ({ name: p.name, position: p.position,
      matches: p.m.map((row) => Object.fromEntries(f.map((k, i) => [k, k === "home" || k === "sub_in" ? !!row[i] : row[i]]))) }));
  }
  // Which of the team's StatsHub players is this lineup name? The usual name
  // match, plus two careful extras for names the sources write differently:
  //  - transliterations: nearly the same surname ("Yarmolyuk" / "Yarmoliuk")
  //  - keepers: same first name and both goalkeepers ("Daniel Heuer" /
  //    "Daniel Fernandes") — only for keepers, where it can't pick the wrong man.
  // A new signing with no StatsHub record stays unmatched (no borrowed stats).
  function matchPlayer(name, pos, rows) {
    const names = rows.map((r) => r.name);
    if (!names.length) return null;
    const hit = bestMatch(name, names, 0.6);
    if (hit) return hit;
    const tok = (s) => norm(s).split(" ").filter((t) => t.length >= 3);
    const mine = tok(name), last = mine[mine.length - 1] || "";
    const scored = rows.map((r) => {
      const t = tok(r.name), l = t[t.length - 1] || "";
      let s = 0;
      if (last && l && last[0] === l[0] && bigramRatio(last, l) >= 0.7) s = 0.7;
      if (pos === "G" && r.position === "G" && mine[0] && t[0] === mine[0]) s = Math.max(s, 0.65);
      if (pos && r.position && pos !== r.position) s -= 0.3;
      return [s, r.name];
    }).sort((a, b) => b[0] - a[0]);
    return scored[0][0] >= 0.6 && (!scored[1] || scored[0][0] - scored[1][0] >= 0.1) ? scored[0][1] : null;
  }
  // The team's last n games (their kick-off times) from all its players' logs,
  // and a player's minutes in them. "Who plays lately" must be measured in the
  // team's recent games: a player's own last 5 can be from last season (he's
  // since left, or has been injured for months).
  function teamGames(rows, n = 5) {
    const ts = [...new Set(rows.flatMap((p) => p.matches.map((m) => m.ts)).filter(Boolean))].sort((a, b) => b - a);
    return new Set(ts.slice(0, n));
  }
  const minutesIn = (matches, games) => (matches || []).reduce((s, m) => s + (games.has(m.ts) ? m.minutes : 0), 0);
  // A missing number is null here, and `s + null` is `s + 0` — so every sum in
  // this function has to say what it means by absent. A file that carries goals
  // but no xG is not a player who generated no xG.
  const nil = (v) => v === null || v === undefined;
  const totalsOf = (ms) => [
    ms.reduce((s, m) => s + m.minutes, 0),
    ms.reduce((s, m) => s + (nil(m.shots) ? 0 : m.shots), 0),
    ms.reduce((s, m) => s + (nil(m.sot) ? 0 : m.sot), 0),
    // Blend with xG only where there IS xG. Without this guard a Maltese goal
    // counted as (1 - XG_WEIGHT) of a goal, quietly shrinking every scorer rate
    // in the league by the weight the model gives xG.
    ms.reduce((s, m) => s + (nil(m.xg) ? m.goals : XG_WEIGHT * m.xg + (1 - XG_WEIGHT) * m.goals), 0),
    ms.reduce((s, m) => s + m.yellow + m.red, 0)];
  function positionPriors(players) {
    const pooled = {};
    for (const p of players) {
      const t = totalsOf(p.matches);
      if (t[0] < 300 || !DEFAULT_RATES[p.position]) continue;
      const acc = (pooled[p.position] ||= { mins: 0, shotMins: 0, shots: 0, sot: 0, goals: 0, cards: 0 });
      acc.mins += t[0]; acc.goals += t[3]; acc.cards += t[4];
      // Shots are pooled only over the minutes somebody actually counted them
      // in. Pooling Malta's minutes with Malta's (absent) shots made the league
      // prior exactly zero, which is the one value that turns "we don't know"
      // into "he never shoots" — and it would have done it through the back
      // door, after rates() had already been taught to fall back to the prior.
      if (hasShotCounts(p.matches)) { acc.shotMins += t[0]; acc.shots += t[1]; acc.sot += t[2]; }
    }
    const priors = { ...DEFAULT_RATES };
    for (const [pos, a] of Object.entries(pooled)) {
      const base = DEFAULT_RATES[pos];
      priors[pos] = [
        a.shotMins ? (90 * a.shots) / a.shotMins : base[0],
        a.shotMins ? (90 * a.sot) / a.shotMins : base[1],
        (90 * a.goals) / a.mins, (90 * a.cards) / a.mins];
    }
    return priors;
  }
  // Data files built before the extra stats were added don't have them — those
  // rows have no `fouls` key at all. Malta's DO have the key and hold null,
  // because the field exists and nobody fills it, so this has to reject both:
  // on `!== undefined` alone Malta passed as a file with extras and HAWK would
  // have offered tackle and foul legs priced off nothing.
  const hasExtras = (matches) => matches.length > 0 && !nil(matches[0].fouls);
  // And a file can carry minutes, goals and cards while nobody ANYWHERE counts
  // that league's shots — Malta, where the federation publishes the only
  // per-player record there is and its own statistics endpoint is empty. Those
  // rows hold null, which is an absence and not a zero. Every row is checked,
  // not just the newest: one null row in twenty understates the total, and an
  // understated shot count is the dangerous direction — it makes "under 0.5
  // shots" look like value. A player with one gap gets no shot leg instead.
  const hasShotCounts = (matches) => matches.length > 0 && matches.every((m) => m.shots !== null && m.shots !== undefined);
  const extraValue = (m, k) => (k === "assists" ? XG_WEIGHT * (m.xa || 0) + (1 - XG_WEIGHT) * (m.assists || 0) : m[k] || 0);
  function extraPriors(players) {
    const pooled = {};
    for (const p of players) {
      if (!hasExtras(p.matches) || !EXTRA_DEFAULTS[p.position]) continue;
      const mins = p.matches.reduce((s, m) => s + m.minutes, 0);
      if (mins < 300) continue;
      const acc = (pooled[p.position] ||= { mins: 0 });
      acc.mins += mins;
      for (const k of EXTRA_STATS) acc[k] = (acc[k] || 0) + p.matches.reduce((s, m) => s + extraValue(m, k), 0);
    }
    const priors = { ...EXTRA_DEFAULTS };
    for (const [pos, acc] of Object.entries(pooled)) priors[pos] = Object.fromEntries(EXTRA_STATS.map((k) => [k, (90 * acc[k]) / acc.mins]));
    return priors;
  }
  function rates(matches, prior, pos, xprior) {
    const [mins, shots, sot, goals, cards] = totalsOf(matches);
    const w = (mins + PRIOR_MINUTES) / 90, v = PRIOR_MINUTES / 90;
    // Goals and cards are counted everywhere, so they shrink against the
    // player's real minutes. Shots may be counted NOWHERE, and then his minutes
    // must not dilute the prior: 900 minutes of uncounted shots would read as
    // 900 minutes of taking none and price him as a man who never shoots. With
    // no counts he falls back to the position average exactly, and the shot
    // legs are withheld altogether (shot_data, read where the legs are made).
    const shotData = hasShotCounts(matches);
    const sw = shotData ? w : v;
    let [sh90, sot90] = [shots, sot].map((x, i) => ((shotData ? x : 0) + prior[i] * v) / sw);
    let [g90, c90] = [goals, cards].map((x, i) => (x + prior[i + 2] * v) / w);
    sot90 = Math.max(sot90, g90 * 1.05);
    sh90 = Math.max(sh90, sot90 * 1.1);
    const starts = matches.filter((m) => !m.sub_in).map((m) => m.minutes);
    const typical = START_MINUTES[pos] || 82;
    const startMin = Math.min(90, Math.max(55, (starts.reduce((s, x) => s + x, 0) + PRIOR_STARTS * typical) / (starts.length + PRIOR_STARTS)));
    // Per-90 extras, shrunk to the position average the same way; null when
    // the team's data file predates them (legs shouldn't rest on averages alone).
    const x = xprior && (!matches.length || hasExtras(matches))
      ? Object.fromEntries(EXTRA_STATS.map((k) => [k, (matches.reduce((s, m) => s + extraValue(m, k), 0) + xprior[k] * v) / w])) : null;
    const sv90 = x && mins > 0 ? (90 * matches.reduce((s, m) => s + (m.saves || 0), 0)) / mins : null;
    return { sh90, sot90, g90, c90, x, sv90, shot_data: shotData, start_min: startMin, minutes: mins, apps: matches.length };
  }
  function buildSquads(an) {
    const members = Object.fromEntries((an.detail.members || []).map((m) => [m.id, m]));
    const sh = { home: playerRows(an.players[0]), away: playerRows(an.players[1]) };
    const priors = positionPriors([...sh.home, ...sh.away]), xpriors = extraPriors([...sh.home, ...sh.away]);
    const squads = {}, missing = {}, lineupGuess = {};
    an.missing = missing;
    an.lineupGuess = lineupGuess;   // side -> true when HAWK guessed the XI (365Scores had none)
    for (const [side, key] of [["home", "homeCompetitor"], ["away", "awayCompetitor"]]) {
      const lineup = (an.detail[key] || {}).lineups || {};
      const fromEspn = an.lineups[side].source === "ESPN", confirmed = an.lineups[side].status === "Confirmed";
      const fromMfa = an.lineups[side].source === "Malta FA" && (an.mfaXi || {})[side];
      const byName = Object.fromEntries(sh[side].filter((p) => p.name).map((p) => [p.name, p]));
      const teamHasExtras = sh[side].some((p) => hasExtras(p.matches));
      // Team news: 365Scores lists injured/suspended ("Missing") and doubtful players.
      const news = (lineup.members || []).filter((m) => m.statusText === "Missing" || m.statusText === "Doubtful").map((m) => {
        const info = members[m.id] || {}, inj = m.injury || {};
        return { name: info.name || "?", status: m.statusText, reason: inj.reason && inj.reason !== "-" ? inj.reason : null,
                 back: inj.expectedReturn && inj.expectedReturn !== "Unknown" ? inj.expectedReturn : null, pos: POSITIONS[(m.position || {}).name] || null };
      });
      missing[side] = news;
      const listed = (name, status) => news.some((o) => o.status === status && nameSimilarity(o.name, name) >= 0.85);
      let entries = (lineup.members || []).filter((m) => m.statusText === "Starting" || m.statusText === "Substitute").map((m) => {
        const info = members[m.id] || {}, y = m.yardFormation;
        // Where he plays on the pitch (for the lineup view): depth 0 = own goal … 100 = attack, side 0 … 100.
        const field = y && y.fieldLine != null ? { depth: y.fieldLine, side: y.fieldSide } : null;
        return [info.name || "?", m.statusText, POSITIONS[(m.position || {}).name], info.athleteId ? athletePhoto(info) : null,
                field, shirt(info.jerseyNumber), info.shortName || null];
      });
      // Faces: 365Scores' photo, else ESPN's headshot (a second source for the players 365Scores has none for).
      const espnSide = (an.espn && an.espn[side]) || null, espnAll = espnSide ? [...espnSide.starters, ...espnSide.subs] : [];
      const espnPhoto = (name) => { const p = espnAll.find((x) => x.photo && samePlayer(x.name, name)); return p ? p.photo : null; };
      const photo365 = (name) => { const m = Object.values(members).find((x) => x.athleteId && x.name && samePlayer(x.name, name)); return m ? athletePhoto(m) : null; };
      if (fromEspn) {
        // The confirmed XI from ESPN (365Scores didn't have it yet). No pitch
        // positions: the lineup view lays these out by position.
        const e = an.espn[side];
        entries = [...e.starters.map((p) => [p.name, "Starting", p.pos, photo365(p.name) || p.photo, null, p.num, null]),
                   ...e.subs.map((p) => [p.name, "Substitute", p.pos, photo365(p.name) || p.photo, null, p.num, null])];
      } else if (fromMfa) {
        // Malta's XI, from the federation. It publishes whether a man is a
        // keeper and nothing else about where he plays, so everyone else goes
        // in without a position and picks one up from his own record below —
        // which is the same place a 365Scores entry without a position lands.
        entries = (an.mfaXi[side] || []).map((p) =>
          [p.name, p.start ? "Starting" : "Substitute", p.gk ? "G" : null, photo365(p.name), null, shirt(p.num), null]);
      } else if (!entries.some((e) => e[1] === "Starting") && sh[side].length) {
        // No lineup from 365Scores: the most-used players in the team's last 5
        // games (minus the injured and suspended) in a real shape — a keeper,
        // 4 at the back, and 3-3 or 4-2 up front depending on whether a third
        // forward has been playing. Short lines are filled with the next most-used.
        const games = teamGames(sh[side]), mins = (p) => minutesIn(p.matches, games);
        const recent = sh[side].filter((p) => !listed(p.name, "Missing") && mins(p) > 0).sort((a, b) => mins(b) - mins(a));
        const of = (pos) => recent.filter((p) => (p.position || "M") === pos);
        const fwd = of("F"), threeUp = fwd.length >= 3 && mins(fwd[2]) >= 200;
        const xi = [of("G")[0], ...of("D").slice(0, 4), ...of("M").slice(0, threeUp ? 3 : 4), ...fwd.slice(0, threeUp ? 3 : 2)].filter(Boolean);
        for (const p of recent) { if (xi.length >= 11) break; if (!xi.includes(p) && p.position !== "G") xi.push(p); }
        const bench = recent.filter((p) => !xi.includes(p)).slice(0, 7);
        entries = [...xi.map((p) => [p.name, "Starting", p.position, photo365(p.name)]), ...bench.map((p) => [p.name, "Substitute", p.position, photo365(p.name)])];
        lineupGuess[side] = true;
        const count = (pos) => xi.filter((p) => (p.position || "M") === pos).length;
        if (!an.lineups[side].formation) an.lineups[side].formation = `${count("D")}-${count("M")}-${count("F")}`;
      }
      const lastGames = teamGames(sh[side]);
      squads[side] = entries.map(([name, status, pos, photo, field = null, num = null, short = null]) => {
        const match = matchPlayer(name, pos, sh[side]);
        const matches = match ? byName[match].matches : [];
        // Minutes in the team's last 5 games: 0 for a starter = new signing, back
        // from a long injury — or a lineup mistake (the lineup view flags it).
        const teamMins = lastGames.size ? minutesIn(matches, lastGames) : null;
        // Two positions, and they are not interchangeable. `pos` is where 365Scores or
        // ESPN list him for THIS match; StatsHub's is the one his record was built in.
        // extraPriors pools on StatsHub's, so keying the extras prior on today's listing
        // lays a forward's prior over a midfielder's counts — and PRIOR_MINUTES is 450,
        // five whole matches of it, 36-42% of the answer at typical history. It matters
        // most for offsides, where the priors run F 0.55 against M 0.15: measured over
        // 201 matches, 8.5% of starters are listed as a forward while StatsHub has them
        // as a midfielder, and for those the rate came out 60% high. On the graded board
        // that group's legs said 19.6% and landed 13.7%, against 15.1%/16.5% where the
        // two sources agree. Minutes, display and the shots priors keep today's position,
        // which is right for them; only the extras prior follows the record.
        pos = pos || (match && byName[match].position) || "M";
        const xpos = (match && byName[match].position) || pos;
        const r = rates(matches, priors[pos] || DEFAULT_RATES.M, pos, teamHasExtras ? xpriors[xpos] || EXTRA_DEFAULTS.M : null);
        // A doubtful player in a predicted lineup may well not start (and gets no legs).
        const doubt = !confirmed && listed(name, "Doubtful") ? DOUBTFUL_START : 1;
        const alt = espnPhoto(name), photo2 = alt && alt !== photo ? alt : null;
        return { ...r, name, pos, status, photo: photo || photo2, photo2: photo ? photo2 : null, field, num, short, teamMins, start_p: START_PROB[confirmed][status] * doubt, doubtful: doubt < 1,
                 sub_p: status === "Substitute" ? SUB_APPEAR_PROB : 0, has_data: !!match, recent: matches.slice(0, 10),
                 recent_starts: matches.filter((m) => !m.sub_in).slice(0, 10) };
      });
    }
    return squads;
  }

  // ---------------------------------------------------------------------------
  // Simulation (sim.py)
  // ---------------------------------------------------------------------------
  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function poisson(rng, lam) {
    if (lam <= 0) return 0;
    const L = Math.exp(-lam);
    let k = 0, p = 1;
    do { k++; p *= rng(); } while (p > L);
    return k - 1;
  }
  // Corners and cards are overdispersed: their variance runs above their mean,
  // which a plain Poisson cannot represent (Poisson forces variance = mean).
  // The literature fits them with negative binomial / compound Poisson instead.
  // A negative binomial is a Poisson whose RATE varies, which is also the honest
  // description of the thing — some matches are scrappy and some are not, and
  // that is largely settled before a card is shown.
  // The fitted mean is untouched, so everything calibrated to the bookmakers'
  // lines stays put; only the tails widen. Understating the tails makes the far
  // lines look rarer than they are and the middle lines commoner, which is
  // exactly the shape of leg the "no result leg" builds are made of.
  const OVERDISP = { corners: 1.30, cards: 1.25 };   // variance ÷ mean
  // Marsaglia-Tsang gamma, shape >= 1, using the same seeded rng.
  function gamma(rng, shape) {
    if (shape < 1) return gamma(rng, shape + 1) * Math.pow(rng() || 1e-12, 1 / shape);
    const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (let i = 0; i < 64; i++) {
      let x, w;
      do { const u1 = rng() || 1e-12, u2 = rng() || 1e-12;
           x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
           w = 1 + c * x; } while (w <= 0);
      const v = w * w * w, u = rng() || 1e-12;
      if (u < 1 - 0.0331 * x * x * x * x) return d * v;
      if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
    }
    return shape;   // gave up: fall back to the mean
  }
  // One multiplier per MATCH, not per team: a scrappy game produces cards at
  // both ends and a stretched one produces corners at both ends. Drawing them
  // independently would lose that, and it's the home/away association the card
  // papers reach for a copula to describe. Mean 1, variance (v-1)/lam.
  const dispMult = (rng, lam, v) => {
    if (!(v > 1) || !(lam > 0)) return 1;
    const k = lam / (v - 1);
    return gamma(rng, k) / k;
  };
  // How lopsided the corner count is between the two sides. Two independent
  // Poissons — which is what this used to be — can only produce a share that
  // hugs its average: with ten corners in a match it almost never hands eight
  // of them to one team. Real matches do that all the time, because one side
  // camps in the other's half for twenty minutes. Measured over 316 finished
  // matches, the split varies 2.03x as much as independent Poissons allow
  // (12.9 sigma), with a tenth of matches under 25% and a tenth over 86%.
  // A share drawn from a Beta, then the total dealt out with it, gives that
  // spread while leaving the match total exactly as it was — and the total is
  // the part already calibrated to the bookmakers' lines.
  const SPLIT_SPREAD = 2.03;
  const beta = (rng, a, b) => { const x = gamma(rng, a); return x / (x + gamma(rng, b)); };
  function splitShare(rng, share, total) {
    // Beta concentration that reproduces the measured spread at this total.
    if (!(total > 1) || !(share > 0) || !(share < 1)) return share;
    const k = Math.max(0.5, (total - 1) / (SPLIT_SPREAD - 1) - 1);
    return beta(rng, k * share, k * (1 - share));
  }
  const binomial = (rng, n, p) => { let k = 0; for (let i = 0; i < n; i++) if (rng() < p) k++; return k; };
  function teamExpectations(an) {
    const M = an.M;
    let gh = 0, ga = 0;
    for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) { gh += i * M[i][j]; ga += j * M[i][j]; }
    const goals = [gh, ga];
    const [profH, fdH, profA, fdA] = an.profiles;
    const pair = (stat) => (profH && profA ? expectedPair(profH, fdH, profA, fdA, stat) : null);
    const scaled = (p, total) => (p && total && p[0] + p[1] > 0 ? p.map((v) => (v * total) / (p[0] + p[1])) : p);
    let sot = pair("sot") || [goals[0] * 3.2, goals[1] * 3.2];
    if (an.lamModel) sot = sot.map((s, k) => s * Math.pow(goals[k] / Math.max(an.lamModel[k], 0.1), 0.6));
    sot = scaled(sot, an.statBlend.sot).map((s, k) => Math.max(s, goals[k] + 0.6));
    let shots = pair("shots");
    shots = shots ? shots.map((x, k) => Math.max(x, sot[k] * 1.6)) : [sot[0] * 2.8, sot[1] * 2.8];
    let cards = pair("cards");
    cards = cards ? cards.map((c) => c * an.referee.factor) : [2.1, 2.1];
    cards = scaled(cards, an.statBlend.cards);
    // Each team's share of the (market-calibrated) corner total, from the ratings.
    const corners = an.statBlend.corners || 9.8;
    const cornersTeam = scaled(pair("corners"), corners) || [corners * 0.55, corners * 0.45];
    return { goals, sot, shots, cards, corners, cornersTeam };
  }
  // Share each simulation's `counts` events among players (weights per sim
  // and player, row-major) plus a small "rest of team" bucket.
  function allocate(rng, counts, weights, k) {
    const n = counts.length, out = new Int16Array(n * k);
    let mean = 0;
    for (let s = 0; s < n; s++) for (let i = 0; i < k; i++) mean += weights[s * k + i];
    const rest = REST_SHARE * Math.max(mean / n, 1e-6);
    for (let s = 0; s < n; s++) {
      const c = counts[s];
      if (!c) continue;
      let total = rest;
      for (let i = 0; i < k; i++) total += weights[s * k + i];
      for (let e = 0; e < c; e++) {
        let u = rng() * total, i = 0;
        for (; i < k; i++) { u -= weights[s * k + i]; if (u < 0) break; }
        if (i < k) out[s * k + i]++;
      }
    }
    return out;
  }
  // Goals and their assists, event by event, so nobody assists his own goal.
  // Each goal gets an assist with probability ASSIST_SHARE.
  function allocateGoals(rng, counts, wGoal, wAssist, k) {
    const n = counts.length, goals = new Int16Array(n * k), assists = new Int16Array(n * k);
    const meanOf = (w) => { let m = 0; for (let x = 0; x < w.length; x++) m += w[x]; return m / n; };
    const restG = REST_SHARE * Math.max(meanOf(wGoal), 1e-6), restA = REST_SHARE * Math.max(meanOf(wAssist), 1e-6);
    const pick = (w, s, total, skip) => {
      let u = rng() * total;
      for (let i = 0; i < k; i++) { if (i === skip) continue; u -= w[s * k + i]; if (u < 0) return i; }
      return -1; // rest of the team
    };
    for (let s = 0; s < n; s++) {
      const c = counts[s];
      if (!c) continue;
      let totG = restG, totA = restA;
      for (let i = 0; i < k; i++) { totG += wGoal[s * k + i]; totA += wAssist[s * k + i]; }
      for (let e = 0; e < c; e++) {
        const scorer = pick(wGoal, s, totG, -1);
        if (scorer >= 0) goals[s * k + scorer]++;
        if (rng() >= ASSIST_SHARE) continue;
        const helper = pick(wAssist, s, totA - (scorer >= 0 ? wAssist[s * k + scorer] : 0), scorer);
        if (helper >= 0) assists[s * k + helper]++;
      }
    }
    return { goals, assists };
  }
  // Scanning dozens of matches runs the same simulation for each one, and each
  // run blocks the screen. A scan uses a third of the simulations: plenty to rank
  // matches, a third of the work and a third of the memory. Opening a match
  // re-simulates it in full.
  let scanSims = false;
  function simulate(an, squads) {
    const rng = mulberry32(7), n = scanSims ? SCAN_SIMS : N_SIMS, exp = teamExpectations(an), M = an.M;
    const cells = [], cum = [];
    let acc = 0;
    for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) { acc += M[i][j]; cells.push([i, j]); cum.push(acc); }
    const goals = { home: new Int16Array(n), away: new Int16Array(n) };
    const half1 = { home: new Int16Array(n), away: new Int16Array(n) }; // first-half goals
    const first = new Int8Array(n); // 1 = home scored first, 2 = away, 0 = no goal
    // Bet365's Early Payout: was the team ever 2 goals ahead?
    const twoUp = { home: new Uint8Array(n), away: new Uint8Array(n) };
    const order = mulberry32(11);   // its own stream, so the rest of the simulation is unchanged
    for (let s = 0; s < n; s++) {
      const u = rng() * acc;
      let lo = 0, hi = cum.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < u) lo = mid + 1; else hi = mid; }
      const h = cells[lo][0], a = cells[lo][1];
      goals.home[s] = h; goals.away[s] = a;
      // Each goal falls in the first half with probability HALF_SHARE, and
      // given the score every order of the goals is equally likely.
      for (let e = 0; e < h; e++) if (rng() < HALF_SHARE) half1.home[s]++;
      for (let e = 0; e < a; e++) if (rng() < HALF_SHARE) half1.away[s]++;
      rng();   // (kept so the random stream — and every other number — stays the same)
      // The goals in order: the first half's, then the second half's, each
      // half in a random order. Gives the first scorer and the biggest leads.
      let d = 0, fs = 0;
      for (const [rh0, ra0] of [[half1.home[s], half1.away[s]], [h - half1.home[s], a - half1.away[s]]]) {
        let rh = rh0, ra = ra0;
        while (rh + ra > 0) {
          const home = order() * (rh + ra) < rh;
          if (home) { rh--; d++; } else { ra--; d--; }
          if (!fs) fs = home ? 1 : 2;
          if (d >= 2) twoUp.home[s] = 1;
          if (d <= -2) twoUp.away[s] = 1;
        }
      }
      first[s] = fs;
    }
    const cornersTeam = { home: new Int16Array(n), away: new Int16Array(n) }, corners = new Int16Array(n);
    // How stretched this particular match is, drawn once and applied to both
    // teams — see dispMult. Poisson alone can't produce the fat tails corners
    // and cards really have, so the far lines came out rarer than they are.
    const cornerLam = exp.cornersTeam[0] + exp.cornersTeam[1];
    const cardLam = exp.cards[0] + exp.cards[1];
    const cornerMult = new Float64Array(n), cardMult = new Float64Array(n);
    for (let s = 0; s < n; s++) {
      cornerMult[s] = dispMult(rng, cornerLam, OVERDISP.corners);
      cardMult[s] = dispMult(rng, cardLam, OVERDISP.cards);
    }
    // The match total first — that is the part fitted to the bookmakers' lines,
    // and a sum of two Poissons is the same Poisson, so it is unchanged. Then
    // deal those corners out between the sides with a share that varies the way
    // real matches do (see splitShare). Team lines and "most corners" were the
    // legs paying for the old fixed split.
    const homeShare = cornerLam > 0 ? exp.cornersTeam[0] / cornerLam : 0.5;
    for (let s = 0; s < n; s++) {
      corners[s] = poisson(rng, cornerLam * cornerMult[s]);
      const sh = splitShare(rng, homeShare, corners[s]);
      cornersTeam.home[s] = binomial(rng, corners[s], sh);
      cornersTeam.away[s] = corners[s] - cornersTeam.home[s];
    }
    const teamSot = {}, teamShots = {}, teamCards = {};
    ["home", "away"].forEach((side, t) => {
      const g = goals[side], sot = new Int16Array(n), shots = new Int16Array(n), cards = new Int16Array(n);
      for (let s = 0; s < n; s++) {
        sot[s] = g[s] + poisson(rng, Math.max(exp.sot[t] - exp.goals[t], 0.4));
        shots[s] = sot[s] + poisson(rng, Math.max(exp.shots[t] - exp.sot[t], 0.8));
        cards[s] = poisson(rng, exp.cards[t] * cardMult[s]);
      }
      teamSot[side] = sot; teamShots[side] = shots; teamCards[side] = cards;
    });
    const player = {};
    ["home", "away"].forEach((side) => {
      const other = side === "home" ? "away" : "home";
      const g = goals[side], sot = teamSot[side], shots = teamShots[side], cards = teamCards[side];
      const squad = squads[side] || [], k = squad.length;
      if (!k) return;
      const frac = new Float64Array(n * k);
      for (let s = 0; s < n; s++) for (let i = 0; i < k; i++) {
        const p = squad[i];
        const starts = rng() < p.start_p, subs = !starts && rng() < p.sub_p;
        frac[s * k + i] = (starts ? p.start_min : subs ? SUB_MINUTES : 0) / 90;
      }
      const weighted = (fn) => { const w = new Float64Array(n * k); for (let s = 0; s < n; s++) for (let i = 0; i < k; i++) w[s * k + i] = frac[s * k + i] * fn(squad[i]); return w; };
      const diff = (a, b) => { const d = new Int16Array(n); for (let s = 0; s < n; s++) d[s] = a[s] - b[s]; return d; };
      const xr = (p, key) => (p.x ? p.x[key] : EXTRA_DEFAULTS[p.pos] ? EXTRA_DEFAULTS[p.pos][key] : EXTRA_DEFAULTS.M[key]);
      const pg = allocateGoals(rng, g, weighted((p) => p.g90), weighted((p) => Math.max(xr(p, "assists"), 0.005)), k);
      const pExtraSot = allocate(rng, diff(sot, g), weighted((p) => Math.max(p.sot90 - p.g90, 0.02)), k);
      const pOff = allocate(rng, diff(shots, sot), weighted((p) => Math.max(p.sh90 - p.sot90, 0.05)), k);
      // Fouls, fouls won, tackles and offsides are counted per player. A player
      // who fouls more than usual in a simulation is likelier to be the one booked.
      const counted = {};
      for (const key of ["fouls", "fouled", "tackles", "offsides"]) {
        const arr = new Int16Array(n * k);
        const scale = key === "tackles" ? TACKLE_SCALE : 1;
        for (let s = 0; s < n; s++) for (let i = 0; i < k; i++) { const f = frac[s * k + i]; if (f) arr[s * k + i] = poisson(rng, f * xr(squad[i], key) * scale); }
        counted[key] = arr;
      }
      const wCards = weighted((p) => p.c90);
      for (let s = 0; s < n; s++) for (let i = 0; i < k; i++) {
        const x = s * k + i, lam = frac[x] * xr(squad[i], "fouls");
        wCards[x] *= (0.5 + counted.fouls[x]) / (0.5 + lam); // averages to 1 for a Poisson count
      }
      const pCards = allocate(rng, cards, wCards, k);
      // Saves: the opponent's shots on target that weren't goals, for whoever is in goal.
      const oppSot = teamSot[other], oppGoals = goals[other];
      for (let i = 0; i < k; i++) {
        const p = squad[i], keeper = p.pos === "G";
        const a = { goals: new Int16Array(n), sot: new Int16Array(n), shots: new Int16Array(n), cards: new Int16Array(n),
                    assists: new Int16Array(n), fouls: new Int16Array(n), fouled: new Int16Array(n), tackles: new Int16Array(n),
                    offsides: new Int16Array(n), saves: keeper ? new Int16Array(n) : null };
        for (let s = 0; s < n; s++) {
          const x = s * k + i;
          a.goals[s] = pg.goals[x]; a.sot[s] = pg.goals[x] + pExtraSot[x]; a.shots[s] = a.sot[s] + pOff[x]; a.cards[s] = pCards[x];
          a.assists[s] = pg.assists[x]; a.fouls[s] = counted.fouls[x]; a.fouled[s] = counted.fouled[x];
          a.tackles[s] = counted.tackles[x]; a.offsides[s] = counted.offsides[x];
          if (keeper && frac[x] >= 0.5) a.saves[s] = Math.max(0, oppSot[s] - oppGoals[s]);
        }
        player[`${side}:${i}`] = a;
      }
    });
    return { n, exp, goals, half1, first, twoUp, corners, cornersTeam, teamSot, player, teamCards, squads };
  }

  // ---------------------------------------------------------------------------
  // Legs, prices and tickets (sim.py)
  // ---------------------------------------------------------------------------
  // "(3+)" / "(2 or fewer)" after a line, in plain numbers — bookmaker bet
  // builders word lines differently ("Over 3 Cards" in a 3-way market means
  // 4+), so this makes copying a leg across unambiguous. Whole and quarter
  // lines also say what happens on the boundary number.
  function plainCount(option, line) {
    const x = Number(line);
    if (!Number.isFinite(x) || (option !== "Over" && option !== "Under")) return "";
    const n = Math.floor(x), frac = Math.round((x - n) * 100) / 100, over = option === "Over";
    const fewer = (k) => (k <= 0 ? "0" : `${k} or fewer`);
    if (frac === 0.5) return over ? `(${n + 1}+)` : `(${fewer(n)})`;
    if (frac === 0) return over ? `(${n + 1}+, ${n} = stake back)` : `(${fewer(n - 1)}, ${n} = stake back)`;
    if (frac === 0.25) return over ? `(${n + 1}+; ${n} = half stake back)` : `(${fewer(n - 1)}; ${n} = half win)`;
    return over ? `(${n + 2}+; ${n + 1} = half win)` : `(${fewer(n)}; ${n + 1} = half stake back)`;
  }
  const withCount = (text, option, line) => `${text} ${plainCount(option, line)}`.trim();
  // Bet365's bet builder prices corners and cards 3-way on whole numbers
  // (Over / Exactly / Under): its "Over 3" is 4+ and its "Under 12" is 11 or
  // fewer. So HAWK's Over 3.5 is Bet365's "Over 3", HAWK's Under 11.5 its "Under 12".
  const b365Whole = (option, line, what, team = "") => ({ b365: `${team ? team + ": " : ""}${option} ${option === "Over" ? Math.floor(line) : Math.ceil(line)} ${what}` });

  function mask(n, test) { const m = new Uint8Array(n); for (let s = 0; s < n; s++) m[s] = test(s) ? 1 : 0; return m; }
  const mean = (m) => { let c = 0; for (let s = 0; s < m.length; s++) c += m[s]; return c / m.length; };

  function catalogue(an, sim) {
    const { home, away } = an, n = sim.n, hg = sim.goals.home, ag = sim.goals.away, legs = {};
    const add = (id, label, market, group, arr, extra = {}) => {
      const p = mean(arr);
      if (p >= MIN_LEG_P && p <= MAX_LEG_P) legs[id] = { id, label, market, group, arr, p, fair: 1 / p, kind: "match", ...extra };
    };
    // With Early Payout, a Result leg also wins when that team goes 2 goals up
    // and doesn't hold on — Bet365 has already paid it.
    const resLeg = (side, name, g, o) => {
      const win = mask(n, (s) => g[s] > o[s]);
      const up = sim.twoUp[side];
      /* WHAT THE EARLY-PAYOUT BONUS IS WORTH, kept whatever the EP setting is.

         This is the only probability HAWK adds out of its own head on a result
         market. Everywhere else on it the model is set aside and the number is
         Bet365's own price de-margined — so on a result leg the EP bonus IS the
         edge HAWK reports, all of it. On Real Sociedad v Real Madrid,
         2026-12-02, it was 3.13 points on the home side: enough to turn a leg
         priced at -5% EV into +14%.

         And nothing had ever measured it. grade.mjs runs with earlyPayout off
         by design — raw is what the model is graded on — so a leg carrying the
         bonus has never reached the record, while the live app prices with it
         on and the Vault settles with it on. The half that is validated is not
         the half that is bet.

         Two numbers, because they answer different questions. `twoUp` is the
         model's chance this side ever goes two clear, which is the mechanism.
         `bonus` is the chance it does AND then fails to win, which is the money
         — a side that goes two up and holds on was winning anyway and the
         concession was worth nothing. Both are compared against what happened
         in grade.mjs; see epTally there. Changes no price. */
      ((sim.epFit ||= {}))[side] = {
        twoUp: +mean(up).toFixed(4),
        bonus: +mean(mask(n, (s) => up[s] && !win[s])).toFixed(4),
      };
      if (!earlyPayout) return add(`res:${side}`, `Result: ${name}`, "Full Time Result", "result", win);
      add(`res:${side}`, `Result: ${name}`, "Full Time Result", "result", mask(n, (s) => win[s] || up[s]), { ep: true, pNoEp: mean(win) });
    };
    resLeg("home", home, hg, ag);
    add("res:draw", "Result: Draw", "Full Time Result", "result", mask(n, (s) => hg[s] === ag[s]));
    resLeg("away", away, ag, hg);
    // To Qualify (knockout ties, one-off or second leg): who goes through, extra time
    // and penalties included — Bet365's cup market. After 90 minutes level on
    // aggregate, extra time/penalties are split by etShare.
    // (not in a first leg: the tie isn't decided in that game)
    const legNum = an.detail && an.detail.legNum;
    if (legNum >= 2 || (an.cons["39|"] && legNum !== 1)) {
      const [ah, aa] = preAgg(an.detail, home), pH = mean(mask(n, (s) => hg[s] > ag[s])), pA = mean(mask(n, (s) => ag[s] > hg[s]));
      const share = etShare(pH, pA), coin = (s) => ((s * 2654435761) % 1000) / 1000 < share;
      const homeThrough = mask(n, (s) => ah + hg[s] > aa + ag[s] || (ah + hg[s] === aa + ag[s] && coin(s)));
      const word = an.lift ? "to Lift Trophy" : "to Qualify", mkt = an.lift ? "To Lift Trophy" : "To Qualify";
      add("qual:home", `${home} ${word}`, mkt, "qualify", homeThrough, { note: "extra time and penalties count" });
      add("qual:away", `${away} ${word}`, mkt, "qualify", mask(n, (s) => !homeThrough[s]), { note: "extra time and penalties count" });
    }
    add("dc:home", `${home} or Draw`, "Double Chance", "result", mask(n, (s) => hg[s] >= ag[s]));
    add("dc:away", `${away} or Draw`, "Double Chance", "result", mask(n, (s) => ag[s] >= hg[s]));
    for (const line of [1.5, 2.5, 3.5, 4.5]) {
      add(`goals:o${line}`, withCount(`Over ${line} Goals`, "Over", line), "Total Goals", "goals", mask(n, (s) => hg[s] + ag[s] > line));
      add(`goals:u${line}`, withCount(`Under ${line} Goals`, "Under", line), "Total Goals", "goals", mask(n, (s) => hg[s] + ag[s] < line));
    }
    add("btts:yes", "Both Teams to Score", "Both Teams to Score", "btts", mask(n, (s) => hg[s] > 0 && ag[s] > 0));
    add("btts:no", "Both Teams to Score: No", "Both Teams to Score", "btts", mask(n, (s) => !(hg[s] > 0 && ag[s] > 0)));
    for (const [side, name, g] of [["home", home, hg], ["away", away, ag]]) {
      for (const line of [0.5, 1.5, 2.5])
        add(`team:${side}:o${line}`, withCount(`${name} Over ${line} Goals`, "Over", line), "Team Goals", `team_goals:${side}`, mask(n, (s) => g[s] > line));
      const other = side === "home" ? ag : hg;
      add(`cs:${side}`, `${name} Clean Sheet`, "Clean Sheet", `team_goals:${side === "home" ? "away" : "home"}`, mask(n, (s) => other[s] === 0));
    }
    // 5.5 to 17.5 since 2026-10-19 (Bet365's own board runs 5 to 21). This used to
    // stop at 7.5–11.5, which was short at BOTH ends and short by different amounts
    // depending on the league — the reason the cap has to be generous rather than
    // tuned. Measured the same day on real fixtures:
    //
    //   Eredivisie   Go Ahead v Telstar   Over 14.5 corners  18%
    //   Serie A      Torino v Monza       Over 14.5 corners   5%
    //
    // A single cap that suits Serie A starves the Eredivisie. MIN_LEG_P sorts it
    // out per match, so the honest move is to offer the whole plausible range and
    // let the quiet games drop their own tail.
    for (const line of [5.5, 6.5, 7.5, 8.5, 9.5, 10.5, 11.5, 12.5, 13.5, 14.5, 15.5, 16.5, 17.5]) {
      add(`corners:o${line}`, withCount(`Over ${line} Corners`, "Over", line), "Corners", "corners", mask(n, (s) => sim.corners[s] > line), b365Whole("Over", line, "Corners"));
      add(`corners:u${line}`, withCount(`Under ${line} Corners`, "Under", line), "Corners", "corners", mask(n, (s) => sim.corners[s] < line), b365Whole("Under", line, "Corners"));
    }
    const tc = (s) => sim.teamCards.home[s] + sim.teamCards.away[s];
    // 1.5 to 10.5 since 2026-10-19. It stopped at 5.5 and in a card-heavy match
    // there was simply nothing left to bet: Getafe v Rayo produced NINE and the
    // highest line on offer was 5.5, settled long before half-time. Bet365's own
    // board runs 0 to 14, so even 10.5 is short of them — but Over 10 prices at
    // 29.00 there (~3%), below the floor below, so going further adds nothing.
    //
    // Remember these settle in BOOKING POINTS, so 8.5 is nearer than it reads: four
    // yellows and a sending-off is 6, and La Liga averages 4.6 before any of that.
    //
    // Costs nothing on a quiet match: add() drops any leg outside MIN_LEG_P..
    // MAX_LEG_P, so the high lines only appear where they are actually plausible.
    for (const line of [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5, 10.5]) {
      add(`cards:o${line}`, withCount(`Over ${line} Cards`, "Over", line), "Total Cards", "cards", mask(n, (s) => tc(s) > line), b365Whole("Over", line, "Cards"));
      add(`cards:u${line}`, withCount(`Under ${line} Cards`, "Under", line), "Total Cards", "cards", mask(n, (s) => tc(s) < line), b365Whole("Under", line, "Cards"));
    }

    // Result extras
    for (const [side, name, g, o] of [["home", home, hg, ag], ["away", away, ag, hg]]) {
      add(`wtn:${side}`, `${name} to Win to Nil`, "Win to Nil", "result", mask(n, (s) => g[s] > 0 && o[s] === 0));
      add(`margin:${side}:1`, `${name} to Win by 1`, "Winning Margin", "result", mask(n, (s) => g[s] - o[s] === 1));
      add(`margin:${side}:2`, `${name} to Win by 2`, "Winning Margin", "result", mask(n, (s) => g[s] - o[s] === 2));
      add(`margin:${side}:3`, `${name} to Win by 3+`, "Winning Margin", "result", mask(n, (s) => g[s] - o[s] >= 3));
    }
    for (const line of [1.5, 2.5]) {  // Asian handicap on half lines: no stake back, so it fits a builder
      const by = line + 0.5;
      add(`ah:home:-${line}`, `${home} -${line} Handicap (win by ${by}+)`, "Handicap", "handicap", mask(n, (s) => hg[s] - ag[s] > line));
      add(`ah:away:+${line}`, `${away} +${line} Handicap (not beaten by ${by}+)`, "Handicap", "handicap", mask(n, (s) => hg[s] - ag[s] < line));
      add(`ah:away:-${line}`, `${away} -${line} Handicap (win by ${by}+)`, "Handicap", "handicap", mask(n, (s) => ag[s] - hg[s] > line));
      add(`ah:home:+${line}`, `${home} +${line} Handicap (not beaten by ${by}+)`, "Handicap", "handicap", mask(n, (s) => ag[s] - hg[s] < line));
    }
    for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++)
      add(`cs:${i}-${j}`, `Correct Score ${i}-${j}`, "Correct Score", "result", mask(n, (s) => hg[s] === i && ag[s] === j));
    add("first:home", `${home} to Score First`, "First Team to Score", "first", mask(n, (s) => sim.first[s] === 1));
    add("first:away", `${away} to Score First`, "First Team to Score", "first", mask(n, (s) => sim.first[s] === 2));

    // Halves
    const h1 = sim.half1, h2 = (side, s) => sim.goals[side][s] - h1[side][s];
    for (const [half, fh, fa] of [[1, (s) => h1.home[s], (s) => h1.away[s]], [2, (s) => h2("home", s), (s) => h2("away", s)]]) {
      const tag = half === 1 ? "1st" : "2nd";
      add(`h${half}res:home`, `${tag} Half Result: ${home}`, `${tag} Half Result`, `h${half}result`, mask(n, (s) => fh(s) > fa(s)));
      add(`h${half}res:draw`, `${tag} Half Result: Draw`, `${tag} Half Result`, `h${half}result`, mask(n, (s) => fh(s) === fa(s)));
      add(`h${half}res:away`, `${tag} Half Result: ${away}`, `${tag} Half Result`, `h${half}result`, mask(n, (s) => fh(s) < fa(s)));
      for (const line of [0.5, 1.5, 2.5]) {
        add(`h${half}goals:o${line}`, withCount(`${tag} Half Over ${line} Goals`, "Over", line), `${tag} Half Goals`, `h${half}goals`, mask(n, (s) => fh(s) + fa(s) > line));
        add(`h${half}goals:u${line}`, withCount(`${tag} Half Under ${line} Goals`, "Under", line), `${tag} Half Goals`, `h${half}goals`, mask(n, (s) => fh(s) + fa(s) < line));
      }
    }

    // Team corners and cards, shots on target
    for (const [side, name] of [["home", home], ["away", away]]) {
      const c = sim.cornersTeam[side], k = sim.teamCards[side];
      // 1.5 and 8.5/9.5 added with the match total's wider range — one side can
      // take most of a corner-heavy game, and a pinned side can finish with one.
      for (const line of [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5, 9.5]) {
        add(`tcorners:${side}:o${line}`, withCount(`${name} Over ${line} Corners`, "Over", line), "Team Corners", `team_corners:${side}`, mask(n, (s) => c[s] > line), b365Whole("Over", line, "Corners", name));
        add(`tcorners:${side}:u${line}`, withCount(`${name} Under ${line} Corners`, "Under", line), "Team Corners", `team_corners:${side}`, mask(n, (s) => c[s] < line), b365Whole("Under", line, "Corners", name));
      }
      // 4.5 added with the match total's higher lines: one side can carry most of
      // a card-heavy game on its own.
      for (const line of [0.5, 1.5, 2.5, 3.5, 4.5])
        add(`tcards:${side}:o${line}`, withCount(`${name} Over ${line} Cards`, "Over", line), "Team Cards", `team_cards:${side}`, mask(n, (s) => k[s] > line), b365Whole("Over", line, "Cards", name));
      for (const line of [1.5, 2.5])
        add(`tcards:${side}:u${line}`, withCount(`${name} Under ${line} Cards`, "Under", line), "Team Cards", `team_cards:${side}`, mask(n, (s) => k[s] < line), b365Whole("Under", line, "Cards", name));
    }
    add("mostcorners:home", `${home} Most Corners`, "Most Corners", "most_corners", mask(n, (s) => sim.cornersTeam.home[s] > sim.cornersTeam.away[s]));
    add("mostcorners:away", `${away} Most Corners`, "Most Corners", "most_corners", mask(n, (s) => sim.cornersTeam.away[s] > sim.cornersTeam.home[s]));
    // Match Offsides ("Over 2.5 Offsides") and the per-player version below were both
    // removed on request, 2026-10-18. Nothing offers an offsides leg any more.
    //
    // Everything needed to grade one is deliberately left in place: learnKey still
    // keys `offs:`, hawk-settle.js still settles it, and bookLine still maps it.
    // Tickets already placed carry offsides legs and have to go on settling — a leg
    // you can no longer be offered is not the same as a leg that never existed.
    //
    // The simulation still totals each player's offsides (sim.player[].offsides); it
    // feeds the extras model generally and unpicking it would be a far larger change
    // than this request. It is simply no longer read here.
    // A red card in the match: HAWK doesn't simulate one, so the chance is the
    // bookmakers' own (margin removed) and the leg is treated as independent of the
    // rest. Without prices there's no leg at all.
    //
    // PENALTY was removed on 2026-10-18. 365Scores' team-stats block has no penalty
    // row, so hawk-settle.js could never settle `pen:yes` — it was the one market
    // HAWK offered that it had no way of ever marking right or wrong. Red cards do
    // appear in that block, so that one is settled now rather than dropped.
    //
    // The No side of both went on 2026-10-17: "No Red Card in the Match" lands about
    // nineteen times in twenty, so it added a leg to the ticket and almost nothing to
    // its price — length that reads like conviction and is not.
    //
    // `bookLine` still maps `pen:yes` / `pen:no` / `redcard:no`, because tickets
    // already placed carry those legs and still need their closing price looked up.
    const cons = consensus(an.quotes || []);
    for (const [kind, type, market, label] of [["redcard", 142, "Red Card", "A Red Card in the Match"]]) {
      const c = cons[`${type}|`];
      if (!c || !(c.probs.Yes > 0.01) || c.books < 2) continue;
      for (const [opt, id, text] of [["Yes", `${kind}:yes`, label]]) {
        const q = c.probs[opt];
        if (!(q > 0.01 && q < 0.99)) continue;
        // an independent draw per simulation, so it mixes with the other legs sensibly
        add(id, text, market, kind, mask(n, (s) => ((Math.sin((s + 1) * (kind === "pen" ? 12.9898 : 78.233)) * 43758.5453) % 1 + 1) % 1 < q), { marketOnly: true });
      }
    }
    const tsot = (s) => sim.teamSot.home[s] + sim.teamSot.away[s];
    for (const line of [5.5, 6.5, 7.5, 8.5, 9.5, 10.5, 11.5]) {
      add(`sot:o${line}`, withCount(`Over ${line} Shots on Target`, "Over", line), "Match Shots on Target", "sot", mask(n, (s) => tsot(s) > line));
      add(`sot:u${line}`, withCount(`Under ${line} Shots on Target`, "Under", line), "Match Shots on Target", "sot", mask(n, (s) => tsot(s) < line));
    }

    // Player props need the player's own record, and that comes from his LEAGUE's
    // data file. National teams have no league file, so in an international not one
    // player is found — Virgil van Dijk included — and every prop would be built
    // from a position average dressed up as a number about him. Nothing is offered
    // rather than something that looks precise and is a guess. The result, goals,
    // corner and card markets are unaffected: those come from the bookmakers.
    const intlNoPlayers = INTL.has(an.league) && !sim.squads.home.some((p) => p.has_data);
    for (const [key, a] of Object.entries(sim.player)) {
      if (intlNoPlayers) break;
      const [side, i] = key.split(":"), p = sim.squads[side][+i];
      if (p.start_p < 0.5) continue;
      const pid = `p:${side}:${i}`;
      const common = { kind: "player", player: p.name, side, pos: p.pos, photo: p.photo, low_data: p.minutes < MIN_AUTO_MINUTES };
      // Hit rates from games he started (cameos say little about a starter), unless under 3 recent starts.
      const [basisGames, basis] = p.recent_starts.length >= 3 ? [p.recent_starts, "starts"] : [p.recent, "games"];
      const hist = (stat, k) => {
        const vals = basisGames.map((m) => (typeof stat === "function" ? stat(m) : m[stat]));
        // undefined = the field predates this data file; null = the field exists
        // and this league's source never fills it (Malta's saves, shots, tackles).
        // Either way there is no record to show, and a null counted as "0 in all
        // 10 games" would print a false hit rate under a leg priced elsewhere.
        if (vals.some((v) => nil(v))) return {};
        return { recent: vals, hits: vals.filter((v) => v >= k).length, games: vals.length, threshold: k, basis };
      };
      if (p.pos === "G") {
        // Saves follow from the simulated shots against, so they don't need his own record.
        for (const k of [1, 2, 3, 4, 5, 6])
          add(`${pid}:saves${k}`, `${p.name}: ${k}+ Saves`, "Goalkeeper Saves", `${pid}:saves`, mask(n, (s) => a.saves[s] >= k),
              { ...common, low_data: false, ...hist("saves", k) });
        continue;
      }
      // Shots and shots on target only where somebody counts them. Goals and
      // cards come next and are NOT inside this gate on purpose: they are
      // counted in every league HAWK carries, Malta included, so a league
      // without shot data still prices a scorer and a booking.
      if (p.shot_data) {
        for (const k of [1, 2, 3]) add(`${pid}:shots${k}`, `${p.name}: ${k}+ Shots`, "Player Shots", `${pid}:shots`, mask(n, (s) => a.shots[s] >= k), { ...common, ...hist("shots", k) });
        for (const k of [1, 2]) add(`${pid}:sot${k}`, `${p.name}: ${k}+ Shots on Target`, "Player Shots on Target", `${pid}:sot`, mask(n, (s) => a.sot[s] >= k), { ...common, ...hist("sot", k) });
      }
      add(`${pid}:score`, `${p.name} to Score`, "To Score at Any Time", `${pid}:score`, mask(n, (s) => a.goals[s] >= 1), { ...common, ...hist("goals", 1) });
      add(`${pid}:booked`, `${p.name} to be Booked`, "Player to be Booked", `${pid}:booked`, mask(n, (s) => a.cards[s] >= 1), { ...common, ...hist("yellow", 1) });
      if (!p.x) continue; // this team's data file doesn't have the extra stats yet
      add(`${pid}:assist`, `${p.name} to Assist`, "Player to Assist", `${pid}:assist`, mask(n, (s) => a.assists[s] >= 1), { ...common, ...hist("assists", 1) });
      add(`${pid}:soa`, `${p.name} to Score or Assist`, "Score or Assist", `${pid}:soa`, mask(n, (s) => a.goals[s] + a.assists[s] >= 1),
          { ...common, ...hist((m) => (m.assists === undefined ? undefined : m.goals + m.assists), 1) });
      for (const k of [1, 2, 3]) {
        add(`${pid}:fouls${k}`, `${p.name}: ${k}+ Fouls Committed`, "Player Fouls Committed", `${pid}:fouls`, mask(n, (s) => a.fouls[s] >= k), { ...common, ...hist("fouls", k) });
        add(`${pid}:fouled${k}`, `${p.name}: ${k}+ Fouls Won`, "Player Fouls Won", `${pid}:fouled`, mask(n, (s) => a.fouled[s] >= k), { ...common, ...hist("fouled", k) });
        add(`${pid}:tackles${k}`, `${p.name}: ${k}+ Tackles`, "Player Tackles", `${pid}:tackles`, mask(n, (s) => a.tackles[s] >= k), { ...common, ...hist("tackles", k) });
      }
      // "Player: 1+ Offsides" removed on request, 2026-10-18, with the match total.
      // Its 11,620 graded legs stay on the board — removing a market from the builder
      // does not unmake the record of how it behaved.
    }
    for (const leg of Object.values(legs)) {
      if (EXTRA_MARKETS.has(leg.market)) leg.extra = true;
      // Learning: shift a market's chances by what your settled bets showed.
      // The simulation is untouched; `adj` rescales this leg in ticket maths.
      leg.pRaw = leg.p;
      // A correction is {shift, slope, pivot} — the level and the steepness of
      // the market's curve, rotated about its own mean log-odds so the two do
      // not fight. slope 1 is a pure shift, which is what every correction was
      // until the Match SoT ladder showed a market that rotates rather than
      // leans. A bare number is still read as a shift, so an older learn.json
      // from a cached deploy keeps working exactly as it did.
      const key = learnKey(leg.id, leg.market), fit = key && learning[key];
      if (fit) {
        const shift = typeof fit === "number" ? fit : (fit.shift || 0);
        const slope = typeof fit === "number" ? 1 : (fit.slope ?? 1);
        const pivot = typeof fit === "number" ? 0 : (fit.pivot || 0);
        if (shift || slope !== 1) {
          const p = 1 / (1 + Math.exp(-(slope * (logit(leg.p) - pivot) + pivot + shift)));
          leg.adj = p / leg.p; leg.p = p; leg.fair = 1 / p;
        }
      }
    }
    return legs;
  }

  // Per-market shifts in log-odds, worked out by the page from your settled
  // HAWK bets (see "learning" in index.html). Empty = no adjustment.
  // `learningSet` records that a HOST set the table explicitly, and an explicit
  // table always wins over the file analyse() would otherwise load for itself.
  // That is what keeps the graded record raw: engine/grade.mjs calls
  // setLearning({}) before it grades anything, precisely so the board measures
  // the model and not model-plus-correction — and grade.mjs grades by calling
  // HAWK.match(), which runs analyse(). Without this flag the auto-load would
  // overwrite that {} on the first match, and the record would start grading
  // corrected chances against outcomes while still being the thing the
  // corrections are computed FROM.
  let learning = {}, learningSet = false;
  function setLearning(shifts) {
    learning = shifts && typeof shifts === "object" ? shifts : {};
    learningSet = true;
  }
  // {league: [markets the price book does not price there]}, from
  // data/bookdepth.json and measured by engine/bookdepth.mjs over real
  // fixtures. It exists because this file charges an unpriced non-prop leg only
  // UNPRICED_CUT, on the belief that Bet365 prices it and the feed merely
  // missed it -- true in the Premier League, false in Malta, where Bet365
  // carries seven markets and corners, cards and shots on target are not among
  // them. Without this HAWK invents a price for those and builds a slip that
  // cannot be placed anywhere. An empty table means every market is unknown,
  // which is exactly the old behaviour -- and is also what a 404, an old deploy
  // or a page opened offline gives.
  let bookDepth = {};
  function setBookDepth(table) { bookDepth = table && typeof table === "object" ? table : {}; }
  const marketAbsent = (league, market) =>
    !!(league && market && (bookDepth[league] || []).includes(market));
  // Trusted markets: {learnKey: factor} from HAWK's graded predictions (worked
  // out by the page). A factor under 1 marks a market where HAWK's chances
  // have landed less often than it said; auto-builds then prefer a similar
  // leg from a market it has proven accurate on. It never changes a chance.
  //
  // Keyed on learnKey, not the market name, since 2026-10-19. The page used to
  // compute these from byMarket, which spans dead model versions — Player Tackles
  // read 6.8 points low there while the live model is 2.2 high, so auto-builds were
  // being steered by a model two versions gone. byMarket also can't judge a
  // two-sided market at all: Over and Under are mirrors and average to 0.500.
  let trust = {};
  function setTrust(factors) { trust = factors && typeof factors === "object" ? factors : {}; }
  // Bet365's Early Payout on Result legs (paid once the team is 2 goals up).
  // Off by default (GitHub grades HAWK's plain chances); the builder turns it on.
  let earlyPayout = false;
  function setEarlyPayout(on) { if (!!on !== earlyPayout) { earlyPayout = !!on; matches.clear(); } }
  // Which group a leg learns with, or null. Only HAWK's own estimates learn:
  // player props, and corners/cards/shots-on-target/offsides lines split by Over
  // and Under (shifting both the same way would be contradictory). Results and
  // goals come from the bookmakers' prices, so they're left alone.
  //
  // `offs` was missing until 2026-10-17, so match offsides returned null here and
  // was the ONE match total that never learned and never reached the graded
  // board's byKey — while corners, cards and shots on target all did. Its legs
  // are built the same way (every player's own offsides added up), so there was
  // no reason for it to be the exception; it just was not in the list.
  // Safe to add: a shift needs 30 settled legs before it applies at all, and is
  // shrunk and capped above that (SC_LEARN_MIN / SHRINK / CAP in index.html).
  function learnKey(id, market) {
    if (String(id).startsWith("p:")) return market;
    const m = /^(?:corners|cards|sot|offs|tcorners:\w+|tcards:\w+):([ou])/.exec(id || "");
    if (m) return `${market} · ${m[1] === "o" ? "Over" : "Under"}`;
    /* THE RESULT MARKETS, PER SIDE -- and until now, per nothing. This returned
       null for every one of them, so the learning gate has never been able to
       look at a result leg at all. Worse, it could not have helped if it had:
       home, draw and away sum to one on every match, so the market's said and
       landed totals are equal BY CONSTRUCTION and any error inside it nets to
       zero. `byKey["Full Time Result"]` reads 1383.3 said against 1384 won on
       4,128 legs and looks flawless.

       It is not. Split by side over 2,028 graded results: home said 880.4 and
       hit 921, draw said 489.4 and hit 442, away said 658.3 and hit 665. The
       draw is over-priced by 2.34 points and the home win under-priced by
       about two, and the A/B in `demargin` has already shown this is not the
       margin-stripping method -- Shin and power are both worse in every band.

       So this does not correct anything. It gives the gate a key per side, so
       the walk-forward can watch each one and apply a shift only once it has
       proved it helps, which is the whole point of having a gate rather than a
       constant. Nothing changes today: a key with no shift and no trust entry
       behaves exactly as it did. The board's byKey will carry the new names
       from the next grade, and the old "Full Time Result" row stops growing. */
    /* AND "TO QUALIFY", for exactly the same reason, found 2026-12-03.

       It is the one result-shaped market still missing from this list, and it
       fails the same way: both sides of a tie are offered on every cup match
       and they sum to one, so `byMarket["To Qualify"]` reads 364 legs, 182.93
       said against 183 won -- 0.500 by construction, flawless, and measuring
       nothing. With no key here there is no `byKey` row, no `keyBands`, and no
       way for the walk-forward gate to look at it at all.

       It is not flawless. Across the seven cup ties on 2026-12-03, HAWK and
       Bet365 agree on the 90-minute result to within a point -- they should,
       HAWK is 85% market there -- and disagree only about who wins a tie that
       is LEVEL after 90. HAWK hands the favourite 60.2% of those, Bet365 55.1%,
       and HAWK's qualify price came out above the de-margined book price on
       all seven, by +2.9 points on average. That is `etShare`, one line:

           0.5 + ((pH / (pH + pA)) - 0.5) * 0.6

       The 0.6 is NOT being changed here, and should not be changed on seven
       ties in one evening. Backing out what it would have to be to match the
       book gives -1.69 to +1.22 across those same seven, so the gap is not
       cleanly one coefficient, and a constant fitted to a sample that was never
       the graded legs is the mistake TACKLE_SCALE made twice before it
       reconciled (see MODEL_VERSION above).

       This gives the gate a key per side instead, so the existing walk-forward
       measures the lean on the real record and applies a shift only once it has
       proved it helps. Nothing changes today: a key with no shift and no trust
       entry behaves exactly as it did, `byMarket` keeps its old row, and the
       new `To Qualify · Home` / `· Away` rows start from the next grade.

       Home/away is a blunt split for a lean that is really about the FAVOURITE,
       but it is the split the rest of this function uses, and in these ties the
       favourite is usually the away side -- the bigger club at a minnow. The
       band slope (fitSlope) is what actually catches "over-confident when the
       number is high", and it needs this key to exist before it can see any of
       it. To Qualify is a small market: 364 legs against ~550,000. */
    const r = /^(res|dc|h1res|h2res|qual):(home|draw|away)$/.exec(id || "");
    return r ? `${market} · ${r[2][0].toUpperCase()}${r[2].slice(1)}` : null;
  }
  const adjOf = (legs, ids) => ids.reduce((s, id) => s * ((legs[id] && legs[id].adj) || 1), 1);

  // A selection typed as text (a bet you entered in the Vault yourself, e.g.
  // "Gyokeres Over 1.5 Shots on Target") → a HAWK leg the Vault can settle, or
  // null when HAWK can't read it. ctx = {home, away, players: {home: [{name}], away}}.
  const TEXT_PLAYER = [[/ to score or (?:give an )?assist$/i, "soa", "Score or Assist"], [/ to score(?: anytime| at any time)?$/i, "score", "To Score at Any Time"],
    [/ to (?:give an )?assist$/i, "assist", "Player to Assist"], [/ to be (?:booked|carded|shown a card)$/i, "booked", "Player to be Booked"]];
  const TEXT_COUNT = { "shots on target": ["sot", "Player Shots on Target"], shots: ["shots", "Player Shots"], tackles: ["tackles", "Player Tackles"],
    fouls: ["fouls", "Player Fouls Committed"], "fouls committed": ["fouls", "Player Fouls Committed"], "fouls won": ["fouled", "Player Fouls Won"],
    saves: ["saves", "Goalkeeper Saves"], offsides: ["offsides", "Player Offsides"] };
  function readLeg(text, ctx) {
    const t = String(text || "").replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+/g, " ").trim();   // "Over 3.5 Goals (4+)" → "Over 3.5 Goals"
    const side = (name) => {
      const n = String(name || "").trim();
      if (/^home(?: team)?$/i.test(n)) return "home";
      if (/^away(?: team)?$/i.test(n)) return "away";
      const h = nameSimilarity(n, ctx.home), a = nameSimilarity(n, ctx.away);
      return Math.max(h, a) >= 0.6 ? (h >= a ? "home" : "away") : null;
    };
    const ou = (s) => (/^o/i.test(s) ? "o" : "u");
    // Bet365's whole-number lines ("Over 4 corners" = 5+, "Under 6 cards" = 5 or fewer) as HAWK's .5 lines.
    const val = (o, v) => { const x = parseFloat(v); return Number.isInteger(x) ? (o === "o" ? x + 0.5 : x - 0.5) : x; };
    const leg = (id, market, extra = {}) => ({ id, label: String(text).trim(), market, player: null, side: null, ...extra });
    const findP = (who) => { for (const s of ["home", "away"]) { const p = ((ctx.players || {})[s] || []).find((x) => samePlayer(who, x.name)); if (p) return { side: s, name: p.name }; } return null; };
    let m;
    if (/^(?:result:\s*)?draw$/i.test(t)) return leg("res:draw", "Full Time Result");
    if ((m = /^(.+?) to qualify$/i.exec(t)) && side(m[1])) return leg(`qual:${side(m[1])}`, "To Qualify");
    if ((m = /^(.+?) to lift (?:the )?trophy$/i.exec(t)) && side(m[1])) return leg(`qual:${side(m[1])}`, "To Lift Trophy");
    if ((m = /^(?:result:\s*)?(.+?) to win by (\d)\+(?: goals?)?$/i.exec(t)) && side(m[1])) return leg(`ah:${side(m[1])}:-${+m[2] - 0.5}`, "Handicap");
    if ((m = /^(home|away) win$/i.exec(t) || /^result:\s*(.+)$/i.exec(t) || /^(.+?) to win$/i.exec(t)) && side(m[1])) return leg(`res:${side(m[1])}`, "Full Time Result");
    if ((m = /^double chance:?\s*(.+?)\s*\/\s*draw$/i.exec(t) || /^double chance:?\s*draw\s*\/\s*(.+)$/i.exec(t) || /^(.+?) or draw$/i.exec(t)) && side(m[1])) return leg(`dc:${side(m[1])}`, "Double Chance");
    if ((m = /^both teams to score\s*[-:]?\s*(yes|no)?$/i.exec(t))) return leg(`btts:${(m[1] || "yes").toLowerCase()}`, "Both Teams to Score");
    if ((m = /^(over|under) ([\d.]+) (?:match |total )?(goals|shots on target|corners|cards)$/i.exec(t))) {
      const o = ou(m[1]), k = { goals: ["goals", "Total Goals"], "shots on target": ["sot", "Match Shots on Target"], corners: ["corners", "Corners"], cards: ["cards", "Total Cards"] }[m[3].toLowerCase()];
      return leg(`${k[0]}:${o}${val(o, m[2])}`, k[1]);
    }
    if ((m = /^(.+?) (over|under) ([\d.]+) (goals|corners|cards)$/i.exec(t)) && side(m[1]) && !findP(m[1])) {
      const s = side(m[1]), o = ou(m[2]), v = val(o, m[3]), kind = m[4].toLowerCase();
      if (kind === "goals") return o === "o" ? leg(`team:${s}:o${v}`, "Team Goals") : null;
      return leg(`t${kind}:${s}:${o}${v}`, kind === "corners" ? "Team Corners" : "Team Cards");
    }
    for (const [re, stat, market] of TEXT_PLAYER) {
      const i = t.search(re);
      if (i > 0) { const p = findP(t.slice(0, i).trim()); return p ? leg(`p:${p.side}:0:${stat}`, market, { player: p.name, side: p.side }) : null; }
    }
    if ((m = /^(.+?):? (?:over ([\d.]+)|(\d+)\+) (shots on target|shots|tackles|fouls committed|fouls won|fouls|saves|offsides)$/i.exec(t))) {
      const p = findP(m[1]), k = m[2] != null ? Math.floor(parseFloat(m[2])) + 1 : +m[3], st = TEXT_COUNT[m[4].toLowerCase()];
      return p && k >= 1 ? leg(`p:${p.side}:0:${st[0]}${k}`, st[1], { player: p.name, side: p.side }) : null;
    }
    return null;
  }
  // Does this text look like a player leg (so HAWK should wait for the lineups before reading it)?
  const isPlayerText = (text) => TEXT_PLAYER.some(([re]) => re.test(String(text).trim())) || / (?:over [\d.]+|\d+\+) (?:shots|tackles|fouls|saves|offsides)/i.test(String(text));

  // Bet365's likely price for a builder: each leg at Bet365's own price (match
  // legs), Unibet's turned into Bet365's (scorer, assist, shots on target) or
  // HAWK's estimate, multiplied together and corrected for legs that go
  // together (HAWK's joint chance against the chances multiplied) — then by
  // how far off that has been on the builder prices you've typed (aim.c).
  // With aim on, auto-build builds to this price instead of HAWK's fair odds,
  // so a 3.25 target shows about 3.25 on Bet365.
  // aim.cl: Bet365's extra builder cut per leg (it grows with every leg you add),
  // in logs; aim.c: any cut on top of that for the whole builder.
  let aim = null;
  function setAim(a) { aim = a && typeof a === "object"
    ? { c: Number.isFinite(+a.c) ? +a.c : 0, cl: Number.isFinite(+a.cl) ? +a.cl : 0, gl: Number.isFinite(+a.gl) ? +a.gl : 0 } : null; }
  /* n legs, of which `guessed` are ones HAWK had to price itself.

     THE 27% PROP SURCHARGE IS NOT THERE. v1 fitted gl = -0.321 — "each leg
     Bet365 doesn't publish a price for costs about 27% of the ticket's value" —
     by ridge regression on FIFTEEN typed prices, with leg count and guessed-leg
     count as collinear predictors, and its own comment says the fit "put nearly
     the whole builder cut here rather than on leg count". That is the same
     confound that made props look 9 points dearer on the graded board until
     leg count was held still.

     Re-fitted 2026-12-01 on 632 real typed Bet365 builder prices from the bet
     log — every ticket logged from the match page carries the price you typed
     plus the legs HAWK priced it from, so b365Raw can be rebuilt leg by leg and
     compared with what was actually struck:

         log(real / raw), all 632:      +0.0006  (se 0.0052, t +0.11)
         cl, per leg:                   +0.0013  (se 0.0015, t +0.86)
         gl, per guessed prop leg:      -0.0089  (se 0.0068, t -1.30)

     So the whole correction is zero to within a fifth of a percent, the per-leg
     cut is zero, and a guessed prop costs -0.9% — thirty times smaller than the
     prior, and inside noise. By guessed-prop count the pattern isn't monotone
     either (0: +0.3%, 2: -0.1%, 5: +3.9%).

     aim therefore stays null and aimOf returns 1. That is now a measurement, not
     a gap: supplying the v1 priors would charge a 27% cut that 632 prices say
     the book does not charge, and it would do it hardest on exactly the legs
     the builder is for. Pairs with the 435-builder check at priceOf below. */
  const aimOf = (n, guessed = 0) => (aim ? Math.exp(aim.c + aim.cl * n + (aim.gl || 0) * guessed) : 1);
  // The 27% is what Bet365 charges for a PLAYER PROP — that is what it was
  // measured on. A corners or cards line our feed happens not to carry is still
  // an ordinary match market to Bet365, priced at the usual few percent; HAWK
  // just can't see the number. Charging those the prop rate priced them out of
  // existence, and one of them (Under 9.5 Corners at 1.49) was the first
  // genuinely green bet in the record.
  const isProp = (leg) => !!(leg && (leg.player || String(leg.id || "").startsWith("p:")));
  const guessedCount = (legs, ids) => ids.reduce((k, id) => k + (isProp(legs[id]) && !(legs[id].bookPrice > 1) ? 1 : 0), 0);
  const UNPRICED_CUT = 0.05;   // a leg nobody prices: about 5% under HAWK's fair odds
  const hasPrice = (leg) => leg.bookPrice > 1 || (leg.refPrice > 1 && !refOff(leg));
  const legB365 = (leg) => (leg.bookPrice > 1 ? leg.bookPrice : propEstimate(leg) || Math.max(1.01, Math.exp(-UNPRICED_CUT) / leg.p));
  // Two squeezes Bet365 applies that the maths above doesn't catch, measured on
  // the builders you've priced: a second (or third) leg on the SAME player pays
  // far less than its own price suggests, and a leg on a short favourite is cut
  // harder still. Without these HAWK expected 4.10 where Bet365 showed 2.87.
  const SAME_PLAYER_CUT = 0.85, SHORT_FAVE = 1.25, SHORT_FAVE_CUT = 0.92;
  function squeeze(legs, ids) {
    const seen = new Set();
    let f = 1;
    for (const id of ids) {
      const l = legs[id];
      if (l.player) { if (seen.has(l.player)) f *= SAME_PLAYER_CUT; else seen.add(l.player); }
      if (l.bookPrice > 1 && l.bookPrice <= SHORT_FAVE) f *= SHORT_FAVE_CUT;
    }
    return f;
  }
  function b365Raw(legs, ids, joint) {
    if (!ids.length || !(joint > 0)) return null;
    let prod = 1, pp = 1;
    // pp is the independence product, divided by `joint` below to recover how much the
    // legs move together. Both have to be on the same scale and they are: catalogue
    // overwrites leg.p with the adjusted chance and keeps leg.adj only as a record of
    // the factor it used (`leg.adj = p / leg.p; leg.p = p`), and evaluate() builds
    // `joint` from those same adjusted values. Multiplying by l.adj here applied every
    // learning and prop-book correction a second time, so the ratio came out high by
    // the product of all of them and the Bet365 estimate with it — HAWK thought the
    // book paid more than it does, which flatters every value check built on it.
    for (const id of ids) { const l = legs[id]; prod *= legB365(l); pp *= l.p; }
    return prod * Math.min(1.5, Math.max(0.3, pp / joint)) * squeeze(legs, ids);
  }
  const b365Of = (legs, ids, joint) => { const r = b365Raw(legs, ids, joint); return r && r * aimOf(ids.length, guessedCount(legs, ids)); };
  /* WHAT AUTO-BUILD COMPARES WITH YOUR TARGET -- and it has to be the number
     the slider names. It used to read `aim ? b365Of(...) : 1/joint`, and `aim`
     is null, because setAim() has no caller anywhere in the repo. So the whole
     "build to the Bet365 price" half was switched off and the engine stopped
     on HAWK's FAIR odds instead, while the control above it went on promising
     "at least Bet365 pays". Toulouse v Rennes, every rung short, never once
     reaching the number asked for:

         asked 1.50 -> 1.46    asked 3.00 -> 2.63
         asked 2.00 -> 1.90    asked 8.00 -> 4.62

     The gap is the bookmaker's margin, which is exactly the thing a target in
     their money has to include.

     Safe to aim at the estimate because the estimate was checked: reconstructed
     over the 435 settled builders in the bet log against the price actually
     struck, b365Raw is out by +0.1% (se 0.4, t +0.3). `aimOf` is still applied
     inside b365Of, so a fitted correction works the day one is supplied; today
     it is 1 and the raw estimate stands on its own.

     Fair odds remain the fallback for a set with no price at all, where there
     is nothing else to compare. The ticket will now need more legs to reach the
     same number -- that is not a cost this introduced, it is the cost the old
     comparison was hiding. */
  const priceOf = (legs, ids, joint) => b365Of(legs, ids, joint) || (joint > 0 ? 1 / joint : 0);

  const FIXED_BOOK_LINES = { "qual:home": [39, "", "1"], "qual:away": [39, "", "2"], "res:home": [1, "", "1"], "res:draw": [1, "", "X"], "res:away": [1, "", "2"], "dc:home": [14, "", "1X"],
    "dc:away": [14, "", "X2"], "btts:yes": [12, "", "Yes"], "btts:no": [12, "", "No"], "cs:home": [144, "", "Yes"], "cs:away": [145, "", "Yes"],
    "h1res:home": [5, "", "1"], "h1res:draw": [5, "", "X"], "h1res:away": [5, "", "2"],
    "h2res:home": [6, "", "1"], "h2res:draw": [6, "", "X"], "h2res:away": [6, "", "2"],
    "first:home": [7, "", "Home"], "first:away": [7, "", "Away"],
    "redcard:yes": [142, "", "Yes"], "redcard:no": [142, "", "No"], "pen:yes": [143, "", "Yes"], "pen:no": [143, "", "No"] };
  const LINE_TYPES = { goals: 3, corners: 137, cards: 141, h1goals: 9, sot: 139, offs: 140 };
  // 365Scores line for a leg: [line type, value, option]. Asian handicap
  // values are the home team's handicap.
  function bookLine(id) {
    if (FIXED_BOOK_LINES[id]) return FIXED_BOOK_LINES[id];
    const [kind, rest, extra] = id.split(":");
    if (LINE_TYPES[kind] && rest && (rest[0] === "o" || rest[0] === "u")) return [LINE_TYPES[kind], rest.slice(1), rest[0] === "o" ? "Over" : "Under"];
    if (kind === "ah" && extra) {
      const h = parseFloat(extra), homeValue = rest === "home" ? h : -h;
      return [11, String(homeValue), rest === "home" ? "Home" : "Away"];
    }
    if (kind === "cs" && /^\d-\d$/.test(rest || "")) return [126, rest, "Yes"];
    return null;
  }
  /* The line TYPES the price book carries on this fixture, at ANY value.
     bookPrices answers "did Bet365 quote the exact line HAWK built"; this
     answers "does Bet365 run this market here at all", and the two are not
     the same question. HAWK builds handicaps at 1.5 and 2.5 only, while
     Bet365's Asian lines sit at -0.25, -0.5, -0.75: type 11 is plainly
     there and no HAWK leg will ever match a value, so asking the first
     question and recording the answer to the second says the market does
     not exist. See engine/bookdepth.mjs. */
  function bookTypes(an, book = PRICE_BOOK) {
    const out = new Set();
    for (const q of (an.quotes || [])) if (q.book === book) out.add(String(q.type));
    return out;
  }
  function bookPrices(an, legs, book = PRICE_BOOK, which = "prices") {
    const quotes = {};
    for (const q of an.quotes) if (q.book === book) quotes[`${q.type}|${q.value}`] = q[which] || {};
    const out = {};
    for (const id of Object.keys(legs)) {
      const line = bookLine(id);
      const price = line && (quotes[`${line[0]}|${line[1]}`] || {})[line[2]];
      if (price) out[id] = price;
    }
    return out;
  }

  // Has Bet365's price moved 3%+ since it opened, and did it move towards HAWK's
  // fair price? true = HAWK agrees with the move, false = disagrees, null = no real move.
  function marketAgrees(leg) {
    if (!(leg.bookOpen > 1 && leg.bookPrice > 1 && leg.fair > 1)) return null;
    const move = leg.bookPrice / leg.bookOpen - 1;
    if (Math.abs(move) < 0.03) return null;
    return move < 0 ? leg.fair < leg.bookOpen : leg.fair > leg.bookOpen;
  }
  // "Value first" builds rank legs by how much Bet365 over-pays on them (plus a
  // little for a market move HAWK agrees with). Legs Bet365 doesn't price on
  // their own (player props) are assumed to carry its usual builder margin on
  // props (~7%), so they're used when the priced legs are worse than that.
  const UNPRICED_EDGE = -0.07;
  /* Bet365's prices for player props: per kind of leg ("tackles1" = 1+ tackles),
     how much more (or less) sure Bet365 is than HAWK, in log-odds.

     DORMANT, ON PURPOSE, AND NOT AN OVERSIGHT — setPropBook() has no caller and
     should not have one built on today's data. Two separate reasons, both
     measured 2026-12-01:

     1. The v1 page that called this learnt the book from prices typed into a
        checker it owned, and that page went with v1 (c11efe0). It also harvested
        the Vault's logged slips, which is the part that looks free — and it is
        circular. `subSelections` is written by this app, not copied off a
        bookmaker: for a prop leg it stores `bookPrice || fair`, and a prop never
        has a bookPrice. Checked across the 737 logged tickets: 220 prop prices
        matched a HAWK leg and ALL 220 equal 1/p to the cent. A harvest would
        learn d = 0 everywhere, i.e. "Bet365 prices props at HAWK's fair odds,
        no margin" — strictly worse than charging nothing at all. The writers now
        mark those rows `est: true` so this can't be mistaken for data again.

     2. There is nothing left for it to correct. See aimOf below: on 632 real
        typed Bet365 builder prices the raw estimate is level and a guessed prop
        leg costs -0.9% (t -1.3), not the -27% v1 fitted from fifteen.

     Kept, rather than deleted, because the supply point is the cheap half: a
     real source of Bet365 prop prices (prices typed per leg, or a slip imported
     from the book rather than written by us) feeds it the day it exists. */
  let propBook = {}, refRatio = {};
  // refRatio[kind]: Bet365's price ÷ Unibet's, in logs. Same dormancy, same reason.
  function setPropBook(book, ratios) { propBook = book && typeof book === "object" ? book : {}; refRatio = ratios && typeof ratios === "object" ? ratios : {}; }
  // Bet365 against Unibet on the markets both price (1X2, goals, BTTS, corners): measured on 307 prices
  // across 25 top-5-league games (Sept 2026), Bet365 paid 1.2% more on average (typically within ±4%).
  const REF_TO_B365 = Math.log(1.012);
  // Player-prop prices carry roughly 7% margin, and HAWK leans 60% on them where
  // two or more of the close-to-Bet365 books price the same leg.
  const PROP_MARGIN = 0.93, PROP_MARKET_WEIGHT = 0.6;
  const b365FromRef = (leg) => { const k = propKey(leg), r = k && refRatio[k] != null ? refRatio[k] : REF_TO_B365;
                                  return Math.max(1.01, Math.round(100 * leg.refPrice * Math.exp(r)) / 100); };
  const propKey = (leg) => { const m = /^p:(?:home|away):\d+:([a-z]+?)(\d*)$/.exec(leg.id || ""); return m ? m[1] + m[2] : null; };
  // A Unibet-based price that pays nearly double what HAWK's chance is worth is a
  // mix-up (wrong player or market, or a bad learnt ratio), not a bargain: it's
  // ignored and the leg counts as guessed. Real prop edges are nowhere near +80%.
  const REF_MAX_VALUE = 1.8;
  const refOff = (leg) => leg.refPrice > 1 && leg.p > 0 && b365FromRef(leg) * leg.p > REF_MAX_VALUE;
  const logitP = (p) => { p = Math.min(Math.max(p, 1e-4), 1 - 1e-4); return Math.log(p / (1 - p)); };
  // Bet365's likely price for a prop leg (it never goes below 1.01), or null if HAWK hasn't learnt that kind yet.
  // propBook[kind] = [{x: HAWK's log-odds, d: Bet365's minus HAWK's}] from your prices. A price counts
  // most for legs HAWK rates about the same (a defender's 89% tackle says little about a forward's 50%),
  // and with no close price it falls back towards Bet365's usual prop margin (PROP_PRIOR_D).
  const PROP_PRIOR_D = 0.3, PROP_PRIOR_W = 0.15, PROP_WIDTH = 1;
  function propEstimate(leg) {
    if (leg && leg.refPrice > 1 && !refOff(leg)) return b365FromRef(leg);   // Unibet's real price for it (Kambi), turned into Bet365's, beats a guess
    const k = leg && leg.kind === "player" ? propKey(leg) : null, pts = k ? propBook[k] : null;
    if (!pts || !pts.length || !(leg.p > 0)) return null;
    const x = logitP(leg.p);
    let w = PROP_PRIOR_W, s = PROP_PRIOR_D * PROP_PRIOR_W;
    for (const pt of pts) { const wi = (pt.w ?? 1) * Math.exp(-((x - pt.x) ** 2) / (2 * PROP_WIDTH ** 2)); w += wi; s += wi * pt.d; }
    const q = 1 / (1 + Math.exp(-(x + s / w)));
    return Math.max(1.01, Math.round(100 / q) / 100);
  }
  // A leg Bet365 pays this little for adds nothing to the builder's price but can still lose it.
  const DEAD_PRICE = 1.03, FILLER_PRICE = 1.10;
  const valueScore = (leg) => {
    // Unbackable, so it cannot be the best value on the board however it prices.
    if (leg.offBook) return -1;
    const est = leg.bookPrice > 1 ? null : propEstimate(leg);
    return (leg.bookPrice > 1 ? leg.bookPrice * leg.p - 1 : est ? est * leg.p - 1 : UNPRICED_EDGE) + (leg.agree === true ? 0.015 : leg.agree === false ? -0.015 : 0);
  };
  const playerKey = (leg) => (leg.kind === "player" ? `${leg.side}|${leg.player}` : null);
  // HOW FAR A PLAYER'S OWN RECORD FALLS SHORT OF THE CHANCE HAWK GIVES HIM,
  // measured against the noise in a handful of games rather than in flat points.
  //
  // A fixed gap cannot do this job. "0 of his last 6" against a 25% chance is a
  // 25-point shortfall and completely ordinary — a 25% leg misses six in a row
  // 18% of the time. "1 of his last 8" against 70% is a 57-point shortfall and
  // means something. Scored in points they look two apart; scored against their
  // own standard error they are −1.4 and −3.6.
  //
  // Returns a multiplier for the leg's score, and it is deliberately gentle:
  // HAWK's chance is shrunk towards a position prior and adjusted for the
  // opponent and expected minutes, so it is ALLOWED to disagree with a raw count.
  // A substitute who has started twice in eight appearances should read low.
  //
  // One definition, exported, because the card says "Form says no" from the same
  // numbers and two thresholds would put a warning on a leg the builder was busy
  // preferring. That is this app's most common bug, not a hypothetical one.
  const FORM_MIN_GAMES = 6, FORM_SOFT_Z = -2, FORM_HARD_Z = -3;
  function formZ(leg) {
    if (!leg || leg.kind !== "player" || !(leg.games >= FORM_MIN_GAMES)) return null;
    const p = leg.p;
    if (!(p > 0 && p < 1)) return null;
    const se = Math.sqrt((p * (1 - p)) / leg.games);
    return se > 0 ? (leg.hits / leg.games - p) / se : null;
  }
  function formPenalty(leg) {
    const z = formZ(leg);
    return z == null ? 1 : z < FORM_HARD_Z ? 0.7 : z < FORM_SOFT_Z ? 0.85 : 1;
  }
  // TWO OPTIONS MUST NOT ARGUE WITH EACH OTHER.
  //
  // Both places that pick which tickets to show you judged variety by counting legs
  // with the same ID — so "Over 2.5 Goals" and "Under 3.5 Goals" read as pleasingly
  // different and both got offered: one ticket on three or more, the next on three
  // or fewer, in the same list. Lewzu reported it on 2026-10-22, and a note already
  // in searchOptions about "opposite sides of the same cards line" shows it had been
  // seen before and never actually fixed.
  //
  // Opposite sides are not always a contradiction. Over 2.5 and Under 4.5 both say
  // "three or four goals" and sit together happily. What matters is the room left
  // between the lines: Over Lo and Under Lu leave (Lu − Lo) whole numbers where both
  // land, so one or fewer means the pair is a single outcome, or impossible.
  //
  // Lives out here because there are TWO selection paths — searchOptions and autoTop
  // — and fixing one while the other kept contradicting is how this survived the
  // first time.
  const OU_LINE = /^((?:t?goals|t?corners|t?cards|sot|offs|h[12]goals)(?::(?:home|away))?):([ou])([\d.]+)$/;
  const ouLines = (t) => {
    const out = [];
    for (const l of t.legs || []) { const m = OU_LINE.exec((l && l.id) || ""); if (m) out.push([m[1], m[2], +m[3]]); }
    return out;
  };
  // ...and then the same question put to the simulation, which needs no list of
  // which markets fight.
  //
  // The rule above only ever compares an Over with an Under of the SAME
  // quantity — `q !== q2` and it moves on — so it could not see the pair Lewzu
  // found on 7 Nov 2026: "Under 2.5 Goals" offered beside "1st Half Over 0.5 +
  // Both Teams to Score". That is goals against h1goals and btts, three
  // different quantities and one of them not an over/under at all. No list of
  // market pairs was ever going to be complete, and the last two attempts at
  // this were both lists.
  //
  // So ask the sim. It is the ratio evaluate() already reports as `agree` —
  // the chance of both sets landing against the chance if they were
  // independent — only asked ACROSS two tickets rather than within one, and
  // only of the legs they do not share.
  //
  // Measured over 108 option pairs on 14 matches: the median pair is 0.99,
  // near independent, and the tail is tiny and unmistakable. The Tottenham pair
  // came out at 0.49 — landing both is half as likely as chance would give you
  // — beside 0.45 and 0.48 of the same Under-against-BTTS shape. The worst was
  // 0.00: Wrexham v Wolves, "Under 3.5 + Away Clean Sheet" against "Both Teams
  // to Score", which cannot both happen and was being offered as two ways to
  // bet the same game. A floor of 0.55 blocks 4 of those 108 and leaves the
  // rest alone.
  const AGREE_FLOOR = 0.55;
  // One mask per leg-set per match, because sweep() asks about the same sets
  // over and over and each pass is N_SIMS long.
  const jointCache = new WeakMap();
  const pOf = (legs, ids) => {
    let seen = jointCache.get(legs);
    if (!seen) jointCache.set(legs, (seen = new Map()));
    const key = ids.join("|");
    if (seen.has(key)) return seen.get(key);
    const p = mean(maskOf(legs, ids, legs[ids[0]].arr.length));
    seen.set(key, p);
    return p;
  };
  const argues = (t, c, legs, floor = AGREE_FLOOR) => {
    for (const [q, side, line] of ouLines(t)) {
      for (const [q2, side2, line2] of ouLines(c)) {
        if (q !== q2 || side === side2) continue;
        const over = side === "o" ? line : line2, under = side === "o" ? line2 : line;
        if (under - over <= 1) return true;
      }
    }
    if (!legs) return false;
    const idsOf = (x) => [...new Set((x.legs || []).map((l) => l && l.id))]
      .filter((id) => legs[id] && legs[id].arr).sort();
    const A = idsOf(t), B = idsOf(c);
    // Only the legs they differ on. Shared legs are in both tickets either way,
    // and leaving them in would drag every comparison toward "they agree".
    const a = A.filter((id) => !B.includes(id)), b = B.filter((id) => !A.includes(id));
    if (!a.length || !b.length) return false;
    const pa = pOf(legs, a), pb = pOf(legs, b);
    if (!(pa > 0 && pb > 0)) return false;
    return pOf(legs, [...a, ...b].sort()) / (pa * pb) < floor;
  };
  // Compare two scores item by item: the first difference decides.
  const isBetter = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };
  function maskOf(legs, ids, n) { const m = new Uint8Array(n).fill(1); for (const id of ids) { const a = legs[id].arr; for (let s = 0; s < n; s++) m[s] &= a[s]; } return m; }
  // `why` is {legId: reason} from autoBuild, and only autoBuild has it: a
  // hand-built slip was not chosen by anything, so its legs carry null and the
  // card prints nothing rather than inventing a motive for your own pick.
  function evaluate(legs, ids, why = null) {
    const chosen = ids.filter((i) => legs[i]);
    if (!chosen.length) return { p: null, fair: null, legs: [] };
    const n = legs[chosen[0]].arr.length, m = new Uint8Array(n).fill(1), rows = [];
    let adj = 1;   // learning adjustments of the legs so far
    for (const id of chosen) {
      const before = mean(m) * adj, a = legs[id].arr;
      for (let s = 0; s < n; s++) m[s] &= a[s];
      adj *= legs[id].adj || 1;
      rows.push({ id, p: legs[id].p, cond: before ? Math.min(1, (mean(m) * adj) / before) : 0,
                  ...(why && why[id] ? { why: why[id] } : {}) });
    }
    const p = Math.min(1, mean(m) * adj, ...chosen.map((id) => legs[id].p));
    const raw = b365Raw(legs, chosen, p);
    // Market check: how much of p stays if each leg counts as at most 12% likelier than its bookie price says.
    const check = chosen.reduce((k, id) => { const l = legs[id], ref = l.refPrice || l.bookPrice;
      return ref > 1 && l.p ? k * Math.min(1, 1.12 / ref / l.p) : k; }, 1);
    // How much the legs move together: the joint chance against the chances
    // multiplied as if they were independent. Above 1 the legs agree, so the
    // ticket is worth LESS than its singles multiplied and the bookmaker
    // discounts it. Below 1 they pull apart and it is worth more.
    const pp = chosen.reduce((a, id) => a * legs[id].p, 1);
    const agree = pp > 0 ? p / pp : null;
    // aimOf needs the guessed-leg count, same as b365Of: without it the slip
    // left out the 27% a leg Bet365 doesn't publish costs, so the same ticket
    // priced one way on the slip and another on the scan.
    const guessedHere = guessedCount(legs, chosen);
    return { p, fair: p > 0 ? 1 / p : null, legs: rows, b365: raw && raw * aimOf(chosen.length, guessedHere), b365raw: raw,
             price: priceOf(legs, chosen, p) || null, agree,
             guessed: chosen.filter((id) => !hasPrice(legs[id])).length, check };
  }
  function pruneImplied(legs, chosen, keep, n) {
    for (const id of chosen.slice()) {
      if (keep.has(id) || chosen.length < 2) continue;
      const others = chosen.filter((x) => x !== id);
      if (mean(maskOf(legs, others, n)) - mean(maskOf(legs, chosen, n)) < 0.002) chosen.splice(chosen.indexOf(id), 1);
    }
    return chosen;
  }
  /* known: legs in markets you've already found on Bet365 in this league (from
     builders you checked or logged).

     NO PAGE SUPPLIES IT, and none can: the set was filled by markOnBet365() on
     v1's builder page, which went in c11efe0, and nothing has written the store
     since. `body.typed` on buildOptions is the same story. Both default to an
     empty Set, which is the same behaviour as never having been asked for, so
     this costs nothing today — it is noted because reading the signature
     suggests the page is choosing not to pass them, and the truth is there is
     nothing left to pass. Audited 2026-12-01. */
  const SAFE_STEP = Math.log(1.35), SAFE_P = 0.72;
  // COHERENCE. A leg whose chance FALLS once the legs above it land is betting
  // against the ticket it is being added to. "Over 2.5 Goals" and "Both Teams
  // to Score" and then "1st Half Under 2.5" is the shape: the goals come, but
  // not early. It prices correctly -- joint already carries the correlation --
  // and it reads as nonsense, because it is. The builder took it anyway: at 86%
  // on its own it still scored well after the drag, and it lifted the price
  // 1.39x, which is exactly what a leg picked to fill a gap looks like.
  //
  // FILLER_PRICE already throws out legs that add nothing. This throws out legs
  // that add something by contradicting the rest. Set from the measured spread:
  // over 44 legs in 12 builds only two fell this far, so it fires on the
  // genuinely contradictory and leaves ordinary mild negative correlation --
  // a favourite plus overs, say -- completely alone.
  const COHERENCE_DROP = 0.05;
  const stackFamily = (l) => (/corner/i.test(l.market || "") ? "corners" : /save/i.test(l.market || "") ? "saves" : null);
  function autoBuild(legs, target, style = "Balanced", maxLegs = 10, locked = [], banned = new Set(), favourite = true, focus = "Mix", extras = false, picks = "likely", known = new Set(), minLeg = 0) {
    /* `minLeg` RAISES the style's floor and never lowers it. The three styles
       offer 72, 55 and 35 per cent, so "every leg at least 60" was a sentence
       the panel could not say -- ask for it and you got Balanced's 55 while
       believing you had set 60. The ceiling stays the style's: a floor is a
       statement about the worst leg you will accept, not about the shape.
       Clamped under the ceiling so a floor above it cannot empty the search in
       silence. */
    const [lo0, hi] = STYLES[style] || STYLES.Balanced;
    const lo = Math.min(Math.max(lo0, +minLeg || 0), hi - 0.01);
    let [minPlayers, maxMatch] = FOCUS[focus] || FOCUS.Mix;
    /* MIX MEANS A MIX, NOT "PLAYERS FIRST AND THEN WHATEVER".

       `want` below read `nPlayers < minPlayers ? "player"`, so Mix's floor of
       two bound from the SECOND leg: the favourite seeds the ticket, and then
       the next two picks were restricted to player props whether or not a
       better match leg existed. Every Mix build on a match therefore opened
       with the same two props. Measured on Bayer Leverkusen v Gladbach,
       2026-12-05, at eight different targets and leg caps: legs 2 and 3 were
       "Afonso Moreira 1+ Shots on Target" and "Ibrahim Maza 1+ Shots on
       Target" in all eight, and the card said so out loud on the second one
       — "the only leg that still fitted at this point in the ticket". Two
       legs from the SAME market, forced, before anything else was considered.

       Nobody noticed because the switch removed in 8b20004 banned every prop
       by default, so the floor was being quietly dropped to zero on almost
       every build. Unbanning the props is what made its real shape visible.
       Lewzu, 2026-12-05: "doesn't have to be every bet leg a player prop. Mix
       our open markets that we have."

       Two changes, both only for Mix:

       1. The floor BINDS LATE. It is still two, but it only forces a pick once
          the slots left are no more than the shortfall, so the builder spends
          the early legs choosing the best leg of any kind and still cannot
          finish below its floor. A ticket that reaches your price before then
          keeps the legs that got it there, which is the point of a target.
       2. A CEILING, which Mix never had. It had a floor on players and a
          ceiling on match legs, so "at least 2 of 5" also permitted 5 of 5.
          Half the ticket, rounded up.

       Players and Match are untouched: Players WANTS to front-load, and its
       floor of four against a five-leg cap binds immediately under the late
       rule anyway. */
    const lateFloor = focus === "Mix";
    let maxPlayers = focus === "Mix" ? Math.max(1, Math.ceil(maxLegs / 2)) : 99;
    // Players asks for four player legs. A four-leg build that opens with a result
    // leg can never hold four, so the search found nothing, the fallback below
    // dropped the floor to zero, and "Player props" handed back a builder with no
    // player in it. Clamp the floor to what the build can physically hold, leaving
    // room for the opening result leg — and only ever downwards, so Mix's floor of
    // two is untouched at any size it was already reachable at.
    /* DOWNWARDS ONLY — which is what the note above always said it did, and
       what `Math.max(1, ...)` did not do.

       Math.max(1, ...) raised a floor of ZERO up to one. Mix and Players ask
       for two and four so they never noticed; Match asks for none and never
       noticed either, because the line below it sets want = "match" and
       overrides the quota outright. "Stats" (the No result chip) asks for
       none and has no override, so its first pick demanded a player leg —
       and with the Bet365-priced switch on, which bans every player prop,
       there was no player leg to find. The loop broke on the first pass and
       handed back an EMPTY ticket, at every target, every style, silently.
       Measured 2026-11-29: Stats returned 0 legs at 2.00, 3.00, 4.00, 6.00
       and 10.00; with the switch off it returned 3.

       The escape hatches further down (`minPlayers = 0` when nothing fits)
       are both gated on `focus === "Mix"`, so nothing rescued it either.

       Clamping downwards only leaves every other focus exactly where it was:
       Mix 2, Players 4, Players-at-two-legs 1. */
    minPlayers = Math.min(minPlayers, Math.max(0, maxLegs - 1));
    // Legs the price book does not offer in this league are not candidates: a
    // build is a thing you go and place. Locking one still works, because
    // `chosen` takes locked legs by id below -- asking for one explicitly is a
    // choice, having one chosen for you is a bug.
    const all = Object.values(legs).filter((l) => !l.offBook);
    if (!all.length) return evaluate(legs, []);
    const n = all[0].arr.length;
    const noResult = NO_RESULT.has(focus);
    let chosen = locked.filter((i) => legs[i]);
    // WHY EACH LEG IS ON THE TICKET — the selection reason, not a description
    // of the leg. The card has always been able to say what a leg IS (its
    // chance, its price, which way the money moved); it has never been able to
    // say why THIS one and not one of the forty others, because autoBuild threw
    // that away the moment it picked. Every field below is a number the loop
    // already computes and drops on the floor.
    const whyById = {};
    // The result leg the builder opens with. It used to take the side HAWK rates
    // higher to WIN and consider nothing else, so in a match the upset radar had
    // at High or Very high it still started from the favourite every time.
    // Graded over 411 matches, when the radar says "Very high" the favourite fails
    // to win 57.9% of the time — but the underdog only wins 23.7%. Almost all of
    // that gap is the draw, so the live leg in those matches is the underdog's
    // DOUBLE CHANCE, and it was never a candidate at all.
    // The favourite's legs stay first choice. The underdog's double chance takes
    // their place only when it's more likely than not on its own AND Bet365 pays
    // enough more for it to beat the favourite's leg on value — by a wide enough
    // margin that a penny of price movement can't flip the pick. Both sides need a
    // real Bet365 price: an estimated one isn't comparable to a quoted one.
    const DOG_DC_P = 0.5, DOG_DC_EDGE = 0.04;
    if (favourite && !noResult && !chosen.some((i) => legs[i].group === "result")) {
      const [fav, dog] = ["home", "away"].sort((a, b) => ((legs[`res:${b}`] || {}).p || 0) - ((legs[`res:${a}`] || {}).p || 0));
      const pick = (id, floor) => (legs[id] && !banned.has(id) && legs[id].p >= floor ? id : null);
      /* The seed is unshifted straight on to the ticket and never meets the
         band test below, so a floor has to reach it here or the first leg --
         the one you read first -- is the one allowed to break the promise. */
      let seed = pick(`res:${fav}`, Math.max(0.5, lo)) || pick(`dc:${fav}`, Math.max(0.6, lo));
      const alt = pick(`dc:${dog}`, Math.max(DOG_DC_P, lo));
      // What the swap actually displaced. This used to report `res:fav`, which
      // is only the seed when the favourite is better than even money to WIN.
      // San Jose v Houston, 25 Nov: San Jose's win leg read 49%, missed the 0.5
      // floor, and the seed fell through to "San Jose or Draw" -- so the card
      // named a leg that was never in the running and measured the margin
      // against it too. Capture the loser instead of re-deriving it.
      const first = seed;
      if (seed && alt && legs[alt].bookPrice > 1 && legs[seed].bookPrice > 1
          && valueScore(legs[alt]) >= valueScore(legs[seed]) + DOG_DC_EDGE) seed = alt;
      if (seed) {
        chosen.unshift(seed);
        const swapped = seed === alt && first && first !== alt;
        whyById[seed] = { role: "seed", seed: swapped ? "underdog" : "favourite",
                          ...(swapped && legs[first]
                              ? { over: legs[first].label || null,
                                  edge: +(valueScore(legs[alt]) - valueScore(legs[first])).toFixed(3) }
                              : {}) };
      }
    }
    const keep = new Set(chosen);
    let m = maskOf(legs, chosen, n);
    while (chosen.length < maxLegs) {
      const adjNow = adjOf(legs, chosen), pNow = mean(m) * adjNow;
      if (pNow === 0 || priceOf(legs, chosen, pNow) >= target) break;
      const groups = new Set(chosen.map((i) => legs[i].group)), perPlayer = {};
      for (const i of chosen) { const k = playerKey(legs[i]); if (k) perPlayer[k] = (perPlayer[k] || 0) + 1; }
      const nPlayers = Object.values(perPlayer).reduce((s, x) => s + x, 0), nMatch = chosen.length - nPlayers;
      // The floor first (it is the only one that can make a build invalid),
      // then the player ceiling, then the match ceiling.
      const room = maxLegs - chosen.length;   // slots left, this one included
      let want = (lateFloor ? minPlayers - nPlayers >= room : nPlayers < minPlayers) ? "player"
        : nPlayers >= maxPlayers ? "match"
        : nMatch >= maxMatch ? "player" : null;
      if (focus === "Match") want = "match";
      let best = null, bestScore = null, bestWhy = null;
      // Each candidate is judged by the chance the WHOLE ticket lands at your price:
      // a leg that reaches the target now counts at its own chance; one that doesn't
      // counts as if the rest were made of typical safe legs (about 1.35 at Bet365,
      // landing about 72% alongside the others) — so one long-shot scorer that hits
      // 3.25 straight away loses to two likelier legs that get there together.
      // A leg that leaves the target out of reach with the legs left comes last.
      const priceNow = chosen.length ? priceOf(legs, chosen, pNow) || 1 : 1;
      // Legs with a known price first (Bet365's own, or Unibet's): they're the
      // ones you'll find on Bet365 at about the price HAWK expects. Then at most
      // ONE guessed leg (tackles, fouls, saves…) — one you've found on Bet365
      // before if possible. With a single guessed leg, the Bet365 price you type
      // tells HAWK exactly what Bet365 pays for it. A second only if nothing else fits.
      /* WHAT THE FIRST PASS WILL TAKE — and the feed's silence is not
         Bet365's silence.

         This read `hasPrice(l)` alone, which sounds right and is far
         narrower than it looks. 365Scores publishes a SIXTEEN-type window
         onto Bet365 and quotes ONE corners line and ONE cards line per
         match: checked 2026-12-02 on Leverkusen v Leipzig, 85 Bet365 lines,
         Total Corners 10.5 and Total Cards 3.5, no team corners, no team
         cards, no shots on target at all.

         So across five of this log's own matches, of the 87 legs that met
         the settings in use, 64 had no price — every corners leg (15),
         every team corners leg (22), every shots-on-target leg (10), every
         team cards leg (7). The first pass takes the best PRICED leg and
         one always exists (result, goals and BTTS are quoted on every
         match), so the later passes were never reached and the builder
         chose from about six markets all night. On 1 December that put a
         cards leg on three of four tickets, and all three lost together.

         None of those corners legs is unavailable at Bet365. Their builder
         prices team corners and shots on target perfectly normally; this
         feed just does not publish them — which is exactly what the note at
         UNPRICED_CUT already says, and why a non-prop leg is charged 5%
         rather than the prop rate.

         A PLAYER PROP IS GENUINELY DIFFERENT: no free feed carries Bet365's
         price for one, ever, so those stay behind the one-guessed-leg gate
         they have always had. And `offBook` has already removed any market
         a league truly does not carry — bookDepth measures that over real
         fixtures — so widening this cannot offer a leg nobody will take. */
      const guessedNow = chosen.filter((id) => !hasPrice(legs[id])).length;
      const passes = [(l) => hasPrice(l) || !isProp(l),
                      (l) => guessedNow < 1 && known.has(l.id), (l) => guessedNow < 1, () => true];
      let bestPass = -1;
      for (const allowed of passes) {
        bestPass++;
        // Reset per pass: only the pass that actually produced the pick says
        // anything true about how hard the choice was.
        let considered = 0, second = null;
        for (const leg of all) {
          if (chosen.includes(leg.id) || banned.has(leg.id) || groups.has(leg.group) || leg.low_data || (leg.extra && !extras)) continue;
          /* At most one corners leg and one keeper-saves leg on a ticket.
             Every market stays open; they just don't pile up. Asked for on
             16 Dec 2026. Pins count towards the one but are never removed. */
          const fam = stackFamily(leg);
          if (fam && chosen.some((i) => stackFamily(legs[i]) === fam)) continue;
          if (noResult && leg.group === "result") continue;   // Stats: the match has to carry it
          if (!hasPrice(leg) && !allowed(leg)) continue;
          if (want && leg.kind !== want) continue;
          // Filler: a leg Bet365 pays 1.10 or less for (1+ tackles, 1+ shots, 2+ saves…) barely moves the
          // price but can still lose the bet — auto-build leaves it out (you can still add it yourself).
          if (legB365(leg) <= FILLER_PRICE) continue;
          // Team card Overs were banned outright here on "HAWK said 54%, 42% landed".
          // That figure came from the user's own settled bets in September — a handful
          // of legs they had chosen, which is the most selected sample in the app. The
          // graded board, which marks every team-card leg on every match whether it was
          // bet or not, says the opposite over 4,843 legs: said 51.5%, landed 50.8%, a
          // gap of 0.7 points. Corners are the same, every line within two points.
          // Unbanned 2026-10-11. Do not re-ban from memory of the old number — check
          // byKey["Team Cards · Over"] in graded.json first. (It changes little in
          // practice: 365Scores carries no Bet365 price for team cards, so these still
          // compete for the one estimated-leg slot and usually lose it to a prop.)
          const k = playerKey(leg);
          if (k && (perPlayer[k] || 0) >= MAX_LEGS_PER_PLAYER) continue;
          let c = 0; const a = leg.arr;
          for (let s = 0; s < n; s++) c += m[s] & a[s];
          const joint = (c / n) * adjNow * (leg.adj || 1), cond = joint / pNow;
          if (cond < lo || cond > hi) continue;
          // and it must not argue with what is already on the slip
          if (cond < leg.p - COHERENCE_DROP) continue;
          // trust is keyed on learnKey so a two-sided market is weighted per side;
          // falls back to the market name for props, where the two are the same.
          const pr = joint > 0 ? priceOf(legs, [...chosen, leg.id], joint) : 0, reaches = pr >= target,
                t = trust[learnKey(leg.id, leg.market) || leg.market] || 1;
          const step = pr > 0 ? Math.log(pr / priceNow) : 0;
          const need = reaches ? 0 : Math.max(1, Math.ceil(Math.log(target / Math.max(pr, 1.0001)) / SAFE_STEP));
          const feasible = reaches || chosen.length + 1 + need <= maxLegs;
          // WHAT HIS OWN RECORD SAYS. The score had the ticket's chance, a trust
          // weight per market and a penalty for needing more legs — and nothing at
          // all about the player. So a leg HAWK gives 70% while the man has done it
          // in 1 of his last 8 scored exactly like one he has done in 7 of 8, and
          // the builder picked it just as happily. The card has warned about this
          // for months ("Form says no"); the thing choosing the legs could not see
          // the warning. Lewzu asked why it is offered at all, 2026-10-23.
          //
          // A nudge, not a ban. HAWK's chance is shrunk towards a position prior and
          // adjusted for the opponent and the minutes, so it is allowed to disagree
          // with a raw count — a man who has started twice in eight appearances
          // SHOULD read low. It needs 6+ games before it counts at all, the same
          // floor the card uses, and it only ever demotes a leg behind an equal one.
          const fPen = formPenalty(leg);
          /* MULTIPLYING A NEGATIVE SCORE BY A PENALTY MAKES IT BIGGER.

             `valueScore(leg) * fPen` works on the likely branch below, where
             `joint` is a probability and always positive. On the value branch
             it inverted: valueScore returns an EDGE, which is negative on
             almost every leg — the bookmaker's margin makes bookPrice × p < 1,
             and an unpriced prop gets a flat UNPRICED_EDGE of -0.07. So a leg
             three standard deviations below the man's own record scored
             -0.07 × 0.7 = -0.049 against an in-form leg's -0.070, and came out
             AHEAD. In "Overpriced" mode the form penalty was ranking the
             worst-form player first.

             How often: the match card for Real Sociedad v Real Madrid on
             2026-12-01 read "504 selections, 40 with a Bet365 price, 2 beating
             it". Two legs in five hundred have a positive edge. The inversion
             applied to all the rest.

             Fixed on the MAGNITUDE, not by subtracting a flat amount. A flat
             `- (1 - fPen)` costs 0.30 on a leg three standard deviations down,
             against edges that span about -0.20 to +0.08 — that is not a
             penalty, it is a ban, and the note above says a nudge on purpose.
             `v - (1 - fPen) * |v|` is exactly `v * fPen` wherever v is positive
             and demotes by the same 15% or 30% wherever it is negative. Same
             strength, one sign. Found 2026-12-01. */
          const vs = picks === "value" ? valueScore(leg) : 0;
          const score = picks === "value"
            ? [reaches ? 1 : 0, vs - (1 - fPen) * Math.abs(vs) - (1 - t), cond]
            : feasible ? [1, joint * t * fPen * SAFE_P ** need * 0.92 ** (recentUse[restFamily(leg.market)] || 0)] : [0, step];
          considered++;
          if (!bestScore || isBetter(score, bestScore)) {
            if (best) second = { id: best, score: bestScore };
            best = leg.id; bestScore = score;
            bestWhy = { trust: +t.toFixed(3), form: +fPen.toFixed(3), cond: +cond.toFixed(4), reaches };
          } else if (!second || isBetter(score, second.score)) second = { id: leg.id, score };
        }
        if (best) {
          bestWhy = { role: "picked", criterion: picks, pass: bestPass, considered, ...bestWhy,
                      // The leg it displaced, by name. "Ranked first of 23" is a
                      // claim about a list you cannot see; "beat X" is checkable.
                      ...(second && legs[second.id] ? { over: legs[second.id].label || null } : {}) };
          break;
        }
      }
      // A Mix build that could only get its next player leg as a 2nd guessed
      // price: fewer player legs instead (a priced match leg next).
      if (best && bestPass === passes.length - 1 && want === "player" && focus === "Mix" && minPlayers > nPlayers) { minPlayers = nPlayers; continue; }
      if (!best) {
        // Mix may trade a player leg for a match one — that is what a mix is. Players
        // may not: zeroing the floor here is how "Player props" came back with no
        // player leg in it, silently, with the setting still showing. If it cannot be
        // built it comes back short or empty, and the page says so.
        if (want === "player" && nMatch < maxMatch && focus === "Mix" && minPlayers > 0) { minPlayers = 0; continue; }
        // The same mercy for the new ceiling: if the ticket is short of your
        // price and there is no match leg left that fits, a player leg beats
        // handing back a ticket that does not reach it. A cap on the shape is
        // a preference; the target is what you asked for.
        if (want === "match" && focus === "Mix" && maxPlayers < 99) { maxPlayers = 99; continue; }
        break;
      }
      chosen.push(best);
      if (bestWhy) whyById[best] = bestWhy;
      chosen = pruneImplied(legs, chosen, keep, n);
      m = maskOf(legs, chosen, n);
      // A leg the prune throws straight back out — one the ticket already implies,
      // so it changes nothing — would otherwise be picked again, pruned again,
      // for ever (the page would hang). Leave it out of this build for good.
      if (!chosen.includes(best)) banned = new Set([...banned, best]);
    }
    /* THE FLOOR IS A PROMISE ABOUT THE TICKET YOU GET, not about the instant
       a leg was picked, and those are not the same number. A candidate is
       tested against the legs chosen so far; what the card finally prints is
       its chance against the legs that SURVIVED, and pruneImplied removes
       some after the fact. Measured before this existed: a 65% floor returned
       a ticket whose middle leg read 48.2%.

       So read the finished set and drop whatever is under the floor, worst
       first. Each drop re-conditions everything after it, so it has to be
       re-read rather than filtered in one pass; three is more than enough and
       bounds the work. Locked legs are never dropped -- you asked for those by
       name, and a floor is a rule for what HAWK chooses, not a veto over what
       you chose. Only runs when a floor was actually set, so every build that
       does not use one is untouched. */
    if (lo > lo0) for (let pass = 0; pass < 3 && chosen.length > 1; pass++) {
      const mm = new Uint8Array(n).fill(1), cond = [];
      let ad = 1;
      for (const id of chosen) {
        const before = mean(mm) * ad, a = legs[id].arr;
        for (let s = 0; s < n; s++) mm[s] &= a[s];
        ad *= legs[id].adj || 1;
        cond.push(before ? Math.min(1, (mean(mm) * ad) / before) : 0);
      }
      let worst = -1;
      for (let i = 0; i < chosen.length; i++)
        if (cond[i] < lo && !keep.has(chosen[i]) && (worst < 0 || cond[i] < cond[worst])) worst = i;
      if (worst < 0) break;
      delete whyById[chosen[worst]];
      chosen.splice(worst, 1);
    }
    return evaluate(legs, chosen, whyById);
  }

  // ---------------------------------------------------------------------------
  // Public API — same shapes as the local server's /api endpoints
  // ---------------------------------------------------------------------------
  const matches = new Map(); // game id -> {t, an, legs, json}, oldest first
  function keep(id, entry) {
    matches.delete(id); matches.set(id, entry);
    while (matches.size > MATCHES_KEPT) matches.delete(matches.keys().next().value);
  }

  async function gameFor(league, id) {
    if (!rawFixtures.has(String(id))) await fixtures(league);
    let hit = rawFixtures.get(String(id));
    /* A finished match was never in there to find. games/fixtures returns only
       statusGroup 2 — measured on the Premier League, 96 games and every one of
       them upcoming, against 24 in games/results and every one finished. So the
       `statusGroup !== 4` filter in fixtures() has never had anything to drop,
       and the fixture list simply does not contain a finished match.

       That made every FT row on Scores a dead link: Scores points `done` rows
       at this page, this page asked the fixture list, and the list said no. The
       Live page closed the loop — open a finished match there and it tells you
       "this match has finished. Open the match page."

       So ask for the one game instead. It works for a finished match, for one
       beyond the fixture window, and for a deep link into a league the list
       does not cover. analyse() fetches the same game a moment later and
       getJSON only caches when it is given a TTL, so this costs one extra
       request, and only on the path that used to fail outright. */
    if (!hit) {
      const d = await s365("game", { gameId: id });
      const g = d && d.game;
      if (g && g.homeCompetitor && g.awayCompetitor) rawFixtures.set(String(id), (hit = { league, game: g }));
    }
    if (!hit) throw new Error("fixture not found — reload the fixture list");
    return hit.game;
  }
  async function match(league, id, refresh = false) {
    id = String(id);
    const cached = matches.get(id);
    if (cached && !refresh && Date.now() - cached.t < MATCH_TTL) return cached.json;
    const an = await analyse(league, await gameFor(league, id));
    if (!an.M) throw new Error("no odds or ratings for this match yet");
    const squads = buildSquads(an), sim = simulate(an, squads), legs = catalogue(an, sim);
    // Player-leg prices: first the ones the data build publishes (the median of
    // DraftKings, FanDuel, Unibet and BetRivers — the books that sit within ~2-3%
    // of Bet365 on the markets both price), then Unibet live for anything left.
    try {
      const file = await data(`props/${id}.json`);
      const rows = (file && file.rows) || [];
      if (rows.length) {
        let used = 0;
        for (const leg of Object.values(legs)) {
          const k = leg.kind === "player" ? propKey(leg) : null;
          const hit = k && rows.find((r) => r.key === k && samePlayer(r.player, leg.player));
          if (hit && hit.price > 1.01) { leg.refPrice = hit.price; leg.refBook = hit.books > 1 ? `${hit.books} bookmakers` : "a bookmaker"; leg.refBooks = hit.books; used++; }
        }
        // Calibrate the player legs to those prices, as the goals, corners, cards and
        // offsides totals already are: a prop price carries about 7% margin, so the
        // chance it implies is ~0.93 / price. Two books or more, 60% weight to them.
        let tuned = 0;
        for (const leg of Object.values(legs)) {
          if (!(leg.refPrice > 1.01) || !(leg.refBooks >= 2) || !(leg.p > 0)) continue;
          const pm = Math.min(0.97, PROP_MARGIN / leg.refPrice), p2 = blend(leg.p, pm, PROP_MARKET_WEIGHT);
          if (!(p2 > 0.001 && p2 < 0.999)) continue;
          // pModel is this leg's chance BEFORE the prop market moved it. Both
          // halves are kept and both are published (legJSON spreads every field
          // but `arr`), because PROP_MARKET_WEIGHT is a fixed 0.6 that nothing
          // has ever measured — and the board grades `pRaw`, which is from
          // before this point, so the tuned number left no trace at all.
          leg.pModel = leg.p; leg.adj = (leg.adj || 1) * (p2 / leg.p); leg.p = p2; leg.fair = 1 / p2;
          tuned++;
        }
        if (used) an.refFile = { built: file.built, legs: used, tuned };
      }
    } catch (e) { console.warn("[hawk] player prices:", e.message); }
    // Unibet is only asked when the published prices didn't cover enough player
    // legs — its feed takes seconds, and waiting on it is most of a match's load.
    try {
      const covered = Object.values(legs).filter((l) => l.refPrice > 1).length;
      // The player legs being covered used to be the only reason to ask, and
      // the call was skipped whenever they were -- which is why the team-corner
      // legs went a year without a price. They are never in the published prop
      // file and never in 365Scores, so they have to ask for themselves.
      const needCorners = Object.keys(legs).some((id) => id.startsWith("tcorners:") && !(legs[id].refPrice > 1));
      const ref = covered >= 20 && !needCorners
        ? null : await Promise.race([kambiProps(league, an.home, an.away, an.kickoff), sleep(4000).then(() => null)]);
      if (ref && (ref.rows.length || (ref.corners || []).length)) {
        for (const leg of Object.values(legs)) {
          const k = leg.kind === "player" ? propKey(leg) : null;
          const hit = k && !(leg.refPrice > 1) && ref.rows.find((r) => r.key === k && samePlayer(r.player, leg.player));
          if (hit) { leg.refPrice = hit.price; leg.refBook = REF_BOOK; }
        }
        // The price only. The chance is left exactly where the model put it:
        // the learning gate has already tested shifting Team Corners on its own
        // walk-forward and withheld it (-0.34 at sigma -2.91 over 26,644 legs),
        // because the ladder rotates rather than sits high or low -- HAWK reads
        // +2.5 points at Over 2.5 and -1.3 at Over 5.5, and no single shift
        // fixes both. Nothing here second-guesses that.
        let cp = 0;
        for (const c of ref.corners || []) {
          const leg = legs[`tcorners:${c.side}:${c.over ? "o" : "u"}${c.line}`];
          if (leg && !(leg.refPrice > 1)) { leg.refPrice = c.price; leg.refBook = REF_BOOK; cp++; }
        }
        an.refEvent = ref.event;
        if (cp) an.refCorners = cp;
      }
    } catch (e) { console.warn("[hawk] Unibet prices:", e.message); }
    /* WHAT IS BEHIND A PLAYER PRICE, SAID OUT LOUD.

       Neither existing guard can answer this. `bookDepth[league]` reports
       markets Bet365 does not offer in a LEAGUE, and a competition the depth
       report has never measured is simply absent from it, so a cup tie drew no
       warning at all. `priceBookMissing` cannot either: Bet365 IS in the feed
       for these games — 21 markets on Juventus v Sassuolo, more than on that
       night's Premier League game. The gap was never the match odds, it was
       that PropLine had never been asked for the competition, which is now
       fixed for six of them in engine/sources.py and is permanent for the FA
       Cup, Coupe de France, Conference League and Maltese FA Trophy.

       Driven by what actually happened to these legs, NOT by a copy of
       PL_SPORTS in this file — two copies of that list is how they drift apart,
       and the outcome is the honest test anyway: a competition can be in the
       table and still return nothing on the night.

       Only the two cases a reader can act on. The share of player legs left
       unpriced is large on EVERY match, because the catalogue offers far more
       player legs than any book quotes, so warning on that would fire always
       and mean nothing. */
    const playerLegs = Object.values(legs).filter((l) => l.kind === "player");
    const pricedLegs = playerLegs.filter((l) => l.refPrice > 1);
    if (playerLegs.length && !pricedLegs.length)
      an.warnings.push(`No bookmaker price was found for any of the ${playerLegs.length} player legs here, so every one is HAWK's own estimate — the value rows on them compare HAWK against itself and mean nothing. The chances are still built from real player history.`);
    else if (playerLegs.length && pricedLegs.length && !an.refFile)
      // States what IS, not why. The page cannot tell "PropLine does not carry
      // this competition" (permanent — FA Cup, Coupe de France, Conference
      // League, Maltese FA Trophy) from "the file is not built yet" (a match
      // inside PROPS_HOURS that no scheduled run has reached, which is every
      // match right after a push, since push runs skip props). An earlier
      // draft of this blamed the competition and would have been wrong on a
      // Premier League match 21 hours out.
      an.warnings.push(`No published multi-bookmaker prices for this match, so player prices here are ${REF_BOOK}'s alone — ${pricedLegs.length} of ${playerLegs.length} legs. ${REF_BOOK} quotes scorer, assist, score-or-assist and shots on target; fouls, tackles, cards and saves are HAWK's own estimate.`);
    const json = matchJSON(an, sim, squads, legs);
    keep(id, { t: Date.now(), an, legs, json });
    return json;
  }
  // Bet365's current price for every leg of an open match: just the odds,
  // re-fetched (3 small requests), without re-running the simulation.
  async function livePrices(id) {
    const e = matches.get(String(id));
    if (!e) return null;
    const quotes = await odds365(String(id));
    if (!quotes.some((q) => q.book === PRICE_BOOK)) return null;
    return { prices: bookPrices({ quotes }, e.legs), book: PRICE_BOOK, checked: new Date().toISOString() };
  }
  // Upset radar: how likely the underdog is to win (HAWK's chance, blended
  // with the market), and the evidence for and against an upset that the
  // price alone doesn't show. It predicts, it doesn't bet: every signal is a
  // reason the favourite could be weaker (or stronger) than its odds.
  const UPSET_LEVELS = ["Low", "Medium", "High", "Very high"];
  function upsetRadar(an, M, squads, exp) {
    const probs = { home: sumCells(M, (i, j) => i > j), draw: sumCells(M, (i, j) => i === j), away: sumCells(M, (i, j) => i < j) };
    const c = an.cons["1|"], mk = c && ["1", "X", "2"].every((k) => k in c.probs) ? { home: c.probs["1"], draw: c.probs.X, away: c.probs["2"] } : null;
    const ref = mk || probs, fav = ref.home >= ref.away ? "home" : "away", dog = fav === "home" ? "away" : "home";
    const name = { home: an.home, away: an.away }, P = (p) => `${Math.round(100 * p)}%`, signals = [];
    const add = (dir, weight, text) => signals.push({ dir, weight, text });
    // 1. HAWK's own team ratings (goals and xG), before the market blend —
    // only when both teams are rated within the same league.
    if (an.lamModel && an.sameLeague && mk) {
      const Mm = scoreMatrix(...an.lamModel), model = { home: sumCells(Mm, (i, j) => i > j), away: sumCells(Mm, (i, j) => i < j) };
      const gap = model[dog] - mk[dog];
      if (gap >= 0.05) add("up", 1, `HAWK's team ratings (goals & xG) give ${name[dog]} ${P(model[dog])} to win — the bookmakers ${P(mk[dog])}.`);
      else if (gap <= -0.05) add("down", 1, `HAWK's team ratings rate ${name[dog]} lower than the bookmakers (${P(model[dog])} vs ${P(mk[dog])}).`);
    }
    // 2. Money: Bet365's price for the underdog since it opened.
    const q = an.quotes.find((x) => x.book === PRICE_BOOK && x.type === 1), opt = dog === "home" ? "1" : "2";
    if (q && q.opens && q.opens[opt] > 1 && q.prices[opt] > 1) {
      const move = q.prices[opt] / q.opens[opt] - 1, w = Math.abs(move) >= 0.08 ? 1 : 0.5;   // small moves are often noise
      if (move <= -0.05) add("up", w, `Money is coming for ${name[dog]}: Bet365 ${q.opens[opt].toFixed(2)} → ${q.prices[opt].toFixed(2)}.`);
      else if (move >= 0.05) add("down", w, `Money is going against ${name[dog]}: Bet365 ${q.opens[opt].toFixed(2)} → ${q.prices[opt].toFixed(2)}.`);
    }
    // 3. Polymarket's real-money crowd vs the bookmakers.
    if (an.polymarket && mk) {
      const gap = an.polymarket[dog] - mk[dog];
      if (gap >= 0.03) add("up", 0.5, `Polymarket's crowd gives ${name[dog]} ${P(an.polymarket[dog])} — more than the bookmakers' ${P(mk[dog])}.`);
      else if (gap <= -0.03) add("down", 0.5, `Polymarket gives ${name[dog]} only ${P(an.polymarket[dog])}.`);
    }
    // 4. Team news: absent players who've been regulars (270+ minutes in the last 5 games).
    // (Regular = 270+ minutes in the TEAM's last 5 games: someone out since May is already in the odds.)
    const rowsOf = (side) => playerRows(an.players[side === "home" ? 0 : 1]);
    /* WHO IS OUT THAT ACTUALLY PLAYS. This counted minutes in the TEAM's last
       five games, which is the wrong window for precisely the players it is
       looking for: a man injured three weeks ago played none of those, so the
       test built on the weeks he was absent reported that his absence does not
       matter. Bukayo Saka read ZERO minutes here on 29 Nov 2026 while having
       played 295 of his own last five appearances -- the radar could only ever
       see players who got hurt in the last fortnight.

       It now shares one definition with the team-news block
       (`missingWithMinutes`): his last five APPEARANCES, same 270-minute bar,
       which is the same 54 minutes a game this always meant.

       Doubtful no longer counts. 365Scores files a doubtful player under
       status "Missing" and only separates him in the return field, so "missing
       two regulars" has been including men who may well start. An upset signal
       built on a maybe is a weaker signal than it claims to be. */
    const regularsOut = (side) => missingWithMinutes(an)[side]
      .filter((m) => m.status === "Missing" && !/doubtful/i.test(m.back || "") && m.regular)
      .map((m) => m.name);
    const favOut = regularsOut(fav), dogOut = regularsOut(dog);
    if (favOut.length) add("up", favOut.length >= 2 ? 1 : 0.5, `${name[fav]} are missing ${favOut.length} regular${favOut.length === 1 ? "" : "s"}: ${favOut.slice(0, 4).join(", ")}.`);
    if (dogOut.length >= 2) add("down", 0.5, `${name[dog]} are missing ${dogOut.length} regulars: ${dogOut.slice(0, 4).join(", ")}.`);
    // 5. Form: points per game from competitive games in the last 60 days
    // (at least 3 each — in August last season's results aren't form).
    const rf = an.recentForm || {}, ppg = (f) => (f && f.length >= 3 ? [...f].reduce((s, r) => s + (r === "W" ? 3 : r === "D" ? 1 : 0), 0) / f.length : null);
    const fp = ppg(rf[fav]), dp = ppg(rf[dog]);
    if (fp != null && dp != null) {
      if (dp >= fp + 0.5) add("up", 0.5, `${name[dog]} are in better form: ${rf[dog]} (${dp.toFixed(1)} pts a game) vs ${rf[fav]} (${fp.toFixed(1)}).`);
      else if (fp >= dp + 0.8) add("down", 0.5, `${name[fav]} are in much better form: ${rf[fav]} (${fp.toFixed(1)} pts a game) vs ${rf[dog]} (${dp.toFixed(1)}).`);
    }
    // 5b. Chances: does HAWK expect the underdog to create about as many shots
    // on target? Results follow chances — a "weaker" side that matches the
    // favourite for chances is a live upset.
    if (exp && exp.sot && exp.sot[fav === "home" ? 0 : 1] > 0) {
      const sf = exp.sot[fav === "home" ? 0 : 1], sd = exp.sot[dog === "home" ? 0 : 1], r = sd / sf;
      if (r >= 0.85) add("up", 0.5, `HAWK expects ${name[dog]} to create about as many shots on target as ${name[fav]} (${sd.toFixed(1)} v ${sf.toFixed(1)}).`);
      else if (r <= 0.5) add("down", 0.5, `HAWK expects ${name[fav]} to dominate the chances (${sf.toFixed(1)} v ${sd.toFixed(1)} shots on target).`);
    }
    // 5c. Early season: the prices and HAWK's ratings still lean on last
    // season, so a favourite's price is less sure. A caution, not a weight.
    const round = +((an.detail || {}).roundNum) || 0, played = (f) => (f ? f.length : 0);
    if (!CUPS.has(an.league) && ((round && round <= 3) || (played(rf.home) + played(rf.away) <= 2 && !round)))
      add("info", 0, `Early in the season${round ? ` (round ${round})` : ""}: the odds and HAWK's ratings still lean on last season — new signings and managers make any favourite's price less sure.`);
    // 6. Rotation: how many of the favourite's regulars (270+ minutes in the
    // team's last 5 games) are in the lineup. Big favourites lose most often with a
    // changed team — above all in cups.
    const favGames = teamGames(rowsOf(fav)), regulars = (p) => minutesIn(p.recent, favGames) >= 270;
    const favXI = ((squads || {})[fav] || []).filter((p) => p.status === "Starting");
    const known = an.lineups[fav] && an.lineups[fav].status === "Confirmed";
    if (known && favXI.length >= 11 && favXI.some((p) => p.has_data)) {
      const kept = favXI.filter(regulars).length;
      if (kept <= 5) add("up", 1.5, `${name[fav]} have rotated heavily: only ${kept} of their regular starters are in the XI.`);
      else if (kept <= 7) add("up", 1, `${name[fav]} have rotated: ${kept} of their regular starters are in the XI.`);
      else add("down", 0.5, `${name[fav]} are close to full strength (${kept} regulars in the XI).`);
    } else if (CUPS.has(an.league) || /cup|pokal|coppa|copa|coupe/i.test(an.league)) {
      add("up", 0.5, `It's a cup tie — favourites often rotate. Check ${name[fav]}'s lineup when it's out.`);
    }
    // 6b. The second leg of a two-legged tie: who needs what changes how both sides play.
    const tie = tieInfo(an);
    if (tie && tie.leg === 2 && tie.agg) {
      const [ah, aa] = tie.agg, lead = ah > aa ? "home" : aa > ah ? "away" : null, by = Math.abs(ah - aa);
      if (lead) add("info", 0, `2nd leg: ${name[lead]} lead ${Math.max(ah, aa)}–${Math.min(ah, aa)} on aggregate, so ${by >= 2 ? `they go through even losing by ${by - 1}` : "a draw is enough for them"} and ${name[lead === "home" ? "away" : "home"]} must attack${by >= 2 ? ` — they need to win by ${by + 1} to go through in 90 minutes` : ""}. Expect ${name[lead]} to sit deeper; the bookmakers' prices already allow for it.`);
      else add("info", 0, `2nd leg: level on aggregate (${ah}–${aa}) — whoever wins goes through; a draw means extra time.`);
    }
    // 7. Tiredness: days since each side's last game (from their players' match logs).
    const lastGame = (side) => Math.max(0, ...playerRows(an.players[side === "home" ? 0 : 1]).flatMap((p) => p.matches.slice(0, 1).map((x) => x.ts || 0)));
    const kick = an.kickoff ? an.kickoff.getTime() / 1000 : Date.now() / 1000;
    const rest = (side) => { const t = lastGame(side); return t ? (kick - t) / 86400 : null; };
    const favRest = rest(fav), dogRest = rest(dog);
    if (favRest != null && favRest <= 3.5 && (dogRest == null || dogRest >= favRest + 2))
      add("up", 0.5, `${name[fav]} played ${Math.max(1, Math.round(favRest))} day${Math.round(favRest) === 1 ? "" : "s"} ago${dogRest != null ? `; ${name[dog]} have had ${Math.round(dogRest)} days' rest` : ""}.`);
    // (Home advantage isn't a signal: it's already in the odds.)
    // The level: mostly the evidence, plus a little for how live the underdog
    // already is (a 30% underdog adds half a point, a 10% one takes half off).
    const net = signals.reduce((s, x) => s + (x.dir === "up" ? x.weight : x.dir === "down" ? -x.weight : 0), 0);
    const score = net + (probs[dog] - 0.2) * 5;
    const level = score < 0.5 ? 0 : score < 1.5 ? 1 : score < 2.5 ? 2 : 3;
    return { fav, dog, favName: name[fav], dogName: name[dog], dogWin: probs[dog], favFail: 1 - probs[fav], draw: probs.draw,
             marketDog: mk ? mk[dog] : null, open: ref[fav] < 0.42, level, label: UPSET_LEVELS[level], net, signals };
  }

  // Two-legged ties in any competition (European cups, Libertadores, domestic
  // cups, qualifiers): which leg, the aggregate before this game, the first leg's
  // score — and the bookmakers' "To Qualify" (365Scores line type 39, which
  // counts extra time and penalties).
  // Goals each side takes into this game: the first leg's score (0-0 for a one-off tie).
  function preAgg(g, home) {
    if (!(g && g.legNum >= 2)) return [0, 0];
    const r = (g.relatedGames || []).find((x) => x.legNum === 1 && x.statusGroup === 4);
    if (!r) return [0, 0];
    const sc = [Math.trunc(r.homeCompetitor.score) || 0, Math.trunc(r.awayCompetitor.score) || 0];
    return nameSimilarity(r.homeCompetitor.name, home) >= nameSimilarity(r.awayCompetitor.name, home) ? sc : [sc[1], sc[0]];
  }
  // A level tie after 90 minutes goes to extra time and penalties: the better
  // side wins it a bit more often than not (a coin flip pulled towards their 90-minute edge).
  const etShare = (pH, pA) => 0.5 + ((pH / Math.max(pH + pA, 1e-9)) - 0.5) * 0.6;
  function tieInfo(an) {
    const g = an.detail || {}, hc = g.homeCompetitor || {}, ac = g.awayCompetitor || {};
    if (g.legNum === 1) return { leg: 1, stage: g.stageName || null };
    if (!(g.legNum >= 2)) return null;
    const r = (g.relatedGames || []).find((x) => x.legNum === 1 && x.statusGroup === 4);
    const first = r ? { home: r.homeCompetitor.name, away: r.awayCompetitor.name, score: [Math.trunc(r.homeCompetitor.score) || 0, Math.trunc(r.awayCompetitor.score) || 0] } : null;
    // The aggregate before kick-off (365Scores' own, or the first leg's score for each club).
    let agg = hc.aggregatedScore != null && ac.aggregatedScore != null ? [Math.trunc(hc.aggregatedScore), Math.trunc(ac.aggregatedScore)] : null;
    if (first && (!agg || an.inPlay)) agg = nameSimilarity(first.home, an.home) >= nameSimilarity(first.home, an.away) ? first.score : [first.score[1], first.score[0]];
    const q = an.cons["39|"], b = an.quotes.find((x) => x.type === 39 && x.book === PRICE_BOOK);
    return { leg: 2, stage: g.stageName || null, agg, first,
             qualify: q && q.probs["1"] != null && q.probs["2"] != null ? { home: q.probs["1"], away: q.probs["2"] } : null,
             qualifyPrice: b ? { home: b.prices["1"] || null, away: b.prices["2"] || null } : null };
  }
  function matchJSON(an, sim, squads, legs) {
    const M = an.M;
    const grid = [0, 1, 2, 3, 4].map((i) => [0, 1, 2, 3, 4].map((j) => sumCells(M, (a, b) => (i < 4 ? a === i : a >= 4) && (j < 4 ? b === j : b >= 4))));
    const c1x2 = an.cons["1|"];
    const market = c1x2 && ["1", "X", "2"].every((k) => k in c1x2.probs)
      ? { home: c1x2.probs["1"], draw: c1x2.probs.X, away: c1x2.probs["2"], sources: c1x2.books } : null;
    // HAWK's own ratings (goals & xG), before blending with the market.
    const Mm = an.lamModel && an.sameLeague ? scoreMatrix(...an.lamModel) : null;
    const model = Mm ? { home: sumCells(Mm, (i, j) => i > j), draw: sumCells(Mm, (i, j) => i === j), away: sumCells(Mm, (i, j) => i < j) } : null;
    /* THE SAME THREE NUMBERS FOR A CROSS-DIVISION TIE, FOR THE RECORD ONLY.

       sameLeague is right to keep these off the page: Cremonese's Serie B
       attack and defence are measured against a Serie B average, so "15.7%"
       is not a sentence anyone should be shown. But sameLeague does NOT gate
       the two places lamModel is actually USED -- the blend (see lamBlend) and
       the MAX_LOGIT_GAP veto in marketTrust. So on a cup tie between divisions
       HAWK prices with a model, overrules itself with that same model, and
       until now wrote down neither, which made these the only matches where
       the weight question could never be asked afterwards.

       Measured case, Como 0-2 Cremonese (Coppa Italia, 2026-12-02): model
       58.8 / 25.5 / 15.7 against the book's 78.6 / 13.6 / 7.8, vetoed as a
       disagreement, and the 15.7% was on the side that won. One match proves
       nothing -- which is the whole reason to start counting.

       Nothing reads modelXL except grade.mjs. match/index.html reads
       probs.model in an either/or chain and must keep seeing null here. */
    const Mx = an.lamModel && !an.sameLeague ? scoreMatrix(...an.lamModel) : null;
    const modelXL = Mx ? { home: sumCells(Mx, (i, j) => i > j), draw: sumCells(Mx, (i, j) => i === j), away: sumCells(Mx, (i, j) => i < j) } : null;
    const prices = bookPrices(an, legs), opens = bookPrices(an, legs, PRICE_BOOK, "opens");
    const offered = bookTypes(an);
    // Keep Bet365's prices on the legs themselves too: "Value first" builds use them.
    for (const [id, leg] of Object.entries(legs)) {
      leg.bookPrice = prices[id] || null; leg.bookOpen = opens[id] || null;
      // Whether the BOOK runs this market here, independent of the line HAWK
      // asked for. Only the depth tally reads it.
      const bl = bookLine(id);
      leg.bookMarketSeen = !!(bl && offered.has(String(bl[0])));
      leg.agree = marketAgrees(leg);
      // No price, AND the book is measured not to price this market in this
      // league. The leg is real and HAWK's number for it is real; what does not
      // exist is anywhere to back it. Shown, never built on.
      if (!leg.bookPrice && marketAbsent(an.league, leg.market)) leg.offBook = true;
    }
    const legJSON = Object.values(legs).map(({ arr, ...rest }) => rest);
    const value = legJSON.filter((l) => l.bookPrice && l.bookPrice > l.fair * 1.02)
      .map((l) => ({ label: l.label, price: l.bookPrice, p: l.p, edge: l.bookPrice / l.fair - 1 })).sort((a, b) => b.edge - a.edge).slice(0, 5);
    const tableRow = (c) => { const r = an.table[c.id]; return r ? { position: r.position, points: r.points } : null; };
    return {
      id: an.id, league: an.league, home: an.home, away: an.away, homeCrest: crest(an.homeComp), awayCrest: crest(an.awayComp),
      homeColors: kitColors(an.homeComp), awayColors: kitColors(an.awayComp),
      // the club ids, so the page can ask for each side's last games without
      // first re-fetching the fixture to find out who is playing
      homeId: String((an.homeComp || {}).id || ""), awayId: String((an.awayComp || {}).id || ""),
      kickoff: an.kickoff ? an.kickoff.toISOString() : null, started: an.inPlay, finished: !!an.finished, referee: an.referee,
      // the fixture's name when it is a derby, so the card can explain the lifted
      // card lines and grade.mjs can score derby matches as their own block
      derby: an.derby, derbyFactor: an.derbyFactor,
      // guess: 365Scores had no lineup yet, so HAWK picked the XI from the team's last 5 games
      lineups: Object.fromEntries(Object.entries(an.lineups).map(([s, v]) => [s, { ...v, guess: !!(an.lineupGuess || {})[s],
                                                                                   check: (an.lineupCheck || {})[s] || null }])),
      probs: { home: sumCells(M, (i, j) => i > j), draw: sumCells(M, (i, j) => i === j), away: sumCells(M, (i, j) => i < j),
               market, polymarket: an.polymarket, model, modelXL, mix: { market: an.marketW, ignored: !!an.ignored } },
      expected: sim.exp, grid, table: { home: tableRow(an.homeComp), away: tableRow(an.awayComp) }, form: an.form,
      // the halves behind `expected` — see strengthOf. Null for a side whose
      // league HAWK has no profile for, which is every international and most
      // cups, so the page must not assume it is there.
      // who a side leans on, and by how much — see relianceOf
      reliance: { home: relianceOf(playerRows(an.players[0])),
                  away: relianceOf(playerRows(an.players[1])) },
      strength: (() => { const [pH, fH, pA, fA] = an.profiles || [];
        const h = strengthOf(pH, fH), a = strengthOf(pA, fA);
        // NOT `pH === pA`: both profiles are fetched in one Promise.all, so for
        // two clubs in the same league the cache can hand back two objects and
        // identity says "different league" for an ordinary Serie A fixture.
        // Each side appearing in the other's team list is the real test.
        const same = !!(h && a && (pH === pA || (pH.teams[fA] && pA.teams[fH])));
        return h && a ? { home: h, away: a, sameLeague: same } : null; })(),
      legs: legJSON, priceBook: PRICE_BOOK,
      players: Object.fromEntries(Object.entries(squads).map(([side, sq]) => [side, sq.map((p) => ({
        name: p.name, pos: p.pos, status: p.status, photo: p.photo, photo2: p.photo2 || null, start_p: p.start_p, doubtful: p.doubtful, sh90: p.sh90, sot90: p.sot90,
        g90: p.g90, c90: p.c90, x: p.x, sv90: p.sv90, minutes: p.minutes, has_data: p.has_data, recent: p.recent,
        recent_starts: p.recent_starts, field: p.field, num: p.num, short: p.short, teamMins: p.teamMins }))])),
      warnings: an.warnings, value: { book: PRICE_BOOK, legs: value }, sims: sim.n, missing: missingWithMinutes(an),
      /* WHERE THE PLAYER PRICES ON THIS MATCH CAME FROM. an.refFile and
         an.refEvent were both computed and then dropped on the floor: nothing
         published them and nothing read them, so a page showing an estimated
         prop price could not say whether it rested on four bookmakers or on
         nothing at all. That distinction is the whole caveat on a prop leg —
         see hawk-prop-prices-are-estimates. Found 2026-12-01 by audit. */
      refSource: an.refFile || an.refEvent
        ? { ...(an.refFile || {}), ...(an.refEvent ? { event: an.refEvent } : {}),
            ...(an.refCorners ? { corners: an.refCorners } : {}) } : null,
      upset: upsetRadar(an, M, squads, sim.exp), tie: tieInfo(an),
      // see resLeg — the early-payout model, published so it can be graded
      epFit: sim.epFit || null,
    };
  }
  /* TEAM NEWS, WITH THE ONE THING THAT MAKES IT ANALYSIS.

     365Scores names who is injured, suspended or doubtful, with the reason and
     a return date, and it has them three days out with no lineup published --
     Brentford v Arsenal on 2 Dec listed seven Brentford absences while both
     lineups still read "Not published". That list has been reaching the match
     object since it was written and nothing has ever drawn it.

     A list is not a read, though. "Saka is out" and "Saka is out, and he has
     played 390 of the last 450 minutes" are different sentences, and only the
     second one tells you whether it matters. The upset radar has been doing
     this lookup privately for its own one-line verdict (regularsOut, 270
     minutes and up); this hands the same number to anything that wants it.

     THE WINDOW HAS TO BE HIS, NOT THE TEAM'S. The obvious measure is minutes
     in the side's last five games, which is what `regularsOut` in the upset
     radar uses -- and it is wrong for exactly the players this block is about.
     Measured here: Bukayo Saka has 9, 90, 26, 90 and 80 minutes in his last
     five appearances and **zero** in Arsenal's last five, because he has been
     injured for all of them. A man out for three weeks fails a "is he a
     regular" test built on the weeks he was injured, so the test says the one
     absence that matters least matters not at all.

     So: minutes in HIS last five appearances, and how long ago the most recent
     one was. The 270 bar is kept, which is the same 54 minutes a game the
     radar meant, just counted over games he was available for.

     `mins` is null rather than 0 when the player is not in the stats file at
     all -- a man nobody has a record for is not a man who played nowhere, and
     the card has to tell those apart. */
  function missingWithMinutes(an) {
    const out = { home: [], away: [] };
    for (const side of ["home", "away"]) {
      const rows = playerRows(an.players[side === "home" ? 0 : 1]) || [];
      const names = rows.map((p) => p.name);
      // what walks out of the side with him. Computed here because this is
      // where the 365Scores injury name is already resolved against the
      // stats file's spelling — doing it again on the page would be a second
      // matcher to keep in step with this one.
      const rel = relianceOf(rows);
      out[side] = ((an.missing || {})[side] || []).map((m) => {
        const hit = names.length ? bestMatch(m.name, names, 0.6) : null;
        const p = hit ? rows.find((r) => r.name === hit) : null;
        const last5 = p ? (p.matches || []).slice(0, 5) : null;
        const mins = last5 && last5.length ? last5.reduce((s, x) => s + (x.minutes || 0), 0) : null;
        return { ...m, mins, apps: last5 ? last5.length : null,
                 lastTs: last5 && last5.length ? last5[0].ts || null : null,
                 regular: mins == null ? null : mins >= 270,
                 share: (hit && rel && rel.share[hit]) || null };
      });
    }
    return out;
  }

  function entryFor(id) {
    const e = matches.get(String(id));
    if (!e) throw new Error("match not loaded — open it again");
    keep(String(id), e);
    return e;
  }
  function build(body) {
    const e = entryFor(body.id);
    body = withPriced(e, body);
    return autoBuild(e.legs, +body.target || 3, body.style, +body.maxLegs || 10, body.locked || [], new Set(body.banned || []),
                     body.favourite !== false, body.focus || "Mix", !!body.extras, body.picks === "value" ? "value" : "likely", new Set(body.known || []),
                     +body.minLeg || 0);
  }
  /* `why` is autoBuild's -- a re-price has chosen nothing and invents none.
     The caller sends back the reasons from the ticket it is re-pricing, and
     only for the legs they are still true of: a selection reason is a claim
     about the state of the ticket at the moment that leg was picked, so it
     stops being true the moment a leg before it changes. match/index.html
     works that out (abCarryWhy); here an id with no entry simply gets none,
     which is what a hand-built slip has always sent. */
  const evaluateBody = (body) => evaluate(entryFor(body.id).legs, body.legs || [], body.why || null);
  const buildBodyPriced = (body) => { const e = entryFor(body.id); return withPriced(e, body); };
  // "Build again": up to `count` different tickets for the same settings. The
  // first is the normal build; the others come from building again with one
  // of its legs (or all of them) left out, and so on, keeping only tickets
  // that still reach the target. They're picked to differ from each other as
  // much as possible, best first (fewest legs = least bookmaker margin).
  // What a ticket is worth at Bet365: its chance × the price HAWK expects Bet365
  // to show. 1.02+ is "✅ worth it", 0.95+ a "🤏 fair price" (small cut), lower is underpaid.
  // A leg HAWK rates far likelier than the bookies' price says only counts as up to
  // 12% over the price's chance, so "worth it" never rests on HAWK out-guessing the market alone.
  // (evaluate() stores it as `check`.)
  const worthOf = (t) => { const x = t.b365 || t.price || null; return x && t.p ? t.p * x * (t.check || 1) : 0; };
  /* A CLAIM ABOVE FAIR EARNS NOTHING. graded.json tickets.byWorth, read
     16 Dec 2026: on 1,099 tickets HAWK called "worth it" it expected 312 wins
     and got 215, returning 0.78 per euro against 0.80 "about fair" and 0.73
     "poor value". So ranking stops at fair, and above it the likelier ticket
     wins. */
  const rankWorth = (t) => Math.min(1, worthOf(t));
  // Tickets for one match, the ones worth betting at Bet365 first. HAWK tries the
  // likeliest legs AND the best-value legs, in your style and the two next to it,
  // then swaps out each leg in turn — many different tickets — and ranks them:
  // worth it at Bet365 first (most value, then likeliest), then the nearest misses.
  // Tickets far from your target price are left out.
  function searchOptions(e, params, count = 5, depth = 2) {
    const target = +params.target || 3, locked = params.locked || [], known = new Set(params.known || []);
    const base = new Set(params.banned || []), key = (t) => t.legs.map((l) => l.id).sort().join("|");
    const styles = [...new Set([STYLES[params.style] ? params.style : "Balanced", "Balanced", params.style === "Punchy" ? "Balanced" : "Banker"])];
    const at = (t) => t.b365 || t.price || t.fair;
    const near = (t) => t.legs.length && at(t) >= target * 0.9 && at(t) <= target * 1.6;
    const free = (t) => t.legs.map((l) => l.id).filter((id) => !locked.includes(id) && e.legs[id].group !== "result");
    const found = new Map();
    /* THE SHAPE IS A SEARCH DIMENSION TOO. This varied style and criterion and
       never the leg cap -- the one thing that actually drives what a ticket
       costs. Measured 2026-11-29: 8.0% / 13.4% / 17.1% of stake on two, three
       and four legs across the 435 struck builders in the bet log, and
       0.84 / 0.74 / 0.67 / 0.60 back per euro on two, three, four and five
       across the board's 13,101 graded tickets.

       A tighter cap does not truncate the build, it changes it: `feasible`
       inside autoBuild tests `chosen.length + 1 + need <= maxLegs`, so the
       ceiling decides which candidates look reachable at all, and the ticket
       comes back made of different legs rather than the same ones cut short.

       Only caps at or BELOW yours. "Most legs" is your ceiling and this may
       come in under it, never over it. Varied on the opening build of each
       style and criterion, not on the ban-expansions below -- those exist for
       variety and varying both would quadruple the work to buy very little.
       Identical leg-sets dedupe on `key`, so a cap that changes nothing costs
       one build and adds no option. */
    const cap = Math.max(2, +params.maxLegs || 10);
    const caps = [...new Set([2, 3, 4].filter((n) => n < cap))];
    const run = (style, picks, banned, legCap = cap) => {
      const t = autoBuild(e.legs, target, style, legCap, locked, banned, params.favourite !== false, params.focus || "Mix", !!params.extras, picks, known, +params.minLeg || 0);
      if (t.legs.length && !found.has(key(t))) found.set(key(t), t);
      return t;
    };
    for (const style of styles) for (const picks of ["value", "likely"]) {
      const first = run(style, picks, base);
      for (const legCap of caps) run(style, picks, base, legCap);
      if (depth < 1 || !first.legs.length) continue;
      for (const id of free(first)) {
        const t = run(style, picks, new Set([...base, id]));
        if (depth >= 2) for (const id2 of free(t).filter((x) => x !== id).slice(0, 2)) run(style, picks, new Set([...base, id, id2]));
      }
    }
    let pool = [...found.values()];
    if (!pool.length) return [run(styles[0], params.picks === "value" ? "value" : "likely", base)];
    // Honour the focus in the LIST, not just in each search. A build that gave up
    // early comes back short — one leg, sometimes none of what you asked for — and
    // the scorer below liked those best, because a single leg carries almost no
    // bookmaker margin. So "Player props" led with a lone match leg. A builder needs
    // two legs to be a builder, and under Players at least one of them is a player.
    const nPlayers = (t) => t.legs.filter((l) => playerKey(e.legs[l.id] || l)).length;
    const wanted = pool.filter((t) => t.legs.length >= 2
      && (params.focus !== "Players" || nPlayers(t) > 0)
      && (params.focus !== "Match" || nPlayers(t) === 0));
    if (wanted.length) pool = wanted;
    const close = pool.filter(near);
    if (close.length) pool = close;
    /* Score: value at Bet365 counts most, then the chance to land, then few
       guessed prices -- and last, whether it did what you asked.

       That last term used to be `0.15 * |log(at/target)|`, which punished
       BEATING the target exactly as hard as missing it. That was reasonable
       while `target` was compared against HAWK's fair odds, where coming in
       long meant the estimate had drifted. It is not reasonable now the
       comparison is Bet365's own price: a ticket that pays more than you asked
       for is simply a better one, and only the shortfall is a fault.

       A flat penalty rather than a slope, so it stays a stated precedence
       instead of a tuned constant pretending to be a measurement -- the same
       shape as the `10` above it. Five sits above the ~3 the rest of the terms
       span, so anything reaching your price outranks anything that does not,
       while a genuinely value-positive ticket that fell a little short can
       still beat a fair-priced one that got there. */
    const score = (t) => { const w = rankWorth(t);
      return (w >= 1.02 ? 10 : 0) + w * 3 + (t.p || 0) - 0.08 * (t.guessed || 0)
             - (at(t) >= target - 0.005 ? 0 : 5); };
    pool.sort((x, y) => score(y) - score(x));
    // Three passes, each looser than the last. The backfill used to have no
    // diversity rule at all, which did not show while only five were asked for —
    // but once you can ask for twelve it filled the list with near-copies: five
    // builders differing by a single leg, two of them offering opposite sides of
    // the same cards line as alternatives. Loosen the rule, don't drop it, and
    // only take a near-copy once nothing better is left.
    const shared = (t, c) => t.legs.filter((l) => c.legs.some((x) => x.id === l.id)).length;
    const chosen = [];
    const sweep = (limit, floor = AGREE_FLOOR) => {
      for (const t of pool) {
        if (chosen.length >= count) break;
        if (chosen.includes(t)) continue;
        if (limit != null && chosen.some((c) => shared(t, c) >= limit)) continue;
        if (floor > 0 && chosen.some((c) => argues(t, c, e.legs, floor))) continue;
        chosen.push(t);
      }
    };
    sweep(Math.max(2, (pool[0].legs.length || 2) - 1));   // differ by two or more legs
    sweep(Math.max(2, (pool[0].legs.length || 2) - 1) + 1);   // differ by at least one
    sweep(null);                                           // rather than return fewer than asked
    // Returning four options that agree with each other beats six that don't, so the
    // no-arguing rule outlives the diversity one.
    //
    // But it must not leave you with ONE. Measured over the same 14 matches the
    // floor was set on, the strict rule alone took Westerlo v Charleroi from
    // four options to one — and at one the row hides itself, so a rule meant to
    // make the choice honest removed the choice. So when fewer than two
    // survive, the floor is loosened rather than dropped: a mildly opposed
    // pair is allowed back, an impossible one (Under 3.5 against Both Teams to
    // Score, ratio 0.00) never is. Only an otherwise empty list drops it
    // altogether, which is the old behaviour and still better than nothing.
    if (chosen.length < 2) sweep(null, 0.3);
    if (!chosen.length) sweep(null, 0);
    return chosen.map((t) => ({ ...t, worth: +worthOf(t).toFixed(3) }));
  }
  // 🎯 Auto: no target odds to pick. HAWK tries a few targets (about 2, 2.75 and
  // 3.75) with up to your max legs, keeps only builders that land at least 1 time in 4,
  // and puts the ones worth it at Bet365 first (then fair price, then the rest),
  // best value and likeliest first within each.
  const AUTO_TARGETS = [2, 2.75, 3.75], AUTO_MIN_P = 0.25;
  // "At least 2.00": Bet365 pays about a tenth less per leg than the fair price,
  // so HAWK aims a bit above what you asked for and keeps only the builds whose
  // expected Bet365 price really clears it — likeliest first.
  // Aiming well above your "at least" costs chance for payout you didn't ask
  // for: at 2.00+ it was only ever trying 2.30, 2.90 and 3.80, so the likeliest
  // ticket that just clears 2.00 was never built. It aims just over the line
  // first now, and keeps the higher aims for the other options.
  const minTargets = (min) => [min * 1.04, min * 1.15, min * 1.45, min * 1.9];
  // How far below your "at least" a build may look on HAWK's guess and still be
  // shown: measured on 44 checked builds, Bet365 came in above HAWK's estimate
  // on 13 of them, by as much as a third. A likelier ticket that clears 2.00
  // only once the real price is seen is worth more than one that never clears.
  // 0.88, not 0.72: a build HAWK guesses at 1.76 can still pay 2.00 at Bet365,
  // and a third of them beat the guess by about that much. Any looser and
  // "at least 2.00" starts handing back tickets guessing 1.45, which is the
  // filter lying in the other direction.
  const B365_GUESS_LOW = 0.88;
  // The "lands 1 in 4" floor is for when HAWK picks the odds itself. Once you
  // ask for a price, it would just rule everything out (nothing paying 8.00
  // lands 1 in 4), so it's dropped — HAWK shows the likeliest build that pays
  // what you asked for, with its real chance, and the verdict says the rest.
  const minChance = (min) => (min ? 0 : AUTO_MIN_P);
  function autoOptions(e, params, count = 5, depth = 0) {
    const found = new Map(), maxLegs = +params.maxLegs || 6;
    const min = +params.minOdds || 0;   // "at least these odds"
    const onlyWorth = !!params.onlyWorth;   // and only ones HAWK would back
    const exact = Math.min(12, Math.max(0, +params.exactLegs || 0));
    for (const target of (exact ? [999] : min ? minTargets(min) : AUTO_TARGETS))
      for (const t of searchOptions(e, { ...params, target, maxLegs: exact || maxLegs }, count, depth)) {
        const k = t.legs.map((l) => l.id).sort().join("|");
        if (!t.legs.length || !(t.p >= (exact ? 0 : minChance(min))) || found.has(k)) continue;
        if (exact && t.legs.length !== exact) continue;      // not the number of legs you asked for
        if (!exact && t.legs.length < 2) continue;           // it's a builder: a single isn't one
        if (min && !((t.b365 || t.fair) >= min * B365_GUESS_LOW)) continue;   // below the odds you asked for, allowing for the guess being out
        if (onlyWorth && worthOf(t) < 1.02) continue;          // not one HAWK would back
        found.set(k, { ...t, autoTarget: target });
      }
    const tier = (t) => { const w = rankWorth(t); return w >= 1.02 ? 2 : w >= 0.95 ? 1 : 0; };
    // Option 1 is the one you'd actually want: of the builders that Bet365 pays
    // for, the likeliest. Ranking on chance alone used to hand you a ticket that
    // underpaid just because it landed one point more often.
    const ranked = [...found.values()].sort((a, b) => tier(b) - tier(a) || (min ? b.p - a.p
      : (rankWorth(b) + 0.5 * b.p) - (rankWorth(a) + 0.5 * a.p)));

    /* …and then the no-arguing rule, which this path never had.
       The note on argues() says there are TWO selection paths and that fixing
       one while the other contradicted is how it survived the first time.
       There are THREE: searchOptions, autoTop, and this. Only the first two
       were guarded, so 🎯 Auto went on offering pairs like "Under 3.5 Goals"
       and "Over 2.5 Goals" as alternatives — both landing only on exactly
       three. Sassuolo v Lazio, 25 Oct, is what the deploy's safety test caught.

       Same discipline as searchOptions: an awkward pair beats an empty list,
       so the rule is dropped rather than return nothing. */
    const chosen = [];
    for (const t of ranked) {
      if (chosen.length >= count) break;
      if (chosen.some((c) => argues(t, c, e.legs))) continue;
      chosen.push(t);
    }
    return chosen.length ? chosen : ranked.slice(0, count);
  }
  // "Only legs Bet365 prices": leave out every leg whose price HAWK has to guess
  // (player props — no free feed has Bet365's). What's left are legs 365Scores
  // carries Bet365's own price for, so HAWK's expected builder price is built
  // from real numbers and lands far closer to what you'll see on Bet365.
  // What this option is really for is keeping PLAYER PROPS out, because Bet365
  // marks those up about 27% a leg (measured blind, 20 Sep). It is not for
  // keeping out every leg our feed lacks a price for: 365Scores doesn't carry
  // some corners and cards lines that Bet365 prices perfectly normally, and
  // excluding those threw away good match markets — including the Under 9.5
  // Corners leg at 1.49 that made the first green bet in the record.
  // So: props go, match markets stay even when HAWK has to estimate the leg.
  const unpricedIds = (e, typed) => Object.values(e.legs)
    .filter((l) => isProp(l) && !(l.bookPrice > 1) && !typed.has(l.id)).map((l) => l.id);
  /* NOT THE SAME TICKET AGAIN. `body.rest` names markets the page wants left
     out this time because recent tickets were full of them; `restFamily` is
     what counts as one market. Pins are never touched. */
  const restFamily = (market) => (/corner/i.test(market || "") ? "Corners" : /save/i.test(market || "") ? "Keeper saves"
    : /result|double chance|handicap/i.test(market || "") ? "Result" : String(market || ""));
  /* AND AMONG LEGS OF ABOUT THE SAME CHANCE, THE ONE YOU HAVE HAD LESS.
     `body.used` counts how many recent tickets carried each market; each one
     takes 8% off that market's score, enough to reorder near-equals and not
     enough to lift a clearly worse leg. */
  let recentUse = {};
  const withPriced = (e, body) => {
    recentUse = body.used || {};
    const rest = new Set(body.rest || []);
    const out = [...(rest.size ? Object.values(e.legs).filter((l) => rest.has(restFamily(l.market))).map((l) => l.id) : []),
                 ...(body.priced ? unpricedIds(e, new Set(body.typed || [])) : [])];
    return out.length ? { ...body, banned: [...(body.banned || []), ...out] } : body;
  };
  // The scan's cheap version of 🎯 Auto: one build per target in your own style,
  // best of the three (worth it at Bet365 first, then the likeliest). Scanning
  // dozens of matches can't afford the builder's full search.
  // It builds one per target anyway and used to throw all but the best away.
  // Those are the other options for the match — a different price, a different
  // shape — so they're kept and ranked instead.
  function autoTop(e, params, count = 1) {
    const maxLegs = +params.maxLegs || 6, banned = new Set(params.banned || []), known = new Set(params.known || []);
    const min = +params.minOdds || 0;   // "at least these odds": a bigger payout, still the likeliest that pays it
    const onlyWorth = !!params.onlyWorth;
    const exact = Math.min(12, Math.max(0, +params.exactLegs || 0));
    const found = new Map();
    // Worth-it hunting needs more than three tries: the ticket that clears the
    // cut is usually two legs, not the one that happens to hit a round target.
    let targets = exact ? [999]   // no price to aim at: stack until there are `exact` legs
                : onlyWorth ? [1.6, 2, 2.5, 3, 3.75, 5].filter((t) => !min || t >= min).concat(min ? minTargets(min) : [])
                : (min ? minTargets(min) : AUTO_TARGETS);
    // Asked for more than one? Look at more prices and build the other way round
    // as well (likeliest legs / legs with value) — otherwise every try comes
    // back with the same ticket and there's nothing to choose between.
    const base = params.picks === "value" ? "value" : "likely";
    const modes = count > 1 ? [base, base === "value" ? "likely" : "value"] : [base];
    if (count > 1 && !exact) targets = [...new Set([...targets, ...targets.map((t) => +(t * 1.7).toFixed(2))])];
    for (const target of targets) for (const picks of modes) {
      const t = autoBuild(e.legs, target, params.style, exact || maxLegs, params.locked || [], banned,
                          params.favourite !== false, params.focus || "Mix", !!params.extras, picks, known);
      if (!t.legs.length || !(t.p >= (exact ? 0 : minChance(min)))) continue;
      if (exact && t.legs.length !== exact) continue;      // not the number of legs you asked for
      if (!exact && t.legs.length < 2) continue;           // it's a builder: a single isn't one
      // "At least 2.00" is about the price Bet365 ends up showing, and HAWK's
      // guess at that is its weakest number — out by up to a third either way.
      // Throwing a build out on the guess hides the likeliest tickets that do
      // clear once checked, so the gate is widened by the size of the error and
      // the card asks you to check the real price.
      // Asking for a number of legs used to throw your odds floor away, so
      // "exactly 2 legs, at least 2.00" handed back 2-leg tickets paying 1.16.
      // Both are your terms: they both apply.
      if (min && !((t.b365 || t.fair) >= min * B365_GUESS_LOW)) continue;
      const w = worthOf(t);
      if (onlyWorth && w < 1.02) continue;   // not one HAWK would back: don't offer it
      const k = t.legs.map((l) => l.id).sort().join("|");
      if (found.has(k)) continue;            // the same ticket from another target
      found.set(k, { ...t, worth: +w.toFixed(3), autoTarget: target,
                     rank: min && !onlyWorth ? [0, t.p] : [rankWorth(t) >= 0.95 ? 1 : 0, rankWorth(t) + 0.5 * t.p] });
    }
    const pool = [...found.values()].sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1]);
    const chosen = [];
    for (const t of pool) {
      if (chosen.length >= count) break;
      // One ticket sitting inside another isn't a second option — but sharing
      // the result leg and going a different way after it is.
      if (chosen.some((c) => t.legs.filter((l) => c.legs.some((x) => x.id === l.id)).length
                             >= Math.max(2, Math.min(t.legs.length, c.legs.length)))) continue;
      if (chosen.some((c) => argues(t, c, e.legs))) continue;   // see argues(): Auto contradicted too
      chosen.push(t);
    }
    return chosen.map(({ rank, ...t }) => t);
  }
  const autoBest = (e, params) => autoTop(e, params, 1)[0] || null;
  // How many builders Build hands you. The search itself is unchanged — it already
  // explores far more tickets than it shows — so asking for more only returns more
  // of what it found, at no extra simulation. Capped at a dozen because past that
  // they stop being distinguishable from one another.
  const OPTIONS_MIN = 3, OPTIONS_MAX = 12;
  function buildOptions(body, count = 5) {
    const n = Math.max(OPTIONS_MIN, Math.min(OPTIONS_MAX, +body.options || count));
    if (body.auto) { const e0 = entryFor(body.id); return { options: autoOptions(e0, withPriced(e0, body), n, 0) }; }
    const e = entryFor(body.id);
    return { options: searchOptions(e, withPriced(e, body), n, 2) };
  }

  // Head to head: the last 5 finished meetings of the two clubs (any
  // competition), each with its corners, cards and shots on target. Past
  // games don't change, so their stats are cached for a day.
  async function h2h(id) {
    const d = await s365("games/h2h", { gameId: id }, 30 * 60 * 1000);
    const g = d && d.game;
    if (!g || !g.homeCompetitor) throw new Error("365Scores didn't return the head to head");
    const past = (g.h2hGames || []).filter((x) => x.statusGroup === 4 && String(x.id) !== String(id)
      && x.homeCompetitor.score >= 0 && x.awayCompetitor.score >= 0 && !/postpon|cancel|abandon/i.test(x.statusText || "")).slice(0, 5);
    const games = await Promise.all(past.map(async (x) => {
      const st = await s365("game/stats", { games: x.id }, 24 * 3600 * 1000);
      const one = (name, cid) => { const s = ((st && st.statistics) || []).find((v) => v.name === name && v.competitorId === cid); return s ? parseFloat(s.value) || 0 : null; };
      const pair = (name) => { const a = one(name, x.homeCompetitor.id), b = one(name, x.awayCompetitor.id); return a == null && b == null ? null : [a || 0, b || 0]; };
      const yellow = pair("Yellow Cards"), red = pair("Red Cards") || [0, 0];
      return { id: String(x.id), date: x.startTime, comp: x.competitionDisplayName || "", home: x.homeCompetitor.name, away: x.awayCompetitor.name,
               // true when today's home side was at home in that meeting
               sameVenue: x.homeCompetitor.id === g.homeCompetitor.id,
               score: [Math.trunc(x.homeCompetitor.score), Math.trunc(x.awayCompetitor.score)],
               // Booking points, the way a card market settles: yellow 1, red 2.
               corners: pair("Corners"), cards: yellow ? [yellow[0] + 2 * red[0], yellow[1] + 2 * red[1]] : null, sot: pair("Shots On Target") };
    }));
    return { home: g.homeCompetitor.name, away: g.awayCompetitor.name, games };
  }

  // The last games one side has played, with the same per-match stats the head to
  // head shows. `games/results` is a request HAWK already makes — recentForm reads
  // it for the W/D/L letters and discards everything else, though the opponent, the
  // score, the date and the competition are all sitting in the same response.
  // Stats come from the endpoint h2h uses: one call a match, cached for a day,
  // because a finished match's corners never change.
  //
  // Friendlies are dropped for the same reason recentForm drops them — a pre-season
  // run-out is not form — and so are ties with no score, which are usually a fixture
  // 365Scores has listed but not settled.
  async function recentGames(competitorId, want = 5) {
    const d = await s365("games/results", { competitors: competitorId }, 30 * 60 * 1000);
    if (!d) throw new Error("365Scores didn't return recent results");
    const past = (d.games || [])
      .filter((g) => g.statusGroup === 4 && g.homeCompetitor && g.awayCompetitor
        && !/postpon|cancel|abandon/i.test(g.statusText || "")
        && !/friendl/i.test(g.competitionDisplayName || "")
        && Math.trunc(g.homeCompetitor.score) >= 0 && Math.trunc(g.awayCompetitor.score) >= 0)
      .sort((a, b) => (b.startTime || "").localeCompare(a.startTime || ""))
      .slice(0, want);
    return Promise.all(past.map(async (x) => {
      const st = await s365("game/stats", { games: x.id }, 24 * 3600 * 1000);
      const one = (name, cid) => { const s = ((st && st.statistics) || []).find((v) => v.name === name && v.competitorId === cid); return s ? parseFloat(s.value) || 0 : null; };
      const pair = (name) => { const a = one(name, x.homeCompetitor.id), b = one(name, x.awayCompetitor.id); return a == null && b == null ? null : [a || 0, b || 0]; };
      const yellow = pair("Yellow Cards"), red = pair("Red Cards") || [0, 0];
      const atHome = String(x.homeCompetitor.id) === String(competitorId);
      const me = atHome ? 0 : 1;
      return { id: String(x.id), date: x.startTime, comp: x.competitionDisplayName || "",
               atHome, opp: (atHome ? x.awayCompetitor : x.homeCompetitor).name,
               score: [Math.trunc(x.homeCompetitor.score), Math.trunc(x.awayCompetitor.score)],
               // from this club's point of view, so the UI never has to flip them
               mine: Math.trunc((atHome ? x.homeCompetitor : x.awayCompetitor).score),
               theirs: Math.trunc((atHome ? x.awayCompetitor : x.homeCompetitor).score),
               corners: pair("Corners"),
               // booking points the way a card market settles: yellow 1, red 2
               cards: yellow ? [yellow[0] + 2 * red[0], yellow[1] + 2 * red[1]] : null,
               sot: pair("Shots On Target"), me };
    }));
  }

  async function lineups(id) {
    const d = await s365("game", { gameId: id });
    const g = (d && d.game) || {};
    const st = { home: ((g.homeCompetitor || {}).lineups || {}).status, away: ((g.awayCompetitor || {}).lineups || {}).status };
    let confirmed = st.home === "Confirmed" && st.away === "Confirmed", source = confirmed ? "365Scores" : null;
    // Not confirmed on 365Scores yet? ESPN may already have the official XIs.
    if (!confirmed && g.startTime && Date.parse(g.startTime) - Date.now() < 3 * 3600e3 && g.homeCompetitor && LEAGUE_OF[g.competitionId]) {
      const e = await espnLineups(LEAGUE_OF[g.competitionId], g.homeCompetitor.name, g.awayCompetitor.name, new Date(g.startTime)).catch(() => null);
      if (e && e.confirmed) { confirmed = true; source = "ESPN"; }
    }
    // Still nothing, and it is Malta? Then ask the federation, which is the ONLY
    // source that has it: 365Scores carries about one Maltese game in five and
    // ESPN dropped Malta after 2024/25, so neither branch above can ever fire
    // there. match() has fetched the MFA since 12 Nov and this did not, so the
    // two disagreed about the same fixture: the match page showed all eleven
    // from the federation while the Scores page's XI mark sat dim, captioned
    // "Lineups not out yet". Measured 21 Nov 13:25 UTC, 35 minutes before
    // Valletta v Floriana -- lineups() returned confirmed:false and xi 0+0
    // against the MFA's 11+11, and the row sat with the five unconfirmed ones.
    let mfaXi = null;
    if (!confirmed && g.startTime && g.homeCompetitor && g.awayCompetitor
        && MFA_COMPETITIONS[LEAGUE_OF[g.competitionId]]) {
      const ko = new Date(g.startTime), now = Date.now();
      // Same window match() uses: from four hours before kick-off to three
      // after, because an in-play page wants the real eleven too.
      if (ko.getTime() - now < 4 * 3600e3 && now - ko.getTime() < 3 * 3600e3) {
        const mm = await mfaLineups(LEAGUE_OF[g.competitionId], g.homeCompetitor.id, g.awayCompetitor.id, ko).catch(() => null);
        if (mm) {
          confirmed = true; source = "Malta FA";
          st.home = st.away = "Confirmed";    // keep the object coherent with `confirmed`
          mfaXi = { home: (mm.home || []).filter((p) => p.start).map((p) => p.name),
                    away: (mm.away || []).filter((p) => p.start).map((p) => p.name) };
        }
      }
    }
    // The starting names as well as the status. Comparing a confirmed XI against
    // the players already on your slip costs nothing — no simulation, no second
    // request — so the page can say WHICH leg just died the instant the lineups
    // land, instead of only that something may have changed. The lineup lists
    // ids; game.members carries the names for them.
    const names = {};
    for (const mm of (g.members || [])) {
      if (mm.athleteId != null) names[mm.athleteId] = mm.name;
      if (mm.id != null) names[mm.id] = mm.name;
    }
    const xi = {};
    for (const [side, key] of [["home", "homeCompetitor"], ["away", "awayCompetitor"]])
      xi[side] = ((((g[key] || {}).lineups || {}).members) || [])
        .filter((p) => String(p.statusText) === "Starting")
        .map((p) => names[p.id] || names[p.athleteId] || "")
        .filter(Boolean);
    // The federation's names when they are the ones that confirmed it. Without
    // this the caller is told "confirmed" and handed an empty XI, so the alert
    // that says WHICH leg just died has nothing to compare a slip against.
    if (mfaXi) { xi.home = mfaXi.home; xi.away = mfaXi.away; }
    // The kick-off goes back with it. 365Scores reports lineups as a STATUS and
    // never says when they were confirmed, so nothing downstream can honestly
    // print "confirmed 20 minutes ago" — it only knows when it looked. What it
    // can say is how long is left to do something about them, which is the
    // thing you actually want from a lineup alert anyway.
    return { ...st, confirmed, source, xi, kickoff: g.startTime || null,
             started: !!(g.startTime && new Date(g.startTime) < new Date()) };
  }

  // Background jobs over every fixture in a time window, two matches at a
  // time: the "Best builders" scan and the Value finder.
  function newJob() { return { running: false, stop: false, total: 0, done: 0, errors: 0, results: [], params: null }; }
  const jobStatus = (job) => ({ ...job, results: job.results.slice() });
  function windowParams(body) {
    return { leagues: (body.leagues || []).filter((l) => LEAGUES.includes(l)), hours: Math.min(Math.max(+body.hours || 24, 1), 168) };
  }
  async function runFixtureJob(job, perMatch) {
    scanSims = true;   // lighter simulations while a scan is running
    const now = Date.now(), horizon = now + job.params.hours * 3600 * 1000, todo = [];
    for (const league of job.params.leagues) {
      let list = [];
      try { list = await fixtures(league); } catch { job.errors++; }
      for (const f of list) { const ko = f.kickoff ? new Date(f.kickoff).getTime() : 0; if (ko > now && ko <= horizon) todo.push([league, f]); }
    }
    todo.sort((a, b) => (a[1].kickoff || "").localeCompare(b[1].kickoff || ""));
    job.total = todo.length;
    let next = 0;
    const worker = async () => {
      while (next < todo.length && !job.stop) {
        const [league, f] = todo[next++], id = String(f.id);
        try { const json = await match(league, id); perMatch(league, f, json, matches.get(id)); }
        catch (err) { console.warn("[hawk] skipped", f.home, "v", f.away, err.message); job.errors++; }
        // Don't keep scanned matches around (memory), only ones you opened.
        matches.delete(id);   // scan-quality simulations are never kept
        job.done++;
        await sleep(0);   // hand the screen back between matches
      }
    };
    await Promise.all([worker(), worker()]);
    scanSims = false;
    job.running = false;
  }
  const fixtureInfo = (league, f, json) => ({ league, id: String(f.id), home: f.home, away: f.away, homeCrest: f.homeCrest,
    awayCrest: f.awayCrest, kickoff: f.kickoff, confirmed: json.lineups.home.status === "Confirmed" && json.lineups.away.status === "Confirmed" });

  const scan = newJob();
  function startScan(body) {
    if (scan.running) return jobStatus(scan);
    const params = { ...windowParams(body), target: Math.min(Math.max(+body.target || 3, 1.2), 50),
                     style: STYLES[body.style] ? body.style : "Balanced", focus: FOCUS[body.focus] ? body.focus : "Mix",
                     maxLegs: Math.min(Math.max(+body.maxLegs || 10, 2), 12), extras: !!body.extras, picks: body.picks === "value" ? "value" : "likely", auto: !!body.auto, priced: !!body.priced,
                     minOdds: Math.min(Math.max(+body.minOdds || 0, 0), 20), onlyWorth: !!body.onlyWorth, exactLegs: +body.exactLegs || 0, typed: body.typed || [],
                     options: Math.min(4, Math.max(1, +body.options || 1)) };
    Object.assign(scan, newJob(), { running: true, params });
    runFixtureJob(scan, (league, f, json, e) => {
      // The best ticket for this match (worth betting at Bet365 first), from a quicker search than the builder's.
      const p2 = withPriced(e, { ...params, favourite: true, known: params.known || [] });
      // More than one when you've asked for options: the same match, built a
      // different way, so there's something to choose between.
      const list = params.auto ? autoTop(e, p2, params.options) : searchOptions(e, p2, params.options, 1);
      const t = list[0];
      if (!t) return;   // 🎯 Auto: nothing here lands 1 in 4 or better
      // How much the legs move together — the one quantity a 12,000-match
      // simulation can read better than a bookmaker's parametric rule, and so
      // the only place a builder could be mispriced in your favour.
      const agreeOf = (x) => { const pp = x.legs.reduce((a, r) => a * (e.legs[r.id] || { p: 1 }).p, 1);
                               return pp > 0 ? +(x.p / pp).toFixed(3) : null; };
      scan.results.push({ ...fixtureInfo(league, f, json), p: t.p, fair: t.fair, b365: t.b365 || null, b365raw: t.b365raw || null, check: t.check || 1, worth: +worthOf(t).toFixed(3), guessed: t.guessed || 0,
        agree: agreeOf(t),
        legs: t.legs.map((r) => legSummary(e, json, r.id)),
        alts: list.slice(1).map((x) => ({ p: x.p, fair: x.fair, b365: x.b365 || null, b365raw: x.b365raw || null, check: x.check || 1,
                                          worth: +worthOf(x).toFixed(3), guessed: x.guessed || 0, agree: agreeOf(x),
                                          legs: x.legs.map((r) => legSummary(e, json, r.id)) })),
        value: json.value.legs.slice(0, 4).map((v) => ({ label: v.label, price: v.price, edge: v.edge })),
        // Single bets at Bet365's own price that beat HAWK's chance — no builder
        // cut, nothing to guess. Only ones that land often enough to be real.
        // One pick per match, whatever the match: the result / double chance /
        // handicap leg at Bet365's own price that's worth the most (even when
        // that's still under fair — the card says so).
        pick: (() => {
          const rows = json.legs.filter((l) => l.bookPrice > 1.01 && l.p >= pickFloor(l) && /Full Time Result|Double Chance|Handicap|Draw No Bet/.test(l.market))
            .map((l) => ({ id: l.id, label: l.label, market: l.market, price: l.bookPrice, p: l.p, edge: l.bookPrice * l.p - 1 }))
            .sort((a, b) => b.edge - a.edge);
          return rows[0] || null;
        })(),
        singles: json.legs.filter((l) => l.bookPrice > 1.01 && l.p >= Math.min(0.25, pickFloor(l)) && l.bookPrice * l.p >= 1.02)
          .map((l) => ({ id: l.id, label: l.label, market: l.market, price: l.bookPrice, p: l.p, edge: l.bookPrice * l.p - 1 }))
          .sort((a, b) => b.edge - a.edge).slice(0, 6) });
    });
    return jobStatus(scan);
  }
  // The draw never appeared on a pick card, and not because it was weighed and
  // beaten: a draw is 22-30% and every floor sat above it. The acca floors are
  // right to — STYLES bottoms out at 0.35 in Punchy, and a 25% leg really does
  // wreck a builder's chance — but a single bet at Bet365's own price is a
  // different question, and the draw is the one result market where HAWK's number
  // sits ABOVE the bookmakers' (23.27% against 22.82% over the graded record,
  // t = 5.75). Dropping the floor for everything would mostly let in other long
  // shots, whose edge is the noisiest figure on the page, so the draw alone gets
  // the lower bar — the market the evidence is actually about.
  const DRAW_PICK_P = 0.18;
  const pickFloor = (l) => (l.id === "res:draw" ? DRAW_PICK_P : 0.3);
  // What an acca needs to remember about one leg once the match isn't loaded.
  function legSummary(e, json, id) {
    const l = e.legs[id], j = json.legs.find((x) => x.id === id) || {};
    return { id, label: l.label, market: l.market, kind: l.kind, p: l.p, pRaw: l.pRaw, fair: l.fair, bookPrice: j.bookPrice || null,
             player: l.player || null, side: l.side || null,
             // for the acca cards: face, form, Unibet's price, Bet365's wording, Early Payout
             photo: l.photo || null, refPrice: l.refPrice || null, b365: l.b365 || null, ep: !!l.ep, pNoEp: l.pNoEp ?? null,
             hits: l.hits ?? null, games: l.games ?? null, basis: l.basis || null };
  }

  // Monster Acca: one part per fixture, then the page picks the best ones.
  //  1 leg per match: the single Bet365-priced match leg whose price is
  //    closest to (or above) fair, so the acca's price is known exactly
  //    (Bet365 multiplies the singles' prices).
  //  2–4 legs per match: a small bet builder per match (priced by the bookmaker).
  const monster = newJob(), MIN_ACCA_PRICE = 1.15;
  function startMonster(body) {
    if (monster.running) return jobStatus(monster);
    const params = { ...windowParams(body), style: STYLES[body.style] ? body.style : "Banker", focus: FOCUS[body.focus] ? body.focus : "Mix",
                     perMatch: Math.min(Math.max(+body.perMatch || 1, 1), 4), extras: !!body.extras };
    Object.assign(monster, newJob(), { running: true, params });
    const [lo, hi] = STYLES[params.style];
    runFixtureJob(monster, (league, f, json, e) => {
      if (json.started) return;
      const info = fixtureInfo(league, f, json);
      if (params.perMatch === 1) {
        // Every Bet365-priced match leg in the style's range, best first (Bet365
        // paying closest to — or above — fair). The first is used; the rest are
        // this match's "other leg" options. Below 1.15 a leg adds risk but
        // hardly any odds, so it's left out.
        // Ranked on HAWK's chance, but counted as at most 3% over the chance Bet365's own price
        // implies (its ~5% margin taken off): otherwise the legs HAWK disagrees with the bookies
        // on most (cards, mostly) always look best — and those are where HAWK is least sure.
        // Near-ties (within 1%) go to the likelier leg.
        const ranked = json.legs.filter((leg) => leg.bookPrice && leg.bookPrice >= MIN_ACCA_PRICE && leg.kind === "match" && leg.p >= lo && leg.p <= hi)
          .map((leg) => ({ leg, ratio: leg.bookPrice * Math.min(leg.p, (1.03 / leg.bookPrice) / 1.05) }))   // above 1 = Bet365 pays more than fair
          .sort((a, b) => Math.round(100 * b.ratio) - Math.round(100 * a.ratio) || b.leg.p - a.leg.p);
        // One per group: "Over 2.5" and "Over 1.5 goals" aren't two different options.
        const seen = new Set(), alts = [];
        for (const { leg, ratio } of ranked) {
          if (seen.has(leg.group) || alts.length >= 6) continue;
          seen.add(leg.group);
          alts.push({ legs: [legSummary(e, json, leg.id)], p: leg.p, fair: leg.fair, bookPrice: leg.bookPrice, ratio });
        }
        if (alts.length) monster.results.push({ ...info, ...alts[0], alts, upset: json.upset });
      } else {
        const t = autoBuild(e.legs, 1e6, params.style, params.perMatch, [], new Set(), true, params.focus, params.extras);
        if (t.legs.length) monster.results.push({ ...info, legs: t.legs.map((r) => legSummary(e, json, r.id)), p: t.p, fair: t.fair,
                                                  bookPrice: null, ratio: null, upset: json.upset });
      }
    });
    return jobStatus(monster);
  }

  // Current Bet365 prices for legs in any matches (price alerts, acca legs):
  // items [{match, leg}] -> {"match|leg": price}. One odds request per match.
  async function legPrices(items) {
    const byMatch = {};
    for (const it of items || []) (byMatch[String(it.match)] ||= new Set()).add(it.leg);
    const out = {};
    for (const [id, legIds] of Object.entries(byMatch)) {
      const quotes = await odds365(id);
      const prices = bookPrices({ quotes }, Object.fromEntries([...legIds].map((l) => [l, true])));
      for (const [leg, price] of Object.entries(prices)) out[`${id}|${leg}`] = price;
      await sleep(250); // go easy on 365Scores
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Every-market fair odds (Value finder)
  //
  // Each selection is priced exactly from the model rather than from the
  // simulation (whose ~±0.5% noise matters when hunting 2–5% edges), then
  // blended with the de-margined consensus of all bookmakers for that same
  // line, like the builder does. Markets HAWK doesn't model (offsides,
  // penalties, red cards) use the consensus alone, so a price there is
  // "value" when one bookmaker is out of line with the others.
  //
  // Bets that can push (whole lines, Asian handicaps, draw no bet) are
  // handled by q = the win share of the money that isn't refunded, so the
  // fair price is 1 / q and the edge is price × q − 1.
  // ---------------------------------------------------------------------------
  const HALF_SHARE = 0.45; // share of goals in the first half (top-league average is ~44–46%)

  function distFromMatrix(M, fn) {  // distribution of fn(i, j) over the score matrix
    const d = new Map();
    for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) { const x = fn(i, j); d.set(x, (d.get(x) || 0) + M[i][j]); }
    return d;
  }
  function poissonDist(lam) { const d = new Map(); for (let k = 0; k < 60; k++) d.set(k, pmf(lam, k)); return d; }
  // {q, d} for "X over line" (or under) on a discrete distribution, with
  // pushes on whole lines and quarter lines split into two half-stakes.
  function lineBet(dist, line, over) {
    const parts = Math.abs(line * 4 % 2) === 1 ? [line - 0.25, line + 0.25] : [line];
    let win = 0, lose = 0;
    for (const L of parts) for (const [x, p] of dist) {
      if (x === L) continue;
      if ((x > L) === over) win += p; else lose += p;
    }
    return win + lose > 0 ? { q: win / (win + lose), d: (win + lose) / parts.length } : null;
  }
  function halfMatrix(an, share) {
    const ph = pmfRow(an.lamBlend[0] * share), pa = pmfRow(an.lamBlend[1] * share);
    return ph.map((x) => pa.map((y) => x * y));
  }
  const score = (v) => { const m = /^(\d+)\s*-\s*(\d+)$/.exec(v || ""); return m ? [+m[1], +m[2]] : null; };
  const result3 = (M, opt) => { const t = { 1: (i, j) => i > j, X: (i, j) => i === j, 2: (i, j) => i < j }[opt]; return t ? { q: sumCells(M, t), d: 1 } : null; };

  // HAWK's model price for one selection, or null if it doesn't model it.
  function selectionModel(an, exp, type, value, option) {
    const M = an.M, v = parseFloat(value), yes = option === "Yes";
    const simple = (q) => (q > 0 && q < 1 ? { q, d: 1 } : null);
    switch (type) {
      case 1: return result3(M, option);
      case 14: { const t = { "1X": (i, j) => i >= j, "12": (i, j) => i !== j, X2: (i, j) => i <= j }[option]; return t ? simple(sumCells(M, t)) : null; }
      case 15: { const w = sumCells(M, (i, j) => i > j), l = sumCells(M, (i, j) => i < j); return option === "Home" ? { q: w / (w + l), d: w + l } : option === "Away" ? { q: l / (w + l), d: w + l } : null; }
      case 3: return Number.isFinite(v) && (option === "Over" || option === "Under") ? lineBet(distFromMatrix(M, (i, j) => i + j), v, option === "Over") : null;
      case 11: // value = the home team's handicap
        return Number.isFinite(v) && (option === "Home" || option === "Away") ? lineBet(distFromMatrix(M, (i, j) => i - j), -v, option === "Home") : null;
      case 12: return simple(sumCells(M, (i, j) => (i > 0 && j > 0) === yes));
      case 144: return simple(sumCells(M, (i, j) => (j === 0) === yes));
      case 145: return simple(sumCells(M, (i, j) => (i === 0) === yes));
      case 7: { // given the final score, every order of the goals is equally likely
        if (option === "No Goal") return simple(M[0][0]);
        if (option !== "Home" && option !== "Away") return null;
        let s = 0;
        for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++)
          if (i + j) s += (M[i][j] * (option === "Home" ? i : j)) / (i + j);
        return simple(s);
      }
      case 126: { const s = score(value); return s && yes && s[0] <= MAX_GOALS && s[1] <= MAX_GOALS ? simple(M[s[0]][s[1]]) : null; }
      case 5: return result3(halfMatrix(an, HALF_SHARE), option);
      case 6: return result3(halfMatrix(an, 1 - HALF_SHARE), option);
      case 9: return Number.isFinite(v) && (option === "Over" || option === "Under") ? lineBet(distFromMatrix(halfMatrix(an, HALF_SHARE), (i, j) => i + j), v, option === "Over") : null;
      case 13: return simple(sumCells(halfMatrix(an, 1 - HALF_SHARE), (i, j) => (i > 0 && j > 0) === yes));
      case 127: { const s = score(value); return s && yes ? simple(halfMatrix(an, HALF_SHARE)[s[0]][s[1]]) : null; }
      case 137: case 141: case 139: {
        const lam = type === 137 ? exp.corners : type === 141 ? exp.cards[0] + exp.cards[1] : exp.sot[0] + exp.sot[1];
        return Number.isFinite(v) && (option === "Over" || option === "Under") ? lineBet(poissonDist(lam), v, option === "Over") : null;
      }
    }
    return null;
  }

  function marketLabel(type, market, value, option, home, away) {
    const team = (o) => ({ 1: home, Home: home, 2: away, Away: away, X: "Draw" }[o] || o);
    const fmt = (x) => (x > 0 ? `+${x}` : `${x}`);
    const v = parseFloat(value);
    switch (type) {
      case 1: return `Result: ${team(option)}`;
      case 14: return { "1X": `${home} or Draw`, X2: `${away} or Draw`, "12": `${home} or ${away}` }[option] || option;
      case 15: return `Draw No Bet: ${team(option)}`;
      case 3: return withCount(`${option} ${value} Goals`, option, value);
      case 11: return `Asian Handicap: ${option === "Home" ? `${home} ${fmt(v)}` : `${away} ${fmt(-v)}`}`;
      case 12: return `Both Teams to Score: ${option}`;
      case 144: return `${home} Clean Sheet: ${option}`;
      case 145: return `${away} Clean Sheet: ${option}`;
      case 7: return option === "No Goal" ? "No Goalscorer" : `${team(option)} to Score First`;
      case 126: return `Correct Score ${value}`;
      case 5: return `1st Half Result: ${team(option)}`;
      case 6: return `2nd Half Result: ${team(option)}`;
      case 9: return withCount(`1st Half ${option} ${value} Goals`, option, value);
      case 13: return `BTTS 2nd Half: ${option}`;
      case 127: return `Half-Time Score ${value}`;
      case 137: return withCount(`${option} ${value} Corners`, option, value);
      case 141: return withCount(`${option} ${value} Cards`, option, value);
      case 139: return withCount(`${option} ${value} Shots on Target`, option, value);
    }
    return withCount(`${market}: ${option}${value ? " " + value : ""}`, option, value);
  }

  // Value finder rows for one match: every live bookmaker price on every
  // market, against HAWK's fair odds. Keeps prices at or above fair.
  function priceRows(entry) {
    const an = entry.an, exp = entry.json.expected, rows = [];
    const byLine = {};
    for (const q of an.quotes) {
      // Live 365Scores books only: Polymarket and Betfair Exchange feed the
      // consensus, and football-data's odds are a days-old snapshot.
      if (q.source !== "365Scores" || CONSENSUS_ONLY.has(q.book)) continue;
      (byLine[`${q.type}|${q.value}`] ||= []).push(q);
    }
    const legByLine = {};
    for (const id of Object.keys(entry.legs)) { const l = bookLine(id); if (l) legByLine[l.join("|")] = id; }
    for (const [key, quotes] of Object.entries(byLine)) {
      const { type, market, value } = quotes[0];
      const cons = an.cons[key];
      for (const option of new Set(quotes.flatMap((q) => Object.keys(q.prices)))) {
        const model = selectionModel(an, exp, type, value, option);
        const pMarket = cons ? cons.probs[option] : null;
        const [w, ignored] = marketTrust(model && model.q, pMarket, cons ? cons.books : 0);
        const q = ignored ? pMarket : blend(model ? model.q : null, pMarket, w);
        if (!(q > 0 && q < 1)) continue;
        const basis = model && pMarket != null && !ignored ? "model + market" : model && !ignored ? "model" : "market";
        for (const b of quotes) {
          const price = b.prices[option];
          if (!price || price * q < 1) continue;
          rows.push({ label: marketLabel(type, market, value, option, an.home, an.away), market, book: b.book, price,
                      p: q, fair: 1 / q, edge: price * q - 1, basis, push: !!model && model.d < 0.999,
                      legId: legByLine[`${type}|${value}|${option}`] || null });
        }
      }
    }
    return rows;
  }
  // ---------------------------------------------------------------------------
  // Live (in-play)
  //
  // The match's remaining goals are two Poisson counts added to the current
  // score. Their rates are fitted to the live prices of all bookmakers
  // (result + goal lines), so they already know the score, red cards and
  // momentum; HAWK then tilts them by the live xG against what the teams
  // were expected to create so far. The blend with the bookmakers'
  // consensus gives the chance for each live selection, compared with
  // Bet365's in-play price. Before any live price exists, the rates come
  // from HAWK's pre-match ratings, scaled to the time left.
  // ---------------------------------------------------------------------------
  // Corners and cards are left out: bookmakers update those live lines at very
  // different speeds (some still offer lines already decided), so there's no
  // trustworthy live consensus to compare against.
  const LIVE_MARKET_WEIGHT = 0.7, LIVE_TYPES = new Set([1, 14, 15, 3, 12, 144, 145, 126]);
  // Live consensus = the MEDIAN of the bookmakers' margin-free chances, so one
  // book that hasn't updated yet can't drag it off.
  function liveConsensus(quotes) {
    const groups = {};
    for (const q of quotes) {
      const opts = Object.entries(q.prices);
      if (opts.length < 2) continue;
      const inv = opts.map(([o, p]) => [o, 1 / p]), over = inv.reduce((s, [, x]) => s + x, 0) / (OPTION_TOTAL[q.type] || 1);
      if (over < 0.98) continue;
      const g = (groups[`${q.type}|${q.value}`] ||= { books: new Set(), probs: {} });
      g.books.add(q.book);
      for (const [o, x] of inv) (g.probs[o] ||= []).push(x / over);
    }
    const median = (xs) => { const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    const out = {};
    for (const [k, g] of Object.entries(groups)) out[k] = { probs: Object.fromEntries(Object.entries(g.probs).map(([o, xs]) => [o, median(xs)])), books: g.books.size };
    return out;
  }
  function remainingMinutes(minute, statusText) {
    const m = Number(minute) || 0, s = String(statusText || "");
    if (/half.?time|break/i.test(s)) return 50;
    if (/1st/i.test(s) || m < 45) return Math.max(2, 47 - m) + 50;
    return Math.max(1, 96 - m);
  }
  // Final-score matrix from the current score plus remaining-goal rates.
  function finalMatrix(sh, sa, rh, ra) {
    const ph = pmfRow(rh), pa = pmfRow(ra);
    const M = Array.from({ length: MAX_GOALS + 1 }, () => new Array(MAX_GOALS + 1).fill(0));
    for (let i = 0; i + sh <= MAX_GOALS; i++) for (let j = 0; j + sa <= MAX_GOALS; j++) M[i + sh][j + sa] += ph[i] * pa[j];
    let s = 0; for (const row of M) for (const v of row) s += v;
    return M.map((row) => row.map((v) => v / s));
  }
  function fitRemaining(sh, sa, p1x2, totals) {
    const loss = (rh, ra) => {
      const M = finalMatrix(sh, sa, rh, ra);
      let l = 0;
      if (p1x2) l += (sumCells(M, (i, j) => i > j) - p1x2[0]) ** 2 + (sumCells(M, (i, j) => i === j) - p1x2[1]) ** 2 + (sumCells(M, (i, j) => i < j) - p1x2[2]) ** 2;
      for (const [line, pOver] of totals) l += (sumCells(M, (i, j) => i + j > line) - pOver) ** 2;
      return l;
    };
    const solve = (hs, as) => { let best = null, bl = Infinity; for (const a of hs) for (const b of as) { const l = loss(a, b); if (l < bl) { bl = l; best = [a, b]; } } return best; };
    const range = (a, b, st) => { const o = []; for (let x = a; x <= b + 1e-9; x += st) o.push(+x.toFixed(4)); return o; };
    const [h, a] = solve(range(0.01, 3.2, 0.05), range(0.01, 3.2, 0.05));
    return solve(range(Math.max(0.005, h - 0.05), h + 0.05, 0.005), range(Math.max(0.005, a - 0.05), a + 0.05, 0.005));
  }
  async function preMatchLambdas(meta) {
    if (!meta) return null;
    const fd = meta.fd || {};
    const [profH, profA] = await Promise.all([fd.home ? data(`profiles/${fd.home[0]}.json`) : null, fd.away ? data(`profiles/${fd.away[0]}.json`) : null]);
    const model = profH && profA ? expectedPair(profH, fd.home[1], profA, fd.away[1], "goals") : null;
    const c = consensus(meta.uk || [])["1|"];   // football-data's pre-match odds snapshot
    const p1x2 = c && ["1", "X", "2"].every((k) => k in c.probs) ? [c.probs["1"], c.probs.X, c.probs["2"]] : null;
    const market = p1x2 ? fitGoalLambdas(p1x2, []) : null;
    if (!model && !market) return null;
    return [0, 1].map((k) => blend(model ? model[k] : null, market ? market[k] : null));
  }
  async function liveMatch(id) {
    id = String(id);
    const [d, st, quotes, file] = await Promise.all([s365("game", { gameId: id }), s365("game/stats", { games: id }), odds365(id), data("fixtures.json")]);
    const game = d && d.game;
    if (!game) throw new Error("365Scores didn't return this match");
    const hc = game.homeCompetitor, ac = game.awayCompetitor;
    const base = { id, home: hc.name, away: ac.name, homeCrest: crest(hc), awayCrest: crest(ac), homeColors: kitColors(hc), awayColors: kitColors(ac), status: game.statusGroup,
                   statusText: game.statusText, minute: game.gameTime, clock: game.gameTimeDisplay };
    if (game.statusGroup !== 3) return { ...base, live: false };
    const sh = Math.max(0, Math.trunc(hc.score) || 0), sa = Math.max(0, Math.trunc(ac.score) || 0);
    const reds = [hc.id, ac.id].map((cid) => (game.events || []).filter((e) => e.competitorId === cid && /red/i.test((e.eventType || {}).name || "")).length);
    const stats = {};
    for (const s of (st && st.statistics) || []) {
      const k = s.competitorId === hc.id ? 0 : s.competitorId === ac.id ? 1 : -1;
      if (k < 0) continue;
      (stats[s.name] ||= [null, null])[k] = parseFloat(String(s.value).replace("%", "")) || 0;
      // "6/7 (86%)": also keep the 7 (e.g. tackles made, won or not)
      const of = /^\s*\d+\s*\/\s*(\d+)/.exec(String(s.value));
      if (of) (stats[`${s.name}|of`] ||= [null, null])[k] = +of[1];
    }
    const rem = remainingMinutes(game.gameTime, game.statusText), elapsed = Math.min(95, Math.max(0, Number(game.gameTime) || 0));
    const cons = liveConsensus(quotes), c1 = cons["1|"];
    const p1x2 = c1 && ["1", "X", "2"].every((k) => k in c1.probs) ? [c1.probs["1"], c1.probs.X, c1.probs["2"]] : null;
    const totals = Object.entries(cons).filter(([k, c]) => k.startsWith("3|") && halfLine(k.slice(2)) != null && "Over" in c.probs)
      .map(([k, c]) => [parseFloat(k.slice(2)), c.probs.Over]);
    const pre = await preMatchLambdas(file && file.fixtures && file.fixtures[id]);
    // HAWK's own read: pre-match strength for the time left, nudged for the score and red cards.
    const diff = sh - sa;
    const ownRates = pre ? pre.map((l, k) => {
      const mine = k === 0 ? diff : -diff, chase = mine < 0 ? Math.min(1.25, 1 + 0.1 * -mine) : mine > 0 ? 0.92 : 1;
      return (l * rem) / 95 * chase * Math.pow(0.75, reds[k]) * Math.pow(1.2, reds[1 - k]);
    }) : null;
    let rates, basis;
    if (p1x2 || totals.length) { rates = fitRemaining(sh, sa, p1x2, totals); basis = "live prices"; }
    else if (ownRates) { rates = ownRates; basis = "pre-match ratings"; }
    else return { ...base, live: true, score: [sh, sa], reds, stats, noModel: true, rows: [] };
    // HAWK's tilt: teams creating more (or less) than expected so far keep doing so, a bit.
    const xg = stats["Expected Goals"];
    const tilt = [0, 1].map((k) => {
      if (!pre || !xg || elapsed < 15) return 1;
      const expected = (pre[k] * elapsed) / 95;
      return Math.min(1.2, Math.max(0.85, Math.sqrt((xg[k] + expected) / (2 * expected))));
    });
    const M = finalMatrix(sh, sa, rates[0] * tilt[0], rates[1] * tilt[1]);
    const anLive = { M, lamBlend: rates };
    liveState[id] = { M, sh, sa, rem, elapsed, statusText: game.statusText, rates: [rates[0] * tilt[0], rates[1] * tilt[1]], stats, game,
                      league: (file && file.fixtures && file.fixtures[id] && file.fixtures[id].league) || null, t: Date.now() };
    const liveModel = (type, value, option) => selectionModel(anLive, {}, type, value, option);
    const rows = [];
    const byLine = {};
    for (const q of quotes) if (LIVE_TYPES.has(q.type) && !CONSENSUS_ONLY.has(q.book)) (byLine[`${q.type}|${q.value}`] ||= []).push(q);
    for (const [key, qs] of Object.entries(byLine)) {
      const b365 = qs.find((q) => q.book === PRICE_BOOK);
      if (!b365) continue;
      const { type, market, value } = b365, c = cons[key];
      for (const [option, price] of Object.entries(b365.prices)) {
        const model = liveModel(type, value, option), pMarket = c ? c.probs[option] : null;
        const w = c && c.books >= 3 ? LIVE_MARKET_WEIGHT : 0.5;
        const q = blend(model ? model.q : null, pMarket, w);
        if (!(q > 0 && q < 1)) continue;
        rows.push({ type, market, label: marketLabel(type, market, value, option, hc.name, ac.name), price, p: q, fair: 1 / q,
                    edge: price * q - 1, push: !!model && model.d < 0.999,
                    basis: model && pMarket != null ? "HAWK + bookmakers" : model ? "HAWK" : "bookmakers" });
      }
    }
    const res = (o) => (rows.find((r) => r.type === 1 && r.label === marketLabel(1, "", "", o, hc.name, ac.name)) || {}).p;
    const three = (Mx) => ({ home: sumCells(Mx, (i, j) => i > j), draw: sumCells(Mx, (i, j) => i === j), away: sumCells(Mx, (i, j) => i < j) });
    // Goals, cards and subs by player, for the live lineup pitch. A sub's
    // player is the one coming on; the one going off is in extraPlayers.
    const names = Object.fromEntries((game.members || []).map((m) => [m.id, m.name]));
    const events = (game.events || []).map((e) => {
      const nm = ((e.eventType || {}).name || "").toLowerCase();
      // (365Scores event type 1 = goal; "Goal Disallowed" (VAR) is type 11 — not a goal)
      const type = evType(e);
      return type && { type, side: e.competitorId === hc.id ? "home" : "away", minute: e.gameTimeDisplay || "", player: names[e.playerId] || "",
                       other: (e.extraPlayers || []).map((p) => names[p]).filter(Boolean)[0] || "", detail: (e.eventType || {}).subTypeName || "" };
    }).filter(Boolean);
    // The next goal, from the goals still expected (live prices + xG tilt): the
    // chance of another goal, whose it is, 2+ more, and when it's due (the
    // minute by which it's more likely than not to have come).
    const [lh, la] = [rates[0] * tilt[0], rates[1] * tilt[1]], lt = lh + la;
    const any = 1 - Math.exp(-lt), elapsedNow = Math.max(0, Number(game.gameTime) || 0);
    const next = lt > 0 ? { any, home: (lh / lt) * any, away: (la / lt) * any, twoPlus: 1 - Math.exp(-lt) * (1 + lt),
                            by: any > 0.5 ? Math.round(elapsedNow + (rem * Math.LN2) / lt) : null, xg: [lh, la] } : null;
    // Unibet's live next-goal prices, to set beside HAWK's (a few seconds at most).
    const lg = LEAGUE_OF[game.competitionId] || (file && file.fixtures && file.fixtures[id] && file.fixtures[id].league);
    const nextBook = next && lg ? await Promise.race([kambiNextGoal(lg, hc.name, ac.name, new Date(game.startTime)).catch(() => null), sleep(4000).then(() => null)]) : null;
    return { ...base, live: true, score: [sh, sa], reds, stats, basis, remaining: rem, books: c1 ? c1.books : 0, tilt, events, next, nextBook,
             market: p1x2 ? { home: p1x2[0], draw: p1x2[1], away: p1x2[2], books: c1.books } : null,
             own: ownRates ? three(finalMatrix(sh, sa, Math.max(ownRates[0] * tilt[0], 1e-9), Math.max(ownRates[1] * tilt[1], 1e-9))) : null,
             probs: { home: res("1") ?? sumCells(M, (i, j) => i > j), draw: res("X") ?? sumCells(M, (i, j) => i === j), away: res("2") ?? sumCells(M, (i, j) => i < j) },
             rows, checked: new Date().toISOString() };
  }

  // ---------------------------------------------------------------------------
  // Live chance of your HAWK legs (the cash-out helper). For a match in play:
  //  - goal-based legs (result, goals, BTTS, clean sheet, handicap, margin,
  //    correct score) are checked together on the live final-score matrix,
  //    so they're correlated properly;
  //  - corners/cards/shots-on-target: what's happened + a Poisson count for
  //    the time left (live pace blended with a normal match's pace);
  //  - player legs: his numbers so far + his usual per-90 rate for the
  //    minutes he has left (none if he's been subbed off or sent off).
  // Those groups are combined as if independent — a fair approximation.
  // ---------------------------------------------------------------------------
  const liveState = {};   // game id -> internals of the last liveMatch() for it
  const poisAtLeast = (lam, k) => { if (k <= 0) return 1; if (!(lam > 1e-9)) return 0; let c = 0; for (let i = 0; i < k; i++) c += pmf(lam, i); return Math.max(0, 1 - c); };
  const poisAtMost = (lam, k) => { if (k < 0) return 0; if (!(lam > 1e-9)) return 1; let c = 0; for (let i = 0; i <= k; i++) c += pmf(lam, i); return Math.min(1, c); };
  // A line on a count: x so far, lam still to come.
  function lineChance(x, lam, ou, line) {
    if (ou === "o") { const need = Math.floor(line) + 1 - x; return need <= 0 ? { state: "won", p: 1 } : { state: "live", p: poisAtLeast(lam, need) }; }
    const room = Math.ceil(line) - 1 - x;
    return room < 0 ? { state: "lost", p: 0 } : { state: "live", p: poisAtMost(lam, room) };
  }
  const TYPICAL_90 = { corners: 5, cards: 2.1, sot: 4.2 };   // per team, a normal match
  async function ticketLive(id, legs) {
    id = String(id);
    if (!liveState[id] || Date.now() - liveState[id].t > 25000) await liveMatch(id);
    const st = liveState[id];
    if (!st) return null;
    const { M, sh, sa, rem, elapsed, stats, game } = st, [rh, ra] = st.rates;
    const hc = game.homeCompetitor, ac = game.awayCompetitor;
    const pair = (name) => (stats[name] || [0, 0]).map((v) => v || 0);
    // Cards in booking points (yellow 1, red 2) so the live count matches what a
    // card market actually settles on — see the same rule in hawk-settle.js.
    const now = { corners: pair("Corners"), sot: pair("Shots On Target"), cards: pair("Yellow Cards").map((v, k) => v + 2 * pair("Red Cards")[k]) };
    const w = elapsed / (elapsed + 40);
    const lamStat = (stat, k) => rem * (w * (elapsed > 0 ? now[stat][k] / elapsed : 0) + (1 - w) * TYPICAL_90[stat] / 90);
    // Half-time and first goal.
    const ht = (game.stages || []).find((s) => s.id === 7 && s.isEnded);
    const inFirstHalf = !ht && /1st/i.test(st.statusText || "");
    const goals = (game.events || []).filter((e) => e.eventType && e.eventType.id === 1).sort((a, b) => (a.order || 0) - (b.order || 0));
    // Bet365's Early Payout: a Full Time Result leg is paid as won once that
    // team has been 2 goals ahead at any point. Followed through the goals in
    // order (only when they add up to the score; otherwise the score now).
    const twoUp = { home: sh - sa >= 2, away: sa - sh >= 2 };
    if (goals.filter((e) => e.competitorId === hc.id).length === sh && goals.filter((e) => e.competitorId === ac.id).length === sa) {
      let d = 0;
      for (const e of goals) { d += e.competitorId === hc.id ? 1 : -1; if (d >= 2) twoUp.home = true; if (d <= -2) twoUp.away = true; }
    }
    // Players: live numbers, who's still on, and their usual rates.
    const names = Object.fromEntries((game.members || []).map((m) => [m.id, m.name]));
    const subsIn = new Set(), subsOut = new Set(), sentOff = new Set(), booked = new Set(), replacedBy = {};
    for (const e of game.events || []) {
      const n = ((e.eventType || {}).name || "").toLowerCase();
      if (n.includes("substitution")) { subsIn.add(e.playerId); (e.extraPlayers || []).forEach((p) => { subsOut.add(p); replacedBy[p] = e.playerId; }); }
      if (n.includes("card")) booked.add(e.playerId);
      if (n.includes("red")) sentOff.add(e.playerId);
    }
    const livePlayers = {};
    for (const [side, key] of [["home", "homeCompetitor"], ["away", "awayCompetitor"]]) {
      livePlayers[side] = (((game[key] || {}).lineups || {}).members || []).map((m) => {
        const s = Object.fromEntries((m.stats || []).map((x) => [x.name, x.value]));
        const count = (k, total) => { const v = s[k]; if (v == null) return 0; const mm = /^(\d+)\s*\/\s*(\d+)/.exec(String(v)); return mm ? +(total ? mm[2] : mm[1]) : parseFloat(v) || 0; };
        const started = m.statusText === "Starting", mins = count("Minutes");
        const on = !sentOff.has(m.id) && !subsOut.has(m.id) && (started ? !(mins > 0 && mins < elapsed - 5 && !subsIn.has(m.id)) : subsIn.has(m.id));
        return { id: m.id, name: names[m.id] || "", pos: POSITIONS[(m.position || {}).name] || "M", on, played: started || subsIn.has(m.id) || mins > 0, booked: booked.has(m.id),
                 mins, tkShown: s["Tackles Won"] != null,
                 v: { shots: count("Total Shots"), sot: count("Shots On Target"), score: count("Goals"), assist: count("Assists"), fouls: count("Fouls Made"),
                      fouled: count("Was Fouled"), tackles: count("Tackles Won", true), offsides: count("Offsides"), saves: count("Goalkeeper Saves") } };
      });
    }
    const meta = ((await data("fixtures.json")) || { fixtures: {} }).fixtures[id];
    // Same resolution as the pre-match path: cid first, intl_ fallback, never a
    // numeric sh. Reading meta.sh directly here meant the in-play priors fell
    // back to DEFAULT_RATES for every club once the StatsHub files stopped being
    // published — silently, because a missing file is a legal input to rates().
    const files = await Promise.all([playerFile(meta, 0), playerFile(meta, 1)]);
    const history = { home: playerRows(files[0]), away: playerRows(files[1]) };
    const usual = (side, name, pos) => {
      const rows = history[side] || [], hit = rows.length ? bestMatch(name, rows.map((p) => p.name), 0.6) : null;
      const mt = hit ? rows.find((p) => p.name === hit).matches : [];
      const r = rates(mt, DEFAULT_RATES[pos] || DEFAULT_RATES.M, pos, EXTRA_DEFAULTS[pos] || EXTRA_DEFAULTS.M);
      const x = r.x || EXTRA_DEFAULTS[pos] || EXTRA_DEFAULTS.M;
      return { shots: r.sh90, sot: r.sot90, score: r.g90, cards: r.c90, assist: x.assists, fouls: x.fouls, fouled: x.fouled, tackles: x.tackles, offsides: x.offsides };
    };
    // Team tackles (won or not) that no player is named for.
    const unnamedTackles = (side) => {
      const team = (stats["Tackles Won|of"] || [])[side === "home" ? 0 : 1];
      if (!(team > 0)) return 0;
      return Math.max(0, team - (livePlayers[side] || []).reduce((a, p) => a + (p.v.tackles || 0), 0));
    };
    // Goal legs as conditions on the final score (i = home, j = away).
    const goalTest = (legId) => {
      let m;
      if ((m = /^res:(home|draw|away)$/.exec(legId))) return (i, j) => (m[1] === "home" ? i > j : m[1] === "away" ? j > i : i === j);
      if ((m = /^dc:(home|away)$/.exec(legId))) return (i, j) => (m[1] === "home" ? i >= j : j >= i);
      if ((m = /^goals:([ou])([\d.]+)$/.exec(legId))) return (i, j) => (m[1] === "o" ? i + j > +m[2] : i + j < +m[2]);
      if ((m = /^btts:(yes|no)$/.exec(legId))) return (i, j) => (i > 0 && j > 0) === (m[1] === "yes");
      if ((m = /^team:(home|away):o([\d.]+)$/.exec(legId))) return (i, j) => (m[1] === "home" ? i : j) > +m[2];
      if ((m = /^cs:(home|away)$/.exec(legId))) return (i, j) => (m[1] === "home" ? j : i) === 0;
      if ((m = /^cs:(\d+)-(\d+)$/.exec(legId))) return (i, j) => i === +m[1] && j === +m[2];
      if ((m = /^wtn:(home|away)$/.exec(legId))) return (i, j) => (m[1] === "home" ? i > 0 && j === 0 : j > 0 && i === 0);
      if ((m = /^margin:(home|away):(\d)$/.exec(legId))) return (i, j) => { const d = m[1] === "home" ? i - j : j - i; return +m[2] === 3 ? d >= 3 : d === +m[2]; };
      if ((m = /^ah:(home|away):([+-][\d.]+)$/.exec(legId))) return (i, j) => (m[1] === "home" ? i - j : j - i) + parseFloat(m[2]) > 0;
      return null;
    };
    const out = [], goalTests = [];
    for (const h of legs) {
      const id2 = h.id || "", row = { id: id2, label: h.label, state: "live", p: null, note: "" };
      let m, t;
      if (h.userDone) {
        // You ticked it: Bet365 shows it done (e.g. a tackle 365Scores doesn't name).
        row.state = "won"; row.p = 1; row.userDone = true; row.note = "you marked it done — Bet365 shows it";
        // Early Payout is the bookmaker's offer, not a law of the game, so it
        // is only applied when it is switched on — or when the leg itself was
        // built with it, which is how a bet placed under it still settles
        // under it after the setting is turned off. Without this the branch
        // fired for everyone and the setting changed nothing live.
        // Switched off, the leg falls through to goalTest's res: rule and gets
        // its real chance of actually winning from here.
      } else if ((m = /^res:(home|away)$/.exec(id2)) && twoUp[m[1]] && (earlyPayout || h.ep)) {
        row.state = "won"; row.p = 1; row.ep = true;
        row.note = `score ${sh}-${sa} · Early Payout: ${m[1] === "home" ? hc.name : ac.name} went 2 goals ahead, so Bet365 pays this leg as won (if your slip shows EP)`;
      } else if ((t = goalTest(id2))) {
        goalTests.push(t);
        row.p = sumCells(M, t);
        /* DEAD MEANS IMPOSSIBLE, NOT UNLIKELY.
           This used to read `p < 1e-4` for lost and `p > 0.9999` for won, and
           on 28 Oct it settled a live bet: Genoa 2-0 Juventus at half an hour,
           Result: Juventus called LOST while HAWK's own honest number for it
           was 7.6%. The remaining-goal rates here are FITTED to the in-play
           prices, and fitRemaining's floor is 0.005 goals — around a goal the
           market is suspended and the median can be one book, so the fit
           collapses, and from 2-0 any fitted away rate of 0.05 or less puts
           the leg under 1e-4. Two consecutive reads saw the same bad fit, so
           the ten-second double-check in settleLost() passed it through.
           The threshold bought nothing. The matrix is built from the score
           already on the board, so a leg that genuinely cannot happen comes
           back as EXACTLY zero — cs:1-0 at 2-0, Under 1.5 at two goals — and
           one that cannot fail comes back as exactly one. Those are the only
           two states worth settling on. Everything else is a long shot and
           gets to stay on the slip until full time, where the real settler
           (hawk-settle.js) reads the finished match instead of a model.
           1e-9 is float dust: sumCells returns 1.0000000000000002 for certain. */
        if (row.p >= 1 - 1e-9) { row.state = "won"; row.p = 1; } else if (row.p <= 0) { row.state = "lost"; row.p = 0; }
        row.note = `score ${sh}-${sa}`;
      } else if ((m = /^qual:(home|away)$/.exec(id2))) {
        const [ah, aa] = preAgg(game, hc.name), pH = sumCells(M, (i, j) => i > j), pA = sumCells(M, (i, j) => j > i), share = etShare(pH, pA);
        const pHome = sumCells(M, (i, j) => ah + i > aa + j) + share * sumCells(M, (i, j) => ah + i === aa + j);
        row.p = m[1] === "home" ? pHome : 1 - pHome;
        row.note = `score ${sh}-${sa}${ah || aa ? ` · aggregate ${ah + sh}-${aa + sa}` : ""} · extra time and penalties count`;
      } else if ((m = /^first:(home|away)$/.exec(id2))) {
        if (goals.length) { const won = (goals[0].competitorId === hc.id) === (m[1] === "home"); row.state = won ? "won" : "lost"; row.p = won ? 1 : 0; }
        else row.p = ((m[1] === "home" ? rh : ra) / Math.max(rh + ra, 1e-9)) * (1 - Math.exp(-(rh + ra)));
      } else if ((m = /^h([12])(res|goals):(.+)$/.exec(id2))) {
        const rem1 = inFirstHalf ? Math.max(0, 47 - elapsed) : 0, remAll = Math.max(rem, 1);
        let base, lam;
        if (m[1] === "1") {
          if (!inFirstHalf) { base = ht ? [ht.homeCompetitorScore, ht.awayCompetitorScore] : [sh, sa]; lam = [0, 0]; }
          else { base = [sh, sa]; lam = [rh * rem1 / remAll, ra * rem1 / remAll]; }
        } else if (inFirstHalf) { base = [0, 0]; lam = [rh * (remAll - rem1) / remAll, ra * (remAll - rem1) / remAll]; }
        else { base = ht ? [sh - ht.homeCompetitorScore, sa - ht.awayCompetitorScore] : [0, 0]; lam = [rh, ra]; }
        const HM = finalMatrix(base[0], base[1], Math.max(lam[0], 1e-9), Math.max(lam[1], 1e-9)), g = /^([ou])([\d.]+)$/.exec(m[3]);
        const test = m[2] === "res" ? (i, j) => (m[3] === "home" ? i > j : m[3] === "away" ? j > i : i === j) : g ? (i, j) => (g[1] === "o" ? i + j > +g[2] : i + j < +g[2]) : null;
        row.p = test ? sumCells(HM, test) : null;
        if (row.p != null && (lam[0] + lam[1] === 0)) row.state = row.p > 0.5 ? "won" : "lost";
      } else if ((m = /^(corners|cards|sot):([ou])([\d.]+)$/.exec(id2))) {
        const x = now[m[1]][0] + now[m[1]][1], r = lineChance(x, lamStat(m[1], 0) + lamStat(m[1], 1), m[2], +m[3]);
        Object.assign(row, r, { note: `${x} so far` });
      } else if ((m = /^t(corners|cards):(home|away):([ou])([\d.]+)$/.exec(id2))) {
        const k = m[2] === "home" ? 0 : 1, x = now[m[1]][k], r = lineChance(x, lamStat(m[1], k), m[3], +m[4]);
        Object.assign(row, r, { note: `${x} so far` });
      } else if ((m = /^mostcorners:(home|away)$/.exec(id2))) {
        const [ch, ca] = now.corners, lh = lamStat("corners", 0), la = lamStat("corners", 1);
        let p = 0; for (let a = 0; a < 25; a++) for (let b = 0; b < 25; b++) { const fh = ch + a, fa = ca + b; if (m[1] === "home" ? fh > fa : fa > fh) p += pmf(Math.max(lh, 1e-9), a) * pmf(Math.max(la, 1e-9), b); }
        row.p = Math.min(1, p); row.note = `corners ${ch}-${ca}`;
      } else if ((m = /^p:(home|away):\d+:([a-z]+?)(\d*)$/.exec(id2))) {
        const side = m[1], stat = m[2], need = +m[3] || 1;
        let pl = (() => { const list = livePlayers[side] || [], hit = list.length ? bestMatch(h.player || h.label.split(/:| to /)[0], list.map((p) => p.name), 0.6) : null; return list.find((p) => p.name === hit); })();
        // Bet365's Sub On Play On: your player subbed off before the leg landed → the
        // bet moves to the player who came on for him (only the sub's own numbers
        // count; a sub of the sub carries it on). Not for a red card.
        const done = (p) => (stat === "booked" ? p.booked : (stat === "soa" ? p.v.score + p.v.assist : p.v[stat] || 0) >= need);
        let subFrom = null;
        if (pl && pl.played && h.subOn && !done(pl) && subsOut.has(pl.id)) {
          let cur = pl;
          for (let hop = 0; hop < 5 && replacedBy[cur.id]; hop++) {
            const nx = (livePlayers[side] || []).find((p) => p.id === replacedBy[cur.id]);
            if (!nx) break;
            cur = nx;
            if (done(cur) || !subsOut.has(cur.id)) break;
          }
          if (cur !== pl) { subFrom = pl; pl = cur; }
        }
        if (!pl) { row.state = "void"; row.note = "not in the squad list"; }
        else if (!pl.played) { row.state = "wait"; row.p = null; row.note = "hasn't come on (Bet365 voids the leg if he doesn't play)"; }
        else {
          const left = pl.on ? rem : 0;
          if (stat === "booked") {
            if (pl.booked) { row.state = "won"; row.p = 1; }
            else if (!left) { row.state = "lost"; row.p = 0; }
            else { const r = usual(side, pl.name, pl.pos); row.p = 1 - Math.exp(-(r.cards * left) / 90); }
          } else if (stat === "saves") {
            const opp = side === "home" ? 1 : 0;
            Object.assign(row, lineChance(pl.v.saves, left ? lamStat("sot", opp) * 0.7 : 0, "o", need - 0.5));
          } else {
            const key = stat === "soa" ? null : stat, r = usual(side, pl.name, pl.pos);
            const x = stat === "soa" ? pl.v.score + pl.v.assist : pl.v[key] || 0;
            const per90 = stat === "soa" ? r.score + r.assist : r[key] || 0;
            Object.assign(row, lineChance(x, (per90 * left) / 90, "o", need - 0.5));
            const u = stat === "tackles" && !pl.tkShown ? unnamedTackles(side) : 0;
            if (u > 0 && row.state === "live") {
              // 365Scores only names a player's tackles once he's won one; the
              // team total also has the ones that lost the ball, and Bet365
              // counts those. Some of them may be his: share them out by how
              // often each unnamed player usually tackles and how long he's played.
              const pool = (livePlayers[side] || []).filter((p) => p.played && !p.tkShown);
              const wt = (p) => usual(side, p.name, p.pos).tackles * Math.max(p.mins, 1);
              const share = Math.min(1, wt(pl) / Math.max(pool.reduce((a, p) => a + wt(p), 0), 1e-9));
              const lam = (per90 * left) / 90;
              let p = 0, c = 1;
              for (let k = 0; k <= u; k++) {
                if (k) c = (c * (u - k + 1)) / k;
                p += c * share ** k * (1 - share) ** (u - k) * poisAtLeast(lam, need - k);
              }
              row.p = Math.min(1, p);
              row.unnamed = u;
            }
          }
          row.note = `${subFrom ? `🔄 ${pl.name} on for ${subFrom.name} (Sub On Play) · ` : ""}${pl.on ? "on the pitch" : "off"} · ${stat === "booked" ? (pl.booked ? "booked" : "not booked") : `${stat === "soa" ? pl.v.score + pl.v.assist : pl.v[stat] || 0} so far`}`;
          if (subFrom) row.sub = { from: subFrom.name, to: pl.name };
          if (row.unnamed) row.note += ` · ${side === "home" ? hc.name : ac.name} have ${row.unnamed} more tackle${row.unnamed > 1 ? "s" : ""} 365Scores doesn't name (lost the ball) — Bet365 counts those, so he may already have one`;
        }
      } else row.note = "HAWK can't follow this one live";
      out.push(row);
    }
    // Goal legs together (correlated), everything else multiplied in.
    const goalJoint = goalTests.length ? sumCells(M, (i, j) => goalTests.every((t) => t(i, j))) : 1;
    let p = goalJoint, unknown = 0;
    out.forEach((r) => {
      if (goalTest(r.id)) return;
      if (r.state === "lost") p = 0;
      else if (r.p == null) unknown++;
      else p *= r.p;
    });
    return { legs: out, p: out.some((r) => r.state === "lost") ? 0 : p, unknown, minute: game.gameTimeDisplay, score: [sh, sa] };
  }

  // ---------------------------------------------------------------------------
  // Scores: every game in HAWK's competitions on one day, and a match report
  // (goals, cards, key stats) for a game that has started.
  // ---------------------------------------------------------------------------
  const LEAGUE_OF = Object.fromEntries(Object.entries(COMPETITIONS).map(([name, cid]) => [cid, name]));
  async function scores(day) {   // day = "YYYY-MM-DD" (your local date)
    const [y, m, d] = String(day).split("-"), date = `${d}/${m}/${y}`;
    // Now and then 365Scores answers with an empty list (a hiccup, not a day without
    // games): that reply isn't kept, and it's asked again twice before being believed.
    const params = { competitions: Object.values(COMPETITIONS).join(","), startDate: date, endDate: date };
    let res = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) { cache.delete(`${S365}/games/allscores/?${new URLSearchParams({ ...S365_PARAMS, ...params })}`); await sleep(700 * attempt); }
      res = await s365("games/allscores", params, 10 * 1000);
      if (res && (res.games || []).length) break;
    }
    if (!res) throw new Error("365Scores didn't return scores — try again in a moment");
    const score = (c, g) => (g.statusGroup === 2 || !(c.score >= 0) ? null : Math.trunc(c.score));
    const qualifier = (g) => CUPS.has(LEAGUE_OF[g.competitionId]) && /qualif|prelim/i.test(g.stageName || "");
    // Scores asks 365Scores directly rather than going through fixtures(), so it needs
    // the youth filter of its own — otherwise they vanish from the builder and the
    // graded board but still fill the Scores page, which is where they are most visible.
    return (res.games || []).filter((g) => !qualifier(g) && !youthGame(g)).map((g) => ({
      id: String(g.id), league: LEAGUE_OF[g.competitionId] || g.competitionDisplayName || "", home: g.homeCompetitor.name, away: g.awayCompetitor.name,
      homeCrest: crest(g.homeCompetitor), awayCrest: crest(g.awayCompetitor), kickoff: g.startTime, status: g.statusGroup,
      statusText: g.shortStatusText || g.statusText || "", clock: g.gameTimeDisplay || "", score: [score(g.homeCompetitor, g), score(g.awayCompetitor, g)],
      winner: g.winner || 0,
      // 365Scores' lineupsStatus: 1 = only absences known, 2 = probable XI, 3 = confirmed XI
      //
      // A 3-hour window was added here on 2026-10-20, ran live for about 17 hours,
      // and was removed on the 21st. The episode is worth the space because the
      // feed's answer CHANGES and the obvious guard is the wrong one.
      //
      // Levante v Athletic Bilbao reported status 3 twenty-one hours out. The match
      // endpoint backed it up — both XIs, "Confirmed", 4-3-3 and 4-2-3-1, eleven
      // named starters each, and 128 player legs built from them — so the window was
      // reverted as over-cautious. Then, 3.5 hours before kick-off, 365Scores
      // downgraded the SAME eleven to "NotConfirmed". It had been a prediction
      // wearing a confirmed label, and the feed corrected itself.
      //
      // So the flag is genuinely unreliable early — but a time window does not fix
      // it: it would have hidden the badge yesterday and still passed anything the
      // feed mislabels within three hours. The real signal is CORROBORATION, which
      // the match page already has (ESPN cross-check at ~line 819, and the
      // "predicted, not confirmed" warning on the player legs). This row cannot see
      // ESPN without a per-match fetch, and the feed self-corrects as kick-off
      // nears, so it passes the flag through unchanged.
      //
      // Note the allscores row never carries lineups for ANY match, so their
      // absence here says nothing about whether a lineup exists.
      lineupsConfirmed: g.lineupsStatus === 3,
    })).sort((a, b) => (a.kickoff || "").localeCompare(b.kickoff || ""));
  }
  const REPORT_STATS = [["Expected Goals", "Expected goals (xG)"], ["Total Shots", "Shots"], ["Shots On Target", "Shots on target"],
                        ["Big Chances Created", "Big chances"], ["Possession", "Possession"], ["Corners", "Corners"], ["Fouls", "Fouls"],
                        ["Yellow Cards", "Yellow cards"], ["Red Cards", "Red cards"], ["Offsides", "Offsides"], ["Goalkeeper Saves", "Saves"]];
  async function matchReport(id) {
    const [d, st] = await Promise.all([s365("game", { gameId: id }), s365("game/stats", { games: id })]);
    const game = d && d.game;
    if (!game) throw new Error("365Scores didn't return this match");
    const hc = game.homeCompetitor, ac = game.awayCompetitor, names = Object.fromEntries((game.members || []).map((m) => [m.id, m.name]));
    const ht = (game.stages || []).find((s) => s.id === 7);
    const events = (game.events || []).filter((e) => ["goal", "disallowed", "red", "yellow"].includes(evType(e))).map((e) => ({
      side: e.competitorId === hc.id ? "home" : "away", minute: e.gameTimeDisplay || "", type: evType(e),
      detail: e.eventType.subTypeName && !/field goal/i.test(e.eventType.subTypeName) ? e.eventType.subTypeName : "",
      player: names[e.playerId] || "", assist: (e.extraPlayers || []).map((p) => names[p]).filter(Boolean)[0] || "",
    }));
    const stats = [];
    for (const [key, label] of REPORT_STATS) {
      const pair = [null, null];
      for (const s of (st && st.statistics) || []) if (s.name === key) pair[s.competitorId === hc.id ? 0 : 1] = s.value;
      if (pair[0] != null || pair[1] != null) stats.push({ label, home: pair[0] ?? "0", away: pair[1] ?? "0" });
    }
    return { id: String(id), home: hc.name, away: ac.name, homeCrest: crest(hc), awayCrest: crest(ac), status: game.statusGroup,
             statusText: game.statusText, clock: game.gameTimeDisplay, score: [Math.max(0, Math.trunc(hc.score) || 0), Math.max(0, Math.trunc(ac.score) || 0)],
             ht: ht && ht.isEnded ? [ht.homeCompetitorScore, ht.awayCompetitorScore] : null, venue: (game.venue || {}).name || "",
             competition: game.competitionDisplayName || "", events, stats };
  }

  // What a 365Scores match event is. Goals are event type 1 only: a goal ruled
  // out by VAR comes as "Goal Disallowed" (type 11) and must not count.
  function evType(e) {
    const t = e && e.eventType, nm = ((t && t.name) || "").toLowerCase();
    if (!t) return null;
    if (t.id === 1) return "goal";
    if (t.id === 11 || /disallow|cancel/.test(nm)) return "disallowed";
    if (nm.includes("red")) return "red";
    if (nm.includes("yellow")) return "yellow";
    if (nm.includes("substitution")) return "sub";
    return null;
  }
  // Team stats for one half: 365Scores' stats filter 6 = 1st half, 8 = 2nd half.
  // {name: [home, away]} as numbers, like the match stats in liveMatch.
  const HALF_FILTER = { 1: 6, 2: 8 };
  async function halfStats(id, half) {
    const st = await s365("game/stats", { games: id, filterId: HALF_FILTER[half] }, 20 * 1000);
    const g = st && (st.games || [])[0], hcId = g && g.homeCompetitor && g.homeCompetitor.id;
    if (!hcId) return null;
    const out = {};
    for (const s of st.statistics || []) {
      const k = s.competitorId === hcId ? 0 : 1;
      (out[s.name] ||= [null, null])[k] = parseFloat(String(s.value).replace("%", "")) || 0;
    }
    return out;
  }
  // A match's goals and cards so far (for the alerts), cached 20 seconds.
  async function gameEvents(id) {
    const d = await s365("game", { gameId: id }, 20 * 1000), game = d && d.game;
    if (!game) return null;
    const hc = game.homeCompetitor, names = Object.fromEntries((game.members || []).map((m) => [m.id, m.name]));
    const nums = Object.fromEntries((game.members || []).map((m) => [m.id, m.jerseyNumber]));
    const photos = Object.fromEntries((game.members || []).filter((m) => m.athleteId).map((m) => [m.id, athletePhoto(m)]));
    // Every player's live numbers, as 365Scores lists them (Minutes, Goals, Total Shots, Tackles Won "1/2 (50%)", …).
    const players = {};
    for (const [side, key] of [["home", "homeCompetitor"], ["away", "awayCompetitor"]])
      players[side] = (((game[key] || {}).lineups || {}).members || []).filter((m) => m.statusText === "Starting" || m.statusText === "Substitute")
        .map((m) => ({ name: names[m.id] || "", num: shirt(nums[m.id]), photo: photos[m.id] || null, starter: m.statusText === "Starting", pos: ((m.position || {}).name) || "",
                       stats: (m.stats || []).map((s) => [s.name, String(s.value)]) }));
    return { status: game.statusGroup, statusText: game.statusText, clock: game.gameTimeDisplay, players,
             events: (game.events || []).map((e) => {
               const type = evType(e);
               return type && { type, side: e.competitorId === hc.id ? "home" : "away", player: names[e.playerId] || "", minute: e.gameTimeDisplay || "",
                                detail: (e.eventType || {}).subTypeName || "" };
             }).filter(Boolean) };
  }


  // startValue/valueStatus/stopValue drove the retired 💰 Value page: they swept every
  // fixture for quoted lines whose price beat HAWK's fair odds, which is the single-leg
  // edge this app's own record says does not predict. priceRows stays on _internals,
  // where it is a debugging handle rather than something the pages read.

  global.HAWK = { LEAGUES, LEAGUE_GROUPS, COMPETITIONS, INTL: [...INTL], MODEL_VERSION, fixtures, match, build, buildOptions, evaluate: evaluateBody, lineups, livePrices, legPrices, setLearning, setTrust, setBookDepth, setEarlyPayout, setPropBook, restFamily, setAim, propEstimate, propKey, refOff, DEAD_PRICE, REF_TO_B365, h2h, learnKey, liveMatch,
                  // one definition of "his form disagrees with the chance", shared
                  // by the builder's leg score and the card's verdict
                  formZ, formPenalty, FORM_SOFT_Z, FORM_HARD_Z,
                  // one definition of "this fixture is a derby", shared by the engine,
                  // the match card and the consistency gate
                  derbyOf, DERBIES, DERBY_CARD_FACTOR, recentGames,
                  // a scan runs a lighter simulation than opening a match does, and the
                  // page says so rather than letting both be called "12,000 sims".
                  // The match page hardcoded "12,000" for a year regardless; from
                  // 2026-12-01 it reads N_SIMS, which is what this is for.
                  N_SIMS, SCAN_SIMS,
                  scores, matchReport, ticketLive, gameEvents, nameSimilarity, kambiLive, tables,
                  /* NOTHING IN THE REPO CALLS ANY OF THESE, NOR legPrices AND
                     livePrices on the first line above. Audited 2026-12-01 across
                     every page and script:

                       startScan / scanStatus / stopScan   — scan the day's card for
                         value. Its only internal caller chain is autoTop and autoBest,
                         which nothing else uses either, so the whole subsystem is
                         unreachable.
                       startMonster / monsterStatus / stopMonster — build an acca
                         across matches. The acca page exists and is hand-built only.
                       halfStats, readLeg, isPlayerText, legPrices, livePrices — four
                         readers and a parser with no caller.

                     They are kept, not deleted: each is a finished feature v1's builder
                     page drove, that page went in c11efe0, and the engine half still
                     works. Deleting them is a decision about what HAWK should do, which
                     is not a decision an audit gets to make quietly. What was wrong was
                     that the file read as though they were in use. */
                  halfStats, readLeg, isPlayerText,
                  startMonster, monsterStatus: () => jobStatus(monster), stopMonster: () => { monster.stop = true; return jobStatus(monster); },
                  startScan, scanStatus: () => jobStatus(scan), stopScan: () => { scan.stop = true; return jobStatus(scan); },
                  meta: () => data("meta.json"),
                  form, cupRounds,
                  _internals: { analyse, buildSquads, simulate, catalogue, autoBuild, evaluate, consensus, fitGoalLambdas, espnLineups, espnSlug: (lg) => ESPN_SLUGS[lg] || null, mfaLineups, mfaName, matchPlayer, playerRows,
                                selectionModel, priceRows, entry: (id) => matches.get(String(id)), liveState, finalMatrix,
                                fitTotalLambda, scoreMatrix, nameSimilarity, bestMatch } };
})(window);
