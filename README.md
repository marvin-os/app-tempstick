# Temp Stick App for MarvinOS

Temp Stick WiFi temperature / humidity sensor monitoring via the `tempstick`
skill — a dependency-free Node CLI (`skills/tempstick/tempstick.js`) over the
[Temp Stick API v1](https://tempstickapi.com/docs/).

## What it covers

- **Sensors:** every sensor on the account with its latest reading, battery,
  Wi-Fi signal and check-in schedule; one sensor in full (thresholds, offsets,
  alert rules naming it, last five readings).
- **Readings:** history for a range (`today`, `6_hours` … `30_days`,
  `three_months`, or `custom` up to 365 days), oldest first, with an optional
  `--summary` (min / max / avg + timestamps of the extremes) over every reading
  in the range; `--tz <IANA>` places day / week boundaries in the user's zone;
  `json | table | csv` output; `--fahrenheit` adds `*F` fields next to the
  API's Celsius values.
- **Alerts:** configured alert rules, and the notifications that actually
  fired in the last 7 days (per sensor or account-wide).
- **Account:** user / display preferences, allowed time zones, email report
  archives, geo-location hint.
- **Writes (gated behind `--allow-write`):** update sensor settings (name,
  send / alert intervals, thresholds, connection sensitivity, offsets — omitted
  fields are re-sent from the current values because the API requires the full
  set), set sensor location, set display preferences. Alert rules and contacts
  are read-only in the public API.

Auth is a single account API key (`tempstick-api-key`), shared org-wide by
default or per user. It is injected on the wire by `mbx-proxy` as the
`X-API-Key` header; the script sends the `X-API-Key: proxy-internal` sentinel
and never handles the key. Users find the key at temperaturestick.com →
Account → Developers → Show Key and paste it on the Temp Stick App page in
MarvinOS.

API quirks the CLI normalises: errors arrive as HTTP 200 with
`type: "error"`; numbers are frequently strings; timestamps are UTC in three
formats; POSTs are multipart/form-data; the docs ask for a descriptive
`User-Agent` plus `X-Client-Name` / `X-Client-Version` (the CLI always sends
them; `curl` and `python-requests` default agents are refused with 406 / 429);
each endpoint allows 60 calls per key per 6 minutes (exit code 6 on throttle).

## Data sync (declared source)

`sources/tempstick/marvinos-source.json` declares Temp Stick as a
[declared REST data source](https://github.com/marvin-os/marvin/blob/development/docs/data/app-data-sync-contract.md):
MarvinOS's data-ingestion engine reads it on a schedule with the same
connection the skill uses (`X-API-Key` from the connection's `apiKey` field)
and lands the rows in the warehouse — no code in this repo runs.

| Resource | Endpoint | Key | Notes |
|---|---|---|---|
| `sensors` | `GET /sensors/all` → `data.items` | `sensor_id` | every sensor on the account with its latest reading |
| `readings` | `GET /sensor/{sensor_id}/readings?setting=30_days` → `data.readings` | `sensor_id` + `sensor_time` | fan-out per sensor; the engine stamps `sensor_id` on each row; the 30-day window is re-read each run and upserted by key |
| `alerts` | `GET /alerts/all` → `data` | `id` | configured alert rules |
| `notifications` | `GET /user/notifications` → `data.items` | `id` | fired alerts, 7-day retention upstream; `page` / `items_per_page=100`, pages from 0 |

Not declared: `/user` (one object, and the engine only reads a single-object
resource as a fan-out child), time zones, email reports, geo-location — the
CLI covers those. Throughput is capped at `requestsPerSecond: 0.15`
(one call every ~7 s, one lane) to stay well inside the 60-per-endpoint /
6-minute limit; a 4-sensor account syncs in 7 requests.

Temp Stick answers errors — including its rate limit — with HTTP 200 and
`{"type":"error", ...}`. Once
[marvin-os/marvin#6949](https://github.com/marvin-os/marvin/pull/6949) is
deployed the declaration gains a `responseStatus` block so the engine fails
the run on `type != "success"` and backs off on `"Too many requests"`
instead of treating the body as an invalid response. Until then the block is
omitted so the current ingestion validator accepts the bundle.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata + API_KEY authentication method
skills/tempstick/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] + requiredConnections
└── tempstick.js                           # the CLI
connections/tempstick/
└── marvinos-connection.json               # connection recipe (api_key method, test call, guidance)
sources/tempstick/
└── marvinos-source.json                   # declared REST data source (sensors, readings, alerts, notifications)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.

## GitHub-registered app

Like [`app-bigquery`](https://github.com/marvin-os/app-bigquery), this
repository lives **outside** the core monorepo and is registered with
MarvinOS from GitHub. It contains no registry envelope — just the normal
in-tree layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-tempstick apps/tempstick   # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js   # recipe coverage
node scripts/build-apps-aggregate.js        # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifest + cross-file consistency
npm test             # node --test — unit conversion, time parsing, tz offsets, summaries, update payloads
node skills/tempstick/tempstick.js --help
```

## License

MIT — see [LICENSE](LICENSE).
