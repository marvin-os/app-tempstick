#!/usr/bin/env node
"use strict";

/**
 * tempstick.js — minimal Temp Stick CLI (tempstickapi.com API v1).
 *
 * Zero npm dependencies; uses Node's global `fetch` / `FormData` (Node 18+).
 * Inside the MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route
 * every request through the mbx-proxy sidecar, which swaps the
 * `X-API-Key: proxy-internal` sentinel for the vaulted Temp Stick API key.
 * This script never sees or stores a key — do not add key handling here.
 *
 * API quirks this script normalises (see https://tempstickapi.com/docs/):
 *   - every response is {type: "success"|"error", message, data}; errors come
 *     back with HTTP 200, so `type` is what we check;
 *   - numbers are frequently strings ("900", "-99");
 *   - temperatures are always Celsius (offsets already applied);
 *   - timestamps are UTC in three slightly different formats;
 *   - the API wants multipart/form-data on POST and a descriptive User-Agent
 *     plus X-Client-Name / X-Client-Version on every call (else 406/429);
 *   - per key, each endpoint allows 60 calls per 6 minutes.
 *
 * Usage: node tempstick.js <command> [args] [--flags]   (see --help)
 */

const pkg = { name: "MarvinOS-TempStick", version: "0.1.0" };

const API = "https://tempstickapi.com/api/v1";
const API_KEY_SENTINEL = "proxy-internal";

const READING_RANGES = [
  "today",
  "6_hours",
  "12_hours",
  "24_hours",
  "yesterday",
  "this_week",
  "last_week",
  "7_days",
  "this_month",
  "last_month",
  "30_days",
  "three_months",
  "custom",
];
const SEND_INTERVALS = [120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
const DEFAULT_PER_PAGE = 25;
const MAX_PER_PAGE = 100;

const HELP = `tempstick — Temp Stick sensor CLI (auth injected by mbx-proxy)

Usage: node tempstick.js <command> [args] [--flags]

Sensors
  sensors [--format table]                   Every sensor on the account with its latest reading
  sensor <sensorId>                          One sensor: settings, thresholds, alerts, last 5 readings
  readings <sensorId> [--range 24_hours] [--tz America/Denver | --offset 21600]
           [--start YYYY-MM-DD --end YYYY-MM-DD]   (--range custom; up to 365 days)
           [--max-rows 500] [--format json|table|csv] [--summary]
                                             Readings for a time range, oldest first. --summary adds
                                             min / max / avg temperature + humidity and the count.
  notifications [--sensor <sensorId>] [--page 0] [--per-page 25] [--format table]
                                             Alert notifications from the last 7 days (all sensors,
                                             or one sensor)

Alerts
  alerts [--format table]                    Alert rules configured on the account
  alert <alertId>                            One alert rule (conditions, sensors, contacts, schedule)

Account
  user                                       The account behind the API key (name, tz, temp_pref, ...)
  timezones                                  Time zones accepted by set-display-prefs
  email-reports                              Email report settings + downloadable daily/weekly/monthly reports
  geo-location                               Suggested zip code for the next sensor setup

Writes (require --allow-write; only on an explicit user request)
  update-sensor <sensorId> [--name "..."] [--send-interval 900] [--alert-interval 300]
           [--use-alert-interval 0|1] [--temp-below C] [--temp-above C]
           [--humidity-below %] [--humidity-above %] [--connection-sensitivity 1-10]
           [--use-offset 0|1] [--temp-offset N] [--humidity-offset N] --allow-write
                                             Update a sensor's settings. Fields you omit are re-sent
                                             from the sensor's current values (the API requires the
                                             full set). Thresholds are Celsius; pass "" to clear one.
  set-location <sensorId> --zip 80202 [--zip-source user|ip|saved] --allow-write
                                             Set the zip / postal code a sensor is installed in
  set-display-prefs [--timezone America/New_York] [--temp-pref F|C] [--chart-fill 0|1] --allow-write
                                             Update the account's display preferences

Conventions
  <sensorId>   the id printed on the device / returned as sensor_id (TS00ABC123, EX00ABC123, 14524218)
  --json       print the raw API response instead of the summarised shape
  --compact    print compact JSON (default is pretty-printed)
  --format     json (default) | table (aligned text) | csv — for list commands
  --fahrenheit add *_f fields next to every Celsius value in summarised output
  --range      ${READING_RANGES.join(" | ")}
  --tz         IANA zone used to place day/week/month boundaries (converted to the API's offset)
  --offset     the API's raw offset: seconds WEST of UTC (JS getTimezoneOffset()*60), e.g. 21600 = MDT

Exit codes
  0 ok · 1 API error · 2 usage error · 3 network error · 4 auth (401/407: connect the API key) ·
  5 refused write (re-run with --allow-write only when the user explicitly asked for the change) ·
  6 rate limited (60 calls / endpoint / 6 min — wait before retrying)

Examples
  node tempstick.js sensors --format table
  node tempstick.js sensor TS00ABC123 --fahrenheit
  node tempstick.js readings TS00ABC123 --range 24_hours --summary --max-rows 0
  node tempstick.js readings TS00ABC123 --range custom --start 2026-10-01 --end 2026-10-14 --tz America/Denver --format csv
  node tempstick.js notifications --sensor TS00ABC123 --per-page 50 --format table
  node tempstick.js alerts --format table
  node tempstick.js update-sensor TS00ABC123 --name "Walk-in Cooler" --send-interval 900 --allow-write
  node tempstick.js set-location TS00ABC123 --zip 80202 --allow-write
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["allow-write", "json", "compact", "fahrenheit", "summary", "help", "h"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      flags[key] = m[2];
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function fail(msg, code = 2) {
  process.stderr.write(`tempstick: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`tempstick: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function int(v, label, fallback) {
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) fail(`${label} must be an integer`);
  return n;
}

function requireArg(v, label) {
  if (v === undefined || String(v).trim() === "") fail(`missing <${label}>`);
  return String(v).trim();
}

function enc(s) {
  return encodeURIComponent(String(s));
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** "900" → 900, "-99" → -99, "" → null, 3.5 → 3.5, "n" → "n" (left as-is). */
function num(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  const s = String(v).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : v;
}

/** Celsius → Fahrenheit, rounded to `digits` (default 1). Non-numeric input passes through. */
function cToF(c, digits = 1) {
  const n = num(c);
  if (typeof n !== "number") return n;
  const f = n * 1.8 + 32;
  const p = 10 ** digits;
  return Math.round(f * p) / p;
}

/**
 * Battery percentage from voltage on Temp Stick's straight line: 2.3 V → 0 %,
 * 3.0 V → 100 %, clamped. Mirrors the docs' example; 0 V (not reported) → 100
 * to match the API's own `battery_pct`.
 */
function batteryPct(voltage) {
  const v = num(voltage);
  if (typeof v !== "number") return null;
  if (v === 0) return 100;
  const pct = (v - 2.3) / 0.007;
  return Math.round(Math.max(0, Math.min(100, pct)));
}

/**
 * Parse any of the API's UTC timestamp formats into an ISO-8601 string:
 *   "2026-10-14 21:45:26Z", "2026-10-14 21:45:26-00:00Z", "2026-10-14 21:45:26".
 * The docs' rule: take the first 19 characters and read them as UTC.
 */
function parseApiTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const s = String(value).trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(s);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The API's `offset` query parameter for an IANA zone at a given instant:
 * seconds WEST of UTC (JavaScript `getTimezoneOffset() * 60` notation), so
 * America/Denver in summer → 21600, Europe/London in summer → -3600, UTC → 0.
 */
function tzOffsetSeconds(tz, at = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(at);
  } catch (e) {
    throw new Error(`unknown time zone "${tz}" (use an IANA name such as America/Denver)`);
  }
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  const localMinusUtcMs = asUtc - Math.floor(at.getTime() / 1000) * 1000;
  return Math.round(-localMinusUtcMs / 1000) + 0; // + 0 normalises -0
}

/** min / max / avg / count over numeric values of `key` in `readings`. */
function summariseReadings(readings) {
  const stat = (key) => {
    const vals = (readings || []).map((r) => num(r[key])).filter((v) => typeof v === "number");
    if (!vals.length) return null;
    const sum = vals.reduce((a, b) => a + b, 0);
    let minIdx = 0;
    let maxIdx = 0;
    vals.forEach((v, i) => {
      if (v < vals[minIdx]) minIdx = i;
      if (v > vals[maxIdx]) maxIdx = i;
    });
    const withKey = (readings || []).filter((r) => typeof num(r[key]) === "number");
    return {
      min: vals[minIdx],
      minAt: parseApiTime(withKey[minIdx] && withKey[minIdx].sensor_time),
      max: vals[maxIdx],
      maxAt: parseApiTime(withKey[maxIdx] && withKey[maxIdx].sensor_time),
      avg: Math.round((sum / vals.length) * 100) / 100,
      count: vals.length,
    };
  };
  const out = {
    count: (readings || []).length,
    first: parseApiTime(readings && readings[0] && readings[0].sensor_time),
    last: parseApiTime(readings && readings.length ? readings[readings.length - 1].sensor_time : null),
    temperature: stat("temperature"),
    humidity: stat("humidity"),
  };
  const tc = stat("tcTemp");
  if (tc) out.probeTemperature = tc;
  const offline = (readings || []).filter((r) => num(r.offline) === 1).length;
  if (offline) out.offlineReadings = offline;
  return out;
}

/** Validate a YYYY-MM-DD date string. */
function isIsoDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime());
}

/**
 * Build the multipart body for POST /sensor/{id} from the sensor's current
 * values merged with the requested changes. The API requires the full field
 * set; thresholds use "" when unused. Returns a plain object of string values.
 */
function buildSensorUpdate(current, changes) {
  const cur = current || {};
  // v2 sensors report an unused threshold as its sentinel default (-99 / 200 / 100);
  // the update endpoint wants "" for unused, so map the sentinel back.
  const UNUSED = { alert_temp_below: -99, alert_temp_above: 200, alert_humidity_below: -99, alert_humidity_above: 100 };
  const thr = (key) => {
    const v = num(cur[key]);
    return v === null || typeof v !== "number" || v === UNUSED[key] ? "" : String(v);
  };
  const pick = (key, fallback) => (changes[key] !== undefined ? String(changes[key]) : fallback);
  const body = {
    sensor_name: pick("sensor_name", cur.sensor_name || cur.sensor_id || ""),
    send_interval: pick("send_interval", String(num(cur.send_interval) ?? 3600)),
    use_alert_interval: pick("use_alert_interval", String(num(cur.use_alert_interval) ?? 0)),
    alert_interval: pick("alert_interval", String(num(cur.alert_interval) ?? num(cur.send_interval) ?? 3600)),
    alert_temp_below: pick("alert_temp_below", thr("alert_temp_below")),
    alert_temp_above: pick("alert_temp_above", thr("alert_temp_above")),
    alert_humidity_below: pick("alert_humidity_below", thr("alert_humidity_below")),
    alert_humidity_above: pick("alert_humidity_above", thr("alert_humidity_above")),
    connection_sensitivity: pick("connection_sensitivity", String(num(cur.connection_sensitivity) ?? 2)),
    use_offset: pick("use_offset", String(num(cur.use_offset) ?? 0)),
    temp_offset: pick("temp_offset", String(num(cur.temp_offset) ?? 0)),
    humidity_offset: pick("humidity_offset", String(num(cur.humidity_offset) ?? 0)),
  };
  const send = Number(body.send_interval);
  const alert = Number(body.alert_interval);
  if (!SEND_INTERVALS.includes(send)) throw new Error(`send_interval must be one of ${SEND_INTERVALS.join(", ")} (got ${body.send_interval})`);
  if (!SEND_INTERVALS.includes(alert)) throw new Error(`alert_interval must be one of ${SEND_INTERVALS.join(", ")} (got ${body.alert_interval})`);
  if (alert > send) throw new Error(`alert_interval (${alert}) must be <= send_interval (${send})`);
  const cs = Number(body.connection_sensitivity);
  if (!Number.isInteger(cs) || cs < 1 || cs > 10) throw new Error(`connection_sensitivity must be 1-10 (got ${body.connection_sensitivity})`);
  for (const k of ["use_alert_interval", "use_offset"]) {
    if (!["0", "1"].includes(body[k])) throw new Error(`${k} must be 0 or 1 (got ${body[k]})`);
  }
  for (const k of ["alert_temp_below", "alert_temp_above", "alert_humidity_below", "alert_humidity_above", "temp_offset", "humidity_offset"]) {
    if (body[k] !== "" && !Number.isFinite(Number(body[k]))) throw new Error(`${k} must be a number or "" (got ${body[k]})`);
  }
  return body;
}

// ---------------------------------------------------------------------------
// summarisers
// ---------------------------------------------------------------------------

function withF(obj, flags, pairs) {
  if (!flags.fahrenheit) return obj;
  for (const [cKey, fKey] of pairs) {
    if (obj[cKey] !== undefined && obj[cKey] !== null) obj[fKey] = cToF(obj[cKey]);
  }
  return obj;
}

function summariseSensor(s, flags) {
  const out = {
    sensorId: s.sensor_id,
    name: s.sensor_name || s.sensor_id,
    type: s.type,
    version: s.version,
    online: num(s.offline) === 0,
    lastCheckin: parseApiTime(s.last_checkin),
    nextCheckin: parseApiTime(s.next_checkin),
    temperatureC: num(s.last_temp),
    humidity: num(s.last_humidity),
    probeTemperatureC: s.last_tcTemp !== undefined ? num(s.last_tcTemp) : undefined,
    externalPower: s.last_pwr !== undefined ? num(s.last_pwr) === 1 : undefined,
    batteryPct: s.battery_pct !== undefined ? num(s.battery_pct) : batteryPct(s.last_voltage),
    voltage: num(s.last_voltage),
    rssi: num(s.rssi),
    ssid: s.ssid,
    sendIntervalSec: num(s.send_interval),
    alertIntervalSec: num(s.alert_interval),
    useAlertInterval: s.use_alert_interval !== undefined ? num(s.use_alert_interval) === 1 : undefined,
    thresholds: {
      tempBelowC: num(s.alert_temp_below),
      tempAboveC: num(s.alert_temp_above),
      humidityBelow: num(s.alert_humidity_below),
      humidityAbove: num(s.alert_humidity_above),
    },
    connectionSensitivity: num(s.connection_sensitivity),
    offsets: { useOffset: num(s.use_offset) === 1, temp: num(s.temp_offset), humidity: num(s.humidity_offset), probe: s.probe_temp_offset !== undefined ? num(s.probe_temp_offset) : undefined },
    zipCode: s.zip_code,
    alerts: s.alerts,
    nist: s.nist,
    created: parseApiTime(s.created),
    macAddress: s.sensor_mac_addr,
    id: s.id,
  };
  if (Array.isArray(s.last_messages)) {
    out.lastReadings = s.last_messages.map((m) =>
      withF(
        {
          time: parseApiTime(m.sensor_time_utc || m.sensor_time),
          temperatureC: num(m.temperature),
          humidity: num(m.humidity),
          voltage: num(m.voltage),
          rssi: num(m.RSSI ?? m.rssi),
          timeToConnect: num(m.time_to_connect),
        },
        flags,
        [["temperatureC", "temperatureF"]]
      )
    );
  }
  withF(out, flags, [
    ["temperatureC", "temperatureF"],
    ["probeTemperatureC", "probeTemperatureF"],
  ]);
  withF(out.thresholds, flags, [
    ["tempBelowC", "tempBelowF"],
    ["tempAboveC", "tempAboveF"],
  ]);
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function summariseReading(r, flags) {
  const out = {
    time: parseApiTime(r.sensor_time),
    temperatureC: num(r.temperature),
    humidity: num(r.humidity),
  };
  if (r.tcTemp !== undefined) out.probeTemperatureC = num(r.tcTemp);
  if (r.pwr !== undefined) out.externalPower = num(r.pwr) === 1;
  out.voltage = num(r.voltage);
  out.rssi = num(r.rssi);
  out.timeToConnect = num(r.time_to_connect);
  out.offline = num(r.offline) === 1;
  return withF(out, flags, [
    ["temperatureC", "temperatureF"],
    ["probeTemperatureC", "probeTemperatureF"],
  ]);
}

function summariseNotification(n) {
  let eventData = n.event_data;
  if (typeof eventData === "string") {
    try {
      eventData = JSON.parse(eventData);
    } catch {
      /* leave as string */
    }
  }
  return {
    id: n.id,
    sensorId: n.sensor_id || (n.sensor && n.sensor.sensor_id),
    sensorName: n.sensor && n.sensor.sensor_name,
    alertId: n.alert_id,
    eventType: n.event_type,
    message: n.event_message,
    eventData,
    created: parseApiTime(n.created),
  };
}

function summariseAlert(a) {
  return {
    id: a.id,
    name: a.alert_name,
    readingType: a.reading_type,
    condition: a.reading_condition,
    value: num(a.reading_value),
    message: a.alert_message,
    enabled: num(a.enabled) === 1,
    alwaysActive: num(a.always_active) === 1,
    allSensors: num(a.sensors_global) === 1,
    sensors: a.sensors,
    contacts: a.contacts,
    activeWhen: a.active_when,
    pushNotifications: a.push_notifications !== undefined ? num(a.push_notifications) === 1 : undefined,
    emailTextNotifications: a.email_text_notifications !== undefined ? num(a.email_text_notifications) === 1 : undefined,
    connectionSensitivity: a.connection_sensitivity !== undefined ? num(a.connection_sensitivity) : undefined,
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    "X-API-Key": API_KEY_SENTINEL,
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
    "X-Client-Name": pkg.name,
    "X-Client-Version": pkg.version,
  };
}

function withQuery(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

function probeWithHttps(url, headers) {
  const https = require("https");
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: "GET", headers }, (r) => {
      let body = "";
      r.setEncoding("utf8");
      r.on("data", (d) => (body += d));
      r.on("end", () =>
        resolve({
          ok: r.statusCode >= 200 && r.statusCode < 300,
          status: r.statusCode,
          headers: { get: (k) => r.headers[k.toLowerCase()] ?? null },
          text: async () => body,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

async function call(method, path, { query, form } = {}) {
  const url = withQuery(`${API}${path}`, query);
  const init = { method, headers: baseHeaders() };
  if (form) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(form)) fd.append(k, v === null || v === undefined ? "" : String(v));
    init.body = fd; // fetch sets multipart/form-data + boundary
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    // The Fetch spec turns a 407 into an opaque "fetch failed"; mbx-proxy
    // answers 407 when no key is connected. Re-probe with node:https (which
    // reaches the transparent proxy and sees the real status) so the agent
    // gets the connect hint instead of a generic network error.
    if (!form) res = await probeWithHttps(url, init.headers).catch(() => null);
    if (!res) fail(`network error calling ${url}: ${e.message}`, 3);
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const hint = res.headers.get("x-marvinos-proxy-hint");
    const err = { status: res.status, url, ...(hint ? { proxyHint: hint } : {}), body: data };
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    if (res.status === 401 || res.status === 407) {
      note("401/407 — no Temp Stick API key is connected (or it was rejected). Ask the user to connect their API key on the Temp Stick App page in MarvinOS (Account → Developers → Show Key). Never ask for the key in chat.");
      process.exit(4);
    }
    if (res.status === 429) {
      note("429 — Temp Stick is throttling this client. Wait (2s, 5s, 15s backoff) before retrying; do not poll a sensor more than once every 2 minutes.");
      process.exit(6);
    }
    if (res.status === 406) {
      note("406 — Temp Stick rejected the request headers (it requires a descriptive User-Agent + X-Client-Name/Version and no body on GET). This is a client bug; report it rather than retrying.");
    }
    process.exit(1);
  }
  // API-level errors arrive with HTTP 200.
  if (data && data.type === "error") {
    const msg = String(data.message || "unknown error");
    process.stderr.write(JSON.stringify({ status: res.status, url, apiError: msg, body: data }, null, 2) + "\n");
    if (/too many requests/i.test(msg)) {
      note("rate limited — each API key may call each endpoint 60 times per 6 minutes. Wait before retrying.");
      process.exit(6);
    }
    if (/invalid api key|unauthori[sz]ed|not authori[sz]ed|invalid key/i.test(msg)) {
      note("the API key was rejected — ask the user to reconnect it on the Temp Stick App page in MarvinOS.");
      process.exit(4);
    }
    process.exit(1);
  }
  return data;
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function printTable(headers, rows, footer) {
  if (!headers.length) return process.stdout.write("(no columns)\n");
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => cellText(r[i]).length)));
  const line = (cells) => cells.map((c, i) => cellText(c).padEnd(widths[i])).join("  ") + "\n";
  process.stdout.write(line(headers));
  process.stdout.write(widths.map((w) => "-".repeat(w)).join("  ") + "\n");
  for (const r of rows) process.stdout.write(line(r));
  if (footer) process.stdout.write(`\n${footer}\n`);
}

function csvEscape(v) {
  const s = cellText(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function printCsv(headers, rows) {
  process.stdout.write(headers.map(csvEscape).join(",") + "\n");
  for (const r of rows) process.stdout.write(r.map(csvEscape).join(",") + "\n");
}

/** Emit a list of flat objects as json | table | csv. `columns` picks/orders keys for table/csv. */
function emitList(objects, flags, { columns, meta, footer } = {}) {
  const format = str(flags.format) || "json";
  if (format === "json") return print({ ...(meta || {}), count: objects.length, items: objects }, flags);
  const headers = columns || Array.from(objects.reduce((set, o) => (Object.keys(o).forEach((k) => set.add(k)), set), new Set()));
  const rows = objects.map((o) => headers.map((h) => o[h]));
  if (format === "table") return printTable(headers, rows, footer || `${rows.length} row(s)`);
  if (format === "csv") return printCsv(headers, rows);
  fail("--format must be json, table or csv");
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

async function cmdSensors(pos, flags) {
  const raw = await call("GET", "/sensors/all");
  if (flags.json) return print(raw, flags);
  const items = ((raw.data && raw.data.items) || []).map((s) => summariseSensor(s, flags));
  items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const columns = ["sensorId", "name", "type", "online", "temperatureC", ...(flags.fahrenheit ? ["temperatureF"] : []), "humidity", "batteryPct", "rssi", "lastCheckin", "nextCheckin"];
  emitList(items, flags, { columns, meta: { groups: raw.data && raw.data.groups && raw.data.groups.length ? raw.data.groups : undefined } });
}

async function cmdSensor(pos, flags) {
  const id = requireArg(pos[1], "sensorId");
  const raw = await call("GET", `/sensor/${enc(id)}`);
  if (flags.json) return print(raw, flags);
  print(summariseSensor(raw.data || {}, flags), flags);
}

function readingsQuery(flags) {
  const range = str(flags.range) || "24_hours";
  if (!READING_RANGES.includes(range)) fail(`--range must be one of ${READING_RANGES.join(", ")}`);
  const q = { setting: range };
  if (range === "custom") {
    const start = str(flags.start);
    const end = str(flags.end);
    if (!start || !end) fail("--range custom needs --start YYYY-MM-DD and --end YYYY-MM-DD");
    if (!isIsoDate(start) || !isIsoDate(end)) fail("--start / --end must be YYYY-MM-DD");
    if (end < start) fail("--end must not be before --start");
    const days = (new Date(`${end}T00:00:00Z`) - new Date(`${start}T00:00:00Z`)) / 86400000 + 1;
    if (days > 365) fail(`custom range is ${days} days; the API allows at most 365`);
    q.start = start;
    q.end = end;
  } else if (flags.start || flags.end) {
    fail("--start / --end only apply with --range custom");
  }
  const tz = str(flags.tz);
  if (tz && flags.offset !== undefined) fail("pass either --tz or --offset, not both");
  if (tz) {
    try {
      q.offset = tzOffsetSeconds(tz);
    } catch (e) {
      fail(e.message);
    }
  } else if (flags.offset !== undefined) {
    q.offset = int(flags.offset, "--offset", undefined);
  }
  return q;
}

async function cmdReadings(pos, flags) {
  const id = requireArg(pos[1], "sensorId");
  const query = readingsQuery(flags);
  const raw = await call("GET", `/sensor/${enc(id)}/readings`, { query });
  if (flags.json) return print(raw, flags);
  if (raw.data === false || !raw.data) {
    fail("the API could not use that range (custom without start/end, end before start, >365 days, or before 2017) — check the parameters", 1);
  }
  const all = raw.data.readings || [];
  const maxRows = int(flags["max-rows"], "--max-rows", 500);
  const shown = maxRows === 0 ? all : all.slice(-maxRows); // newest tail when truncating
  const items = shown.map((r) => summariseReading(r, flags));
  const meta = {
    sensorId: id,
    range: query.setting,
    ...(query.offset !== undefined ? { offsetSeconds: query.offset } : {}),
    start: parseApiTime(raw.data.start),
    end: parseApiTime(raw.data.end),
    totalReadings: all.length,
    ...(shown.length < all.length ? { truncated: true, shown: shown.length } : {}),
  };
  if (flags.summary) {
    meta.summary = summariseReadings(all);
    if (flags.fahrenheit && meta.summary.temperature) {
      const t = meta.summary.temperature;
      meta.summary.temperature = { ...t, minF: cToF(t.min), maxF: cToF(t.max), avgF: cToF(t.avg) };
    }
    if (flags.fahrenheit && meta.summary.probeTemperature) {
      const t = meta.summary.probeTemperature;
      meta.summary.probeTemperature = { ...t, minF: cToF(t.min), maxF: cToF(t.max), avgF: cToF(t.avg) };
    }
  }
  if (shown.length < all.length) note(`showing the newest ${shown.length} of ${all.length} readings (raise --max-rows or pass --max-rows 0 for all; --summary covers every reading)`);
  const columns = ["time", "temperatureC", ...(flags.fahrenheit ? ["temperatureF"] : []), "humidity", ...(items.some((i) => i.probeTemperatureC !== undefined) ? ["probeTemperatureC", ...(flags.fahrenheit ? ["probeTemperatureF"] : [])] : []), "voltage", "rssi", "offline"];
  const footer = `${items.length} of ${all.length} reading(s) · ${meta.start} → ${meta.end}` + (meta.summary ? `\nsummary: ${JSON.stringify(meta.summary)}` : "");
  emitList(items, flags, { columns, meta, footer });
}

async function cmdNotifications(pos, flags) {
  const sensor = str(flags.sensor);
  const page = int(flags.page, "--page", 0);
  const perPage = int(flags["per-page"], "--per-page", DEFAULT_PER_PAGE);
  if (perPage < 1 || perPage > MAX_PER_PAGE) fail(`--per-page must be 1-${MAX_PER_PAGE}`);
  const path = sensor ? `/sensor/notifications/${enc(sensor)}` : "/user/notifications";
  const raw = await call("GET", path, { query: { page, items_per_page: perPage } });
  if (flags.json) return print(raw, flags);
  const items = ((raw.data && raw.data.items) || []).map(summariseNotification);
  const total = raw.data && raw.data.count !== undefined ? num(raw.data.count) : undefined;
  const meta = { ...(sensor ? { sensorId: sensor } : {}), page, perPage, total, window: "last 7 days" };
  emitList(items, flags, { columns: ["created", "sensorId", "sensorName", "eventType", "message", "alertId", "id"], meta, footer: `${items.length} shown · page ${page} · ${total ?? "?"} total in the last 7 days` });
}

async function cmdAlerts(pos, flags) {
  const raw = await call("GET", "/alerts/all");
  if (flags.json) return print(raw, flags);
  const items = (Array.isArray(raw.data) ? raw.data : []).map(summariseAlert);
  emitList(items, flags, { columns: ["id", "name", "readingType", "condition", "value", "enabled", "alwaysActive", "allSensors", "sensors"] });
}

async function cmdAlert(pos, flags) {
  const id = requireArg(pos[1], "alertId");
  const raw = await call("GET", `/alerts/${enc(id)}`);
  if (flags.json) return print(raw, flags);
  print(summariseAlert(raw.data || {}), flags);
}

async function cmdUser(pos, flags) {
  const raw = await call("GET", "/user");
  if (flags.json) return print(raw, flags);
  const u = raw.data || {};
  print(
    {
      id: u.id,
      email: u.email,
      name: [u.first_name, u.last_name].filter(Boolean).join(" ") || undefined,
      phone: u.phone || undefined,
      contactEmail: u.contact_email || undefined,
      timezone: u.timezone,
      tempPref: u.temp_pref,
      sensorCount: num(u.sensor_count),
      level: num(u.level),
      reports: { send: num(u.send_reports) === 1, daily: num(u.daily_reports) === 1, weekly: num(u.weekly_reports) === 1, monthly: num(u.monthly_reports) === 1, weeklyReportDay: num(u.weekly_report_day) },
      location: [u.city, u.state, u.zip].filter(Boolean).join(", ") || undefined,
    },
    flags
  );
}

async function cmdTimezones(pos, flags) {
  const raw = await call("GET", "/user/allowed-timezones");
  if (flags.json) return print(raw, flags);
  const items = Object.entries(raw.data || {}).map(([id, label]) => ({ timezone: id, label }));
  emitList(items, flags, { columns: ["timezone", "label"] });
}

async function cmdEmailReports(pos, flags) {
  const raw = await call("GET", "/user/email-reports");
  if (flags.json) return print(raw, flags);
  const d = raw.data || {};
  const reports = d.reports || {};
  const flat = [];
  for (const kind of ["daily", "weekly", "monthly"]) {
    for (const r of reports[kind] || []) flat.push({ type: r.type || kind, reportId: r.report_id, file: r.file, start: parseApiTime(r.date_start), end: parseApiTime(r.date_end), download: r.download });
  }
  print({ contacts: d.contacts, sensors: d.sensors, reports: flat }, flags);
}

async function cmdGeoLocation(pos, flags) {
  const raw = await call("GET", "/user/geo-location");
  if (flags.json) return print(raw, flags);
  print(raw.data, flags);
}

function requireWrite(flags, what) {
  if (!flags["allow-write"]) {
    fail(`${what} changes the account — re-run with --allow-write only if the user explicitly asked for this change`, 5);
  }
}

async function cmdUpdateSensor(pos, flags) {
  const id = requireArg(pos[1], "sensorId");
  requireWrite(flags, "update-sensor");
  const map = {
    name: "sensor_name",
    "send-interval": "send_interval",
    "alert-interval": "alert_interval",
    "use-alert-interval": "use_alert_interval",
    "temp-below": "alert_temp_below",
    "temp-above": "alert_temp_above",
    "humidity-below": "alert_humidity_below",
    "humidity-above": "alert_humidity_above",
    "connection-sensitivity": "connection_sensitivity",
    "use-offset": "use_offset",
    "temp-offset": "temp_offset",
    "humidity-offset": "humidity_offset",
  };
  const changes = {};
  for (const [flag, field] of Object.entries(map)) {
    if (flags[flag] !== undefined) changes[field] = flags[flag] === true ? "" : String(flags[flag]);
  }
  if (!Object.keys(changes).length) fail(`nothing to change — pass at least one of ${Object.keys(map).map((f) => `--${f}`).join(", ")}`);
  const current = (await call("GET", `/sensor/${enc(id)}`)).data || {};
  let form;
  try {
    form = buildSensorUpdate(current, changes);
  } catch (e) {
    fail(e.message);
  }
  const raw = await call("POST", `/sensor/${enc(id)}`, { form });
  if (flags.json) return print(raw, flags);
  print({ sensorId: id, updated: Object.keys(changes), sent: form, result: raw.data, message: raw.message }, flags);
}

async function cmdSetLocation(pos, flags) {
  const id = requireArg(pos[1], "sensorId");
  requireWrite(flags, "set-location");
  const zip = requireArg(str(flags.zip), "--zip");
  const source = str(flags["zip-source"]) || "user";
  if (!["user", "ip", "saved"].includes(source)) fail("--zip-source must be user, ip or saved");
  const raw = await call("POST", `/sensor/${enc(id)}/location`, { form: { zip_code: zip, zip_code_source: source } });
  if (flags.json) return print(raw, flags);
  print({ sensorId: id, result: raw.data, message: raw.message }, flags);
}

async function cmdSetDisplayPrefs(pos, flags) {
  requireWrite(flags, "set-display-prefs");
  const current = (await call("GET", "/user")).data || {};
  const timezone = str(flags.timezone) || current.timezone;
  const tempPref = (str(flags["temp-pref"]) || current.temp_pref || "F").toUpperCase();
  if (!["F", "C"].includes(tempPref)) fail("--temp-pref must be F or C");
  const form = { timezone, temp_pref: tempPref };
  if (flags["chart-fill"] !== undefined) {
    const cf = str(flags["chart-fill"]);
    if (!["0", "1"].includes(cf)) fail("--chart-fill must be 0 or 1");
    form.chart_fill = cf;
  } else if (current.chart_fill !== undefined) {
    form.chart_fill = String(num(current.chart_fill) ?? 1);
  }
  if (!flags.timezone && !flags["temp-pref"] && flags["chart-fill"] === undefined) fail("nothing to change — pass --timezone, --temp-pref and/or --chart-fill");
  const raw = await call("POST", "/user/display-preferences", { form });
  if (flags.json) return print(raw, flags);
  print({ sent: form, result: raw.data, message: raw.message }, flags);
}

const COMMANDS = {
  sensors: cmdSensors,
  sensor: cmdSensor,
  readings: cmdReadings,
  notifications: cmdNotifications,
  alerts: cmdAlerts,
  alert: cmdAlert,
  user: cmdUser,
  timezones: cmdTimezones,
  "email-reports": cmdEmailReports,
  "geo-location": cmdGeoLocation,
  "update-sensor": cmdUpdateSensor,
  "set-location": cmdSetLocation,
  "set-display-prefs": cmdSetDisplayPrefs,
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  if (!cmd || flags.help || flags.h || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  const fn = COMMANDS[cmd];
  if (!fn) fail(`unknown command "${cmd}" (see --help)`);
  await fn(positional, flags);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  num,
  cToF,
  batteryPct,
  parseApiTime,
  tzOffsetSeconds,
  summariseReadings,
  buildSensorUpdate,
  summariseSensor,
  summariseReading,
  summariseNotification,
  summariseAlert,
  parseArgs,
  isIsoDate,
  READING_RANGES,
  SEND_INTERVALS,
};
