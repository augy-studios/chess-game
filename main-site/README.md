# main-site

What Vercel deploys, served at <https://chess.uwuapps.org>. No build step:
the files are served as they are, and `api/` holds the serverless functions.

| Path | What it is |
| --- | --- |
| `index.html` | The only page. Its `<head>` is the template for any page added later. |
| `404.html`, `404.css` | The shared not-found page. |
| `sw.js` | Service worker: the offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `css/theme.css` | The uwuapps theme, verbatim from `docs/uwuapps-theme.md`, time-based mode included. |
| `css/style.css` | Layout, the board and the pieces. Board and piece colours are tokens at the top. |
| `js/` | ES modules, below. |
| `api/` | The leaderboard API and the relay credentials, below. |
| `images/` | Manifest screenshots, at the sizes `manifest.json` gives. |

## Liquid glass

The header (in full screen, the tray's buttons), the four-player board's zoom
buttons, the chat and the dialogs are liquid glass, to
`docs/liquid-glass-spec.md` at the repo root: they bend the page behind them
in Chromium, and are frosted with lit edges elsewhere. The game card is
content, so it stays plain. `js/glass-page.js`, `js/glass-blobs.js` and `css/liquid-glass.css` are
copied from the spec unchanged; `js/glass.js` says what is glass here.
Graphics Low in Settings brings back the plain frosted glass.

## js

Every file here is precached; `scripts/check-precache.mjs` fails if one is
not. The first five are pure, with no DOM, and the API imports them too, so
the browser and the server always agree on a game.

| File | What it does |
| --- | --- |
| `chess.js` | The rules. 0x88 board, legal moves, Chess960 castling, check, mate, stalemate, the fifty-move rule, threefold repetition, too little material, notation. |
| `chess4.js` | Four-player rules on the 14 by 14 cross board, and a four-player game replayed from its entries. Not imported by the API. |
| `ai4.js`, `computer4.js` | The four-player computer, a best-reply search, and its entry point for the worker. |
| `ai.js` | The computer: alpha-beta search with quiescence, and difficulty (below). Deterministic. |
| `seed.js` | Seeds, and the integer random numbers everything draws from. |
| `record.js` | Replays a seed and a move list into positions and notation. |
| `score.js` | Scoring (below). |
| `clock.js` | Time limits and the clock, as plain data that saves and travels. |
| `ai-worker.js`, `computer.js` | The computer's Web Worker, and the page's side of it. |
| `board.js` | The board on screen, 8 by 8 or the four-player cross: tap, drag or keyboard, sliding moves, the grey box on the square a piece left, and zoom on the four-player board. |
| `pieces.js` | The pieces, as inline SVG drawn for this app. |
| `game.js` | The game screen: setup, play, undo, resign, result, submit, saving. |
| `game4.js` | Four-player games on the same screen, which `game.js` hands its buttons to while one is on. |
| `fullscreen.js` | Full screen, and the header turning into the floating tray. |
| `replay.js` | The instant replay. |
| `net.js` | Pairing over PeerJS, from `docs/STUN-p2p-spec.md`, with the TURN fallback of `docs/CFTURN-p2p-spec.md`. |
| `multiplayer.js` | Network games on top of `net.js`: hosting, joining, and the messages. |
| `qr.js` | QR encoder for the join link, from uwuPromptr, so it works offline. |
| `api.js`, `leaderboard.js`, `settings.js` | The API client, and the leaderboard and settings windows, after MRT Station Guesser's. |
| `theme.js`, `icons.js`, `ui.js`, `update-bar.js`, `app.js` | Theme, inline SVG icons, modal and storage helpers, the update bar, and boot. |

## The game

**Modes.** Against the computer; two people taking turns on this device, with
the board turning for each; or two devices on one network, one hosting with a
six character code, a link or a QR code, and the other joining. Each also
comes in four players, below.

**Four players.** The 14 by 14 cross board with its corners cut away, Red,
Blue, Yellow and Green moving in that order, clockwise. Free-for-all: a
player who is checkmated, stalemated, resigns or runs out of time is out,
their pieces stay as grey blockers anyone can take, and the last king
standing wins. Teams: Red and Yellow against Blue and Green, partners
opposite, and the first player out loses it for their team (a stalemate is a
draw). Pawns promote at the centre line, on the eighth rank counted from
their own side; there is no en passant; and a king left attacked by somebody
else's move can be taken, which puts its player out. Against the computer,
three computers play the other seats, and undo takes back your last move and
their replies. On one device, four people take turns. Over the network, up to
three guests take seats in a lobby, the host starts when ready, and the
computer, running on the host's device, plays any empty seat; a guest who
leaves on purpose hands their seat to the computer, and one who drops comes
back to it with the same code. Network four-player games have no undo. On
your turn the board zooms, by pinching, the buttons in its empty corner, or a
trackpad, and dragging an empty square moves the view; it zooms back out when
your turn ends. Four-player games are not scored, have no seed to paste, and
have no replay link, but end with the same instant replay.

**Full screen.** The button in the header. The header and footer go, the
board grows to the screen's height, and the header's buttons become a
floating tray top right that slides away to an arrow tab (sg-psi's). Where
the browser cannot go full screen, as Safari on iPhone, it fills the window
instead.

**Seeds.** A seed looks like `960-BXK4-M9TR`. It picks the start position,
one of the 960 Chess960 positions or, with `STD-`, the ordinary one. It also
picks the side when the player lets the game decide, and every choice the
computer makes. The same seed and the same moves are always the same game.
The seed shows during play and at the end, where it can be copied; paste one
into the new-game screen to play that start again.

**The computer.** Five levels. Each looks further ahead, and each considers a
narrower spread of moves around its best one, so a weaker level plays good
but not best moves rather than random ones. Only Beginner sometimes plays a
move without thinking. It runs in a Web Worker, stops on a count of positions
rather than a clock, and never reads the time or `Math.random`. That is what
lets the API replay a game and check every one of the computer's moves.

| Level | Looks ahead | Spread | Moves at random |
| --- | --- | --- | --- |
| 1 Beginner | 1 move | 2.5 pawns | 15% |
| 2 Casual | 2 | 1.2 pawns | 4% |
| 3 Club | 3 | 0.5 pawns | none |
| 4 Strong | 4 | 0.15 pawns | none |
| 5 Master | up to 8 | best move only | none |

**Moving.** Tap a piece then a square, or drag it. Castling works by moving
the king to its square, the king onto the rook, or the rook onto the king.
Every move slides, and a grey box stays on the square the piece left.

**Time limits.** None, 1, 3, 5, 10, 15 or 30 minutes, or any whole number
from 1 to 180, either **each player** (a chess clock: running out loses,
unless the other side could never checkmate, which is a draw) or **the whole
game** (one clock for both: when it runs out, more material wins, and level
material draws). Against the computer only the player's clock runs; its
thinking time depends on the device. In a network game the host keeps both
clocks and the guest shows them. Clocks follow the wall clock, so a game left
open keeps counting.

**Undo.** Unlimited, in every mode. Against the computer it takes back your
move and its reply. In a network game it asks the other player, who accepts
or declines. In a scored game each undo costs 40 points before the level
percentage. It gives no time back.

**Replay.** When a game ends it plays back on the board by itself (a setting
turns this off), with play, pause, a step back or forward, a slider and the
move list. It plays at 0.5x, 1x, 2x or 4x, remembered in this browser.

**Sharing a replay.** Share replay, on any finished game, makes a link such
as `/?watch=BAcRBREE&seed=960-G8QV-VN4T&game=c3w&end=rw`, through the
device's share sheet where it has one and the clipboard otherwise. The link
is the whole game: the seed, each move packed as one byte (its place in the
position's list of legal moves), who played, and how it ended if not on the
board (`rw` White resigned, `fb` Black ran out of time, `t` the game clock
ran out). Nothing is
stored anywhere, and a link opens offline once the site has been visited.
Opening one plays the replay without touching the viewer's own saved game;
Close replay goes back to it, and Play this seed fills in the new-game
screen. A shared replay shows no score, since a link can be edited and only
the leaderboard's scores are checked.

**Scoring.** The score grows with the game, from the side's own moves:

| | Points |
| --- | --- |
| Each move, up to 100 | 2 |
| Taking a pawn, knight or bishop, rook, queen | 10, 30, 50, 90 |
| Promoting | 50 |
| Giving check | 5 |
| Winning | 400, plus up to 200 more for a quick win (4 fewer per move) |
| Drawing | 120 |
| Each undo | minus 40 |

The total is then scaled by the opponent: levels 1 to 5 count 40%, 80%,
120%, 170% and 240%; a network game counts 100%.

Then by time. A win or a draw earns up to 50% more, shrinking evenly to
nothing at 30 minutes: a 3 minute win gets +45%, a 15 minute one +25%.
Losses get nothing from time. The time is the server's, from the start
ticket to the moment the page reports the game over (`/api/game/finish`), so
watching the replay or typing a name afterwards costs nothing. Only games on
a seed the server picked earn it: leave the seed empty and the server
chooses one. A pasted seed could have been practised against the
deterministic computer, so it scores everything but the time bonus.

## The leaderboard and anti-cheat

Games against the computer and network games count; games on one device do
not. A game counts only if it started while online: starting asks
`/api/game/start` for a ticket, whose time comes from the server. Games
started offline play the same, and say they are not scored.

On submit the API trusts nothing but the name. It replays every move from the
seed and refuses an illegal one. It reads the result off the final position,
or accepts a resignation. It replays the computer at every one of its moves
and refuses any that differ. It holds clock claims against its own clock:

| Code | When |
| --- | --- |
| `clock` | a player's clock, or the game's, is said to have run out before that much time had passed on the server |
| `over_time` | a timed game ended on the board a minute or more after its time should have ended it |

It computes the score itself. The database then refuses a submission that:

| Code | When |
| --- | --- |
| `not_yours` | comes from a browser other than the one that started the game |
| `same_device` | is a network game's second side, sent from the host's own browser |
| `too_fast` | finishes sooner than a second per own move, or ten seconds in all |
| `overlap` | was played at the same time as another game under the same name |
| `seed_used` | repeats a seed and level already on the board under that name |
| `mismatch` | is a network game's second side, with different moves from the first |
| `same_name` | puts both sides of one network game under one name |

Undos are counted on the server as they happen, from browsers that are
online, and a submission is charged the higher of that count and its own.

None of this stops a person using a chess engine in another tab, and an undo
made offline and then hidden cannot be counted. It is meant to stop scripted
and replayed games, not to prove who played the moves.

## Network games

Per `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`. PeerJS loads from
cdnjs only when somebody hosts or joins, and is never cached. The host holds the game and sends it in full 20 times a second;
the guest sends moves, resignations and undo requests. A guest that reloads
or drops rejoins with the same code, and leaving on purpose retires it. Four
players work the same way with up to three guests, each sent its own
snapshot; every guest's connection carries a client id kept in its browser,
which is how it gets its seat back. The protocol is version 2: a guest on an
older build is told to reload.

**Direct first, relay second.** A guest first tries for 15 seconds with STUN
only, which works on the same wifi or a hotspot. If that cannot reach the
host, it fetches TURN credentials from `/api/turn` and tries once more, for
20 seconds, with Cloudflare's relay added. The screen says "Trying another
route." meanwhile, and never shows the failure in between. After 5 seconds of
a slow direct attempt the credentials are fetched ahead. A code that needed
the relay is remembered for the tab (sessionStorage), so a reconnect goes
straight to it. If the credentials cannot be had (403, 429, 503, offline),
the guest shows the same "could not reach" message as without the relay. A
wrong code or a broker error never touches the relay. This holds for two and
four player games alike: every guest does it, each on its own. The host is
unchanged and stays STUN only; a relayed guest shows "via relay" once
connected.

The relay carries DTLS encrypted packets: Cloudflare sees both IP addresses
and how much passes, never the moves. Credentials live only in memory, never
in storage. No TURN URL is in the site's files; `scripts/check-turn.mjs`
fails if one appears.

To test the relay on purpose, open the console on the guest and run
`(await import("/js/multiplayer.js")).join("CODE", { forceRelay: true })`,
then check the selected pair in `chrome://webrtc-internals` or
`about:webrtc`: it should have a `relay` candidate.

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
- Shared `js/chat-core.js` is the same file in every uwu game.
- Test: `node scripts/test-chat.mjs`.

## Offline and updates

Everything the page loads is precached, the computer's worker and the Jua
font included, so the site opens and plays with no connection. Only the
leaderboard and network games need the network. Nothing under `/api/` is
ever cached.

A new service worker installs and waits. The update bar offers Reload or Not
now, and nothing reloads until the reader asks. Bump `VERSION` in `sw.js` on
every change to anything in this directory.

## API

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/game/start` | `client_key, mode, seed?, variant?, difficulty?, side?, time?` | `game_id, seed, first_side, server_seed, created_at` |
| `POST /api/game/undo` | `game_id, client_key, side` | `undos` |
| `POST /api/game/finish` | `game_id, client_key, moves, end?` | `elapsed_ms, server_seed` |
| `POST /api/game/submit` | `game_id, client_key, name, side, moves, end?, undos?` | `name, score, outcome, time_bonus, elapsed_ms, rank, best_score, total, games, total_rank` |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `POST /api/turn` | `{}` | `iceServers, ttl`: Cloudflare TURN credentials for 4 hours |
| `GET /api/leaderboard` | `?board=best` or `?board=total` | `board, entries`, cached 30 s |

`side` is `w` or `b`. With no `seed`, start picks one in `variant` (`960` or
`STD`). `time` is `{ mode: "each" | "total", ms }`, 1 to 180 minutes. `end`
is how a game ended off the board: `{ by: "resign" | "flag", side }` or
`{ by: "timeup" }`. Errors are `{ error, message? }` with a matching status.
Start and finish are limited to 60 an address per 10 minutes, and submit to
30. Submit replays the whole game, so `vercel.json` gives it up to 300
seconds, although a long Master game takes well under a minute.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
| --- | --- |
| `SUPABASE_URL` | The shared uwuapps project. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID. Without it, network games stay STUN only. |
| `CF_TURN_API_TOKEN` | That key's API token. Server side only, never sent to a browser. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to use `/api/turn`, comma separated. |
| `TURN_DISABLED` | Optional. Any value switches the relay off, after a redeploy. |
