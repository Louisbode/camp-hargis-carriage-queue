import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { HttpError } from "./errors.js";
import { openStore } from "./open-store.js";
import { createQueue, type QueueService } from "./queue.js";
import type { QueueStatus } from "./shared/types.js";

const publicDir = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../public");

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
};

const PAGE_FILES: Record<string, string> = {
  "/": "/index.html",
  "/volunteer": "/volunteer.html",
  "/sign": "/sign.html",
};

export interface AppOptions {
  dbPath?: string;
  databaseUrl?: string;
  pin?: string;
  now?: () => number;
  rideMs?: number;
}

function pinFromEnv(override?: string): string {
  if (override && override.trim()) return override.trim();
  const fromEnv = process.env.VOLUNTEER_PIN?.trim();
  return fromEnv || "1225";
}

function rideMsFromEnv(override?: number): number {
  if (override && override > 0) return override;
  const minutes = Number(process.env.RIDE_MINUTES ?? "10");
  const safe = Number.isFinite(minutes) && minutes > 0 ? minutes : 10;
  return safe * 60 * 1000;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > 20_000) throw new HttpError(413, "That request is too large.");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "Send a JSON object.");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "That was not valid JSON.");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function securityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'",
  );
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return req.socket.remoteAddress || "unknown";
}

function tokenFrom(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return token;
  }
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === "hargis_volunteer") return decodeURIComponent(rest.join("="));
  }
  return null;
}

function setSessionCookie(req: IncomingMessage, res: ServerResponse, token: string): void {
  const secure = req.headers["x-forwarded-proto"] === "https";
  const pieces = [
    `hargis_volunteer=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=64800",
  ];
  if (secure) pieces.push("Secure");
  res.setHeader("Set-Cookie", pieces.join("; "));
}

function clearSessionCookie(res: ServerResponse): void {
  res.setHeader("Set-Cookie", "hargis_volunteer=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
}

function safeGuestUrl(raw: string): string | null {
  if (raw.length > 500) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function resolveStatic(pathname: string): string | null {
  const mapped = PAGE_FILES[pathname] ?? pathname;
  if (mapped.includes("\0") || mapped.includes("..")) return null;
  const relative = mapped.replace(/^\/+/, "");
  if (!relative) return null;
  const full = path.resolve(publicDir, relative);
  if (full !== publicDir && !full.startsWith(publicDir + path.sep)) return null;
  return full;
}

function ticketNumber(value: string | null): number | null {
  if (!value || !/^\d{1,6}$/.test(value)) return null;
  const ticket = Number(value);
  if (!Number.isInteger(ticket) || ticket < 1) return null;
  return ticket;
}

export async function createApp(options: AppOptions = {}) {
  const db = await openStore({
    dbPath: options.dbPath,
    databaseUrl: options.databaseUrl,
  });
  const listeners = new Set<() => void>();
  let queue: QueueService;
  queue = createQueue({
    db,
    pin: pinFromEnv(options.pin),
    now: options.now ?? (() => Date.now()),
    rideMs: rideMsFromEnv(options.rideMs),
    onChange: () => {
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          console.error("Failed to push a queue update", error);
        }
      }
    },
  });

  const tick = setInterval(() => {
    void queue.reconcile().then((due) => {
      if (!due) return;
      for (const listener of listeners) {
        try {
          listener();
        } catch (error) {
          console.error("Failed to push a queue update", error);
        }
      }
    }).catch((error: unknown) => {
      console.error("Failed to reconcile the ride timer", error);
    });
  }, 2000);
  tick.unref?.();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res);
    const url = new URL(req.url || "/", "http://localhost");
    const method = req.method || "GET";
    const token = tokenFrom(req);

    if (method === "GET" && (url.pathname === "/api/health" || url.pathname === "/health")) {
      const connected = await db.ping();
      sendJson(res, connected ? 200 : 503, { ok: connected, database: db.kind });
      return;
    }

    if (method === "GET" && url.pathname === "/api/queue") {
      sendJson(res, 200, await queue.publicState());
      return;
    }

    if (method === "GET" && url.pathname === "/api/events") {
      const volunteer = url.searchParams.get("channel") === "volunteer";
      if (volunteer) await queue.adminState(token);
      const ticket = ticketNumber(url.searchParams.get("ticket"));
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      const write = () => {
        void (async () => {
          try {
            const payload = volunteer ? await queue.adminState(token) : await queue.guestPayload(ticket);
            if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
          } catch (error) {
            console.error("Failed to push a queue update", error);
          }
        })();
      };
      write();
      listeners.add(write);
      const ping = setInterval(() => {
        res.write(`: ping\n\n`);
      }, 15000);
      ping.unref?.();
      const end = () => {
        clearInterval(ping);
        listeners.delete(write);
      };
      req.on("close", end);
      res.on("error", end);
      return;
    }

    if (method === "GET" && url.pathname === "/api/qr.svg") {
      const target = safeGuestUrl(url.searchParams.get("url") || "");
      if (!target) throw new HttpError(400, "Enter a full http or https link.");
      const svg = await QRCode.toString(target, {
        type: "svg",
        errorCorrectionLevel: "H",
        margin: 2,
        color: { dark: "#14241c", light: "#ffffff" },
      });
      res.writeHead(200, {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(svg);
      return;
    }

    const ticketMatch = url.pathname.match(/^\/api\/tickets\/(\d{1,6})$/);
    if (method === "GET" && ticketMatch) {
      const ticket = ticketNumber(ticketMatch[1]);
      if (!ticket) throw new HttpError(404, "We can't find that ticket.");
      const payload = await queue.guestPayload(ticket);
      if (payload.missing) throw new HttpError(404, "We can't find that ticket.");
      sendJson(res, 200, payload);
      return;
    }

    if (method === "POST" && url.pathname === "/api/tickets") {
      const body = await readJson(req);
      const payload = await queue.signup(body.name, body.size, body.emailOptIn, body.email);
      sendJson(res, 201, payload);
      return;
    }

    const ticketAction = url.pathname.match(/^\/api\/tickets\/(\d{1,6})\/(leave|rejoin)$/);
    if (method === "POST" && ticketAction) {
      const ticket = ticketNumber(ticketAction[1]);
      if (!ticket) throw new HttpError(404, "We can't find that ticket.");
      const payload = ticketAction[2] === "leave" ? await queue.leave(ticket) : await queue.rejoin(ticket);
      sendJson(res, 200, payload);
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/login") {
      const body = await readJson(req);
      const session = await queue.login(body.pin, clientIp(req));
      setSessionCookie(req, res, session);
      sendJson(res, 200, { token: session });
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/logout") {
      await queue.logout(token);
      clearSessionCookie(res);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && url.pathname === "/api/admin/state") {
      sendJson(res, 200, await queue.adminState(token));
      return;
    }

    if (method === "GET" && url.pathname === "/api/admin/emails.csv") {
      const csv = await queue.exportOptInCsv(token);
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="hargis-opt-in-emails.csv"',
        "Cache-Control": "no-store",
      });
      res.end(`\uFEFF${csv}`);
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/walkup") {
      const body = await readJson(req);
      sendJson(res, 201, await queue.walkup(token, body.name, body.size));
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/load") {
      const body = await readJson(req);
      sendJson(res, 200, await queue.setLoad(token, body.partyIds));
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/load/auto") {
      sendJson(res, 200, await queue.useSuggestion(token));
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/call") {
      const body = await readJson(req);
      sendJson(res, 200, await queue.callNext(token, body.partyIds));
      return;
    }

    const partyAction = url.pathname.match(/^\/api\/admin\/parties\/([^/]+)\/(boarded|noshow|restore)$/);
    if (method === "POST" && partyAction) {
      const id = decodeURIComponent(partyAction[1]);
      const action = partyAction[2];
      const state = action === "boarded"
        ? await queue.markBoarded(token, id)
        : action === "noshow"
          ? await queue.markNoShow(token, id)
          : await queue.restore(token, id);
      sendJson(res, 200, state);
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/ride/start") {
      sendJson(res, 200, await queue.startRide(token));
      return;
    }

    if (method === "POST" && url.pathname === "/api/admin/ride/return") {
      sendJson(res, 200, await queue.carriageBack(token));
      return;
    }

    const queueAction = url.pathname.match(/^\/api\/admin\/queue\/(pause|resume|close|open|reset)$/);
    if (method === "POST" && queueAction) {
      if (queueAction[1] === "reset") {
        const body = await readJson(req);
        sendJson(res, 200, await queue.reset(token, body.confirm));
        return;
      }
      const status: QueueStatus = queueAction[1] === "pause"
        ? "paused"
        : queueAction[1] === "close"
          ? "closed"
          : "open";
      sendJson(res, 200, await queue.setQueueStatus(token, status));
      return;
    }

    if (method === "GET") {
      const file = resolveStatic(url.pathname);
      if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const ext = path.extname(file);
        const type = STATIC_TYPES[ext] ?? "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": type,
          "Cache-Control": "no-store",
        });
        fs.createReadStream(file).pipe(res);
        return;
      }
    }

    if (url.pathname.startsWith("/api/")) {
      throw new HttpError(404, "That queue address was not found.");
    }
    sendJson(res, 404, { error: "That page was not found." });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      console.error(error);
      sendJson(res, 500, { error: "Something went wrong. Please try again." });
    });
  });

  return {
    server,
    queue,
    listen(port: number, host = "0.0.0.0"): Promise<number> {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(port, host, () => {
          server.removeListener("error", onError);
          const address = server.address();
          const bound = typeof address === "object" && address ? address.port : port;
          resolve(bound);
        });
      });
    },
    async close(): Promise<void> {
      clearInterval(tick);
      listeners.clear();
      if (server.listening) {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      await db.close();
    },
  };
}
