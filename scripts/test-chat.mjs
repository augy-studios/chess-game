#!/usr/bin/env node
// Live chat: the filter, the rate limit, the host's relay rule, and that the
// shared chat-core.js is intact. No DOM, no network.
// Run: node scripts/test-chat.mjs
import { cleanChat, makeRateLimit, CHAT_MAX } from "../main-site/js/chat-core.js";
import { makeHostRelay, readChat } from "../main-site/js/chat.js";

const failures = [];
const expect = (name, ok) => ok || failures.push(name);

expect("plain text kept", cleanChat("hello there") === "hello there");
expect("non-string dropped", cleanChat(5) === null && cleanChat(null) === null);
expect("blank dropped", cleanChat("  \n ") === null);
expect("profanity masked", !/fuck/i.test(cleanChat("fuuuck you")));
expect("harmless words kept", cleanChat("classic assessment grape") === "classic assessment grape");
expect("links replaced", cleanChat("go to www.evil.com now") === "go to [link] now");
expect("length capped", [...cleanChat("x".repeat(500))].length === CHAT_MAX);
expect("control characters become spaces", cleanChat("a​b") === "a b");

const rl = makeRateLimit();
expect("rate: three pass", [0, 1, 2].every((i) => rl.allow("a", 1000 + i)));
expect("rate: fourth refused", rl.allow("a", 1003) === false);
expect("rate: other sender unaffected", rl.allow("b", 1003));
expect("rate: window passes", rl.allow("a", 7000));

const relay = makeHostRelay();
expect("relay: sends cleaned text", relay.accept("p1", " hi  there ", 1).text === "hi there");
expect("relay: drops blank", relay.accept("p1", "   ", 2).action === "drop");
expect("relay: drops non-string", relay.accept("p1", { text: "x" }, 2).action === "drop");
relay.accept("p1", "b", 3);
relay.accept("p1", "c", 4);
expect("relay: slow on the fourth", relay.accept("p1", "d", 5).action === "slow");
expect("relay: dropped messages cost nothing", relay.accept("p2", "   ", 5).action === "drop" && relay.accept("p2", "ok", 5).action === "send");
expect("relay: host id limited alike", [1, 2, 3].every((t) => relay.accept("host", "m", t).action === "send") && relay.accept("host", "m", 4).action === "slow");

relay.ban("peerA", "clientA");
expect("ban: peer refused", relay.isBanned("peerA", null));
expect("ban: client refused under a new peer id", relay.isBanned("peerZ", "clientA"));
expect("ban: others fine", !relay.isBanned("peerB", "clientB") && !relay.isBanned("peerB", undefined));
relay.reset();
expect("ban: cleared with the session", !relay.isBanned("peerA", "clientA"));

expect("readChat: good", readChat({ type: "chat", from: "c1", name: "Red", text: "gg", mine: true })?.mine === true);
expect("readChat: bad from", readChat({ from: 3, name: "x", text: "y" }) === null);
expect("readChat: cleans again", !/shit/i.test(readChat({ from: "host", name: "Host", text: "shit" }).text));
expect("readChat: empty dropped", readChat({ from: "host", name: "Host", text: "" }) === null);

// Hidden player id.
const pidMod = await import("../main-site/js/player-id.js");
const fakeStorage = (initial) => {
  const m = new Map(initial ? [["uwugames.playerId", initial]] : []);
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};
globalThis.localStorage = fakeStorage();
const pm1 = await import("../main-site/js/player-id.js?a");
const first = pm1.getPlayerId();
expect("pid: stable across calls", pm1.getPlayerId() === first && localStorage.m.get("uwugames.playerId") === first);
expect("pid: read back by a fresh load", (await import("../main-site/js/player-id.js?b")).getPlayerId() === first);
globalThis.localStorage = fakeStorage("junk!!");
const pm2 = await import("../main-site/js/player-id.js?c");
const second = pm2.getPlayerId();
expect("pid: junk replaced", second !== "junk!!" && pm2.validPlayerId(second) && localStorage.m.get("uwugames.playerId") === second);
delete globalThis.localStorage;
const good = "abcd1234-efgh";
expect("validPlayerId: good", pidMod.validPlayerId(good) === good);
expect(
  "validPlayerId: rejects bad",
  [null, undefined, 5, {}, [], "short", "x".repeat(65), "has space 1234", "semi;colon-1234", "emoji-1234567-\u{1F600}"].every((b) => pidMod.validPlayerId(b) === null)
);
const r2 = makeHostRelay();
const pid = "11111111-2222-3333-4444-555555555555";
r2.ban("peerA", "clientA", pid);
expect("pid ban: refused under a new peer id and client", r2.isBanned("peerZ", "clientZ", pid));
expect("pid ban: other pids and junk fine", !r2.isBanned("peerZ", "clientZ", "99999999-2222-3333-4444-555555555555") && !r2.isBanned("peerZ", "clientZ", "bad pid") && !r2.isBanned("peerZ", "clientZ", undefined));
r2.ban("p", "c", "junk");
expect("pid ban: junk pid not stored", r2.pids().length === 1);
const r3 = makeHostRelay();
r3.restorePids(JSON.parse(JSON.stringify(r2.pids())));
expect("pid ban: survives a host reload on the same code", r3.isBanned("new", "new", pid));
r3.restorePids("nope");
r3.restorePids(Array.from({ length: 80 }, (_, i) => `abcdefgh-${i}`));
expect("pid ban: capped at 50", r3.pids().length === 50);
r3.reset();
expect("pid ban: cleared with the session", !r3.isBanned("new", "new", pid) && r3.pids().length === 0);

if (failures.length) {
  console.error("FAIL:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("chat ok");
