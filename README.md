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

## Persistence and Render

SQLite lives at `DB_PATH` (default `data/queue.sqlite`). The free Render web service in `render.yaml` uses that file on the instance disk.

That disk is ephemeral, and a free service sleeps after about 15 minutes of quiet. A restart or a fresh boot **clears the line and the email list**. Do not restart the service during the event. Export the CSV before **Reset queue**, and again at the end of the night if you need the addresses. This repo does not sign up for Render or any other host.

Other settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `VOLUNTEER_PIN` | `1225` | Volunteer desk |
| `DB_PATH` | `data/queue.sqlite` | SQLite file |
| `RIDE_MINUTES` | `10` | Ride length used for the timer and wait estimates |

Health check: `GET /api/health`.

## Tests

```bash
npm test
npm run build
```

The suite covers 6-seat packing, queue transitions, the volunteer PIN, email opt-in validation, and the CSV export.
