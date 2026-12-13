import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { PartyRow, RideRow, SessionRow } from "./db.js";
import { pgConnection, toPostgresPlaceholders } from "./pg-config.js";
import { initializeSchema } from "./schema.js";
import type { Store } from "./store.js";
import type { PartyStatus, QueueStatus } from "./shared/types.js";

const { Pool } = pg;

function asNumber(value: unknown): number {
  return Number(value);
}

function asParty(row: PartyRow): PartyRow {
  return {
    ...row,
    ticket: asNumber(row.ticket),
    size: asNumber(row.size),
    sort_key: asNumber(row.sort_key),
    email_opt_in: asNumber(row.email_opt_in),
    email: row.email ?? "",
    ride_id: row.ride_id ?? null,
  };
}

function asRide(row: RideRow): RideRow {
  return { ...row, seat_count: asNumber(row.seat_count) };
}

export class PostgresStore implements Store {
  readonly kind = "postgres" as const;
  private readonly clients = new AsyncLocalStorage<pg.PoolClient>();

  private constructor(private readonly pool: pg.Pool) {}

  static async open(connectionString: string): Promise<PostgresStore> {
    const config = pgConnection(connectionString);
    const pool = new Pool({
      connectionString: config.connectionString,
      ssl: config.ssl,
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on("error", (error: Error) => {
      console.error("Postgres connection error", error);
    });
    const store = new PostgresStore(pool);
    await initializeSchema(async (sql) => {
      await pool.query(sql);
    }, "postgres");
    return store;
  }

  private runner(): pg.Pool | pg.PoolClient {
    return this.clients.getStore() ?? this.pool;
  }

  private async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.runner().query(toPostgresPlaceholders(sql), params);
    return result.rows as T[];
  }

  private async one<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await this.clients.run(client, fn);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The transaction may already be closed.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async meta(key: string): Promise<string | null> {
    const row = await this.one<{ value: string }>("SELECT value FROM meta WHERE key = ?", [key]);
    return row?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.query(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, value],
    );
  }

  async queueStatus(): Promise<QueueStatus> {
    const value = await this.meta("queue_status");
    if (value === "paused" || value === "closed") return value;
    return "open";
  }

  async nextTicket(): Promise<number> {
    const allocate = async () => {
      const ticket = Number((await this.meta("next_ticket")) ?? "1");
      await this.setMeta("next_ticket", String(ticket + 1));
      return ticket;
    };
    if (this.clients.getStore()) return allocate();
    return this.transaction(allocate);
  }

  async insertParty(party: PartyRow): Promise<void> {
    await this.query(
      `INSERT INTO parties (
         id, ticket, name, size, status, sort_key, created_at, updated_at, ride_id, email_opt_in, email
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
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
      ],
    );
  }

  async updateParty(
    id: string,
    fields: Partial<Pick<PartyRow, "status" | "sort_key" | "updated_at" | "ride_id">>,
  ): Promise<void> {
    const current = await this.partyById(id);
    if (!current) return;
    const next: PartyRow = {
      ...current,
      ...fields,
      ride_id: fields.ride_id === undefined ? current.ride_id : fields.ride_id,
    };
    await this.query(
      `UPDATE parties SET status = ?, sort_key = ?, updated_at = ?, ride_id = ? WHERE id = ?`,
      [next.status, next.sort_key, next.updated_at, next.ride_id, id],
    );
  }

  async partyById(id: string): Promise<PartyRow | null> {
    const row = await this.one<PartyRow>("SELECT * FROM parties WHERE id = ?", [id]);
    return row ? asParty(row) : null;
  }

  async partyByTicket(ticket: number): Promise<PartyRow | null> {
    const row = await this.one<PartyRow>("SELECT * FROM parties WHERE ticket = ?", [ticket]);
    return row ? asParty(row) : null;
  }

  async listByStatus(...statuses: PartyStatus[]): Promise<PartyRow[]> {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    const rows = await this.query<PartyRow>(
      `SELECT * FROM parties WHERE status IN (${marks}) ORDER BY sort_key ASC, ticket ASC`,
      statuses,
    );
    return rows.map(asParty);
  }

  async partiesOnRide(rideId: string): Promise<PartyRow[]> {
    const rows = await this.query<PartyRow>(
      "SELECT * FROM parties WHERE ride_id = ? ORDER BY ticket ASC",
      [rideId],
    );
    return rows.map(asParty);
  }

  async maxSortKey(): Promise<number> {
    const row = await this.one<{ n: number }>("SELECT COALESCE(MAX(sort_key), 0) AS n FROM parties");
    return asNumber(row?.n ?? 0);
  }

  async minWaitingSortKey(): Promise<number | null> {
    const row = await this.one<{ n: number | null }>(
      "SELECT MIN(sort_key) AS n FROM parties WHERE status = 'waiting'",
    );
    return row?.n === null || row?.n === undefined ? null : asNumber(row.n);
  }

  async insertRide(ride: RideRow): Promise<void> {
    await this.query(
      `INSERT INTO rides (id, status, created_at, departed_at, completed_at, seat_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [ride.id, ride.status, ride.created_at, ride.departed_at, ride.completed_at, ride.seat_count],
    );
  }

  async updateRide(
    id: string,
    fields: Partial<Pick<RideRow, "status" | "departed_at" | "completed_at" | "seat_count">>,
  ): Promise<void> {
    const current = await this.rideById(id);
    if (!current) return;
    const next = { ...current, ...fields };
    await this.query(
      "UPDATE rides SET status = ?, departed_at = ?, completed_at = ?, seat_count = ? WHERE id = ?",
      [next.status, next.departed_at, next.completed_at, next.seat_count, id],
    );
  }

  async rideById(id: string): Promise<RideRow | null> {
    const row = await this.one<RideRow>("SELECT * FROM rides WHERE id = ?", [id]);
    return row ? asRide(row) : null;
  }

  async activeRide(): Promise<RideRow | null> {
    const row = await this.one<RideRow>(
      "SELECT * FROM rides WHERE status IN ('boarding', 'out') ORDER BY created_at DESC LIMIT 1",
    );
    return row ? asRide(row) : null;
  }

  async countWaiting(): Promise<{ parties: number; riders: number }> {
    const row = await this.one<{ parties: number; riders: number }>(
      "SELECT COUNT(*) AS parties, COALESCE(SUM(size), 0) AS riders FROM parties WHERE status = 'waiting'",
    );
    return { parties: asNumber(row?.parties ?? 0), riders: asNumber(row?.riders ?? 0) };
  }

  async countCompletedRides(): Promise<number> {
    const row = await this.one<{ n: number }>("SELECT COUNT(*) AS n FROM rides WHERE status = 'completed'");
    return asNumber(row?.n ?? 0);
  }

  async ridersServed(): Promise<number> {
    const row = await this.one<{ n: number }>(
      "SELECT COALESCE(SUM(size), 0) AS n FROM parties WHERE status IN ('boarded', 'completed')",
    );
    return asNumber(row?.n ?? 0);
  }

  async optedInParties(): Promise<PartyRow[]> {
    const rows = await this.query<PartyRow>(
      "SELECT * FROM parties WHERE email_opt_in = 1 ORDER BY created_at ASC, ticket ASC",
    );
    return rows.map(asParty);
  }

  async insertSession(row: SessionRow): Promise<void> {
    await this.query(
      "INSERT INTO sessions (token, created_at, expires_at) VALUES (?, ?, ?)",
      [row.token, row.created_at, row.expires_at],
    );
  }

  async session(token: string): Promise<SessionRow | null> {
    return this.one<SessionRow>("SELECT * FROM sessions WHERE token = ?", [token]);
  }

  async deleteSession(token: string): Promise<void> {
    await this.query("DELETE FROM sessions WHERE token = ?", [token]);
  }

  async deleteExpiredSessions(nowIso: string): Promise<void> {
    await this.query("DELETE FROM sessions WHERE expires_at < ?", [nowIso]);
  }

  async resetQueue(): Promise<void> {
    await this.query("DELETE FROM parties");
    await this.query("DELETE FROM rides");
    await this.setMeta("queue_status", "open");
    await this.setMeta("next_ticket", "1");
    await this.setMeta("draft_mode", "auto");
    await this.setMeta("draft_ids", "[]");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
