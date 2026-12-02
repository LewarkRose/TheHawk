// HAWK grades itself on every match. Runs in the GitHub Action after
// build_data.py, with this run's site served on 127.0.0.1:8000:
//
//   1. Grades the predictions it saved for matches that have finished: each
//      leg won or lost, using the same code as the Vault (builder/hawk-settle.js).
//   2. Saves HAWK's pre-match chances for every match kicking off in the next
//      6 hours — the same legs the builder offers, from the same engine
//      (builder/engine.js), before any learning adjustment.
//   3. Writes data/graded.json (totals: how often HAWK's chances came true, by
//      market and by chance band) for the builder's learning and the Vault's
//      Track Record, and data/grading/state.json (the predictions still to
//      grade + the totals), which the Action keeps between runs.
//
// Run locally: python -m http.server 8000 --bind 127.0.0.1 (repo root), then
// node engine/grade.mjs
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import * as FotMob from "./fotmob.mjs";
import * as ESPN from "./espn.mjs";
import * as UEFA from "./uefa.mjs";
import * as Archive from "./archive.mjs";
import * as BookDepth from "./bookdepth.mjs";
import { closingChanceFor, closingChancesAll } from "./grade-demargin.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL = process.env.HAWK_LOCAL || "http://127.0.0.1:8000";
const LIVE = process.env.HAWK_LIVE || "https://lewarkrose.github.io/TheHawk";
// How far ahead a prediction is saved. This has to be longer than the longest gap
// between runs, because a match that kicks off inside a gap is never predicted at
// all: no HAWK probability on the Scores page, and nothing to grade afterwards —
// the record simply skips it, which is worse, because it is invisible.
// 6 hours assumed the 3-hourly cron actually ran 3-hourly. It did for two days and
// then GitHub started dropping scheduled runs: measured gaps of 5.6, 4.4, 7.3 and
// 7.1 hours on 3-4 Oct 2026. 14 covers those with room, and costs nothing in
// accuracy — every run overwrites the pending prediction, so the numbers that get
// graded are still the ones from the last run before kick-off. It only means more
// matches analysed per run.
const PREDICT_AHEAD_H = 14, GRADE_AFTER_H = 2.5, GIVE_UP_AFTER_D = 4, KEEP_RECENT = 40;
const BANDS = [[0, 0.2], [0.2, 0.35], [0.35, 0.5], [0.5, 0.65], [0.65, 0.8], [0.8, 0.9], [0.9, 1.01]];
const STATE_FILE = path.join(ROOT, "data", "grading", "state.json");
// One row per graded match, kept for ever — see engine/archive.mjs for why a
// running sum cannot replace it. Same directory as the state above, so it
// inherits the same two recoveries: the Action cache, then the published site.
const ARCHIVE_DIR = path.join(ROOT, "data", "grading", "archive");
const archiveRows = [];

// The browser engine and the settle module, run as they are.
globalThis.window = globalThis;
globalThis.document = { baseURI: `${LOCAL}/builder/` };
for (const f of ["builder/engine.js", "builder/hawk-settle.js"])
  vm.runInThisContext(await readFile(path.join(ROOT, f), "utf8"), { filename: f });
const { HAWK, HawkSettle } = globalThis;
HAWK.setLearning({});   // grade HAWK's own chances, not adjusted ones

// ---------- 🎟 THE TICKETS HAWK OFFERS, RECORDED FOR GRADING LATER ----------
// Every block on this board grades LEGS. Nothing grades a TICKET — which is the
// only number anyone actually bets. A builder's chance is the JOINT chance of its
// legs, which the engine reaches through the simulation rather than by multiplying
// them; `evaluate` reports the difference as `agree`, the joint chance over the
// legs multiplied as if independent. Whether that factor is right has never been
// measured, and the leg blocks cannot measure it: HAWK can be perfect on every
// single leg and still be wrong about how often they land together.
//
// The tickets are captured here because this is the one place the simulation is
// still in memory. A build costs 3-11ms against the 1,319ms the match itself cost,
// so eight of them are free. Grading needs nothing new either: part 1 already
// settles every leg, and a ticket is won when all of its legs are.
//
// RECORDING ONLY. Nothing reads these yet — that is deliberate, so a run can be
// watched before anything depends on it.
// Both focuses, deliberately. Measured on one match: every "Mix" ticket contains a
// player leg, so every one of them carries an ESTIMATED Bet365 price (guessed: 1)
// and dies ungradeable if that player doesn't start. "Match" tickets have no player
// legs at all, a real price on every leg, and still span the same `agree` range
// (0.973-1.272 against Mix's 0.973-1.529). Recording only Mix would have built a
// record that silently skipped thin-lineup matches and could never separate a
// correlation error from a prop-price estimate.
const BUILDER_TARGETS = [2.0, 3.0, 4.5, 7.0], BUILDER_LEGS = [3, 5];
const BUILDER_FOCUS = ["Mix", "Match"], BUILDER_MAX = 12;
function sampleBuilders(id) {
  const out = [], seen = new Set();
  for (const focus of BUILDER_FOCUS) {
    for (const maxLegs of BUILDER_LEGS) {
      for (const target of BUILDER_TARGETS) {
        let t = null;
        // One bad build must not cost the others, nor the prediction itself.
        try { t = HAWK.build({ id: String(id), target, style: "Balanced", maxLegs, focus, picks: "likely" }); }
        catch { continue; }
        if (!t || !(t.p > 0) || !Array.isArray(t.legs) || t.legs.length < 2) continue;
        const ids = t.legs.map((l) => l.id).sort();
        const key = ids.join("|");
        if (seen.has(key)) continue;   // different targets often land on the same ticket
        seen.add(key);
        out.push({ ids, n: ids.length, target, focus, p: +t.p.toFixed(4),
                   agree: t.agree != null ? +t.agree.toFixed(3) : null,
                   b365: t.b365 > 1 ? +t.b365.toFixed(2) : null,
                   check: t.check != null ? +t.check.toFixed(3) : null,
                   guessed: t.guessed || 0 });
        if (out.length >= BUILDER_MAX) return out;
      }
    }
  }
  return out;
}
const newBands = () => BANDS.map(([lo, hi]) => ({ lo, hi, n: 0, p: 0, won: 0 }));
const newTotals = () => ({ matches: 0, legs: 0, byMarket: {}, byKey: {}, byLeague: {}, clvLeague: {}, keyBands: {},
                           recent: [], bands: newBands(), clv: {}, demargin: newDemargin(), builders: newBuilders() });
// Which way of reading a closing price predicts the result best. Three reads of the
// SAME leg (see grade-demargin.mjs) scored against the same outcome, so the only
// difference between the columns is the method. Nothing here changes a price: this
// is the evidence a switch would have to earn, not the switch.
// The BANDS are the only honest way to read these per market. A mean cannot do it:
// both sides of a two-sided market are graded, so said and landed are each forced
// to 1/k — Over and Under average to exactly 50%, home/draw/away to exactly 33.3%,
// whatever the prices were. Run #811 printed six markets reading 50.0/50.0/50.0
// and it was arithmetic, not agreement. Inside a band the mirroring is broken:
// legs the method called 20% are a real set, and what share of them landed is a
// real answer. Binned on the PROPORTIONAL read so all three columns describe the
// same legs; the draw lives in the low bands, which is where they should diverge.
const newDmBands = () => BANDS.map(([lo, hi]) => ({ lo, hi, n: 0, won: 0, qProp: 0, qPower: 0, qShin: 0 }));
const newDemargin = () => ({ ver: 2, n: 0, skipped: 0, prop: 0, power: 0, shin: 0,
                             bands: newDmBands(), byMarket: {} });
const newDmCell = () => ({ n: 0, won: 0, prop: 0, power: 0, shin: 0, qProp: 0, qPower: 0, qShin: 0 });

/* THE DRAW SPLIT — its own block, deliberately, rather than two more columns
   on `demargin`.

   Columns there have to cover identical legs or the comparison is a lie, so
   adding arms means bumping DEMARGIN_VERSION, and that wipes the 7,138 legs
   already recorded. This block starts empty either way; there is no reason to
   take the old record down with it. It re-records prop and power inside
   itself so the four arms here are always over the same legs and comparable
   without ever being read against the older block.

   `byOutcome` is the whole point. The claim being tested is not "power is
   better" — it is that power is better everywhere EXCEPT the draw, which is
   why prop won HAWK's own A/B. Split draw from decisive and the two should
   disagree; pooled, they cancel and say nothing.

   `said` sums alongside the Brier so over- and under-estimation is readable
   directly: said 26.1% against 25.3% landed is a different fact from a Brier
   score, and it is the fact the 2.2-point draw error was measured in. */
const newDsCell = () => ({ n: 0, won: 0,
                           prop: 0, power: 0, d85: 0, d115: 0, d140: 0,
                           saidProp: 0, saidPower: 0, saidD85: 0, saidD115: 0, saidD140: 0 });
const newDrawSplit = () => ({ ver: 1, n: 0, byOutcome: { draw: newDsCell(), decisive: newDsCell() } });
const DS_ARMS = ["prop", "power", "d85", "d115", "d140"];
const DS_SAID = { prop: "saidProp", power: "saidPower", d85: "saidD85", d115: "saidD115", d140: "saidD140" };

// ---------- 💷 THE ONLY BLOCK ON THIS BOARD THAT IS ABOUT MONEY ----------
// Everything else here measures ACCURACY — Brier, calibration, points of
// probability. None of it answers the question the Vault is for: would backing
// this have paid? Those are different. HAWK can beat the market's forecast and
// still lose, because profit has to clear the margin, not the rival forecast.
//
// So: for every leg that closed with a price, what a flat 1 unit on it would
// have returned, binned by the edge HAWK claimed at that price. The question it
// answers is "when HAWK said this was 5% value, was it?" — and nothing in the
// record has ever been able to form that question before.
//
// Two limits, both deliberate, both of which make this HARDER than real life:
//   · it is the CLOSING price, the sharpest number of the day. A price taken
//     hours earlier is usually looser, so a market that pays here is a market
//     that would have paid more. A market that fails here might still have.
//   · these are SINGLE legs. A single carries maybe 5-7% margin where a builder
//     compounds to 12-38%, so this is the kindest possible shape. If no market
//     clears here, no builder built from it can.
// Neither can be fixed by trying harder: closing prices are deleted when the
// fixture drops out, which is why this has to accrue forward and cannot be
// backfilled. Same trap as the corner lines.
const EV_BANDS = [[-9, -0.10], [-0.10, -0.05], [-0.05, -0.02], [-0.02, 0.02],
                  [0.02, 0.05], [0.05, 0.10], [0.10, 9]];
const newEvCell = () => ({ n: 0, won: 0, stake: 0, back: 0, said: 0, q: 0 });
const newEv = () => ({ ver: 1, n: 0, minEdge: 0.02,
                       bands: EV_BANDS.map(([lo, hi]) => ({ lo, hi, ...newEvCell() })),
                       byMarket: {} });

// ---------- PHASE 1b: GRADING THE TICKET, NOT THE LEG ----------
// Every other block here grades LEGS. Nothing grades a TICKET, which is the only
// thing anyone actually bets. HAWK can be perfect on every leg and still wrong
// about how often they land together — and `agree`, the factor that turns several
// leg chances into one ticket chance, has never been measured at all.
//
// It matters right now: over 229 of the user's own tickets, 76 won against 59.8
// expected (z +2.5), which is what a too-harsh `agree` would look like. But those
// tickets cluster by match and cannot settle it. This does, from every match HAWK
// rates, bet or not.
//
// MUST be graded in the same pass that settles the legs: grade.mjs deletes
// state.pending[id] the moment a match is graded, and the recorded tickets go with
// it. There is no history to come back for.
//
// `byAgree` is the block that settles the question. `byWorth` answers a different
// one — whether the builder's "worth it" check is too harsh — by putting p x b365
// against what the ticket really returned.
// Bump when the tickets HAWK OFFERS change; resets this block alone.
//   2 — 2026-10-23. autoBuild's leg score now carries a form penalty: a player leg
//       HAWK rates well above the man's own last 6+ games is demoted (×0.85, or
//       ×0.7 past 35 points). The 894 tickets recorded under v1 were chosen by a
//       scorer that could not see form at all, so they describe a builder that no
//       longer exists — and byAgree/byLegs read off them would be measuring it.
const BUILDER_VERSION = 2;
const TICKET_BANDS = [[0, .1], [.1, .2], [.2, .3], [.3, .4], [.4, 1.01]];
const AGREE_BANDS = [[0, 1.05], [1.05, 1.15], [1.15, 1.35], [1.35, 99]];
const newCell = () => ({ n: 0, p: 0, won: 0, stake: 0, back: 0 });
/* `vault` is the SAME tickets settled the way the Vault settles: Early Payout
   and Sub On Play On both on. Without it this record was graded under stricter
   rules than the bets it is the control for — the Vault settles with
   {earlyPayout, subOn} (assets/hawk-alerts.js) — so every comparison between
   HAWK's own builders and Lewzu's was biased in the same direction as the
   selection edge it is supposed to test. Measured 2026-10-26: his tickets came
   in +7.6 points over HAWK's chance at 3+ legs while HAWK's own came in at
   −0.2, and the rules asymmetry was the last thing that could explain it.

   Kept BESIDE the raw figures, not instead of them. Raw is what the model
   said; this is what Bet365 would have paid out on. byKey is untouched and
   stays raw on purpose — see the note at DOES THE LEARNING HELP.

   BUILDER_VERSION is deliberately NOT bumped: the 1,878 tickets already in the
   record are the control, and throwing them away to add a column would cost
   more than the column is worth. So `vault` starts counting later than `n`,
   and it carries its OWN `p` for exactly that reason — compare vault.won
   against vault.p, never against the record's `p`, or you are reading a win
   count from one window against a chance total from a longer one. That is the
   mistake byLeague already made once. */
/* `stake` and `back` were NOT in here, and they are created lazily with
   `B.stake = (B.stake || 0) + 1`. Object.assign(B, newBuilders()) only
   overwrites keys the source HAS — so every BUILDER_VERSION bump restarted
   n, won, p, byLegs and byOpen while those two kept counting, and the
   "back per 1 staked" headline silently mixed two different builders.

   Published proof, found 2026-12-01 by audit: tickets.n was 11,555 against
   tickets.stake 12,849. `stake` can only increment in the same iteration as
   `B.n++`, so stake > n is arithmetically impossible inside one era — the
   extra ~1,294 were v1 tickets. Declaring them here makes the reset total. */
const newBuilders = () => ({ stake: 0, back: 0,
  ver: BUILDER_VERSION, n: 0, won: 0, p: 0, matches: 0, skipped: 0, clamped: 0,
  vault: { n: 0, won: 0, p: 0, byLegs: {} },
  byLegs: {}, byOpen: {}, byFocus: {},
  byChance: TICKET_BANDS.map(([lo, hi]) => ({ lo, hi, ...newCell() })),
  byAgree: AGREE_BANDS.map(([lo, hi]) => ({ lo, hi, ...newCell() })),
  byWorth: {},
});
// Staked flat at 1 unit so `back` is directly comparable across bands: a band's
// return per unit is back/stake, and 1.00 means it broke even at Bet365's price.
const tickTally = (c, p, won, b365) => {
  if (!c) return;
  c.n++; c.p = +(c.p + p).toFixed(4); if (won) c.won++;
  if (b365 > 1) { c.stake++; if (won) c.back = +(c.back + b365).toFixed(3); }
};

// ---------- HAWK AGAINST THE CLOSING LINE ----------
// Every other block here asks whether HAWK's chances are honest. This one asks the
// only question that decides whether they are worth money: on the same leg, is HAWK
// a better forecaster than Bet365's own closing price?
//
// Being well calibrated does not pay. HAWK is already within a point almost
// everywhere and the bets still run at about -12% expected, because the price moves
// with the model. Beating the CLOSE is the thing that doesn't — the closing line is
// the best forecast anyone has of a match, so beating it consistently is an edge,
// and it shows up in a few hundred legs instead of the thousands of BETS an ROI
// needs. See Match Shots on Target: +2 points over 7,000 legs and holding, which is
// either a real edge or a market that already knows. This is what tells them apart.
//
// Brier score, lower is better: mean (chance - outcome)^2. Scored for HAWK and for
// the market on exactly the same legs, so the pair is comparable even though the
// mix of legs changes over time.
//
// The closing price is DE-MARGINED first. A raw 1/price is inflated by the
// bookmaker's cut, which would hand HAWK a win it hasn't earned — so every option
// at that line is read, the implied chances are summed, and each is divided by the
// total. Legs where only one side closed are counted separately and left out of the
// comparison rather than scored with the margin still in.
// The de-margining itself lives in grade-demargin.mjs, so engine/smoke.mjs can test
// the very code this runs rather than a copy of it. See that file for why Double
// Chance needed its own treatment and what it cost while it didn't have one.
function closingChance(leg, f) {
  const b = HawkSettle.bookLine(leg.id);
  if (!b || !f.closing) return null;
  const opts = f.closing[`${b[0]}|${b[1]}`];
  if (!opts) return null;
  const q = closingChanceFor(b[0], opts, b[2]);
  if (q == null) return null;
  // `all` carries the same prices read the other two ways, or null where they
  // cannot be compared fairly. q itself is untouched — the live read is the one
  // this function has always returned.
  return { q, demargined: Object.values(opts).filter((v) => v > 1).length >= 2,
           price: opts[b[2]],
           all: closingChancesAll(b[0], opts, b[2]) };
}
// Upset radar record, per level (Low … Very high): how often the favourite
// really failed to win / the underdog won, against what the radar said.
const newUpsets = () => ["Low", "Medium", "High", "Very high"].map((label, level) =>
  ({ level, label, n: 0, saidFail: 0, failed: 0, saidDog: 0, dogWon: 0 }));
// The same record, but split by the WEIGHT OF THE SIGNALS rather than the level.
// The level can't answer the question that matters, because it's built partly out
// of HAWK's own probability — `score = net + (probs[dog] - 0.2) * 5` — so a level
// bucket agreeing with the result mostly says the probabilities are calibrated,
// which we already know. The open question is whether the signals the model never
// sees (rotation, missing regulars, money moving, Polymarket, rest) carry anything
// BEYOND the probability. That shows up as a residual: inside a band, compare what
// HAWK said to what happened. If strong upset signals mean the favourite fails more
// often than HAWK's own number said, the signals are worth feeding into the model.
// If every band sits on zero, the radar really is only a display and this can rest.
const NET_BANDS = [[-99, -0.5, "Points to the favourite"], [-0.5, 0.5, "Nothing either way"],
                   [0.5, 1.5, "Some upset signals"], [1.5, 99, "Strong upset signals"]];
const newUpsetNet = () => NET_BANDS.map(([lo, hi, label]) => ({ lo, hi, label, n: 0, saidFail: 0, failed: 0 }));
// How many corners / cards / shots on target / tackles HAWK EXPECTED against how many
// there were. The leg board can only ever say a market is off by so many points of
// probability, which is a symptom: it cannot tell a wrong average from a wrong spread,
// and it cannot be turned back into "expect 4% fewer corners". Worse, the inputs behind
// an expectation do not survive the match — the bookmakers' corner lines, which the
// total is 70% built from, are deleted at full time, and a finished fixture drops out
// of fixtures.json, so no amount of digging afterwards can reconstruct what HAWK said.
// Recording the expectation up front is the only way these become measurable, and it
// is kept per league because a constant tuned on one competition has twice now failed
// to hold in another.
// Tackles are the reason this exists. StatsHub's `totalTackle` is challenges MADE —
// the same thing the lines settle on, confirmed against 365Scores over 405
// player-matches — yet TACKLE_SCALE multiplies it by 1.4 on the stated grounds that it
// counts tackles won. Three attempts to measure the right figure gave 1.0, 1.22 and
// 1.56 depending on the sample, so the constant stays where it is until the record
// here says what it should be, measured on the legs actually being graded. Rates are
// applied to the minutes each player REALLY played, so this tests the rate alone and
// never HAWK's guess at who would start.
// `spread` is the second half of the question, and the half sums alone can never
// answer. n/exp/act say whether the AVERAGE is right; they are silent on whether
// HAWK is right about how much football VARIES — and a ladder that rotates, like
// Match Shots on Target's, has exactly two possible causes that look identical
// from every other block on this board:
//
//   1. the spread WITHIN a match is too tight — the simulation draws shots on
//      target from a plain Poisson (engine.js:1612) while corners and cards get
//      a dispersion multiplier, so football may simply be messier than it thinks;
//   2. HAWK SEPARATES matches too much — saying 7 for one game and 12 for
//      another when both were really near 9.4.
//
// Three more sums split them, because together they give the variance of what
// HAWK said, the variance of what happened, and the covariance:
//
//   beta = cov / var(exp)            under 1 means HAWK over-separates, and beta
//                                    IS the factor to shrink its means by
//   v    = resid / mean(act)         over 1 means real over-dispersion, and v IS
//                                    the OVERDISP term the stat is missing
//
// Kept in its own counter rather than bumping a version: n/exp/act already hold
// 1,705 matches of level evidence that took months to gather and is still true.
// This starts at zero beside it and costs that record nothing.
const newSpread = () => ({ n: 0, exp: 0, act: 0, exp2: 0, act2: 0, sq: 0 });
const newStat = () => ({ n: 0, exp: 0, act: 0, spread: newSpread() });
const fitStat = (league, stat, exp, act) => {
  /* `act >= 0` DOES NOT REJECT null. `null >= 0` is true in JavaScript — the
     relational operators coerce, unlike the equality ones — so every match
     whose feed carried no total was recorded as having had ZERO of them.

     pairSum() returns null by design for exactly this case, and the archive
     row three hundred lines down stores it as null honestly. Only this guard
     let it through, where it then added a full exp^2 to the spread sum and a
     zero to the actuals.

     Found 2026-12-01 by audit. Published proof: Coupe de France shots on
     target read n 14, expected 13.56 a match, ACTUAL 0.00. And corners, cards
     and sot each had n exactly 1947 — no match had ever been excluded for a
     missing actual, which is impossible across leagues that publish no SoT.

     statFit is the block OVERDISP and TACKLE_SCALE would be tuned from, so
     this corrupted the level and the beta/v spread decomposition at once. */
  if (!(exp > 0) || typeof act !== "number" || !Number.isFinite(act) || act < 0) return;
  for (const key of [league, "ALL"]) {
    const b = ((T.statFit ||= {})[key] ||= {});
    const s = (b[stat] ||= newStat());
    s.n++; s.exp = +(s.exp + exp).toFixed(3); s.act = +(s.act + act).toFixed(3);
    const v = (s.spread ||= newSpread());
    v.n++;
    v.exp = +(v.exp + exp).toFixed(3); v.act = +(v.act + act).toFixed(3);
    v.exp2 = +(v.exp2 + exp * exp).toFixed(3); v.act2 = +(v.act2 + act * act).toFixed(3);
    v.sq = +(v.sq + (act - exp) * (act - exp)).toFixed(3);
  }
};
// 500 matches, not 200. Beta is a regression slope and it is NOISY: a test that
// planted 0.847 read it back as 0.93 on 900 matches, which is about 1.7 standard
// errors and perfectly ordinary. Its error bar is published with it for the same
// reason — at this sample "93%" and "100%" are frequently the same reading, and
// a bare number invites a constant being tuned to noise. That has already cost
// this project once, in TACKLE_SCALE.
const SPREAD_MIN = 500;
/** The decomposition, or null while there is too little to read. */
const spreadFit = (v) => {
  if (!v || v.n < SPREAD_MIN) return null;
  const n = v.n, mExp = v.exp / n, mAct = v.act / n;
  const varExp = v.exp2 / n - mExp * mExp;
  const varAct = v.act2 / n - mAct * mAct;
  // Sum(act*exp) falls out of the three sums already held.
  const cov = ((v.act2 + v.exp2 - v.sq) / 2) / n - mExp * mAct;
  if (!(varExp > 1e-9) || !(mAct > 0)) return null;
  const beta = cov / varExp;
  const resid = varAct - (cov * cov) / varExp;   // what HAWK's means cannot explain
  const se = resid > 0 ? Math.sqrt(resid / (n * varExp)) : 0;
  return { n, mExp: +mExp.toFixed(2), mAct: +mAct.toFixed(2),
           beta: +beta.toFixed(3), se: +se.toFixed(3), v: +(resid / mAct).toFixed(3),
           // Only call separation wrong when it is wrong by more than it is uncertain.
           sure: Math.abs(beta - 1) > 2 * se,
           ratio: +((v.sq / n) / mAct).toFixed(3) };
};
// 365Scores writes a tackle count as "2/3 (66.7%)": won out of made. The lines settle
// on made, so that is the denominator — the same reading hawk-settle.js uses.
const tacklesMade = (v) => { const m = /^(\d+)\s*\/\s*(\d+)/.exec(String(v ?? "")); return m ? +m[2] : null; };
// ---------- DOES THE LEARNING HELP? ----------
// The app corrects a market's chances by what the graded record says (see
// computeLearning in builder/index.html, which merges graded.json's byKey into a
// log-odds shift). The record itself is graded RAW, deliberately, so byKey measures
// the model and not model-plus-correction. The consequence nobody had noticed: the
// corrections have been applied live for weeks and NOTHING has ever measured whether
// they help. A market reading +2.4 on the board may be perfectly corrected in the
// app, or over-corrected, and the board cannot tell you which.
//
// So grade every leg twice. Once at its raw chance, once at the chance the live app
// would have shown — using the shift computed from the record AS IT STOOD BEFORE
// this match, which is what was live at the time. Brier score decides: lower is
// better, and the difference between the two is the value of the learning.
//
// Not identical to the app: computeLearning also folds in Lewzu's own settled bets,
// which this cannot see. So this measures the graded half of the correction, which
// is the overwhelming majority of it (314,131 legs of 314,131 on 2026-10-22).
const AB_VERSION = 1;
const LEARN_MIN = 30, LEARN_SHRINK = 60, LEARN_CAP = 0.6;
const lgit = (p) => Math.log(p / (1 - p));
const ilgit = (x) => 1 / (1 + Math.exp(-x));
const newAB = () => ({ ver: AB_VERSION, n: 0, shifted: 0, rawBrier: 0, adjBrier: 0, byKey: {} });
// The same formula computeLearning uses, read off the record in hand.
// A shift is ONE number, so it can only move a market's whole curve up or down.
// Against a market whose ladder ROTATES it fixes the middle and makes both ends
// worse — which is not a theory, it is Match Shots on Target. 14,611 legs
// reading +4.81 at the bottom of the ladder and -3.43 at the top, every total
// line inside ±1.5, and Under mirroring it. That is a curve too STEEP, not one
// too high, and the A/B refused the shift for it (-1.85 Over, -1.97 Under). The
// gate was right. It had been handed the wrong tool.
//
// So: a slope as well, fitted on that market's own ladder and pivoted on its own
// mean log-odds, which keeps the two orthogonal — the shift moves the level, the
// slope changes the steepness, and slope = 1 is exactly what shipped before.
//
// This does NOT claim to know WHY a market rotates. A count distribution that is
// too narrow and a per-match mean that is too spread out look identical from
// here, and statFit cannot separate them because it keeps only sums. That
// question is still open and its answer belongs in the model, not in this table.
// What this does is stop the correction layer being structurally unable to
// describe the error it can already see.
const SLOPE_MIN_BANDS = 4, SLOPE_MIN_N = 200, SLOPE_SHRINK = 4000, SLOPE_CAP = 0.3;
function fitSlope(key, pivot) {
  const rows = (T.keyBands || {})[key];
  if (!Array.isArray(rows)) return 1;
  const pts = [];
  let N = 0;
  for (const b of rows) {
    if (!b || !(b.n >= SLOPE_MIN_N)) continue;
    const said = b.p / b.n, got = Math.min(Math.max(b.won / b.n, 0.02), 0.98);
    if (!(said > 0.001 && said < 0.999)) continue;
    pts.push([lgit(said), lgit(got), b.n]); N += b.n;
  }
  // Fewer than four usable rungs is not a ladder, it is two points and a hope.
  if (pts.length < SLOPE_MIN_BANDS) return 1;
  // Weighted least squares FORCED through (pivot, pivot): a one-parameter fit,
  // because the level is the shift's job. Fitting an intercept here as well
  // would have the two corrections quietly arguing about the same number.
  let sxx = 0, sxy = 0;
  for (const [x, y, w] of pts) { const dx = x - pivot; sxx += w * dx * dx; sxy += w * dx * (y - pivot); }
  if (!(sxx > 0)) return 1;
  const raw = sxy / sxx;
  if (!isFinite(raw)) return 1;
  const shrunk = 1 + (N / (N + SLOPE_SHRINK)) * (raw - 1);
  return Math.max(1 - SLOPE_CAP, Math.min(1 + SLOPE_CAP, shrunk));
}
/** Rotate about the market's own mean, then shift. A bare number is the old
 *  shift-only table and still works, so nothing breaks on an older deploy. */
const applyFit = (p, f) => {
  if (!f) return p;
  if (typeof f === "number") return ilgit(lgit(p) + f);
  const pivot = f.pivot || 0;
  return ilgit((f.slope ?? 1) * (lgit(p) - pivot) + pivot + (f.shift || 0));
};
function learnShifts() {
  const out = {};
  for (const [key, g] of Object.entries(T.byKey || {})) {
    if (!g.n || g.n < LEARN_MIN) continue;
    const said = g.p / g.n;
    if (!(said > 0 && said < 1)) continue;
    const got = Math.min(Math.max(g.won / g.n, 0.02), 0.98);
    const pivot = lgit(said);
    const s = Math.max(-LEARN_CAP, Math.min(LEARN_CAP, (g.n / (g.n + LEARN_SHRINK)) * (lgit(got) - pivot)));
    const slope = fitSlope(key, pivot);
    if (Math.abs(s) >= 0.02 || Math.abs(slope - 1) >= 0.02)
      out[key] = { shift: +s.toFixed(4), slope: +slope.toFixed(4), pivot: +pivot.toFixed(4) };
  }
  return out;
}
// ---------- WHICH CORRECTIONS ARE ALLOWED OUT ----------
// learnShifts() above is the MEASUREMENT: every key the record can shift, ungated.
// That is deliberately what abTally grades, so evidence keeps accruing for keys
// that are NOT live — gate the measurement too and an excluded market would stop
// collecting the very number that could let it back in, and be frozen out forever.
//
// liveShifts() is the CORRECTION: only the keys whose own walk-forward A/B has
// watched the shift actually help. Nothing is hand-listed. A market earns its
// correction and loses it again on the same number, which is the point — the
// record decides, not a constant somebody tuned.
//
// Why gate at all: over 385,914 graded legs the ungated correction is worth
// +1.71 per 10k, but that is +70.05 Brier units from the markets it helps NET OF
// -3.90 from markets where it is pure thrash. Two examples of the thrash:
// Player Tackles is -6.39 on its own (its input is known wrong — 365Scores' field
// is challenges MADE, not won), and Match Shots on Target is -3.58 across the
// pair. Gated, the same record reads +1.98 per 10k.
//
// Do NOT read "two-sided markets can't be miscalibrated" into this. Each side is
// separately learnable and learnKey splits them for exactly that reason; it is
// only the PAIR'S SUM that is 0.00 by construction, because Over and Under are
// mirrors. Match SoT Over really is low. The shift fitted to it still loses, and
// the only honest reason to withhold it is that measurement, not a story.
/* THE OLD BAR GOT EASIER THE MORE LEGS A MARKET HAD.

   It was `LIVE_MIN_GAIN = 0.5` compared against `c.raw - c.adj`, and those two
   are running SUMS of squared error, not means. So the bar was a fixed half a
   Brier point however many legs it took to collect:

     Player Fouls Committed  62,409 legs -> needed 0.00000801 a leg
     a market at the floor      500 legs -> needed 0.00100000 a leg

   125x stricter on the thin market, which is backwards: more evidence should
   buy more confidence, not a lower bar. Read off the live board 2026-12-02,
   eight of the ten corrections then in force were enormous and two were not:

     Player Fouls Won      59,331 legs  +37.98   13.2 sigma
     Player Fouls Committed 62,409      +30.98   12.7
     Player Shots          56,768       +14.43    9.6
     Player Tackles        37,920       +22.74    8.3
     Player Shots on Target 32,386       +5.87    7.2
     Score or Assist       21,636        +6.50    3.7
     To Score at Any Time  16,489        +4.17    3.0
     Player to Assist      17,233        +2.47    2.8
     Corners · Under       17,728        +0.95    0.98  <-- live on noise
     Corners · Over        17,035        +0.87    0.87  <-- live on noise

   So the test is now the gain NEXT TO ITS OWN NOISE. Each leg contributes
   (q-o)^2 - (p-o)^2 = (q-p)(q+p-2o); the only term that varies much is the
   outcome, so the per-leg spread is about 2|q-p|sqrt(p(1-p)) and the sum of n
   of them has that times sqrt(n). Every quantity is already stored -- `said`
   and `adjSaid` give the mean |q-p|, `said` gives p-bar -- so this needs no new
   recording and NO AB_VERSION bump, which matters: bumping it throws away all
   589,739 legs of evidence and every correction goes dark until it refills.

   THREE sigma, not two, because the estimate above assumes legs are
   independent and they are not: a market like Player Fouls Won carries about
   22 legs a match, all reading the same match's fouls, so the true spread is
   wider than this and every sigma here is generous. Three is where a market
   that only just passes is probably nearer one and a half. It costs a missed
   improvement; the other way round moves prices on noise.

   LIVE_MIN_N stays. A ratio alone would let a 40-leg market through on a
   fluke, and the floor is the cheaper half of the answer. */
const LIVE_MIN_N = 500, LIVE_MIN_SIGMA = 3;
// The slope's own bar, still absolute -- see the note at slopeOk below for why
// it cannot use the ratio yet. Named rather than written 0.5 twice: the gate
// and the line that prints which rows would pass have to agree, and when they
// were two literals one of them was a reference to a constant this commit had
// already deleted. It would have thrown on the first run that reached it.
const SLOPE_MIN_GAIN = 0.5;
/* The spread of `raw - adj` if the shift did nothing. Returns 0 when the shift
   is a no-op (then there is nothing to prove and nothing to let out) or when
   the cell is empty. */
const abSigma = (c) => {
  if (!c || !(c.n > 0)) return 0;
  const pbar = (c.said || 0) / c.n;
  if (!(pbar > 0 && pbar < 1)) return 0;
  const dbar = Math.abs((c.adjSaid || 0) - (c.said || 0)) / c.n;
  return 2 * dbar * Math.sqrt(pbar * (1 - pbar) * c.n);
};
// Does the SLOPE help, on top of the shift that is already out? Graded in its
// own block so the shift's 385,914 legs of evidence survive untouched. Three
// readings of the same leg: raw, shift only, shift and slope.
const newSlopeAB = () => ({ ver: 1, n: 0, byKey: {} });
function slopeTally(fits, leg, w) {
  const p = leg.p;
  if (!(p > 0 && p < 1)) return;
  const key = (HAWK.learnKey && HAWK.learnKey(leg.id, leg.market)) || "";
  const f = key && fits[key];
  if (!f || typeof f !== "object") return;
  const S = (T.slopeAB ||= newSlopeAB());
  const o = w ? 1 : 0;
  const qs = ilgit(lgit(p) + (f.shift || 0)), qb = applyFit(p, f);
  S.n++;
  const c = (S.byKey[key] ||= { n: 0, raw: 0, shift: 0, both: 0, won: 0, said: 0, slope: 1 });
  c.n++; if (w) c.won++;
  c.raw = +(c.raw + (p - o) ** 2).toFixed(4);
  c.shift = +(c.shift + (qs - o) ** 2).toFixed(4);
  c.both = +(c.both + (qb - o) ** 2).toFixed(4);
  c.said = +(c.said + p).toFixed(4);
  c.slope = f.slope ?? 1;   // the slope in force when this leg was graded
}
// WHICH MARKETS THE BUILDER SHOULD PREFER, which is a different question from
// which get corrected. setTrust has existed since the rebuild, is exported, and
// nothing has ever called it — so `trust` was permanently {} and the scoring
// line `t = trust[...] || 1` weighed a market HAWK is reliably wrong about
// exactly the same as one it is reliably right about. Lewzu spotted it from the
// outside, watching the builder offer legs it had no business trusting.
//
// It must NOT be "how wrong is this market": the shift above already corrects
// that, and demoting a market as well would charge it twice for one sin. What
// is left after the correction is the useful signal — markets where we have
// plenty of evidence and the correction makes them WORSE. Something is wrong
// there that we cannot yet describe, so the builder should reach for them last.
//
// The threshold is not a new one. A market is distrusted exactly when it fails
// the correction gate FOR BEING HARMFUL rather than for being unproven: the
// same n and the same half Brier unit, with the sign flipped. On today's record
// that is Player Tackles, both Match SoT sides, both Total Cards sides and
// Player to be Booked — six, all of them markets the board already flags.
//
// A nudge, not a ban, per the builder's own note about form: the weight
// multiplies the joint chance in the default score and is subtracted in value
// mode, demoting a leg behind an equal rival without removing it from the card.
//
// 0.8 rather than 0.9, and the reason is a measurement rather than a taste.
// Built against Croatia v Czechia at four target prices, 0.9 changed NOTHING —
// the same legs, the same distrusted Match SoT leg still in the ticket. A nudge
// that cannot change a decision is not a nudge, it is decoration, and shipping
// it would have told the ledger nothing in a fortnight's time. 0.8 is the first
// weight that actually re-orders a real card, and it is still not a ban: at a
// target of 10.0 the distrusted leg survives even at 0.25, because nothing else
// reaches the price, which is exactly what should happen.
//
// That rationale is weak and worth saying so — it is the smallest value that
// satisfies the design intent on one card, not a fitted constant. The money
// ledger is the judge, and if it says this hurts, the number goes back to 1.
const TRUST_WEIGHT = 0.8;
function liveShifts(fits) {
  const ab = (T.ab || {}).byKey || {};
  const sab = ((T.slopeAB || {}).byKey) || {};
  const live = {}, held = [];
  for (const [key, f] of Object.entries(fits)) {
    const c = ab[key];
    const gain = c ? +(c.raw - c.adj).toFixed(2) : 0;
    const sd = abSigma(c);
    const sigma = sd > 0 ? +(gain / sd).toFixed(2) : 0;
    if (c && c.n >= LIVE_MIN_N && sd > 0 && sigma >= LIVE_MIN_SIGMA) {
      // The slope rides out only on its own evidence — the same bar again, read
      // off the block that grades it against the shift it would replace. Until
      // then the published slope is 1, which is exactly today's correction.
      const s = sab[key];
      /* The slope keeps an absolute bar for now, deliberately. slopeTally
         stores {shift, both} and no said/adjSaid, so the spread above cannot be
         computed for it without a new field and a version bump that would throw
         its evidence away. It has never published a slope other than 1, so
         nothing is live on the weaker test; tighten it when it first would. */
      const sGain = s ? +(s.shift - s.both).toFixed(2) : 0;
      const slopeOk = !!(s && s.n >= LIVE_MIN_N && sGain >= SLOPE_MIN_GAIN);
      live[key] = { shift: f.shift, slope: slopeOk ? f.slope : 1, pivot: f.pivot,
                    ...(slopeOk ? {} : { slopeHeld: f.slope, slopeN: s ? s.n : 0, slopeGain: sGain }) };
    } else held.push({ key, n: c ? c.n : 0, gain, sigma });
  }
  held.sort((a, b) => b.n - a.n);
  // Distrusted = enough evidence, and the correction demonstrably hurts.
  const trust = {};
  // The same scaling, mirrored. On the old absolute bar a big market was called
  // harmful on a trivially negative sum -- Player to be Booked read -1.51 over
  // 21,641 legs, which is well inside its own noise -- and that verdict sets
  // trust to 0.8, telling the auto-builder to reach for the market last.
  for (const h of held) if (h.n >= LIVE_MIN_N && h.sigma <= -LIVE_MIN_SIGMA) trust[h.key] = TRUST_WEIGHT;
  return { live, held, trust };
}
function abTally(shifts, leg, w) {
  const p = leg.p;
  if (!(p > 0 && p < 1)) return;
  const A = (T.ab ||= newAB());
  if ((A.ver || 1) !== AB_VERSION) Object.assign(A, newAB());
  const key = (HAWK.learnKey && HAWK.learnKey(leg.id, leg.market)) || leg.market;
  const sh = shifts[(HAWK.learnKey && HAWK.learnKey(leg.id, leg.market)) || ""];
  // SHIFT ONLY, deliberately, now that learnShifts also returns a slope. This
  // block holds 385,914 legs of evidence and it is what gates the nine live
  // corrections; change what "adjusted" means here and all of it has to be
  // thrown away and every correction goes dark until it refills. The slope is
  // graded in its own block (slopeTally) against this same shift, so it earns
  // its way out on its own number without disturbing anything already working.
  const q = sh ? ilgit(lgit(p) + (typeof sh === "number" ? sh : sh.shift || 0)) : p;
  const o = w ? 1 : 0;
  A.n++; if (sh) A.shifted++;
  A.rawBrier = +(A.rawBrier + (p - o) ** 2).toFixed(4);
  A.adjBrier = +(A.adjBrier + (q - o) ** 2).toFixed(4);
  const c = (A.byKey[key] ||= { n: 0, raw: 0, adj: 0, said: 0, adjSaid: 0, won: 0 });
  c.n++; if (w) c.won++;
  c.raw = +(c.raw + (p - o) ** 2).toFixed(4);
  c.adj = +(c.adj + (q - o) ** 2).toFixed(4);
  c.said = +(c.said + p).toFixed(4);
  c.adjSaid = +(c.adjSaid + q).toFixed(4);
}

// ---------- THE SECOND SOURCE ----------
// Every player leg HAWK settles rests on one feed. FotMob is read alongside it and
// RECORDED — never applied. See engine/fotmob.mjs for why it cannot reach the app,
// and for the day's measurement that says the two agree.
//
// Recorded rather than used on purpose. Folding FotMob into settlement would start
// grading the tackles legs 365Scores is silent on, and those are not a random
// sample — they are the players who made a tackle without winning one, so the
// low-count end. Adding them shifts Player Tackles' byKey record, which the builder
// applies as a correction. Measure what it would do first, then decide.
// 2 — 2026-10-23. `said` was added a run after the counters it had to be divided
// BY, so it accumulated over a handful of legs while `settleable` carried every leg
// since the block began. The ratio read 0.7% per leg, which is impossible —
// MIN_LEG_P is 0.04, so nothing HAWK prices can sit under 4% — and `saidWon` came
// out null, which is NaN from `undefined + number`. Both are the same mistake: a
// numerator and a denominator that do not count the same thing. The block restarts
// so every field begins together, and each sum now carries its own count.
//   3 — 2026-10-24. Added `graded`: the tackles legs that DID settle, over the same
//       matches as the discarded ones. v2 could only set 616 discarded legs against
//       Player Tackles' all-time byKey, which spans every match ever graded — the
//       same mismatched-denominator trap, a third time. Reset so both halves start
//       together and the pair is finally comparable.
//   4 — 2026-10-24, same day, because v3 answered the question and the answer was
//       not believable. Over 54 matches it read: discarded legs said 56.7% and
//       landed 14.3%, against graded legs saying 62.2% and landing 54.6%. A
//       42-point miss on one half and 8 on the other cannot both describe the same
//       market. It was not a units mismatch — where both feeds name a player's
//       tackles they agree on 570 of 579 — it was WHO was being counted. A leg
//       became `settleable` the moment the second source had any tackles number,
//       zero included, and zero was then scored as a LOSS. But 678 of 860
//       second-source-only readings were zero, and the two feeds disagreed about
//       minutes for 733 of 1,439 players, so most of those zeros are players who
//       never came on. At Bet365 an absent player VOIDS the leg; it does not lose
//       it. So v3 was measuring absences and calling them bad prices. v4 requires
//       real minutes from the second source before a leg counts, and records the
//       exclusions in `noMinutes` so the explanation can be checked rather than
//       assumed: if that counter lands near the settleable one, this was the cause.
/* 5 (2026-12-01): the rescue's two halves were counted over different sets of
   matches -- `graded` in the main leg loop, which sees every graded match, and
   `saidN` inside crossCheck, which returns before counting anything when
   FotMob cannot find the fixture. Everything counted under 4 mixed them. */
const SOURCE_VERSION = 5;
const SRC_FIELDS = ["shots", "sot", "tackles", "fouled", "fouls", "offsides", "saves", "minutes"];
const newSources = () => ({
  ver: SOURCE_VERSION, matches: 0, resolved: 0, ambiguous: 0, players: 0, unmatched: 0,
  // per field: compared both ways, how often they differ, total absolute gap, and
  // how often one side has a number the other simply does not publish.
  fields: Object.fromEntries(SRC_FIELDS.map((k) => [k, { n: 0, differ: 0, gap: 0, only365: 0, onlyFM: 0, silentNonZero: 0 }])),
  // Tackles legs HAWK could not grade, and what FotMob would have done with them.
  //
  // `said` is the number that decides whether this matters. The first live run found
  // 228 settleable legs of which only 30 would have won — a 13% strike against the
  // 57.7% Player Tackles shows on the board. If HAWK's chance on those legs was also
  // low, they are cheap legs it priced correctly and nothing is wrong. If it was
  // high, then the biggest market on the board is being flattered by quietly
  // dropping its losers, and that is a calibration problem hiding inside a coverage
  // one. Counting them without their chances could not tell the two apart.
  // saidN is the count `said` is averaged over, and it is NOT settleable: a leg
  // only joins `said` if it carried a usable chance. Divide by the wrong one and
  // the answer is off by whatever fraction of legs that is.
  // `graded` is the missing half. Without it the discarded legs can only be set
  // against Player Tackles' all-time byKey, which spans every match ever graded
  // while these come from the handful since the block reset — mismatched
  // denominators for the third time in two days. Counted over the SAME matches,
  // the two are finally comparable and the board's real gap can be stated.
  // `noMinutes` is the v4 addition and the one to read first: legs the second
  // source could put a number against but whose player it shows no minutes for.
  // Those are voids at the book, not losses, and counting them as losses is what
  // made v3 read 14% against a 57% price.
  rescue: { ungraded: 0, settleable: 0, noMinutes: 0, wouldWin: 0, said: 0, saidN: 0, wonOfSaidN: 0,
            graded: 0, gradedWon: 0, gradedSaid: 0 },
});
// 365Scores' own names for the same numbers, and how to read each one. A tackle is
// written "2/3 (66.7%)" — won out of MADE — and the lines settle on made, so the
// denominator is the only number worth comparing. Reading the numerator makes FotMob
// look uniformly higher; that is a bug in the reader, not a disagreement.
const S365_FIELD = {
  shots: "Total Shots", sot: "Shots On Target", tackles: "Tackles Won", fouled: "Was Fouled",
  fouls: "Fouls Made", offsides: "Offsides", saves: "Goalkeeper Saves", minutes: "Minutes",
};
const readS365 = (key, raw) => {
  if (raw == null || raw === "") return null;
  if (key === "tackles") return tacklesMade(raw);
  const m = /^\s*(\d+(?:\.\d+)?)/.exec(String(raw));
  return m ? +m[1] : null;
};
async function crossCheck(pr, f, unknownTackles, gradedTackles) {
  const S = (T.sources ||= newSources());
  if ((S.ver || 1) !== SOURCE_VERSION) Object.assign(S, newSources());
  S.matches++;
  let hit = null, fm = null;
  try {
    hit = await FotMob.findMatch(pr.kickoff, pr.home, pr.away);
    if (hit) fm = await FotMob.playerStats(hit.id);
  } catch { /* a FotMob outage must never stop a match grading */ }
  if (!fm) { if (!hit) S.ambiguous++; return; }
  S.resolved++;
  // Now, and only now: this match has a FotMob reading, so its graded tackles
  // legs belong to the same population as its discarded ones.
  for (const g of gradedTackles || []) {
    S.rescue.graded = (S.rescue.graded || 0) + 1;
    if (g.won) S.rescue.gradedWon = (S.rescue.gradedWon || 0) + 1;
    S.rescue.gradedSaid = +((S.rescue.gradedSaid || 0) + g.p).toFixed(3);
  }
  for (const side of ["home", "away"]) {
    const index = FotMob.byLastName(fm[side]);
    for (const p of (f.players || {})[side] || []) {
      if (!(p.minutes > 0)) continue;
      const q = index.get(FotMob.lastName(p.name));
      if (!q) { S.unmatched++; continue; }
      S.players++;
      for (const key of SRC_FIELDS) {
        const a = readS365(key, (p.stats || {})[S365_FIELD[key]]);
        const b = q.stats[key];
        const c = S.fields[key];
        if (a == null && b == null) continue;
        if (a == null) { c.onlyFM++; if (b > 0) c.silentNonZero++; continue; }
        if (b == null) { c.only365++; continue; }
        c.n++;
        if (Math.abs(a - b) > 1e-9) { c.differ++; c.gap = +(c.gap + Math.abs(a - b)).toFixed(3); }
      }
    }
    // What the second source would have rescued. A leg HAWK left ungraded because
    // 365Scores never named the player's tackles is one FotMob usually can settle.
    for (const leg of unknownTackles) {
      if (leg.side !== side) continue;
      S.rescue.ungraded++;
      const q = index.get(FotMob.lastName(leg.player));
      if (!q || q.stats.tackles == null) continue;
      // Minutes first, and counted separately. A player who never came on reads as
      // zero tackles here, and "0 >= need" is false, so without this the leg scored
      // as a loss when the book would have voided it. See SOURCE_VERSION 4 above.
      if (!(q.stats.minutes > 0)) { S.rescue.noMinutes++; continue; }
      S.rescue.settleable++;
      const won = q.stats.tackles >= leg.need;
      if (won) S.rescue.wouldWin++;
      // `|| 0` on every read so a field added later can never turn the running
      // total into NaN, which is how saidWon came out null the first time.
      if (leg.p > 0 && leg.p < 1) {
        S.rescue.said = +((S.rescue.said || 0) + leg.p).toFixed(3);
        S.rescue.saidN = (S.rescue.saidN || 0) + 1;
        if (won) S.rescue.wonOfSaidN = (S.rescue.wonOfSaidN || 0) + 1;
      }
    }
  }
}
// ---------- THE THIRD SOURCE: IS 365SCORES' SILENCE ACTUALLY A ZERO? ----------
// A different question from the FotMob block above, and a sharper one.
//
// FotMob is carried because of tackles, where 365Scores' silence is handled: the
// leg settles "unknown" and goes ungraded rather than wrongly lost. For every
// OTHER player stat there is no escape. `countOf(null)` is 0 in hawk-settle.js, so
// a player 365Scores publishes no shots row for is settled as having taken none —
// and the leg LOSES. That is not a coverage gap, it is an assumption, it runs in
// the same code the Vault settles real bets with, and it has never been checked.
//
// ESPN is the source that can check it because its payload is DENSE: it states a
// zero for every player in every field where 365Scores simply says nothing (40 of
// 40 players on shots, SoT, goals, assists and fouls in the match measured on
// 18 Nov 2026). So the counter that matters is not `differ` — FotMob already
// showed these feeds agree where both speak — it is `silentNonZero`: 365Scores
// silent, ESPN not zero. Every one of those is a leg HAWK scored as a loss that
// may have won.
//
// Separate from T.sources on purpose. Folding a third source into those counters
// would put two different sets of matches, two coverages and two field lists on
// one denominator, which is the single mistake the FotMob block above has had to
// be reset for four times. They share nothing but the player-name index.
//
// NOT compared, both deliberately:
//  * tackles — ESPN publishes none per player. FotMob stays wired for it.
//  * cards — 365Scores' stats block under-counts them (hawk-settle reads cards from
//    game.events instead), so comparing it would invent a disagreement that is an
//    artefact of the reader, exactly like comparing the numerator of "2/3 (66.7%)".
//
// Recorded, never applied. If `silentNonZero` comes back near zero then the
// assumption is sound, over far more matches than FotMob's 93 SoT cases, and the
// matter is closed with evidence. If it is material, the next build is leg-level:
// which legs, what HAWK said, and what they were settled as.
const ESPN_VERSION = 1;
const ESPN_FIELDS = ["shots", "sot", "goals", "assists", "fouls", "fouled", "offsides", "saves"];
const newEspn = () => ({
  ver: ESPN_VERSION, matches: 0, noSlug: 0, resolved: 0, unresolved: 0, players: 0, unmatched: 0, unused: 0,
  // `silentGap` is the total ESPN credits silent 365Scores players with. Counting
  // only how OFTEN they differ cannot tell one missed shot from five.
  fields: Object.fromEntries(ESPN_FIELDS.map((k) => [k,
    { n: 0, differ: 0, gap: 0, only365: 0, onlyEspn: 0, silentZero: 0, silentNonZero: 0, silentGap: 0 }])),
});
// 365Scores' own names for the same numbers. Read through readS365 so the parsing
// is identical to the FotMob block's; none of these is the "2/3 (66.7%)" shape.
const ESPN_S365 = {
  shots: "Total Shots", sot: "Shots On Target", goals: "Goals", assists: "Assists",
  fouls: "Fouls Made", fouled: "Was Fouled", offsides: "Offsides", saves: "Goalkeeper Saves",
};
/* UEFA — RECORDED, NEVER APPLIED, like the ESPN block above it, and for a
   sharper reason than density.

   It is the only source HAWK has that publishes `tackles` and `tackles_won` as
   SEPARATE fields. 365Scores publishes one string, "2/3 (66.7%)", and which
   half to read has now produced three contradictory accounts in these files and
   one wrong commit: TACKLE_SCALE's own comment asserts totalTackle "IS
   challenges made" on a 562-against-564 comparison in which both sides were
   read the same way, so it showed the two sources agreed and not what either
   counted. Every attempt to settle this has compared one ambiguous reading
   against another.

   `tackleUnit` below ends that. It tests all FOUR pairings — 365Scores'
   numerator and denominator against UEFA's won and made — and lets the counts
   say which mapping is right. One of them will match and the others will not,
   and no story is required.

   Only the three UEFA club competitions, so this will never be dense. That is
   fine: a few hundred player-matches a season settles a unit question, which is
   a different job from the ESPN block's. */
const UEFA_VERSION = 1;
/* `tackles` is in here and `tacklesWon` is not, and the split is the feed's.
   Measured across three matches in each competition, 2026-12-02:

     Champions League   383 stat names, all 13 fields HAWK settles on
     Europa League      185 stat names, 12 — no tackles_won
     Conference League  200 stat names, 12 — no tackles_won

   So the MADE count can be cross-checked in all three, which is what this list
   does: readS365 maps the "tackles" key to the denominator of 365Scores'
   "won/made" string, so the comparison below is made-against-made. Only the
   Champions League can answer WHICH half is which, and that is tackleUnit's
   job, which skips a row lacking either UEFA field. */
const UEFA_FIELDS = ["minutes", "shots", "sot", "goals", "assists", "fouls", "fouled",
                     "tackles", "offsides", "saves"];
const newUefa = () => ({
  ver: UEFA_VERSION, matches: 0, noComp: 0, resolved: 0, unresolved: 0,
  players: 0, unmatched: 0, unused: 0,
  fields: Object.fromEntries(UEFA_FIELDS.map((k) => [k,
    { n: 0, differ: 0, gap: 0, only365: 0, onlyUefa: 0, silentZero: 0, silentNonZero: 0, silentGap: 0 }])),
  /* The four pairings. `s365NumIsWon` counts players where 365Scores' NUMERATOR
     equals UEFA's tackles_won, `s365DenIsMade` where its DENOMINATOR equals
     UEFA's tackles, and the two crossed readings are there so a coincidence
     cannot be mistaken for a match — if the crossed pair scores as well as the
     straight one, the sample is telling you nothing. */
  tackleUnit: { n: 0, s365NumIsWon: 0, s365DenIsMade: 0, s365NumIsMade: 0, s365DenIsWon: 0,
                sumS365Num: 0, sumS365Den: 0, sumUefaWon: 0, sumUefaMade: 0 },
});
const UEFA_S365 = {
  minutes: "Minutes", shots: "Total Shots", sot: "Shots On Target", goals: "Goals",
  assists: "Assists", fouls: "Fouls Made", fouled: "Was Fouled",
  // readS365 special-cases this key and takes the DENOMINATOR of "2/3 (66.7%)",
  // so it lines up with UEFA's `tackles` (made) rather than its `tackles_won`.
  tackles: "Tackles Won",
  offsides: "Offsides", saves: "Goalkeeper Saves",
};
// "2/3 (66.7%)" -> [won, made]. Null unless BOTH halves are there: a bare
// number is not this shape and must not be guessed at from one side.
const s365Tackles = (raw) => {
  const m = /^(\d+)\s*\/\s*(\d+)/.exec(String(raw ?? ""));
  return m ? [+m[1], +m[2]] : null;
};
async function uefaCheck(pr, f) {
  const U = (T.uefa ||= newUefa());
  if ((U.ver || 1) !== UEFA_VERSION) Object.assign(U, newUefa());
  if (!UEFA.COMPETITIONS[pr.league]) { U.noComp++; return; }
  U.matches++;
  const id = await UEFA.findMatch(pr.league, pr.kickoff, pr.home, pr.away, HAWK._internals.nameSimilarity);
  if (!id) { U.unresolved++; return; }
  const up = await UEFA.playerStats(id);
  if (!up) { U.unresolved++; return; }
  U.resolved++;
  for (const side of ["home", "away"]) {
    const all = up[side] || [], played = all.filter((r) => r.played);
    U.unused += all.length - played.length;
    const index = FotMob.byLastName(played);
    for (const p of (f.players || {})[side] || []) {
      if (!(p.minutes > 0)) continue;
      const q = index.get(FotMob.lastName(p.name));
      if (!q) { U.unmatched++; continue; }
      U.players++;
      for (const key of UEFA_FIELDS) {
        const a = readS365(key, (p.stats || {})[UEFA_S365[key]]);
        const b = q.stats[key];
        const c = U.fields[key];
        // UEFA OMITS a statistic rather than writing zero — measured, not
        // assumed: a goalkeeper has no `tackles` entry at all. So an absent
        // value here is an absence and must never be read as 0.
        if (b == null) { if (a != null) c.only365++; continue; }
        if (a == null) {
          c.onlyUefa++;
          if (b > 0) { c.silentNonZero++; c.silentGap = +(c.silentGap + b).toFixed(3); } else c.silentZero++;
          continue;
        }
        c.n++;
        if (Math.abs(a - b) > 1e-9) { c.differ++; c.gap = +(c.gap + Math.abs(a - b)).toFixed(3); }
      }
      // The unit question, on the only players where both sources speak.
      const pair = s365Tackles((p.stats || {})["Tackles Won"]);
      const won = q.stats.tacklesWon, made = q.stats.tackles;
      if (pair && won != null && made != null) {
        const t = U.tackleUnit;
        t.n++;
        if (pair[0] === won) t.s365NumIsWon++;
        if (pair[1] === made) t.s365DenIsMade++;
        if (pair[0] === made) t.s365NumIsMade++;
        if (pair[1] === won) t.s365DenIsWon++;
        t.sumS365Num += pair[0]; t.sumS365Den += pair[1];
        t.sumUefaWon += won;     t.sumUefaMade += made;
      }
    }
  }
}
async function espnCheck(pr, f) {
  const E = (T.espn ||= newEspn());
  if ((E.ver || 1) !== ESPN_VERSION) Object.assign(E, newEspn());
  E.matches++;
  // One slug map, in builder/engine.js, where the production line-up path already
  // reads it. A second copy here would be a second thing to forget to update.
  const slug = HAWK._internals.espnSlug(pr.league);
  if (!slug) { E.noSlug++; return; }
  // The same club test the production line-up path uses, injected rather than
  // rewritten: one club-matching rule for ESPN, so one set of club-matching bugs.
  const ev = await ESPN.findEvent(slug, pr.kickoff, pr.home, pr.away, HAWK._internals.nameSimilarity);
  if (!ev) { E.unresolved++; return; }
  const ep = await ESPN.playerStats(slug, ev);
  if (!ep) { E.unresolved++; return; }
  E.resolved++;
  for (const side of ["home", "away"]) {
    // An unused substitute's zeros are not observations. At the book an absent
    // player VOIDS a leg rather than losing it, and counting those zeros as real
    // is what made the FotMob tackles rescue read 14% against a 57% price.
    const all = ep[side] || [], played = all.filter((r) => r.played);
    E.unused += all.length - played.length;
    const index = FotMob.byLastName(played);
    for (const p of (f.players || {})[side] || []) {
      if (!(p.minutes > 0)) continue;
      const q = index.get(FotMob.lastName(p.name));
      if (!q) { E.unmatched++; continue; }
      E.players++;
      for (const key of ESPN_FIELDS) {
        const a = readS365(key, (p.stats || {})[ESPN_S365[key]]);
        const b = q.stats[key];
        const c = E.fields[key];
        // A zero from ESPN is a reading, not a gap — that density is the point of
        // this block, so it must never be collapsed into "missing".
        if (b == null) { if (a != null) c.only365++; continue; }
        if (a == null) {
          c.onlyEspn++;
          if (b > 0) { c.silentNonZero++; c.silentGap = +(c.silentGap + b).toFixed(3); } else c.silentZero++;
          continue;
        }
        c.n++;
        if (Math.abs(a - b) > 1e-9) { c.differ++; c.gap = +(c.gap + Math.abs(a - b)).toFixed(3); }
      }
    }
  }
}
const pairSum = (p) => (Array.isArray(p) && p[0] != null && p[1] != null ? p[0] + p[1] : null);
const r3 = (v) => (typeof v === "number" && Number.isFinite(v) ? +v.toFixed(3) : null);
// Every league-and-market cell is kept in state.json so it keeps accumulating, but a
// cell with four legs in it is noise that would treble the size of the file the
// builder downloads on every visit. Only cells with enough legs to be worth reading
// are published; the rest carry on filling up out of sight.
// HAWK's own headline call — home, draw or away — graded as three separate things.
//
// It looks like this is already covered, because byMarket has a "Full Time Result"
// line reading 33.6% said against 33.6% landed over 1,707 legs. That number is
// arithmetic, not calibration: every match contributes three legs that sum to 100%
// and exactly one of them wins, so "landed" is pinned at a third no matter what the
// model does. A draw bias of any size is invisible there, cancelled exactly by the
// opposite error on home and away. byKey has no result entry at all. So HAWK grades
// 183,000 legs and has never once checked the prediction on the front of the page.
//
// Worth checking because there is a hint of something. Over a rolling window of 101
// finished matches, draws landed 32.7% against 24.4% claimed, and split by how high
// HAWK rated the draw the gap only appears at the top:
//   under 25% rated — calibrated.  25-28% — +14.0.  28-32% — +13.2.  32%+ — +16.8.
// Three bands in a row, same direction, growing. But the 40-match slice of that
// window on its own says +3.2 at z=+0.47, so one sample is doing all the work.
// Hence: record it, per outcome and banded, and decide when there is enough.
const newResult = () => ({ home: { n: 0, p: 0, hit: 0 }, draw: { n: 0, p: 0, hit: 0 }, away: { n: 0, p: 0, hit: 0 } });
const DRAW_BANDS = [[0, 0.20], [0.20, 0.25], [0.25, 0.28], [0.28, 0.32], [0.32, 1.01]];
const newDrawBands = () => DRAW_BANDS.map(([lo, hi]) => ({ lo, hi, n: 0, p: 0, drew: 0 }));
const tallyResult = (probs, ft) => {
  if (!probs || !Array.isArray(ft) || ft[0] == null || ft[1] == null) return;
  const actual = ft[0] > ft[1] ? "home" : ft[0] === ft[1] ? "draw" : "away";
  // All three checked before any of them is counted. Validating inside the loop
  // banked home and draw and then bailed on a missing away, leaving the three
  // totals on different denominators — which is exactly the kind of quiet skew
  // this tally exists to detect.
  const sides = ["home", "draw", "away"];
  if (!sides.every((k) => probs[k] >= 0 && probs[k] <= 1)) return;
  const R = (T.result ||= newResult());
  for (const k of sides) {
    R[k].n++; R[k].p = +(R[k].p + probs[k]).toFixed(4); if (actual === k) R[k].hit++;
  }
  // Banded on the draw's own chance: the pattern above is a slope, not a shift, so
  // one overall figure would average it away.
  const b = (T.drawBands ||= newDrawBands()).find((x) => probs.draw >= x.lo && probs.draw < x.hi);
  if (b) { b.n++; b.p = +(b.p + probs.draw).toFixed(4); if (actual === "draw") b.drew++; }
};
// A line needs enough legs to be read against its neighbours — the whole point is the
// shape across six of them, and one noisy rung makes a flat curve look alternating.
const PUBLISH_LINE_MIN = 40;
const publishedLines = () =>
  Object.fromEntries(Object.entries(T.byLine || {}).filter(([, v]) => v.n >= PUBLISH_LINE_MIN));
// the prop ladder, same bar: a line with a handful of legs says nothing about
// shape, and shape is the only reason this record exists
const publishedPropLines = () =>
  Object.fromEntries(Object.entries(T.propLine || {}).filter(([, v]) => v.n >= PUBLISH_LINE_MIN));
/* HOW OFTEN A PROP LEG CANNOT BE GRADED AT ALL, per league and market.
   This is the MECHANISM behind the settler damage above, measured instead of
   inferred: a leg comes back "unknown" exactly when the feed published no
   value for the stat, or published nothing for that match at all. The three
   competitions that had to have their record thrown away should show a high
   unknown share here and the healthy leagues a low one -- and if they do, the
   next version of that decision is made from this table rather than from the
   calibration it is supposed to fix, which is the circularity the note on
   SETTLE_VERSION refuses.
   Nothing reads it yet, deliberately. It is here to accumulate. */
const PUBLISH_GAP_MIN = 25;
const publishedPropGap = () => {
  const out = {};
  for (const [league, keys] of Object.entries(T.propGap || {})) {
    const kept = Object.fromEntries(Object.entries(keys)
      .filter(([, v]) => (v.unknown || 0) + (v.graded || 0) >= PUBLISH_GAP_MIN));
    if (Object.keys(kept).length) out[league] = kept;
  }
  return out;
};
const PUBLISH_LEAGUE_KEY_MIN = 10;
const publishedLeagueKeys = () => {
  const out = {};
  for (const [league, keys] of Object.entries(T.byLeagueKey || {})) {
    const kept = Object.fromEntries(Object.entries(keys).filter(([, v]) => v.n >= PUBLISH_LEAGUE_KEY_MIN));
    if (Object.keys(kept).length) out[league] = kept;
  }
  return out;
};
const tally = (b, p, won) => { b.n++; b.p = +(b.p + p).toFixed(4); if (won) b.won++; };
/* IS THE EARLY-PAYOUT MODEL RIGHT? Recorded per league and in ALL, two cells
   each: `twoUp` (did this side ever go two clear) and `bonus` (did it, and then
   fail to win — the half that is actually worth money). `said` is what HAWK
   predicted before the match, `got` is what happened. said/n against got/n is
   the calibration, read exactly the way byKey is read.

   It needs no new source: engine.js now publishes both chances on the match
   object whatever the EP setting is, and hawk-settle.js has computed the truth
   from the goal events since Early Payout was first settled — it walks the
   goals and sets twoUp.home / twoUp.away, and leaves it null when the goals do
   not reconcile with the score, which is the one case this must skip rather
   than guess at. */
const epTally = (league, kind, said, got) => {
  const E = (T.epFit ||= {});
  for (const k of ["ALL", league]) {
    if (!k) continue;
    const c = ((E[k] ||= {})[kind] ||= { n: 0, said: 0, got: 0 });
    c.n++; c.said = +(c.said + said).toFixed(4); if (got) c.got++;
  }
};
const propGap = (league, market) =>
  (((T.propGap ||= {})[league] ||= {})[market] ||= { unknown: 0, graded: 0 });

// Last run's state: kept by the Action's cache; if that's missing, the copy on
// the published site; if neither exists, this is the first run.
async function loadState() {
  try { return JSON.parse(await readFile(STATE_FILE, "utf8")); } catch { /* not cached */ }
  try {
    const r = await fetch(`${LIVE}/data/grading/state.json?t=${Date.now()}`);
    if (r.ok) return await r.json();
  } catch { /* site unreachable */ }
  return { pending: {}, totals: newTotals() };
}

// The Monday (UTC date) of the week a kick-off falls in: "2026-09-14".
const mondayKey = (iso) => {
  const d = new Date(iso), back = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back)).toISOString().slice(0, 10);
};

const state = await loadState();
const T = state.totals;
T.upsets ||= newUpsets();
T.upsetNet ||= newUpsetNet();

/* EVERY STALE VERSION, SWEPT, BEFORE ANYTHING IS GRADED.

   The same reset runs per leg further down, and that is where it belongs —
   a market's record restarts the first time a leg of it is graded under a
   new model version. But it only runs if such a leg turns up, and the
   correction table is rebuilt at the END of every run whether one did or
   not. So a market could publish a shift fitted under the old version for
   as long as it went ungraded, which on a quiet day is days.

   That is not hypothetical: on 2026-12-02 the card markets carried a live
   shift from a version that had already been replaced, the two sides of
   every team-cards line summed to 102%, and the safety test stopped the
   deploy twice. Sweeping here makes the reset depend on the version
   changing, which is the actual event, rather than on a fixture happening
   to finish.

   Cheap and idempotent: it compares a number already stored against one in
   the engine, and a key that matches is left completely alone. */
/* EVERYTHING A VERSION RESET HAS TO CLEAR, in one place.

   A reset used to clear four blocks -- byKey, keyBands, ab.byKey, slopeAB.byKey
   -- and three more kept tallying the same legs under the same market name with
   no version on them at all. Measured on the live board, 2026-12-02:

     market              byKey.n  ver   sum of byLeagueKey
     Team Cards · Over         0    4               20,440
     Total Cards · Under       0    4               15,227
     Total Cards · Over        0    4               14,849
     Team Cards · Under        0    4                8,856

   byLeagueKey only tallies when byKey does, so per market its sum across
   leagues can never legitimately exceed byKey.n. 61,629 legs in it belong to
   model versions that no longer exist, and for those four card markets every
   single leg does -- they were bumped to v4 on 2026-12-01 and byKey is empty.
   byLine carried the same 56,657 card legs, 22.9% of that whole block, which
   matters more than it sounds: byLine exists precisely to separate a level
   error from a variance error on the totals, and for cards it was measuring a
   settler that had been replaced.

   WHAT byLine AND propLine KEYS LOOK LIKE, and why this is not a prefix match.
   byLine is `<market> · Over 2.5`, propLine is `<market> · 1+`, and the reset
   key is the learnKey -- `Total Cards · Over`, `Player Shots`. A startsWith
   would therefore be right most of the time and wrong in exactly the place that
   hurts: `Player Shots on Target · 1+` begins with `Player Shots `, so
   resetting Player Shots would silently delete the Shots on Target ladder. So
   each trailing token is stripped and the remainder compared exactly.

   byLEAGUE IS NOT IN HERE, and cannot be. It has no market dimension -- one
   {n, p, won} per league, every market pooled -- so once a market's legs are in,
   they are unrecoverable. It is read live (board/index.html:537) at a 200-leg
   floor, and cards are 4.9%-24.1% of each league row. Dropping just the
   provably-dead card legs would move a league by up to 0.94 points: Copa del
   Rey -4.33 -> -5.27, FA Cup -10.40 -> -11.31. Fixing it means giving it a key
   dimension and summing at publish time, or deriving it from byLeagueKey, which
   already covers 78.4% of it. That is a change to what the Board reads and is
   left as its own decision rather than smuggled in here. */
const dropFromLadders = (T, key) => {
  if (T.byLeagueKey) for (const lg of Object.values(T.byLeagueKey)) delete lg[key];
  // `<key> 2.5` / `<key> 0.5` -- the line, appended after a space.
  if (T.byLine) for (const k of Object.keys(T.byLine)) {
    if (k.replace(/ \d+(?:\.\d+)?$/, "") === key) delete T.byLine[k];
  }
  // `<key> · 1+` -- the threshold, appended after the separator.
  if (T.propLine) for (const k of Object.keys(T.propLine)) {
    if (k.replace(/ · \d+\+$/, "") === key) delete T.propLine[k];
  }
};

{
  const MV = HAWK.MODEL_VERSION || {};
  for (const [key, g] of Object.entries(T.byKey || {})) {
    const want = MV[key] || 1;
    if ((g.ver || 1) === want) continue;
    console.log(`[grade] ${key}: model v${want} — record and A/B start over (was ${g.n} legs)`);
    T.byKey[key] = { n: 0, p: 0, won: 0, ver: want };
    if (T.keyBands) delete T.keyBands[key];
    if (T.ab && T.ab.byKey) delete T.ab.byKey[key];
    if (T.slopeAB && T.slopeAB.byKey) delete T.slopeAB.byKey[key];
    dropFromLadders(T, key);
  }
}
// A one-off head start. state.done keeps the last four days of {probs, ft} for the
// Scores page, which is the same pairing this tally wants, so the first run seeds
// itself from matches already graded instead of starting empty. Guarded by a flag
// because running it twice would count them twice, and the whole point of the
// exercise is a number that can be trusted.
// The closing-line record is only true of the way the close was READ. Double Chance
// was de-margined against a sum of 2 as if it were a sum of 1 (see OVERLAP), so every
// DC leg already in the record is wrong and would sit under the corrected ones for as
// long again. Bump this whenever closingChance changes and the block starts over.
/* THE GUARD WAS FIXED AND THE BAD ROWS STAYED. On 2026-12-01 fitStat gained
   `typeof act !== "number"` because `null >= 0` is true, so every match whose
   feed published no total had been recorded as having had ZERO of them. That
   stops new rows being poisoned. Nothing swept the old ones, and statFit has no
   version and no reset anywhere in this file — its sums only ever grow.

   The live board still shows the exact signature that commit called impossible,
   measured 2026-12-02:

     all 40 of 40 leagues have corners n == cards n == sot n, exactly
       (ALL 2209/2209/2209, Coupe de France 29/29/29, Malta 19/19/19)
     Coupe de France sot: expected 10.77 a match, actual 0.93  — ratio 0.086
     Coupe de France corners ratio 0.421, cards 0.488

   No match had ever been excluded for a missing actual, across leagues that
   publish no shots on target at all. So statFit.ALL — 2,209 matches — is biased
   low on corners, cards and sot by however many null-actual matches it absorbed.

   That matters because of what this block is FOR: its own comment says it is
   "the block OVERDISP and TACKLE_SCALE would be tuned from". Anyone reading
   act/exp off it today reads a number made partly of zeros that were really
   absences. It is also why the tackle unit fix in engine/sources.py was made by
   restoring the quantity TACKLE_SCALE was fitted against rather than by fitting
   a new constant here: this block cannot currently answer that question.

   Bump this whenever the guard changes, or a stat's feed or unit changes. */
const FIT_VERSION = 2;
if ((state.fitVer || 1) !== FIT_VERSION) {
  const had = Object.values((T.statFit || {}).ALL || {}).reduce((a, s) => a + (s.n || 0), 0);
  T.statFit = {};
  state.fitVer = FIT_VERSION;
  console.log(`[grade] statFit: v${FIT_VERSION} — stat fit starting over (discarded ${had} match-stat row(s) that counted a missing total as zero)`);
}
/* THE SETTLER CHANGED WHAT A PROP LEG MEANS, SO THE PROP RECORD RESTARTS.

   hawk-settle.js used to settle a player prop as LOST when the feed published
   no value for the stat -- a missing number read as a zero. It now returns
   "unknown" for that, and additionally for a leg that MISSES its line in a
   match where nothing counted the stat at all (`countedIn`, hawk-settle.js:316
   and :322). Those legs go ungraded instead of wrongly lost.

   Nothing swept what the old rule had already written down. Measured off the
   live board, 2026-12-02, player props by competition:

     FA Cup          5,866 legs  -24.80 pts/100
     Copa del Rey    2,661 legs  -19.30
     Internationals    762 legs   -8.65
     ---- a clear gap, then the whole rest of the board ----
     DFB-Pokal       4,210 legs   -4.26
     Serie B         9,606 legs   -2.95
     ... 33 more leagues, -2.9 to +1.3

   Pooled, player props read -1.03 pts/100 over 433,909 legs. Without those
   three they read -0.57. So roughly HALF of all measured player-prop optimism
   is manufactured losses, carried by 2.1% of the legs.

   WHY THE WHOLE RECORD AND NOT THOSE THREE CELLS. Picking the leagues that
   look worst and deleting them is how you fit to noise: the selection would be
   made from the very number it is meant to correct. The mechanism is not
   "these competitions" either -- it is "this MATCH published no stat block",
   which is a per-match fact and not recoverable from a running sum. And it is
   not where it first appears to be: the three are nothing like the other cups
   (DFB-Pokal, EFL Cup and Coppa Italia are all in the healthy range) and one
   of them is not a cup at all. A cup-shaped exclusion would have dropped 6,087
   good legs and missed Internationals entirely.

   So the principled move is the one FIT_VERSION just made for statFit: what
   was measured under the old rule was measured about something else, and it
   starts again. It is also cheap, which is what decided it -- the gate asks
   for LIVE_MIN_N = 500 legs, not for all-time depth, and props grade at 187.8
   legs a match across the eight markets:

     Fouls Committed 41/match   Shots 37   Fouls Won 39   SoT 21
     Tackles 21                 Booked 14  Assist 11      Offsides 2.4

   At twenty-odd graded matches a day, seven of the eight are back over the
   gate's bar inside a day or two and Offsides inside about a week. LEARN_MIN
   is 30, so the measurement itself is back in hours.

   byMarket is deliberately left alone: it keeps every leg ever graded by the
   model that priced it and never resets. byLeague cannot be reset per key at
   all -- it has no market dimension -- so the three competitions' prop legs
   stay inside their league rows there. That is the known limitation, not an
   oversight; see the note on dropFromLadders.

   Bump this when the SETTLER's rules change, not when a model does -- that is
   MODEL_VERSION's job, and the two are independent. */
/* EVERY MARKET A `p:` LEG FEEDS — which is NOT every market whose name begins
   "Player ". v1 of this reset used that prefix and missed three. All eleven are
   priced from a player's own record and settled from his own stat line, so all
   eleven were graded under the rule that read a missing stat as a loss; the
   names are simply not uniform. Enumerated from the add() calls in
   builder/engine.js, which is the only place a `p:` leg is created.

   The one that matters, measured on the live board 2026-12-02:

     Goalkeeper Saves   402 legs in the three affected competitions  -8.15 pts
                     19,331 legs everywhere else                     +0.01 pts

   That is the settler signature as clearly as any cell on the board, and it was
   left in place by a rule that read like it covered the player props. The other
   two are small — Score or Assist -2.45 against -1.65, To Score at Any Time
   -0.62 against -1.29, which is actually BETTER in the affected competitions —
   and they are reset anyway, because the reason is not "this cell looks bad".
   It is that the settling rule changed underneath all eleven. Selecting the
   three that look worst is the circularity the note below refuses.

   THIS IS A SEED, NOT THE LIST. `T.propMarkets` is learned from the legs
   themselves as they grade, and the union is what gets reset — so a market
   added to engine.js later is picked up without anyone remembering to add it
   here, which is exactly the failure this is fixing. */
const PROP_MARKETS = [
  "Goalkeeper Saves", "Player Fouls Committed", "Player Fouls Won",
  "Player Offsides", "Player Shots", "Player Shots on Target", "Player Tackles",
  "Player to Assist", "Player to be Booked", "Score or Assist",
  "To Score at Any Time",
];
const SETTLE_VERSION = 2;
if ((state.settleVer || 0) !== SETTLE_VERSION) {
  let legs = 0, keys = [];
  const isProp = new Set([...PROP_MARKETS, ...(T.propMarkets || [])]);
  for (const key of Object.keys(T.byKey || {})) {
    if (!isProp.has(key)) continue;
    legs += (T.byKey[key] || {}).n || 0;
    keys.push(key);
    T.byKey[key] = { n: 0, p: 0, won: 0, ver: (T.byKey[key] || {}).ver || 1 };
    if (T.keyBands) delete T.keyBands[key];
    // The gate's evidence goes with the measurement, for the reason spelt out
    // at the per-leg reset below: a shift fitted on the clean record, waved
    // through by an A/B that graded the shift fitted on the poisoned one, is
    // exactly the failure that stopped the deploy on 2026-12-02.
    if (T.ab && T.ab.byKey) delete T.ab.byKey[key];
    if (T.slopeAB && T.slopeAB.byKey) delete T.slopeAB.byKey[key];
    dropFromLadders(T, key);
  }
  state.settleVer = SETTLE_VERSION;
  console.log(`[grade] settler v${SETTLE_VERSION} — player-prop record starting over `
    + `(${legs} leg(s) across ${keys.length} market(s) were graded under the rule that `
    + `settled a missing stat as a loss)`);
}
const CLV_VERSION = 2;
if ((state.clvVer || 1) !== CLV_VERSION) {
  const had = Object.values(T.clv || {}).reduce((a, c) => a + (c.n || 0), 0);
  T.clv = {};
  T.clvLeague = {};   // same record, same era: reset the two together or they disagree
  state.clvVer = CLV_VERSION;
  console.log(`[grade] clv: v${CLV_VERSION} — closing-line record starting over (discarded ${had} leg(s) read the old way)`);
}
// Same rule for the de-margining comparison: v1 kept no bands, so its legs cannot
// be pooled with v2's without the ladder covering fewer legs than the Brier totals.
// 124 legs is nothing to restart, and a block that half-answers is worse than one
// that says it is empty. Bump whenever the cells change shape.
const DEMARGIN_VERSION = 2;
if ((T.demargin || {}).ver !== DEMARGIN_VERSION) {
  const had = (T.demargin || {}).n || 0;
  T.demargin = newDemargin();
  console.log(`[grade] de-margining: v${DEMARGIN_VERSION} — comparison starting over (discarded ${had} leg(s))`);
}
const EV_VERSION = 1;
if ((T.ev || {}).ver !== EV_VERSION) {
  const had = (T.ev || {}).n || 0;
  T.ev = newEv();
  console.log(`[grade] money ledger: v${EV_VERSION} — starting over (discarded ${had} leg(s))`);
}
if (!state.resultSeeded) {
  let seeded = 0;
  for (const d of Object.values(state.done || {})) { tallyResult(d.probs, d.ft); seeded++; }
  state.resultSeeded = true;
  console.log(`[grade] result tally seeded from ${seeded} already-graded match(es)`);
}
const now = Date.now();
let graded = 0, predicted = 0, builtTickets = 0;

// 1. Grade finished matches.
for (const [id, pr] of Object.entries(state.pending)) {
  const ko = Date.parse(pr.kickoff);
  if (now < ko + GRADE_AFTER_H * 3600e3) continue;
  let f = null;
  try { f = await HawkSettle.fetchMatchFacts(id); } catch { /* try again next run */ }
  if (!f || !f.finished) { if (now > ko + GIVE_UP_AFTER_D * 86400e3) delete state.pending[id]; continue; }
  delete state.pending[id];
  if (f.off) continue;   // postponed / abandoned
  // Kept a few days for the Scores page: HAWK's prediction next to the result.
  if (pr.probs && f.ft) (state.done ||= {})[id] = { probs: pr.probs, level: pr.upset ? pr.upset.level : null, kickoff: pr.kickoff, ft: f.ft };
  tallyResult(pr.probs, f.ft);
  // The upset radar's call against the result.
  let upset = null;
  if (pr.upset && f.ft) {
    const [H, A] = f.ft, fg = pr.upset.fav === "home" ? H : A, dg = pr.upset.fav === "home" ? A : H;
    upset = { level: pr.upset.level, fav: pr.upset.fav, favFail: pr.upset.favFail, dogWin: pr.upset.dogWin, failed: fg <= dg, dogWon: dg > fg };
    const b = T.upsets[upset.level];
    if (b) {
      b.n++; b.saidFail = +(b.saidFail + upset.favFail).toFixed(4); b.saidDog = +(b.saidDog + upset.dogWin).toFixed(4);
      if (upset.failed) b.failed++;
      if (upset.dogWon) b.dogWon++;
    }
    // Predictions saved before the signal weight was recorded have no `net`. They
    // are left out rather than counted as "nothing either way", which would put
    // matches that had loud signals into the quiet band and flatten the very
    // residual this is here to measure.
    if (typeof pr.upset.net === "number") {
      const nb = T.upsetNet.find((x) => pr.upset.net >= x.lo && pr.upset.net < x.hi);
      if (nb) { nb.n++; nb.saidFail = +(nb.saidFail + upset.favFail).toFixed(4); if (upset.failed) nb.failed++; }
    }
  }
  // Expectation against outcome, for the match totals and for tackles.
  if (pr.expected) {
    fitStat(pr.league, "corners", pr.expected.corners, pairSum(f.corners));
    fitStat(pr.league, "cards", pr.expected.cards, pairSum(f.cards));
    fitStat(pr.league, "sot", pr.expected.sot, pairSum(f.sot));
  }
  for (const side of ["home", "away"]) {
    const rates = (pr.tackleRates || {})[side] || [];
    if (!rates.length) continue;
    const byName = new Map(rates.map((r) => [r.name, r.rate]));
    let exp = 0, act = 0;
    for (const p of (f.players || {})[side] || []) {
      const made = tacklesMade(p.stats && p.stats["Tackles Won"]);
      const rate = byName.get(p.name);
      // A player with no minutes tells us nothing, and a missing stat is not a zero.
      if (made == null || rate == null || !(p.minutes > 0)) continue;
      exp += rate * (p.minutes / 90); act += made;
    }
    if (exp > 0) fitStat(pr.league, "tackles", exp, act);
  }
  let n = 0, won = 0, said = 0;
  // This match's own closing-line contribution. T.clv keeps the running sum; these
  // three carry the same numbers for THIS match into the archive row, which is the
  // only form in which the comparison can ever be re-cut by league, by month or by
  // anything else not decided in advance.
  let ccN = 0, ccHawk = 0, ccMkt = 0, ccD2 = 0;
  // id -> outcome, so a builder ticket can be resolved from the same settlements
  // rather than re-settling its legs. A leg that returned "unknown" is simply
  // absent, which is what makes a ticket containing it countable as skipped.
  // legOut is RAW — the model's own call. legOutEP is the same legs settled the
  // way the Vault settles them, so the builder record can be compared with real
  // bets on equal terms. See newBuilders().
  const legOut = new Map(), legP = new Map(), legOutEP = new Map();
  // Tackles legs that could not be graded because 365Scores never named the
  // player's tackles. Collected here so the second source can be asked what it
  // would have done with them — see crossCheck.
  const unknownTackles = [], gradedTackles = [];
  const legAdj = new Map(), legPC = new Map();   // see liveNow, above
  // Taken BEFORE this match's legs are added to byKey, so the shift is the one the
  // app would have been using when these legs were offered, not one that has already
  // seen their outcome.
  const shiftsNow = learnShifts();
  /* THE CORRECTIONS AS THE BUILDER WOULD HAVE USED THEM. shiftsNow is the raw
     measurement, ungated, which is what abTally wants. This is the gated set —
     only the keys whose own walk-forward A/B has earned them — and it is what
     the live engine actually prices with. Recomputed per match like shiftsNow
     above it and for the same reason: this match's own legs are not in it yet,
     so the correction is the one the app would have been using when these legs
     were offered, not one that has already seen how they turned out. */
  const liveNow = liveShifts(shiftsNow).live;
  for (const leg of pr.legs) {
    const r = HawkSettle.legResult(leg, f);
    if (r !== "won" && r !== "lost") {
      const t = /^p:(home|away):\d+:tackles(\d*)$/.exec(leg.id || "");
      if (t && r === "unknown") {
        unknownTackles.push({ side: t[1], need: +t[2] || 1, p: leg.p,
          player: leg.player || String(leg.label || "").split(/:| to /)[0] });
      }
      // "void" is a different thing and must not land here: it means he did not
      // play, which the feed told us. "unknown" means nobody counted.
      if (r === "unknown" && pr.league && String(leg.id || "").startsWith("p:"))
        propGap(pr.league, leg.market).unknown++;
    }
    if (r !== "won" && r !== "lost") continue;   // didn't play, or no data
    const w = r === "won";
    legOut.set(leg.id, w); legP.set(leg.id, leg.p);
    /* What this leg's correction does to it, as a multiplier. The engine
       applies a correction exactly this way — `leg.adj` rescales the leg and
       the ticket maths multiplies the adjustments — so a ticket's corrected
       chance is its raw chance times the product of these. */
    {
      const k = HAWK.learnKey(leg.id, leg.market), f = k ? liveNow[k] : null;
      if (f && leg.p > 0 && leg.p < 1) {
        const pc = applyFit(leg.p, f);
        if (pc > 0 && pc < 1) { legAdj.set(leg.id, pc / leg.p); legPC.set(leg.id, pc); }
      }
    }
    // the same leg under Bet365's two settling rules
    const rv = HawkSettle.legResult(leg, f, { earlyPayout: true, subOn: true });
    legOutEP.set(leg.id, rv === "won" ? true : rv === "lost" ? false : w);
    abTally(shiftsNow, leg, w);
    slopeTally(shiftsNow, leg, w);
    /* Tackles legs that DID grade. HELD, not counted, and handed to crossCheck
       to be folded in only if FotMob actually resolved this match.

       It used to count here, in the main leg loop, which runs for EVERY graded
       match -- while the discarded half it is compared against is counted inside
       crossCheck, which returns early when FotMob has no match for the fixture.
       So the two halves spanned different populations and the report said "over
       the same matches" anyway. The comment at newSources says this was fixed
       after three mismatched-denominator bugs in two days; it was not. Found
       2026-12-01 by audit. SOURCE_VERSION bumped, because what is on the board
       was counted the old way. */
    if (/^p:(home|away):\d+:tackles\d*$/.test(leg.id || "") && leg.p > 0 && leg.p < 1)
      gradedTackles.push({ p: leg.p, won: w });
    n++; said += leg.p; if (w) won++;
    tally(T.byMarket[leg.market] ||= { n: 0, p: 0, won: 0 }, leg.p, w);
    if (String(leg.id || "").startsWith("p:")) {
      /* The market list the settler reset works from, learned instead of
         remembered. A `p:` leg is a player prop by construction, whatever its
         market is called, so this cannot drift out of step with engine.js the
         way a hand-kept list of names did. */
      if (!(T.propMarkets ||= []).includes(leg.market)) T.propMarkets.push(leg.market);
      // the other half of propGap's denominator, so the share is readable
      if (pr.league) propGap(pr.league, leg.market).graded++;
    }
    // HAWK vs the closing line on this exact leg (see closingChance above).
    const cc = closingChance(leg, f);
    if (cc) {
      /* THE SAME SCORE, KEYED BY LEAGUE AS WELL AS BY MARKET.

         The closing-line record has only ever been split by market, and across
         42,306 legs that came back level: HAWK is as good as the price and no
         better. But Bet365 quotes 20 markets on Serie A and 7 on Malta, and a
         book quoting 7 is not pricing them with the same care. If an edge
         survives anywhere it is in the thin leagues, and nothing here has ever
         looked.

         Screened 2026-11-29 on the only per-league closing prices that exist
         — the 1,278 graded sub-legs in the bet log — and every league came
         back inside the noise: the spread ran -0.005 (Ligue 1) to +0.003
         (Premier League) on a Brier scale where 100 legs carry 0.007 of noise
         on their own. But the leagues the question is actually about had 85
         legs across twelve of them, so that screen could not test them at all.

         This is the measurement that can. It promises nothing: the prior after
         today is that it comes back flat like every other cut. It costs two
         lines and a key in graded.json, and in a few months it answers the one
         question left that has never had data behind it. */
      const c = (T.clv ||= {})[leg.market] ||= { n: 0, hawk: 0, market: 0, p: 0, q: 0, won: 0, oneSided: 0 };
      const cl = pr.league
        ? ((T.clvLeague ||= {})[pr.league] ||= { n: 0, hawk: 0, market: 0, p: 0, q: 0, won: 0, oneSided: 0 })
        : null;
      /* WHAT `oneSided` IS, AND WHY CORRECT SCORE LIVES IN IT FOREVER.

         365Scores publishes each correct score as its own line type 126 with a
         single option, "Yes" -- 42 separate keys on one match, checked live
         2026-12-01, with no "any other score" catch-all. closingChanceFor needs
         two options at a line to divide by, so every one of those legs lands
         here and clv["Correct Score"] can never increment. 5,410 legs so far.

         It is tempting to de-margin ACROSS the 42 keys instead, and it would be
         wrong in HAWK's favour. Those 42 prices sum to 1.483 of implied chance
         on the match measured, and the scores they cover are not every score --
         5-0 and 6-2 are simply absent. Normalising to 1 over an incomplete
         partition inflates every q by the missing tail. A correct-score leg
         nearly always LOSES, and an inflated q on a loser scores WORSE on
         Brier, so the market would be handicapped and HAWK would read better
         than it is. Doing it fairly means renormalising HAWK's own grid over
         the same 42 scores, and a graded leg carries only its own chance.

         So it stays excluded from the forecast comparison, deliberately. What
         it does NOT have to be excluded from is the money, which needs the
         price and the outcome and no de-margining at all -- see the ledger's
         oneSided cells below. */
      if (!cc.demargined) { c.oneSided++; if (cl) cl.oneSided++; }
      else {
        const o = w ? 1 : 0;
        /* THE EDGE HAD NO ERROR BAR, and a Brier difference badly needs one.
           `market - hawk` is a SUM of per-leg differences; its spread is not
           recoverable from the two totals, so there was no way to tell +1.67
           per 1,000 on 1,548 legs from zero. The board had to either print it
           bare or colour it on nothing, and colouring it on nothing would break
           the one rule that page keeps.

           d is this leg's difference and d2 its square, which is all a standard
           error needs: mean = (market - hawk)/n, var = d2/n - mean², and the
           error on the mean is sqrt(var/n). Two lines, and the question
           "is this market really ahead of the close" becomes answerable.
           Added 2026-12-01. Rows recorded before it have no d2 and the board
           shows them without colour, which is what it did for all of them
           until now. */
        const d = (cc.q - o) ** 2 - (leg.p - o) ** 2;
        c.n++; c.won += o; c.p += leg.p; c.q += cc.q;
        c.hawk += (leg.p - o) ** 2;
        c.market += (cc.q - o) ** 2;
        c.d2 = +((c.d2 || 0) + d * d).toFixed(6);
        if (cl) {
          cl.n++; cl.won += o; cl.p += leg.p; cl.q += cc.q;
          cl.hawk += (leg.p - o) ** 2;
          cl.market += (cc.q - o) ** 2;
          cl.d2 = +((cl.d2 || 0) + d * d).toFixed(6);
        }
        ccN++; ccHawk += (leg.p - o) ** 2; ccMkt += (cc.q - o) ** 2; ccD2 += d * d;
      }
      // Same leg, same outcome, three reads of the price. Scored only when all
      // three answered, so the columns are always over identical legs — a method
      // that quietly declined the hard lines would otherwise look like the best one.
      const D = (T.demargin ||= newDemargin());
      if (!cc.all) D.skipped++;
      else {
        const o = w ? 1 : 0, cell = (D.byMarket[leg.market] ||= newDmCell());
        D.n++; cell.n++; cell.won += o;
        for (const k of ["prop", "power", "shin"]) {
          const e = (cc.all[k] - o) ** 2;
          D[k] += e; cell[k] += e;
        }
        cell.qProp += cc.all.prop; cell.qPower += cc.all.power; cell.qShin += cc.all.shin;
        const band = (D.bands ||= newDmBands()).find((b) => cc.all.prop >= b.lo && cc.all.prop < b.hi);
        if (band) {
          band.n++; band.won += o;
          band.qProp += cc.all.prop; band.qPower += cc.all.power; band.qShin += cc.all.shin;
        }
      }
      /* Scored only where every arm answered, which is three-way books —
         splitPowerChance falls back to plain power elsewhere and those rows
         would compare a method against itself. */
      if (cc.all && cc.all.d115 != null) {
        const S = (T.drawSplit ||= newDrawSplit());
        if ((S.ver || 0) !== 1) Object.assign(S, newDrawSplit());
        const o = w ? 1 : 0;
        const cell = S.byOutcome[/:draw$/.test(leg.id || "") ? "draw" : "decisive"];
        S.n++; cell.n++; cell.won += o;
        for (const k of DS_ARMS) {
          cell[k] += (cc.all[k] - o) ** 2;
          cell[DS_SAID[k]] += cc.all[k];
        }
      }
      // The money ledger (see EV_BANDS). Same legs as the closing-line block, so
      // the two can be read against each other: one says whether HAWK forecast
      // better, this says whether that was worth anything.
      if (cc.price > 1) {
        const o = w ? 1 : 0, edge = leg.p * cc.price - 1;
        const E = (T.ev ||= newEv());
        const put = (cell) => {
          cell.n++; cell.won += o; cell.stake++; cell.said += leg.p; cell.q += cc.q;
          if (o) cell.back = +(cell.back + cc.price).toFixed(3);
        };
        /* TWO LEDGERS, NOT ONE, AND THEY NEVER MIX.

           The main one keeps the `cc.demargined` gate it has always had, so it
           stays leg-for-leg the same population as the closing-line block above
           and the two can still be read against each other: one says whether
           HAWK forecast better, the other whether that was worth anything.

           But that gate was also throwing away every leg the book prices as a
           one-option line -- 5,410 correct scores and counting -- and the money
           question does not need de-margining at all. It needs the price you
           would have been paid and whether it landed, and both are right here.
           So those legs get their own bands rather than the bin. Separate
           because they are a different kind of bet (long prices, a market with
           a 48% book), and pooling them would move the headline for reasons
           that have nothing to do with HAWK being right. Added 2026-12-01; no
           EV_VERSION bump, because nothing already counted changes. */
        const side = cc.demargined ? E
          : (E.oneSided ||= { n: 0, bands: EV_BANDS.map(([lo, hi]) => ({ lo, hi, ...newEvCell() })), byMarket: {} });
        side.n++;
        const eb = side.bands.find((b) => edge >= b.lo && edge < b.hi);
        if (eb) put(eb);
        const mk = (side.byMarket[leg.market] ||= { all: newEvCell(), pos: newEvCell() });
        put(mk.all);
        if (edge >= E.minEdge) put(mk.pos);
      }
    }
    const key = HAWK.learnKey(leg.id, leg.market);
    if (key) {
      // A market whose model has been changed starts again: what was measured
      // was measured about a different model, and the board never forgets on its
      // own — it only adds, so a stale correction would outlive the bug it was
      // covering for by as many legs again.
      const ver = (HAWK.MODEL_VERSION || {})[key] || 1;
      const had = T.byKey[key];
      // Everything already on the board predates this and carries no version:
      // that IS version 1, not a mismatch, or the first run after this shipped
      // would throw away every market's record.
      if (!had) T.byKey[key] = { n: 0, p: 0, won: 0, ver };
      else if ((had.ver || 1) !== ver) {
        console.log(`[grade] ${key}: model v${ver} — starting its record over (was ${had.n} legs)`);
        T.byKey[key] = { n: 0, p: 0, won: 0, ver };
        if (T.keyBands) delete T.keyBands[key];
        /* AND THE EVIDENCE THAT LETS A CORRECTION OUT, which this did not
           touch — the bug that stopped the site deploying on 2026-12-02.

           byKey is the MEASUREMENT a shift is fitted from. T.ab is the
           walk-forward A/B that GATES it: liveShifts publishes a shift only
           once that market's own A/B has 500 legs and shows a gain. Resetting
           one without the other leaves a market able to publish a correction
           fitted on a handful of fresh legs, waved through by evidence
           gathered under the model that was just replaced.

           It happened the same day it was written. The card markets were
           bumped 2 -> 3 on 2026-12-01 because the settler had been counting
           "no card data" as a goalless booking match; byKey restarted and
           refilled overnight, T.ab kept its old legs from exactly that buggy
           era, and the gate let two freshly-fitted shifts straight out. On a
           small sample Over and Under are not mirror images, both came back
           positive, and the two sides of every team-cards line summed to
           102%. The safety test refused to deploy — which is the only reason
           this was caught rather than shipped.

           slopeAB goes too: it grades a slope against the shift it would
           replace, so it is evidence about the same dead model. */
        if (T.ab && T.ab.byKey) delete T.ab.byKey[key];
        if (T.slopeAB && T.slopeAB.byKey) delete T.slopeAB.byKey[key];
        dropFromLadders(T, key);
      }
      tally(T.byKey[key], leg.p, w);
      // The same split again, but per market: one figure per market says
      // whether HAWK is out, not how. A mean that is too high misses at every
      // line in one direction; tails that are too thin (OVERDISP) miss at both
      // ends and the other way in the middle. Only the curve tells them apart.
      const kb = (T.keyBands ||= {})[key] ||= newBands();
      const b = kb.find((x) => leg.p >= x.lo && leg.p < x.hi);
      if (b) tally(b, leg.p, w);
    }
    const band = T.bands.find((b) => leg.p >= b.lo && leg.p < b.hi);
    if (band) tally(band, leg.p, w);
    // By the LINE itself, which is the one cut that can say WHY a totals market is
    // off. The chance-band ladder cannot: a leg at 45% might be Over 2.5 for a weak
    // side or Over 6.5 for a strong one, and those two fail in opposite directions
    // when the variance is wrong. Against the line they separate cleanly.
    //
    //   mean too high      — every line misses the same way, a flat -2 or -3 across
    //                        2.5, 3.5, 4.5, 5.5, 6.5, 7.5
    //   variance too wide  — the miss ALTERNATES: low lines land more than said,
    //                        high lines fewer, crossing over around the middle
    //
    // Team Corners is -2.5 points over 6,452 legs with the match total calibrated at
    // 0.983, which says the split between the two sides is at fault, but not which
    // way. A 2,000,000-draw simulation of the engine's own corner path put the two
    // signatures at flat -2.1/-3.0 against an alternating +5.9/+3.2/0/-2.9/-4.0/-3.9
    // — nothing alike, and the aggregate throws away exactly the difference.
    // Match totals only. No player prop ends `:o<n>` or `:u<n>` today — they end in
    // the stat and its count, `:tackles1`, `:offsides2` — but one named `:u21` would
    // slip straight into a corner line's bucket, and a prop always carries `player`.
    const lineAt = leg.player ? null : /:([ou])(\d+(?:\.\d+)?)$/.exec(leg.id || "");
    if (lineAt) {
      const lk = `${leg.market} · ${lineAt[1] === "o" ? "Over" : "Under"} ${lineAt[2]}`;
      tally((T.byLine ||= {})[lk] ||= { n: 0, p: 0, won: 0 }, leg.p, w);
    }
    /* AND THE SAME LADDER FOR PLAYER PROPS, which the note above explains were
       left out only because their ids are shaped differently: `p:home:3:shots2`
       rather than `corners:o9.5`.

       They are the family that needs it most. The team totals carry OVERDISP
       terms; the props carry none at all, and they run 0.73 points optimistic
       over 543,527 legs without anyone being able to say whether the level is
       wrong or the SHAPE is. Those two want opposite fixes: a flat miss across
       1+, 2+, 3+ is a mean error and a single shift corrects it, while an
       alternating miss — optimistic low, pessimistic high — is the variance
       being too narrow, and a shift would fix the common lines and break the
       long ones.

       Measured 2026-11-30 on the team markets that DO have this ladder: no
       crossover anywhere, just a flat +1 to +2 points of Over-side pessimism.
       That answers the question for markets that already have a dispersion
       term and leaves it open for the ones that do not.

       Only the thresholded stats. `:score`, `:booked`, `:assist` and `:soa`
       carry no number and are single-line markets anyway, so byKey already
       says everything a ladder could. */
    const propAt = leg.player ? /^p:(?:home|away):\d+:([a-z]+?)(\d+)$/.exec(leg.id || "") : null;
    if (propAt) {
      const lk = `${leg.market} · ${propAt[2]}+`;
      tally((T.propLine ||= {})[lk] ||= { n: 0, p: 0, won: 0 }, leg.p, w);
    }
    // Per league, so "is HAWK better in Serie A than in La Liga" can be answered
    // from every match rather than from the handful you happened to bet on.
    if (pr.league) tally((T.byLeague ||= {})[pr.league] ||= { n: 0, p: 0, won: 0, matches: 0 }, leg.p, w);
    // Per league AND market. The corrections the builder applies are keyed on the
    // market alone, which assumes a market behaves the same everywhere — and it
    // demonstrably doesn't: the tackle rate that fits Brazil is 1.22 and the one
    // that fits Spain is 1.56, so a single number fitted across both is wrong in
    // both. Friendlies have been over-confident for weeks (39.6% said, 37.4%
    // landed) and cannot correct themselves for exactly this reason.
    // Recording it is cheap. APPLYING it is not yet possible and must not be
    // switched on because this exists: a league-and-market cell needs its own
    // LEARN_MIN before it means anything, and most cells will sit near zero for
    // months (Serie A has one graded match today). This is here to accumulate so
    // the question can be settled later with numbers instead of a third guess.
    if (pr.league && key) {
      const lk = ((T.byLeagueKey ||= {})[pr.league] ||= {});
      tally(lk[key] ||= { n: 0, p: 0, won: 0 }, leg.p, w);
    }
  }
  if (!n) continue;

  // ---- 1b: grade the tickets HAWK would have offered for this match ----
  // A ticket wins when every leg wins. One ungradeable leg makes the whole ticket
  // ungradeable — counted as `skipped`, never silently dropped, or the record
  // quietly excludes exactly the thin-lineup matches where props fail to settle.
  if ((pr.builders || []).length) {
    const B = (T.builders ||= newBuilders());
    if ((B.ver || 1) !== BUILDER_VERSION) {
      console.log(`[grade] builders: v${BUILDER_VERSION} — starting the ticket record over (was ${B.n})`);
      Object.assign(B, newBuilders());
    }
    // What the ticket OPENED with. The builder seeds from the favourite's result
    // leg, else its double chance, else the underdog's double chance — and that
    // last rule is the one nobody can check without this split.
    const fav = (pr.probs && (pr.probs.home || 0) >= (pr.probs.away || 0)) ? "home" : "away";
    const dog = fav === "home" ? "away" : "home";
    const openOf = (ids) =>
      ids.includes(`res:${fav}`) ? "favourite to win"
      : ids.includes(`dc:${fav}`) ? "favourite double chance"
      : ids.includes(`dc:${dog}`) ? "underdog double chance"
      : ids.includes(`res:${dog}`) ? "underdog to win"
      : ids.includes("res:draw") ? "the draw"
      : "no result leg";
    let graded = 0;
    for (const t of pr.builders) {
      const ids = t.ids || [];
      if (!ids.length || !ids.every((i) => legOut.has(i))) { B.skipped++; continue; }
      const w = ids.every((i) => legOut.get(i));
      const p = +t.p || 0, b365 = +t.b365 || 0;
      graded++;
      B.n++; B.p = +(B.p + p).toFixed(4); if (w) B.won++;
      /* …AND AGAIN WITH THE CORRECTIONS APPLIED, on the same tickets and the
         same skip rule, so the two tallies differ only in the chance.

         THE QUESTION THIS EXISTS TO ANSWER. The board grades the raw model on
         purpose — grade.mjs calls setLearning({}) so the record measures the
         model and not model-plus-correction — and on that record a ticket is
         over-stated by about 2.2% a LEG, compounding: measured 2026-12-01 over
         13,905 graded tickets, two legs landed 0.968 of what was said, three
         0.935, four 0.915, five 0.862, which is 0.984 / 0.978 / 0.978 / 0.971
         a leg. Five legs come out 14% over.

         What that does NOT say is whether the builder's own number is still
         over-stated, because ten markets carry a correction and those shrink
         per leg and compound the same way. So the raw figure cannot be
         subtracted off — it would double-count on half the board — and nobody
         has ever measured the corrected ticket. abTally does exactly this for
         a LEG; this is the same thing for the thing you actually bet.

         Recording only. The clamp is applied to the corrected chance too,
         because evaluate() caps a ticket at its smallest leg and a corrected
         ticket has to be capped at its smallest CORRECTED leg or the two
         tallies would differ by more than the correction. */
      {
        const L = (B.live ||= { n: 0, won: 0, p: 0, byLegs: {} });
        const ratio = ids.reduce((a, i) => a * (legAdj.get(i) ?? 1), 1);
        const floor = Math.min(...ids.map((i) => legPC.get(i) ?? legP.get(i)));
        const pc = Math.min(p * ratio, floor);
        if (pc > 0 && pc < 1) {
          L.n++; L.p = +(L.p + pc).toFixed(4); if (w) L.won++;
          const cell = (L.byLegs[t.n || ids.length] ||= { n: 0, p: 0, won: 0 });
          cell.n++; cell.p = +(cell.p + pc).toFixed(4); if (w) cell.won++;
        }
      }
      /* …and again under the Vault's rules, on the SAME tickets and the same
         skip rule, so the two tallies differ only in how a leg settles. */
      {
        const V = (B.vault ||= { n: 0, won: 0, p: 0, byLegs: {} });
        const wv = ids.every((i) => legOutEP.get(i));
        V.n++; V.p = +(V.p + p).toFixed(4); if (wv) V.won++;
        const cell = (V.byLegs[t.n || ids.length] ||= { n: 0, p: 0, won: 0 });
        cell.n++; cell.p = +(cell.p + p).toFixed(4); if (wv) cell.won++;
      }
      if (b365 > 1) { B.stake = (B.stake || 0) + 1; if (w) B.back = +((B.back || 0) + b365).toFixed(3); }
      // The clamp in evaluate() caps a ticket at its smallest leg's chance. Watching
      // how often it binds keeps it monitored rather than spot-checked.
      const smallest = Math.min(...ids.map((i) => legP.get(i)));
      if (p >= smallest - 1e-6) B.clamped++;
      tickTally(B.byLegs[t.n || ids.length] ||= newCell(), p, w, b365);
      tickTally(B.byOpen[openOf(ids)] ||= newCell(), p, w, b365);
      if (t.focus) tickTally(B.byFocus[t.focus] ||= newCell(), p, w, b365);
      tickTally(B.byChance.find((x) => p >= x.lo && p < x.hi), p, w, b365);
      if (t.agree != null) tickTally(B.byAgree.find((x) => t.agree >= x.lo && t.agree < x.hi), p, w, b365);
      // Was the "worth it" check right? p x b365 is what HAWK thought the ticket
      // was worth at the offered price; `back` is what it really returned.
      if (b365 > 1) {
        const edge = p * b365 - 1;
        const band = edge < -0.05 ? "HAWK said: poor value" : edge < 0.02 ? "HAWK said: about fair" : "HAWK said: worth it";
        tickTally(B.byWorth[band] ||= newCell(), p, w, b365);
      }
    }
    // Matches, not tickets. The ~10 tickets from one match open from the same result
    // leg and rise and fall together, so the honest sample size is this one.
    if (graded) B.matches++;
  }

  // Matches as well as legs: one match brings hundreds of legs and they share a
  // referee, two teams and one afternoon, so they are nowhere near independent.
  // A league needs MATCHES behind it before its number is worth reading.
  /* The early-payout model against what happened. Once per match and per side,
     not per leg: the question is about the match, and a result market has one
     home leg and one away leg by construction. f.twoUp is null when the goal
     events do not add up to the final score — the settler refuses to guess
     there and so does this. */
  if (pr.epFit && f.twoUp) {
    const ft = f.ft || [];
    for (const side of ["home", "away"]) {
      const e = pr.epFit[side];
      if (!e || !(e.twoUp >= 0)) continue;
      const wentUp = !!f.twoUp[side];
      const won = side === "home" ? ft[0] > ft[1] : ft[1] > ft[0];
      epTally(pr.league, "twoUp", e.twoUp, wentUp);
      if (e.bonus >= 0) epTally(pr.league, "bonus", e.bonus, wentUp && !won);
    }
  }
  if (pr.league && T.byLeague && T.byLeague[pr.league]) T.byLeague[pr.league].matches++;
  T.matches++; T.legs += n; graded++;
  // Week by week (Monday to Sunday, by kick-off) for the Vault's weekly report.
  const W = ((T.weeks ||= {})[mondayKey(pr.kickoff)] ||= { matches: 0, legs: 0, said: 0, won: 0, bigCalls: 0, bigRight: 0 });
  W.matches++; W.legs += n; W.said = +(W.said + said).toFixed(3); W.won += won;
  if (upset && upset.level >= 2) { W.bigCalls++; if (upset.failed) W.bigRight++; }
  T.recent.unshift({ id, league: pr.league, home: pr.home, away: pr.away, kickoff: pr.kickoff, score: f.ft.join("-"),
                     n, said: +(said / n).toFixed(3), got: +(won / n).toFixed(3), upset });
  T.recent = T.recent.slice(0, KEEP_RECENT);
  // THE ARCHIVE ROW. Written now because none of it can be recovered later: the
  // fixture leaves fixtures.json, 365Scores deletes its odds lines, and HAWK's
  // expectation for this match stops being computable the moment either happens.
  //
  // `expected` against `actual` is the pair statFit adds into a total and loses.
  // Holding both per match is what makes over-separation distinguishable from
  // over-dispersion, which grade.mjs:388 says is structurally impossible from sums.
  // `probs` is here for the draw lean: -2.24 points over 1,605 matches is currently
  // a single number that cannot be split by league, by book or by month.
  // Keys are spelled out rather than shortened. This file exists to be read months
  // from now by someone who has forgotten what it holds, and 30 bytes a row is a
  // cheaper price than a guess about what "k" meant.
  archiveRows.push({
    id, league: pr.league || null, ko: pr.kickoff, ft: f.ft,
    probs: pr.probs ? { home: r3(pr.probs.home), draw: r3(pr.probs.draw), away: r3(pr.probs.away),
                        // carried through so the blend weight stays answerable
                        // forever: `state.pending` is deleted the moment a match
                        // is graded, and this file is the only thing that keeps
                        ...(pr.probs.model ? { model: pr.probs.model } : {}),
                        ...(pr.probs.market ? { market: pr.probs.market } : {}),
                        ...(pr.probs.w != null ? { w: pr.probs.w } : {}),
                        ...(pr.probs.ignored ? { ignored: true } : {}) } : null,
    expected: pr.expected ? { corners: r3(pr.expected.corners), cards: r3(pairSum(pr.expected.cards)),
                              sot: r3(pairSum(pr.expected.sot)) } : null,
    actual: { corners: pairSum(f.corners), cards: pairSum(f.cards), sot: pairSum(f.sot) },
    legs: { n, said: r3(said), won },
    // Absent rather than zeroed when no leg had a two-sided closing price: a zero
    // here would read as "the market and HAWK tied", which is a different claim.
    // d2 rides along so the per-match archive row can carry an error bar too
    clv: ccN ? { n: ccN, hawk: r3(ccHawk), market: r3(ccMkt), d2: r3(ccD2) } : null,
    upset: upset && upset.level ? upset.level : null,
  });
  // Last, and in its own try/catch: the second source is a reader, and nothing it
  // does may cost a match its grade. Only for matches with player legs — a match
  // with none has nothing to cross-check and the fetch would be wasted.
  if ((f.players || {}).home) {
    try { await crossCheck(pr, f, unknownTackles, gradedTackles); }
    catch (e) { console.log(`[grade] cross-check skipped for ${id}: ${e.message}`); }
    // Third source, its own try/catch for the same reason: a reader may never cost
    // a match its grade, and one source being down must not take the other with it.
    try { await uefaCheck(pr, f); }
    catch (e) { console.log(`[grade] uefa check skipped for ${id}: ${e.message}`); }
    try { await espnCheck(pr, f); }
    catch (e) { console.log(`[grade] espn check skipped for ${id}: ${e.message}`); }
  }
}

// The per-league record of which markets the price book prices. Kept in state
// beside everything else, so it inherits the cache-then-live recovery; the
// derived table is published separately for the browser to read.
const depth = (state.bookDepth && state.bookDepth.ver === BookDepth.DEPTH_VERSION)
  ? state.bookDepth : BookDepth.newDepth();
let depthFolded = 0;

// 2. Save HAWK's chances for matches kicking off soon (the latest run before
// kick-off wins, so lineups and prices are as fresh as possible).
for (const league of HAWK.LEAGUES) {
  let list = [];
  try { list = await HAWK.fixtures(league); } catch { continue; }
  for (const f of list) {
    const ko = Date.parse(f.kickoff);
    if (!(ko > now && ko - now <= PREDICT_AHEAD_H * 3600e3)) continue;
    try {
      const m = await HAWK.match(league, f.id, true);
      // Belt and braces: the leg record has worked for 909 matches and a bug in
      // something recording-only must not be able to touch it.
      let builders = [];
      try { builders = sampleBuilders(f.id); }
      catch (e) { console.warn(`[grade] builders skipped for ${f.home} v ${f.away}: ${e.message}`); }
      builtTickets += builders.length;
      // Which markets the price book actually priced on this fixture. Free:
      // m.legs already carries the bookPrice odds365() found, so this counts
      // what is in hand rather than asking for anything. See
      // engine/bookdepth.mjs for why a market absent in one league is not the
      // same fact as a market the feed cannot see anywhere.
      try { if (BookDepth.fold(depth, league, m.legs)) depthFolded++; }
      catch (e) { console.warn(`[grade] bookdepth skipped for ${f.home} v ${f.away}: ${e.message}`); }
      state.pending[String(f.id)] = {
        league, home: f.home, away: f.away, kickoff: f.kickoff, at: new Date().toISOString(),
        // The derby flag HAWK priced this match with. Recorded so the card total
        // it lifted can be graded on derby matches alone: 59 derbies in 3,106
        // matches means the all-match card record would hide a 1.18x factor
        // whether it is right or wrong.
        ...(m.derby ? { derby: m.derby } : {}),
        // the early-payout model's two chances per side, for epTally above
        ...(m.epFit ? { epFit: m.epFit } : {}),
        legs: m.legs.filter((l) => !l.low_data).map((l) => ({ id: l.id, market: l.market, p: +(l.pRaw ?? l.p).toFixed(4),
                                                             ...(l.player ? { player: l.player } : {}) })),
        upset: m.upset ? { level: m.upset.level, fav: m.upset.fav, favFail: +m.upset.favFail.toFixed(3),
                           dogWin: +m.upset.dogWin.toFixed(3), net: +(m.upset.net || 0).toFixed(2) } : null,
        // What HAWK expected, for the expectation-against-outcome record. The totals
        // are one number each; tackles are per player, as an unscaled per-90 rate
        // (TACKLE_SCALE is deliberately left off so the record measures the rate
        // itself and the scale can be read straight off the result).
        expected: m.expected ? { corners: r3(m.expected.corners), cards: r3(pairSum(m.expected.cards)),
                                 sot: r3(pairSum(m.expected.sot)) } : null,
        tackleRates: Object.fromEntries(["home", "away"].map((side) => [side,
          ((m.players || {})[side] || []).filter((p) => p.name && p.has_data && p.x && p.x.tackles > 0)
            .map((p) => ({ name: p.name, rate: +p.x.tackles.toFixed(3) }))])),
        /* THE TWO HALVES OF THE BLEND, not only the number they make.

           HAWK mixes its own ratings with the de-margined market at a fixed
           0.7 market / 0.3 model, and only the mixture has ever been written
           down — so "is 0.7 the right weight" has never been answerable, at
           any price, because the inputs were gone by the time the result
           arrived.

           The weight has no published anchor. The one rigorous football study
           fits a per-match weight and lands nearer 50/50; information-overlap
           theory argues the opposite, that a model built on the same public
           feeds the book has already priced should defer MORE. The sign is
           genuinely open, and this is the cheapest possible way to settle it:
           six numbers a match, and in a few months every weight from 0 to 1
           can be scored retrospectively without re-running anything.

           Recording only. Nothing here changes a price. */
        probs: { home: +m.probs.home.toFixed(3), draw: +m.probs.draw.toFixed(3), away: +m.probs.away.toFixed(3),
                 ...(m.probs.model ? { model: [r3(m.probs.model.home), r3(m.probs.model.draw), r3(m.probs.model.away)] } : {}),
                 ...(m.probs.market ? { market: [r3(m.probs.market.home), r3(m.probs.market.draw), r3(m.probs.market.away)] } : {}),
                 ...(m.probs.mix && m.probs.mix.market != null ? { w: r3(m.probs.mix.market) } : {}),
                 ...(m.probs.mix && m.probs.mix.ignored ? { ignored: true } : {}) },
        ...(builders.length ? { builders } : {}),
      };
      predicted++;
    } catch (e) { console.warn(`skipped ${f.home} v ${f.away}: ${e.message}`); }
  }
}

// 3. Write.
// HAWK's 1X2 prediction for every match it saved (upcoming, and finished in
// the last 4 days with the score) — the Scores page shows them in its list.
for (const [id, d] of Object.entries(state.done || {})) if (now - Date.parse(d.kickoff) > 4 * 86400e3) delete state.done[id];
const predictions = {};
for (const [id, pr] of Object.entries(state.pending)) if (pr.probs) predictions[id] = { probs: pr.probs, level: pr.upset ? pr.upset.level : null, kickoff: pr.kickoff };
for (const [id, d] of Object.entries(state.done || {})) predictions[id] = d;
await writeFile(path.join(ROOT, "data", "predictions.json"), JSON.stringify({ updated: new Date().toISOString(), matches: predictions }));
// Keep the last 12 weeks.
if (T.weeks) for (const k of Object.keys(T.weeks).sort().slice(0, -12)) delete T.weeks[k];
// Phase 1a records builder tickets but nothing reads them yet, so until 1b grades
// them the only evidence it is working at all is a console line in a run log — and
// the grading step is continue-on-error, so a sampleBuilders() that quietly returned
// nothing would leave every run green and the week of data this needs simply absent.
// The inventory goes into graded.json instead, where one fetch answers it.
const pendingBuilders = Object.values(state.pending || {}).filter((p) => (p.builders || []).length);
const storedTickets = pendingBuilders.reduce((a, p) => a + p.builders.length, 0);
state.builderSeen = (state.builderSeen || 0) + builtTickets;
if (!state.builderSince && builtTickets) state.builderSince = new Date().toISOString();
// The market-depth table, written before the state for the same reason the
// archive is: the tally it updates has to be the one that gets saved.
state.bookDepth = depth;
const depthReport = BookDepth.report(depth);
try {
  await mkdir(path.join(ROOT, "data"), { recursive: true });
  await writeFile(path.join(ROOT, "data", "bookdepth.json"),
    JSON.stringify({ ver: depthReport.ver, updated: new Date().toISOString(),
                     minFixtures: BookDepth.MIN_FIXTURES, absent: depthReport.absent }));
  console.log(`[grade] BOOKDEPTH: ${depthFolded} fixture(s) counted this run, `
    + `${depthReport.cells} league/market cells, up to ${depthReport.maxSeen} fixtures each, `
    + `${depthReport.absentCount} market(s) confirmed unpriced in `
    + `${Object.keys(depthReport.absent).length} league(s)`);
  for (const [lg, ms] of Object.entries(depthReport.absent))
    console.log(`[grade]   ${lg}: no ${ms.join(", ")}`);
} catch (e) {
  console.log(`[grade] BOOKDEPTH: skipped (${e.message})`);
}

// The archive, written BEFORE the state so that the row counts it updates are the
// ones saved. `counts` is this run's only defence against silently truncating the
// file — see engine/archive.mjs.
const arch = { months: [], rows: 0, refused: 0 };
try {
  const counts = ((state.archive ||= {}).counts ||= {});
  const byMonth = {};
  // A row with no readable kick-off would file itself under month "" and be written
  // to ".jsonl", which months() then skips by regex — the rows would be on disk and
  // invisible, which is worse than dropping them. Counted out loud instead.
  let undated = 0;
  for (const row of archiveRows) {
    const mo = Archive.monthOf(row.ko);
    if (!/^\d{4}-\d{2}$/.test(mo)) { undated++; continue; }
    (byMonth[mo] ||= []).push(row);
  }
  if (undated) console.log(`[grade] ARCHIVE: ${undated} row(s) dropped — no readable kick-off`);
  const rep = await Archive.save(ARCHIVE_DIR, LIVE, byMonth, counts);
  arch.months = Object.keys(counts).sort();
  arch.rows = Object.values(counts).reduce((a, b) => a + b, 0);
  arch.refused = rep.refused.length;
  const added = rep.written.reduce((a, w) => a + w.added, 0);
  console.log(`[grade] ARCHIVE: ${arch.rows} match rows across ${arch.months.length} month(s), `
    + `${added} added this run (${archiveRows.length} graded)`);
  // A refusal means this run could not see the real file. Said loudly on purpose:
  // the failure mode it prevents is a green run that deletes months of evidence.
  for (const r of rep.refused) {
    console.log(`[grade]   ⚠️ REFUSED to write ${r.month}: loaded ${r.found} rows (${r.source}) `
      + `but state remembers ${r.expected}. Nothing overwritten — the archive is intact, `
      + `this run's rows for that month are lost.`);
  }
} catch (e) {
  // Never let the archive cost a run its state. A missed run is recoverable; a
  // state file that was not written is the whole grading record.
  console.log(`[grade] ARCHIVE: skipped (${e.message})`);
}
await mkdir(path.dirname(STATE_FILE), { recursive: true });
await writeFile(STATE_FILE, JSON.stringify(state));
// The corrections the app actually applies, in its own small file. Separate from
// graded.json on purpose: a page has to have this before it prices anything, and
// making every page pull the whole 96KB record to get a few hundred bytes of
// shifts would be the wrong trade. `held` is published alongside so the Board can
// show what is being withheld and why, instead of recomputing a second opinion
// that disagrees with what is live.
const CORR = liveShifts(learnShifts());
await writeFile(path.join(ROOT, "data", "learn.json"), JSON.stringify({
  updated: new Date().toISOString(), ver: AB_VERSION,
  // minGain stays published as the number the Board labels a held row with, so
  // an older deploy of the page keeps working; minSigma is the live rule.
  minN: LIVE_MIN_N, minSigma: LIVE_MIN_SIGMA, minGain: 0.5,
  shifts: CORR.live, held: CORR.held,
  // What the auto-builder should reach for last. Separate from `shifts` because
  // it answers a different question — see TRUST_WEIGHT.
  trust: CORR.trust, trustWeight: TRUST_WEIGHT,
}));
await writeFile(path.join(ROOT, "data", "graded.json"), JSON.stringify({
  updated: new Date().toISOString(), matches: T.matches, legs: T.legs, waiting: Object.keys(state.pending).length,
  byMarket: T.byMarket, byKey: T.byKey, byLeague: T.byLeague || {}, bands: T.bands,
  keyBands: T.keyBands || {},
  recent: T.recent.slice(0, KEEP_RECENT), upsets: T.upsets, upsetNet: T.upsetNet || [],
  statFit: T.statFit || {}, byLeagueKey: publishedLeagueKeys(),
  propGap: publishedPropGap(), propGapMin: PUBLISH_GAP_MIN, settleVer: SETTLE_VERSION,
  propMarkets: (T.propMarkets || []).slice().sort(),
  epFit: T.epFit || {},
  // Which markets the price book does not price, per league. The builder reads
  // data/bookdepth.json rather than this; this is so the Board can show the
  // evidence behind it — how many fixtures each verdict rests on.
  bookDepth: { ver: depthReport.ver, leagues: depthReport.leagues, cells: depthReport.cells,
               maxSeen: depthReport.maxSeen, minFixtures: BookDepth.MIN_FIXTURES,
               absent: depthReport.absent, at: "data/bookdepth.json" },
  // Where the per-match rows are, and how many. The rows themselves are NOT here —
  // the builder downloads this file on every visit. See engine/archive.mjs.
  // `refused` is published so the Action can ALERT on it. A guard nobody is told
  // about is half a guard, and this is the class of failure that has bitten this
  // repo most: the run goes green and something quietly stops happening.
  archive: { months: arch.months, rows: arch.rows, refused: arch.refused,
             at: "data/grading/archive/<month>.jsonl" },
  result: T.result || newResult(), drawBands: T.drawBands || newDrawBands(),
  byLine: publishedLines(), propLine: publishedPropLines(),
  drawSplit: T.drawSplit || null, weeks: T.weeks || {},
  // HAWK's Brier against the closing line's, on the same legs. `hawk` lower than
  // `market` means HAWK forecast that market better than the price did.
  clv: T.clv || {}, clvLeague: T.clvLeague || {}, demargin: T.demargin || newDemargin(), ev: T.ev || newEv(),
  slopeAB: T.slopeAB || newSlopeAB(),
  // 1a's counters: what the sampler is recording right now. `stored` is a QUEUE,
  // not a stockpile — a match's tickets are deleted with its pending entry the
  // moment it grades, which is why 1b has to grade them in the same pass.
  builders: { recorded: builtTickets, stored: storedTickets, matches: pendingBuilders.length,
    seen: state.builderSeen || 0, since: state.builderSince || null },
  // 1b: the tickets themselves, graded. `byAgree` is the block that says whether
  // the correlation factor is right; `matches` is the honest sample size.
  tickets: T.builders || null,
  // The second source's running report. Recorded, never applied — see crossCheck.
  sources: T.sources || null,
  // The third source: whether 365Scores' silence is really a zero. Recorded, never
  // applied — see espnCheck.
  espn: T.espn || null,
  // see uefaCheck — recorded, never applied
  uefa: T.uefa || null,
  // Raw chances against corrected ones, by Brier score: does the learning help?
  ab: T.ab || null,
}));
console.log(`graded ${graded} matches, saved predictions for ${predicted}; totals: ${T.matches} matches, ${T.legs} legs, ${Object.keys(state.pending).length} waiting`);
console.log(`[grade] recorded ${builtTickets} builder ticket(s) across ${predicted} prediction(s)`);
{
  const B = T.builders || {};
  if (B.n) {
    const pct = (c) => c.n ? `${(100 * c.won / c.n).toFixed(1)}% vs ${(100 * c.p / c.n).toFixed(1)}% said` : "—";
    const ret = (c) => c.stake ? ` · ${(c.back / c.stake).toFixed(2)} back per 1` : "";
    console.log(`[grade] TICKETS (1b): ${B.n} graded over ${B.matches} match(es), ${B.skipped} skipped — `
      + `${(100 * B.won / B.n).toFixed(1)}% landed vs ${(100 * B.p / B.n).toFixed(1)}% said`
      + (B.stake ? ` · ${((B.back || 0) / B.stake).toFixed(2)} back per 1 staked` : ""));
    // The one that settles whether `agree` is right: if HAWK's ticket chances are
    // too harsh, the gap widens as `agree` climbs.
    for (const b of B.byAgree) if (b.n) console.log(`[grade]   agree ${b.lo}-${b.hi}: ${b.n} tickets  ${pct(b)}${ret(b)}`);
    /* These two were marooned 145 lines below, inside the FotMob block, where
       B, pct and ret are all out of scope. They threw a ReferenceError on
       EVERY run — and because the three output files are written before this
       point and the workflow step carries continue-on-error, the health check
       reported "all written this run" every time.

       Everything after the throw never executed: the closing-line report, the
       de-margining A/B and the money ledger. None of those three has ever
       printed. Found 2026-12-01 by audit. */
    /* Raw against corrected, by leg count — the two lines that say whether the
       per-leg over-statement survives the corrections the builder actually
       uses. Printed side by side because the comparison is the whole point;
       either column alone says nothing. */
    if (B.live && B.live.n >= 200) {
      const rel = (c) => (c.p > 0 ? c.won / c.p : 0);
      console.log(`[grade]   THE TICKET, RAW AGAINST CORRECTED (${B.live.n} tickets):`);
      for (const k of Object.keys(B.byLegs).sort((a, b) => +a - +b)) {
        const r = B.byLegs[k], l = (B.live.byLegs || {})[k];
        if (!r || !r.n || !l || !l.n) continue;
        const rr = rel(r), lr = rel(l);
        console.log(`[grade]     ${k} legs  raw said ${(100 * r.p / r.n).toFixed(1)}% landed ${(100 * r.won / r.n).toFixed(1)}% (${rr.toFixed(3)})`
          + `   corrected said ${(100 * l.p / l.n).toFixed(1)}% (${lr.toFixed(3)})`
          + `   ${Math.abs(lr - 1) < Math.abs(rr - 1) ? "closer" : "no better"}`);
      }
    }
    for (const [k, c] of Object.entries(B.byOpen)) if (c.n) console.log(`[grade]   opened ${k}: ${c.n} tickets  ${pct(c)}${ret(c)}`);
    console.log(`[grade]   the smallest-leg clamp bound on ${B.clamped} of ${B.n}`);
  } else {
    console.log(`[grade] TICKETS (1b): nothing graded yet (${(T.builders || {}).skipped || 0} skipped)`);
  }
}
{
  const A = T.ab;
  if (A && A.n) {
    const raw = A.rawBrier / A.n, adj = A.adjBrier / A.n;
    const better = raw - adj;
    console.log(`[grade] LEARNING A/B: ${A.n} legs (${A.shifted} carried a correction) — `
      + `Brier raw ${raw.toFixed(5)} vs corrected ${adj.toFixed(5)}  `
      + `${better > 0 ? `the correction HELPS by ${(better * 1e4).toFixed(1)} per 10k`
                      : `the correction HURTS by ${(-better * 1e4).toFixed(1)} per 10k`}`);
    // Only the markets a correction actually touched, worst first: a market where
    // the shift makes things worse is one that is being over-corrected live.
    const rows = Object.entries(A.byKey)
      .filter(([, c]) => c.n >= 200 && Math.abs(c.said - c.adjSaid) > 0.5)
      .map(([k, c]) => [k, c, (c.raw - c.adj) / c.n])
      .sort((a, b) => a[2] - b[2]);
    for (const [k, c, d] of rows.slice(0, 6)) {
      console.log(`[grade]   ${k.padEnd(32)} n=${String(c.n).padStart(6)}  `
        + `said ${(100 * c.said / c.n).toFixed(1)}% -> ${(100 * c.adjSaid / c.n).toFixed(1)}%  `
        + `landed ${(100 * c.won / c.n).toFixed(1)}%  Brier ${d > 0 ? "better" : "WORSE"} by ${(Math.abs(d) * 1e4).toFixed(1)} per 10k`);
    }
    // What of that actually reaches the app. The gap between these two lines is
    // the gate doing its job; if they ever converge, every market has earned it.
    const gatedGain = Object.entries(A.byKey)
      .filter(([k]) => CORR.live[k] !== undefined)
      .reduce((s, [, c]) => s + (c.raw - c.adj), 0);
    console.log(`[grade] LIVE CORRECTIONS: ${Object.keys(CORR.live).length} market(s) applied, `
      + `${CORR.held.length} withheld (need n>=${LIVE_MIN_N} and gain>=${LIVE_MIN_SIGMA}σ)  — `
      + `gated worth ${(gatedGain / A.n * 1e4).toFixed(2)} per 10k vs ${(better * 1e4).toFixed(2)} ungated`);
    for (const h of CORR.held.slice(0, 6)) {
      console.log(`[grade]   withheld ${h.key.padEnd(32)} n=${String(h.n).padStart(6)}`
        + `  gain ${h.gain >= 0 ? "+" : ""}${h.gain}  = ${h.sigma >= 0 ? "+" : ""}${h.sigma}σ`
        + `${h.n >= LIVE_MIN_N && Math.abs(h.sigma) < LIVE_MIN_SIGMA ? "  (inside its own noise)" : ""}`);
    }
    // UEFA, and the tackle unit it exists to settle.
    const UF = T.uefa;
    if (UF && UF.resolved) {
      console.log(`[grade] UEFA: ${UF.resolved}/${UF.matches} match(es) resolved, ${UF.players} player(s) compared`);
      const t = UF.tackleUnit || {};
      if (t.n) {
        console.log(`[grade]   TACKLE UNIT over ${t.n} player(s) — 365Scores "won/made" against UEFA's two fields:`);
        console.log(`[grade]     365 numerator = UEFA tackles_won  ${t.s365NumIsWon}/${t.n}`
          + `   (crossed, should be low: numerator = tackles ${t.s365NumIsMade}/${t.n})`);
        console.log(`[grade]     365 denominator = UEFA tackles    ${t.s365DenIsMade}/${t.n}`
          + `   (crossed, should be low: denominator = won ${t.s365DenIsWon}/${t.n})`);
        console.log(`[grade]     totals — 365 ${t.sumS365Num}/${t.sumS365Den}   UEFA ${t.sumUefaWon}/${t.sumUefaMade}`);
      }
    }
    // The early-payout model: the one chance on a result market that is HAWK's
    // own rather than the book's price read back.
    const EP = (T.epFit || {}).ALL || {};
    for (const [kind, label] of [["twoUp", "goes 2 clear"], ["bonus", "2 clear AND fails to win"]]) {
      const c = EP[kind];
      if (!c || !c.n) continue;
      const said = 100 * c.said / c.n, got = 100 * c.got / c.n;
      console.log(`[grade] EARLY PAYOUT ${label.padEnd(24)} n=${String(c.n).padStart(6)}  `
        + `said ${said.toFixed(2)}%  happened ${got.toFixed(2)}%  ${got - said >= 0 ? "+" : ""}${(got - said).toFixed(2)} pts`);
    }
    // The slope, graded against the shift it would replace. A market only ever
    // rotates live once this says so; everything else publishes slope = 1.
    const S = T.slopeAB || newSlopeAB();
    const sRows = Object.entries(S.byKey || {}).filter(([, c]) => c.n >= 200)
      .map(([k, c]) => [k, c, +(c.shift - c.both).toFixed(2)])
      .sort((a, b) => b[2] - a[2]);
    if (sRows.length) {
      console.log(`[grade] SLOPE A/B over ${S.n} leg(s) — does rotating the curve beat shifting it?`);
      for (const [k, c, gain] of sRows.slice(0, 8))
        console.log(`[grade]   ${k.padEnd(32)} n=${String(c.n).padStart(6)}  slope ${(c.slope ?? 1).toFixed(3)}  `
          + `shift ${c.shift.toFixed(1)} vs both ${c.both.toFixed(1)}  ${gain >= 0 ? "+" : ""}${gain}`
          + `${c.n >= LIVE_MIN_N && gain >= SLOPE_MIN_GAIN ? "  ← LIVE" : ""}`);
    } else {
      console.log(`[grade] slope A/B: ${S.n} leg(s) so far, no key has 200 yet`);
    }
  }
}
// Is HAWK wrong about how much football varies, or about how much matches
// differ from each other? Two causes of the same rotated ladder, two different
// fixes, and until now nothing could tell them apart. See newSpread.
{
  const all = (T.statFit || {}).ALL || {};
  const rows = Object.entries(all).map(([stat, s]) => [stat, spreadFit(s.spread)]).filter(([, f]) => f);
  if (rows.length) {
    console.log(`[grade] SPREAD — what HAWK gets wrong about variation:`);
    for (const [stat, f] of rows) {
      const sep = !f.sure ? "separation not distinguishable from right"
                : f.beta < 1 ? `separates ${((1 - f.beta) * 100).toFixed(0)}% too much`
                : `separates ${((f.beta - 1) * 100).toFixed(0)}% too little`;
      const dis = f.v > 1.12 ? `needs OVERDISP ≈ ${f.v.toFixed(2)}`
                : f.v < 0.9 ? `less random than Poisson (check the inputs)` : "Poisson spread is about right";
      console.log(`[grade]   ${stat.padEnd(9)} ${String(f.n).padStart(5)} matches  expected ${f.mExp} got ${f.mAct}  `
        + `beta ${f.beta.toFixed(3)} ±${f.se.toFixed(3)} (${sep})  ·  v ${f.v.toFixed(2)} (${dis})`);
    }
  } else {
    const have = Object.values(all).reduce((a, s) => Math.max(a, (s.spread || {}).n || 0), 0);
    console.log(`[grade] spread: ${have} match(es) recorded, need 200 before it can be read`);
  }
}
{
  const E = T.espn;
  if (E && E.matches) {
    console.log(`[grade] THIRD SOURCE (ESPN): ${E.resolved}/${E.matches} matches resolved `
      + `(${E.unresolved} unresolved, ${E.noSlug} no ESPN slug), ${E.players} players compared, `
      + `${E.unmatched} unmatched, ${E.unused} unused subs dropped`);
    let silent = 0, nonZero = 0, missed = 0;
    for (const k of ESPN_FIELDS) {
      const c = E.fields[k];
      if (!c || (!c.n && !c.onlyEspn && !c.only365)) continue;
      const sil = c.silentZero + c.silentNonZero;
      silent += sil; nonZero += c.silentNonZero; missed += c.silentGap;
      console.log(`[grade]   ${k.padEnd(9)} ${String(c.n).padStart(6)} compared`
        + (c.n ? `, ${(100 * c.differ / c.n).toFixed(1)}% differ` : "")
        + `, 365-only ${c.only365}, espn-only ${c.onlyEspn}`
        + (sil ? `  |  365Scores silent ${sil}, of which ${c.silentNonZero} NOT zero on ESPN`
            + (c.silentNonZero ? ` (${(100 * c.silentNonZero / sil).toFixed(1)}%, ${c.silentGap} total unseen)` : "") : ""));
    }
    // The verdict. hawk-settle scores a silent row as zero, so a silent row that is
    // not zero is a leg settled wrongly — in the Vault as well as here.
    if (silent) {
      const rate = 100 * nonZero / silent;
      console.log(`[grade]   VERDICT: 365Scores was silent on ${silent} player-fields; `
        + `${nonZero} (${rate.toFixed(2)}%) were not zero on ESPN, ${missed.toFixed(0)} unseen in total.`);
      console.log(rate < 1
        ? `[grade]   ^ silence is a zero. The assumption hawk-settle already makes holds.`
        : `[grade]   ^ silence is NOT reliably a zero. Every one of those is a leg settled as a `
          + `loss on a missing row, in the Vault too. Next step is leg-level, not field-level.`);
    }
  }
}
{
  const S = T.sources;
  if (S && S.matches) {
    console.log(`[grade] SECOND SOURCE (FotMob): ${S.resolved}/${S.matches} matches resolved, `
      + `${S.players} players compared, ${S.unmatched} unmatched`);
    for (const k of SRC_FIELDS) {
      const c = S.fields[k];
      if (!c || (!c.n && !c.onlyFM && !c.only365)) continue;
      console.log(`[grade]   ${k.padEnd(9)} ${String(c.n).padStart(6)} compared`
        + (c.n ? `, ${(100 * c.differ / c.n).toFixed(1)}% differ` : "")
        + `, 365-only ${c.only365}, fotmob-only ${c.onlyFM}`
        + (c.silentNonZero ? ` (${c.silentNonZero} where 365Scores is silent and FotMob is NOT zero)` : ""));
    }
    const r = S.rescue;
    if (r.ungraded) {
      console.log(`[grade]   tackles legs HAWK left ungraded: ${r.ungraded}; FotMob could settle ${r.settleable}.`);
      // Both figures over the SAME legs — the ones that had a chance to compare.
      if (r.saidN) {
        const said = 100 * r.said / r.saidN, got = 100 * r.wonOfSaidN / r.saidN;
        console.log(`[grade]   of ${r.saidN} with a chance attached: HAWK said ${said.toFixed(1)}%, `
          + `${got.toFixed(1)}% would have won (gap ${got - said >= 0 ? "+" : ""}${(got - said).toFixed(1)}). `
          + `Recorded only — settlement unchanged.`);
        if (r.saidN >= 200 && said - got > 10) {
          console.log(`[grade]   ^ the board never sees these, and they lose far more often than HAWK said. `
            + `Player Tackles' record is measured without its losers.`);
        }
        // The comparison that means something: both halves, same matches.
        if (r.graded) {
          const gs = 100 * r.gradedSaid / r.graded, gw = 100 * r.gradedWon / r.graded;
          const allN = r.graded + r.saidN, allW = r.gradedWon + r.wonOfSaidN, allS = r.gradedSaid + r.said;
          console.log(`[grade]   over the same matches: ${r.graded} tackles legs GRADED `
            + `(said ${gs.toFixed(1)}%, landed ${gw.toFixed(1)}%) and ${r.saidN} DISCARDED `
            + `(said ${said.toFixed(1)}%, landed ${got.toFixed(1)}%).`);
          console.log(`[grade]   both together: ${allN} legs, said ${(100 * allS / allN).toFixed(1)}%, `
            + `landed ${(100 * allW / allN).toFixed(1)}% — gap ${(100 * (allW - allS) / allN).toFixed(1)} `
            + `against the board's ${(gw - gs).toFixed(1)}. THAT difference is what dropping them hides.`);
        }
      } else {
        console.log(`[grade]   none of them carried a chance yet — no verdict.`);
      }
    }
  }
}
// Closing line: the markets where HAWK forecast better than the price, worst gap
// first. A negative `edge` means the closing line beat HAWK on those legs.
{
  const rows = Object.entries(T.clv || {}).filter(([, c]) => c.n >= 200)
    .map(([m, c]) => [m, c.n, (c.market - c.hawk) / c.n]);
  if (rows.length) {
    console.log(`[grade] HAWK vs the closing line (Brier, 200+ legs; + means HAWK forecast it better):`);
    for (const [m, n, edge] of rows.sort((a, b) => b[2] - a[2]))
      console.log(`[grade]   ${m.padEnd(30)} ${String(n).padStart(6)} legs   ${edge >= 0 ? "+" : ""}${(1000 * edge).toFixed(2)} per 1000`);
  } else {
    console.log(`[grade] closing line: no market has 200 two-sided legs yet (${Object.keys(T.clv || {}).length} started)`);
  }
}
// Which read of a closing price predicts best. Proportional is what HAWK uses
// everywhere today; the other two correct the lean it has towards long prices.
// A switch needs this to be decided, not leading — see grade-demargin.mjs.
{
  const D = T.demargin || newDemargin();
  if (D.n >= 200) {
    const per = (x) => `${(1000 * x / D.n).toFixed(2)}`;
    const best = ["prop", "power", "shin"].reduce((a, k) => (D[k] < D[a] ? k : a), "prop");
    console.log(`[grade] DE-MARGINING over ${D.n} leg(s) (Brier per 1000, lower is better; `
      + `${D.skipped} skipped as not comparable):`);
    console.log(`[grade]   proportional ${per(D.prop)}   power ${per(D.power)}   shin ${per(D.shin)}`
      + `   — best: ${best}${best === "prop" ? " (what HAWK uses — nothing to change)" : ""}`);
    // The ladder, not a per-market mean: see newDmBands. The long prices sit in
    // the bottom band, so that row is where the three reads have to disagree —
    // if they do not, there is nothing here worth switching for.
    for (const b of (D.bands || []).filter((x) => x.n >= 50)) {
      const q = (s) => `${(100 * s / b.n).toFixed(1)}%`;
      console.log(`[grade]   ${String(Math.round(100 * b.lo)).padStart(3)}-${String(Math.round(100 * b.hi))}%`
        + ` ${String(b.n).padStart(6)} legs   landed ${q(b.won).padStart(6)}`
        + `   prop ${q(b.qProp)} · power ${q(b.qPower)} · shin ${q(b.qShin)}`);
    }
  } else {
    console.log(`[grade] de-margining: ${D.n} comparable leg(s) so far, need 200 (${D.skipped} not comparable)`);
  }
}
// The money ledger. Flat 1 unit a leg at the closing price, by the edge HAWK
// claimed. The question is whether the right-hand bands pay: if HAWK calling
// something 5% value does not return more than HAWK calling it 5% bad, the
// claim is decoration. Read it slowly — 500 legs in a band is still noise.
{
  const E = T.ev || newEv();
  const roi = (c) => (c.stake ? `${((c.back - c.stake) / c.stake * 100 >= 0 ? "+" : "")}${((c.back - c.stake) / c.stake * 100).toFixed(1)}%` : "—");
  if (E.n >= 200) {
    console.log(`[grade] MONEY LEDGER over ${E.n} leg(s) — flat 1u at the closing price, by HAWK's claimed edge:`);
    for (const b of E.bands.filter((x) => x.n)) {
      const lbl = `${b.lo <= -9 ? "   <" : (100 * b.lo).toFixed(0)}${b.lo <= -9 ? "" : "%"} to ${b.hi >= 9 ? "+∞" : `${(100 * b.hi).toFixed(0)}%`}`;
      console.log(`[grade]   edge ${lbl.padStart(14)}  ${String(b.n).padStart(6)} legs   `
        + `won ${String(b.won).padStart(5)} vs ${b.said.toFixed(1).padStart(7)} expected   returns ${roi(b).padStart(7)}`);
    }
    // Which markets pay WHEN HAWK SAYS SO — the cell a selection rule would use.
    const rows = Object.entries(E.byMarket).filter(([, m]) => m.pos.n >= 100)
      .sort((a, b) => (b[1].pos.back - b[1].pos.stake) / b[1].pos.stake - (a[1].pos.back - a[1].pos.stake) / a[1].pos.stake);
    if (rows.length) {
      console.log(`[grade]   markets where HAWK claimed ${(100 * E.minEdge).toFixed(0)}%+ edge (100+ legs), best first:`);
      for (const [m, c] of rows)
        console.log(`[grade]     ${m.padEnd(26)} ${String(c.pos.n).padStart(5)} legs  ${roi(c.pos).padStart(7)}   (all legs in this market: ${roi(c.all)})`);
    } else {
      console.log(`[grade]   no market has 100 legs at ${(100 * E.minEdge).toFixed(0)}%+ claimed edge yet`);
    }
  } else {
    console.log(`[grade] money ledger: ${E.n} priced leg(s) so far, need 200`);
  }
  // The legs the forecast block cannot score: one-option lines, almost all of
  // them correct scores. Reported apart from the headline on purpose.
  const O = E.oneSided;
  if (O && O.n) {
    console.log(`[grade] money ledger, ONE-SIDED lines (correct score and the like) over ${O.n} leg(s)`
      + ` — priced but never de-marginable, so they are in no forecast comparison:`);
    if (O.n >= 200) {
      for (const b of O.bands.filter((x) => x.n)) {
        const lbl = `${b.lo <= -9 ? "   <" : (100 * b.lo).toFixed(0)}${b.lo <= -9 ? "" : "%"} to ${b.hi >= 9 ? "+∞" : `${(100 * b.hi).toFixed(0)}%`}`;
        console.log(`[grade]   edge ${lbl.padStart(14)}  ${String(b.n).padStart(6)} legs   `
          + `won ${String(b.won).padStart(5)} vs ${b.said.toFixed(1).padStart(7)} expected   returns ${roi(b).padStart(7)}`);
      }
      for (const [m, c] of Object.entries(O.byMarket).filter(([, x]) => x.all.n >= 100))
        console.log(`[grade]     ${m.padEnd(26)} ${String(c.all.n).padStart(5)} legs  ${roi(c.all).padStart(7)}`);
    } else {
      console.log(`[grade]   need 200 before this says anything.`);
    }
  }
}
process.exit(0);   // the engine's timers shouldn't keep the job alive
