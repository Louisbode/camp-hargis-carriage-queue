import { createApp } from "./server.js";

const port = Number(process.env.PORT);
const app = await createApp();

const bound = await app.listen(Number.isFinite(port) && port > 0 ? port : 3000, "0.0.0.0");
const database = process.env.DATABASE_URL?.trim() ? "postgres" : "sqlite";
console.log(`Camp Hargis carriage queue listening on http://0.0.0.0:${bound} (${database})`);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    app.close().then(() => process.exit(0)).catch(() => process.exit(1));
  });
}
