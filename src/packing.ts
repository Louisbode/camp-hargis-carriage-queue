import { SEAT_CAPACITY, type CarriagePhase, type DraftMode, type Estimate } from "./shared/types.js";

export interface Packable {
  id: string;
  size: number;
}

/**
 * Pack a FIFO line into 6-seat carriage loads.
 * Each load walks the remaining line and takes a party when those riders
 * fit. A party that does not fit stays in order for a later load, which
 * lets a later smaller party fill the open seats (a 4, then a 3, then a 2
 * becomes 4+2, and the 3 leads the next ride). Volunteers can override.
 */
export function packLoads<T extends Packable>(parties: readonly T[]): T[][] {
  const loads: T[][] = [];
  let rest = parties.filter((party) => party.size >= 1 && party.size <= SEAT_CAPACITY);
  let spins = 0;
  while (rest.length > 0 && spins <= parties.length) {
    spins += 1;
    const load: T[] = [];
    let seats = 0;
    for (const party of rest) {
      if (seats + party.size <= SEAT_CAPACITY) {
        load.push(party);
        seats += party.size;
      }
    }
    if (load.length === 0) break;
    loads.push(load);
    const taken = new Set(load.map((party) => party.id));
    rest = rest.filter((party) => !taken.has(party.id));
  }
  return loads;
}

export function projectedLoads<T extends Packable>(
  parties: readonly T[],
  mode: DraftMode,
  manualIds: readonly string[],
): { loads: T[][]; nextIds: string[] } {
  if (mode === "manual" && manualIds.length > 0) {
    const selected = new Set(manualIds);
    const first = parties.filter((party) => selected.has(party.id));
    const rest = parties.filter((party) => !selected.has(party.id));
    const tail = packLoads(rest);
    const loads = first.length > 0 ? [first, ...tail] : tail;
    return { loads, nextIds: first.map((party) => party.id) };
  }
  const loads = packLoads(parties);
  return { loads, nextIds: loads[0]?.map((party) => party.id) ?? [] };
}

export function estimateWait(
  loadIndex: number,
  phase: CarriagePhase,
  remainingMinutes: number,
  rideMinutes: number,
): Estimate {
  const ridesAhead = Math.max(0, loadIndex) + (phase === "boarding" ? 1 : 0);
  const carriageWait = phase === "out" ? Math.max(0, remainingMinutes) : 0;
  const minutes = ridesAhead * rideMinutes + carriageWait;
  return {
    ridesAhead,
    minutes,
    upNext: ridesAhead === 0,
  };
}

export function loadIndexOf(loads: readonly { id: string }[][], id: string): number {
  const index = loads.findIndex((load) => load.some((party) => party.id === id));
  return index === -1 ? loads.length : index;
}

export function passedOverParties<T extends Packable>(
  waiting: readonly T[],
  nextIds: readonly string[],
): T[] {
  if (nextIds.length === 0) return [];
  const selected = new Set(nextIds);
  let lastSelected = -1;
  waiting.forEach((party, index) => {
    if (selected.has(party.id)) lastSelected = index;
  });
  if (lastSelected < 0) return [];
  return waiting.filter((party, index) => index < lastSelected && !selected.has(party.id));
}

export function seatsUsed(parties: readonly Packable[]): number {
  return parties.reduce((total, party) => total + party.size, 0);
}
