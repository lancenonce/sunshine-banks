import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// Loaded with require: Vitest 2 doesn't know node:sqlite is a built-in and fails an ESM import.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/**
 * The API's read model in SQLite (node:sqlite, built into Node 24: no native install).
 * Bodies are JSON so the TypeScript types stay the source of truth; keys are real columns.
 */
export type Db = DatabaseSyncType;

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS quotes (
  quote_id   TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  body       TEXT NOT NULL
);
-- One row per site per closed billing month: the raw meter totals, so PR/W can be recomputed.
CREATE TABLE IF NOT EXISTS site_months (
  site_id     TEXT    NOT NULL,
  idx         INTEGER NOT NULL,
  pv_ws       REAL    NOT NULL,
  covered_sec REAL    NOT NULL,
  self_wh     REAL    NOT NULL,
  PRIMARY KEY (site_id, idx)
);
CREATE TABLE IF NOT EXISTS agreements (
  agreement_id TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL,
  terms        TEXT NOT NULL,
  state        TEXT NOT NULL
);
-- Work cards (visible work): what a tool did and the numbers behind it. hash = sha256 of body.
CREATE TABLE IF NOT EXISTS work_cards (
  card_id    TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  requester  TEXT,
  tool       TEXT NOT NULL,
  hash       TEXT NOT NULL,
  body       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_card_refs (
  ref     TEXT NOT NULL,
  card_id TEXT NOT NULL,
  PRIMARY KEY (ref, card_id)
);
-- Editable memory: one row per version per chat user. hash = sha256 of the rendered markdown.
CREATE TABLE IF NOT EXISTS memory_versions (
  requester  TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  created_at TEXT    NOT NULL,
  hash       TEXT    NOT NULL,
  body       TEXT    NOT NULL,
  reason     TEXT    NOT NULL,
  changes    TEXT    NOT NULL,
  PRIMARY KEY (requester, version)
);
-- Pricing-fact changes waiting for the user's confirm tap.
CREATE TABLE IF NOT EXISTS memory_pending (
  pending_id   TEXT PRIMARY KEY,
  requester    TEXT    NOT NULL,
  base_version INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  changes      TEXT    NOT NULL
);
-- Quote acceptances waiting for (or decided by) the admin group. Body holds the full record.
CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  quote_id    TEXT NOT NULL,
  requester   TEXT NOT NULL,
  status      TEXT NOT NULL,
  body        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agreement_epochs (
  agreement_id TEXT    NOT NULL,
  k            INTEGER NOT NULL,
  body         TEXT    NOT NULL,
  PRIMARY KEY (agreement_id, k)
);
CREATE TABLE IF NOT EXISTS chain_loans (
  quote_id    TEXT PRIMARY KEY,
  requester   TEXT NOT NULL,
  loan_id     INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  body        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pool_admissions (
  proposal_id INTEGER NOT NULL,
  requester   TEXT NOT NULL,
  address     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  body        TEXT NOT NULL
);
`;

/** Opens (and migrates) the database. No path = in-memory, for tests. */
export function openDb(path?: string): Db {
  if (path) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path ?? ":memory:");
  db.exec(SCHEMA);
  return db;
}

/** Runs fn in one transaction. */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
