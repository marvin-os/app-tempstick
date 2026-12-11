---
name: tempstick
description: "Temp Stick WiFi temperature / humidity sensors — list sensors with current readings and battery, pull reading history for a range with min/max/avg, check which sensors are offline or in alert, list alert rules and the last 7 days of notifications, and (only when asked) change sensor settings or location. Use when the user asks about fridge / freezer / room / warehouse temperatures, humidity, a sensor that went offline, or wants a temperature report. Auth is injected by the proxy — no key handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "🌡️",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> Temp Stick connection: the vaulted `tempstick-api-key`. `tempstick.js` sends
> `X-API-Key: proxy-internal` — a non-secret sentinel, the same idea as
> `Authorization: Bearer proxy-internal` in OAuth skills — and the proxy swaps
> in the real key on outbound HTTPS to `tempstickapi.com`. The real key never
> reaches the sandbox, by design.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste their API key into chat, and never put a key
>   in a header, env var or file yourself — just run the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing connection.
>   The key lives at temperaturestick.com → Account → Developers → Show Key;
>   the user pastes it on the **Temp Stick App page** in MarvinOS (Connect).
>   `tempstick.js` prints the `X-MarvinOS-Proxy-Hint` header as `proxyHint`.
> - Temp Stick returns API errors with HTTP **200** and `"type": "error"` —
>   the CLI detects this (exit 1; exit 6 for rate limiting, exit 4 if the key
>   was rejected). "Invalid sensor" means that id is not on the connected
>   account, not an auth problem.
> - To find out whether it works: **just run the command.**

# tempstick

Read and manage Temp Stick sensors from the sandbox. The CLI is dependency-free
and runs with `node` from this skill's directory (the `dir:` that
`marvin-caps skills` prints for `tempstick`):

```bash
node tempstick.js <command> [args] [--flags]
node tempstick.js --help
```

## When to use

✅ "What's the temperature in the walk-in cooler?", "are any sensors
offline?", "what was the max temp in the server room last night?", "give me
yesterday's readings as a CSV", "did anything alert over the weekend?", "how
is the battery on the freezer sensor?", "what thresholds are set on sensor
X?", "rename sensor X / change how often it checks in" (write — see Safety).

❌ Registering new sensors, firmware, Wi-Fi setup, billing, creating or
editing alert *rules* and contacts (the API only reads those), anything
needing the Temp Stick web app or mobile app.

## Workflow

1. **Find the sensor.** `node tempstick.js sensors --format table` lists every
   sensor with `sensorId`, `name`, `online`, current temperature / humidity,
   battery and last / next check-in. Match the user's words ("freezer",
   "server room") to `name`; if ambiguous, show the list and ask.
2. **Current state.** `sensor <sensorId>` gives the full picture: thresholds,
   check-in interval, offsets, which alert rules name it, and the last five
   readings. `online: false` means it missed enough check-ins to trip
   `connectionSensitivity`.
3. **History.** `readings <sensorId> --range 24_hours --summary` for the
   last day (`6_hours`, `7_days`, `30_days`, `yesterday`, `last_week`,
   `this_month`, … or `custom --start … --end …`, ≤ 365 days). `--summary`
   adds min / max / avg (with timestamps of the extremes) over **every**
   reading in the range even when the row list is truncated. Pass
   `--tz <IANA>` (e.g. the user's zone) so day / week boundaries land where
   they expect; otherwise the account's time zone is used.
4. **Alerts.** `notifications` = what actually fired in the last 7 days
   (`--sensor <id>` for one sensor). `alerts` = the rules that are configured.
5. **Summarise.** Temperatures from the API are **Celsius** with calibration
   offsets already applied. Add `--fahrenheit` to get `*F` fields alongside
   (check `user` → `tempPref` for what the account displays). Times are ISO
   UTC in summarised output — convert to the user's zone when you quote them.

## Commands

```bash
# Sensors
node tempstick.js sensors [--format table|csv] [--fahrenheit]
node tempstick.js sensor <sensorId> [--fahrenheit]
node tempstick.js readings <sensorId> [--range 24_hours] [--tz America/Denver] [--summary] \
                           [--max-rows 500] [--format table|csv] [--fahrenheit]
node tempstick.js readings <sensorId> --range custom --start 2026-10-01 --end 2026-10-14 --tz America/New_York
node tempstick.js notifications [--sensor <sensorId>] [--page 0] [--per-page 25] [--format table]

# Alerts
node tempstick.js alerts [--format table]
node tempstick.js alert <alertId>

# Account
node tempstick.js user
node tempstick.js timezones
node tempstick.js email-reports
node tempstick.js geo-location

# Writes — only on an explicit user request, always with --allow-write
node tempstick.js update-sensor <sensorId> --name "Walk-in Cooler" --allow-write
node tempstick.js update-sensor <sensorId> --send-interval 900 --alert-interval 300 --use-alert-interval 1 \
                                --temp-above 5 --temp-below "" --allow-write
node tempstick.js set-location <sensorId> --zip 80202 --allow-write
node tempstick.js set-display-prefs --timezone America/Chicago --temp-pref F --allow-write
```

Flags: `--json` prints the raw API response instead of the summarised shape
(use it when a field you need is not in the summary); `--compact` single-line
JSON; `--format table|csv` for list commands. `--range` is one of `today`,
`6_hours`, `12_hours`, `24_hours`, `yesterday`, `this_week`, `last_week`,
`7_days`, `this_month`, `last_month`, `30_days`, `three_months`, `custom`.
`--max-rows` (default 500) keeps the **newest** rows; `--max-rows 0` returns
everything (a 2-minute sensor produces ~720 readings/day, 50k/year max).
`--offset` is the API's raw value (seconds *west* of UTC) if you ever need it
instead of `--tz`.

Exit codes: `0` ok · `1` API error · `2` usage · `3` network · `4` auth
(401/407 or key rejected → Connect on the App page) · `5` refused write ·
`6` rate limited.

## Safety — writes and rate limits

1. **Never run `update-sensor`, `set-location` or `set-display-prefs`
   without the user's explicit ask.** The CLI refuses them (exit 5) unless
   `--allow-write` is given; only add it when the user asked for exactly that
   change, after telling them what you will send. `update-sensor` re-sends the
   sensor's current values for every field you omit (the API requires the
   full set) and prints the exact payload — echo it back so there is a record.
2. **Thresholds are Celsius.** If the user says "alert above 40 °F", convert
   (40 °F = 4.4 °C) before passing `--temp-above`. Pass `""` to clear one.
   `--send-interval` / `--alert-interval` must be one of 120, 300, 600, 900,
   1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400 seconds and alert ≤ send.
   Shorter intervals drain the battery faster — mention it.
3. **Rate limit: 60 calls per endpoint per API key per 6 minutes.** Each
   sensor's path counts separately. Sensors check in at most every 2 minutes,
   so never poll faster than that; prefer one `sensors` call over N `sensor`
   calls. On exit 6, wait — do not retry in a loop.
4. **One write per confirmation.** Don't loop writes over many sensors unless
   the user explicitly asked for a bulk change and reviewed the list.

## Notes

- Sensor ids are the strings printed on the device (`TS00ABC123`,
  `EX00ABC123`, or an 8-digit number on v1 sticks). Use `sensorId`, never the
  internal numeric `id`.
- Sensor types: `DHT` temperature + humidity; `US` adds external-power
  monitoring (`externalPower`); `EX` adds a thermocouple probe
  (`probeTemperatureC`, `"n"` when no probe reading).
- `readings` has no paging — the API returns the whole range. For long ranges
  use `--summary` and `--format csv` rather than dumping JSON into chat.
- `readings` with `"data": false` means the range was invalid (custom without
  start/end, end before start, > 365 days, or before 2017) — the CLI reports
  it as an error; fix the parameters rather than retrying.
- Notifications cover only the last 7 days; older history is not available
  from the API (the account's email reports are — see `email-reports`).
- Numbers arrive from the API as strings; the summarised output parses them.
  `--json` gives you the untouched payload.
- Output is JSON by default so it can be piped into further processing.
