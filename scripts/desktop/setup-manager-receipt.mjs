import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function regular(file) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(file) !== file) return;
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}

function identity(file) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { if (!regular(file + suffix)) return; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return regular(file);
}

// Read only the keyed admission from the serving Hermes profile. A dedicated gateway
// identifies its own profile as default. A multiplexed gateway uses the named prefix.
export function readNativeTurn(home, query, gateway, dedicated) {
  try {
    const file = join(home, "runs_idempotency.db");
    const before = identity(file);
    if (!before) return;
    const scope = createHash("sha256").update(dedicated ? "default" : query.profile)
      .update("\0").update(gateway).digest("hex");
    const db = new DatabaseSync(file, { readOnly: true, timeout: 250 });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
      if (db.prepare("SELECT type FROM sqlite_schema WHERE name='run_idempotency'").get()?.type !== "table") return;
      const rows = db.prepare(`SELECT fingerprint, run_id, json_extract(status_json, '$.run_id') AS owner,
        json_extract(status_json, '$.session_id') AS session FROM run_idempotency
        WHERE scope=? AND idempotency_key=? LIMIT 2`).all(scope, query.idempotencyKey);
      const row = rows[0];
      if (rows.length === 1 && row.fingerprint === query.fingerprint && row.session === query.nativeSession &&
          typeof row.run_id === "string" && row.owner === row.run_id && identity(file) === before) return row.run_id;
    } finally { db.close(); }
  } catch { /* Missing, busy, changed or incompatible receipts never establish admission. */ }
}
