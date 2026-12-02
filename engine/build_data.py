"""Builds the data files the HAWK website needs but can't fetch itself.

Browsers can read 365Scores and Polymarket directly, but StatsHub (player
stats) and football-data.co.uk (team ratings) don't allow cross-site
requests. The GitHub Action runs this every few hours and publishes the
results with the site:

  data/meta.json              when the data was built, how each source did
                              (and when it last worked), and any problems
  data/fixtures.json          per upcoming fixture: football-data team names,
                              365Scores competitor ids, Polymarket page, UK
                              bookmaker odds snapshot. No referee: that came
                              from StatsHub and the engine names the official
                              from 365Scores in the browser instead.
  data/profiles/<code>.json   team ratings for one league (model.build_profile)
  data/players/<cid>.json     per-player stats, last 20 matches, one club, keyed
                              on its 365Scores competitor id
  data/props/<game>.json      player-prop prices for one match: the median of the
                              books that price closest to Bet365 (PropLine)
  data/results365/<code>.json finished matches with team stats from 365Scores,
                              filled in a few hundred matches per run — the
                              backup for team ratings when football-data is down

Last good data: every run starts from scratch, so when a source is down HAWK
reuses what the previous run published (the live site's copy) instead of
losing it — ratings up to 10 days old (MAX_AGE) and the fixtures of any league
365Scores didn't answer for. Each file keeps the time it was really built
("built"), so the site can say how fresh it is.

Player stats work differently, and the difference is the point. They are
ACCUMULATED: each run lists a club's recent finished matches, keeps every row
the published file already holds, and fetches only what is new. So there is
no window on them and nothing to expire — a stored row is a match that was
played, and a failed run costs a club nothing but the matches it would have
gained. The old all-or-nothing source needed a window, and a window is a cliff.

Run locally:  python build_data.py ../data
"""
import datetime as dt
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

import malta
import model
import sources

DAYS_AHEAD = 8
LIVE_DATA = os.environ.get("HAWK_LIVE", "https://lewarkrose.github.io/TheHawk") + "/data/"
# How old a published file may be and still stand in for a fresh one. These are
# not modelling choices: they decide when a dead source stops degrading HAWK and
# starts emptying it.
#
# There is deliberately no "players" entry. For two days at the end of October
# there was: StatsHub went behind a Cloudflare challenge on the 29th, and because
# it answered all-or-nothing — one request per club, its whole history or none —
# a window was the only thing keeping squads alive, first 4 days and then 14.
# A window is a cliff, too, since reuse() republishes a file with its ORIGINAL
# `built` stamp, so every squad would have expired in the same run.
#
# Step 3 accumulates instead. A stored row is a match that was played; it does
# not go stale, it only gets older, so there is nothing to expire and no age at
# which dropping it would be an improvement. A club's file now survives a failed
# run untouched and simply gains nothing that run.
MAX_AGE = {"profiles": dt.timedelta(days=10), "results365": dt.timedelta(days=60),
           "props": dt.timedelta(hours=12)}
# Player-prop prices (PropLine, free key in PROPLINE_KEY): only matches kicking
# off inside this window, and never more than this many requests in one run.
#
# This number is the daily cap divided by the number of runs, so it has to move
# whenever the cron does. It was 90, sized for the every-3-hours schedule: 8 runs
# x 90 = 720 against a free key's 1,000 a day. The workflow went to every 2 hours
# on 4 Oct 2026 and nobody changed this, so the spend became 12 x 90 = 1,080 plus
# one event lookup per league per run — and PropLine mailed on the 8th to say the
# cap had been hit. Nothing broke, because a match whose props fail to fetch keeps
# the file from an earlier run, but the newest matches stop getting fresh prices.
# It went hourly on 1 Nov 2026 and this was halved to 30 to match, on the
# arithmetic that 24 runs x 30 would spend MORE than 12 x 55. Both halves of
# that were wrong, because GitHub does not deliver the cron it is given.
# Measured 12 Nov 2026 over 62 scheduled runs and 399 hours: 16% of hourly runs
# ever start, the median gap is 6.7 hours and the shortest in a fortnight is
# 3.2. Asking hourly changed nothing -- 3.6 runs a day against 4.2 on the
# two-hourly cron, which is noise -- so the halved batch was spending
# ~4 x 30 = 120 prop requests a day where ~4 x 55 = 230 used to go out, for a
# benefit that never existed. Back to 55, and the cron back to every two hours.
#
#   1,000 a day  /  12 runs  =  83 per run, including the event lookups
#   less ~8 leagues of those =  75, and 55 leaves real headroom
#
# The league term grew on 2026-12-02, when PL_SPORTS went from 14 competitions
# to 20 (the six PropLine carried and was never asked for). It is one event
# lookup per league PRESENT IN THE BATCH, not per league in the table, and the
# batch is still capped at PROPS_PER_RUN — so the worst case is 55 matches all
# in different competitions, 55 + 20 = 75 per run, 900 a day, still inside the
# cap. No guessing needed: the run now prints props["leagues"], so check that
# against this sum rather than re-deriving it.
#
# RUNS_PER_DAY stays at the CRON's rate, not the measured 4: it is a ceiling for
# the cap sum, and sizing it to today's throttling would blow the quota the day
# GitHub starts delivering what it is asked for.
PROPS_HOURS = 60
PROPS_PER_RUN = 55
# Kept beside it so the sum above can be checked rather than remembered. If the
# cron in .github/workflows/hawk.yml changes, change RUNS_PER_DAY to match and the
# run will say whether the budget still works.
#
# RUNS_PER_DAY is the SCHEDULED runs only, which is why push-triggered runs skip
# props entirely (see push_run below) — otherwise a day of editing silently spends
# the whole quota and the sum here stops meaning anything.
PL_DAILY_LIMIT = 1000
RUNS_PER_DAY = 12          # cron: "9 */2 * * *"
# 365Scores backup ratings: how far back to keep matches, how many match-stat
# requests one run may make (one per match; the history fills in over several
# runs), and how old football-data's last ratings may be before 365Scores' win.
S365_HISTORY_DAYS = 400
S365_STATS_PER_RUN = 900
S365_SECONDS = 300   # time this step may take per run (the Action has 30 minutes in all)
# Player history: matches kept per player, and the per-run budget for filling it
# in. 365Scores serves one MATCH at a time, so a club's 20 matches cost 20 `game`
# calls the first time and about one a week after that — the budget exists for
# the first fill, not the steady state. ~350 squads x 20, deduplicated where two
# covered clubs met, is a few thousand; at 600 a run that settles inside a couple
# of days, and PLAYER_SECONDS stops it eating the Action whatever happens.
PLAYER_GAMES = 20
PLAYER_FETCH_PER_RUN = 600
PLAYER_SECONDS = 240
# How long a match that came back with no player stats is still worth re-asking.
# Plenty of competitions 365Scores lists results for are not covered at player
# level at all — National League N/S and Segunda RFEF return a full 36-man
# lineup with no Minutes on anybody, and an FA Cup tie against a non-league side
# is blank for BOTH clubs. Nothing is stored for those, so without a record of
# the attempt they are re-asked every single run for ever: 115 of the 600 asked
# on 31 Oct were already these. Stats for a covered match land within hours, so
# after four days a blank match is blank for good.
PLAYER_BLANK_RETRY = 4 * 86400
PLAYER_BLANK_FILE = "players/_blank.json"
# Finished games a club needs on 365Scores before a cup tie with no football-data
# codes is worth pricing. Six separates cleanly: a Maltese top-flight club has
# the full twenty, a Challenge League or amateur side has two or three.
CUP_MIN_HISTORY = 6
FD_STALE_AFTER = dt.timedelta(days=3)
# A source counts as working when at least this share of its requests did.
SOURCE_OK_SHARE = 0.8
# "player stats" is scored differently (see where `worked` is built): the share
# of ASKED matches that came back with any. 0.35 is a collapse, not a quiet
# week -- a normal run sits near 0.8 and an outage sits at 0. Below
# PLAYER_ASK_MIN matches asked there is nothing to judge, so it passes: a run
# that reused every file asked for none, and that is not a failure.
PLAYER_OK_SHARE = 0.35
# And it needs a batch worth judging. The batch is whatever has not been asked
# about since the last run, so it tracks the GAP between runs, not the health of
# anything: run #794 came 8 hours after its predecessor and asked about 48
# matches, while #796 came 23 minutes after a push and asked about 5 — and got
# none of them, which at a floor of 5 would have alarmed on a feed that was
# fine. Twenty is comfortably above a quiet gap and far below a normal
# scheduled run's 40-50, so an outage still shows: those 48 would all come back
# empty and read zero.
PLAYER_ASK_MIN = 20
ALERT_AFTER = dt.timedelta(hours=24)
# Player rows are stored as arrays to keep the files small; the website reads
# them in this order.
PLAYER_MATCH_FIELDS = ["ts", "opp", "home", "score", "comp", "minutes", "shots", "sot", "goals", "xg",
                       "yellow", "red", "sub_in", "assists", "xa", "fouls", "fouled", "tackles", "offsides", "saves"]
ROUNDED = {"xg", "xa"}


def find_team(name, codes, today, fallback=None):
    """(code, football-data name) for a 365Scores team, searching the given
    league codes' current-season team lists (or, with football-data down,
    `fallback(code)`: the names in the ratings HAWK will publish)."""
    best = None
    for code in codes:
        teams = sources.fd_teams(code, today) or (fallback(code) if fallback else [])
        # One league: the team must be in it, so a clear best guess will do.
        match = sources.best_match(name, teams, threshold=0.75) if len(codes) > 1 else sources.closed_match(name, teams)
        if match:
            score = sources.name_similarity(name, match)
            if best is None or score > best[0]:
                best = (score, code, match)
    return [best[1], best[2]] if best else None


def profile_json(profile, built):
    return {"built": built, "avg": profile["avg"], "teams": profile["teams"], "avg_cards_total": profile["avg_cards_total"],
            "referees": profile["referees"]}


def players_json(team_id, data, built):
    out = []
    for p in data["players"]:
        # `is not None` rather than a truth test: a field a source does not
        # publish stays None all the way into the file, and round(None) throws.
        # A real 0.0 still rounds, because it is a measurement.
        rows = [[round(m[f], 2) if f in ROUNDED and m[f] is not None else m[f]
                 for f in PLAYER_MATCH_FIELDS] for m in p["matches"]]
        out.append({"name": p["name"], "position": p["position"], "m": rows})
    return {"team": team_id, "built": built, "fields": PLAYER_MATCH_FIELDS, "players": out}


def results_rows(old):
    """Stored result rows (lists) -> dicts keyed like football-data's matches."""
    fields = (old or {}).get("fields") or sources.RESULT_FIELDS
    return [dict(zip(fields, r)) for r in (old or {}).get("rows") or []]


def profile_from_365(rows, today, aliases):
    """Team ratings from 365Scores results, in the same shape as football-data's.
    Matches without stats still count for goals. `aliases` are other names the
    site knows these teams by (football-data's), added as copies."""
    by_season = {}
    for r in rows:
        m = {k: r.get(k) for k in ("hg", "ag", "hxg", "axg", "hs", "as", "hst", "ast", "hc", "ac", "hy", "ay", "hr", "ar")}
        m.update(home=r["home"], away=r["away"], referee="", date=dt.date.fromisoformat(r["date"]))
        by_season.setdefault(r.get("season") or 0, []).append(m)
    order = sorted(by_season, key=lambda k: max(m["date"] for m in by_season[k]), reverse=True)
    if not order:
        return None
    profile = model.build_profile(by_season[order[0]], by_season[order[1]] if len(order) > 1 else [], today)
    if not profile:
        return None
    names = list(profile["teams"])
    for alias in aliases:
        if alias not in profile["teams"] and (hit := sources.closed_match(alias, names)):
            profile["teams"][alias] = profile["teams"][hit]
    return profile


def write(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")


# Returned instead of None when the published file could not be READ — a timeout, a
# connection error, unparseable JSON. "Not there" and "could not look" are different
# answers and the callers that accumulate history have to tell them apart.
UNREADABLE = object()


def previous(name, strict=False):
    """The last published copy of a data file (the live site), or None.

    With strict=True a read failure returns UNREADABLE rather than None, so a caller
    that would otherwise treat the absence as "start from scratch" can instead leave
    the published file alone for this run.
    """
    try:
        r = requests.get(LIVE_DATA + name, params={"t": int(time.time())}, timeout=20)
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            return UNREADABLE if strict else None
        return r.json()
    except (requests.RequestException, ValueError):
        return UNREADABLE if strict else None


def parse_time(s):
    try:
        t = dt.datetime.fromisoformat(s)
        return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
    except (TypeError, ValueError):
        return None


def main(out_dir):
    started = time.time()
    today = dt.date.today()
    now = dt.datetime.now(dt.timezone.utc)
    horizon = now + dt.timedelta(days=DAYS_AHEAD)
    problems = []
    prev_meta = previous("meta.json") or {}
    prev_fixtures = (previous("fixtures.json") or {}).get("fixtures", {})
    # Files from runs before "built" was added date from that run.
    prev_built = prev_meta.get("generated")

    def reuse(kind, name):
        """A previous file, if it's recent enough to stand in for a fresh one."""
        old = previous(f"{kind}/{name}")
        built = parse_time((old or {}).get("built") or prev_built)
        if not old or not built or now - built > MAX_AGE[kind]:
            return None
        old["built"] = built.isoformat()
        return old

    # football-data down: team names come from the ratings HAWK will publish
    # instead — last run's profile, or 365Scores' results for that league.
    fallback_names_cache = {}
    def fallback_names(code):
        if code not in fallback_names_cache:
            old = previous(f"profiles/{code}.json")
            names = list((old or {}).get("teams") or {})
            if not names:
                names = sorted({r[k] for r in results_rows(previous(f"results365/{code}.json")) for k in ("home", "away")})
            fallback_names_cache[code] = names
        return fallback_names_cache[code]

    # 1. Upcoming fixtures, and what each one needs from the blocked sources.
    # `cids` are 365Scores competitor ids, and they are what player stats are keyed
    # on now. They come free with the fixture — unlike the StatsHub ids beside them,
    # which had to be looked up by NAME and so stopped arriving entirely once that
    # lookup went behind a challenge, leaving new fixtures with no squads at all.
    # Memoised: one request per club, and only for cups that have no football-data
    # codes, so in practice only Malta's. A club HAWK already covers answers from
    # its own league's listing anyway, so the cost is a handful of calls a run.
    rated_cache = {}

    def rated_enough(competitor_id):
        if competitor_id not in rated_cache:
            games = sources.s365_club_games(competitor_id, CUP_MIN_HISTORY)
            rated_cache[competitor_id] = len(games or []) >= CUP_MIN_HISTORY
        return rated_cache[competitor_id]

    # No sh_teams set: it was filled in two places and read in none. Player
    # files are keyed on 365Scores competitor ids, so squad_ids comes from cids.
    fixtures, codes_needed, cids = {}, set(), set()
    s365_ok = s365_failed = 0
    for league in sources.LEAGUES:
        games = sources.s365_fixtures(league)
        if games is None:
            s365_failed += 1
            # Keep this league's fixtures from the last run (those still to come).
            kept = {fid: f for fid, f in prev_fixtures.items() if f.get("league") == league
                    and (parse_time(f.get("kickoff")) or now) > now - dt.timedelta(hours=3)}
            fixtures.update(kept)
            for f in kept.values():
                codes_needed |= {c[0] for c in (f["fd"]["home"], f["fd"]["away"]) if c}
                cids |= {i for i in (f.get("cid") or []) if i}
            problems.append(f"365Scores fixtures unavailable for {league}" + (f" — kept {len(kept)} from the last run" if kept else ""))
            continue
        s365_ok += 1
        codes = sources.fd_codes(league)
        for g in games:
            kickoff = sources.parse_kickoff(g.get("startTime"))
            if not kickoff or not now - dt.timedelta(hours=3) < kickoff <= horizon:
                continue
            home, away = g["homeCompetitor"]["name"], g["awayCompetitor"]["name"]
            cid = [g["homeCompetitor"].get("id"), g["awayCompetitor"].get("id")]
            cup = sources.COMPETITIONS[league].get("cup")
            if cup and re.search(r"qualif|prelim", g.get("stageName") or "", re.I):
                continue   # early rounds between amateur clubs: no data, no bet builders
            fd_home, fd_away = (find_team(home, codes, today, fallback_names), find_team(away, codes, today, fallback_names)) if codes else (None, None)
            # Whatever a source couldn't give this time, the last run may have.
            old = prev_fixtures.get(str(g["id"])) or {}
            old_fd = old.get("fd") or {}
            fd_home, fd_away = fd_home or old_fd.get("home"), fd_away or old_fd.get("away")
            if cup and codes and not (fd_home or fd_away):
                continue   # two clubs from outside the leagues HAWK rates
            # The same question for a cup with no football-data codes, where the
            # test above has nothing to read and would skip EVERY tie. What it
            # really asks is whether HAWK can rate a club at all, so ask that of
            # 365Scores directly: a Maltese top-flight side has a full history,
            # while a Challenge League or amateur side in the same cup has two
            # or three games, and a price built on two games is a confident
            # number made of nothing. Measured on the FA Trophy's 38 ties
            # (2026-11-01): 13 were between two such clubs, 16 had one, 9 had
            # neither. "Either side" matches the fd test above — HAWK prices a
            # top club against a minnow, it just will not price minnow v minnow.
            if cup and not codes and not any(rated_enough(c) for c in cid if c):
                continue
            # StatsHub USED TO FILL sh AND ref HERE. Both calls were removed 2026-12-02
            # by audit: statshub.com has answered 403 "Just a moment..." to every
            # request from the build since 29 Oct, so neither could return
            # anything, and the live fixtures.json proves it — sh populated on 0
            # of 228 fixtures, ref on 0 of 228.
            #
            # They were not free failures. _cached() stores a value only when it
            # is not None, so a call that fails is never remembered and runs
            # again in full for the NEXT fixture: sh_team_ids re-asked for the
            # league table and then searched both club names, about ten requests
            # a fixture, and sh_referee re-fetched the StatsHub homepage. Timed
            # at 2.14s per fixture, which over 228 fixtures is roughly 8 minutes
            # of every build and about 2,500 requests to a host refusing all of
            # them. That is the whole cost; nothing downstream noticed.
            #
            # NOTHING IS LOST, because both fields already have a live successor
            # and the build was simply the wrong place to look for them:
            #   sh  -> cid, the 365Scores competitor id, which arrives WITH the
            #          fixture instead of being matched by name. builder/engine.js
            #          reads players/<cid>.json and deliberately refuses to fall
            #          back on a numeric sh, because the two id spaces overlap and
            #          serving another club's squad is worse than serving none.
            #   ref -> the engine names the official from 365Scores in the browser
            #          and takes the card average from football-data's own referee
            #          history, which is what the match page's "football-data"
            #          source chip is reporting.
            # The sh key itself stays, holding None: engine/intl_squads.py writes
            # the string form ("intl_5054") into it for national sides, and
            # builder/engine.js reads meta.sh for exactly that.
            pm = sources.pm_match(league, home, away, kickoff)
            uk = []
            if fd_home and fd_away and fd_home[0] == fd_away[0]:
                uk = sources.fd_upcoming_quotes(fd_home[0], fd_home[1], fd_away[1], kickoff.date())
            fixtures[str(g["id"])] = {
                "league": league, "home": home, "away": away, "kickoff": kickoff.isoformat(),
                "fd": {"home": fd_home, "away": fd_away}, "sh": None,
                "cid": cid if all(cid) else (old.get("cid") or None),
                "ref": None, "pm_slug": (pm or {}).get("slug") or old.get("pm_slug"), "uk": uk or old.get("uk") or [],
            }
            codes_needed |= {c[0] for c in (fd_home, fd_away) if c}
            cids |= {i for i in cid if i}
            if not all(cid):
                problems.append(f"365Scores gave no competitor ids: {home} v {away}")
    print(f"{len(fixtures)} fixtures, {len(codes_needed)} leagues to rate, {len(cids)} squads to fetch")

    print(f"fixtures step done in {time.time() - started:.0f}s")
    stamp = now.isoformat()
    # 1b. Player-prop prices for the matches coming up (PropLine): the median of
    # DraftKings, FanDuel, Unibet and BetRivers — the books that price closest to
    # Bet365 (within ~2-3% on the markets both show). Bet365 itself has no feed.
    props = {"fresh": 0, "reused": 0, "missing": 0, "legs": 0}
    pl_key = os.environ.get("PROPLINE_KEY", "").strip()
    # The budget below is sized for the cron and nothing else: RUNS_PER_DAY counts
    # scheduled runs, but the workflow also runs on every push to main, and those
    # are not in the sum. Measured 17 Oct 2026 — 19 runs, 16 of them pushes, ~1,197
    # PropLine calls against a free key's 1,000 — so fresh prices stopped by
    # lunchtime on the one day the app was being worked on, and that run's health
    # line read "0 matches (0 legs)". 10 Oct was worse: 32 runs, ~2,016 calls.
    #
    # Props are the only source here on a metered quota, and `soon` has a 60-hour
    # window sorted by kick-off, so skipping them on a push costs nothing — the next
    # scheduled run picks the same matches up with dozens of chances to spare. Every
    # other part of a push run (fixtures, ratings, squads, the site) is unaffected.
    push_run = os.environ.get("GITHUB_EVENT_NAME", "") == "push"
    if pl_key and not push_run:
        soon = sorted(((f, fid) for fid, f in fixtures.items()
                       if f["league"] in sources.PL_SPORTS and (parse_time(f["kickoff"]) or now) <= now + dt.timedelta(hours=PROPS_HOURS)),
                      key=lambda x: x[0]["kickoff"])[:PROPS_PER_RUN]
        by_league = {}
        for f, fid in soon:
            by_league.setdefault(f["league"], []).append((f, fid))
        calls = 0
        # A LEAGUE WHOSE EVENT LOOKUP RETURNS NOTHING IS SILENT OTHERWISE.
        # pl_events returns [] both for "PropLine does not carry this
        # competition" and for "the key is wrong", and every match under it
        # then falls to the `missing`/`reused` arms, which look exactly like a
        # quiet night. Six competitions were added on 2026-12-02 from the
        # provider's docs rather than from a live /sports call, so the run has
        # to be able to say that one of them is not really there. Same shape as
        # the cross-check sources in .github/workflows/hawk.yml.
        empty = []
        for league, games in by_league.items():
            events = sources.pl_events(league, pl_key)
            calls += 1
            if not events:
                empty.append(f"{league} ({sources.PL_SPORTS[league]}, {len(games)} match(es) asked)")
            for f, fid in games:
                ev = next((e for e in events
                           if sources.name_similarity(f["home"], e.get("home_team", "")) > 0.7
                           and sources.name_similarity(f["away"], e.get("away_team", "")) > 0.7), None)
                rows = sources.pl_props(league, ev["id"], pl_key) if ev else []
                calls += 1 if ev else 0
                if rows:
                    write(out_dir / "props" / f"{fid}.json", {"built": stamp, "books": list(sources.PL_BOOKS), "rows": rows})
                    props["fresh"] += 1
                    props["legs"] += len(rows)
                elif (old := reuse("props", f"{fid}.json")):
                    write(out_dir / "props" / f"{fid}.json", old)
                    props["reused"] += 1
                else:
                    props["missing"] += 1
        print(f"player prices: {props['fresh']} matches ({props['legs']} legs), {props['reused']} kept, {props['missing']} without")
        if empty:
            problems.append("PropLine returned no events for " + "; ".join(empty))
        props["leagues"] = len(by_league)
        props["emptyLeagues"] = len(empty)
        projected = calls * RUNS_PER_DAY
        note = "OVER THE CAP — lower PROPS_PER_RUN or slow the cron" if projected > PL_DAILY_LIMIT else "within the free key"
        print(f"player prices: {calls} PropLine requests this run -> ~{projected}/day at {RUNS_PER_DAY} runs ({note}, limit {PL_DAILY_LIMIT})")
    elif pl_key:
        # Say WHY it is zero. Without this a deliberate skip and a broken fetch are
        # the same four zeros, which is the ambiguity this whole change is about.
        props["skipped"] = "push run"
        print(f"player prices: skipped — this is a push run, and the {PL_DAILY_LIMIT}/day budget "
              f"is sized for {RUNS_PER_DAY} scheduled runs only. Files from earlier runs are kept.")
    else:
        print("player prices: no PROPLINE_KEY — skipping (HAWK falls back to Unibet's prices)")

    # 2a. 365Scores results with team stats, kept up to date for every league
    # HAWK rates: new finished matches each run, the older history a few
    # hundred matches at a time (newest first) until S365_HISTORY_DAYS is covered.
    since = today - dt.timedelta(days=S365_HISTORY_DAYS)   # (stamp set above)
    results365, cursors, budget = {}, {}, S365_STATS_PER_RUN
    step_end = time.time() + S365_SECONDS
    def listing(code):
        # results365/<code>.json is 400 days of match stats accumulated a few hundred
        # at a time over many runs, and this is the only copy. previous() used to
        # answer None for a timeout exactly as it does for a file that isn't there, so
        # one flaky GET turned `prev` into {} and the run rewrote the file with just
        # this run's fresh rows — the history gone, silently, for that league. Asking
        # strictly lets a read failure skip the league instead, leaving what is
        # published untouched until the next run can read it.
        prev = previous(f"results365/{code}.json", strict=True)
        if prev is UNREADABLE:
            print(f"results365 {code}: could not read the published history — skipped this run, file left as is")
            return code, None, None, None
        prev = prev or {}
        rows = {r["id"]: r for r in results_rows(prev) if r["date"] >= since.isoformat()}
        got = sources.s365_results(sources.FD_TO_S365[code], since, set(rows), prev.get("cursor"), deadline=step_end - 120)
        if got is None:
            return code, rows, prev.get("cursor"), prev.get("done", False)
        fresh, cursor, done = got
        for r in fresh:
            rows[r["id"]] = {**r, "got": 0}
        return code, rows, cursor, done
    with ThreadPoolExecutor(4) as ex:
        for code, rows, cursor, done in ex.map(listing, sorted(c for c in codes_needed if c in sources.FD_TO_S365)):
            if rows:   # None = the published history could not be read; leave it alone
                results365[code], cursors[code] = rows, (cursor, done)
    pending = sorted(((r["date"], code, r) for code, rows in results365.items() for r in rows.values() if not r.get("got")),
                     key=lambda x: x[0], reverse=True)
    print(f"365Scores results listed in {time.time() - started:.0f}s")
    def fill(item):
        _, _, r = item
        if time.time() > step_end:
            return
        st = sources.s365_match_stats(r["id"], r.get("hid"), r.get("aid"))
        if st is not None:
            r.update(st, got=1)
    with ThreadPoolExecutor(3) as ex:
        list(ex.map(fill, pending[:budget]))
    for code, rows in results365.items():
        ordered = sorted(rows.values(), key=lambda r: r["date"], reverse=True)
        write(out_dir / "results365" / f"{code}.json", {"built": stamp, "cursor": cursors[code][0], "done": cursors[code][1], "fields": sources.RESULT_FIELDS,
                                                        "rows": [[r.get(f) for f in sources.RESULT_FIELDS] for r in ordered]})
    have_stats = sum(1 for rows in results365.values() for r in rows.values() if r.get("got"))
    s365_matches = sum(len(rows) for rows in results365.values())
    print(f"365Scores results: {s365_matches} matches in {len(results365)} leagues, {have_stats} with stats "
          f"({min(len(pending), budget)} filled this run, {max(0, len(pending) - budget)} still to fill)")

    # 2b. Team ratings per league: football-data's; if it's down, last run's
    # while they're under FD_STALE_AFTER old, then 365Scores' (named so the
    # fixtures' football-data names still find their teams).
    rated = {"fresh": 0, "reused": 0, "missing": 0, "s365": 0, "oldest": stamp}
    for code in sorted(codes_needed):
        profile = model.build_profile(*sources.fd_seasons(code, today), today)
        old = None if profile else reuse("profiles", f"{code}.json")
        old_ok = old and now - parse_time(old["built"]) <= FD_STALE_AFTER and not old.get("source")
        backup = None
        if not profile and not old_ok and code in results365:
            aliases = set((old or {}).get("teams") or {}) | {f["fd"][side][1] for f in fixtures.values()
                                                              for side in ("home", "away") if f["fd"][side] and f["fd"][side][0] == code}
            backup = profile_from_365(results365[code].values(), today, aliases)
        if profile:
            write(out_dir / "profiles" / f"{code}.json", profile_json(profile, stamp))
            rated["fresh"] += 1
        elif backup:
            write(out_dir / "profiles" / f"{code}.json", {**profile_json(backup, stamp), "source": "365Scores"})
            rated["s365"] += 1
            problems.append(f"football-data didn't answer for {code} — ratings built from 365Scores results")
        elif old:
            write(out_dir / "profiles" / f"{code}.json", old)
            rated["reused"] += 1
            rated["oldest"] = min(rated["oldest"], old["built"])
            problems.append(f"football-data didn't answer for {code} — using ratings from {old['built'][:16].replace('T', ' ')}")
        else:
            rated["missing"] += 1
            problems.append(f"no football-data ratings for {code}")

    # 3. Player stats per squad, from 365Scores.
    #
    # StatsHub answered this in ONE request per club — its last 20 matches, every
    # player — and went behind a Cloudflare managed challenge on 2026-10-29 for
    # good (see sources.s365_players). 365Scores holds the same numbers but serves
    # them one MATCH at a time, so the file is built by ACCUMULATION instead: list
    # a club's recent finished games, keep every row the published file already
    # has, fetch only what is new.
    #
    # That retires MAX_AGE["players"] as the thing standing between HAWK and an
    # empty squad, and deliberately. A row is a match that was played: it does not
    # go stale, it only gets older. The 14-day window was a stopgap for a source
    # that answered all-or-nothing — here a club's history survives a failed run
    # untouched and simply gains nothing that run.
    #
    # `built` is only moved forward for a club that GAINED a match, so engine.js's
    # "Player stats are from ..." warning keeps meaning something. Stamping every
    # file with `now` would make a squad that has quietly stopped updating look
    # as fresh as one playing twice a week.
    def stored_matches(old):
        """A published players file back into {name: {"position", "matches": {ts: row}}}."""
        fields = (old or {}).get("fields") or PLAYER_MATCH_FIELDS
        out = {}
        for p in (old or {}).get("players") or []:
            if not p.get("name"):
                continue
            rows = {}
            for raw in p.get("m") or []:
                row = dict(zip(fields, raw))
                if row.get("ts"):
                    rows[row["ts"]] = row
            out[p["name"]] = {"position": p.get("position"), "matches": rows}
        return out

    squad_ids = sorted(i for i in cids if i)
    # Both of these are one request per club — a few hundred each — so they run in
    # parallel. Read sequentially they cost a minute apiece before any stats are
    # fetched at all, and this step shares a 30-minute job with everything else.
    with ThreadPoolExecutor(8) as ex:
        prev_players = dict(zip(squad_ids, ex.map(lambda c: previous(f"players/{c}.json"), squad_ids)))
    history = {cid: stored_matches(prev_players[cid]) for cid in squad_ids}
    # Matches already asked for and known blank, per club. One shared file rather
    # than a field on each club's players file, because the clubs that need it
    # most are exactly the ones with no players file to put it in — and because
    # engine.js must never see it.
    prev_blank = previous(PLAYER_BLANK_FILE) or {}
    blank_seen = {int(c): {int(t) for t in ts} for c, ts in (prev_blank.get("clubs") or {}).items()}
    with ThreadPoolExecutor(4) as ex:
        listed = dict(zip(squad_ids, ex.map(lambda c: sources.s365_club_games(c, PLAYER_GAMES), squad_ids)))
    # Every game some covered club is missing. Keyed by game id, so a match two
    # covered clubs played against each other is fetched once and written to both.
    now_ts, wanted, listed_by = time.time(), {}, {}
    for cid in squad_ids:
        seen = {ts for pl in history[cid].values() for ts in pl["matches"]}
        seen |= {t for t in blank_seen.get(cid, ()) if now_ts - t > PLAYER_BLANK_RETRY}
        for gid, ts in listed.get(cid) or []:
            listed_by.setdefault(gid, []).append(cid)
            if ts not in seen:
                wanted.setdefault(gid, ts)
    order = sorted(wanted, key=lambda g: wanted[g], reverse=True)     # newest first
    batch, backlog = order[:PLAYER_FETCH_PER_RUN], max(0, len(order) - PLAYER_FETCH_PER_RUN)
    deadline = time.time() + PLAYER_SECONDS
    # SKIPPED and BLANK have to be told apart: a match the deadline cut off was
    # never asked, so recording it as blank would lose it for four days.
    SKIPPED, BLANK = object(), object()

    def fetch_players(gid):
        if time.time() > deadline:
            return SKIPPED
        return sources.s365_players(gid) or BLANK

    with ThreadPoolExecutor(4) as ex:
        asked = dict(zip(batch, ex.map(fetch_players, batch)))
    fetched = {g: r for g, r in asked.items() if r is not SKIPPED and r is not BLANK}
    gained = set()
    for rows in fetched.values():
        for cid, players in rows.items():
            if cid not in history:
                continue   # the other side of the tie, not a club HAWK covers
            for p in players:
                rec = history[cid].setdefault(p["name"], {"position": p["position"], "matches": {}})
                if p["position"]:
                    rec["position"] = p["position"]
                rec["matches"][p["match"]["ts"]] = p["match"]
                gained.add(cid)

    # Record the blanks only now, and per club rather than per game: a tie can
    # come back with stats for one side and nothing for the other, which counts
    # as fetched but leaves the other club's slot as empty as a blank match did.
    # Asking "did this club actually gain this timestamp" catches both.
    for gid, r in asked.items():
        if r is SKIPPED:
            continue
        for cid in listed_by.get(gid, ()):
            if not any(wanted[gid] in pl["matches"] for pl in history[cid].values()):
                blank_seen.setdefault(cid, set()).add(wanted[gid])
    # Drop remembered blanks that have aged out of the club's 20-match window, so
    # the file cannot grow for ever. Only when the listing actually came back —
    # on a failed request `listed` is None and every blank would look aged out.
    for cid in squad_ids:
        if listed.get(cid) is not None and cid in blank_seen:
            blank_seen[cid] &= {ts for _, ts in listed[cid]}
    write(out_dir / "players" / "_blank.json",
          {"built": stamp, "clubs": {str(c): sorted(ts) for c, ts in sorted(blank_seen.items()) if ts}})

    n_blank = sum(1 for r in asked.values() if r is BLANK)
    squads = {"fresh": 0, "reused": 0, "missing": 0, "fetched": len(fetched), "backlog": backlog,
              "blank": n_blank, "blank_known": sum(len(ts) for ts in blank_seen.values())}

    # Malta, from the federation rather than 365Scores.
    #
    # 365Scores publishes no player stats for the Maltese Premier League at all,
    # so its twelve clubs sat in the "no player stats for N squads" line every
    # run and the league shipped as team markets only. The Malta FA's own match
    # centre does publish a per-player record. It gives minutes, goals and cards
    # and NOTHING else — nobody counts Maltese shots or tackles, and the MFA's
    # own /statistics endpoint comes back empty on every finished match — so the
    # fields it cannot fill are written as None here and NOT as 0. A 0 would be a
    # measurement; this is an absence, and builder/engine.js reads the difference
    # to decide whether a shot leg may be offered at all.
    #
    # Only clubs already in squad_ids are touched: a club with no upcoming
    # fixture needs no file, and inventing one would walk off the end of
    # prev_players. Fails soft and shares the player budget's deadline.
    #
    # Both Maltese competitions, league and FA Trophy: malta.COMPETITIONS is the
    # default and the call deliberately does not name one, so adding a third
    # Maltese competition needs no change here. The cup had been unwired since
    # it was added on 1 Nov 2026 — see the note on malta.COMPETITIONS.
    malta_got = 0
    try:
        malta_cids = [c for c in malta.TEAM_365.values() if c in history]
        if malta_cids and time.time() < deadline:
            known = {(cid, ts) for cid in malta_cids
                     for pl in history[cid].values() for ts in pl["matches"]}
            mt, malta_got = malta.player_history(known=known, clubs=set(malta_cids), budget=deadline)
            for cid, club in (mt or {}).items():
                if cid not in history:
                    continue
                # The same man under two names. Maltese clubs play European
                # qualifiers, which 365Scores DOES cover in full, so a Floriana
                # file already held "Owen Spiteri" with three real ties in it
                # while the MFA calls him "Owen SPITERI" and knows ten league
                # games. Inserted blind that is two players: a 39-man squad, his
                # European form severed from his domestic form, and shot legs
                # offered against three July matches under one of the two names.
                # So an MFA name joins an existing record when one is clearly
                # his, and the EXISTING key wins — it is what 365Scores' lineup
                # will say on the day, and what the rest of the pipeline keys on.
                for name, rec in club.items():
                    # Match against every OTHER key, never against this name
                    # itself. An earlier run published the MFA's spelling into
                    # the file, so by now both keys are in `history` and
                    # best_match(name, ...) scores the stale duplicate 1.0 and
                    # keeps it forever — the first version of this fix worked
                    # only on an empty slate, which is all the local test had.
                    others = [k for k in history[cid] if k != name]
                    key = sources.best_match(name, others) or name
                    if key != name and name in history[cid]:
                        # Fold the duplicate a previous run left behind, then
                        # drop it. Without this the squad never heals.
                        history[cid][key]["matches"].update(history[cid].pop(name)["matches"])
                    kept = history[cid].setdefault(key, {"position": rec["position"], "matches": {}})
                    for ts, row in rec["matches"].items():
                        kept["matches"][ts] = {f: row.get(f) for f in PLAYER_MATCH_FIELDS}
                        gained.add(cid)   # so the file is stamped with this run, not the last
    except Exception as e:                                   # noqa: BLE001
        problems.append(f"Malta FA player history failed ({e}) — Malta falls back to team markets")
    squads["malta"] = malta_got

    # The confirmed XI is NOT built here. It used to be, because a comment in
    # malta.py said api.mfa.com.mt sends no CORS header; it does, and
    # builder/engine.js now fetches the eleven in the browser the way it fetches
    # ESPN's. Removed 12 Nov 2026 after eleven days in which it produced
    # malta_xi: 0 on every single run, and could not have produced anything
    # else: a Maltese line-up goes up inside the last hour before kick-off, a
    # build has to land in that hour, and GitHub delivers about four scheduled
    # runs a day whatever the cron asks for. The half meant to cover that --
    # reading a match already under way -- could never attach either, because
    # games/fixtures drops a match the moment it kicks off, so there was no
    # fixture left to hang it on.

    for cid in squad_ids:
        players = []
        for name, rec in history[cid].items():
            rows = sorted(rec["matches"].values(), key=lambda m: m["ts"], reverse=True)[:PLAYER_GAMES]
            if rows:
                players.append({"name": name, "position": rec["position"], "matches": rows})
        if not players:
            squads["missing"] += 1
            continue
        built = stamp if cid in gained else ((prev_players[cid] or {}).get("built") or stamp)
        write(out_dir / "players" / f"{cid}.json", players_json(cid, {"players": players}, built))
        squads["fresh" if cid in gained else "reused"] += 1
    if backlog:
        problems.append(f"player history still filling in — {backlog} matches not fetched this run "
                        f"(budget {PLAYER_FETCH_PER_RUN}/run)")
    if n_blank:
        problems.append(f"365Scores gave no player stats for {n_blank} of {len(batch)} matches asked for "
                        f"(not asked again after {PLAYER_BLANK_RETRY // 86400}d)")
    if len(batch) - len(fetched) - n_blank:
        problems.append(f"ran out of time before asking for {len(batch) - len(fetched) - n_blank} of "
                        f"{len(batch)} matches (budget {PLAYER_SECONDS}s)")
    if squads["missing"]:
        problems.append(f"no player stats at all for {squads['missing']} of {len(squad_ids)} squads")

    # 4. How each source did, and when it last worked (for the site's data
    # health line and the Action's alert).
    def share(ok, total):
        return total == 0 or ok / total >= SOURCE_OK_SHARE
    # "player stats" replaced "StatsHub" on 2026-10-31. The squads come from
    # 365Scores now. Keeping the old key would have failed the Action's alert job
    # every two hours over a source HAWK no longer depends on, and an alarm that
    # always sounds is one nobody reads: it hid two healthy builds on 31 Oct.
    #
    # This used to add that StatsHub's last use, sh_referee(), "reads the HTML
    # homepage, not the challenged /api — still works". It did not. The challenge
    # covers www.statshub.com itself, so the homepage answers 403 exactly like
    # the API, and fixtures.json carried a referee on 0 of 228 fixtures. The call
    # is gone as of 2026-12-02; see the note in the fixture loop. Recorded
    # because the sentence was the reason nobody looked: it named the one thing
    # still pointed at a dead host and said it was fine.
    #
    # Scored on HAVING a history, not on gaining one: most clubs play twice a
    # week and the pipeline runs far more often than that, so `fresh` alone would
    # read as a near-total failure on every run.
    # "player stats" is judged on what the source RETURNS WHEN ASKED, not on how
    # many squads happen to hold a file.
    #
    # The old test was `squads with a history / squads wanted` at
    # SOURCE_OK_SHARE. That measures the FIXTURE MIX, not the source. On
    # 9 Nov 2026 it failed the Action and went on failing it every run for
    # three days: the international break had filled the window with national
    # teams and amateur Coupe de France clubs -- 57 of 106 fixtures were
    # national sides -- and HAWK was never going to have club files for them.
    # 62 of 96 squads is 65%, under the 80% bar, so a healthy build was marked
    # a dead source. An alarm that fires every international break is one
    # nobody reads, which is the same lesson StatsHub taught on 31 Oct.
    #
    # Asked-and-answered separates the two cleanly. On the same run it read
    # 39 of 48 matches returned, 81%, while the squad test read 65%. In a real
    # outage every request comes back empty and it goes to zero.
    #
    # SKIPPED matches are excluded: those are the deadline cutting the batch
    # short, which is HAWK running out of time, not 365Scores failing.
    #
    # Its own floor, well below SOURCE_OK_SHARE, because the two numbers mean
    # different things. A fifth of asked matches coming back blank is ordinary
    # -- plenty of competitions publish no line-ups at all, and those stop
    # being asked only after PLAYER_BLANK_RETRY. Nothing short of a collapse
    # should wake anyone.
    # Not `asked`: that name is the dict of fetch results higher up this
    # function, and shadowing it here would read as the same thing.
    asked_matches = len(fetched) + n_blank
    worked = {"365Scores": share(s365_ok, s365_ok + s365_failed),
              "football-data": share(rated["fresh"], len(codes_needed)),
              "player stats": asked_matches < PLAYER_ASK_MIN
                              or len(fetched) / asked_matches >= PLAYER_OK_SHARE}
    prev_sources = prev_meta.get("sources") or {}
    status = {}
    for name, ok in worked.items():
        last_ok = stamp if ok else (prev_sources.get(name) or {}).get("last_ok") or prev_built
        status[name] = {"ok": ok, "last_ok": last_ok}
    alerts = [name for name, s in status.items() if not s["ok"] and (not parse_time(s["last_ok"]) or now - parse_time(s["last_ok"]) > ALERT_AFTER)]

    # NOTE: this pipeline does not fetch Bet365 prices at all, and that is fine.
    # Its only odds are fd_upcoming_quotes() — football-data's UK snapshot, which is
    # Betfred, BetVictor, Betway, Paddy Power, SkyBet and Betfair Exchange. Bet365
    # arrives client-side, in builder/engine.js, against ODDS_COUNTRIES.
    #
    # A Bet365 health check was briefly added here on 2026-10-18 and removed the same
    # hour: it reported on sources.s365_odds(), which is defined and never called, so
    # it could only ever say "no books, no Bet365" and read like a live failure.

    write(out_dir / "fixtures.json", {"fixtures": fixtures})
    write(out_dir / "meta.json", {"generated": stamp, "seconds": round(time.time() - started),
                                  "fixtures": len(fixtures), "squads": squads["fresh"] + squads["reused"],
                                  "sources": status, "health": {"fixtures": {"leagues_ok": s365_ok, "leagues_failed": s365_failed},
                                                                "ratings": rated, "players": squads, "props": props},
                                  "alerts": alerts, "problems": problems})
    print(f"done in {time.time() - started:.0f}s; squads {squads}; ratings {rated}; {len(problems)} problems")
    for p in problems:
        print("  -", p)
    for name in alerts:
        print(f"  !! {name} hasn't worked since {status[name]['last_ok']}")


if __name__ == "__main__":
    main(Path(sys.argv[1] if len(sys.argv) > 1 else "data"))
