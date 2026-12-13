import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PartyStatus, QueueStatus } from "./shared/types.js";

export interface PartyRow {
  id: string;
  ticket: number;
  name: string;
  size: number;
  status: PartyStatus;
  sort_key: number;
  created_at: string;
  updated_at: string;
  ride_id: string | null;
  email_opt_in: number;
  email: string;
}

export interface RideRow {
  id: string;
  status: "boarding" | "out" | "completed" | "cancelled";
  created_at: string;
  departed_at: string | null;
  completed_at: string | null;
  seat_count: number;
}

export interface SessionRow {
  token: string;
  created_at: string;
  expires_at: string;
}

const SCHEMA = `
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

export class QueueDb {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 3000");
    this.db.exec("PRAGMA foreign_keys = ON");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.db.exec(SCHEMA);
    this.ensureContactColumns();
    this.seed();
  }

  /** Keep opted-in addresses on databases created before the contact columns existed. */
  private ensureContactColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(parties)").all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has("email_opt_in")) {
      this.db.exec("ALTER TABLE parties ADD COLUMN email_opt_in INTEGER NOT NULL DEFAULT 0");
    }
    if (!names.has("email")) {
      this.db.exec("ALTER TABLE parties ADD COLUMN email TEXT NOT NULL DEFAULT ''");
    }
  }

  private seed(): void {
    const insert = this.db.prepare(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
    );
    insert.run("queue_status", "open");
    insert.run("next_ticket", "1");
    insert.run("draft_mode", "auto");
    insert.run("draft_ids", "[]");
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already be closed.
      }
      throw error;
    }
  }

  meta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }

  queueStatus(): QueueStatus {
    const value = this.meta("queue_status");
    if (value === "paused" || value === "closed") return value;
    return "open";
  }

  nextTicket(): number {
    const ticket = Number(this.meta("next_ticket") ?? "1");
    this.setMeta("next_ticket", String(ticket + 1));
    return ticket;
  }

  insertParty(party: PartyRow): void {
    this.db.prepare(
      `INSERT INTO parties (
         id, ticket, name, size, status, sort_key, created_at, updated_at, ride_id, email_opt_in, email
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      party.id,
      party.ticket,
      party.name,
      party.size,
      party.status,
      party.sort_key,
      party.created_at,
      party.updated_at,
      party.ride_id,
      party.email_opt_in,
      party.email,
    );
  }

  updateParty(
    id: string,
    fields: Partial<Pick<PartyRow, "status" | "sort_key" | "updated_at" | "ride_id">>,
  ): void {
    const current = this.partyById(id);
    if (!current) return;
    const next: PartyRow = {
      ...current,
      ...fields,
      ride_id: fields.ride_id === undefined ? current.ride_id : fields.ride_id,
    };
    this.db.prepare(
      `UPDATE parties
       SET status = ?, sort_key = ?, updated_at = ?, ride_id = ?
       WHERE id = ?`,
    ).run(next.status, next.sort_key, next.updated_at, next.ride_id, id);
  }

  partyById(id: string): PartyRow | null {
    const row = this.db.prepare("SELECT * FROM parties WHERE id = ?").get(id) as PartyRow | undefined;
    return row ?? null;
  }

  partyByTicket(ticket: number): PartyRow | null {
    const row = this.db.prepare("SELECT * FROM parties WHERE ticket = ?").get(ticket) as PartyRow | undefined;
    return row ?? null;
  }

  listByStatus(...statuses: PartyStatus[]): PartyRow[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    return this.db.prepare(
      `SELECT * FROM parties WHERE status IN (${marks}) ORDER BY sort_key ASC, ticket ASC`,
    ).all(...statuses) as unknown as PartyRow[];
  }

  partiesOnRide(rideId: string): PartyRow[] {
    return this.db.prepare(
      "SELECT * FROM parties WHERE ride_id = ? ORDER BY ticket ASC",
    ).all(rideId) as unknown as PartyRow[];
  }

  maxSortKey(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(sort_key), 0) AS n FROM parties").get() as { n: number };
    return row.n;
  }

  minWaitingSortKey(): number | null {
    const row = this.db.prepare(
      "SELECT MIN(sort_key) AS n FROM parties WHERE status = 'waiting'",
    ).get() as { n: number | null };
    return row.n;
  }

  insertRide(ride: RideRow): void {
    this.db.prepare(
      `INSERT INTO rides (id, status, created_at, departed_at, completed_at, seat_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(ride.id, ride.status, ride.created_at, ride.departed_at, ride.completed_at, ride.seat_count);
  }

  updateRide(
    id: string,
    fields: Partial<Pick<RideRow, "status" | "departed_at" | "completed_at" | "seat_count">>,
  ): void {
    const current = this.rideById(id);
    if (!current) return;
    const next = { ...current, ...fields };
    this.db.prepare(
      `UPDATE rides SET status = ?, departed_at = ?, completed_at = ?, seat_count = ? WHERE id = ?`,
    ).run(next.status, next.departed_at, next.completed_at, next.seat_count, id);
  }

  rideById(id: string): RideRow | null {
    const row = this.db.prepare("SELECT * FROM rides WHERE id = ?").get(id) as RideRow | undefined;
    return row ?? null;
  }

  activeRide(): RideRow | null {
    const row = this.db.prepare(
      "SELECT * FROM rides WHERE status IN ('boarding', 'out') ORDER BY created_at DESC LIMIT 1",
    ).get() as RideRow | undefined;
    return row ?? null;
  }

  countWaiting(): { parties: number; riders: number } {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS parties, COALESCE(SUM(size), 0) AS riders FROM parties WHERE status = 'waiting'",
    ).get() as { parties: number; riders: number };
    return row;
  }

  countCompletedRides(): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM rides WHERE status = 'completed'",
    ).get() as { n: number };
    return row.n;
  }

  ridersServed(): number {
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(size), 0) AS n FROM parties WHERE status IN ('boarded', 'completed')",
    ).get() as { n: number };
    return row.n;
  }

  /** Opt-in rows stay after a ride finishes. A full queue reset is what deletes them. */
  optedInParties(): PartyRow[] {
    return this.db.prepare(
      "SELECT * FROM parties WHERE email_opt_in = 1 ORDER BY created_at ASC, ticket ASC",
    ).all() as unknown as PartyRow[];
  }

  insertSession(row: SessionRow): void {
    this.db.prepare(
      "INSERT INTO sessions (token, created_at, expires_at) VALUES (?, ?, ?)",
    ).run(row.token, row.created_at, row.expires_at);
  }

  session(token: string): SessionRow | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE token = ?").get(token) as SessionRow | undefined;
    return row ?? null;
  }

  deleteSession(token: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }

  deleteExpiredSessions(nowIso: string): void {
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowIso);
  }

  resetQueue(): void {
    this.db.prepare("DELETE FROM parties").run();
    this.db.prepare("DELETE FROM rides").run();
    this.setMeta("queue_status", "open");
    this.setMeta("next_ticket", "1");
    this.setMeta("draft_mode", "auto");
    this.setMeta("draft_ids", "[]");
  }

  close(): void {
    this.db.close();
  }
}
