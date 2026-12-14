// An online match remembered for this tab, so a reload reopens it as an
// ordinary party under the same code (sessionStorage, 15 minutes). No DOM
// here: multiplayer.js stores and reads it, scripts/test-resume.mjs tests it.

import { isValidCode, normaliseCode } from "./net.js";
import { validTime } from "./clock.js";

export const ONLINE_KEY = "uwuchess.onlineMatch";
export const ONLINE_MAX_AGE_MS = 15 * 60 * 1000;

// The host's options, rebuilt field by field from whatever was stored.
function cleanPlan(p) {
  if (!p || typeof p !== "object") return null;
  if (p.players === 4) {
    if (!(p.side === null || [0, 1, 2, 3].includes(p.side))) return null;
    return {
      players: 4,
      teams: p.teams === true,
      level: Number.isInteger(p.level) && p.level >= 1 && p.level <= 5 ? p.level : 3,
      side: p.side,
      time: validTime(p.time ?? null) ? p.time ?? null : null,
    };
  }
  if (!(p.side === null || p.side === "w" || p.side === "b")) return null;
  return {
    seed: null,
    variant: p.variant === "STD" ? "STD" : "960",
    side: p.side,
    time: validTime(p.time ?? null) ? p.time ?? null : null,
  };
}

// What to remember when a match forms.
export function packOnline({ role, code, size, plan }, now = Date.now()) {
  return JSON.stringify({ role, code, size, plan: role === "host" ? plan : null, ts: now });
}

// The remembered match, or null when there is none, it is damaged, or it is
// too old.
export function unpackOnline(raw, now = Date.now()) {
  let r;
  try {
    r = JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
  if (!r || typeof r !== "object") return null;
  if (r.role !== "host" && r.role !== "guest") return null;
  if (typeof r.code !== "string" || normaliseCode(r.code) !== r.code || !isValidCode(r.code)) return null;
  if (!Number.isInteger(r.size) || r.size < 2 || r.size > 4) return null;
  if (!Number.isFinite(r.ts) || now - r.ts > ONLINE_MAX_AGE_MS || r.ts - now > 60000) return null;
  const plan = r.role === "host" ? cleanPlan(r.plan) : null;
  if (r.role === "host" && !plan) return null;
  return { role: r.role, code: r.code, size: r.size, plan, ts: r.ts };
}
