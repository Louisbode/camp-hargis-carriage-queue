/** Shared table definitions. Both backends create these on startup. */
export const QUEUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS parties (
  id TEXT PRIMARY KEY,
  ticket INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 6),
  status TEXT NOT NULL,
  sort_key INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ride_id TEXT,
  email_opt_in INTEGER NOT NULL DEFAULT 0,
  email TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS rides (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  departed_at TEXT,
  completed_at TEXT,
  seat_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_parties_status_sort ON parties(status, sort_key, ticket);
CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status);
`;

export const POSTGRES_COLUMN_GUARDS = `
ALTER TABLE parties ADD COLUMN IF NOT EXISTS email_opt_in INTEGER NOT NULL DEFAULT 0;
ALTER TABLE parties ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE rides ADD COLUMN IF NOT EXISTS departed_at TEXT;
`;

export const META_SEED = [
  "INSERT INTO meta(key, value) VALUES ('queue_status', 'open') ON CONFLICT(key) DO NOTHING",
  "INSERT INTO meta(key, value) VALUES ('next_ticket', '1') ON CONFLICT(key) DO NOTHING",
  "INSERT INTO meta(key, value) VALUES ('draft_mode', 'auto') ON CONFLICT(key) DO NOTHING",
  "INSERT INTO meta(key, value) VALUES ('draft_ids', '[]') ON CONFLICT(key) DO NOTHING",
];

export interface SqlRunner {
  (sql: string): Promise<unknown>;
}

export function sqlStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Runs the idempotent startup SQL. Safe on an empty database and on one that already has tables. */
export async function initializeSchema(run: SqlRunner, dialect: "sqlite" | "postgres"): Promise<void> {
  for (const statement of sqlStatements(QUEUE_SCHEMA)) await run(statement);
  if (dialect === "postgres") {
    for (const statement of sqlStatements(POSTGRES_COLUMN_GUARDS)) await run(statement);
  }
  for (const statement of META_SEED) await run(statement);
}
