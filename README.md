# Camp Hargis Christmas Carriage Ride

A mobile-first virtual queue for the Saturday, December 19, 2026 carriage ride at Camp Hargis Christian Camp. Guests scan a QR code, join from the phone they already have, and keep that page open. One carriage, six seats, about ten minutes a ride. No text messages and no accounts.

## Run it locally

```bash
npm install
npm test
npm run build
npm start
```

The app listens on `0.0.0.0:$PORT` (port 3000 if `PORT` is unset).

- Guest line: http://localhost:3000/
- Volunteer desk: http://localhost:3000/volunteer
- Printable sign: http://localhost:3000/sign

`npm run dev` reloads the server. Build the browser scripts first with `npm run build` so `/js/client/*.js` exists.

## Volunteer PIN

The desk is a 4-digit PIN, **default `1225`**. Change it before Saturday if the site is public — anyone who can open `/volunteer` and guess the PIN can run the line.

```bash
VOLUNTEER_PIN=1225 npm start
```

On Render, set `VOLUNTEER_PIN` in the dashboard. `render.yaml` marks it `sync: false` so the value is not stored in git. An empty variable falls back to `1225`.

## How a ride is built

Parties stay in the order they joined. For each carriage the app walks that line and takes a party when the group still fits in the open seats. A party that does not fit waits, and a later smaller party can fill the gap.

Example: a party of 4, then a party of 3, then a party of 2. The suggestion is **4 + 2**. The party of 3 leads the next carriage. The volunteer screen says so, and a tap adds or removes anyone before **Call next ride**.

Calling the load marks those families **Boarding now**. **Boarded** or **No-show** clears each party. No-shows sit in a skipped list and can be restored to the front. **Start 10-min ride** begins the countdown. **Carriage is back** finishes the ride early. When the timer ends, boarded parties are marked complete and the carriage is free.

Pause stops new guest signups and keeps everyone already in line. Close for the night does the same and stays closed until you reopen it. Walk-ups can still be added while the line is paused.

## Guest phones

The ticket number is stored in `localStorage`. If the tab closes or the signal drops, the same phone reopens on that ticket. **Already have a ticket?** looks the number up on another browser. Live updates use server-sent events, and the page polls every few seconds when the stream drops. The footer shows Live or Reconnecting and when the screen last updated.

A soft chime is off until a family turns it on.

### Camp email list

The signup form has an unchecked box: “Would you like to receive emails about Hargis Christian Camp and updates?” Checking it reveals an optional email field. A blank address is allowed. If they type one, it has to look like an email. Unchecking the box does not store an address, even if one was typed.

`emailOptIn` and `email` stay on the ticket after the ride is over. They are removed only when a volunteer confirms **Reset queue**. Before that, **Export Opted-In Emails (CSV)** downloads Name, Email, Party Size, and Timestamp. The download is PIN-protected (`GET /api/admin/emails.csv`). Addresses are not shown on the guest status screen.

## Print the signs

Open `/sign`, put the final public URL in the box, and print. The QR code is generated on the server (high error correction) and points at that URL. The toolbar is hidden on paper.

## Persistence

Without `DATABASE_URL`, the queue is a SQLite file at `DB_PATH` (default `data/queue.sqlite`). That is the local and test setup: no database to install.

With `DATABASE_URL`, the app uses PostgreSQL (`pg`, pool of 5) and creates the tables on startup. Queue status, the ride timer, the ticket counter, every ticket (including `emailOptIn` and `email`), and skipped parties all live in that database, so a restart keeps the line. SSL is on only when the URL has `sslmode=require` (or `verify-ca` / `verify-full`), or when `PGSSLMODE=require` or `DATABASE_SSL=true`. Render’s internal URL has none of those, so the private network stays unencrypted. An external URL with `sslmode=require` turns TLS on.

## Render

`render.yaml` is a free web service plus a free Postgres database in Ohio, the closest Render region to Camp Hargis in Alabama. Sync the blueprint from the repo. Render wires `DATABASE_URL` from the database’s internal connection string.

| Setting | Value |
| --- | --- |
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| Health check | `GET /api/health` (also `GET /health`) |
| Bind | `0.0.0.0` and `process.env.PORT` |

Environment variables:

| Variable | On Render | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | from the Postgres `connectionString` | Turns on Postgres. Leave unset for SQLite. |
| `VOLUNTEER_PIN` | set in the dashboard; app default `1225` | Volunteer desk |
| `RIDE_MINUTES` | `10` | Ride length and wait estimates |
| `PORT` | set by Render | HTTP port |
| `DB_PATH` | unused when `DATABASE_URL` is set | SQLite file for local dev |
| `DATABASE_SSL` | leave unset on Render | `true` forces TLS |
| `PGSSLMODE` | leave unset on Render | `require` forces TLS |

`GET /api/health` returns `200` with `{ "ok": true, "database": "postgres" }` when the database answers, and `503` when it does not. A free web service still sleeps after about 15 minutes of quiet. The first request wakes it; the line is still in Postgres. Export the CSV before **Reset queue**.

Other local settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `VOLUNTEER_PIN` | `1225` | Volunteer desk |
| `DB_PATH` | `data/queue.sqlite` | SQLite file when `DATABASE_URL` is unset |
| `RIDE_MINUTES` | `10` | Ride length used for the timer and wait estimates |

## Tests

```bash
npm test
npm run build
```

The suite covers 6-seat packing, queue transitions, the volunteer PIN, email opt-in validation, and the CSV export.
