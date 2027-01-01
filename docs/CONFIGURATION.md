# Configuration

[Back to README](../README.md) · [Security](SECURITY.md)

This is the environment-variable reference for basic setup, release metadata and optional security controls. Keep credentials in your deployment environment; use the quick-start example in [README](../README.md#run-with-docker-ghcr) as a starting point.

## Basic environment variables

| Variable | Default / requirement | Description |
| --- | --- | --- |
| `PORT` | `8010` | Port used by the backend inside the container. |
| `DB_FILE` | `/data/mopay.sqlite` in Docker; `./mopay.sqlite` outside Docker | SQLite path; use `/data` with persistent Docker storage. |
| `PUID` | `1000` | Docker runtime user ID and `/data` owner; see [storage ownership](#storage-ownership-uidgid). |
| `PGID` | `1000` | Docker runtime primary group ID and `/data` group owner. |
| `APP_DEMO` | `false` (also when omitted/empty) | Set `true` for a separate read-only demo; see [demo mode](#demo-mode). |
| Accounts | [Initialize accounts on the host](ACCOUNTS.md) | Normal-mode sign-in uses a password and an authenticator code. |
| `APP_ENC_KEY` | Required | Base64-encoded 32-byte encryption key, optionally prefixed with `base64:`. Keep the key securely for the existing database; see [key generation](../README.md#generate-your-app_enc_key). |
| `NODE_ENV` | `production` in the runtime image | Node.js execution environment. |
| `VITE_API_BASE` | Empty, frontend build | Uses the same browser origin by default. A cross-origin value is blocked by the served UI's CSP; use a same-origin reverse proxy as described in [browser security headers](SECURITY.md#browser-security-headers). |

## Demo mode

Set `APP_DEMO=true` in the container environment and recreate the container. In a Compose service this can be a single additional entry:

```yaml
    environment:
      - APP_DEMO=true
      # Retain your existing DB_FILE and APP_ENC_KEY settings.
```

A Compose `.env` file alone does not pass variables into the container: use an explicit `environment` entry (for example `APP_DEMO=${APP_DEMO:-false}`) or `env_file`. Changing configuration requires recreating the container; restarting the old container does not update its environment.

Demo uses `/data/mopay.demo.sqlite`, separate from the normal `/data/mopay.sqlite`. Custom `DB_FILE=/data/finanse.sqlite` produces `/data/finanse.demo.sqlite`; `.db` is preserved similarly, and other filenames receive `.demo.sqlite`. `DB_FILE` always names the normal database, even while demo is enabled. Keep the enclosing directory in persistent storage. A small companion `mopay.demo.state.json` tracks activation; SQLite can also create demo `-wal`/`-shm` files. Do not point `DB_FILE` at the demo database.

On the first demo startup, Mopay generates Expenses and Incomes for the current and previous year, with groups, monthly values, comments and tags. It also creates a shared set of Savings goals and contributions. These years stay fixed across subsequent demo restarts, including New Year. No real records are copied. Repeated starts with `true` reuse the same generation without duplicating examples.

The public **demo PIN is `1234`**, shown on the login screen and in a demo startup message. It is only a public access code for sample data. The demo code is fixed. Normal mode uses individual accounts. `APP_ENC_KEY` is required in both modes: keep your existing key when switching modes; a demo key mismatch stops startup instead of clearing data.

The UI displays **Demo mode — Sample data — read only**. Navigation, both years, filtering, group collapse, reports, details, local appearance settings and XLSX export remain available. Financial creation/editing/deletion, reordering, tags, imports and encryption reset are blocked in the backend and unavailable in the UI. PIN protection/rate limits and security logging remain active; configured security webhooks are disabled in demo.

To return to your normal data, set `APP_DEMO=false` or remove it, then recreate the container. The demo uses separate storage from normal accounts and their ledgers. Demo files remain on disk. Application assets can load offline, but mode confirmation requires a connection; use Retry after reconnecting. After a successful normal startup, enabling `true` again refreshes only the owned demo records in one transaction. An actual successful normal startup must occur between activations: edits to configuration that are never applied cannot be observed.

Mopay rejects malformed values (use lowercase `true`/`false`), unsafe/aliased paths, unowned existing demo databases and corrupt activation metadata. Never replace an existing non-demo file to resolve a collision; use a separate database directory/name. Keep database and companion state together in backups. Interrupted generation can retry safely; missing active demo files or inconsistent state fail visibly rather than silently resetting. Run one Mopay process per storage set.

To remove demo storage, stop Mopay first and remove only the identified demo database, its `-wal`/`-shm` files if present and companion state file. Preserve the normal database and encryption key. With `APP_DEMO` disabled this cleanup is optional. Normal container startup retains its existing `/data` ownership/permission repair policy; demo isolation concerns application database contents, not that existing filesystem policy.

## Storage ownership (UID/GID)

Starting with v1.6.2, set `PUID` and `PGID` in your Compose service's `environment` section to choose the numeric owner of persistent data. For example:

```yaml
    environment:
      - PUID=2000
      - PGID=3000
      - DB_FILE=/data/mopay.sqlite
      # Keep your existing APP_ENC_KEY setting.
```

Omitted or empty values independently default to `1000`. Both IDs must be decimal integers from `1` to `2147483647`, without leading zeros. UID/GID `0` is rejected; Mopay never runs as root. You can find the desired host IDs with `id -u` and `id -g`. Numeric IDs do not need matching named accounts inside the container.

The entrypoint initially starts as root to repair ownership and owner write permissions recursively inside `/data`, then runs the application as the selected UID/GID without inherited supplementary groups. Write access is checked after dropping privileges. Changing IDs also changes ownership of existing mounted `/data` files; their content is preserved. Mount only Mopay data there. Application files under `/app` are not changed at startup.

If you explicitly set Compose `user: "2000:3000"`, also set matching `PUID=2000` and `PGID=3000`. In this mode ownership cannot be repaired automatically: prepare the host directory first. Manual ownership repair also remains available when mount restrictions prevent automatic repair:

```bash
sudo chown -R 2000:3000 ./data
sudo chmod -R u+rwX ./data
```

Use your selected IDs and your actual data directory. For custom `DB_FILE` locations outside `/data`, prepare writable storage for the selected user; the entrypoint does not change ownership outside `/data`. Rootless Docker/user namespaces can map container IDs to different host IDs, and NFS or ACL restrictions may require host-side preparation.

Before changing an existing deployment's IDs, stop Mopay and back up its database. To revert, restore the previous `PUID`/`PGID` (or omit them for `1000:1000`) and restart; normal root startup repairs `/data` ownership again. If using an explicit non-root `user`, restore that setting and host ownership together. Keep the database and its encryption key unchanged.

## Security environment variables

Normal mode uses [account sessions](ACCOUNTS.md). Demo mode uses a PIN session token (`X-Mopay-Session`). Both modes use the session limits below.

- `APP_SESSION_TTL_SECONDS` (default: `43200`)
  - Session idle timeout (sliding expiration in seconds).
- `APP_SESSION_MAX_AGE_SECONDS` (default: `43200`)
  - Absolute lifetime of a session, regardless of activity.
- `APP_SESSION_MAX_ACTIVE` (default: `5000`)
  - Max number of in-memory active sessions before oldest entries are evicted.

### Sign-in attempt limits

Normal mode uses the `APP_ACCOUNT_` prefix for `RATE_LIMIT_PER_MIN` (30), `RATE_LIMIT_BURST` (12), `RATE_LIMIT_BURST_WINDOW_MS` (10000), `LOCK_THRESHOLD` (6), `LOCK_BASE_MS` (120000), `LOCK_MAX_MS` (1800000), and `MAX_TRACKED_IPS` (10000). The server applies these limits per login and per source IP.

The following `APP_PIN_` settings apply to the demo.

- `APP_PIN_RATE_LIMIT_PER_MIN` (default: `12`)
  - Max PIN verify attempts per IP per minute.
- `APP_PIN_RATE_LIMIT_BURST` (default: `4`)
  - Max burst attempts per IP in short window.
- `APP_PIN_RATE_LIMIT_BURST_WINDOW_MS` (default: `10000`)
  - Burst window size in milliseconds.

- `APP_PIN_LOCK_THRESHOLD` (default: `6`)
  - Failed PIN attempts required to trigger lockout.
- `APP_PIN_LOCK_BASE_MS` (default: `120000`)
  - Initial lockout duration in milliseconds.
- `APP_PIN_LOCK_MAX_MS` (default: `1800000`)
  - Max lockout duration in milliseconds.
- `APP_PIN_MIN_RESPONSE_MS` (default: `250`)
  - Minimum response duration for `/api/pin/verify` to reduce timing signal.
- `APP_PIN_MAX_CONCURRENT` (default: `2`)
  - Max number of concurrent PIN hash checks. Additional requests receive `429` and can retry.
- `APP_PIN_MAX_TRACKED_IPS` (default: `10000`)
  - Max number of IP entries retained by the PIN rate limiter and alert tracker.
### Proxy and security alerts

- `APP_TRUST_PROXY` (default: empty)
  - Number of trusted reverse-proxy hops. Set `1` when Mopay is reached through one Nginx Proxy Manager hop.
  - Leave empty when Mopay is accessed directly. Mopay does not add or configure a proxy container.

- `CORS_ALLOWED_ORIGINS` (default: empty)
  - Optional comma-separated allowlist for cross-origin demo API calls.
  - Example: `https://mopay.example.com,https://admin.example.com`
  - If empty, Mopay does not enable cross-origin API access.

- `SECURITY_WEBHOOK_URL` (default: empty)
  - Optional operator-configured HTTPS endpoint. Requests time out after five seconds, reject redirects and include the source IP. Configure only a trusted recipient.
- `SECURITY_ALERT_AUTH_FAIL_THRESHOLD` (default: `20`)
  - Failed authentication events required to trigger alert.
- `SECURITY_ALERT_AUTH_FAIL_WINDOW_MS` (default: `600000`)
  - Time window for counting failed authentication events.
- `SECURITY_ALERT_COOLDOWN_MS` (default: `900000`)
  - Minimum interval between repeated alerts for the same source.

- `SQLITE_BUSY_TIMEOUT_MS` (default: `5000`)
  - SQLite busy timeout in milliseconds.
  - Useful when storage is slow or the DB file is temporarily locked.


## Proxy and storage hardening

The Compose examples publish to loopback and read credentials from the configured Compose environment. For remote access, terminate TLS at a trusted reverse proxy or use a private network. If the proxy runs in another container, connect it directly through a dedicated Docker network. Prevent direct client access to the backend and have the proxy replace inbound forwarding headers before enabling `APP_TRUST_PROXY`.

Restrict the host directory, database, WAL and backup files to the service identity and approved operators. The entrypoint applies a private umask for files created by the service. Check permissions separately for existing files. Back up SQLite with a consistent database snapshot, including pending WAL changes, and store the encryption key separately. Verify restoration on an isolated copy using the existing key.

## Optional security configuration example

The quick-start example omits optional settings for readability. Add the relevant entries to its `environment` section after reviewing the descriptions above:

```yaml
      # Optional security hardening (v1.5.3+):
      # - APP_SESSION_TTL_SECONDS=43200
      # - APP_SESSION_MAX_AGE_SECONDS=43200
      # - APP_SESSION_MAX_ACTIVE=5000
      # - APP_PIN_RATE_LIMIT_PER_MIN=12
      # - APP_PIN_RATE_LIMIT_BURST=4
      # - APP_PIN_RATE_LIMIT_BURST_WINDOW_MS=10000
      # - APP_PIN_LOCK_THRESHOLD=6
      # - APP_PIN_LOCK_BASE_MS=120000
      # - APP_PIN_LOCK_MAX_MS=1800000
      # - APP_PIN_MIN_RESPONSE_MS=250
      # - APP_PIN_MAX_CONCURRENT=2
      # - APP_PIN_MAX_TRACKED_IPS=10000
      # Use only behind one trusted reverse-proxy hop (for example Nginx Proxy Manager):
      # - APP_TRUST_PROXY=1
      # - CORS_ALLOWED_ORIGINS=https://mopay.example.com
      # - SECURITY_WEBHOOK_URL=https://example.com/webhook
      # - SECURITY_ALERT_PIN_FAIL_THRESHOLD=20
      # - SECURITY_ALERT_PIN_FAIL_WINDOW_MS=600000
      # - SECURITY_ALERT_COOLDOWN_MS=900000
      # - SQLITE_BUSY_TIMEOUT_MS=5000
```

## Release check

- The frontend can display release/update information in Settings.
- Release status is resolved from backend metadata and GitHub Releases for the configured repository/channel.
- In restricted environments, outbound browser access to `api.github.com` may be required for update detection.


### Release metadata variables

| Variable | Scope | Default / purpose |
| --- | --- | --- |
| `APP_VERSION` | Docker build argument and backend runtime metadata | `dev`; release workflow supplies the release tag. |
| `APP_REPO` | Docker build argument and backend runtime metadata | `pbuzdygan/mopay`. |
| `APP_CHANNEL` | Docker build argument and backend runtime metadata | `main`; use `dev` for development releases. |
| `VITE_APP_VERSION` | Frontend build | Populated from `APP_VERSION` by the Dockerfile. |
| `VITE_GITHUB_REPO` | Frontend build | Populated from `APP_REPO`; controls the browser's GitHub release lookup. |
| `VITE_APP_CHANNEL` | Frontend build | Populated from `APP_CHANNEL`. |

The prebuilt frontend's `VITE_*` variables are fixed at build time. Runtime backend metadata alone does not rebuild its GitHub repository configuration. For release checks, allow browser connections to `api.github.com` as described in [browser security headers](SECURITY.md#browser-security-headers).
