// Live chat for network games and online matches. Peer to peer only: the host
// relays over the game's own connection and nothing is stored anywhere. The
// helpers in chat-core.js clean and rate limit; this file is the host's relay
// (no DOM, so it can be tested in node) and the chat panel.

import { cleanChat, makeRateLimit, chatEnabled, setChatEnabled, QUICK_CHAT, CHAT_MAX, CHAT_KEEP } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

export const MAX_BANNED_PIDS = 50;

/* ---- the host's side, no DOM ---- */

// One per hosted session. accept() is the whole host rule for a message from
// a guest (or the host's own): clean it, drop it if nothing is left, then the
// per-sender limit. ban() remembers a removed guest's peer id and client id
// for the rest of the session, and the hidden player id (player-id.js) if it
// sent a valid one, so a reload with a new peer id does not get back in.
export function makeHostRelay() {
  const limit = makeRateLimit();
  const peers = new Set();
  const clients = new Set();
  const pids = new Set();
  return {
    accept(id, raw, now = Date.now()) {
      const text = cleanChat(raw);
      if (text === null) return { action: "drop" };
      if (!limit.allow(id, now)) return { action: "slow" };
      return { action: "send", text };
    },
    ban(peer, client, pid) {
      if (peer) peers.add(peer);
      if (client) clients.add(client);
      if (validPlayerId(pid) && pids.size < MAX_BANNED_PIDS) pids.add(validPlayerId(pid));
    },
    isBanned(peer, client, pid) {
      const id = validPlayerId(pid);
      return peers.has(peer) || (Boolean(client) && clients.has(client)) || (id !== null && pids.has(id));
    },
    // The banned player ids, kept across a host reload on the same code.
    pids() {
      return [...pids];
    },
    restorePids(list) {
      if (!Array.isArray(list)) return;
      for (const pid of list) if (validPlayerId(pid) && pids.size < MAX_BANNED_PIDS) pids.add(pid);
    },
    forget(id) {
      limit.forget(id);
    },
    reset() {
      peers.clear();
      clients.clear();
      pids.clear();
    },
  };
}

// A relayed message as a guest receives it, checked field by field; null if
// it is not one. The text is cleaned again, since only the host is trusted to
// have done it and a bad copy costs nothing.
export function readChat(m) {
  if (!m || typeof m.from !== "string" || m.from.length > 12 || typeof m.name !== "string") return null;
  const text = cleanChat(m.text);
  if (text === null) return null;
  return { from: m.from, name: m.name.slice(0, 24) || "Player", text, mine: m.mine === true };
}

/* ---- the panel ---- */

const $ = (id) => document.getElementById(id);

let api = null; // { send(text), roster(), kick(id), connected() }
let messages = []; // { from, name, text, mine } or { system }
let seen = new Map(); // from -> name, for guests, who have no roster
const muted = new Set();
let open = false;
let unread = 0;
let slowUntil = 0;
let stuck = true; // list scrolled to the bottom

function line(m) {
  const li = document.createElement("li");
  if (m.system) {
    li.className = "chat-sys";
    li.textContent = m.system;
    return li;
  }
  li.className = m.mine ? "chat-msg mine" : "chat-msg";
  const who = document.createElement("b");
  who.textContent = m.mine ? "You" : m.name;
  li.append(who, ": ", document.createTextNode(m.text));
  return li;
}

function renderList() {
  const list = $("chatList");
  const visible = messages.filter((m) => m.system || m.mine || !muted.has(m.from));
  list.replaceChildren(...visible.map(line));
  if (stuck) list.scrollTop = list.scrollHeight;
}

function renderPeople() {
  const box = $("chatPeople");
  const rows = new Map();
  for (const p of api?.roster?.() ?? []) rows.set(p.id, p);
  for (const [id, name] of seen) if (!rows.has(id)) rows.set(id, { id, name, kick: false });
  const items = [];
  for (const p of rows.values()) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = p.name;
    const mute = document.createElement("button");
    mute.type = "button";
    mute.className = "btn btn-quiet chat-mini";
    mute.textContent = muted.has(p.id) ? "Unmute" : "Mute";
    mute.setAttribute("aria-label", `${muted.has(p.id) ? "Unmute" : "Mute"} ${p.name}`);
    mute.addEventListener("click", () => {
      if (muted.has(p.id)) muted.delete(p.id);
      else muted.add(p.id);
      renderPeople();
      renderList();
    });
    li.append(name, mute);
    if (p.kick) {
      const kick = document.createElement("button");
      kick.type = "button";
      kick.className = "btn btn-quiet chat-mini";
      kick.textContent = "Remove";
      kick.setAttribute("aria-label", `Remove ${p.name}`);
      kick.addEventListener("click", () => {
        if (confirm(`Remove ${p.name}?`)) api?.kick?.(p.id);
      });
      li.append(kick);
    }
    items.push(li);
  }
  box.replaceChildren(...items);
  box.classList.toggle("hidden", items.length === 0);
}

function renderBadge() {
  const b = $("chatBadge");
  b.textContent = unread > 99 ? "99+" : String(unread);
  b.classList.toggle("hidden", unread === 0);
  $("chatBtn").setAttribute("aria-label", unread ? `Chat, ${unread} unread` : "Chat");
}

function push(m) {
  messages.push(m);
  if (messages.length > CHAT_KEEP) messages = messages.slice(-CHAT_KEEP);
  if (!m.system && !m.mine && !muted.has(m.from)) {
    if (!open) unread++;
  }
  if (document.getElementById("chatList")) {
    renderList();
    renderBadge();
  }
}

// A message to show: from the host's relay (host side) or from the host (guest side).
export function showChat(m) {
  if (!chatEnabled()) return;
  if (!m.mine) seen.set(m.from, m.name);
  push(m);
  if (open) renderPeople();
}

export function showSlow() {
  if (!chatEnabled()) return;
  slowUntil = Date.now() + 2000;
  $("chatSlow").classList.remove("hidden");
  setTimeout(() => Date.now() >= slowUntil && $("chatSlow").classList.add("hidden"), 2100);
}

export function chatSystem(text) {
  if (chatEnabled()) push({ system: text });
}

// Called every beat: shows the button only while connected and chat is on.
export function chatActive(active) {
  const on = Boolean(active) && chatEnabled();
  $("chatBtn").classList.toggle("hidden", !on);
  if (!on) setOpen(false);
}

// The session is over: everything goes.
export function resetChat() {
  messages = [];
  seen = new Map();
  muted.clear();
  unread = 0;
  slowUntil = 0;
  if (!$("chatList")) return;
  setOpen(false);
  renderList();
  renderBadge();
  renderPeople();
}

export function forgetChatPerson(id) {
  seen.delete(id);
  muted.delete(id);
}

export const chatHasContent = () => messages.length > 0 || seen.size > 0;

function setOpen(next) {
  open = next;
  $("chatPanel").classList.toggle("hidden", !open);
  $("chatBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    stuck = true;
    renderBadge();
    renderPeople();
    renderList();
  }
}

function submit() {
  const input = $("chatInput");
  const text = cleanChat(input.value);
  input.value = "";
  $("chatCount").textContent = "";
  if (text === null || !chatEnabled()) return;
  api?.send(text);
}

function syncSwitch() {
  const on = chatEnabled();
  const sw = $("chatSetting");
  sw.setAttribute("aria-checked", String(on));
  sw.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

function toggleEnabled() {
  setChatEnabled(!chatEnabled());
  syncSwitch();
  if (!chatEnabled()) resetChat();
  chatActive(api?.connected?.());
}

// `handlers`: send(text) for a cleaned message, roster() for the people the
// host knows, kick(id) (host only), connected().
export function initChat(handlers) {
  api = handlers;
  syncSwitch();
  $("chatSetting").addEventListener("click", toggleEnabled);
  $("chatOffLink").addEventListener("click", toggleEnabled);
  $("chatBtn").addEventListener("click", () => setOpen(!open));
  $("chatClose").addEventListener("click", () => setOpen(false));
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submit();
  });
  $("chatInput").maxLength = CHAT_MAX;
  $("chatInput").addEventListener("input", (e) => {
    const left = CHAT_MAX - [...e.target.value].length;
    $("chatCount").textContent = left <= 30 ? String(left) : "";
  });
  // Typing here is never a game shortcut, and Escape closes the panel.
  $("chatPanel").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      setOpen(false);
      $("chatBtn").focus();
    }
  });
  $("chatList").addEventListener("scroll", () => {
    const l = $("chatList");
    stuck = l.scrollHeight - l.scrollTop - l.clientHeight < 24;
  });
  const chips = $("chatQuick");
  for (const q of QUICK_CHAT) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chat-chip";
    b.textContent = q;
    b.addEventListener("click", () => chatEnabled() && api?.send(q));
    chips.append(b);
  }
}
