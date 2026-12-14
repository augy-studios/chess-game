// A browser's skill for online matches: a percentile in [0, 1], 1 = best, or
// null when it has no ranked history here. Worked out in the database from
// the games this client_key started (uwuchess_match_skill, migration 004);
// nothing the browser sends is trusted. Null if the function is not applied.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("uwuchess_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch {
    return null;
  }
}
