import path from "node:path";
import { QueueDb } from "./db.js";
import { PostgresStore } from "./postgres.js";
import type { Store } from "./store.js";

export async function openStore(options: { dbPath?: string; databaseUrl?: string } = {}): Promise<Store> {
  const explicitUrl = options.databaseUrl?.trim();
  if (explicitUrl) return PostgresStore.open(explicitUrl);
  if (options.dbPath) return new QueueDb(options.dbPath);
  const fromEnv = process.env.DATABASE_URL?.trim();
  if (fromEnv) return PostgresStore.open(fromEnv);
  const dbPath = process.env.DB_PATH?.trim() || path.join(process.cwd(), "data", "queue.sqlite");
  return new QueueDb(dbPath);
}
