// THE EXCHANGE PRICE, WRITTEN DOWN BEFORE IT IS GONE.
//
// HAWK blends the Betfair Exchange into its fair price (weight 2.0, the heaviest
// single source) but has never kept it: the number is read, mixed and thrown away,
// so "does HAWK beat the exchange?" could not be answered at any price. This module
// takes the 1X2 and Over/Under 2.5 an exchange is offering at the moment a match is
// predicted, and grade.mjs writes it onto the match's archive row beside HAWK's own
// chances. In a few months every comparison can be scored without re-running anything.
//
// RECORDING ONLY. Nothing here changes a price.
//
// Two exchanges:
//   bf  Betfair Exchange, from the football-data row already in data/fixtures.json.
//       No new request. Covers the leagues football-data covers.
//   sm  Smarkets, from its public documented API (api.smarkets.com/v3), no key, plain
//       GET. It covers European competition and the smaller leagues football-data
//       does not. Asked politely: one request a second against a limit of 60 a
//       minute, and if it ever answers with anything but 200 the run stops asking.
//
// A Smarkets price is a probability in basis points (4808 = 48.08%). The chance
// recorded is the MIDDLE of the best bid and best offer, because a lone back price
// carries half the spread; then the sides are scaled to sum to 1.

const BASE = "https://api.smarkets.com/v3/";
const UA = "HAWK-recorder/1.0 (+https://lewarkrose.github.io/TheHawk/)";
const GAP_MS = 1100;
let last = 0, refused = false;

async function get(url) {
  if (refused) return null;
  const wait = last + GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const res = await fetch(BASE + url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20000) });
  if (res.status !== 200) {
    // 429 or anything else: that is a no. Stop for the rest of the run.
    refused = true;
    console.warn(`[exchange] smarkets answered ${res.status}; not asking again this run`);
    return null;
  }
  return res.json();
}

const STOP = new Set(["fc", "afc", "sc", "cf", "ac", "as", "fk", "sk", "bk", "if", "ik", "sv", "vfl", "vfb", "tsg", "fsv", "us", "ss", "ssc", "rc", "rcd", "cd", "ud", "sd", "ca", "club", "de", "the", "1", "04", "05"]);
const toks = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((t) => t && !STOP.has(t));
// Two names agree when every word of the shorter one is the start of a word in the
// longer one ("Man City" in "Manchester City", "Newcastle" in "Newcastle United"),
// so "Real Madrid" and "Real Sociedad" do not. A miss only costs a match its
// exchange column; a wrong match would put another game's price on this one.
const same = (a, b) => {
  const x = toks(a), y = toks(b);
  if (!x.length || !y.length) return false;
  const within = (p, q) => p.every((t) => q.some((u) => u === t || (t.length >= 3 && u.startsWith(t))));
  return within(x, y) || within(y, x);
};

const norm = (a) => {
  const s = a.reduce((x, y) => x + y, 0);
  return s > 0 ? a.map((v) => +(v / s).toFixed(4)) : null;
};

/** Betfair Exchange from a data/fixtures.json entry (football-data odds). */
export function betfair(fx) {
  const out = {};
  for (const q of (fx && fx.uk) || []) {
    if (q.book !== "Betfair Exchange") continue;
    const p = q.prices || {};
    if (q.market === "Full Time Result" && p["1"] > 1 && p.X > 1 && p["2"] > 1)
      out.r = norm([1 / p["1"], 1 / p.X, 1 / p["2"]]);
    else if (q.market === "Total Goals In Match" && String(q.value) === "2.5" && p.Over > 1 && p.Under > 1)
      out.o25 = norm([1 / p.Over, 1 / p.Under])[0];
  }
  return Object.keys(out).length ? out : null;
}

const mid = (quote) => {
  const b = quote && quote.bids && quote.bids[0], o = quote && quote.offers && quote.offers[0];
  return b && o ? (b.price + o.price) / 20000 : null;
};

/** items: [{ id, home, away, kickoff }]. Returns Map id -> { r:[h,d,a], o25 }. */
export async function smarkets(items) {
  const out = new Map();
  if (!items.length) return out;
  const kos = items.map((i) => Date.parse(i.kickoff)).filter(Number.isFinite);
  const lo = new Date(Math.min(...kos) - 20 * 60e3).toISOString(), hi = new Date(Math.max(...kos) + 20 * 60e3).toISOString();
  let events = [], next = `events/?state=upcoming&type_domain=football&type_scope=single_event&start_datetime_min=${encodeURIComponent(lo)}&start_datetime_max=${encodeURIComponent(hi)}&limit=50&sort=start_datetime,id`;
  for (let page = 0; next && page < 30; page++) {
    const d = await get(next);
    if (!d) break;
    events.push(...(d.events || []));
    const np = d.pagination && d.pagination.next_page;
    next = np ? "events/" + np : null;
  }
  // our id -> smarkets event
  const hit = new Map();
  for (const it of items) {
    const ko = Date.parse(it.kickoff);
    const e = events.find((e) => Math.abs(Date.parse(e.start_datetime) - ko) <= 15 * 60e3 &&
      (() => { const [h, a] = String(e.name).split(/ vs\.? /i); return same(it.home, h) && same(it.away, a); })());
    if (e) hit.set(it.id, e);
  }
  if (!hit.size) return out;
  // markets for those events, 20 at a time
  const evs = [...new Set([...hit.values()].map((e) => e.id))];
  const want = new Map();   // market id -> { eventId, kind }
  for (let i = 0; i < evs.length; i += 20) {
    const d = await get(`events/${evs.slice(i, i + 20).join(",")}/markets/`);
    if (!d) break;
    for (const m of d.markets || []) {
      const n = String(m.name).toLowerCase();
      if (n === "full-time result") want.set(m.id, { ev: m.event_id, kind: "r" });
      else if (n === "over/under 2.5" || n === "over/under 2.5 goals") want.set(m.id, { ev: m.event_id, kind: "o25" });
    }
  }
  const mids = [...want.keys()];
  const contracts = new Map(), quotes = {};
  for (let i = 0; i < mids.length; i += 20) {
    const ids = mids.slice(i, i + 20).join(",");
    const c = await get(`markets/${ids}/contracts/`);
    const q = c && await get(`markets/${ids}/quotes/`);
    if (!c || !q) break;
    for (const k of c.contracts || []) (contracts.get(k.market_id) || contracts.set(k.market_id, []).get(k.market_id)).push(k);
    Object.assign(quotes, q);
  }
  const byEv = new Map();
  for (const [mid_, info] of want) {
    const ks = contracts.get(mid_) || [];
    const pr = (k) => mid(quotes[k.id]);
    const rec = byEv.get(info.ev) || byEv.set(info.ev, {}).get(info.ev);
    if (info.kind === "r") {
      const h = ks.find((k) => k.contract_type && k.contract_type.name === "HOME");
      const d = ks.find((k) => k.contract_type && k.contract_type.name === "DRAW");
      const a = ks.find((k) => k.contract_type && k.contract_type.name === "AWAY");
      const v = h && d && a ? [pr(h), pr(d), pr(a)] : null;
      if (v && v.every((x) => x > 0)) rec.r = norm(v);
    } else {
      const o = ks.find((k) => /^over/i.test(k.name)), u = ks.find((k) => /^under/i.test(k.name));
      const po = o && pr(o), pu = u && pr(u);
      if (po > 0 && pu > 0) rec.o25 = norm([po, pu])[0];
    }
  }
  for (const [id, e] of hit) { const r = byEv.get(e.id); if (r && (r.r || r.o25 != null)) out.set(id, r); }
  return out;
}
