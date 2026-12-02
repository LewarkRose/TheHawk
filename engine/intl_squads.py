"""Player records for national teams, so internationals get real player props.

Why this exists
---------------
HAWK's player stats are built per club: data/players/<statshub id>.json, and each
fixture in fixtures.json carries sh: [home id, away id] so the engine knows which
two files to read. StatsHub has no "Netherlands", so an international's sh is null
and every player is unknown — the engine then suppresses player props rather than
invent them from position averages.

Every one of those players does play for a club HAWK could know about, so this
script joins the two up:

    national squad -> athlete {name, position, clubId}
    clubId -> data/players/<clubId>.json, which build_data.py has just written
    -> that player's own match rows
    -> data/players/intl_<competitorId>.json, and sh set on the fixture

Written that way the engine needs no change at all: it loads the file like any
club squad.

Why it looks like this and not like it used to
----------------------------------------------
The first version went out through StatsHub, and the middle of the join was a
name:

    international LINEUP -> athleteId -> 365Scores clubId -> club NAME
    club name -> StatsHub team id (fuzzy, the weak step)
    StatsHub team -> that player's match rows

Both halves of that are now gone, and each for its own reason.

STATSHUB IS BEHIND A CLOUDFLARE CHALLENGE and has been since 29 Oct 2026, so
every request from the build returns 403 "Just a moment...". build_data.py moved
to 365Scores per-match stats on 31 Oct; this script did not, so from that day it
could only fail. It failed silently, which is why it went unnoticed for a month:
squad_for is wrapped in `except Exception`, the workflow step carries
continue-on-error, and the designed outcome of a failure is "internationals keep
working with no player props" -- which is indistinguishable from the feature
never having run. Found 2026-12-02 by audit, by checking which feeds each script
still reaches rather than whether the build went green.

THE NAME MATCH IS GONE TOO, and that is the real improvement. HAWK's club player
files are keyed on a 365Scores competitor id, and a 365Scores athlete record
already carries clubId -- the same id space. So the club no longer has to be
recognised from its name: it is looked up. Measured over all 24 Nations League
sides, 409 of the 410 players whose club file HAWK holds come back with real
match history, and all 409 of those match on the name EXACTLY. best_match is
kept below only as a safety net and now earns nothing. This is the same lesson
sources.py states for club stats: the win is not the fields, it is the key.

THE LINEUP IS GONE as the starting point, because a nightly build cannot see
one. squad_for used to read game.lineups.members, which for an international
appears about an hour before kick-off; this script runs on a schedule, up to
days earlier, so it was reaching for something that was not there yet. That is
exactly the trap build_data.py records for the Malta XI, which produced zero on
every run for eleven days for the same reason. The squads endpoint answers at
any range, and a full squad is the better input anyway: it is a candidate pool,
and the engine picks from it using the real eleven in the browser at match time.
A late call-up simply falls back to position priors until the next build.

WHAT THIS IS WORTH. 19 of the 24 Nations League sides clear SQUAD_MIN and get
real player props instead of position averages; coverage runs 87-97% for the
sides whose players are in HAWK's leagues (Portugal and Spain 97%, England and
Ireland 96%, Germany and the Netherlands 92%) and collapses for the ones whose
players are not (Belarus 1 of 29, Faroe Islands 3 of 25). Those five are below
the floor and are skipped, as they were designed to be.

Why it is a separate script
---------------------------
build_data.py builds everything HAWK knows. If this work threw inside it, a bad
name match or a slow feed would take ratings and player stats for every league
down with it. Here it runs afterwards, touches only international fixtures, and
exits 0 whatever happens — the worst case is that internationals keep working
exactly as they do today, with no player props.

Run: python engine/intl_squads.py <out_dir>     (after build_data.py)
"""

import datetime as dt
import json
import sys
from pathlib import Path

import sources
from build_data import players_json, write

# The competitions between national teams, and their 365Scores ids — the same
# six the engine carries in LEAGUE_GROUPS/INTL, so the league names match.
INTL_COMPS = {"World Cup": 5930, "Euro": 6316, "Nations League": 7016,
              "World Cup Qualifiers": 5421, "Copa America": 595, "Internationals": 570}
INTL_LEAGUES = set(INTL_COMPS)
DAYS_AHEAD = 8          # the horizon build_data.py uses for club fixtures
# Below this the join has clearly failed and the file is not worth writing. It was
# 11, which quietly threw away good work: when 365Scores lists only the starting XI
# and no bench, 10 of 11 matched is a 91% join and it was rejected for being one
# short. Colombia and Mexico both lost their squads that way on 6 Oct. Nine is most
# of an XI, and a partial file still helps — the players it does carry get their real
# rates while the rest fall back to position priors, which is what happens today for
# every one of them. Genuine failures are nowhere near it: Belarus matched 5 of 23,
# San Marino 2 of 23.
SQUAD_MIN = 9
MATCH_LIMIT = 20        # matches per player, as for clubs
# Every international inside HAWK's own fixture window, which is what DAYS_AHEAD
# means. It was 96 hours, and that was a limit of the old lineup-based join:
# there was no point asking before an eleven could exist. A squad can be read at
# any range, so the only thing a narrower window buys now is a fixture that sits
# in the app for days with no player props and then gains them. The cost is two
# `squads` requests per fixture per run; the club records come off disk.
HOURS_AHEAD = 24 * DAYS_AHEAD
NAME_THRESHOLD = 0.8    # safety net only -- see the note on exact matching above


# 365Scores squad position ids. 0 is Management, so a manager never reaches the
# squad -- which is how a Jurgen Klopp used to turn up among Germany's players.
_SQUAD_POS = {1: "G", 2: "D", 3: "M", 4: "F"}
_club_cache = {}


def _club_rows(out_dir, club_id):
    """{player name: {position, matches}} for one club, from the file
    build_data.py wrote minutes ago in this same workflow run.

    players_json packs each match as a list and names the columns in `fields`,
    so this unpacks with the file's OWN field list rather than a copy of it --
    the file is re-encoded by players_json on the way out, and a field list that
    had drifted would silently shuffle every column."""
    if club_id in _club_cache:
        return _club_cache[club_id]
    rows = {}
    path = Path(out_dir) / "players" / f"{club_id}.json"
    if path.exists():
        try:
            blob = json.loads(path.read_text(encoding="utf-8"))
            fields = blob.get("fields") or []
            for p in blob.get("players") or []:
                if p.get("name") and fields:
                    rows[p["name"]] = {"position": p.get("position"),
                                       "matches": [dict(zip(fields, m)) for m in (p.get("m") or [])]}
        except (OSError, ValueError) as e:
            print(f"[intl] club {club_id}: unreadable ({type(e).__name__}) — its players fall back to priors")
    _club_cache[club_id] = rows
    return rows


def squad_for(competitor, out_dir):
    """[{name, position, matches}] for one national side, from its players' club
    records in HAWK's own data. Empty when too few of them play at a club HAWK
    covers, which is the honest answer for a Belarus or a Faroe Islands."""
    data = sources._s365("squads", competitors=competitor) or {}
    athletes = [a for block in (data.get("squads") or [])
                for a in (block.get("athletes") or [])]
    out, no_club, no_row = [], 0, []
    for a in athletes:
        pos = (a.get("position") or {}).get("id")
        club, name = a.get("clubId"), a.get("name")
        # Staff, and the manager whose "club" is the national side itself.
        if pos in (None, -1, 0) or not name or not club or club == competitor:
            continue
        rows = _club_rows(out_dir, club)
        if not rows:
            no_club += 1
            continue
        # Exact first: both sides of this join are 365Scores, so the name is the
        # same string, and best_match only has to cover a feed that renames
        # somebody between the squad list and a box score.
        hit = name if name in rows else sources.best_match(name, rows, threshold=NAME_THRESHOLD)
        if not hit:
            no_row.append(name)
            continue
        p = rows[hit]
        out.append({"name": name,
                    "position": p.get("position") or _SQUAD_POS.get(pos),
                    "matches": (p.get("matches") or [])[:MATCH_LIMIT]})
    if no_club or no_row:
        print(f"[intl] {competitor}: {len(out)} of {len(athletes)} joined "
              f"({no_club} at a club HAWK has no file for"
              + (f", {len(no_row)} not in their club's file: {', '.join(no_row[:3])}" if no_row else "") + ")")
    return out


def intl_fixtures(now):
    """Upcoming national-team fixtures, in fixtures.json's shape.

    build_data.py never sees these: sources.COMPETITIONS is club leagues only,
    so an international reaches the app from the live feed alone and shows
    "not in HAWK's data files yet". No football-data code and no club ratings
    exist for a national side, so fd stays empty and the result, goals, corner
    and card markets keep running off the bookmakers' prices as they do now.
    What this adds is the hook the player legs need: sh."""
    out = {}
    horizon = now + dt.timedelta(days=DAYS_AHEAD)
    for league, cid in INTL_COMPS.items():
        # Paged. games/fixtures returns one block of matchdays and a nextPage
        # link; during an international break round one fills it and round two
        # falls off. On 12 Nov 2026 that lost Gibraltar v Malta on the 16th —
        # four days inside this horizon — along with 17 other fixtures.
        games = sources.s365_competition_games(cid, DAYS_AHEAD) or []
        for g in games:
            ko = sources.parse_kickoff(g.get("startTime"))
            home = (g.get("homeCompetitor") or {}).get("name")
            away = (g.get("awayCompetitor") or {}).get("name")
            if not ko or not home or not away or not g.get("id"):
                continue
            # Senior men's sides only, the same rule HAWK applies to clubs.
            # "Friendly International" in particular mixes in the women's and
            # the U17-U19 teams, and HAWK has no player data for any of them.
            if sources._NOT_MENS_FOOTBALL.search(home) or sources._NOT_MENS_FOOTBALL.search(away):
                continue
            ko = ko if ko.tzinfo else ko.replace(tzinfo=dt.timezone.utc)
            if not (now - dt.timedelta(hours=3) < ko <= horizon):
                continue
            out[str(g["id"])] = {
                "league": league, "home": home, "away": away, "kickoff": ko.isoformat(),
                "fd": {"home": None, "away": None}, "sh": None,
                "ref": None, "pm_slug": None, "uk": [],
            }
    return out


def main(out_dir):
    out_dir = Path(out_dir)
    fx_path = out_dir / "fixtures.json"
    if not fx_path.exists():
        print("[intl] no fixtures.json — run build_data.py first")
        return 0
    blob = json.loads(fx_path.read_text(encoding="utf-8"))
    fixtures = blob.setdefault("fixtures", {})
    now = dt.datetime.now(dt.timezone.utc)
    stamp = now.isoformat()

    added = 0
    for fid, f in intl_fixtures(now).items():
        if fid in fixtures:
            f["sh"] = fixtures[fid].get("sh")       # keep a squad an earlier run linked
        else:
            added += 1
        fixtures[fid] = f
    changed = added > 0
    print(f"[intl] {added} international fixture(s) added to fixtures.json")

    todo = []
    for fid, f in fixtures.items():
        if f.get("league") not in INTL_LEAGUES or f.get("sh"):
            continue
        ko = f.get("kickoff")
        try:
            t = dt.datetime.fromisoformat(ko)
            t = t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
        except (TypeError, ValueError):
            continue
        if now - dt.timedelta(hours=3) < t <= now + dt.timedelta(hours=HOURS_AHEAD):
            todo.append((fid, f))
    if not todo:
        print("[intl] no international fixtures near enough to build squads for")
        if changed:
            write(fx_path, blob)
        return 0

    print(f"[intl] {len(todo)} international fixture(s) to try")
    built = {}
    for fid, f in todo:
        game = (sources._s365("game", gameId=fid) or {}).get("game") or {}
        pair = []
        for key in ("homeCompetitor", "awayCompetitor"):
            comp = (game.get(key) or {}).get("id")
            if not comp:
                pair.append(None)
                continue
            key_id = f"intl_{comp}"
            if key_id not in built:
                try:
                    squad = squad_for(comp, out_dir)
                except Exception as e:                      # never take the run down
                    print(f"[intl] {f['home']} v {f['away']}: {type(e).__name__} {e}")
                    squad = []
                if len(squad) >= SQUAD_MIN:
                    write(out_dir / "players" / f"{key_id}.json",
                          players_json(key_id, {"players": squad}, stamp))
                    built[key_id] = len(squad)
                    print(f"[intl] {(game.get(key) or {}).get('name')}: {len(squad)} players")
                else:
                    built[key_id] = 0
            pair.append(key_id if built[key_id] else None)
        # One side is enough. This used to demand both and drop the fixture entirely
        # otherwise, so a side that resolved cleanly was thrown away because its
        # opponent could not be: on 6 Oct that cost Albania (19 players matched, lost
        # to San Marino's 2) and Argentina (11, lost to Benin's 7). Half a match with
        # real player props beats none, and the engine already copes — the side with
        # no file falls back to position priors, exactly as both sides do today.
        if any(pair):
            f["sh"] = pair
            changed = True

    if changed:
        write(fx_path, blob)
    good = sum(1 for v in built.values() if v)
    print(f"[intl] {good} national squad(s) written, {sum(1 for _, f in todo if f.get('sh'))} fixture(s) linked")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "data"))
    except Exception as e:                                  # a failure here must never fail the build
        print(f"[intl] giving up: {type(e).__name__} {e}")
        sys.exit(0)
