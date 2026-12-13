import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { PartyRow, RideRow } from "./db.js";
import type { Store } from "./store.js";
import { HttpError } from "./errors.js";
import {
  estimateWait,
  loadIndexOf,
  packLoads,
  passedOverParties,
  projectedLoads,
  seatsUsed,
} from "./packing.js";
import {
  EVENT_DATE,
  EVENT_NAME,
  SEAT_CAPACITY,
  type AdminState,
  type CarriagePhase,
  type DraftMode,
  type GuestPayload,
  type PartyView,
  type PublicState,
  type QueueStatus,
} from "./shared/types.js";

const SESSION_MS = 18 * 60 * 60 * 1000;
const FAIL_LIMIT = 5;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOCK_MS = 20 * 1000;

interface FailState {
  count: number;
  resetAt: number;
  lockedUntil: number;
}

export interface QueueOptions {
  db: Store;
  pin: string;
  now: () => number;
  rideMs: number;
  onChange: () => void;
}

function pinsMatch(attempt: string, expected: string): boolean {
  const left = Buffer.from(attempt);
  const right = Buffer.from(expected);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

function minuteWord(minutes: number): string {
  return minutes === 1 ? "minute" : "minutes";
}

export function cleanName(input: unknown): string {
  if (typeof input !== "string") {
    throw new HttpError(400, "Enter a family or group name.");
  }
  const name = input.replace(/\s+/g, " ").trim();
  if (!name) throw new HttpError(400, "Enter a family or group name.");
  if (name.length > 40) throw new HttpError(400, "That name is too long. Use 40 characters or fewer.");
  if (/[\u0000-\u001f<>]/.test(name)) {
    throw new HttpError(400, "That name has characters we can't use on the sign.");
  }
  return name;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function cleanOptIn(optIn: unknown, email: unknown): { emailOptIn: boolean; email: string } {
  const wants = optIn === true || optIn === 1 || optIn === "true";
  if (!wants) return { emailOptIn: false, email: "" };
  if (email === undefined || email === null) return { emailOptIn: true, email: "" };
  if (typeof email !== "string") throw new HttpError(400, "Enter a valid email address, or leave it blank.");
  const trimmed = email.trim();
  if (!trimmed) return { emailOptIn: true, email: "" };
  if (trimmed.length > 120 || !EMAIL_PATTERN.test(trimmed)) {
    throw new HttpError(400, "Enter a valid email address, or leave it blank.");
  }
  return { emailOptIn: true, email: trimmed };
}

function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function cleanSize(input: unknown): number {
  const size = typeof input === "number" ? input : typeof input === "string" ? Number(input) : NaN;
  if (!Number.isInteger(size) || size < 1 || size > SEAT_CAPACITY) {
    throw new HttpError(
      400,
      "Party size needs to be a whole number from 1 to 6. Larger groups should split into two parties.",
    );
  }
  return size;
}

export function createQueue(options: QueueOptions) {
  const fails = new Map<string, FailState>();

  function stamp(): string {
    return new Date(options.now()).toISOString();
  }

  function rideMinutes(): number {
    return Math.max(1, Math.round(options.rideMs / 60000));
  }

  function changed(): void {
    options.onChange();
  }

  async function waitingRows(): Promise<PartyRow[]> {
    return await options.db.listByStatus("waiting");
  }

  async function draftSelection(waiting: PartyRow[]): Promise<{ mode: DraftMode; ids: string[] }> {
    const mode = await options.db.meta("draft_mode") === "manual" ? "manual" : "auto";
    if (mode === "manual") {
      let saved: unknown = [];
      try {
        saved = JSON.parse(await options.db.meta("draft_ids") || "[]");
      } catch {
        saved = [];
      }
      const ids = Array.isArray(saved)
        ? saved.filter((id): id is string => typeof id === "string" && waiting.some((party) => party.id === id))
        : [];
      const chosen = waiting.filter((party) => ids.includes(party.id));
      if (ids.length > 0 && seatsUsed(chosen) <= SEAT_CAPACITY) {
        return { mode: "manual", ids };
      }
    }
    const auto = packLoads(waiting)[0]?.map((party) => party.id) ?? [];
    return { mode: "auto", ids: auto };
  }

  function carriage(ride: RideRow | null): {
    phase: CarriagePhase;
    remainingSeconds: number | null;
    remainingMinutes: number;
    returnsAt: string | null;
  } {
    if (!ride) {
      return { phase: "available", remainingSeconds: null, remainingMinutes: 0, returnsAt: null };
    }
    if (ride.status === "boarding") {
      return { phase: "boarding", remainingSeconds: null, remainingMinutes: 0, returnsAt: null };
    }
    if (ride.status === "out" && ride.departed_at) {
      const returns = Date.parse(ride.departed_at) + options.rideMs;
      const ms = returns - options.now();
      const remainingSeconds = Math.max(0, Math.ceil(ms / 1000));
      const remainingMinutes = ms <= 0 ? 0 : Math.ceil(ms / 60000);
      return {
        phase: "out",
        remainingSeconds,
        remainingMinutes,
        returnsAt: new Date(returns).toISOString(),
      };
    }
    return { phase: "available", remainingSeconds: null, remainingMinutes: 0, returnsAt: null };
  }

  function bannerFor(status: QueueStatus, inLine: boolean): string | null {
    if (status === "paused") {
      return inLine
        ? "The line is paused for a short break. You keep your spot."
        : "The line is paused right now. Please wait for it to reopen.";
    }
    if (status === "closed") {
      return inLine
        ? "The line is closed to new families. You still have your spot."
        : "The line is closed for the night.";
    }
    return null;
  }

  async function publicState(): Promise<PublicState> {
    const status = await options.db.queueStatus();
    const counts = await options.db.countWaiting();
    const ride = await options.db.activeRide();
    const cab = carriage(ride);
    const waiting = await waitingRows();
    const draft = await draftSelection(waiting);
    const minutes = rideMinutes();
    const estimates: PublicState["estimates"] = {};
    for (let size = 1; size <= SEAT_CAPACITY; size += 1) {
      const arrival = { id: `__arrival_${size}__`, size };
      const projected = projectedLoads([...waiting, arrival], draft.mode, draft.ids);
      const index = loadIndexOf(projected.loads, arrival.id);
      const inNext = projected.nextIds.includes(arrival.id) && cab.phase !== "boarding";
      let estimate = estimateWait(index, cab.phase, cab.remainingMinutes, minutes);
      if (!inNext && estimate.upNext) {
        estimate = {
          upNext: false,
          ridesAhead: Math.max(1, estimate.ridesAhead),
          minutes: Math.max(minutes, estimate.minutes),
        };
      }
      if (inNext) {
        estimate = { ...estimate, upNext: true, ridesAhead: 0 };
      }
      estimates[String(size)] = estimate;
    }
    return {
      serverNow: stamp(),
      status,
      partiesWaiting: counts.parties,
      ridersWaiting: counts.riders,
      ridesCompleted: await options.db.countCompletedRides(),
      ridersServed: await options.db.ridersServed(),
      seatCapacity: SEAT_CAPACITY,
      rideMinutes: minutes,
      carriage: {
        phase: cab.phase,
        remainingSeconds: cab.remainingSeconds,
        returnsAt: cab.returnsAt,
      },
      estimates,
      banner: bannerFor(status, false),
      eventName: EVENT_NAME,
      eventDate: EVENT_DATE,
    };
  }

  async function viewParty(party: PartyRow): Promise<PartyView> {
    const status = await options.db.queueStatus();
    const stillWithUs = party.status === "waiting" || party.status === "boarding" || party.status === "boarded";
    let banner: string | null = null;
    if (stillWithUs) banner = bannerFor(status, true);
    else if (status === "closed" && (party.status === "skipped" || party.status === "left")) {
      banner = "The line is closed for the night.";
    }
    const base = {
      id: party.id,
      ticket: party.ticket,
      name: party.name,
      size: party.size,
      status: party.status,
      banner,
    };

    if (party.status === "boarding") {
      return {
        ...base,
        presentation: "boarding",
        ridesAhead: 0,
        estimatedMinutes: 0,
        title: "IT'S YOUR TURN",
        body: "Head to the carriage now.",
        canLeave: false,
        canRejoin: false,
      };
    }
    if (party.status === "boarded") {
      const cab = carriage(await options.db.activeRide());
      const left = cab.phase === "out" ? cab.remainingMinutes : 0;
      const extra = left > 0 ? ` About ${left} ${minuteWord(left)} left on the ride.` : "";
      return {
        ...base,
        presentation: "boarded",
        ridesAhead: null,
        estimatedMinutes: left || null,
        title: "You're aboard",
        body: `Enjoy the ride.${extra}`,
        canLeave: false,
        canRejoin: false,
      };
    }
    if (party.status === "completed") {
      return {
        ...base,
        presentation: "completed",
        ridesAhead: null,
        estimatedMinutes: null,
        title: "Ride complete",
        body: "Merry Christmas from Camp Hargis. We hope the ride was a joy.",
        canLeave: false,
        canRejoin: false,
      };
    }
    if (party.status === "skipped") {
      return {
        ...base,
        presentation: "skipped",
        ridesAhead: null,
        estimatedMinutes: null,
        title: "We missed you",
        body: "The carriage left without your party. Rejoin at the back of the line, or ask a volunteer to put you up front.",
        canLeave: false,
        canRejoin: true,
      };
    }
    if (party.status === "left") {
      return {
        ...base,
        presentation: "left",
        ridesAhead: null,
        estimatedMinutes: null,
        title: "You left the line",
        body: "Your spot was released. You can rejoin at the back if you still want a ride.",
        canLeave: false,
        canRejoin: true,
      };
    }

    const waiting = await waitingRows();
    const draft = await draftSelection(waiting);
    const cab = carriage(await options.db.activeRide());
    const projected = projectedLoads(waiting, draft.mode, draft.ids);
    const index = loadIndexOf(projected.loads, party.id);
    const selected = projected.nextIds.includes(party.id);
    let estimate = estimateWait(index, cab.phase, cab.remainingMinutes, rideMinutes());
    const upNext = selected && cab.phase !== "boarding" && estimate.upNext;
    if (!upNext && estimate.upNext) {
      estimate = {
        upNext: false,
        ridesAhead: Math.max(1, estimate.ridesAhead),
        minutes: Math.max(rideMinutes(), estimate.minutes),
      };
    }

    if (upNext) {
      const back = cab.phase === "out" ? Math.max(estimate.minutes, 1) : 0;
      const body = back > 0
        ? `Head toward the boarding area. The carriage returns in about ${back} ${minuteWord(back)}.`
        : "Head toward the boarding area.";
      return {
        ...base,
        presentation: "up_next",
        ridesAhead: 0,
        estimatedMinutes: estimate.minutes,
        title: "You're up next",
        body,
        canLeave: true,
        canRejoin: false,
      };
    }

    const rideWord = estimate.ridesAhead === 1 ? "ride" : "rides";
    return {
      ...base,
      presentation: "waiting",
      ridesAhead: estimate.ridesAhead,
      estimatedMinutes: estimate.minutes,
      title: "You're in line",
      body: `${estimate.ridesAhead} ${rideWord} ahead · about ${estimate.minutes} ${minuteWord(estimate.minutes)}.`,
      canLeave: true,
      canRejoin: false,
    };
  }

  async function guestPayload(ticket: number | null): Promise<GuestPayload> {
    const queue = await publicState();
    if (ticket === null) return { type: "guest", queue, party: null };
    const party = await options.db.partyByTicket(ticket);
    if (!party) return { type: "guest", queue, party: null, missing: true };
    return { type: "guest", queue, party: await viewParty(party) };
  }

  async function adminState(): Promise<AdminState> {
    const queue = await publicState();
    const waiting = await waitingRows();
    const draft = await draftSelection(waiting);
    const ride = await options.db.activeRide();
    const cab = carriage(ride);
    const onRide = ride
      ? (await options.db.partiesOnRide(ride.id)).filter((party) => party.status === "boarding" || party.status === "boarded")
      : [];
    const skipped = await options.db.listByStatus("skipped");
    const passed = passedOverParties(waiting, draft.ids).map((party) => ({
      ticket: party.ticket,
      name: party.name,
      size: party.size,
    }));
    const seats = seatsUsed(waiting.filter((party) => draft.ids.includes(party.id)));
    let callBlockedReason: string | null = null;
    if (ride?.status === "out") callBlockedReason = "The carriage is still out.";
    else if (ride?.status === "boarding") callBlockedReason = "A ride is already boarding.";
    else if (draft.ids.length === 0) callBlockedReason = "Add at least one party to this ride.";
    const boardingLeft = onRide.filter((party) => party.status === "boarding").length;
    const aboard = onRide.filter((party) => party.status === "boarded").length;
    let startBlockedReason: string | null = null;
    if (!ride || ride.status !== "boarding") startBlockedReason = "Call a ride before starting the timer.";
    else if (boardingLeft > 0) startBlockedReason = "Mark each party boarded or no-show before the carriage leaves.";
    else if (aboard === 0) startBlockedReason = "Nobody is aboard.";

    return {
      type: "volunteer",
      serverNow: stamp(),
      queue,
      nextLoad: {
        mode: draft.mode,
        seats,
        partyIds: draft.ids,
        passedOver: passed,
      },
      waiting: waiting.map((party) => ({
        id: party.id,
        ticket: party.ticket,
        name: party.name,
        size: party.size,
        inNextLoad: draft.ids.includes(party.id),
        minutesWaiting: Math.max(0, Math.floor((options.now() - Date.parse(party.created_at)) / 60000)),
      })),
      boarding: onRide.map((party) => ({
        id: party.id,
        ticket: party.ticket,
        name: party.name,
        size: party.size,
        status: party.status as "boarding" | "boarded",
      })),
      ride: ride && (ride.status === "boarding" || ride.status === "out")
        ? {
            id: ride.id,
            status: ride.status,
            departedAt: ride.departed_at,
            returnsAt: cab.returnsAt,
            remainingSeconds: cab.remainingSeconds,
            seats: seatsUsed(onRide),
          }
        : null,
      skipped: skipped.map((party) => ({
        id: party.id,
        ticket: party.ticket,
        name: party.name,
        size: party.size,
      })),
      canCall: callBlockedReason === null,
      callBlockedReason,
      canStartRide: startBlockedReason === null,
      startBlockedReason,
    };
  }

  async function finishRide(rideId: string): Promise<void> {
    const when = stamp();
    const parties = await options.db.partiesOnRide(rideId);
    const aboard = parties.filter((party) => party.status === "boarded");
    await options.db.updateRide(rideId, {
      status: "completed",
      completed_at: when,
      seat_count: seatsUsed(aboard),
    });
    for (const party of aboard) {
      await options.db.updateParty(party.id, { status: "completed", updated_at: when });
    }
  }

  async function reconcile(): Promise<boolean> {
    const ride = await options.db.activeRide();
    if (!ride || ride.status !== "out" || !ride.departed_at) return false;
    if (Date.parse(ride.departed_at) + options.rideMs > options.now()) return false;
    await options.db.transaction(async () => {
      await finishRide(ride.id);
    });
    return true;
  }

  async function read<T>(fn: () => Promise<T>): Promise<T> {
    if (await reconcile()) changed();
    return fn();
  }

  async function write<T>(fn: () => Promise<T>): Promise<T> {
    const due = await reconcile();
    try {
      const result = await options.db.transaction(fn);
      changed();
      return result;
    } catch (error) {
      if (due) changed();
      throw error;
    }
  }

  async function requireOpenFor(kind: "guest" | "walkup"): Promise<void> {
    const status = await options.db.queueStatus();
    if (status === "open") return;
    if (status === "paused" && kind === "walkup") return;
    if (status === "paused") {
      throw new HttpError(403, "The line is paused right now. Please wait for it to reopen.");
    }
    throw new HttpError(403, "The line is closed for the night.");
  }

  async function addParty(
    name: string,
    size: number,
    kind: "guest" | "walkup",
    contact: { emailOptIn: boolean; email: string } = { emailOptIn: false, email: "" },
  ): Promise<PartyRow> {
    await requireOpenFor(kind);
    const when = stamp();
    const ticket = await options.db.nextTicket();
    const party: PartyRow = {
      id: randomUUID(),
      ticket,
      name,
      size,
      status: "waiting",
      sort_key: ticket,
      created_at: when,
      updated_at: when,
      ride_id: null,
      email_opt_in: contact.emailOptIn ? 1 : 0,
      email: contact.email,
    };
    await options.db.insertParty(party);
    return party;
  }

  async function requireAuth(token: string | null): Promise<void> {
    if (!token) throw new HttpError(401, "Enter the volunteer PIN.");
    const session = await options.db.session(token);
    if (!session || Date.parse(session.expires_at) <= options.now()) {
      throw new HttpError(401, "That session expired. Enter the PIN again.");
    }
  }

  function assertPartyIds(expected: unknown, actual: string[]): void {
    if (!Array.isArray(expected) || expected.some((id) => typeof id !== "string")) {
      throw new HttpError(400, "Review the load and try again.");
    }
    const left = [...expected].sort();
    const right = [...actual].sort();
    if (left.length !== right.length || left.some((id, index) => id !== right[index])) {
      throw new HttpError(409, "The line changed. Review the load and call again.");
    }
  }

  return {
    reconcile,
    async publicState(): Promise<PublicState> {
      return read(publicState);
    },
    async guestPayload(ticket: number | null): Promise<GuestPayload> {
      return read(() => guestPayload(ticket));
    },
    async adminState(token: string | null): Promise<AdminState> {
      await requireAuth(token);
      return read(adminState);
    },
    async signup(name: unknown, size: unknown, emailOptIn?: unknown, email?: unknown): Promise<GuestPayload> {
      const clean = cleanName(name);
      const seats = cleanSize(size);
      const contact = cleanOptIn(emailOptIn, email);
      const party = await write(async () => addParty(clean, seats, "guest", contact));
      return guestPayload(party.ticket);
    },
    async exportOptInCsv(token: string | null): Promise<string> {
      await requireAuth(token);
      const parties = await read(async () => options.db.optedInParties());
      const lines = ["Name,Email,Party Size,Timestamp"];
      for (const party of parties) {
        lines.push([
          csvCell(party.name),
          csvCell(party.email),
          party.size,
          csvCell(party.created_at),
        ].join(","));
      }
      return `${lines.join("\r\n")}\r\n`;
    },
    async walkup(token: string | null, name: unknown, size: unknown): Promise<AdminState> {
      await requireAuth(token);
      const clean = cleanName(name);
      const seats = cleanSize(size);
      await write(async () => addParty(clean, seats, "walkup"));
      return adminState();
    },
    async leave(ticket: number): Promise<GuestPayload> {
      await write(async () => {
        const party = await options.db.partyByTicket(ticket);
        if (!party) throw new HttpError(404, "We can't find that ticket.");
        if (party.status !== "waiting") {
          throw new HttpError(409, "Only a waiting party can leave the line.");
        }
        await options.db.updateParty(party.id, { status: "left", updated_at: stamp(), ride_id: null });
      });
      return guestPayload(ticket);
    },
    async rejoin(ticket: number): Promise<GuestPayload> {
      await write(async () => {
        const status = await options.db.queueStatus();
        if (status === "closed") throw new HttpError(403, "The line is closed for the night.");
        const party = await options.db.partyByTicket(ticket);
        if (!party) throw new HttpError(404, "We can't find that ticket.");
        if (party.status !== "left" && party.status !== "skipped") {
          throw new HttpError(409, "This ticket is already in the queue.");
        }
        const sortKey = await options.db.maxSortKey() + 1;
        await options.db.updateParty(party.id, { status: "waiting", sort_key: sortKey, updated_at: stamp(), ride_id: null });
      });
      return guestPayload(ticket);
    },
    async login(pinAttempt: unknown, ip: string): Promise<string> {
      const now = options.now();
      const state = fails.get(ip);
      if (state && state.lockedUntil > now) {
        throw new HttpError(429, "Too many tries. Wait a moment and try the PIN again.");
      }
      const attempt = typeof pinAttempt === "string" ? pinAttempt.trim() : "";
      if (!pinsMatch(attempt, options.pin)) {
        const fresh = !state || state.resetAt < now;
        const count = (fresh ? 0 : state.count) + 1;
        fails.set(ip, {
          count,
          resetAt: fresh ? now + FAIL_WINDOW_MS : state.resetAt,
          lockedUntil: count >= FAIL_LIMIT ? now + LOCK_MS : 0,
        });
        throw new HttpError(401, "That PIN is not right.");
      }
      fails.delete(ip);
      const token = randomBytes(32).toString("hex");
      const created = stamp();
      await options.db.deleteExpiredSessions(created);
      await options.db.insertSession({
        token,
        created_at: created,
        expires_at: new Date(now + SESSION_MS).toISOString(),
      });
      return token;
    },
    async logout(token: string | null): Promise<void> {
      if (token) await options.db.deleteSession(token);
    },
    async setLoad(token: string | null, ids: unknown): Promise<AdminState> {
      await requireAuth(token);
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
        throw new HttpError(400, "Choose parties from the waiting line.");
      }
      await write(async () => {
        const waiting = await waitingRows();
        const unique = [...new Set(ids as string[])];
        const chosen = unique.map((id) => {
          const party = waiting.find((item) => item.id === id);
          if (!party) throw new HttpError(400, "That party is not waiting.");
          return party;
        });
        if (seatsUsed(chosen) > SEAT_CAPACITY) {
          throw new HttpError(400, "That is more than 6 seats. Remove someone or split the load.");
        }
        if (chosen.length === 0) {
          await options.db.setMeta("draft_mode", "auto");
          await options.db.setMeta("draft_ids", "[]");
          return;
        }
        await options.db.setMeta("draft_mode", "manual");
        await options.db.setMeta("draft_ids", JSON.stringify(chosen.map((party) => party.id)));
      });
      return adminState();
    },
    async useSuggestion(token: string | null): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        await options.db.setMeta("draft_mode", "auto");
        await options.db.setMeta("draft_ids", "[]");
      });
      return adminState();
    },
    async callNext(token: string | null, expectedIds: unknown): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const ride = await options.db.activeRide();
        if (ride?.status === "out") throw new HttpError(409, "The carriage is still out.");
        if (ride?.status === "boarding") throw new HttpError(409, "A ride is already boarding.");
        const waiting = await waitingRows();
        const draft = await draftSelection(waiting);
        if (draft.ids.length === 0) throw new HttpError(400, "Add at least one party to this ride.");
        assertPartyIds(expectedIds, draft.ids);
        const chosen = waiting.filter((party) => draft.ids.includes(party.id));
        const rideId = randomUUID();
        const when = stamp();
        await options.db.insertRide({
          id: rideId,
          status: "boarding",
          created_at: when,
          departed_at: null,
          completed_at: null,
          seat_count: seatsUsed(chosen),
        });
        for (const party of chosen) {
          await options.db.updateParty(party.id, { status: "boarding", ride_id: rideId, updated_at: when });
        }
        await options.db.setMeta("draft_mode", "auto");
        await options.db.setMeta("draft_ids", "[]");
      });
      return adminState();
    },
    async markBoarded(token: string | null, id: string): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const party = await options.db.partyById(id);
        if (!party || party.status !== "boarding") {
          throw new HttpError(409, "That party is not boarding.");
        }
        await options.db.updateParty(party.id, { status: "boarded", updated_at: stamp() });
      });
      return adminState();
    },
    async markNoShow(token: string | null, id: string): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const party = await options.db.partyById(id);
        const ride = party?.ride_id ? await options.db.rideById(party.ride_id) : null;
        if (!party || !ride || ride.status !== "boarding") {
          throw new HttpError(409, "That party is not at the carriage.");
        }
        if (party.status !== "boarding" && party.status !== "boarded") {
          throw new HttpError(409, "That party is not at the carriage.");
        }
        const when = stamp();
        await options.db.updateParty(party.id, { status: "skipped", updated_at: when, ride_id: null });
        const rest = (await options.db.partiesOnRide(ride.id)).filter((item) => item.status === "boarding" || item.status === "boarded");
        if (rest.length === 0) {
          await options.db.updateRide(ride.id, { status: "cancelled", completed_at: when, seat_count: 0 });
        }
      });
      return adminState();
    },
    async restore(token: string | null, id: string): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const party = await options.db.partyById(id);
        if (!party || party.status !== "skipped") {
          throw new HttpError(409, "Only a skipped party can be restored to the front.");
        }
        const min = await options.db.minWaitingSortKey();
        const sortKey = min === null ? party.sort_key : min - 1;
        await options.db.updateParty(party.id, {
          status: "waiting",
          sort_key: sortKey,
          updated_at: stamp(),
          ride_id: null,
        });
      });
      return adminState();
    },
    async startRide(token: string | null): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const ride = await options.db.activeRide();
        if (!ride || ride.status !== "boarding") {
          throw new HttpError(409, "Call a ride before starting the timer.");
        }
        const parties = await options.db.partiesOnRide(ride.id);
        const still = parties.filter((party) => party.status === "boarding");
        const aboard = parties.filter((party) => party.status === "boarded");
        if (still.length > 0) {
          throw new HttpError(400, "Mark each party boarded or no-show before the carriage leaves.");
        }
        if (aboard.length === 0) throw new HttpError(400, "Nobody is aboard.");
        await options.db.updateRide(ride.id, {
          status: "out",
          departed_at: stamp(),
          seat_count: seatsUsed(aboard),
        });
      });
      return adminState();
    },
    async carriageBack(token: string | null): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const ride = await options.db.activeRide();
        if (!ride) throw new HttpError(409, "The carriage is already here.");
        if (ride.status === "boarding") {
          throw new HttpError(409, "Start the ride before marking the carriage back.");
        }
        await finishRide(ride.id);
      });
      return adminState();
    },
    async setQueueStatus(token: string | null, status: QueueStatus): Promise<AdminState> {
      await requireAuth(token);
      await write(async () => {
        const current = await options.db.queueStatus();
        if (status === "paused" && current === "closed") {
          throw new HttpError(409, "Reopen the line before pausing it.");
        }
        await options.db.setMeta("queue_status", status);
      });
      return adminState();
    },
    async reset(token: string | null, confirm: unknown): Promise<AdminState> {
      await requireAuth(token);
      if (confirm !== true) throw new HttpError(400, "Confirm the reset to clear the queue.");
      await write(async () => options.db.resetQueue());
      return adminState();
    },
  };
}

export type QueueService = ReturnType<typeof createQueue>;
