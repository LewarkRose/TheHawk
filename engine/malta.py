"""Maltese player history, from the Malta FA's own match centre.

WHY THIS EXISTS
365Scores publishes a lineup for about one Maltese Premier League game in five
and per-player stats for none of them, so Malta shipped as team markets only.
Thirteen sources were checked on 1 Nov 2026 (see the Malta note in
engine/sources.py). ESPN dropped Malta after 2024/25; FotMob never carried it;
FootyStats has season aggregates; Soccerway and Transfermarkt have line-ups,
goals, cards and minutes but no shots or tackles; SofaScore has everything and
answers 403 to this machine AND to a GitHub runner, on plain requests, so it is
out on its own terms.

The Malta FA's own match centre is open: no key, no bot wall, plain JSON, and
it is the federation publishing its own competition. It gives the confirmed XI
with shirt numbers, the referee, and — the part that matters — a per-player
event list from which minutes, goals and cards fall out.

WHAT IT CANNOT DO, AND THIS IS NOT A BUG TO FIX LATER
There are no shots, shots on target, tackles, fouls or offsides. The MFA's own
/statistics endpoint returns {"matchStatistics": []} on every finished match
checked (six of them). Nobody collects those numbers for Malta. So every row
this module writes leaves them None, and None must stay None all the way to the
builder: a missing shot count read as a zero would have HAWK price "under 0.5
shots" at a near-certainty and offer it as value. See MALTA_FIELDS below.

HISTORY ONLY — THE CONFIRMED XI IS NOT HERE
This module used to build the line-up too, on the strength of a comment here
saying api.mfa.com.mt sends no Access-Control-Allow-Origin. It does. Measured
12 Nov 2026: `Access-Control-Allow-Origin: *` on both endpoints, a 204
preflight allowing GET, and a browser on the live origin fetched an 11+11
line-up. builder/engine.js now fetches the eleven itself, near kick-off, the
same way it fetches ESPN's.

That one wrong fact had cost four decisions — the XI into the pipeline, the
pipeline needing a build inside the last hour before kick-off, the cron to
hourly to chase it, the prop budget halved to pay for runs GitHub never
delivered — and it produced nothing: malta_xi read 0 on every run for eleven
days. A build file is right for history, which is never fresh, and wrong for a
line-up published an hour before kick-off.

What stays here is history: minutes, goals and cards per player, which no other
source has for Malta.
"""

import datetime as dt
import re
import time

import sources

MALTA_PREMIER = 58539          # competitionTypeId: "VBET Malta Premier"
MALTA_FA_TROPHY = 58545        # "Meridianbet FA Trophy" — 365Scores 6248
# Both, because a Maltese player's record is his record. The cup was added to
# sources.COMPETITIONS on 1 Nov 2026 and this constant was written the same day
# and then passed to NOTHING for a month: player_history defaulted to the league
# alone, so graded.json carried byLeague["Maltese FA Trophy"] = null while the
# Premier League had 19 matches. The federation serves the cup perfectly well
# (/competitions/58545/pastMatches, and its /lineup returns the same fields as
# a league tie's despite isLineupAvailable saying false on every one of them).
#
# The join is by playerId inside the walk below, so a man's league and cup
# matches land in ONE record. Merging the two competitions afterwards by NAME
# would have been the weaker join and is the mistake this ordering avoids.
COMPETITIONS = (MALTA_PREMIER, MALTA_FA_TROPHY)
# Also published here and deliberately not used: BOV Challenge League (2601248).
# Malta's second tier does exist, at the federation. HAWK still cannot carry it,
# because a match page is built on a 365Scores fixture and a Bet365 price and it
# has neither — see the Malta note in sources.py.
HISTORY_PAGE = 200             # 64 matches so far in 26/27, back to 14 Aug


# MFA competitor id -> 365Scores competitor id. Twelve clubs, mapped by hand and
# checked one by one, because fuzzy matching is the wrong tool on this list:
# "Balzan"/"Balzan Youths FC", "Hibernians"/"Hibernians Paola" and
# "Zabbar St.Patrick"/"Zabbar SP" are the same club under names a similarity
# score reads as different, while "Birkirkara"/"Birzebbuga St.Peter's" are two
# clubs a loose threshold can read as one. A wrong entry here does not fail --
# it files one club's players under another, silently, forever.
TEAM_365 = {
    39612: 14611,   # Balzan                 -> Balzan Youths FC
    39636: 14610,   # Birkirkara             -> Birkirkara FC
    40417: 16528,   # Birzebbuga St.Peter's  -> Birzebbuga St. Peters
    39637: 8489,    # Floriana               -> Floriana FC
    39615: 14800,   # Gzira United           -> Gzira United
    39639: 14989,   # Hamrun Spartans        -> Hamrun Spartans
    39640: 12820,   # Hibernians             -> Hibernians Paola
    39617: 5647,    # Marsaxlokk             -> Marsaxlokk
    39606: 14607,   # Mosta                  -> Mosta FC
    39646: 5973,    # Sliema Wanderers       -> Sliema Wanderers
    39648: 5590,    # Valletta               -> Valletta FC
    40419: 28173,   # Zabbar St.Patrick      -> Zabbar SP
}

# The fields Malta can actually fill. Everything else in build_data's
# PLAYER_MATCH_FIELDS is written as None, NOT zero — a zero is a measurement and
# this is an absence. builder/engine.js gates on exactly this.
MALTA_FIELDS = {"ts", "opp", "home", "score", "comp", "minutes", "goals",
                "yellow", "red", "sub_in"}

# A goal is a goal however it was scored, so an anytime-scorer rate counts both.
# PENALTY_FAILED exists as its own type and is deliberately not counted.
GOAL_TYPES = {"GOAL", "PENALTY"}
RED_TYPES = {"RED", "SECOND_YELLOW"}


def _ts(start_date):
    """\"2026-10-31T18:00:00.0000000Z\" -> unix seconds.

    Its own parser rather than sources._s365_ts, which exists to read 365Scores'
    NAIVE strings as Europe/London. The MFA stamps an explicit Z, so reading it
    as London would move every Maltese match by an hour for half the year — and
    engine.js subtracts these from the kick-off to get days of rest, so a drifting
    timestamp is a quietly wrong number rather than an error. Python's fromisoformat
    rejects the seven-digit fraction, so it is trimmed to six.
    """
    text = str(start_date or "").strip()
    if not text:
        return None
    text = re.sub(r"\.(\d{6})\d*", r".\1", text).replace("Z", "+00:00")
    try:
        return int(dt.datetime.fromisoformat(text).timestamp())
    except ValueError:
        return None


def canonical_name(name):
    """One spelling for a player the MFA spells two ways.

    The match centre prints the HOME side as "Diego CAMARA CALLEJA" and the AWAY
    side as "MARCHEGIANI Gabriele" — given name first at home, surname first
    away, for the same player in the same competition. Keying history by the
    string therefore filed every player twice, once per venue: squads came out
    ~42 strong against a real ~22, and a regular who had started eleven games
    showed six. That is why this module keys by the numeric player id and uses
    this only for display.

    The rule is the capitals: the MFA upper-cases the surname in both layouts,
    so the ALL-CAPS tokens are the family name wherever they sit and the rest is
    the given name. Falls back to the raw string when a name is all caps or
    none, which no row in 26/27 is, but a fallback costs nothing.
    """
    text = " ".join(str(name or "").split())
    if not text:
        return ""
    caps = [w for w in text.split(" ") if w.isupper()]
    rest = [w for w in text.split(" ") if not w.isupper()]
    return f"{' '.join(rest)} {' '.join(caps)}" if caps and rest else text


def _minute(text):
    """\"90+2'\" -> 92, \"61'\" -> 61. Stoppage is added on because a player
    subbed at 90+2 played those two minutes and a per-90 rate should say so."""
    found = [int(n) for n in re.findall(r"\d+", str(text or ""))]
    return sum(found) if found else None


def past_matches(competition=MALTA_PREMIER, limit=HISTORY_PAGE):
    """FINISHED matches, newest first. None if the MFA is unreachable.

    The status filter is not defensive tidying, it is the whole correctness of
    this module. "pastMatches" is the match centre's name for the list under
    PAST RESULTS, and it carries today's kick-off from the moment the line-up is
    published — SCHEDULED, no events, twenty-two confirmed names. Without the
    filter every starter in it scores 90 minutes and nothing else, so an unplayed
    match enters the history as a game in which nobody shot, scored or was booked
    and every rate is dragged towards zero. Caught on the first live run: 65 rows
    came back, 64 PLAYED and one SCHEDULED.
    """
    rows = sources.mfa_past_matches(competition, limit)
    if rows is None:
        return None
    return sorted((r for r in rows if r.get("id") and r.get("status") == "PLAYED"),
                  key=lambda r: r.get("startDate") or "", reverse=True)


def _played(player, events):
    """Minutes, or None when the player never came on.

    Verified against 53725530 on 1 Nov 2026, 14 substitution events with no
    exception: `playerId` is the man coming ON and `playerIdTwo` the man coming
    OFF. HAWK has read a substitution field backwards once already (StatsHub's
    sub_in meant "came off"), so this is measured, not assumed — and the check
    is by id rather than by name, because these names collide across clubs.
    """
    started = bool(player.get("startingLineup"))
    for e in events:
        if e.get("type") != "SUBSTITUTION":
            continue
        when = _minute(e.get("time"))
        if when is None:
            continue
        if e.get("playerIdTwo") == player.get("id"):
            return when            # came off
        if e.get("playerId") == player.get("id"):
            return max(0, 90 - when)   # came on
    return 90 if started else None   # an unused substitute has no row at all


def match_rows(match):
    """One match -> {365Scores competitor id: [player row, ...]}, or None if the
    line-up could not be read.

    Each SIDE is kept or dropped on its own: a club with no TEAM_365 mapping is
    skipped and the other one still counts. The docstring here used to claim a
    match was skipped unless BOTH clubs were mapped, which the loop has never
    done — and the cup is where the difference bites, because every tie bar one
    on 18 Dec is a mapped Premier League club against an unmapped minnow. The
    minnow's eleven is not guessed at; it is simply not recorded."""
    lineup = sources.mfa_lineup(match["id"])
    if not lineup:
        return None
    ts = _ts(match.get("startDate"))
    if not ts:
        return None
    sides = [("homeTeam", "awayTeam", True), ("awayTeam", "homeTeam", False)]
    out = {}
    for key, other_key, at_home in sides:
        mfa_id = (match.get(key) or {}).get("id")
        cid = TEAM_365.get(mfa_id)
        if not cid:
            continue
        opponent = ((match.get(other_key) or {}).get("name") or "").strip()
        rows = []
        for player in (lineup.get(key) or {}).get("players") or []:
            events = player.get("events") or []
            minutes = _played(player, events)
            if minutes is None:
                continue
            types = [e.get("type") for e in events]
            rows.append({
                "ts": ts,
                "opp": opponent,
                "home": at_home,
                "score": None,
                "comp": match.get("competitionName") or "Maltese Premier League",
                "minutes": minutes,
                "goals": sum(1 for t in types if t in GOAL_TYPES),
                "yellow": sum(1 for t in types if t == "YELLOW"),
                "red": sum(1 for t in types if t in RED_TYPES),
                "sub_in": not player.get("startingLineup"),
                "pid": player.get("id"),
                "name": canonical_name(player.get("name")),
                # The MFA says only whether a man is a keeper. Outfield positions
                # are not published, so everyone else is M: it is the position
                # whose card and minute priors sit between a defender's and a
                # forward's, and with ten-plus matches of real minutes a player's
                # own rate outweighs the prior anyway. It is still a guess, and
                # it is the one number in this file that is.
                "position": "G" if player.get("isGoalkeeper") else "M",
            })
        if rows:
            out[cid] = rows
    return out or None


def player_history(known=(), clubs=None, competitions=COMPETITIONS, budget=None):
    """{365Scores cid: {name: {"position", "matches": {ts: row}}}} — build_data's
    own history shape, so it merges with what is already on disk.

    `known` is the set of (cid, ts) already stored: a match in it is not fetched
    again, so a full build costs one line-up call per played match once and a
    handful thereafter — 91 on 2026-12-02 (84 league, 7 cup), not the 64 this
    said when only the league was walked.
    `budget` is a deadline in time.time() terms; running out stops the walk and
    leaves the rest for the next run, exactly as the 365Scores player walk does.

    Rows carry ONLY the fields Malta has. build_data fills the rest with None —
    not here, because PLAYER_MATCH_FIELDS lives there and two copies of a field
    list is how they drift apart.

    Returns (history, matches_fetched), because a count smuggled into the history
    dict under a reserved key is a trap for every caller that iterates club ids.
    """
    # The league is load-bearing and the cup is not: if the federation cannot be
    # reached at all the caller must hear about it, but a cup feed that fails on
    # its own must not cost HAWK the twelve clubs' league history.
    matches = []
    for comp in ((competitions,) if isinstance(competitions, int) else competitions):
        part = past_matches(comp)
        if part is None:
            if comp == MALTA_PREMIER:
                return None, 0
            continue
        matches.extend(part)
    history, by_pid, fetched = {}, {}, 0
    for match in matches:
        if budget and time.time() > budget:
            break
        ts = _ts(match.get("startDate"))
        sides = [(match.get(k) or {}).get("id") for k in ("homeTeam", "awayTeam")]
        cids = [TEAM_365.get(i) for i in sides]
        # `clubs` is the set HAWK will actually write a file for — the Maltese
        # sides with a fixture coming up, which is two or four of the twelve,
        # not all of them. Without this the walk fetched a line-up for all 64
        # matches every run and threw eight clubs' worth away: sixty requests at
        # the federation and most of the time budget, for nothing. Measured on
        # run #747 — malta=60 fetched against fresh=4 clubs written.
        if clubs is not None and not any(c in clubs for c in cids if c):
            continue
        # Nothing to learn from this one: both clubs already have it stored.
        if ts and all(c is None or (c, ts) in known for c in cids):
            continue
        rows = match_rows(match)
        fetched += 1
        for cid, players in (rows or {}).items():
            club = by_pid.setdefault(cid, {})
            for row in players:
                pid, name = row.pop("pid"), row.pop("name")
                position = row.pop("position")
                if pid is None:
                    continue    # no stable key, and the name is not one
                rec = club.setdefault(pid, {"position": position, "name": name, "matches": {}})
                # A keeper is a keeper; everything else is the M guess, so a
                # later row never downgrades a G that an earlier one established.
                if position == "G":
                    rec["position"] = "G"
                rec["matches"][row["ts"]] = row

    # Out by name, because that is build_data's shape. Two players on one club
    # whose canonical names collide are merged here rather than silently
    # overwriting one another — rare, but a squad is small and brothers exist.
    for cid, club in by_pid.items():
        out = history.setdefault(cid, {})
        for rec in club.values():
            kept = out.setdefault(rec["name"], {"position": rec["position"], "matches": {}})
            if rec["position"] == "G":
                kept["position"] = "G"
            kept["matches"].update(rec["matches"])
    return history, fetched
