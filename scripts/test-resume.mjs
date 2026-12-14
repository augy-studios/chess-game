#!/usr/bin/env node
// The remembered online match: what a reload reopens, and what it ignores.
// Run: node scripts/test-resume.mjs
import { packOnline, unpackOnline, ONLINE_MAX_AGE_MS } from "../main-site/js/resume.js";

const failures = [];
const expect = (name, ok) => ok || failures.push(name);
const T = 1_000_000_000_000;

const host2 = packOnline({ role: "host", code: "BCD234", size: 2, plan: { seed: null, variant: "STD", side: "w", time: null } }, T);
const h = unpackOnline(host2, T + 1000);
expect("host 2p comes back", h?.role === "host" && h.code === "BCD234" && h.plan.variant === "STD" && h.plan.side === "w" && h.plan.seed === null);

const host4 = packOnline({ role: "host", code: "BCD234", size: 4, plan: { players: 4, teams: true, level: 4, side: 2, time: { mode: "each", ms: 300000 } } }, T);
const h4 = unpackOnline(host4, T);
expect("host 4p keeps its options", h4?.plan.players === 4 && h4.plan.teams && h4.plan.level === 4 && h4.plan.side === 2 && h4.plan.time.ms === 300000);

const g = unpackOnline(packOnline({ role: "guest", code: "BCD234", size: 3, plan: { players: 4 } }, T), T);
expect("guest comes back without a plan", g?.role === "guest" && g.plan === null && g.size === 3);

expect("fresh at 14 minutes", unpackOnline(host2, T + ONLINE_MAX_AGE_MS - 1000) !== null);
expect("expired after 15 minutes", unpackOnline(host2, T + ONLINE_MAX_AGE_MS + 1) === null);
expect("timestamp from the future refused", unpackOnline(host2, T - 120000) === null);
expect("nothing stored", unpackOnline(null, T) === null);
expect("garbage", unpackOnline("{nope", T) === null);
expect("bad code", unpackOnline(JSON.stringify({ role: "guest", code: "abc", size: 2, ts: T }), T) === null);
expect("lower case code", unpackOnline(JSON.stringify({ role: "guest", code: "bcd234", size: 2, ts: T }), T) === null);
expect("bad role", unpackOnline(JSON.stringify({ role: "x", code: "BCD234", size: 2, ts: T }), T) === null);
expect("bad size", unpackOnline(JSON.stringify({ role: "guest", code: "BCD234", size: 9, ts: T }), T) === null);
expect("host without a usable plan", unpackOnline(JSON.stringify({ role: "host", code: "BCD234", size: 2, ts: T, plan: { side: "zzz" } }), T) === null);
expect("bad time dropped, not trusted", unpackOnline(JSON.stringify({ role: "host", code: "BCD234", size: 2, ts: T, plan: { side: null, time: { mode: "each", ms: 5 } } }), T).plan.time === null);

if (failures.length) {
  console.error("FAIL:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("resume ok");
