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

// The hidden id rides the hello, not the connect metadata; the Host seats
// nobody before the hello passes the ban check. Fake PeerJS, fake clock.
{
  const { readFileSync } = await import("node:fs");
  const mp = readFileSync(new URL("../main-site/js/multiplayer.js", import.meta.url), "utf8");
  const netSrc = readFileSync(new URL("../main-site/js/net.js", import.meta.url), "utf8");
  expect("meta: no pid in connect metadata", !/metadata\??\.pid/.test(mp + netSrc) && !/client: clientId\(\), pid/.test(mp));
  expect("meta: guest sends pid in its hello", /hello: \{ pid: getPlayerId\(\) \}/.test(mp) && /\.\.\.this\.helloExtra, type: "hello"/.test(netSrc));

  const handlers = {};
  class FakeLink {
    constructor(peer, metadata) {
      this.peer = peer;
      this.metadata = metadata;
      this.h = {};
      this.sent = [];
      this.closed = false;
    }
    on(e, f) { this.h[e] = f; }
    send(m) { this.sent.push(m); }
    close() { if (!this.closed) { this.closed = true; this.h.close?.(); } }
  }
  class FakePeer {
    constructor() { FakePeer.last = this; this.h = {}; }
    on(e, f) { this.h[e] = f; }
    once(e, f) { this.h[e] = f; }
    destroy() {}
  }
  globalThis.window = { Peer: FakePeer };
  const clock = { t: 0, q: [] };
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (f, ms) => { const e = { f, at: clock.t + ms }; clock.q.push(e); return e; };
  globalThis.clearTimeout = (e) => { clock.q = clock.q.filter((x) => x !== e); };
  const advance = (ms) => {
    clock.t += ms;
    for (const e of clock.q.filter((x) => x.at <= clock.t)) { clock.q = clock.q.filter((x) => x !== e); e.f(); }
  };
  const net = await import("../main-site/js/net.js");
  const pidB = "11111111-2222-3333-4444-555555555555";
  const hello = (extra) => ({ type: "hello", v: net.PROTOCOL_VERSION, ...extra });
  const dial = (h, peer, client) => {
    const l = new FakeLink(peer, { client });
    FakePeer.last.h.connection(l);
    l.h.open();
    return l;
  };

  for (const guests of [1, 3]) {
    const tag = guests === 1 ? "two-player" : "four-player";
    const h = new net.Host({ maxGuests: guests });
    await h.start("ABCDEF");
    const relayBan = makeHostRelay();
    relayBan.ban("old-peer", "old-client", pidB);
    h.refuse = (p, c, id) => relayBan.isBanned(p, c, id);
    const joins = [], msgs = [];
    h.addEventListener("join", (e) => joins.push(e.detail));
    h.addEventListener("message", (e) => msgs.push(e.detail));

    const good = dial(h, "good", "cgood");
    expect(`${tag}: open link alone is not seated`, h.links.size === 0 && joins.length === 0);
    good.h.data({ type: "move", text: "e2e4" });
    expect(`${tag}: pre-hello traffic ignored`, msgs.length === 0);
    good.h.data(hello({ pid: "99999999-2222-3333-4444-555555555555" }));
    expect(`${tag}: good hello seats it`, h.links.get("good") === good && joins.length === 1 && joins[0].pid === "99999999-2222-3333-4444-555555555555" && msgs.length === 1);
    expect(`${tag}: pid not in metadata`, !("pid" in joins[0].metadata));

    const bad = dial(h, "new-peer", "new-client");
    bad.h.data(hello({ pid: pidB }));
    expect(`${tag}: banned pid in hello refused with kicked`, bad.sent[0]?.type === "kicked" && bad.closed && !h.links.has("new-peer"));
    expect(`${tag}: refused guest displaced nobody`, h.links.get("good") === good && !good.closed && joins.length === 1);

    const noPid = dial(h, "p3", "c3");
    noPid.h.data(hello({}));
    if (guests === 1) expect("two-player: a different (or missing) player id does not take the held seat", !good.closed && h.links.get("good") === good && noPid.sent[0]?.type === "full" && noPid.closed && !h.links.has("p3"));
    else expect("four-player: unbanned newcomer seated after hello", h.links.get("p3") === noPid && !good.closed);

    const old = dial(h, "oldv", "co");
    old.h.data({ type: "hello", v: 1 });
    expect(`${tag}: old version told, not seated`, old.sent[0]?.type === "old" && !h.links.has("oldv"));

    const silent = dial(h, "silent", "cs");
    const quick = dial(h, "quick", "cq");
    advance(net.HELLO_WAIT_MS - 1);
    expect(`${tag}: pending link survives to 10 s`, !silent.closed);
    advance(1);
    expect(`${tag}: link with no hello dropped at 10 s`, silent.closed && quick.closed && !h.links.has("silent"));

    const stopper = dial(h, "stopper", "cst");
    h.close();
    expect(`${tag}: pending links cleared on close`, stopper.closed && h.pending.size === 0 && clock.q.length === 0);
  }
  globalThis.setTimeout = realSet;
  globalThis.clearTimeout = realClear;
  delete globalThis.window;
}

if (failures.length) {
  console.error("FAIL:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("chat ok");
