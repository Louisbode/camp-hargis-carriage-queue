import type { AdminState, WaitingParty } from "../shared/types.js";
import { byId, show } from "./dom.js";
import { connectionLabel, watchLive, type LiveStatus } from "./live.js";

const pinScreen = byId<HTMLElement>("pin-screen");
const pinForm = byId<HTMLFormElement>("pin-form");
const pinInput = byId<HTMLInputElement>("pin");
const pinError = byId<HTMLParagraphElement>("pin-error");
const dash = byId<HTMLElement>("dash");
const badge = byId<HTMLSpanElement>("badge");
const btnFlow = byId<HTMLButtonElement>("btn-flow");
const btnClose = byId<HTMLButtonElement>("btn-close");
const walkupPanel = byId<HTMLFormElement>("walkup-panel");
const walkupName = byId<HTMLInputElement>("walkup-name");
const walkupError = byId<HTMLParagraphElement>("walkup-error");
const closePanel = byId<HTMLDivElement>("close-panel");
const resetPanel = byId<HTMLDivElement>("reset-panel");
const actionError = byId<HTMLParagraphElement>("action-error");
const stage = byId<HTMLDivElement>("stage");
const dot = byId<HTMLSpanElement>("dot");
const connText = byId<HTMLSpanElement>("conn-text");

let current: AdminState | null = null;
let lastDigest = "";
let walkupSize: number | null = null;
let clockNode: HTMLElement | null = null;
let returnsAt = 0;
let clockOffset = 0;
let liveStop = () => {};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clockText(): string {
  if (!returnsAt) return "";
  const seconds = Math.max(0, Math.ceil((returnsAt - (Date.now() + clockOffset)) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

window.setInterval(() => {
  if (clockNode) clockNode.textContent = clockText();
}, 250);

function digest(state: AdminState): string {
  return JSON.stringify(state, (key, value) => {
    if (key === "serverNow" || key === "remainingSeconds") return null;
    return value;
  });
}

function paintConnection(status: LiveStatus): void {
  dot.className = `dot ${status.mode === "connecting" ? "" : status.mode}`.trim();
  connText.textContent = connectionLabel(status);
}

function updateChrome(state: AdminState): void {
  const label = state.queue.status === "open" ? "Open" : state.queue.status === "paused" ? "Paused" : "Closed";
  badge.textContent = label;
  badge.className = `badge ${state.queue.status}`;
  byId("stat-served").textContent = String(state.queue.ridersServed);
  byId("stat-rides").textContent = String(state.queue.ridesCompleted);
  byId("stat-parties").textContent = String(state.queue.partiesWaiting);
  byId("stat-riders").textContent = String(state.queue.ridersWaiting);
  btnFlow.textContent = state.queue.status === "open"
    ? "Pause queue"
    : state.queue.status === "paused"
      ? "Resume queue"
      : "Reopen queue";
  btnClose.hidden = state.queue.status === "closed";
}

function partyButton(party: WaitingParty, seats: number, capacity: number): HTMLButtonElement {
  const selected = party.inNextLoad;
  const fits = selected || seats + party.size <= capacity;
  const button = el("button", `party${selected ? " selected" : ""}`);
  button.type = "button";
  button.dataset.action = "toggle";
  button.dataset.id = party.id;
  button.disabled = !fits;
  button.append(
    el("span", "tix", `#${party.ticket}`),
    el("span", "who", party.name),
    el("span", "pill", String(party.size)),
    el("span", "act", selected ? "Remove" : fits ? "Add" : "Won't fit"),
  );
  return button;
}

function paint(state: AdminState): void {
  stage.replaceChildren();
  clockNode = null;
  const capacity = state.queue.seatCapacity;
  const ride = state.ride;

  if (ride?.status === "out") {
    const card = el("section", "card timer-card");
    card.append(el("p", "kicker", "Carriage is out"), el("h2", "clock", clockText()));
    clockNode = card.querySelector(".clock");
    card.append(el("p", "note", "Due back when the timer hits 0:00. Line up the next load while you wait."));
    const back = el("button", "btn btn-primary", "Carriage is back");
    back.type = "button";
    back.dataset.action = "back";
    card.append(back);
    stage.append(card);
  }

  if (ride?.status === "boarding") {
    const card = el("section", "card");
    card.append(el("h2", "", "Boarding now"), el("p", "note", `${ride.seats} / ${capacity} seats on this carriage`));
    for (const party of state.boarding) {
      const row = el("div", "board-row");
      row.append(
        el("p", "who", `#${party.ticket}  ${party.name}`),
        el("p", "meta", `Party of ${party.size} · ${party.status === "boarded" ? "Aboard" : "Called"}`),
      );
      const pair = el("div", "pair");
      const boarded = el("button", "btn btn-primary", party.status === "boarded" ? "Aboard" : "Boarded");
      boarded.type = "button";
      boarded.dataset.action = "boarded";
      boarded.dataset.id = party.id;
      boarded.disabled = party.status === "boarded";
      const missed = el("button", "btn btn-ghost", "No-show");
      missed.type = "button";
      missed.dataset.action = "noshow";
      missed.dataset.id = party.id;
      pair.append(boarded, missed);
      row.append(pair);
      card.append(row);
    }
    const start = el("button", "btn btn-primary", "Start 10-min ride / carriage departed");
    start.type = "button";
    start.dataset.action = "start";
    start.disabled = !state.canStartRide;
    card.append(start);
    if (!state.canStartRide && state.startBlockedReason) card.append(el("p", "note", state.startBlockedReason));
    stage.append(card);
  } else {
    const card = el("section", "card");
    card.append(el("h2", "", "Next ride"));
    const meter = el("div", "meter");
    meter.setAttribute("aria-label", `${state.nextLoad.seats} of ${capacity} seats`);
    for (let seat = 0; seat < capacity; seat += 1) {
      meter.append(el("span", seat < state.nextLoad.seats ? "on" : ""));
    }
    card.append(el("p", "seat-count", `${state.nextLoad.seats} / ${capacity} seats`), meter);
    const mode = el("p", "note", state.nextLoad.mode === "auto"
      ? "Suggested load, packed from the front of the line. Tap anyone to change it."
      : "Custom load.");
    card.append(mode);
    if (state.nextLoad.mode === "manual") {
      const reset = el("button", "btn btn-ghost", "Use suggested load");
      reset.type = "button";
      reset.dataset.action = "suggest";
      card.append(reset);
    }
    if (state.nextLoad.passedOver.length === 1) {
      const person = state.nextLoad.passedOver[0];
      card.append(el("p", "pass", `${person.name} (${person.size}) doesn’t fit this load, so they lead the next carriage.`));
    } else if (state.nextLoad.passedOver.length > 1) {
      const names = state.nextLoad.passedOver.map((person) => `${person.name} (${person.size})`).join(", ");
      card.append(el("p", "pass", `${names} don’t fit this load. They stay ahead for the next carriage.`));
    }
    const call = el("button", "btn btn-primary", state.nextLoad.seats
      ? `Call next ride · ${state.nextLoad.seats} riders`
      : "Call next ride");
    call.type = "button";
    call.dataset.action = "call";
    call.disabled = !state.canCall;
    card.append(call);
    if (!state.canCall && state.callBlockedReason) card.append(el("p", "note", state.callBlockedReason));
    const selected = state.waiting.filter((party) => party.inNextLoad);
    const rest = state.waiting.filter((party) => !party.inNextLoad);
    if (selected.length) {
      card.append(el("h3", "", "This ride"));
      for (const party of selected) card.append(partyButton(party, state.nextLoad.seats, capacity));
    }
    if (rest.length) {
      card.append(el("h3", "", "Still waiting"));
      for (const party of rest) card.append(partyButton(party, state.nextLoad.seats, capacity));
    }
    if (!state.waiting.length) card.append(el("p", "note", "No one is waiting."));
    stage.append(card);
  }

  if (state.skipped.length) {
    const card = el("section", "card");
    card.append(el("h2", "", "Skipped"), el("p", "note", "Restore puts them at the front of the line."));
    for (const party of state.skipped) {
      const row = el("div", "board-row");
      row.append(el("p", "who", `#${party.ticket}  ${party.name}`), el("p", "meta", `Party of ${party.size}`));
      const restore = el("button", "btn btn-primary", "Restore to front");
      restore.type = "button";
      restore.dataset.action = "restore";
      restore.dataset.id = party.id;
      row.append(restore);
      card.append(row);
    }
    stage.append(card);
  }
}

function ingest(state: AdminState): void {
  current = state;
  if (state.ride?.returnsAt) {
    returnsAt = Date.parse(state.ride.returnsAt);
    clockOffset = Date.parse(state.serverNow) - Date.now();
  } else {
    returnsAt = 0;
  }
  updateChrome(state);
  const next = digest(state);
  if (next !== lastDigest) {
    lastDigest = next;
    paint(state);
  } else if (clockNode) {
    clockNode.textContent = clockText();
  }
}

async function post(path: string, body?: unknown): Promise<AdminState> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json() as AdminState & { error?: string };
  if (response.status === 401) {
    showPin();
    throw new Error(data.error || "Enter the volunteer PIN.");
  }
  if (!response.ok) throw new Error(data.error || "That didn’t go through.");
  return data;
}

async function run(work: () => Promise<AdminState>): Promise<void> {
  try {
    actionError.hidden = true;
    ingest(await work());
  } catch (error) {
    actionError.hidden = false;
    actionError.textContent = error instanceof Error ? error.message : "Something went wrong.";
  }
}

async function onAction(action: string, id: string): Promise<void> {
  if (!current) return;
  if (action === "toggle") {
    const ids = new Set(current.nextLoad.partyIds);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    await run(() => post("/api/admin/load", { partyIds: [...ids] }));
  } else if (action === "suggest") {
    await run(() => post("/api/admin/load/auto"));
  } else if (action === "call") {
    await run(() => post("/api/admin/call", { partyIds: current?.nextLoad.partyIds ?? [] }));
  } else if (action === "boarded" || action === "noshow" || action === "restore") {
    await run(() => post(`/api/admin/parties/${id}/${action}`));
  } else if (action === "start") {
    await run(() => post("/api/admin/ride/start"));
  } else if (action === "back") {
    await run(() => post("/api/admin/ride/return"));
  }
}

stage.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
  if (!target || !stage.contains(target)) return;
  void onAction(target.dataset.action || "", target.dataset.id || "");
});

function showPin(): void {
  liveStop();
  liveStop = () => {};
  show(pinScreen, true);
  show(dash, false);
  current = null;
  lastDigest = "";
}

function showDash(): void {
  show(pinScreen, false);
  show(dash, true);
}

async function refresh(): Promise<void> {
  const response = await fetch("/api/admin/state", { cache: "no-store", credentials: "same-origin" });
  if (response.status === 401) {
    showPin();
    return;
  }
  if (!response.ok) throw new Error("The queue didn’t answer.");
  showDash();
  ingest(await response.json() as AdminState);
}

function startLive(): void {
  liveStop();
  const handle = watchLive({
    eventsUrl: () => "/api/events?channel=volunteer",
    poll: async () => {
      const response = await fetch("/api/admin/state", { cache: "no-store", credentials: "same-origin" });
      if (response.status === 401) {
        showPin();
        throw new Error("PIN");
      }
      if (!response.ok) throw new Error("offline");
      return await response.json() as AdminState;
    },
    onData: (data) => {
      const state = data as AdminState;
      if (state && state.type === "volunteer") ingest(state);
    },
    onStatus: paintConnection,
  });
  liveStop = () => handle.stop();
}

pinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void unlock();
});

async function unlock(): Promise<void> {
  pinError.hidden = true;
  const response = await fetch("/api/admin/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin: pinInput.value }),
  });
  const data = await response.json() as { error?: string };
  if (!response.ok) {
    pinError.hidden = false;
    pinError.textContent = data.error || "That PIN is not right.";
    return;
  }
  pinInput.value = "";
  await refresh();
  startLive();
}

btnFlow.addEventListener("click", () => {
  if (!current) return;
  const path = current.queue.status === "open"
    ? "/api/admin/queue/pause"
    : current.queue.status === "paused"
      ? "/api/admin/queue/resume"
      : "/api/admin/queue/open";
  void run(() => post(path));
});

byId<HTMLButtonElement>("btn-close").addEventListener("click", () => {
  show(closePanel, true);
  show(resetPanel, false);
});
byId<HTMLButtonElement>("close-no").addEventListener("click", () => show(closePanel, false));
byId<HTMLButtonElement>("close-yes").addEventListener("click", () => {
  show(closePanel, false);
  void run(() => post("/api/admin/queue/close"));
});

byId<HTMLButtonElement>("btn-reset").addEventListener("click", () => {
  show(resetPanel, true);
  show(closePanel, false);
});
byId<HTMLButtonElement>("reset-no").addEventListener("click", () => show(resetPanel, false));
byId<HTMLButtonElement>("reset-yes").addEventListener("click", () => {
  show(resetPanel, false);
  void run(() => post("/api/admin/queue/reset", { confirm: true }));
});

byId<HTMLButtonElement>("btn-walkup").addEventListener("click", () => {
  show(walkupPanel, walkupPanel.hidden);
  if (!walkupPanel.hidden) walkupName.focus();
});
byId<HTMLButtonElement>("walkup-cancel").addEventListener("click", () => show(walkupPanel, false));

document.querySelectorAll<HTMLButtonElement>("#walkup-sizes .size-btn").forEach((button) => {
  button.addEventListener("click", () => {
    walkupSize = Number(button.dataset.size);
    document.querySelectorAll("#walkup-sizes .size-btn").forEach((item) => {
      item.classList.toggle("is-selected", item === button);
    });
  });
});

walkupPanel.addEventListener("submit", (event) => {
  event.preventDefault();
  void addWalkup();
});

async function addWalkup(): Promise<void> {
  walkupError.hidden = true;
  if (!walkupName.value.trim() || walkupSize === null) {
    walkupError.hidden = false;
    walkupError.textContent = "Add a name and a party size.";
    return;
  }
  try {
    const state = await post("/api/admin/walkup", { name: walkupName.value, size: walkupSize });
    walkupName.value = "";
    walkupSize = null;
    document.querySelectorAll("#walkup-sizes .size-btn").forEach((item) => item.classList.remove("is-selected"));
    show(walkupPanel, false);
    ingest(state);
  } catch (error) {
    walkupError.hidden = false;
    walkupError.textContent = error instanceof Error ? error.message : "Couldn’t add them.";
  }
}

byId<HTMLButtonElement>("btn-lock").addEventListener("click", () => {
  void fetch("/api/admin/logout", { method: "POST", credentials: "same-origin" }).finally(showPin);
});

void refresh().then(() => {
  if (!pinScreen.hidden) return;
  startLive();
}).catch(() => showPin());
