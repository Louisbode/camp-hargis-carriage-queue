import type { GuestPayload, PartyView, Presentation, PublicState } from "../shared/types.js";
import { byId, show } from "./dom.js";
import { connectionLabel, watchLive, type LiveStatus } from "./live.js";

const TICKET_KEY = "hargis-carriage-ticket";
const SOUND_KEY = "hargis-carriage-sound";

const badge = byId<HTMLSpanElement>("badge");
const headline = byId<HTMLParagraphElement>("headline");
const banner = byId<HTMLParagraphElement>("banner");
const signup = byId<HTMLElement>("signup");
const joinForm = byId<HTMLFormElement>("join");
const nameInput = byId<HTMLInputElement>("name");
const optIn = byId<HTMLInputElement>("opt-in");
const emailReveal = byId<HTMLDivElement>("email-reveal");
const emailInput = byId<HTMLInputElement>("email");
const joinEstimate = byId<HTMLParagraphElement>("join-estimate");
const joinButton = byId<HTMLButtonElement>("join-btn");
const joinError = byId<HTMLParagraphElement>("join-error");
const lookupForm = byId<HTMLFormElement>("lookup");
const lookupInput = byId<HTMLInputElement>("lookup-num");
const lookupError = byId<HTMLParagraphElement>("lookup-error");
const statusCard = byId<HTMLElement>("status");
const kicker = byId<HTMLParagraphElement>("kicker");
const ticketNum = byId<HTMLParagraphElement>("ticket-num");
const partyName = byId<HTMLHeadingElement>("party-name");
const partySize = byId<HTMLParagraphElement>("party-size");
const statusTitle = byId<HTMLHeadingElement>("status-title");
const statusBody = byId<HTMLParagraphElement>("status-body");
const soundRow = byId<HTMLLabelElement>("sound-row");
const soundInput = byId<HTMLInputElement>("sound");
const leaveRow = byId<HTMLDivElement>("leave-row");
const leaveConfirm = byId<HTMLDivElement>("leave-confirm");
const rejoinRow = byId<HTMLDivElement>("rejoin-row");
const statusError = byId<HTMLParagraphElement>("status-error");
const dot = byId<HTMLSpanElement>("dot");
const connText = byId<HTMLSpanElement>("conn-text");

let ticket: number | null = readTicket();
let queue: PublicState | null = null;
let party: PartyView | null = null;
let size: number | null = null;
let confirmLeave = false;
let lastPresentation: Presentation | "" = "";
let liveStop = () => {};

function readTicket(): number | null {
  const raw = localStorage.getItem(TICKET_KEY);
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value > 0 ? value : null;
}

function saveTicket(value: number | null): void {
  if (value === null) localStorage.removeItem(TICKET_KEY);
  else localStorage.setItem(TICKET_KEY, String(value));
  ticket = value;
}

function setError(node: HTMLElement, message: string): void {
  node.hidden = !message;
  node.textContent = message;
}

function syncEmailField(): void {
  const open = optIn.checked;
  emailReveal.classList.toggle("open", open);
  emailInput.disabled = !open;
  emailReveal.setAttribute("aria-hidden", open ? "false" : "true");
}

function countPhrase(count: number, singular: string, pluralWord: string): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

function estimateCopy(current: PublicState, chosen: number | null): string {
  if (current.status === "closed") return "The line is closed for the night.";
  if (current.status === "paused") return "The line is paused. You can join when it reopens.";
  const guess = current.estimates[String(chosen ?? 4)];
  if (!guess) return "Choose how many riders to see the wait.";
  if (chosen === null) {
    if (guess.upNext) return "A typical party of 4 would be on the next carriage.";
    return `About ${guess.minutes} min for a typical party of 4.`;
  }
  if (guess.upNext && current.carriage.phase === "out") {
    return `A party of ${chosen} would be next. The carriage returns in about ${Math.max(guess.minutes, 1)} min.`;
  }
  if (guess.upNext) return `A party of ${chosen} would be on the next carriage.`;
  const rides = guess.ridesAhead === 1 ? "1 ride ahead" : `${guess.ridesAhead} rides ahead`;
  return `About ${guess.minutes} min · ${rides}.`;
}

function headlineCopy(current: PublicState): string {
  const lead = current.partiesWaiting === 0
    ? "No one is waiting"
    : `${countPhrase(current.partiesWaiting, "party", "parties")} in line · ${countPhrase(current.ridersWaiting, "rider", "riders")}`;
  if (party) return `${lead}.`;
  if (current.status === "closed") return `${lead}.`;
  const guess = current.estimates[String(size ?? 4)];
  if (!guess) return lead;
  if (current.partiesWaiting === 0 && current.carriage.phase === "available" && current.status === "open") {
    return "No one is waiting. You would be next.";
  }
  if (guess.upNext) return `${lead}. The next opening is about one carriage away.`;
  return `${lead}. About ${guess.minutes} min if you joined now.`;
}

const kickers: Record<Presentation, string> = {
  waiting: "In line",
  up_next: "Up next",
  boarding: "Boarding now",
  boarded: "On the carriage",
  completed: "All done",
  skipped: "Missed the ride",
  left: "Out of line",
};

function paintChrome(current: PublicState): void {
  queue = current;
  const label = current.status === "open" ? "Open" : current.status === "paused" ? "Paused" : "Closed";
  badge.textContent = label;
  badge.className = `badge ${current.status}`;
  headline.textContent = headlineCopy(current);
  const note = party?.banner || current.banner;
  banner.hidden = !note;
  banner.textContent = note || "";
  joinEstimate.textContent = estimateCopy(current, size);
  const closed = current.status !== "open";
  joinButton.disabled = closed || !nameInput.value.trim() || size === null;
  joinButton.textContent = current.status === "paused" ? "Line paused" : current.status === "closed" ? "Line closed" : "Join the line";
}

function paintParty(next: PartyView | null): void {
  party = next;
  const showing = Boolean(next);
  show(signup, !showing);
  show(statusCard, showing);
  document.body.classList.toggle("is-boarding", next?.presentation === "boarding");
  document.body.classList.toggle("is-upnext", next?.presentation === "up_next");
  document.body.classList.toggle("is-done", next?.presentation === "boarded" || next?.presentation === "completed");
  document.body.classList.toggle("is-out", next?.presentation === "skipped" || next?.presentation === "left");
  if (!next) return;
  if (next.presentation !== lastPresentation) {
    lastPresentation = next.presentation;
    confirmLeave = false;
    maybeChime(next.presentation);
  }
  kicker.textContent = kickers[next.presentation];
  ticketNum.textContent = `#${next.ticket}`;
  partyName.textContent = next.name;
  partySize.textContent = `Party of ${next.size}`;
  statusTitle.textContent = next.title;
  statusBody.textContent = next.body;
  const chimeable = next.presentation === "waiting" || next.presentation === "up_next" || next.presentation === "boarding";
  show(soundRow, chimeable);
  show(leaveConfirm, confirmLeave && next.canLeave);
  show(leaveRow, !confirmLeave && next.canLeave);
  show(rejoinRow, next.canRejoin);
}

function apply(payload: GuestPayload): void {
  if (payload.missing && ticket !== null) {
    saveTicket(null);
    lastPresentation = "";
    paintParty(null);
    setError(joinError, "That ticket isn’t in tonight’s line anymore. Join again if you still need a ride.");
    paintChrome(payload.queue);
    restart();
    return;
  }
  paintParty(payload.party);
  paintChrome(payload.queue);
}

async function readJson(response: Response): Promise<GuestPayload & { error?: string }> {
  return await response.json() as GuestPayload & { error?: string };
}

async function poll(): Promise<GuestPayload> {
  const response = await fetch(ticket ? `/api/tickets/${ticket}` : "/api/queue", { cache: "no-store" });
  if (ticket && response.status === 404) {
    return { type: "guest", queue: queue ?? await (await fetch("/api/queue")).json() as PublicState, party: null, missing: true };
  }
  if (!response.ok) throw new Error("The line didn’t answer.");
  const data = await readJson(response);
  if (data.type === "guest") return data;
  return { type: "guest", queue: data as unknown as PublicState, party: null };
}

function restart(): void {
  liveStop();
  const handle = watchLive({
    eventsUrl: () => (ticket ? `/api/events?ticket=${ticket}` : "/api/events"),
    poll,
    onData: (data) => {
      const payload = data as GuestPayload;
      if (payload && payload.type === "guest") apply(payload);
    },
    onStatus: (status) => paintConnection(status),
  });
  liveStop = () => handle.stop();
}

function paintConnection(status: LiveStatus): void {
  dot.className = `dot ${status.mode === "connecting" ? "" : status.mode}`.trim();
  connText.textContent = connectionLabel(status);
}

function chime(): void {
  const AudioCtx = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (AudioCtx) {
    const ctx = new AudioCtx();
    const start = ctx.currentTime;
    [523.25, 659.25].forEach((freq, index) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const at = start + index * 0.18;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.045, at + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.38);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.42);
    });
  }
  if (typeof navigator.vibrate === "function") navigator.vibrate([160, 70, 160]);
}

function maybeChime(presentation: Presentation): void {
  if (presentation === "boarding" && soundInput.checked) chime();
}

soundInput.checked = localStorage.getItem(SOUND_KEY) === "on";
soundInput.addEventListener("change", () => {
  localStorage.setItem(SOUND_KEY, soundInput.checked ? "on" : "off");
  if (soundInput.checked) chime();
});

document.querySelectorAll<HTMLButtonElement>("#sizes .size-btn").forEach((button) => {
  button.addEventListener("click", () => {
    size = Number(button.dataset.size);
    document.querySelectorAll("#sizes .size-btn").forEach((item) => {
      item.classList.toggle("is-selected", item === button);
      item.setAttribute("aria-pressed", item === button ? "true" : "false");
    });
    if (queue) paintChrome(queue);
  });
});

nameInput.addEventListener("input", () => {
  if (queue) paintChrome(queue);
});

optIn.addEventListener("change", syncEmailField);
syncEmailField();

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitJoin();
});

async function submitJoin(): Promise<void> {
  setError(joinError, "");
  if (!nameInput.value.trim() || size === null) {
    setError(joinError, "Add your family name and how many riders.");
    return;
  }
  if (optIn.checked && emailInput.value.trim() && !emailInput.checkValidity()) {
    emailInput.reportValidity();
    return;
  }
  joinButton.disabled = true;
  try {
    const response = await fetch("/api/tickets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: nameInput.value,
        size,
        emailOptIn: optIn.checked,
        email: optIn.checked ? emailInput.value.trim() : "",
      }),
    });
    const data = await readJson(response);
    if (!response.ok || !data.party) {
      setError(joinError, data.error || "We couldn’t add you to the line.");
      if (queue) paintChrome(queue);
      return;
    }
    saveTicket(data.party.ticket);
    lastPresentation = "";
    apply(data);
    restart();
  } catch {
    setError(joinError, "Can’t reach the line. We’ll keep trying.");
  } finally {
    if (queue) paintChrome(queue);
  }
}

byId<HTMLButtonElement>("have-ticket").addEventListener("click", () => {
  show(lookupForm, lookupForm.hidden);
  if (!lookupForm.hidden) lookupInput.focus();
});

lookupForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void lookup();
});

async function lookup(): Promise<void> {
  setError(lookupError, "");
  const raw = lookupInput.value.replace("#", "").trim();
  if (!/^\d+$/.test(raw)) {
    setError(lookupError, "Enter the ticket number, like 12.");
    return;
  }
  const response = await fetch(`/api/tickets/${raw}`, { cache: "no-store" });
  const data = await readJson(response);
  if (!response.ok || !data.party) {
    setError(lookupError, data.error || "We can’t find that ticket.");
    return;
  }
  saveTicket(data.party.ticket);
  lastPresentation = "";
  apply(data);
  restart();
}

byId<HTMLButtonElement>("leave").addEventListener("click", () => {
  confirmLeave = true;
  if (party) paintParty(party);
});
byId<HTMLButtonElement>("stay").addEventListener("click", () => {
  confirmLeave = false;
  if (party) paintParty(party);
});
byId<HTMLButtonElement>("leave-yes").addEventListener("click", () => {
  void postTicket("leave");
});
byId<HTMLButtonElement>("rejoin").addEventListener("click", () => {
  void postTicket("rejoin");
});

async function postTicket(action: "leave" | "rejoin"): Promise<void> {
  if (!ticket) return;
  setError(statusError, "");
  try {
    const response = await fetch(`/api/tickets/${ticket}/${action}`, { method: "POST" });
    const data = await readJson(response);
    if (!response.ok || !data.party) {
      setError(statusError, data.error || "That didn’t go through. Try again.");
      return;
    }
    confirmLeave = false;
    lastPresentation = "";
    apply(data);
  } catch {
    setError(statusError, "Can’t reach the line. We’ll keep trying.");
  }
}

byId<HTMLButtonElement>("not-us").addEventListener("click", () => {
  saveTicket(null);
  confirmLeave = false;
  lastPresentation = "";
  party = null;
  paintParty(null);
  if (queue) paintChrome(queue);
  restart();
});

restart();
