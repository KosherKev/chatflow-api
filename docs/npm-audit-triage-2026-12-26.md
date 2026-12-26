# npm audit triage, 2026-12-26

Scope: root `package.json` (API) and `render-worker/package.json`. Audited from `origin/main`.

## Counts

| Scope | Before (total: crit / high / mod / low) | After "fix now" |
|---|---|---|
| Root, all deps | 49 (5 / 25 / 18 / 1) | 20 (2 / 8 / 10 / 0) |
| Root, `--omit=dev` | 43 (5 / 22 / 15 / 1) | 18 (2 / 8 / 8 / 0) |
| `render-worker/` | 0 (no lockfile; audited from a temporary lockfile generated from its package.json, one dependency `playwright-core@1.49.1`) | unchanged |

The earlier "28 findings" figure is stale. It was 49 on current main.

## Remaining findings (after fix-now), by group

| Group | Sev | Runtime? | Pulled in by | Reachable here? | Fix | Class |
|---|---|---|---|---|---|---|
| `mongoose` / `mongodb` (driver 6.20, pinned `~6.20` by every mongoose 8.x) | critical | prod | `mongoose` (direct) | Partly. Driver timeout can expose other users' replies (<6.22) applies to the live DB path. OIDC auth is not used. SRV issue only matters if the connection string is attacker-controlled (it is operator-set). | Only via `mongoose@9` (semver-major, Node >=20.19, driver 7.9). Mongoose 8.24.15 is already the last 8.x. | Fix with care |
| `cheerio` chain: `cheerio`, `cheerio-select`, `css-select`, `css-what`, `domutils`, `htmlparser2`, `parse5`, `parse5-htmlparser2-tree-adapter`, `parse5-parser-stream` | high | prod | `cheerio` (direct) | Yes, the knowledge crawler (`src/services/knowledge/crawler.js`, `sitemap.js`) parses untrusted third-party HTML/XML, so a crafted page can burn CPU (DoS class, not code execution). Mitigated by `safeFetch` size cap (`maxBytes`), 30 s total crawl budget and 30 pages. | None. `cheerio@1.2.0` is the latest release. npm's suggested "fix" is a downgrade to 0.22.0, which is wrong. | No fix available (monitor; optionally lower `maxBytes`) |
| `firebase-admin` chain: `firebase-admin`, `@google-cloud/firestore`, `@google-cloud/storage`, `google-gax`, `retry-request`, `teeny-request`, nested `uuid@9` | moderate | prod | `firebase-admin` (direct) | Low. Only FCM push (`fcm.service.js`, `admin.messaging`) is used. The `uuid` flaw needs v3/v5/v6 with a caller-supplied buffer, which this code never does. Firestore and Storage are not used. | `firebase-admin@14.7.0`, semver-major | Fix with care |
| `nodemon` / `minimatch` | moderate | dev only | `nodemon` (direct devDep) | No. Local dev file watcher, not shipped. | `nodemon@3.1.11` (a downgrade; npm's suggestion) | Accept / ignore |

## Fixed now (in-range updates, lockfile only, `package.json` unchanged)

All applied by `npm audit fix` (no `--force`), all within existing semver ranges:

| Package | Sev | Direct parent | Change |
|---|---|---|---|
| `proxy-addr` | critical | express | 2.0.7 to 2.0.8 (IP spoofing via IPv4-mapped IPv6 in trust-proxy matching; `trust proxy` is set in `server.js`, so reachable) |
| `websocket-driver` | critical | firebase-admin (via faye-websocket) | 0.7.4 to 0.8.3 |
| `protobufjs`, `@protobufjs/utf8` | critical, moderate | firebase-admin / grpc | 7.5.4 to 7.6.6 |
| `ws` | high | socket.io | 8.18.3 to 8.23.4 |
| `engine.io`, `engine.io-client`, `socket.io-parser`, `socket.io-adapter` | high / moderate | socket.io (direct) | engine.io 6.6.13, parser 4.2.8, adapter 2.5.9 (Socket.IO is the realtime path) |
| `body-parser`, `qs`, `path-to-regexp`, `type-is` | high / moderate | express | 2.4.0, 6.17.2, 8.4.2, 2.1.0 |
| `multer` | high | direct | 2.0.2 to 2.5.0 (upload DoS; used for avatar, knowledge and chat uploads) |
| `morgan` | moderate | direct | 1.10.1 to 1.12.1 (log forging) |
| `undici` | high | cheerio | 7.29.1 to 7.30.5 |
| `fast-xml-parser`, `fast-xml-builder` | high | firebase-admin / storage | 5.12.2, 1.3.4 |
| `@grpc/grpc-js` | high | firebase-admin | 1.14.3 to 1.14.7 |
| `@fastify/busboy` | high | firebase-admin | 3.2.0 to 3.2.7 |
| `lodash`, `form-data`, `ip-address`, `semver`, `node-forge` (removed), `@tootallnate/once` | high to low | transitive | patch/minor bumps |
| `@google-cloud/storage`, `gaxios`, `firebase-admin` | moderate | direct/transitive | firebase-admin 13.6.1 to 13.10.0 (gaxios resolved to 6.3.0, which npm chose) |
| `uuid` (direct, 13.x) | moderate | direct | 13.0.0 to 13.0.2 |
| `mongoose` / `mongodb` bumps | critical | direct | mongoose 8.23.0 to 8.24.15, driver 6.20 (partly fixes; remainder above) |
| dev only: `brace-expansion`, `follow-redirects`, `picomatch`, `engine.io-client` | high / moderate | dev tooling | patch bumps |

The `npm audit fix` result also moves the dev-only driver in `mongodb-memory-server` (7.10.1), which is test-only.

## Needs Kevin's decision

1. **mongoose 9 upgrade** (recommended, separate PR with a staging-equivalent test pass). Closes the last critical. Requires Node >=20.19 on Render and a review of mongoose 9 breaking changes (query/callback behaviour). Short-term alternative: an `overrides` entry forcing `mongodb@^6.22`, but mongoose pins `~6.20`, so this is unsupported; not recommended.
2. **firebase-admin 14** (recommended, low urgency). Only moderate and mostly unreachable; FCM sends are the only use, so test push on a device after the bump.
3. **cheerio**: nothing to do now. Watch for a release depending on parse5 >=8.1.1 / newer htmlparser2. If wanted, reduce crawler `maxBytes` as a mitigation.
4. **nodemon**: ignore (dev only).

## Verification

`npm test` after the fix: 375 tests, 375 pass, 0 fail, 0 skipped. Tests use an in-memory MongoDB (`mongodb-memory-server`), so the production database was not touched. This does not exercise live FCM, Cloudinary or a real Atlas connection, so watch the first deploy.
