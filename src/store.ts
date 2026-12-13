import type { PartyRow, RideRow, SessionRow } from "./db.js";
import type { PartyStatus, QueueStatus } from "./shared/types.js";

export type StoreKind = "sqlite" | "postgres";

export interface Store {
  readonly kind: StoreKind;
  ping(): Promise<boolean>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  meta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  queueStatus(): Promise<QueueStatus>;
  nextTicket(): Promise<number>;
  insertParty(party: PartyRow): Promise<void>;
  updateParty(
    id: string,
    fields: Partial<Pick<PartyRow, "status" | "sort_key" | "updated_at" | "ride_id">>,
  ): Promise<void>;
  partyById(id: string): Promise<PartyRow | null>;
  partyByTicket(ticket: number): Promise<PartyRow | null>;
  listByStatus(...statuses: PartyStatus[]): Promise<PartyRow[]>;
  partiesOnRide(rideId: string): Promise<PartyRow[]>;
  maxSortKey(): Promise<number>;
  minWaitingSortKey(): Promise<number | null>;
  insertRide(ride: RideRow): Promise<void>;
  updateRide(
    id: string,
    fields: Partial<Pick<RideRow, "status" | "departed_at" | "completed_at" | "seat_count">>,
  ): Promise<void>;
  rideById(id: string): Promise<RideRow | null>;
  activeRide(): Promise<RideRow | null>;
  countWaiting(): Promise<{ parties: number; riders: number }>;
  countCompletedRides(): Promise<number>;
  ridersServed(): Promise<number>;
  optedInParties(): Promise<PartyRow[]>;
  insertSession(row: SessionRow): Promise<void>;
  session(token: string): Promise<SessionRow | null>;
  deleteSession(token: string): Promise<void>;
  deleteExpiredSessions(nowIso: string): Promise<void>;
  resetQueue(): Promise<void>;
  close(): Promise<void>;
}
