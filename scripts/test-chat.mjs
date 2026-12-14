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

if (failures.length) {
  console.error("FAIL:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("chat ok");
