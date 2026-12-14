// POST /api/match
//   { action: "poll", client_key, ticket?, size, code, name?, settings?, variant? }
//     -> { status: "waiting", ticket, size, waited_ms, searching }
//      | { status: "matched", ticket, match_id, role: "host" | "guest", size,
//          code, settings, players: [{ name, host }] }
//      | { status: "expired" }          (search again without a ticket)
//   { action: "cancel", client_key, ticket, variant? } -> { status: "cancelled" }
//   variant: optional, "4p" queues under app "chess-4p" (the four-player game,
//   which steps down from 4 to 3 to 2 humans); without it, app "chess".
//
// Online matches (js/matchmaking.js): one queue shared by every uwugames app,
// in uwugames_matchmaking (migrations/*_uwugames_matchmaking.sql). A search
// polls this about every two seconds. Players are matched with others who
// picked the same size, by skill first, until after 30 seconds anyone
// matches. Skill is worked out here, once per search, from this browser's own
// ranked history in this game (_lib/skill.js); the browser never sends it.
//
// Rate limit: a search polls about 30 times a minute. Add a Vercel Firewall
// rule for /api/match, keyed by IP, 120 requests per 60 seconds, Deny (429).

import { clientKey, endpoint, HttpError } from "./_lib/http.js";
import { rpc } from "./_lib/supabase.js";
import { skillFor } from "./_lib/skill.js";

// This app's name in the shared queue, and the largest match it plays. A
// variant queues under its own app name (^[a-z0-9-]{2,32}$ in the database), so
// four-player searches never pair with two-player ones.
const APP = "chess";
const VARIANT_APPS = { "4p": "chess-4p" };
const MAX_SIZE = 4; // two players, or the four-player game (empty seats go to the computer)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function ticketId(value) {
  if (value === null || value === undefined) return null;
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!UUID.test(id)) throw new HttpError(400, "bad_ticket");
  return id;
}

// The queue for an optional variant: missing is the plain game, anything
// outside the allowlist is refused.
function appFor(value) {
  if (value === undefined || value === null) return APP;
  if (typeof value !== "string" || !Object.hasOwn(VARIANT_APPS, value)) throw new HttpError(400, "bad_variant");
  return VARIANT_APPS[value];
}

function matchSize(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 2 || n > MAX_SIZE) throw new HttpError(400, "bad_size");
  return n;
}

function pairingCode(value) {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z0-9]{4,12}$/.test(code)) throw new HttpError(400, "bad_code");
  return code;
}

// A display name: printable, trimmed, at most 24 characters. Empty is fine.
function displayName(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 24);
}

// The host's options, shown to the players it is matched with: at most 8
// keys, each a short string, a finite number or a boolean.
function cleanSettings(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value).slice(0, 8)) {
    if (!/^[A-Za-z0-9_]{1,24}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 40);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

export default endpoint("POST", async ({ body }) => {
  const key = clientKey(body.client_key);
  const app = appFor(body.variant);

  if (body.action === "cancel") {
    const ticket = ticketId(body.ticket);
    if (ticket) await rpc("uwugames_match_cancel", { p_app: app, p_client_key: key, p_ticket: ticket });
    return { status: "cancelled" };
  }
  if (body.action !== undefined && body.action !== "poll") throw new HttpError(400, "bad_action");

  const ticket = ticketId(body.ticket);
  const size = matchSize(body.size);
  const code = pairingCode(body.code);

  // Only when a search starts; a skill that cannot be worked out is unrated.
  let skill = null;
  if (!ticket) {
    try {
      const s = await skillFor(key);
      skill = typeof s === "number" && Number.isFinite(s) ? Math.min(1, Math.max(0, s)) : null;
    } catch (err) {
      console.warn("skill failed:", err.message);
    }
  }

  return rpc("uwugames_match_poll", {
    p_app: app,
    p_client_key: key,
    p_ticket: ticket,
    p_size: size,
    p_skill: skill,
    p_code: code,
    p_name: displayName(body.name),
    p_settings: cleanSettings(body.settings),
  });
});
