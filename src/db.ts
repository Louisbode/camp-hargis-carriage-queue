import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { META_SEED, QUEUE_SCHEMA } from "./schema.js";
import type { Store } from "./store.js";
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

export class QueueDb implements Store {
  readonly kind = "sqlite" as const;
  private readonly db: DatabaseSync;
  private chain: Promise<void> = Promise.resolve();
  private inTransaction = false;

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
    this.db.exec(QUEUE_SCHEMA);
    this.ensureContactColumns();
    for (const statement of META_SEED) this.db.exec(statement);
  }

  private enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.inTransaction) return Promise.resolve().then(fn);
    const run = this.chain.then(fn, fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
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

  async ping(): Promise<boolean> {
    try {
      await this.enqueue(() => this.db.prepare("SELECT 1 AS ok").get());
      return true;
    } catch {
      return false;
    }
  }

  transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.inTransaction = true;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // The transaction may already be closed.
        }
        throw error;
      } finally {
        this.inTransaction = false;
      }
    });
  }

  meta(key: string): Promise<string | null> {
    return this.enqueue(() => {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
    });
  }

  setMeta(key: string, value: string): Promise<void> {
    return this.enqueue(() => {
    this.db.prepare(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
    });
  }

  queueStatus(): Promise<QueueStatus> {
    return this.enqueue(() => {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get("queue_status") as
        | { value: string }
        | undefined;
      if (row?.value === "paused" || row?.value === "closed") return row.value;
      return "open";
    });
  }

  nextTicket(): Promise<number> {
    return this.enqueue(() => {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get("next_ticket") as
        | { value: string }
        | undefined;
      const ticket = Number(row?.value ?? "1");
      this.db.prepare(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run("next_ticket", String(ticket + 1));
      return ticket;
    });
  }

  insertParty(party: PartyRow): Promise<void> {
    return this.enqueue(() => {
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
    });
  }

  updateParty(
    id: string,
    fields: Partial<Pick<PartyRow, "status" | "sort_key" | "updated_at" | "ride_id">>,
  ): Promise<void> {
    return this.enqueue(() => {
      const current = this.db.prepare("SELECT * FROM parties WHERE id = ?").get(id) as PartyRow | undefined;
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
    });
  }

  partyById(id: string): Promise<PartyRow | null> {
    return this.enqueue(() => {
    const row = this.db.prepare("SELECT * FROM parties WHERE id = ?").get(id) as PartyRow | undefined;
    return row ?? null;
    });
  }

  partyByTicket(ticket: number): Promise<PartyRow | null> {
    return this.enqueue(() => {
    const row = this.db.prepare("SELECT * FROM parties WHERE ticket = ?").get(ticket) as PartyRow | undefined;
    return row ?? null;
    });
  }

  listByStatus(...statuses: PartyStatus[]): Promise<PartyRow[]> {
    if (statuses.length === 0) return Promise.resolve([]);
    return this.enqueue(() => {
    const marks = statuses.map(() => "?").join(", ");
    return this.db.prepare(
      `SELECT * FROM parties WHERE status IN (${marks}) ORDER BY sort_key ASC, ticket ASC`,
    ).all(...statuses) as unknown as PartyRow[];
    });
  }

  partiesOnRide(rideId: string): Promise<PartyRow[]> {
    return this.enqueue(() => {
    return this.db.prepare(
      "SELECT * FROM parties WHERE ride_id = ? ORDER BY ticket ASC",
    ).all(rideId) as unknown as PartyRow[];
    });
  }

  maxSortKey(): Promise<number> {
    return this.enqueue(() => {
    const row = this.db.prepare("SELECT COALESCE(MAX(sort_key), 0) AS n FROM parties").get() as { n: number };
    return row.n;
    });
  }

  minWaitingSortKey(): Promise<number | null> {
    return this.enqueue(() => {
    const row = this.db.prepare(
      "SELECT MIN(sort_key) AS n FROM parties WHERE status = 'waiting'",
    ).get() as { n: number | null };
    return row.n;
    });
  }

  insertRide(ride: RideRow): Promise<void> {
    return this.enqueue(() => {
      this.db.prepare(
        `INSERT INTO rides (id, status, created_at, departed_at, completed_at, seat_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(ride.id, ride.status, ride.created_at, ride.departed_at, ride.completed_at, ride.seat_count);
    });
  }

  updateRide(
    id: string,
    fields: Partial<Pick<RideRow, "status" | "departed_at" | "completed_at" | "seat_count">>,
  ): Promise<void> {
    return this.enqueue(() => {
      const current = this.db.prepare("SELECT * FROM rides WHERE id = ?").get(id) as RideRow | undefined;
      if (!current) return;
      const next = { ...current, ...fields };
      this.db.prepare(
        `UPDATE rides SET status = ?, departed_at = ?, completed_at = ?, seat_count = ? WHERE id = ?`,
      ).run(next.status, next.departed_at, next.completed_at, next.seat_count, id);
    });
  }

  rideById(id: string): Promise<RideRow | null> {
    return this.enqueue(() => {
      const row = this.db.prepare("SELECT * FROM rides WHERE id = ?").get(id) as RideRow | undefined;
      return row ?? null;
    });
  }

  activeRide(): Promise<RideRow | null> {
    return this.enqueue(() => {
      const row = this.db.prepare(
        "SELECT * FROM rides WHERE status IN ('boarding', 'out') ORDER BY created_at DESC LIMIT 1",
      ).get() as RideRow | undefined;
      return row ?? null;
    });
  }

  countWaiting(): Promise<{ parties: number; riders: number }> {
    return this.enqueue(() => {
      return this.db.prepare(
        "SELECT COUNT(*) AS parties, COALESCE(SUM(size), 0) AS riders FROM parties WHERE status = 'waiting'",
      ).get() as { parties: number; riders: number };
    });
  }

  countCompletedRides(): Promise<number> {
    return this.enqueue(() => {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS n FROM rides WHERE status = 'completed'",
      ).get() as { n: number };
      return row.n;
    });
  }

  ridersServed(): Promise<number> {
    return this.enqueue(() => {
      const row = this.db.prepare(
        "SELECT COALESCE(SUM(size), 0) AS n FROM parties WHERE status IN ('boarded', 'completed')",
      ).get() as { n: number };
      return row.n;
    });
  }

  /** Opt-in rows stay after a ride finishes. A full queue reset is what deletes them. */
  optedInParties(): Promise<PartyRow[]> {
    return this.enqueue(() => {
      return this.db.prepare(
        "SELECT * FROM parties WHERE email_opt_in = 1 ORDER BY created_at ASC, ticket ASC",
      ).all() as unknown as PartyRow[];
    });
  }

  insertSession(row: SessionRow): Promise<void> {
    return this.enqueue(() => {
      this.db.prepare(
        "INSERT INTO sessions (token, created_at, expires_at) VALUES (?, ?, ?)",
      ).run(row.token, row.created_at, row.expires_at);
    });
  }

  session(token: string): Promise<SessionRow | null> {
    return this.enqueue(() => {
      const row = this.db.prepare("SELECT * FROM sessions WHERE token = ?").get(token) as SessionRow | undefined;
      return row ?? null;
    });
  }

  deleteSession(token: string): Promise<void> {
    return this.enqueue(() => {
      this.db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    });
  }

  deleteExpiredSessions(nowIso: string): Promise<void> {
    return this.enqueue(() => {
      this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowIso);
    });
  }

  resetQueue(): Promise<void> {
    return this.enqueue(() => {
      this.db.prepare("DELETE FROM parties").run();
      this.db.prepare("DELETE FROM rides").run();
      const set = this.db.prepare(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      set.run("queue_status", "open");
      set.run("next_ticket", "1");
      set.run("draft_mode", "auto");
      set.run("draft_ids", "[]");
    });
  }

  async close(): Promise<void> {
    await this.chain;
    this.db.close();
  }
}
