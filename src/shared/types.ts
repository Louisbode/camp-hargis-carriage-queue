export const EVENT_NAME = "Camp Hargis Christmas Carriage Ride";
export const EVENT_DATE = "Saturday, December 19, 2026";
export const SEAT_CAPACITY = 6;

export type QueueStatus = "open" | "paused" | "closed";
export type PartyStatus = "waiting" | "boarding" | "boarded" | "completed" | "skipped" | "left";
export type Presentation = "waiting" | "up_next" | "boarding" | "boarded" | "completed" | "skipped" | "left";
export type CarriagePhase = "available" | "boarding" | "out";
export type DraftMode = "auto" | "manual";

export interface Estimate {
  minutes: number;
  ridesAhead: number;
  upNext: boolean;
}

export interface CarriageState {
  phase: CarriagePhase;
  remainingSeconds: number | null;
  returnsAt: string | null;
}

export interface PublicState {
  serverNow: string;
  status: QueueStatus;
  partiesWaiting: number;
  ridersWaiting: number;
  ridesCompleted: number;
  ridersServed: number;
  seatCapacity: number;
  rideMinutes: number;
  carriage: CarriageState;
  estimates: Record<string, Estimate>;
  banner: string | null;
  eventName: string;
  eventDate: string;
}

export interface PartyView {
  id: string;
  ticket: number;
  name: string;
  size: number;
  status: PartyStatus;
  presentation: Presentation;
  ridesAhead: number | null;
  estimatedMinutes: number | null;
  title: string;
  body: string;
  banner: string | null;
  canLeave: boolean;
  canRejoin: boolean;
}

export interface GuestPayload {
  type: "guest";
  queue: PublicState;
  party: PartyView | null;
  missing?: boolean;
}

export interface WaitingParty {
  id: string;
  ticket: number;
  name: string;
  size: number;
  inNextLoad: boolean;
  minutesWaiting: number;
}

export interface RideParty {
  id: string;
  ticket: number;
  name: string;
  size: number;
  status: "boarding" | "boarded";
}

export interface SkippedParty {
  id: string;
  ticket: number;
  name: string;
  size: number;
}

export interface AdminRide {
  id: string;
  status: "boarding" | "out";
  departedAt: string | null;
  returnsAt: string | null;
  remainingSeconds: number | null;
  seats: number;
}

export interface AdminState {
  type: "volunteer";
  serverNow: string;
  queue: PublicState;
  nextLoad: {
    mode: DraftMode;
    seats: number;
    partyIds: string[];
    passedOver: Array<{ ticket: number; name: string; size: number }>;
  };
  waiting: WaitingParty[];
  boarding: RideParty[];
  ride: AdminRide | null;
  skipped: SkippedParty[];
  canCall: boolean;
  callBlockedReason: string | null;
  canStartRide: boolean;
  startBlockedReason: string | null;
}
