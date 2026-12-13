import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pgConnection, postgresSsl, toPostgresPlaceholders } from "../src/pg-config.ts";
import { initializeSchema, META_SEED, QUEUE_SCHEMA } from "../src/schema.ts";
import { createApp } from "../src/server.ts";

describe("Postgres connection settings", () => {
  it("leaves SSL off for Render's internal URL", () => {
    const url = "postgres://queue:secret@dpg-internal/carriage";
    assert.equal(postgresSsl(url, {}), false);
    assert.equal(pgConnection(url, {}).ssl, false);
    assert.equal(pgConnection(url, {}).connectionString, url);
  });

  it("turns SSL on only when sslmode=require, PGSSLMODE=require, or DATABASE_SSL=true", () => {
    const internal = "postgres://queue:secret@dpg-internal/carriage";
    const external = "postgres://queue:secret@dpg-external.oregon-postgres.render.com/carriage?sslmode=require";
    assert.deepEqual(postgresSsl(external, {}), { rejectUnauthorized: false });
    assert.equal(pgConnection(external, {}).connectionString.includes("sslmode"), false);
    assert.deepEqual(postgresSsl(internal, { PGSSLMODE: "require" }), { rejectUnauthorized: false });
    assert.deepEqual(postgresSsl(internal, { DATABASE_SSL: "true" }), { rejectUnauthorized: false });
    assert.equal(postgresSsl(internal, { DATABASE_SSL: "false", PGSSLMODE: "disable" }), false);
    assert.deepEqual(postgresSsl(`${internal}?sslmode=verify-full`, {}), { rejectUnauthorized: true });
  });

  it("converts question-mark placeholders to postgres parameters", () => {
    assert.equal(toPostgresPlaceholders("SELECT * FROM parties WHERE ticket = ? AND name = ?"), "SELECT * FROM parties WHERE ticket = $1 AND name = $2");
  });
});

describe("schema initialization", () => {
  it("creates every queue table with IF NOT EXISTS, including emails and the ride timer", async () => {
    const ran: string[] = [];
    await initializeSchema(async (sql) => {
      ran.push(sql);
    }, "postgres");
    const all = ran.join("\n");
    assert.match(QUEUE_SCHEMA, /CREATE TABLE IF NOT EXISTS meta/);
    for (const table of ["meta", "parties", "rides", "sessions"]) {
      assert.match(all, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
    }
    assert.match(all, /email_opt_in/);
    assert.match(all, /email TEXT NOT NULL DEFAULT ''/);
    assert.match(all, /departed_at/);
    assert.match(all, /queue_status/);
    assert.match(all, /next_ticket/);
    assert.equal(ran.filter((sql) => sql.startsWith("INSERT INTO meta")).length, META_SEED.length);
    assert.ok(ran.every((sql) => !sql.includes(";")));
  });

  it("skips postgres column guards on sqlite", async () => {
    const ran: string[] = [];
    await initializeSchema(async (sql) => {
      ran.push(sql);
    }, "sqlite");
    assert.equal(ran.some((sql) => sql.startsWith("ALTER TABLE")), false);
  });
});

describe("sqlite file survives a restart", () => {
  it("keeps queue status, the ticket counter, opt-in email, and the ride timer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hargis-queue-"));
    const dbPath = path.join(dir, "queue.sqlite");
    let now = Date.parse("2026-12-19T23:00:00.000Z");
    const first = await createApp({
      dbPath,
      pin: "1225",
      now: () => now,
      rideMs: 10 * 60 * 1000,
    });
    const port = await first.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const login = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "1225" }),
    });
    const token = (await login.json() as { token: string }).token;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const joined = await fetch(`${base}/api/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Bode Family", size: 4, emailOptIn: true, email: "bode@example.com" }),
    });
    const partyId = (await joined.json() as { party: { id: string } }).party.id;
    await fetch(`${base}/api/admin/queue/pause`, { method: "POST", headers });
    const state = await fetch(`${base}/api/admin/state`, { headers });
    const ids = (await state.json() as { nextLoad: { partyIds: string[] } }).nextLoad.partyIds;
    await fetch(`${base}/api/admin/call`, { method: "POST", headers, body: JSON.stringify({ partyIds: ids }) });
    await fetch(`${base}/api/admin/parties/${partyId}/boarded`, { method: "POST", headers });
    await fetch(`${base}/api/admin/ride/start`, { method: "POST", headers });
    await first.close();

    now += 60_000;
    const second = await createApp({
      dbPath,
      pin: "1225",
      now: () => now,
      rideMs: 10 * 60 * 1000,
    });
    const port2 = await second.listen(0, "127.0.0.1");
    const base2 = `http://127.0.0.1:${port2}`;
    const health = await fetch(`${base2}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, database: "sqlite" });
    const again = await fetch(`${base2}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "1225" }),
    });
    const headers2 = { Authorization: `Bearer ${(await again.json() as { token: string }).token}` };
    const restored = await fetch(`${base2}/api/admin/state`, { headers: headers2 });
    const body = await restored.json() as {
      queue: { status: string };
      ride: { status: string; departedAt: string; remainingSeconds: number } | null;
    };
    assert.equal(body.queue.status, "paused");
    assert.equal(body.ride?.status, "out");
    assert.equal(body.ride?.departedAt, "2026-12-19T23:00:00.000Z");
    assert.equal(body.ride?.remainingSeconds, 9 * 60);
    const csv = await fetch(`${base2}/api/admin/emails.csv`, { headers: headers2 });
    assert.match(await csv.text(), /Bode Family,bode@example.com,4,/);
    const walk = await fetch(`${base2}/api/admin/walkup`, {
      method: "POST",
      headers: { ...headers2, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Walk Up", size: 1 }),
    });
    const walked = await walk.json() as { waiting: Array<{ ticket: number }> };
    assert.equal(walk.status, 201);
    assert.ok(walked.waiting.some((party) => party.ticket === 2));
    const next = await fetch(`${base2}/api/tickets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Next Family", size: 1 }),
    });
    assert.equal(next.status, 403);
    await second.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
