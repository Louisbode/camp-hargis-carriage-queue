import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createApp } from "../src/server.ts";
import type { AdminState, GuestPayload, PublicState } from "../src/shared/types.ts";

interface ApiResult {
  status: number;
  json: any;
  text: string;
  response: Response;
}

interface Fixture {
  base: string;
  api: (pathname: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<ApiResult>;
  advance: (ms: number) => void;
  auth: () => Promise<Record<string, string>>;
  join: (name: string, size: number) => Promise<GuestPayload["party"]>;
}

async function withApp(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
  let now = Date.parse("2026-12-19T23:00:00.000Z");
  const app = await createApp({
    dbPath: ":memory:",
    pin: "1225",
    now: () => now,
    rideMs: 10 * 60 * 1000,
  });
  const port = await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  const api: Fixture["api"] = async (pathname, init = {}) => {
    const response = await fetch(base + pathname, {
      method: init.method ?? "GET",
      headers: {
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await response.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: response.status, json, text, response };
  };
  const fixture: Fixture = {
    base,
    api,
    advance(ms: number) {
      now += ms;
    },
    async auth() {
      const result = await api("/api/admin/login", { method: "POST", body: { pin: "1225" } });
      assert.equal(result.status, 200);
      return { Authorization: `Bearer ${result.json.token}` };
    },
    async join(name: string, size: number) {
      const result = await api("/api/tickets", { method: "POST", body: { name, size } });
      assert.equal(result.status, 201);
      return (result.json as GuestPayload).party;
    },
  };
  try {
    await fn(fixture);
  } finally {
    await app.close();
  }
}

describe("guest queue API", () => {
  it("serves the camp pages and a scannable QR code", async () => {
    await withApp(async ({ api }) => {
      const home = await api("/");
      assert.equal(home.status, 200);
      assert.match(home.text, /Camp Hargis/);
      assert.match(home.text, /Party size/);
      const volunteer = await api("/volunteer");
      assert.match(volunteer.text, /volunteer PIN/i);
      const sign = await api("/sign");
      assert.match(sign.text, /Point your phone camera/);
      const health = await api("/api/health");
      assert.equal(health.json.ok, true);
      const qr = await api(`/api/qr.svg?url=${encodeURIComponent("https://camp.example/")}`);
      assert.equal(qr.status, 200);
      assert.match(qr.response.headers.get("content-type") || "", /svg/);
      assert.match(qr.text, /<svg/);
      const bad = await api("/api/qr.svg?url=" + encodeURIComponent("javascript:alert(1)"));
      assert.equal(bad.status, 400);
    });
  });

  it("rejects a missing name, a huge party, and a closed or paused line", async () => {
    await withApp(async ({ api, auth }) => {
      const headers = await auth();
      const blank = await api("/api/tickets", { method: "POST", body: { name: "   ", size: 2 } });
      assert.equal(blank.status, 400);
      const huge = await api("/api/tickets", { method: "POST", body: { name: "Whole Cabin", size: 7 } });
      assert.equal(huge.status, 400);
      assert.match(huge.json.error, /split into two parties/);

      await api("/api/admin/queue/pause", { method: "POST", headers });
      const paused = await api("/api/tickets", { method: "POST", body: { name: "Bode Family", size: 4 } });
      assert.equal(paused.status, 403);
      const walkup = await api("/api/admin/walkup", {
        method: "POST",
        headers,
        body: { name: "Walk Up", size: 2 },
      });
      assert.equal(walkup.status, 201);
      assert.equal((walkup.json as AdminState).queue.partiesWaiting, 1);

      await api("/api/admin/queue/close", { method: "POST", headers });
      const closed = await api("/api/tickets", { method: "POST", body: { name: "Late Family", size: 1 } });
      assert.equal(closed.status, 403);
      const closedWalk = await api("/api/admin/walkup", {
        method: "POST",
        headers,
        body: { name: "Another", size: 1 },
      });
      assert.equal(closedWalk.status, 403);
    });
  });

  it("gives a waiting party rides-ahead copy and an up-next party the boarding-area copy", async () => {
    await withApp(async ({ api, join }) => {
      const first = await join("Adams Family", 4);
      const skipped = await join("Bode Family", 3);
      await join("Chen Family", 2);
      const front = await api(`/api/tickets/${first!.ticket}`);
      const back = await api(`/api/tickets/${skipped!.ticket}`);
      assert.equal(front.json.party.presentation, "up_next");
      assert.equal(front.json.party.title, "You're up next");
      assert.match(front.json.party.body, /Head toward the boarding area/);
      assert.equal(back.json.party.presentation, "waiting");
      assert.equal(back.json.party.ridesAhead, 1);
      assert.equal(back.json.party.body, "1 ride ahead · about 10 minutes.");
      const summary = await api("/api/queue");
      const queue = summary.json as PublicState;
      assert.equal(queue.partiesWaiting, 3);
      assert.equal(queue.ridersWaiting, 9);
      assert.equal(queue.estimates["1"].upNext, false);
    });
  });

  it("lets a guest leave and rejoin at the back without losing the ticket number", async () => {
    await withApp(async ({ api, join, auth }) => {
      const headers = await auth();
      const alpha = await join("Alpha", 6);
      const beta = await join("Beta", 6);
      const left = await api(`/api/tickets/${alpha!.ticket}/leave`, { method: "POST" });
      assert.equal(left.json.party.presentation, "left");
      assert.equal(left.json.party.canRejoin, true);
      const back = await api(`/api/tickets/${alpha!.ticket}/rejoin`, { method: "POST" });
      assert.equal(back.json.party.ticket, alpha!.ticket);
      assert.equal(back.json.party.presentation, "waiting");
      const state = await api("/api/admin/state", { headers });
      const tickets = (state.json as AdminState).waiting.map((party) => party.ticket);
      assert.deepEqual(tickets, [beta!.ticket, alpha!.ticket]);
    });
  });
});

describe("volunteer PIN and carriage loads", () => {
  it("rejects a wrong PIN and accepts the camp PIN", async () => {
    await withApp(async ({ api }) => {
      const wrong = await api("/api/admin/login", { method: "POST", body: { pin: "0000" } });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.json.token, undefined);
      const locked = await api("/api/admin/state");
      assert.equal(locked.status, 401);
      const right = await api("/api/admin/login", { method: "POST", body: { pin: "1225" } });
      assert.equal(right.status, 200);
      assert.equal(typeof right.json.token, "string");
      const state = await api("/api/admin/state", {
        headers: { Authorization: `Bearer ${right.json.token}` },
      });
      assert.equal(state.status, 200);
      assert.equal(state.json.queue.status, "open");
    });
  });

  it("suggests a full carriage, calls that combined load, and will not call a second one", async () => {
    await withApp(async ({ api, auth, join }) => {
      const headers = await auth();
      const four = await join("Adams Family", 4);
      const three = await join("Bode Family", 3);
      const two = await join("Chen Family", 2);
      const one = await join("Diaz Family", 1);
      const before = await api("/api/admin/state", { headers });
      const suggested = before.json as AdminState;
      assert.equal(suggested.nextLoad.mode, "auto");
      assert.equal(suggested.nextLoad.seats, 6);
      assert.deepEqual(
        suggested.nextLoad.partyIds,
        [four!.id, two!.id],
      );
      assert.deepEqual(suggested.nextLoad.passedOver.map((party) => party.ticket), [three!.ticket]);

      const called = await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: suggested.nextLoad.partyIds },
      });
      assert.equal(called.status, 200);
      const boarding = (called.json as AdminState).boarding.map((party) => party.ticket).sort();
      assert.deepEqual(boarding, [four!.ticket, two!.ticket].sort());
      const stillWaiting = (called.json as AdminState).waiting.map((party) => party.ticket);
      assert.deepEqual(stillWaiting, [three!.ticket, one!.ticket]);
      const adams = await api(`/api/tickets/${four!.ticket}`);
      assert.equal(adams.json.party.presentation, "boarding");
      assert.equal(adams.json.party.title, "IT'S YOUR TURN");

      const again = await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: [three!.id] },
      });
      assert.equal(again.status, 409);
    });
  });

  it("rejects a manual load over 6 seats and accepts a volunteer combination", async () => {
    await withApp(async ({ api, auth, join }) => {
      const headers = await auth();
      const four = await join("Adams Family", 4);
      const three = await join("Bode Family", 3);
      const two = await join("Chen Family", 2);
      const over = await api("/api/admin/load", {
        method: "POST",
        headers,
        body: { partyIds: [four!.id, three!.id] },
      });
      assert.equal(over.status, 400);
      const custom = await api("/api/admin/load", {
        method: "POST",
        headers,
        body: { partyIds: [three!.id, two!.id] },
      });
      assert.equal(custom.status, 200);
      assert.equal((custom.json as AdminState).nextLoad.mode, "manual");
      assert.equal((custom.json as AdminState).nextLoad.seats, 5);
      const called = await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: [three!.id, two!.id] },
      });
      assert.equal(called.status, 200);
      assert.equal((called.json as AdminState).boarding.length, 2);
      assert.equal((called.json as AdminState).waiting[0].ticket, four!.ticket);
    });
  });

  it("sends a no-show to the skipped list and restores them to the front", async () => {
    await withApp(async ({ api, auth, join }) => {
      const headers = await auth();
      const alpha = await join("Alpha", 2);
      const beta = await join("Beta", 4);
      await api("/api/admin/load", { method: "POST", headers, body: { partyIds: [alpha!.id] } });
      const called = await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: [alpha!.id] },
      });
      assert.equal(called.status, 200);
      const missed = await api(`/api/admin/parties/${alpha!.id}/noshow`, { method: "POST", headers });
      assert.equal(missed.status, 200);
      assert.equal((missed.json as AdminState).ride, null);
      assert.equal((missed.json as AdminState).skipped[0].ticket, alpha!.ticket);
      const restored = await api(`/api/admin/parties/${alpha!.id}/restore`, { method: "POST", headers });
      const tickets = (restored.json as AdminState).waiting.map((party) => party.ticket);
      assert.deepEqual(tickets, [alpha!.ticket, beta!.ticket]);
      const guest = await api(`/api/tickets/${alpha!.ticket}`);
      assert.equal(guest.json.party.presentation, "up_next");
    });
  });

  it("runs the 10-minute ride and completes it when the carriage is due back", async () => {
    await withApp(async ({ api, auth, join, advance }) => {
      const headers = await auth();
      const family = await join("Ellis Family", 6);
      const extra = await join("Fox Family", 2);
      const state = await api("/api/admin/state", { headers });
      await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: (state.json as AdminState).nextLoad.partyIds },
      });
      const early = await api("/api/admin/ride/start", { method: "POST", headers });
      assert.equal(early.status, 400);
      await api(`/api/admin/parties/${family!.id}/boarded`, { method: "POST", headers });
      const started = await api("/api/admin/ride/start", { method: "POST", headers });
      assert.equal(started.status, 200);
      assert.equal((started.json as AdminState).ride?.status, "out");
      assert.equal((started.json as AdminState).queue.ridersServed, 6);
      const blocked = await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: [extra!.id] },
      });
      assert.equal(blocked.status, 409);

      advance(9 * 60 * 1000);
      const mid = await api(`/api/tickets/${family!.ticket}`);
      assert.equal(mid.json.party.presentation, "boarded");
      assert.match(mid.json.party.body, /1 minute left/);

      advance(2 * 60 * 1000);
      const done = await api(`/api/tickets/${family!.ticket}`);
      assert.equal(done.json.party.presentation, "completed");
      const after = await api("/api/admin/state", { headers });
      assert.equal((after.json as AdminState).queue.ridesCompleted, 1);
      assert.equal((after.json as AdminState).ride, null);
      assert.equal((after.json as AdminState).waiting[0].ticket, extra!.ticket);
      assert.equal((after.json as AdminState).waiting[0].inNextLoad, true);
    });
  });

  it("resets the night so the next ticket starts over at 1", async () => {
    await withApp(async ({ api, auth, join }) => {
      const headers = await auth();
      await join("Test Family", 2);
      const refused = await api("/api/admin/queue/reset", { method: "POST", headers, body: {} });
      assert.equal(refused.status, 400);
      const cleared = await api("/api/admin/queue/reset", {
        method: "POST",
        headers,
        body: { confirm: true },
      });
      assert.equal(cleared.status, 200);
      assert.equal((cleared.json as AdminState).queue.partiesWaiting, 0);
      const again = await join("First Real Family", 3);
      assert.equal(again!.ticket, 1);
    });
  });

  it("pushes a live queue event", async () => {
    await withApp(async ({ base }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const stream = await fetch(`${base}/api/events`, { signal: controller.signal });
        assert.equal(stream.status, 200);
        assert.match(stream.headers.get("content-type") || "", /text\/event-stream/);
        const reader = stream.body?.getReader();
        assert.ok(reader);
        const chunk = await reader.read();
        const text = new TextDecoder().decode(chunk.value);
        assert.match(text, /"type":"guest"/);
        await reader.cancel();
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    });
  });
});

describe("camp email opt-in", () => {
  it("shows an unchecked email offer on the guest form", async () => {
    await withApp(async ({ api }) => {
      const home = await api("/");
      assert.match(home.text, /Would you like to receive emails about Hargis Christian Camp and updates\?/);
      assert.match(home.text, /id="opt-in"/);
      assert.doesNotMatch(home.text, /id="opt-in"[^>]*checked/);
      assert.match(home.text, /type="email"/);
      assert.match(home.text, /inputmode="email"/);
      assert.match(home.text, /autocomplete="email"/);
      const volunteer = await api("/volunteer");
      assert.match(volunteer.text, /Export Opted-In Emails \(CSV\)/);
    });
  });

  it("stores a signup with no email, and ignores an address when the box is unchecked", async () => {
    await withApp(async ({ api, auth, join }) => {
      const headers = await auth();
      const plain = await join("No Mail Family", 2);
      assert.equal(plain!.ticket, 1);
      const looked = await api(`/api/tickets/${plain!.ticket}`);
      assert.equal(looked.json.party.email, undefined);
      assert.equal(looked.json.party.emailOptIn, undefined);

      const ignored = await api("/api/tickets", {
        method: "POST",
        body: { name: "Unchecked Family", size: 3, emailOptIn: false, email: "secret@example.com" },
      });
      assert.equal(ignored.status, 201);

      const csv = await api("/api/admin/emails.csv", { headers });
      assert.equal(csv.status, 200);
      assert.match(csv.response.headers.get("content-type") || "", /text\/csv/);
      assert.match(csv.text, /Name,Email,Party Size,Timestamp/);
      assert.doesNotMatch(csv.text, /secret@example.com/);
      assert.doesNotMatch(csv.text, /No Mail Family/);
    });
  });

  it("rejects a bad email, accepts a blank opt-in, and keeps a real address after the ride", async () => {
    await withApp(async ({ api, auth, advance }) => {
      const headers = await auth();
      const locked = await api("/api/admin/emails.csv");
      assert.equal(locked.status, 401);

      const invalid = await api("/api/tickets", {
        method: "POST",
        body: { name: "Bode Family", size: 4, emailOptIn: true, email: "not-an-email" },
      });
      assert.equal(invalid.status, 400);
      assert.match(invalid.json.error, /valid email/i);
      const stillEmpty = await api("/api/queue");
      assert.equal(stillEmpty.json.partiesWaiting, 0);

      const blank = await api("/api/tickets", {
        method: "POST",
        body: { name: "Blank Family", size: 1, emailOptIn: true, email: "   " },
      });
      assert.equal(blank.status, 201);

      const opted = await api("/api/tickets", {
        method: "POST",
        body: { name: "Bode Family", size: 4, emailOptIn: true, email: "bode@example.com" },
      });
      assert.equal(opted.status, 201);
      assert.equal(opted.json.party.email, undefined);

      const before = await api("/api/admin/state", { headers });
      await api("/api/admin/call", {
        method: "POST",
        headers,
        body: { partyIds: (before.json as AdminState).nextLoad.partyIds },
      });
      const boarding = (await api("/api/admin/state", { headers })).json as AdminState;
      for (const party of boarding.boarding) {
        await api(`/api/admin/parties/${party.id}/boarded`, { method: "POST", headers });
      }
      await api("/api/admin/ride/start", { method: "POST", headers });
      advance(10 * 60 * 1000 + 1000);
      const done = await api(`/api/tickets/${opted.json.party.ticket}`);
      assert.equal(done.json.party.presentation, "completed");

      const csv = await api("/api/admin/emails.csv", { headers });
      assert.equal(csv.status, 200);
      assert.match(csv.response.headers.get("content-disposition") || "", /hargis-opt-in-emails.csv/);
      assert.match(csv.text, /Blank Family,,1,/);
      assert.match(csv.text, /Bode Family,bode@example.com,4,2026-12-19T23:00:00.000Z/);

      const cleared = await api("/api/admin/queue/reset", {
        method: "POST",
        headers,
        body: { confirm: true },
      });
      assert.equal(cleared.status, 200);
      const after = await api("/api/admin/emails.csv", { headers });
      assert.match(after.text, /Name,Email,Party Size,Timestamp/);
      assert.doesNotMatch(after.text, /bode@example.com/);
    });
  });
});

after(() => {
  // The suite opens short-lived servers. Nothing else should stay up.
});
