#!/usr/bin/env node
// api/match.js input checks, with a stub database.
// Run: node scripts/test-match.mjs
process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ name: String(url).split("/rpc/")[1], body });
  const reply = calls.at(-1).name === "uwuchess_match_skill" ? 0.75 : { status: "waiting" };
  return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
};

const handler = (await import("../main-site/api/match.js")).default;
const KEY = "k".repeat(20);

async function post(body) {
  let status = 0;
  let json = null;
  const res = { setHeader() {}, status(s) { status = s; return this; }, json(j) { json = j; return this; }, headersSent: false };
  await handler({ method: "POST", body, headers: {}, socket: {} }, res);
  return { status, json };
}

const failures = [];
const expect = (name, ok) => ok || failures.push(name);
const poll = (o) => post({ action: "poll", client_key: KEY, size: 2, code: "ABC234", ...o });

expect("ok poll", (await poll({})).status === 200);
const first = calls.at(-1);
expect("skill passed", first.body.p_skill === 0.75 && first.body.p_size === 2);
expect("size 4 ok", (await poll({ size: 4 })).status === 200);
expect("size 5 refused", (await poll({ size: 5 })).json?.error === "bad_size");
expect("size 1 refused", (await poll({ size: 1 })).json?.error === "bad_size");
expect("bad code", (await poll({ code: "a-b" })).json?.error === "bad_code");
expect("bad ticket", (await poll({ ticket: "nope" })).json?.error === "bad_ticket");
expect("bad key", (await post({ action: "poll", client_key: "x", size: 2, code: "ABC234" })).json?.error === "bad_client_key");
calls.length = 0;
await poll({ ticket: "00000000-0000-4000-8000-000000000000" });
expect("no skill lookup with a ticket", !calls.some((c) => c.name === "uwuchess_match_skill"));
calls.length = 0;
await poll({ name: "<b>Al</b>\n", settings: { time: "5 min", "bad key!": 1, n: NaN, ok: true, o: {} } });
const poll1 = calls.find((c) => c.name === "uwugames_match_poll").body;
expect("name cleaned", !poll1.p_name.includes("<") && !poll1.p_name.includes("\n"));
expect("settings cleaned", JSON.stringify(poll1.p_settings) === '{"time":"5 min","ok":true}');
expect("app", poll1.p_app === "chess");

// Variants: the four-player game has its own queue.
calls.length = 0;
expect("variant 4p ok", (await poll({ size: 3, variant: "4p" })).status === 200);
expect("variant 4p app", calls.find((c) => c.name === "uwugames_match_poll").body.p_app === "chess-4p");
expect("app name shape", /^[a-z0-9-]{2,32}$/.test("chess-4p"));
calls.length = 0;
await post({ action: "cancel", client_key: KEY, ticket: "00000000-0000-4000-8000-000000000000", variant: "4p" });
expect("cancel uses variant app", calls.find((c) => c.name === "uwugames_match_cancel")?.body.p_app === "chess-4p");
for (const bad of ["3p", "", "4P", 4, {}, "__proto__", "constructor"]) {
  const r = await poll({ variant: bad });
  expect(`variant ${JSON.stringify(bad)} refused`, r.status === 400 && r.json?.error === "bad_variant");
}
calls.length = 0;
await poll({ variant: undefined });
expect("no variant is chess", calls.find((c) => c.name === "uwugames_match_poll").body.p_app === "chess");

if (failures.length) {
  console.error("match FAILED:", failures.join(", "));
  process.exit(1);
}
console.log("match ok.");
