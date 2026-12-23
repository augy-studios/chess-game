# uwuChess

Chess against a computer that really plays, from Beginner to Master, on one
device between two people, or between two devices, best on the same network. Also
four-player chess, free-for-all or teams, in all three. Every
game has a seed that can be copied and played again, ends with an instant
replay, and can go on a leaderboard.

Live at <https://chess.uwuapps.org>. A PWA: once opened, it plays offline.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its leaderboard API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `uwuchess_*` tables | The shared uwuapps Supabase project |
| Network games | Browser to browser over WebRTC. PeerJS's public broker introduces the two devices. When they cannot reach each other directly, the guest retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

There is nothing on the VPS.

**Privacy.** PeerJS's broker sees both devices' IP addresses while it pairs
them. When the relay is used, Cloudflare also sees both IP addresses and how
much traffic passes, never the moves: the data channel is DTLS encrypted end
to end.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the engine tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-theme.md`,
`uwuapps-retrofit-time-mode.md`, `update-bar-spec.md`, `STUN-p2p-spec.md` and
`CFTURN-p2p-spec.md`, the relay fallback on top of the STUN one, and
`liquid-glass-spec.md`, how the liquid glass works.
`main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project. Each is safe to run again. Never
   edit one that has been run; a change is a new numbered file.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and
   for the relay `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under
   **Realtime > TURN Server** in the Cloudflare dashboard; best as team-level
   shared variables linked to each project).
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard.
4. Add the domain `chess.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still works in full; the API answers
`not_configured` and every game says it is not scored. Without the Cloudflare
ones, `/api/turn` answers 503 and network games stay STUN only, exactly as
before the relay.

## Online matches

"Find a match" on the network setup screen pairs strangers who are searching
at the same time, then plays over the usual peer-to-peer pairing (STUN, then
the Cloudflare relay). The searcher picks "2 players" or "4-player game". Two
players is the ranked game, matched only with other two-player searchers and
scored like any network game. The four-player game is unranked, with its own
queue (`variant: "4p"`, app `chess-4p`, so it never pairs with two-player
searches), and fills as many seats with people as it can: it searches for 4
players for about 40 seconds, then 3 for about 20, then 2 for about 20 (each
step cancels the previous ticket first; the server's skill window widens with
the older ticket's wait, so a fresh step starts narrow). Whenever a match forms
the game is played with those people and the computer in the empty seats. If
nobody is found at all, it plays a four-player game on this device against three
computer players. Cancel works at any time.

- `POST /api/match` (`main-site/api/match.js`, client `main-site/js/matchmaking.js`)
  polls a queue shared by every uwugames app, `uwugames_matchmaking`
  (`migrations/003_uwugames_matchmaking.sql`, already applied).
- Skill first: the server works out the browser's percentile (0 to 1) from its
  own ranked history, `uwuchess_match_skill` in
  `migrations/004_uwuchess_match_skill.sql`, called by `api/_lib/skill.js`:
  the mean of its best three scores among games it started (computer games, and
  a network game's host side; a guest side has no client key), against everyone's.
  Unrated is null, treated as 0.5, and a missing function also means unrated.
  The window starts at plus or minus 0.1 and after 30 seconds anyone matches.
- The longest-waiting player hosts, with their code and options (shown to the
  others on "Match found"). The host starts at once when the size is reached,
  or after 30 seconds with whoever is there (at least two for four players); guests retry a host that has
  not reached the broker for about 20 seconds.
- Display names come from the leaderboard name in settings.
- Run migrations 003 and 004 in the Supabase SQL editor (safe to run again).
- Add a Vercel Firewall rule by hand: `/api/match`, keyed by IP, 120 requests
  per 60 seconds, Deny.
- Reload: the match is remembered in this tab (sessionStorage `uwuchess.onlineMatch`,
  15 minutes; cleared on leaving or cancelling). After a reload the host reopens
  the same code as an ordinary party (its personal host code is untouched, no
  auto-start, no new search) and guests rejoin it with the usual retries. A game
  in progress is not restored: it lands in the lobby. A four-player match that fell
  back to "playing with 3 computer players" is a local game, never reopened as a party.

## Live chat

Network games and online matches have a chat button (speech bubble, bottom
right) while connected, in the lobby and during play. Text up to 140
characters and one-tap reactions. It is peer to peer only: a guest sends to
the host over the game's own connection, the host cleans the text with the
GFTV word filter (links become `[link]`), allows at most 3 messages per 5
seconds per player (the sender sees "Slow down a little."), and relays it to
everyone. Nothing is sent to or stored on a server, and it is gone when the
game ends. Names come from the host's own seat list, never from a message.

- Mute: per player in the chat panel, on this device only.
- Chat off: in Settings, or "Turn chat off" in the panel. No button, nothing
  sent, incoming chat dropped (a host with chat off still relays for others).
- Remove: the host can remove a guest (confirm first) from the chat panel or,
  in a four-player lobby, the seat list. The guest is told, its rejoin keys are
  cleared, and its peer id and client id are refused for the rest of the
  session. In a two-player game this ends the game, as a guest leaving does.
- Kicks also use a hidden random per-browser id so a reload doesn't get round
  them; the id isn't the leaderboard key and never leaves the game connection.
- Shared `js/chat-core.js` is the same file in every uwu game.
- Test: `node scripts/test-chat.mjs`.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only games whose direct path failed use it, at about
80 MB per relayed guest-hour (a four-player game can have up to three relayed
guests). Watch usage under **Realtime** in the Cloudflare dashboard. To switch
the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way games fall back to STUN only. Credentials already handed out keep
working until their 4 hour TTL ends, unless the key is deleted.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads works offline
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-engine.mjs       # rules: perft, Chess960 castling, draws
node scripts/test-engine4.mjs      # four-player rules, and computer games to the end
node scripts/test-verify.mjs       # the API's game check, without a database
node scripts/test-ai.mjs           # same seed, same game; speed per level
node scripts/test-seat.mjs         # who gets the one guest seat
```

`test-engine.mjs --deep` adds the slow perft depths. `test-ai.mjs --matches`
plays each level against a weaker one, which takes a few minutes.

**If you change `js/ai.js`, `js/chess.js`, `js/seed.js`, `js/record.js` or
`js/score.js`,**
games played on the old build stop verifying: the API replays every game
with the code it has now. Deploy such changes when a few failed submissions
from open tabs are acceptable.
