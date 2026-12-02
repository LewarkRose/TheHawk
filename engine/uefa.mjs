/* UEFA — the first source HAWK has that is not a commercial aggregator.
 *
 * match.uefa.com and matchstats.uefa.com answer a plain unauthenticated GET.
 * No key, no quota, no challenge; verified live 2026-12-02 against finished
 * 2026/27 Champions League matches. That matters less for what it serves than
 * for WHO serves it: UEFA owns this data and publishes it to promote its own
 * competitions, not to sell a feed. Every source HAWK has lost — StatsHub,
 * FotMob — was a commercial aggregator's internal endpoint, and so are the two
 * it still has. This is the only one in a different class.
 *
 * WHAT IT HAS THAT NOTHING ELSE DOES: `tackles` AND `tackles_won`, as two
 * separate fields. 365Scores publishes one string, "2/3", and which half HAWK
 * should read has now produced three contradictory stories in these files and
 * cost one wrong commit. This settles it with a second opinion instead of a
 * fourth story — see uefaCheck in grade.mjs.
 *
 * TWO CALLS PER MATCH, because the statistics payload carries playerId and
 * teamId and NO NAMES. The lineups endpoint supplies both the names and which
 * side a team id is, and the join was 45 of 45 on the match it was built
 * against. A name map built from anything else would be a third club-matching
 * rule; this one comes free with the fixture.
 *
 * A MISSING STAT IS NOT A ZERO. UEFA omits a statistic rather than writing 0 —
 * measured: a goalkeeper has no `tackles` entry at all, not `tackles: 0`. Every
 * read here returns undefined for an absent field and the caller must keep that
 * distinction. Collapsing it is the bug that cost 14,175 cup-prop legs.
 *
 * Fails soft throughout, like espn.mjs: a UEFA outage must never stop a match
 * grading. There is no robots.txt or published term covering automated access
 * here, so permission is undetermined rather than granted. */

const MATCH = "https://match.uefa.com/v5";
const STATS = "https://matchstats.uefa.com/v1";
const HEAD = { "User-Agent": "Mozilla/5.0", "Accept": "application/json" };

// comp.uefa.com/v2/competitions, read 2026-12-02. Women's, youth and futsal
// editions carry their own ids and are deliberately not here.
export const COMPETITIONS = {
  "Champions League": 1,
  "Europa League": 14,
  "Conference League": 2019,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: HEAD });
      if (r.ok) return await r.json();
      if (r.status < 500 && r.status !== 429) return null;
    } catch { /* retry */ }
    await sleep(600 * (i + 1));
  }
  return null;
}

/* UEFA's season year is the year the season ENDS: a match in December 2026 is
   seasonYear 2027. Derived from the kick-off rather than a constant, so this
   does not need editing every July. */
const seasonOf = (t) => { const d = new Date(t); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() + 1 : d.getUTCFullYear(); };

// One list per competition-season per run. A matchday is ~18 fixtures and the
// list is the only way to turn a HAWK fixture into a UEFA match id.
const listCache = new Map();
async function season(compId, year) {
  const key = `${compId}|${year}`;
  if (!listCache.has(key)) {
    const out = [];
    // `offset` is REQUIRED — without it the endpoint 404s rather than defaulting.
    for (let off = 0; off < 400; off += 100) {
      const d = await getJSON(`${MATCH}/matches?competitionId=${compId}&seasonYear=${year}&limit=100&offset=${off}`);
      const rows = Array.isArray(d) ? d : (d && d.data) || [];
      out.push(...rows);
      if (rows.length < 100) break;
    }
    listCache.set(key, out);
  }
  return listCache.get(key);
}

const nameOf = (c) => (c && (c.internationalName || c.displayName)) || "";

/** The UEFA match id for one HAWK fixture, or null.
 *  `similar` is HAWK's own club-name comparison, injected rather than
 *  rewritten — one club-matching rule, so one set of club-matching bugs. */
export async function findMatch(league, kickoffISO, home, away, similar) {
  const compId = COMPETITIONS[league];
  const t = Date.parse(kickoffISO || "");
  if (!compId || !Number.isFinite(t)) return null;
  const rows = await season(compId, seasonOf(t));
  const hits = [];
  for (const m of rows || []) {
    const hn = nameOf(m.homeTeam), an = nameOf(m.awayTeam);
    if (!hn || !an) continue;
    // Both clubs AND the day. Two clubs can meet twice in a season — a group
    // match and a knockout leg — and taking the wrong one would compare two
    // different matches' players and call the difference a disagreement.
    const when = Date.parse(m.kickOffTime && m.kickOffTime.dateTime ? m.kickOffTime.dateTime : m.date || "");
    if (Number.isFinite(when) && Math.abs(when - t) > 6 * 3600e3) continue;
    const score = (similar ? similar(home, hn) : (home === hn ? 1 : 0))
                + (similar ? similar(away, an) : (away === an ? 1 : 0));
    if (score >= 1.2) hits.push({ id: String(m.id), score });
  }
  if (!hits.length) return null;
  const best = Math.max(...hits.map((h) => h.score));
  const top = hits.filter((h) => h.score === best);
  // An ambiguous match is worse than no match — the same rule fotmob.mjs states.
  return top.length === 1 ? top[0].id : null;
}

// The fields HAWK settles on. `tackles` and `tackles_won` are both kept: that
// pair is the reason this module exists.
const FIELD = {
  minutes: "minutes_played_official", goals: "goals", assists: "assists",
  shots: "attempts", sot: "attempts_on_target",
  fouls: "fouls_committed", fouled: "fouls_suffered",
  tackles: "tackles", tacklesWon: "tackles_won",
  offsides: "offsides", saves: "saves",
};

// Values arrive as STRINGS ("1", "30.355"). An absent field stays undefined.
const num = (v) => { if (v == null || v === "") return undefined; const n = +v; return Number.isFinite(n) ? n : undefined; };

/** {home: [{name, id, stats:{...}}], away: [...]} for a finished match, or null.
 *  Needs both endpoints: statistics has the numbers and no names, lineups has
 *  the names and which side each team id is. */
export async function playerStats(matchId) {
  const [lu, st] = await Promise.all([
    getJSON(`${MATCH}/matches/${matchId}/lineups`),
    getJSON(`${STATS}/player-statistics/${matchId}`),
  ]);
  if (!lu || !Array.isArray(st)) return null;
  // An unknown or unplayed match answers 200 with an EMPTY ARRAY. On a match
  // the caller believes is finished that is an error, not an absence, so it
  // returns null and the caller records it as unresolved rather than as a
  // match where nobody did anything.
  if (!st.length) return null;

  const who = new Map();                 // playerId -> {side, name}
  for (const [side, key] of [["home", "homeTeam"], ["away", "awayTeam"]]) {
    const t = lu[key] || {};
    for (const group of [t.field, t.bench]) {
      for (const e of group || []) {
        const p = e && e.player;
        if (p && p.id) who.set(String(p.id), { side, name: p.internationalName || p.clubShirtName || "" });
      }
    }
  }
  if (!who.size) return null;

  const out = { home: [], away: [] };
  for (const row of st) {
    const hit = who.get(String(row.playerId));
    if (!hit || !hit.name) continue;
    const raw = {};
    for (const s of row.statistics || []) if (s && s.name) raw[s.name] = s.value;
    const stats = {};
    for (const [k, uefaName] of Object.entries(FIELD)) {
      const v = num(raw[uefaName]);
      if (v !== undefined) stats[k] = v;          // absent stays absent
    }
    // `played` mirrors espn.mjs: an unused substitute's absence of numbers is
    // not a row of zeros, and counting it as one is what made the FotMob
    // tackles rescue read 14% against a 57% price.
    out[hit.side].push({ id: String(row.playerId), name: hit.name,
                         played: (stats.minutes || 0) > 0, stats });
  }
  return out.home.length || out.away.length ? out : null;
}
