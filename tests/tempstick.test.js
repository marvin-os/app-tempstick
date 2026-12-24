"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ts = require(path.join(__dirname, "..", "skills", "tempstick", "tempstick.js"));

test("num: parses the API's stringly numbers and leaves non-numbers alone", () => {
  assert.equal(ts.num("900"), 900);
  assert.equal(ts.num("-99"), -99);
  assert.equal(ts.num("3.26"), 3.26);
  assert.equal(ts.num(22.55), 22.55);
  assert.equal(ts.num(""), null);
  assert.equal(ts.num(null), null);
  assert.equal(ts.num(undefined), null);
  assert.equal(ts.num("n"), "n"); // EX probe "no reading"
});

test("cToF: Celsius → Fahrenheit, rounded, pass-through for non-numbers", () => {
  assert.equal(ts.cToF(0), 32);
  assert.equal(ts.cToF(100), 212);
  assert.equal(ts.cToF("22.55"), 72.6);
  assert.equal(ts.cToF(-40), -40);
  assert.equal(ts.cToF(4.44, 2), 39.99);
  assert.equal(ts.cToF("n"), "n");
  assert.equal(ts.cToF(""), null);
});

test("batteryPct: straight line 2.3 V → 0 %, 3.0 V → 100 %, clamped; 0 V → 100 like the API", () => {
  assert.equal(ts.batteryPct(2.3), 0);
  assert.equal(ts.batteryPct(3.0), 100);
  assert.equal(ts.batteryPct("2.65"), 50);
  assert.equal(ts.batteryPct(3.39), 100);
  assert.equal(ts.batteryPct(2.0), 0);
  assert.equal(ts.batteryPct(0), 100);
  assert.equal(ts.batteryPct("n"), null);
});

test("parseApiTime: all three documented UTC formats → ISO-8601", () => {
  assert.equal(ts.parseApiTime("2026-10-14 21:45:26Z"), "2026-10-14T21:45:26.000Z");
  assert.equal(ts.parseApiTime("2026-10-14 21:45:26-00:00Z"), "2026-10-14T21:45:26.000Z");
  assert.equal(ts.parseApiTime("2026-10-14 21:45:26"), "2026-10-14T21:45:26.000Z");
  assert.equal(ts.parseApiTime(""), null);
  assert.equal(ts.parseApiTime(null), null);
  assert.equal(ts.parseApiTime("garbage"), null);
});

test("tzOffsetSeconds: seconds WEST of UTC (JS getTimezoneOffset notation)", () => {
  const summer = new Date("2026-07-01T12:00:00Z");
  const winter = new Date("2026-01-15T12:00:00Z");
  assert.equal(ts.tzOffsetSeconds("UTC", summer), 0);
  assert.equal(ts.tzOffsetSeconds("America/Denver", summer), 21600); // MDT, as in the docs
  assert.equal(ts.tzOffsetSeconds("America/Denver", winter), 25200); // MST
  assert.equal(ts.tzOffsetSeconds("America/New_York", summer), 14400); // EDT, as in the docs
  assert.equal(ts.tzOffsetSeconds("Europe/London", summer), -3600); // BST, as in the docs
  assert.equal(ts.tzOffsetSeconds("Asia/Kolkata", winter), -19800);
  assert.throws(() => ts.tzOffsetSeconds("Mars/Olympus_Mons"), /unknown time zone/);
});

test("summariseReadings: min / max / avg with timestamps, count, probe + offline extras", () => {
  const readings = [
    { temperature: 20.0, humidity: 40, voltage: 3.2, sensor_time: "2026-10-14 15:00:00Z", offline: 0 },
    { temperature: "22.5", humidity: "45", tcTemp: 21, sensor_time: "2026-10-14 15:15:00Z", offline: 1 },
    { temperature: 18.5, humidity: 50, tcTemp: "n", sensor_time: "2026-10-14 15:30:00Z", offline: 0 },
  ];
  const s = ts.summariseReadings(readings);
  assert.equal(s.count, 3);
  assert.equal(s.first, "2026-10-14T15:00:00.000Z");
  assert.equal(s.last, "2026-10-14T15:30:00.000Z");
  assert.deepEqual(s.temperature, { min: 18.5, minAt: "2026-10-14T15:30:00.000Z", max: 22.5, maxAt: "2026-10-14T15:15:00.000Z", avg: 20.33, count: 3 });
  assert.equal(s.humidity.min, 40);
  assert.equal(s.humidity.max, 50);
  assert.equal(s.humidity.avg, 45);
  assert.equal(s.probeTemperature.count, 1); // "n" excluded
  assert.equal(s.probeTemperature.min, 21);
  assert.equal(s.offlineReadings, 1);
  assert.equal(ts.summariseReadings([]).temperature, null);
});

test("summariseSensor: parses strings, derives online, battery, ISO times, optional °F", () => {
  const raw = {
    sensor_id: "TS00DEF456",
    sensor_name: "Front Office",
    type: "DHT",
    version: "2013",
    offline: "1",
    last_temp: 22.58,
    last_humidity: 36.2,
    last_voltage: "3.39",
    rssi: "-67",
    last_checkin: "2026-10-14 21:45:31",
    next_checkin: "2026-10-14 22:00:31",
    send_interval: "900",
    alert_interval: "900",
    alert_temp_below: "-99",
    alert_temp_above: "200",
    connection_sensitivity: "2",
    temp_offset: 0,
    humidity_offset: 0,
  };
  const s = ts.summariseSensor(raw, {});
  assert.equal(s.sensorId, "TS00DEF456");
  assert.equal(s.online, false);
  assert.equal(s.temperatureC, 22.58);
  assert.equal(s.temperatureF, undefined);
  assert.equal(s.batteryPct, 100); // derived from voltage when battery_pct absent
  assert.equal(s.rssi, -67);
  assert.equal(s.lastCheckin, "2026-10-14T21:45:31.000Z");
  assert.equal(s.sendIntervalSec, 900);
  assert.equal(s.thresholds.tempBelowC, -99);
  assert.equal("probeTemperatureC" in s, false);
  const f = ts.summariseSensor({ ...raw, offline: "0", battery_pct: 87, last_messages: [{ temperature: 20, humidity: 40, voltage: "3.1", RSSI: "-40", time_to_connect: "1.0", sensor_time_utc: "2026-10-14 21:45:26" }] }, { fahrenheit: true });
  assert.equal(f.online, true);
  assert.equal(f.batteryPct, 87);
  assert.equal(f.temperatureF, 72.6);
  assert.equal(f.thresholds.tempAboveF, 392);
  assert.equal(f.lastReadings.length, 1);
  assert.equal(f.lastReadings[0].temperatureF, 68);
  assert.equal(f.lastReadings[0].rssi, -40);
});

test("summariseReading: per-sensor-type fields", () => {
  const ex = ts.summariseReading({ temperature: 20.23, humidity: 42.7, tcTemp: 20.56, pwr: 1, rssi: -76, time_to_connect: 12, voltage: 3.23, sensor_time: "2026-10-14 15:52:32Z", offline: 0 }, { fahrenheit: true });
  assert.equal(ex.probeTemperatureC, 20.56);
  assert.equal(ex.probeTemperatureF, 69);
  assert.equal(ex.externalPower, true);
  assert.equal(ex.offline, false);
  const v1 = ts.summariseReading({ temperature: 20.65, humidity: 45.1, rssi: 0, time_to_connect: 0, voltage: 3.31, sensor_time: "2026-10-14 15:49:40Z", offline: 0 }, {});
  assert.equal("probeTemperatureC" in v1, false);
  assert.equal("externalPower" in v1, false);
  assert.equal("temperatureF" in v1, false);
});

test("summariseNotification: parses event_data JSON and embedded sensor", () => {
  const n = ts.summariseNotification({ id: "1", sensor_id: "TS1", alert_id: "9", event_type: "temperature", event_message: "above 45 F (69.6 F)", event_data: '{"alert_condition":"above","alert_value":"45 F","reading_value":"69.6 F"}', created: "2022-05-11 17:37:21Z", sensor: { sensor_name: "Fridge" } });
  assert.equal(n.sensorName, "Fridge");
  assert.deepEqual(n.eventData, { alert_condition: "above", alert_value: "45 F", reading_value: "69.6 F" });
  assert.equal(n.created, "2022-05-11T17:37:21.000Z");
  assert.equal(ts.summariseNotification({ event_data: "not json" }).eventData, "not json");
});

test("summariseAlert: booleans from '1'/'0' strings", () => {
  const a = ts.summariseAlert({ id: "4821", alert_name: "Temperature", reading_type: "temperature", reading_condition: "above", reading_value: "7.20", enabled: "1", always_active: "0", sensors_global: "1", sensors: [], push_notifications: "1" });
  assert.equal(a.value, 7.2);
  assert.equal(a.enabled, true);
  assert.equal(a.alwaysActive, false);
  assert.equal(a.allSensors, true);
  assert.equal(a.pushNotifications, true);
  assert.equal(a.emailTextNotifications, undefined);
});

test("buildSensorUpdate: merges changes over current values, maps sentinel thresholds to ''", () => {
  const current = {
    sensor_id: "TS1",
    sensor_name: "Old",
    send_interval: "900",
    alert_interval: "900",
    use_alert_interval: 0,
    alert_temp_below: "-99",
    alert_temp_above: "200",
    alert_humidity_below: "-99",
    alert_humidity_above: "100",
    connection_sensitivity: "2",
    use_offset: 0,
    temp_offset: 0,
    humidity_offset: 0,
  };
  const body = ts.buildSensorUpdate(current, { sensor_name: "New", alert_temp_above: "5" });
  assert.deepEqual(body, {
    sensor_name: "New",
    send_interval: "900",
    use_alert_interval: "0",
    alert_interval: "900",
    alert_temp_below: "",
    alert_temp_above: "5",
    alert_humidity_below: "",
    alert_humidity_above: "",
    connection_sensitivity: "2",
    use_offset: "0",
    temp_offset: "0",
    humidity_offset: "0",
  });
  // real thresholds survive; v1 blanks stay blank
  const b2 = ts.buildSensorUpdate({ ...current, alert_temp_below: "2", alert_temp_above: "" }, {});
  assert.equal(b2.alert_temp_below, "2");
  assert.equal(b2.alert_temp_above, "");
  // unnamed sensor falls back to its id
  assert.equal(ts.buildSensorUpdate({ ...current, sensor_name: "" }, {}).sensor_name, "TS1");
  // never-saved settings default sensibly
  const b3 = ts.buildSensorUpdate({ sensor_id: "X", send_interval: "3600" }, { sensor_name: "N" });
  assert.equal(b3.alert_interval, "3600");
  assert.equal(b3.connection_sensitivity, "2");
});

test("buildSensorUpdate: validation", () => {
  const cur = { sensor_name: "S", send_interval: "900", alert_interval: "900", connection_sensitivity: "2" };
  assert.throws(() => ts.buildSensorUpdate(cur, { send_interval: "1000" }), /send_interval must be one of/);
  assert.throws(() => ts.buildSensorUpdate(cur, { alert_interval: "1800" }), /alert_interval \(1800\) must be <= send_interval \(900\)/);
  assert.throws(() => ts.buildSensorUpdate(cur, { connection_sensitivity: "11" }), /connection_sensitivity must be 1-10/);
  assert.throws(() => ts.buildSensorUpdate(cur, { use_offset: "2" }), /use_offset must be 0 or 1/);
  assert.throws(() => ts.buildSensorUpdate(cur, { alert_temp_above: "hot" }), /alert_temp_above must be a number or ""/);
  assert.doesNotThrow(() => ts.buildSensorUpdate(cur, { send_interval: "3600", alert_interval: "300" }));
});

test("parseArgs: boolean flags do not swallow positionals; negative numbers are values", () => {
  const { positional, flags } = ts.parseArgs(["readings", "TS1", "--allow-write", "--range", "custom", "--start=2026-01-01", "--temp-below", "-5", "--summary"]);
  assert.deepEqual(positional, ["readings", "TS1"]);
  assert.equal(flags["allow-write"], true);
  assert.equal(flags.range, "custom");
  assert.equal(flags.start, "2026-01-01");
  assert.equal(flags["temp-below"], "-5");
  assert.equal(flags.summary, true);
  const empty = ts.parseArgs(["update-sensor", "TS1", "--temp-above", "", "--allow-write"]);
  assert.equal(empty.flags["temp-above"], "");
});

test("isIsoDate", () => {
  assert.equal(ts.isIsoDate("2026-10-14"), true);
  assert.equal(ts.isIsoDate("2026-13-01"), false);
  assert.equal(ts.isIsoDate("10/14/2026"), false);
});

test("declared source: resources line up with the CLI's endpoints and the recipe field", () => {
  const path = require("path");
  const decl = require(path.join(__dirname, "..", "sources", "tempstick", "marvinos-source.json"));
  const recipe = require(path.join(__dirname, "..", "connections", "tempstick", "marvinos-connection.json"));
  const app = require(path.join(__dirname, "..", "app-manifest.json"));
  assert.equal(decl.baseUrl, "https://tempstickapi.com/api/v1"); // `API` in tempstick.js
  assert.deepEqual(decl.auth, { scheme: "header", name: "X-API-Key", value: "fields.apiKey" });
  assert.ok(recipe.methods[0].fields.some((f) => f.name === "apiKey"));
  assert.deepEqual(app.dataSources, [{ source: "tempstick", connectionProviderKey: "tempstick", engine: "declared" }]);
  const byName = Object.fromEntries(decl.resources.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName), ["sensors", "readings", "alerts", "notifications"]);
  assert.equal(byName.sensors.path, "/sensors/all");
  assert.equal(byName.readings.path, "/sensor/{parent.sensor_id}/readings");
  assert.deepEqual(byName.readings.primaryKey, ["sensor_id", "sensor_time"]);
  assert.equal(byName.readings.parentKey, "sensor_id");
  assert.equal(byName.readings.query.setting, "30_days");
  assert.equal(byName.notifications.pagination.firstPage, 0);
  assert.equal(byName.notifications.pagination.sizeParam, "items_per_page");
  assert.ok(byName.notifications.pagination.size <= 100, "API caps items_per_page at 100");
  // one call every ~7 s stays inside 60 calls / endpoint / 6 min with headroom
  assert.ok(decl.limits.requestsPerSecond * 360 < 60);
});
