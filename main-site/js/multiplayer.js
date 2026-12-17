// Network games: one device hosts and the others join with a six character
// code, over net.js. The host is authoritative, per STUN-p2p-spec.md: a guest
// sends what it wants to do, the host applies it and sends the whole game
// back, 20 times a second and on every change. A guest shows nothing as done
// until a snapshot says so.
//
// Two players: the host and one guest, and the game starts as soon as the
// guest says hello. Four players: up to three guests take seats in a lobby,
// the host starts when ready, and the computer plays any seat left empty.
// Every guest sends a client id with its connection, kept in its browser, so
// one that reloads or drops comes back to the same seat.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "move", text, ply }       guest to host, one move
//   { type: "resign", ply }           guest to host
//   { type: "takeback", ply }         guest to host, asking to undo (two players)
//   { type: "takeback-cancel" }       guest to host, withdrawing that
//   { type: "takeback-answer", yes }  guest to host, on the host's request
//   { type: "ping" }                  guest to host, the guest's heartbeat
//   { type: "chat", text }            guest to host, a chat message; the host
//                                     cleans, rate limits and relays it
//   { type: "chat", from, name, text, mine }  host to guests, a relayed one
//   { type: "chatSlow" }              host to the one sender, over the limit
//   { type: "kicked" }                host to a guest it removed
//   { type: "lobby", seats, you, teams }  host to guest, four players, before
//                                     the game: "host", "guest" or "open" per
//                                     colour, and which is theirs
//   { type: "state4", ... }           host to guest, a four-player game; see
//                                     game4.js snapshot()
//
// `ply` is the number of moves the guest saw when it acted. A message about
// a game that has moved on since is ignored, and the next snapshot heals it.
//
// Joining follows CFTURN-p2p-spec.md: a direct, STUN only attempt first, and
// if that reports unreachable, one more attempt through the Cloudflare relay.
// The guest stays "connecting" across the switch. A relay that cannot be had
// (switched off, rate limited, offline) ends in the same unreachable message
// as the STUN only build. Only guests use the relay, in two and four player
// games alike; the host is unchanged.

import {
  Host,
  Guest,
  generateCode,
  isValidCode,
  normaliseCode,
  getRelayIceServers,
  isRelayed,
  CODE_LENGTH,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
  SEAT_KEY,
  packSeat,
  unpackSeat,
} from "./net.js";
import * as game from "./game.js";
import * as four from "./game4.js";
import { validEnd } from "./record.js";
import { validTime, validWireClock } from "./clock.js";
import { validEntry, parseEvent, MAX_ENTRIES, COLOUR_NAMES } from "./chess4.js";
import { newSeed } from "./seed.js";
import { qrToSvg } from "./qr.js";
import { copyText, escapeHtml, hydrateIcons, store } from "./ui.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { clientKey as apiClientKey } from "./api.js";
import { getSettings } from "./settings.js";
import { getPlayerId } from "./player-id.js";
import { ONLINE_KEY, packOnline, unpackOnline } from "./resume.js";
import { makeHostRelay, readChat, initChat, showChat, showSlow, chatSystem, chatActive, resetChat, chatHasContent, forgetChatPerson } from "./chat.js";

const HOST_CODE_KEY = "uwuchess.hostCode";
const LAST_CODE_KEY = "uwuchess.lastCode";
const CLIENT_KEY = "uwuchess.client";
const MATCH_SIZE_KEY = "uwuchess.matchSize";
// sessionStorage: the hidden ids of guests this host removed (a JSON array,
// at most 50), so a reload that hosts the same code keeps them out.
const BANNED_PIDS_KEY = "uwuchess.bannedPids";
// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const RELAY_KEY = "uwuchess.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
const SNAPSHOT_MS = 50;
// Silence checks and the guest's bar need nothing like the snapshot rate.
const TICK_MS = 250;
const PING_MS = 1000;
const HOST_SILENCE_MS = 8000;
// Time, not missed snapshots: at 20 a second a few missed ones is an
// ordinary wifi stall, and a background host tab only ticks once a second.
const GUEST_STALE_MS = 2000;
// Guest: how long to keep rejoining a host that went away mid-game, the wait
// before each try (the last repeats), and how long a silent host is believed.
const REJOIN_MS = 120000;
const REJOIN_DELAYS_MS = [1500, 3000, 5000];
const HOST_STALE_MS = 6000;
const HOST_LEFT_TEXT = "The host left the game.";
const MOVE_TEXT = /^(?:[a-h][1-8][a-h][1-8][qrbn]?|O-O|O-O-O)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT = /^[0-9a-f]{32}$/;

// Online matches: a host with nobody (or too few) after this long gives up or
// starts; a guest retries a host that has not registered yet for this long.
const MATCH_HOST_WAIT_MS = 30000;
const MATCH_JOIN_RETRY_MS = 20000;
const MATCH_RETRY_EVERY_MS = 2000;
// The four-player game looks for as many people as it can: a size for a
// while, then one fewer. Anyone still missing is played by the computer.
const FOUR_STEPS = [
  { size: 4, ms: 40000 },
  { size: 3, ms: 20000 },
  { size: 2, ms: 20000 },
];
const FOUR_SOLO_NOTE = "No players found: playing with 3 computer players.";
const FOUR_SOLO_DELAY_MS = 1800;

const $ = (id) => document.getElementById(id);

let role = null; // "host" | "guest" | null
let host = null;
let guest = null;
let code = "";
// host: the next game. seed is a pasted one, or null for the server to
// pick; side is "w", "b" or null for the seed's (two players), or a colour
// 0 to 3 or null (four); time a limit or null; players 2 or 4.
let plan = null;
let netGame = 0;
let startingGame = false;
let retriedTaken = false;
let lastState = 0;
let reconnects = 0;
let wakeLock = null;
// guest: while the host is gone mid-game, the time to stop trying, the next
// delay and its timer (rejoinUntil is 0 when not rejoining); when this link
// came up; and whether the host said the game is full (no more automatic tries).
let rejoinUntil = 0;
let rejoinStep = 0;
let rejoinTimer = null;
let connectedSince = 0;
let seatFull = false;
// guest: which attempt is running, and the relay bookkeeping around it.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let fetchingRelay = false;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;
// host, by peer id: when it was last heard from, and its client id.
const lastHeard = new Map();
const clients = new Map();
const pids = new Map(); // peer id -> hidden player id, host only, never sent on
// host, four players: per colour, "host", "open", "cpu", or { client }.
let seats = null;
// guest, four players: the last lobby, while waiting for the game.
let lobby = null;

// online match: the search under way, and the match once found:
// { role, size, joinUntil }. Both null outside one.
let search = null;
let searchStart = 0;
let searchOptions = null;
let match = null;
let matchTimer = null;
let matchKind = "2"; // "2" (ranked two-player) or "4p" (four-player, steps down)
let stepTimer = null;
let stepSize = 2;
// Reopening an online match after a reload: a host whose code the broker has
// not let go of yet tries the same code again for a while.
let resuming = null; // { tries }
const REOPEN_TRIES = 10;
const REOPEN_EVERY_MS = 2000;

// host: the chat relay for this session, and who was removed from it.
const relay = makeHostRelay();

const fourUp = () => plan?.players === 4;
const netGameOn = () => game.current()?.mode === "network" || four.current()?.mode === "network";

/* ---- the adapter game.js and game4.js call ---- */

const adapter = {
  connected() {
    if (role === "host") return Boolean(host && host.links.size > 0);
    if (role === "guest") return guest?.status === "connected" && Date.now() - lastState < GUEST_STALE_MS * 3;
    return false;
  },
  seatConnected(colour) {
    return Boolean(peerOf(colour));
  },
  changed() {
    if (role === "host") broadcast();
    renderBar();
  },
  host(next) {
    startHosting(next);
  },
  sendMove(text) {
    guest?.send({ type: "move", text, ply: (four.current() ?? game.current())?.moves.length ?? 0 });
  },
  resign() {
    guest?.send({ type: "resign", ply: (four.current() ?? game.current())?.moves.length ?? 0 });
  },
  requestTakeback() {
    const g = game.current();
    if (!g) return;
    if (role === "host") {
      game.setTakeback({ by: game.state().mySide });
      broadcast();
    } else {
      guest?.send({ type: "takeback", ply: g.moves.length });
    }
  },
  answerTakeback(yes) {
    const g = game.current();
    const pending = g?.takeback;
    if (!pending) return;
    const mine = pending.by === game.state().mySide;
    if (role === "host") {
      if (!mine && yes) game.takeBack(game.undoPlies(pending.by), pending.by);
      else game.setTakeback(null);
      broadcast();
    } else {
      guest?.send(mine ? { type: "takeback-cancel" } : { type: "takeback-answer", yes: Boolean(yes) });
    }
  },
  leave() {
    if (role === "host") stopHosting();
    else leaveGuest();
  },
  nextGame() {
    if (role !== "host" || !plan) return;
    // A fresh seed for every game after the first, picked by the server.
    plan.seed = null;
    startNetworkGame();
  },
};

/* ---- hosting ---- */

function readStored(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

function joinLink(c) {
  return `${location.origin}/?join=${c}`;
}

function randomColour() {
  return crypto.getRandomValues(new Uint8Array(1))[0] % 4;
}

async function startHosting(next, { fixedCode = null, online = null, resumed = false } = {}) {
  cancelSearch();
  if (!online && !resumed) {
    // An ordinary party: no match to reopen after a reload.
    resuming = null;
    clearOnline();
    session.remove(SEAT_KEY);
  }
  closeAll();
  clearTimeout(matchTimer);
  match = online;
  role = "host";
  plan = { ...next };
  netGame = 0;
  lastHeard.clear();
  clients.clear();
  pids.clear();
  // The same code again after a reload keeps its removed guests out; a
  // brand-new game starts with none saved.
  if (resumed) relay.restorePids(readBannedPids());
  else session.remove(BANNED_PIDS_KEY);
  if (fixedCode) {
    // An online match's code is for this match only; the stored one stays.
    code = fixedCode;
  } else {
    code = readStored(HOST_CODE_KEY) ?? generateCode();
    store.set(HOST_CODE_KEY, code);
  }
  $("netTitle").textContent = match ? "Online match" : "Network game";
  $("reopenNote").classList.toggle("hidden", !resumed);
  if (resumed) $("reopenNote").textContent = `Reopened your game: players can rejoin with code ${code}.`;
  $("matchAgainBtn").classList.add("hidden");
  if (!match) $("matchView").classList.add("hidden");

  if (fourUp()) {
    // The host keeps its colour across a fresh code; guests join again.
    const mine = plan.side ?? plan.hostColour ?? randomColour();
    plan.hostColour = mine;
    seats = [0, 1, 2, 3].map((c) => (c === mine ? "host" : "open"));
  } else {
    seats = null;
  }

  game.showPanel("net");
  $("hostView").classList.toggle("hidden", Boolean(match));
  $("hostCode").textContent = code;
  $("hostQr").innerHTML = qrToSvg(joinLink(code));
  $("copyLinkLabel").textContent = "Copy link";
  $("newCodeBtn").classList.toggle("hidden", Boolean(match));
  $("netRetryBtn").classList.add("hidden");
  renderLobby();
  setNetStatus(navigator.onLine === false ? "Network games need a connection to pair." : "Setting up the code.");

  const seat = resumed && !fourUp() ? unpackSeat(session.get(SEAT_KEY), code) : null;
  const mine = new Host({ maxGuests: fourUp() ? 3 : 1, ...seat });
  host = mine;
  mine.refuse = (peer, client, pid) => relay.isBanned(peer, client, pid);
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && resuming && !match) {
      // The old registration may linger a few seconds after a reload.
      if (resuming.tries++ < REOPEN_TRIES) {
        setNetStatus("Reopening your online match.");
        setTimeout(() => host === mine && resuming && startHosting(plan, { fixedCode: code, resumed: true }), REOPEN_EVERY_MS);
      } else {
        resuming = null;
        clearOnline();
        setNetStatus(detail.message, true);
      }
      return;
    }
    if (detail.status === "waiting" || detail.status === "connected") resuming = null;
    if (detail.taken && !retriedTaken && !match) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    onHostStatus(detail);
  });
  mine.addEventListener("join", ({ detail }) => {
    if (host !== mine) return;
    const client = detail.metadata?.client;
    clients.set(detail.id, typeof client === "string" && CLIENT.test(client) ? client : detail.id);
    // From the hello, checked by the Host before it let the guest in.
    if (detail.pid) pids.set(detail.id, detail.pid);
    lastHeard.set(detail.id, Date.now());
  });
  mine.addEventListener("message", ({ detail }) => {
    if (host === mine) onHostMessage(detail.message, detail.from);
  });
  mine.addEventListener("leave", ({ detail }) => {
    if (host !== mine) return;
    lastHeard.delete(detail.id);
    clients.delete(detail.id);
    pids.delete(detail.id);
    renderLobby();
    if (fourUp() && !netGameOn()) broadcast();
    four.refresh();
    game.refresh();
    renderBar();
  });

  try {
    await mine.start(code);
  } catch {
    if (host !== mine) return;
    host = null;
    if (match) return matchFailed("Could not load pairing. Check your connection.");
    setNetStatus("Could not load pairing. Check your connection.", true);
  }
  if (match && host === mine) matchTimer = setTimeout(onMatchHostTimeout, MATCH_HOST_WAIT_MS);
}

function onHostStatus({ status, message }) {
  if (status === "error" && match && !netGameOn()) {
    matchFailed(message);
    return;
  }
  if (status === "error") {
    // With a game under way the board stays; the bar says what happened.
    if (netGameOn()) renderBar(message);
    else setNetStatus(message, true);
    return;
  }
  if (status === "waiting" && !netGameOn()) {
    setNetStatus(fourUp() ? "Waiting for players to join. Start whenever you like." : "Waiting for the other device to join.");
  }
  if (status === "connected") acquireWakeLock();
  if (status === "connected" && fourUp() && !netGameOn()) setNetStatus("Start when everybody is in. The computer plays any empty seat.");
  renderBar();
  game.refresh();
  four.refresh();
}

function restartWithFreshCode() {
  store.remove(HOST_CODE_KEY);
  startHosting(plan);
}

function stopHosting() {
  session.remove(SEAT_KEY);
  clearTimeout(matchTimer);
  resuming = null;
  clearOnline();
  relay.reset();
  session.remove(BANNED_PIDS_KEY);
  resetChat();
  host?.farewell({ type: "bye" });
  host?.close();
  host = null;
  role = null;
  seats = null;
  releaseWakeLock();
}

/* ---- online matches ---- */

// Humans seated, the host included (four players).
const seated = () => seats?.filter((s) => s === "host" || typeof s === "object").length ?? 0;

// Four players: the match starts once everybody it was made for is in.
function maybeStartMatch() {
  if (match?.role === "host" && fourUp() && !netGameOn() && seated() >= match.size) {
    clearTimeout(matchTimer);
    startNetworkGame();
  }
}

function onMatchHostTimeout() {
  if (!match || role !== "host" || netGameOn() || startingGame) return;
  if (fourUp() ? seated() >= 2 : host?.links.size > 0) {
    startNetworkGame();
    return;
  }
  stopHosting();
  matchFailed("Nobody joined in time.");
}

function matchFailed(text) {
  clearTimeout(matchTimer);
  clearOnline();
  match = null;
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.remove("hidden");
  setNetStatus(text, true);
}

function endMatch() {
  clearTimeout(matchTimer);
  clearOnline();
  match = null;
  $("matchView").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  $("netTitle").textContent = "Network game";
}

function clearOnline() {
  session.remove(ONLINE_KEY);
}

function readBannedPids() {
  try {
    const list = JSON.parse(session.get(BANNED_PIDS_KEY) ?? "[]");
    return Array.isArray(list) ? list.slice(0, 50) : [];
  } catch {
    return [];
  }
}

// After a reload: the match from this tab comes back as an ordinary party.
// The host hosts the same code again (its stored personal code is left
// alone); a guest joins it with the match's own retries. No new search.
function resumeOnline() {
  const rec = unpackOnline(session.get(ONLINE_KEY));
  if (!rec) {
    clearOnline();
    return;
  }
  if (rec.role === "host") {
    resuming = { tries: 0 };
    startHosting(rec.plan, { fixedCode: rec.code, resumed: true });
    return;
  }
  match = { role: "guest", size: rec.size, joinUntil: Date.now() + MATCH_JOIN_RETRY_MS };
  $("netTitle").textContent = "Online match";
  join(rec.code);
}

// So a reload hosts this code again, like a reopened online match.
function keepPartyForReload() {
  const rec = unpackOnline(session.get(ONLINE_KEY));
  const base = rec?.role === "host" && rec.code === code ? rec : { role: "host", code, size: 2, plan };
  session.set(ONLINE_KEY, packOnline(base));
  const seat = packSeat(code, host?.seatPid, host?.seatLocked);
  if (seat) session.set(SEAT_KEY, seat);
}

function cancelSearch() {
  clearTimeout(stepTimer);
  stepTimer = null;
  if (!search) return;
  search.cancel();
  search = null;
}

function describeSettings(settings) {
  return Object.entries(settings ?? {})
    .map(([k, v]) => `${k.charAt(0).toUpperCase()}${k.slice(1)}: ${typeof v === "boolean" ? (v ? "yes" : "no") : v}`)
    .join(" · ");
}

function renderSearchHead(searching = 0) {
  if (!search) return;
  $("matchHead").textContent = `Searching for players… ${formatWait(Date.now() - searchStart)}`;
  if (searching === null) return;
  if (matchKind === "4p") {
    const more = stepSize - 1;
    setNetStatus(`Looking for ${more} more ${more === 1 ? "player" : "players"}…`);
  } else {
    setNetStatus(searching > 0 ? `${searching} other ${searching === 1 ? "player is" : "players are"} searching.` : "Nobody else is searching yet.");
  }
}

function startSearch() {
  if (search || stepTimer) return;
  const four4 = matchKind === "4p";
  const options = game.matchOptions(four4 ? 4 : 2);
  if (!options) return;
  if (role === "host") stopHosting();
  else if (role === "guest") leaveGuest();
  closeAll();
  endMatch();
  searchOptions = options;
  searchStart = Date.now();

  game.showPanel("net");
  $("netTitle").textContent = "Online match";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("seatList").classList.add("hidden");
  $("netStartBtn").classList.add("hidden");
  $("matchPlayers").innerHTML = "";
  $("matchOptions").textContent = `${four4 ? "Four-player game" : "2 players"}. ${describeSettings(options.settings)}`;
  $("matchView").classList.remove("hidden");
  setNetStatus(navigator.onLine === false ? "Online matches need a connection." : "Looking for other players.");
  searchStep(options, four4 ? 0 : -1);
}

// One ticket at a size. A four-player search moves on to the next step (the
// previous ticket cancelled first) when the step's time is up; after the last
// one it plays the computer. A two-player search has no steps (step -1).
function searchStep(options, step) {
  const four4 = step >= 0;
  stepSize = four4 ? FOUR_STEPS[step].size : 2;
  const mine = new MatchSearch({
    clientKey: apiClientKey(),
    size: stepSize,
    code: generateCode(),
    name: getSettings().name ?? "",
    settings: options.settings,
    variant: four4 ? "4p" : null,
  });
  search = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    renderSearchHead(detail.searching);
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    clearTimeout(stepTimer);
    stepTimer = null;
    search = null;
    onMatched(detail, options);
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    clearTimeout(stepTimer);
    stepTimer = null;
    search = null;
    $("matchHead").textContent = "";
    matchFailed(detail.message);
  });
  renderSearchHead(four4 ? 0 : null);
  if (four4) {
    stepTimer = setTimeout(() => {
      stepTimer = null;
      if (search !== mine) return;
      mine.cancel();
      search = null;
      if (step + 1 < FOUR_STEPS.length) searchStep(options, step + 1);
      else playFourSolo(options);
    }, FOUR_STEPS[step].ms);
  }
  mine.start();
}

// Nobody found: this player and three computer seats, on this device.
function playFourSolo(options) {
  $("matchHead").textContent = "";
  setNetStatus(FOUR_SOLO_NOTE);
  stepTimer = setTimeout(() => {
    stepTimer = null;
    endMatch();
    four.launch({
      mode: "computer",
      teams: Boolean(options.plan.teams),
      level: options.plan.level,
      colourChoice: options.plan.side,
      time: options.plan.time,
    });
  }, FOUR_SOLO_DELAY_MS);
}

function onMatched(detail, options) {
  const names = detail.players.length ? detail.players : [{ name: "", host: true }];
  $("matchHead").textContent = "Match found";
  $("matchPlayers").innerHTML = names
    .map((p) => `<li>${escapeHtml(p.name || "Player")}${p.host ? "<small>host</small>" : ""}</li>`)
    .join("");
  const shown = detail.role === "host" ? options.settings : detail.settings;
  $("matchOptions").textContent = `${matchKind === "4p" ? "Four-player game" : `${detail.size} players`}. ${describeSettings(shown)}`;
  $("matchView").classList.remove("hidden");

  const online = { role: detail.role, size: detail.size };
  session.set(ONLINE_KEY, packOnline({ role: detail.role, code: detail.code, size: detail.size, plan: options.plan }));
  if (detail.role === "host") {
    startHosting(options.plan, { fixedCode: detail.code, online });
    setNetStatus("Match found. Waiting for the others to join.");
  } else {
    match = online;
    match.joinUntil = Date.now() + MATCH_JOIN_RETRY_MS;
    $("netTitle").textContent = "Online match";
    join(detail.code);
  }
}

/* ---- seats, four players ---- */

function seatOf(client) {
  return seats ? seats.findIndex((s) => typeof s === "object" && s.client === client) : -1;
}

// The peer sitting at `colour`, if it is connected.
function peerOf(colour) {
  const seat = seats?.[colour];
  if (!seat || typeof seat !== "object" || !host) return null;
  for (const id of host.links.keys()) if (clients.get(id) === seat.client) return id;
  return null;
}

function lobbyFor(colour) {
  return {
    type: "lobby",
    v: 1,
    teams: Boolean(plan.teams),
    seats: seats.map((s) => (s === "host" ? "host" : typeof s === "object" ? "guest" : "open")),
    you: colour,
  };
}

// The seats on the net panel, for the host and for a guest in the lobby.
function renderLobby() {
  const list = $("seatList");
  const view = role === "host" && seats ? lobbyFor(-1) : role === "guest" ? lobby : null;
  const show = Boolean(view) && !netGameOn();
  list.classList.toggle("hidden", !show);
  $("netStartBtn").classList.toggle("hidden", !(show && role === "host"));
  if (!show) return;
  const you = role === "host" ? seats.indexOf("host") : view.you;
  list.innerHTML = view.seats
    .map((kind, c) => {
      let text;
      if (c === you) text = "You";
      else if (kind === "host") text = "The host";
      else if (kind === "guest") text = role === "host" && !peerOf(c) ? "A player, reconnecting" : "A player";
      else text = "Empty: the computer plays";
      const partner = view.teams && you >= 0 && c === (you ^ 2) ? ", your partner" : "";
      return `<li class="seat4" data-colour="${c}"${kind === "open" ? ' data-out="true"' : ""}><span class="seat-dot" aria-hidden="true"></span><span class="seat-text"><b>${COLOUR_NAMES[c]}</b><small>${text}${partner}</small></span>${role === "host" && kind === "guest" && peerOf(c) ? `<button class="btn btn-quiet chat-mini" type="button" data-kick="c${c}" aria-label="Remove ${COLOUR_NAMES[c]}">Remove</button>` : ""}</li>`;
    })
    .join("");
  if (role === "host") {
    const people = seats.filter((s) => s !== "open").length;
    $("netStartLabel").textContent = people === 4 ? "Start game" : `Start with ${people} ${people === 1 ? "player" : "players"}`;
  }
}

// The game starts once the guest has said hello (two players), or when the
// host says so (four), so its clock and the server's start from when
// everybody is there.
async function startNetworkGame() {
  if (startingGame) return;
  if (fourUp()) {
    startFour();
    return;
  }
  startingGame = true;
  try {
    const g = await game.launch({
      mode: "network",
      role: "host",
      seed: plan.seed,
      variant: plan.variant,
      sideChoice: plan.side,
      time: plan.time,
    });
    if (g) {
      g.netGame = ++netGame;
      host?.lockSeat();
    }
  } finally {
    startingGame = false;
  }
  broadcast();
}

function startFour() {
  // Empty seats go to the computer, and stay with it for the session.
  seats = seats.map((s) => (s === "open" ? "cpu" : s));
  four.start({
    mode: "network",
    role: "host",
    teams: Boolean(plan.teams),
    level: plan.level,
    seed: newSeed("STD").text,
    me: seats.indexOf("host"),
    seats: seats.map((s) => (s === "host" ? "you" : s === "cpu" ? "cpu" : "remote")),
    time: plan.time,
    netGame: ++netGame,
  });
  renderLobby();
  broadcast();
}

function broadcast() {
  if (role !== "host" || !host) return;
  if (fourUp()) {
    const g = four.current();
    const live = g && g.mode === "network" && g.netGame;
    for (const id of host.links.keys()) {
      const colour = seatOf(clients.get(id));
      if (colour < 0) continue;
      host.send(live ? four.snapshot(colour) : lobbyFor(colour), id);
    }
    return;
  }
  const g = game.current();
  if (!g || g.mode !== "network" || !g.netGame) return;
  host.send(game.snapshot());
}

function onHostMessage(message, from) {
  lastHeard.set(from, Date.now());
  if (message.type === "hello" && message.v !== PROTOCOL_VERSION) {
    host.send({ type: "old", v: PROTOCOL_VERSION }, from);
    return;
  }
  if (message.type === "chat") {
    hostChat(from, message.text);
    return;
  }
  if (fourUp()) onHostMessage4(message, from);
  else onHostMessage2(message, from);
}

function onHostMessage2(message, from) {
  const g = game.current();
  const guestSide = g && g.mode === "network" ? g.firstSide ^ 1 : 1;
  const live = g && g.mode === "network" && !game.isOver();
  const ply = Number.isInteger(message.ply) ? message.ply : -1;

  switch (message.type) {
    case "hello":
      if (!g || g.mode !== "network") startNetworkGame();
      else if (g.netGame) host.send(game.snapshot(), from);
      renderBar();
      return;
    case "move":
      if (!live || typeof message.text !== "string" || !MOVE_TEXT.test(message.text)) break;
      if (ply !== g.moves.length || game.state().rec.pos.turn !== guestSide) break;
      if (g.takeback) game.setTakeback(null);
      game.playMove(message.text, { from: "network" });
      return;
    case "resign":
      if (live && ply === g.moves.length) game.resign(guestSide);
      break;
    case "takeback":
      if (g && !g.takeback && ply === g.moves.length && game.undoPlies(guestSide) > 0) game.setTakeback({ by: guestSide });
      break;
    case "takeback-cancel":
      if (g?.takeback?.by === guestSide) game.setTakeback(null);
      break;
    case "takeback-answer":
      if (g?.takeback?.by === (guestSide ^ 1)) {
        if (message.yes === true) game.takeBack(game.undoPlies(guestSide ^ 1), guestSide ^ 1);
        else game.setTakeback(null);
      }
      break;
    case "bye":
      // Leaving on purpose: this code is spent, and the game with it.
      store.remove(HOST_CODE_KEY);
      game.endGame();
      endMatch();
      resetChat();
      startHosting({ ...plan, seed: null });
      setNetStatus("Your opponent left. Share the new code to play again.");
      return;
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
  broadcast();
}

function onHostMessage4(message, from) {
  const client = clients.get(from);
  const colour = seatOf(client);
  const g = four.current();
  const started = Boolean(g && g.mode === "network" && g.netGame);
  const ply = Number.isInteger(message.ply) ? message.ply : -1;

  switch (message.type) {
    case "hello":
      if (colour < 0) {
        // A newcomer: the next open seat after the host's, in turn order.
        const mine = seats.indexOf("host");
        const open = started ? -1 : [1, 2, 3].map((i) => (mine + i) % 4).find((c) => seats[c] === "open") ?? -1;
        if (open < 0) {
          host.send({ type: "full", started }, from);
          return;
        }
        seats[open] = { client };
      }
      renderLobby();
      broadcast();
      renderBar();
      four.refresh();
      maybeStartMatch();
      return;
    case "move":
      if (!started || colour < 0 || typeof message.text !== "string" || !validEntry(message.text) || parseEvent(message.text)) break;
      four.playRemote(colour, message.text, ply);
      return;
    case "resign":
      if (started && colour >= 0) four.resignAs(colour, ply);
      return;
    case "bye":
      // Leaving on purpose. Before the game the seat opens again; during it,
      // the computer takes over, so the others can play on.
      if (colour < 0) return;
      if (started) {
        seats[colour] = "cpu";
        four.seatToComputer(colour);
      } else {
        seats[colour] = "open";
        renderLobby();
        broadcast();
      }
      return;
    default:
      return;
  }
}

/* ---- chat ---- */

// Who a sender is, from the host's own records, never from the message.
function chatSender(id) {
  if (id === "host") {
    const mine = fourUp() ? seats?.indexOf("host") ?? -1 : -1;
    return { key: "host", name: mine >= 0 ? COLOUR_NAMES[mine] : getSettings().name || "Host" };
  }
  if (fourUp()) {
    const colour = seatOf(clients.get(id));
    return colour < 0 ? null : { key: `c${colour}`, name: COLOUR_NAMES[colour] };
  }
  return { key: "guest", name: "Guest" };
}

// The host's rule for every message, its own included. The host relays even
// with its own chat switched off.
function hostChat(id, raw) {
  if (role !== "host" || !host) return;
  const who = chatSender(id);
  if (!who) return;
  const verdict = relay.accept(id, raw);
  if (verdict.action === "drop") return;
  if (verdict.action === "slow") {
    if (id === "host") showSlow();
    else host.send({ type: "chatSlow" }, id);
    return;
  }
  for (const peer of host.links.keys()) {
    if (fourUp() && seatOf(clients.get(peer)) < 0) continue;
    host.send({ type: "chat", from: who.key, name: who.name, text: verdict.text, mine: peer === id }, peer);
  }
  showChat({ from: who.key, name: who.name, text: verdict.text, mine: id === "host" });
}

function chatRoster() {
  if (role !== "host" || !host) return [];
  if (fourUp()) {
    return [0, 1, 2, 3].filter((c) => typeof seats?.[c] === "object").map((c) => ({ id: `c${c}`, name: COLOUR_NAMES[c], kick: true }));
  }
  return host.links.size ? [{ id: "guest", name: "Guest", kick: true }] : [];
}

// Host only: remove a guest and refuse it, by peer id and client id, for the
// rest of the session.
function kickGuest(key) {
  if (role !== "host" || !host) return;
  const colour = fourUp() ? Number(String(key).slice(1)) : -1;
  const peer = fourUp() ? peerOf(colour) : [...host.links.keys()][0];
  if (!peer) return;
  const name = fourUp() ? COLOUR_NAMES[colour] : "Guest";
  relay.ban(peer, clients.get(peer), pids.get(peer));
  session.set(BANNED_PIDS_KEY, JSON.stringify(relay.pids()));
  pids.delete(peer);
  host.kick(peer);
  relay.forget(peer);
  lastHeard.delete(peer);
  forgetChatPerson(key);
  if (fourUp()) {
    const g = four.current();
    if (g && g.mode === "network" && g.netGame) {
      seats[colour] = "cpu";
      four.seatToComputer(colour);
    } else {
      seats[colour] = "open";
    }
    clients.delete(peer);
    chatSystem(`${name} was removed`);
    renderLobby();
    broadcast();
    four.refresh();
    game.refresh();
    renderBar();
    return;
  }
  // Two players: the game ends, as when a guest leaves.
  clients.delete(peer);
  store.remove(HOST_CODE_KEY);
  game.endGame();
  endMatch();
  resetChat();
  startHosting({ ...plan, seed: null });
  setNetStatus("You removed your opponent. Share the new code to play again.");
}

// Guest: the host removed this device.
function onKicked(text = "The host removed you from the game.") {
  if (role !== "guest") return;
  stopRejoin();
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  fetchingRelay = false;
  const old = guest;
  guest = null;
  old?.close();
  role = null;
  lobby = null;
  store.remove(LAST_CODE_KEY);
  session.remove(RELAY_KEY);
  endMatch();
  releaseWakeLock();
  resetChat();
  game.endGame();
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  renderLobby();
  renderBar();
  setNetStatus(text, true);
}

/* ---- joining ---- */

// This browser's id, so a host can give it back its seat.
function clientId() {
  let id = store.get(CLIENT_KEY);
  if (!CLIENT.test(id ?? "")) {
    id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    store.set(CLIENT_KEY, id);
  }
  return id;
}

const session = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

// `forceRelay` skips the direct attempt, for testing from the console.
export async function join(input, { forceRelay = false, rejoin = false } = {}) {
  cancelSearch();
  if (!rejoin) {
    stopRejoin();
    seatFull = false;
  }
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    setNetStatus(`A code is ${CODE_LENGTH} characters.`, true);
    const field = $("joinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    return;
  }
  if (role !== "guest" || code !== c) {
    reconnects = 0;
    lobby = null;
  }
  closeAll();
  role = "guest";
  code = c;
  lastState = 0;

  if (!match) {
    $("matchView").classList.add("hidden");
    $("netTitle").textContent = "Network game";
  }
  $("matchAgainBtn").classList.add("hidden");
  if (!netGameOn()) {
    game.showPanel("net");
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    renderLobby();
  }
  $("netRetryBtn").classList.add("hidden");
  setNetStatus(navigator.onLine === false ? "Network games need a connection to pair." : `Connecting to ${c}.`);

  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || session.get(RELAY_KEY) === c;
  await attempt(relayFirst ? "relay" : "direct");
}

async function attempt(next) {
  const id = ++attemptId;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    fetchingRelay = true;
    if (!netGameOn()) setNetStatus("Trying another route.");
    renderBar();
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    fetchingRelay = false;
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      onGuestStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  const mine = new Guest();
  guest = mine;
  if (match?.role === "guest" && !netGameOn()) setNetStatus("Match found. Joining the host.");
  mine.addEventListener("status", ({ detail }) => {
    if (guest === mine) onGuestStatus({ ...detail, relay: mode === "relay" });
  });
  mine.addEventListener("message", ({ detail }) => {
    if (guest === mine) onGuestMessage(detail.message);
  });

  try {
    await mine.connect(code, { client: clientId() }, {
      hello: { pid: getPlayerId() },
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== mine) return;
    guest = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
    $("netRetryBtn").classList.remove("hidden");
  }
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

function onGuestStatus({ status, message, relay, type }) {
  const inGame = netGameOn();

  // A match's host may not have reached the broker yet: ask again for a while.
  if (match?.role === "guest" && !inGame) {
    if (status === "error" && type === "peer-unavailable" && Date.now() < match.joinUntil) {
      setNetStatus("Waiting for the host to be ready.");
      const wanted = code;
      setTimeout(() => match?.role === "guest" && role === "guest" && code === wanted && join(wanted), MATCH_RETRY_EVERY_MS);
      return;
    }
    if (status === "error" || status === "unreachable" || (status === "dropped" && reconnects >= 3)) {
      matchFailed(status === "unreachable" ? UNREACHABLE : message ?? "The connection dropped.");
      return;
    }
  }

  if (status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    const mine = guest;
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  if (status === "connecting" && relay && !inGame) {
    setNetStatus("Trying another route.");
  } else if (status === "connected") {
    stopRejoin();
    connectedSince = Date.now();
    reconnects = 0;
    if (relay) session.set(RELAY_KEY, code);
    else session.remove(RELAY_KEY);
    prefetch = null;
    acquireWakeLock();
    if (!inGame) setNetStatus("Connected. Waiting for the host's game.");
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    const mine = guest;
    if (relay) {
      isRelayed(mine?.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        if (!netGameOn() && !lobby) {
          setNetStatus(yes ? "Connected via relay. Waiting for the host's game." : "Connected. Waiting for the host's game.");
        }
        renderBar();
      });
    }
  } else if (seatFull) {
    return;
  } else if (status === "dropped" && inGame) {
    hostGone();
    return;
  } else if (rejoinUntil && (status === "error" || status === "unreachable")) {
    // Not back on the broker yet (peer-unavailable) or not reachable: keep trying.
    scheduleRejoin();
    return;
  } else if (status === "dropped") {
    // Probably coming back: try again quietly a few times.
    if (reconnects < 3) {
      reconnects++;
      setTimeout(() => role === "guest" && guest?.status === "dropped" && join(code), 1500);
    } else if (!inGame) {
      setNetStatus("The connection dropped.", true);
      $("netRetryBtn").classList.remove("hidden");
    }
  } else if (status === "unreachable" || status === "error") {
    const text = status === "unreachable" ? UNREACHABLE : message;
    if (inGame) {
      renderBar(text);
    } else {
      setNetStatus(text, true);
      $("netRetryBtn").classList.remove("hidden");
    }
  }
  renderBar();
  game.refresh();
  four.refresh();
}

// The host went away or stopped answering: hang up the dead link and keep
// trying the same code, for a while, while a game is on.
function hostGone() {
  if (role !== "guest" || seatFull || !netGameOn()) return;
  if (!rejoinUntil) {
    rejoinUntil = Date.now() + REJOIN_MS;
    rejoinStep = 0;
  }
  attemptId++;
  fetchingRelay = false;
  const old = guest;
  guest = null;
  old?.close();
  scheduleRejoin();
}

function scheduleRejoin() {
  clearTimeout(rejoinTimer);
  if (!rejoinUntil) return;
  if (Date.now() >= rejoinUntil) {
    giveUpRejoin();
    return;
  }
  const delay = REJOIN_DELAYS_MS[Math.min(rejoinStep++, REJOIN_DELAYS_MS.length - 1)];
  const c = code;
  rejoinTimer = setTimeout(() => {
    if (role === "guest" && code === c && rejoinUntil) join(c, { rejoin: true });
  }, delay);
  renderBar();
  game.refresh();
  four.refresh();
}

function stopRejoin() {
  rejoinUntil = 0;
  rejoinStep = 0;
  clearTimeout(rejoinTimer);
}

// Out of time: leave the board for the net panel, with its retry button.
function giveUpRejoin() {
  stopRejoin();
  attemptId++;
  const old = guest;
  guest = null;
  old?.close();
  lobby = null;
  game.endGame();
  game.showPanel("net");
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  renderLobby();
  renderBar();
  setNetStatus("Host disconnected. Could not reconnect.", true);
  $("netRetryBtn").classList.remove("hidden");
}

// The host said the game is full: this device is not the seated guest.
function onSeatFull(started) {
  seatFull = true;
  stopRejoin();
  attemptId++;
  const old = guest;
  guest = null;
  old?.close();
  setNetStatus(started ? "That game has already started." : "This game is full.", true);
  $("netRetryBtn").classList.remove("hidden");
  renderBar();
}

function validSnapshot(s) {
  return (
    s.type === "state" &&
    Number.isInteger(s.game) &&
    typeof s.seed === "string" &&
    s.seed.length <= 20 &&
    (s.firstSide === 0 || s.firstSide === 1) &&
    Array.isArray(s.moves) &&
    s.moves.length <= 600 &&
    s.moves.every((m) => typeof m === "string" && MOVE_TEXT.test(m)) &&
    validEnd(s.end) &&
    typeof s.serverSeed === "boolean" &&
    (s.time === null || validTime(s.time)) &&
    (s.time === null ? s.clock === null : validWireClock(s.clock)) &&
    Array.isArray(s.undos) &&
    s.undos.length === 2 &&
    s.undos.every((n) => Number.isInteger(n) && n >= 0 && n < 100000) &&
    (s.takeback === null || (typeof s.takeback === "object" && (s.takeback.by === 0 || s.takeback.by === 1))) &&
    (s.gameId === null || (typeof s.gameId === "string" && UUID.test(s.gameId)))
  );
}

const isColour = (c) => c === 0 || c === 1 || c === 2 || c === 3;

function validSnapshot4(s) {
  return (
    Number.isInteger(s.game) &&
    typeof s.teams === "boolean" &&
    Number.isInteger(s.level) &&
    s.level >= 1 &&
    s.level <= 5 &&
    typeof s.seed === "string" &&
    s.seed.length <= 20 &&
    Array.isArray(s.seats) &&
    s.seats.length === 4 &&
    s.seats.every((k) => k === "human" || k === "cpu") &&
    isColour(s.you) &&
    s.seats[s.you] === "human" &&
    Array.isArray(s.moves) &&
    s.moves.length <= MAX_ENTRIES &&
    s.moves.every(validEntry) &&
    (s.time === null || validTime(s.time)) &&
    (s.time === null ? s.clock === null : validWireClock(s.clock, 4))
  );
}

function validLobby(s) {
  return (
    typeof s.teams === "boolean" &&
    Array.isArray(s.seats) &&
    s.seats.length === 4 &&
    s.seats.every((k) => k === "host" || k === "guest" || k === "open") &&
    isColour(s.you) &&
    s.seats[s.you] === "guest"
  );
}

function onGuestMessage(message) {
  switch (message.type) {
    case "state":
      if (!validSnapshot(message)) return;
      lastState = Date.now();
      lobby = null;
      // Rebuilt field by field, so nothing unexpected rides along.
      game.loadSnapshot({
        ...message,
        end: message.end && (message.end.by === "timeup" ? { by: "timeup" } : { by: message.end.by, side: message.end.side }),
        takeback: message.takeback && { by: message.takeback.by },
        time: message.time && { mode: message.time.mode, ms: message.time.ms },
      });
      renderBar();
      return;
    case "state4":
      if (!validSnapshot4(message)) return;
      lastState = Date.now();
      lobby = null;
      four.loadSnapshot({
        game: message.game,
        teams: message.teams,
        level: message.level,
        seed: message.seed,
        seats: message.seats.slice(),
        you: message.you,
        moves: message.moves.slice(),
        time: message.time && { mode: message.time.mode, ms: message.time.ms },
        clock: message.clock,
      });
      renderBar();
      return;
    case "lobby":
      if (!validLobby(message)) return;
      lastState = Date.now();
      lobby = { teams: message.teams, seats: message.seats.slice(), you: message.you };
      if (!netGameOn()) {
        renderLobby();
        setNetStatus(`Connected, as ${COLOUR_NAMES[message.you]}. Waiting for the host to start.`);
      }
      return;
    case "chat": {
      const m = readChat(message);
      if (m) showChat(m);
      return;
    }
    case "chatSlow":
      showSlow();
      return;
    case "kicked":
      onKicked();
      return;
    case "full":
      onSeatFull(message.started === true);
      return;
    case "host-reload":
      // The host's page is unloading; it reopens the same code.
      hostGone();
      return;
    case "bye":
      onKicked(HOST_LEFT_TEXT);
      return;
    case "old":
      setNetStatus("The host's device is on a different version. Reload both and try again.", true);
      return;
    default:
      return;
  }
}

function leaveGuest() {
  stopRejoin();
  endMatch();
  resetChat();
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  fetchingRelay = false;
  guest?.leave();
  guest = null;
  role = null;
  lobby = null;
  store.remove(LAST_CODE_KEY);
  session.remove(RELAY_KEY);
  releaseWakeLock();
}

/* ---- both ---- */

function closeAll() {
  // A relay fetch still in flight belongs to the attempt being closed.
  attemptId++;
  clearTimeout(prefetchTimer);
  fetchingRelay = false;
  host?.farewell({ type: "bye" });
  host?.close();
  host = null;
  guest?.close();
  guest = null;
}

function setNetStatus(text, error = false) {
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// The line under the board in a network game.
function renderBar(problem) {
  const bar = $("netBar");
  if (!netGameOn()) {
    bar.classList.add("hidden");
    return;
  }
  let tone = "busy";
  let text;
  if (role === "host" && four.current()) {
    const away = [0, 1, 2, 3].filter((c) => typeof seats?.[c] === "object" && !peerOf(c)).map((c) => COLOUR_NAMES[c]);
    const people = seats?.filter((s) => typeof s === "object").length ?? 0;
    if (!people) {
      tone = "ok";
      text = "Hosting. Only computers joined.";
    } else if (!away.length) {
      tone = "ok";
      text = people === 1 ? "Connected" : `All ${people} players connected`;
    } else {
      tone = "warn";
      text = `${away.join(" and ")} disconnected. They can rejoin with ${code}.`;
    }
  } else if (role === "host") {
    if (host?.links.size) {
      tone = "ok";
      text = "Connected";
    } else {
      tone = "warn";
      text = `Opponent disconnected. They can rejoin with ${code}.`;
    }
  } else if (role === "guest") {
    const fresh = Date.now() - lastState < GUEST_STALE_MS;
    if (guest?.status === "connected" && fresh) {
      tone = "ok";
      text = viaRelay ? "Connected to the host via relay" : "Connected to the host";
    } else if (guest?.status === "connected") {
      tone = "warn";
      text = "The connection looks stale.";
    } else if (rejoinUntil) {
      tone = "warn";
      text = "Host disconnected. Reconnecting.";
    } else if (fetchingRelay || (guest?.status === "connecting" && mode === "relay")) {
      text = "Reconnecting. Trying another route.";
    } else if (guest?.status === "connecting" || guest?.status === "dropped") {
      text = "Reconnecting.";
    } else {
      tone = "error";
      text = "Disconnected.";
    }
  } else {
    tone = "error";
    text = "Not connected.";
  }
  if (problem) {
    tone = "error";
    text = problem;
  }
  bar.dataset.tone = tone;
  $("netBarText").textContent = text;
  bar.classList.remove("hidden");
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function tick() {
  if (search || stepTimer) {
    // The panel was closed some other way: stop looking.
    if ($("net").classList.contains("hidden")) {
      cancelSearch();
      endMatch();
    } else {
      renderSearchHead(null);
    }
  }
  if (role === "host" && host) {
    // A guest silent this long has probably gone; its seat waits for it.
    const now = Date.now();
    for (const id of [...host.links.keys()]) {
      if (now - (lastHeard.get(id) ?? now) > HOST_SILENCE_MS) {
        host.dropPeer(id);
        game.refresh();
        four.refresh();
      }
    }
  }
  // A link that looks open but the host stopped sending: treat it as gone.
  if (role === "guest" && guest?.status === "connected" && Date.now() - Math.max(lastState, connectedSince) > HOST_STALE_MS) hostGone();
  if (role === "guest" || (role === "host" && four.current())) renderBar();
  chatActive((role === "host" && host?.links.size > 0) || (role === "guest" && guest?.status === "connected"));
  if (!role && chatHasContent()) resetChat();
}

export function initMultiplayer({ joinCode } = {}) {
  game.setNet(adapter);
  four.setNet(adapter);

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("joinInput").value);
  });
  $("joinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    $("copyLinkLabel").textContent = (await copyText(joinLink(code))) ? "Copied" : "Copy failed";
  });
  $("newCodeBtn").addEventListener("click", () => {
    if (role === "host") restartWithFreshCode();
  });
  $("netStartBtn").addEventListener("click", () => {
    if (role === "host" && fourUp() && !netGameOn()) startNetworkGame();
  });
  $("netRetryBtn").addEventListener("click", () => {
    if (role === "guest" || code) join(code);
  });
  initChat({
    send(text) {
      if (role === "host") hostChat("host", text);
      else if (role === "guest") guest?.send({ type: "chat", text });
    },
    roster: chatRoster,
    kick: kickGuest,
    connected: () => (role === "host" && host?.links.size > 0) || (role === "guest" && guest?.status === "connected"),
  });
  $("seatList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-kick]");
    if (btn && confirm(`Remove ${COLOUR_NAMES[Number(btn.dataset.kick.slice(1))]}?`)) kickGuest(btn.dataset.kick);
  });
  $("netCancelBtn").addEventListener("click", () => {
    cancelSearch();
    endMatch();
    if (role === "host") stopHosting();
    else leaveGuest();
    renderLobby();
    game.endGame();
  });

  const renderMatchSize = () => {
    $("matchPick")
      .querySelectorAll("[data-size]")
      .forEach((el) => el.setAttribute("aria-checked", String(el.dataset.size === matchKind)));
  };
  // Earlier builds saved 2, 3 or 4 players: 3 and 4 were the four-player game.
  const savedKind = store.get(MATCH_SIZE_KEY);
  if (savedKind === "4p" || savedKind === "3" || savedKind === "4") matchKind = "4p";
  renderMatchSize();
  $("matchPick").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-size]");
    if (!btn) return;
    matchKind = btn.dataset.size === "4p" ? "4p" : "2";
    store.set(MATCH_SIZE_KEY, matchKind);
    renderMatchSize();
  });
  $("matchBtn").addEventListener("click", startSearch);
  $("matchAgainBtn").addEventListener("click", () => {
    endMatch();
    startSearch();
  });
  // Shown with the join form, in network mode.
  const syncMatchGroup = () => $("matchGroup").classList.toggle("hidden", $("joinForm").classList.contains("hidden"));
  new MutationObserver(syncMatchGroup).observe($("joinForm"), { attributes: true, attributeFilter: ["class"] });
  syncMatchGroup();

  // The steady beat, which doubles as the host's heartbeat.
  setInterval(() => role === "host" && broadcast(), SNAPSHOT_MS);
  setInterval(tick, TICK_MS);
  setInterval(() => role === "guest" && guest?.send({ type: "ping" }), PING_MS);

  // A host page unloading tells its guest, and keeps the code for the reload.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !host) return;
    if (!fourUp() && (netGameOn() || host.links.size)) keepPartyForReload();
    host.farewell({ type: "host-reload" });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role && adapter.connected()) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(code);
  });

  // From a join link, or from last time.
  const initial = normaliseCode(joinCode) || readStored(LAST_CODE_KEY) || "";
  if (initial) $("joinInput").value = initial;
  hydrateIcons($("net"));
  // A join link wins; otherwise an online match from before the reload.
  if (!normaliseCode(joinCode)) resumeOnline();
}
