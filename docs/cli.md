# CLI reference

The CLI is a Commander program (`src/cli/program.ts`) exposed as `callerintel` (`package.json` `bin` → `dist/cli/index.js`). It reads the same configuration as the REST API (environment variables plus `.env` via `dotenv/config`).

```bash
npm run build
npm link                              # optional: puts `callerintel` on your PATH
callerintel --help
# or run directly:
node dist/cli/index.js --help
# or through the npm script:
npm run cli -- --help
```

| Command | Purpose |
| --- | --- |
| `callerintel login [--identifier <email-or-phone>] [--code <code>]` | OTP login; stores a session locally. |
| `callerintel logout [--all]` | Revokes the current session (`--all`: every active session for the user) server-side and deletes the local session file. |
| `callerintel apikeys create [--id <id>] [--name <name>] [--scopes <list>] [--expires-in-days <days>]` | Creates a durable API key in the database and prints its secret once. |
| `callerintel apikeys list` | Lists durable API-key metadata as JSON (never secrets). |
| `callerintel apikeys rotate <id>` | Replaces a durable API key's secret and prints the new secret once. |
| `callerintel apikeys revoke <id>` | Revokes a durable API key. |
| `callerintel search <number> [--default-country <code>] [format options]` | Single lookup. Default format: `text`. |
| `callerintel bulksearch <file> [--batch-size <n>] [--concurrency <n>] [--quiet] [format options]` | Bulk lookup from a file. Default format: `json`. |
| `callerintel export <results.json> [format options]` | Convert saved JSON results to another format. Default format: `text` (or inferred from `--output`). |
| `callerintel --version`, `-V` | Prints `1.0.0` (package version). |
| `callerintel --help`, `-h`, `callerintel help [command]` | Usage help. |

## Format options

Available on `search`, `bulksearch`, and `export`:

| Option | Description |
| --- | --- |
| `--format <format>` | `json`, `xml`, `yaml`, `text`, or `csv` (case-insensitive). |
| `--json`, `--xml`, `--yaml`, `--text`, `--csv` | Shorthands for `--format`. |
| `-o, --output <file>` | Write output to a file instead of stdout. |

Rules:

- At most one shorthand flag may be given; two or more → `Error [VALIDATION_ERROR]: Choose only one output format flag.` with issue `format: Combine at most one of --json, --xml, --yaml, --text, and --csv.`
- A `--format` that contradicts a shorthand → `Error [VALIDATION_ERROR]: Conflicting output formats were requested.` with issue ``format: --format <x> conflicts with --<y>.`` A redundant matching combination (for example `--format json --json`) is accepted.
- With `--output`, the file is written atomically (temp file in the same directory, then rename) with owner-only permissions where supported. Stdout stays empty and a confirmation line goes to **stderr**:

  | Command | Confirmation |
  | --- | --- |
  | `search` | `Wrote <FORMAT> lookup result to <absolute path>` |
  | `bulksearch` | `Wrote <FORMAT> report for <N> entries to <absolute path>` |
  | `export` | `Wrote <FORMAT> export to <absolute path>` |

  `<FORMAT>` is upper-case (`JSON`, `XML`, `YAML`, `TEXT`, `CSV`).
- Without `--output`, the rendered document is written to stdout exactly as a formatter produces it (JSON/YAML/XML end with a newline).

## `login`

```text
Usage: callerintel login [options]

Log in with a one-time code sent by the configured authentication provider

Options:
  --identifier <email-or-phone>  Email address or phone number (prompted when omitted)
  --code <code>                  Verification code for non-interactive use (prompted when omitted)
```

Flow:

1. Determines the identifier: `--identifier` or prompts `Email address or phone number: ` on stdout.
2. Requests an OTP through the configured OTP provider (`AUTH_PROVIDER`).
   - Development provider (non-production only): prints to **stderr**
     ```text
     Development OTP provider active. One-time code: 482913
     (This code is shown only in non-production environments because no SMS/email transport is configured.)
     ```
   - HTTP provider: prints `Verification code requested for <masked destination>.` to stderr; the code arrives through your SMS/email channel.
3. Determines the code: `--code` or prompts `Enter verification code: ` on stdout.
4. Verifies the code, creates the server-side session, and writes the local session file atomically.
5. Prints on stdout:

   ```text
   Logged in as m***@example.test.
   Session expires at 2026-12-30T05:16:10.427Z.
   Session stored at /home/you/.callerintel/session.json (owner-only permissions where supported).
   ```

The session token is never printed or logged. Identifier rules match the REST API: email addresses (lowercased) or phone numbers (E.164; national numbers use `DEFAULT_COUNTRY`). If stdin closes before a prompt is answered, the prompt resolves to an empty string and validation reports the missing value instead of hanging.

Errors use the standard CLI error format, for example:

```text
Error [VALIDATION_ERROR]: An email address or phone number is required to log in.
  - identifier: Provide --identifier or enter a value when prompted.
```

## `logout`

```text
Usage: callerintel logout [options]

Options:
  --all  Revoke every active session for the logged-in user, not just the current one
```

1. Loads the stored session (a missing or corrupted file is handled gracefully).
2. **Always removes the local session file first.**
3. If a session existed, attempts server-side revocation using the same configuration/database.
   - Without `--all`, only the presented session is revoked (idempotent).
   - With `--all`, the presented token must still be a valid active session (not expired, not idle-expired, not already revoked); only then are all of that user's sessions revoked. An invalid or stale local token revokes nothing (`0 revoked`), so an old copy of a session file cannot be used to sign out a user's active sessions.
4. Prints the outcome and returns exit code `0` in every case:

| Situation | Output | Stream |
| --- | --- | --- |
| Revoked | `Logged out. The session was revoked and the local session file was removed.` | stdout (with `--all`: `Logged out all sessions (N revoked). The local session file was removed.` plus a reminder to rotate `HASH_SECRET` if other tokens may have been exposed) |
| No session file | `No stored CLI session was found. Nothing to log out.` | stdout |
| Corrupted/invalid file | `Removed the corrupted local session file. No server-side session could be revoked.` | stdout |
| Config cannot load | `Removed the local session file, but the server-side session could not be revoked because configuration could not be loaded: <detail>` | stderr |
| Revocation call fails | `Removed the local session file, but server-side revocation failed: <detail>` followed by `If you suspect the token was exposed, rotate HASH_SECRET or wait for the session to expire.` | stderr |

## `apikeys`

Manage durable API keys stored in the configured database (the same `SQLITE_PATH` / `DATABASE_CLIENT` settings as the API server and CLI sessions). These commands need database access and a valid configuration (`HASH_SECRET`, provider/auth settings), but no logged-in CLI session and no admin API key. They do not print or modify `CALLERINTEL_API_KEYS` environment keys, whose IDs are reserved and cannot be reused in the database.

```text
Usage: callerintel apikeys <command>

Commands:
  create [options]     Create an API key and print its secret once
  list                 List API key metadata (never secrets) as JSON
  rotate <id>          Replace the secret for an existing API key
  revoke <id>          Revoke an API key

create options:
  --id <id>                   Key identifier ([A-Za-z0-9_-]{1,64}); generated as key_<12 hex> when omitted
  --name <name>               Human-readable label (defaults to the id)
  --scopes <list>             Comma-separated scopes: search, bulk, history, admin (default: search,bulk,history)
  --expires-in-days <days>    Expire the key after this many days (positive integer)
```

Behavior:

- `create` prints the id, name, scopes, expiry, and the raw `cik_…` secret **once**:
  ```text
  Created API key svc-billing.
    Name: Billing service
    Scopes: search, history
    Expires at: 2027-01-30T04:16:10.000Z
    Secret (shown once, store securely): cik_…
  ```
  Only the keyed hash is stored. Copy the secret immediately; it cannot be retrieved again (rotate the key if lost).
- `list` prints a JSON array of metadata (`id`, `name`, `scopes`, `createdAt`, `expiresAt`, `revokedAt`, `lastUsedAt`) and never includes secrets or hashes.
- `rotate <id>` replaces the secret immediately (the old secret stops working at once) and prints the new secret once. Rotating a revoked key → `Error [API_KEY_REVOKED]: Revoked API keys cannot be rotated. Create a new key instead.`; rotating an expired key → `Error [API_KEY_EXPIRED]: Expired API keys cannot be rotated. Create a new key instead.`
- `revoke <id>` marks the key revoked (idempotent) and prints `Revoked API key <id> at <timestamp>.`. Unknown ids → `Error [NOT_FOUND]` (exit `1`).
- Creating an existing id or an id reserved by `CALLERINTEL_API_KEYS` → `Error [API_KEY_EXISTS]`. Invalid scopes, id, name, or expiry are rejected with `VALIDATION_ERROR`.
- If an API key was compromised, rotate it (or revoke it and create a replacement) and review the API server's audit events (`apikey.created`, `apikey.rotated`, `apikey.revoked`; CLI-initiated actions have no authenticated principal).

## Session storage

- Default path: `~/.callerintel/session.json` (on Windows `%USERPROFILE%\.callerintel\session.json`). Override with `CALLERINTEL_SESSION_FILE` (relative paths resolve from the current directory).
- Directory mode `0700`, file mode `0600` where POSIX modes are supported; written to a temp file and renamed into place.
- Validated against a strict schema on every load; a file that fails JSON parsing or schema validation raises `Error [SESSION_STORE_ERROR]` with a message telling you to run `callerintel logout` and log in again.

Stored shape:

```json
{
  "token": "cis_…",
  "expiresAt": "2026-12-30T05:16:10.427Z",
  "user": { "id": 1, "identifierMasked": "d***@example.test", "role": "user" },
  "savedAt": "2026-12-30T04:16:10.450Z"
}
```

Before every lookup (`search`, `bulksearch`) the CLI:

1. Loads the stored session; if none → `Error [CLI_LOGIN_REQUIRED]: No stored CLI session was found. Run "callerintel login" first.`
2. Checks the local `expiresAt`; if expired → deletes the file and exits with `Error [SESSION_EXPIRED]: Your stored CLI session has expired. Run "callerintel login" again.`
3. Validates the token against `AuthService.authenticateSession` (absolute expiry, server-side revocation, and the idle timeout `SESSION_IDLE_TIMEOUT_MINUTES`); if rejected → deletes the file and exits with `Error [SESSION_EXPIRED]: Your stored CLI session is no longer valid. Run "callerintel login" again.` Each successful CLI lookup counts as session activity and refreshes the idle deadline.
4. Uses principal `user:<id>` for history ownership and source `cli` in history/audit records.

The CLI opens its own storage connection for each command, so sessions are stored in the same database configured by `SQLITE_PATH` / `DATABASE_CLIENT` as the API server. Logging in via the CLI does not log you in to the API (and vice versa) — they share the session table, so a token is valid for both, but the API only accepts it as a Bearer token and the CLI only reads its own session file.

## `search <number>`

```text
Usage: callerintel search [options] <number>

Options:
  --default-country <code>  ISO 3166-1 alpha-2 country for national-format numbers (defaults to DEFAULT_COUNTRY)
  --format <format>         Output format: json, xml, yaml, text, csv (default: text)
  --json                    Shorthand for --format json
  --xml                     Shorthand for --format xml
  --yaml                    Shorthand for --format yaml
  --text                    Shorthand for --format text
  --csv                     Shorthand for --format csv
  -o, --output <file>       Write output to a file (atomically, owner-only permissions) instead of stdout
```

Examples:

```bash
callerintel search "+14155552671"
callerintel search "+14155552671" --json --output results.json
callerintel search "9876543210" --default-country IN --format yaml
callerintel search "4155552671" --default-country US --csv
```

Behavior:

- Format conflicts are validated before anything else; a missing/expired session is reported before the phone number is validated.
- The number is validated/normalized by the shared phone validator (same rules as the API and SDK). A bad number → `Error [VALIDATION_ERROR]: Invalid phone number. …` (exit `1`).
- Provider failures are reported with their stable code and safe message (for example `Error [PROVIDER_UNAVAILABLE]: Caller data provider could not be reached.`); upstream bodies and credentials are never printed.
- XML from `search` uses root `<response>`; text output shows a `SIMULATED DEVELOPMENT DATA` banner and `[SIMULATED]` provider tag whenever the active provider is simulated.
- YAML from `search` (real output, abridged):

  ```yaml
  status: found
  phone:
    e164: "+14155552671"
    international: +1 415 555 2671
    nationalNumber: "4155552671"
    countryCode: "1"
    country: US
    region: United States
  caller:
    kind: personal
    displayName: Simulated Caller
    name: Simulated Caller
    business: null
    location: null
  …
  ```

## `bulksearch <file>`

```text
Usage: callerintel bulksearch [options] <file>

Options:
  --batch-size <count>   Numbers per internal batch (1-30; defaults to BULK_BATCH_SIZE)
  --concurrency <count>  Concurrent provider lookups per batch (1-10; defaults to BULK_CONCURRENCY)
  --quiet                Suppress progress lines on stderr
  --format <format>      Output format: json, xml, yaml, text, csv (default: json)
  --json / --xml / --yaml / --text / --csv
  -o, --output <file>    Write output to a file (atomically, owner-only permissions) instead of stdout
```

Input file:

- **Line format**: one number per line; blank lines and lines whose first non-space character is `#` are ignored; surrounding whitespace is trimmed; CRLF and LF both work; an optional UTF-8 BOM is stripped.
- **JSON format**: if the trimmed content starts with `[` or `{`, it is parsed as JSON and must be an **array of strings** (an object or array with non-string entries is rejected: `The "<file>" must contain a JSON array of phone-number strings.`).
- A file that looks like JSON but fails to parse → `Error [VALIDATION_ERROR]: The "<file>" looks like JSON but could not be parsed.`
- Missing/unreadable file → `Error [VALIDATION_ERROR]: Could not read bulk input file "<file>".` (before login is checked).
- A file with no numbers → `Error [VALIDATION_ERROR]: The bulk input file does not contain any phone numbers.`

Processing matches the SDK bulk engine (`docs/api.md` describes every entry shape):

1. Entries are validated and de-duplicated before any provider calls. Invalid entries become `invalid`, duplicates become `duplicate` with `duplicateOf` pointing at the first occurrence.
2. Unique valid entries are split into chunks of `batchSize` (effective default `BULK_BATCH_SIZE`, 1–30) and processed with at most `concurrency` in-flight lookups (default `BULK_CONCURRENCY`, 1–10).
3. Provider failures for individual entries become `status: "error"` entries and do not abort the run.
4. The maximum number of entries per run is `BULK_MAX_NUMBERS` (default 1000). `--batch-size` and `--concurrency` values above 30 / 10 are rejected by the bulk engine with a `VALIDATION_ERROR`; non-numeric or non-positive values are rejected by argument parsing.
5. Progress lines go to **stderr** (unless `--quiet`) whenever the completion percentage changes and always for the final snapshot:

   ```text
   Progress: 2/6 (33%) - found 0, not found 0, invalid 1, duplicate 1, errors 0
   Progress: 4/6 (67%) - found 0, not found 0, invalid 1, duplicate 2, errors 0
   Progress: 5/6 (83%) - found 1, not found 0, invalid 1, duplicate 2, errors 0
   Progress: 6/6 (100%) - found 2, not found 0, invalid 1, duplicate 2, errors 0
   ```

6. The report goes to stdout (default JSON) or `--output`. It preserves input order and contains `batchId`, `startedAt`, `completedAt`, `batchSize`, `concurrency`, `totalBatches`, `provider`, `summary`, and `results`.

Example `examples/numbers.txt` with the development mock provider (`--batch-size 2 --concurrency 2`):

```json
{
  "batchId": "8854876a-d3df-4322-b787-1a977239757a",
  "startedAt": "2026-12-30T04:07:25.875Z",
  "completedAt": "2026-12-30T04:07:26.100Z",
  "batchSize": 2,
  "concurrency": 2,
  "totalBatches": 2,
  "provider": { "name": "mock", "simulated": true },
  "summary": { "requested": 6, "unique": 3, "success": 3, "notFound": 0, "invalid": 1, "duplicate": 2, "errors": 0 },
  "results": [
    { "index": 0, "input": "+919876543210", "status": "success", "phone": { "e164": "+919876543210", "…": "…" }, "result": { "status": "found", "…": "…" } },
    { "index": 1, "input": "9876543210", "status": "duplicate", "duplicateOf": 0, "phone": { "e164": "+919876543210", "…": "…" } },
    { "index": 2, "input": "+91 98765 43210", "status": "duplicate", "duplicateOf": 0, "phone": { "e164": "+919876543210", "…": "…" } },
    { "index": 3, "input": "not-a-number", "status": "invalid", "error": { "code": "INVALID_PHONE_NUMBER", "message": "Invalid phone number. Use digits with an optional leading + and common separators only." } },
    { "index": 4, "input": "+1 (415) 555-2671", "status": "success", "phone": { "e164": "+14155552671", "…": "…" }, "result": { "status": "found", "…": "…" } },
    { "index": 5, "input": "+44 7911 123456", "status": "success", "phone": { "e164": "+447911123456", "…": "…" }, "result": { "status": "found", "…": "…" } }
  ]
}
```

CSV output (`--csv` or `--format csv`) header:

```text
index,input,status,e164,country,region,display_name,caller_kind,business_name,category,website,provider,source,confidence,confidence_level,data_timestamp,retrieved_at,simulated,error_code,error_message,duplicate_of
```

XML output from `bulksearch` uses root `<response>` (like `search`), with each result under a repeated `<item>` element.

## `export <results.json>`

```text
Usage: callerintel export [options] <results.json>

Options:
  --format <format>      Output format: json, xml, yaml, text, csv (default: text)
  --json / --xml / --yaml / --text / --csv
  -o, --output <file>    Write output to a file (atomically, owner-only permissions) instead of stdout
```

- Accepts any JSON object or array: saved `search`/`bulksearch` output, an array of results, a saved lookup result, or a REST API success envelope. An envelope `{ "success": true, "data": ... }` is unwrapped to its `data`; an object `{ "success": true, "meta": ... }` without `data` is kept as-is. An API error envelope (`"success": false`) is rejected:
  `Error [VALIDATION_ERROR]: The results file contains an API error envelope, not lookup results.`
- Invalid JSON → `The results file "<file>" does not contain valid JSON.`; non-object/array top level → `The results file must contain a JSON object or array.`; unreadable file → `Could not read results file "<file>".`
- **Format precedence**: `--format` or a shorthand flag → extension of `--output` (`.json`, `.xml`, `.yaml`/`.yml`, `.csv`, `.txt`/`.text`) → `text`. An explicit flag always wins, even if the `--output` extension differs (the file is written in the requested format).
- XML from `export` uses root `<callerintel>` (unlike `search`/`bulksearch`, which use `<response>`).

Examples:

```bash
callerintel export results.json                      # text to stdout
callerintel export results.json --yaml               # YAML to stdout
callerintel export results.json --output report.csv  # CSV inferred from .csv
callerintel export search-response.json --xml --output search.xml
callerintel export bulk-results.json --json          # re-serialize unwrapped data as JSON
```

Output written to a file prints `Wrote CSV export to /abs/path/report.csv` on stderr.

## Errors and exit codes

| Exit code | When |
| --- | --- |
| `0` | Command succeeded; `--help`/`--version`/`help`; `logout` (always, once arguments parse); `logout --all` (always). |
| `1` | Any `AppError` (printed to stderr as `Error [CODE]: message`), unexpected error (`Unexpected CLI error: message`), or Commander usage error (unknown command/option, missing argument, invalid option argument). |

Application errors format:

```text
Error [CODE]: message
  - path: message          ← validation issues, when present
  Retry after N second(s). ← when the error carries a retry delay
```

Commander errors are printed by Commander itself, for example:

```text
error: unknown command 'bogus'
(Did you mean logout?)
(run with --help for usage)
```

```text
error: missing required argument 'number'
(run with --help for usage)
```

```text
error: option '--batch-size <count>' argument 'abc' is invalid. Expected a positive integer.
```

Only **unexpected** (non-`AppError`) failures print a stack trace, and only when `CALLERINTEL_DEBUG=true`. Logging can be enabled with `CALLERINTEL_CLI_LOG_LEVEL` (for example `debug`); logs go to stderr so stdout stays machine-readable.

Command output conventions:

- **stdout**: results only (rendered lookup, report, export, login/logout status).
- **stderr**: progress, file-write confirmations, development OTP code, warnings, logs, and errors.
- Piping stdout (for example `callerintel search "+14155552671" --json > results.json`) produces valid, parseable documents; interactive prompts are written to stdout and appear only in `login`.

## Environment

The CLI uses the full configuration described in [docs/configuration.md](configuration.md), plus:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CALLERINTEL_SESSION_FILE` | `~/.callerintel/session.json` | Session file path. |
| `CALLERINTEL_CLI_LOG_LEVEL` | `silent` | Pino level for CLI logs on stderr. |
| `CALLERINTEL_DEBUG` | unset | `true` prints stack traces for unexpected errors. |

The CLI requires `HASH_SECRET`, a valid provider configuration, and a valid OTP provider configuration exactly like the API. With `PROVIDER=mock` and `AUTH_PROVIDER=development` (the `.env.example` defaults) every lookup result is simulated and labeled. In production-style configuration the CLI can use `PROVIDER=twilio` (with `TWILIO_API_KEY_SID`/`TWILIO_API_KEY_SECRET`) or a custom HTTP provider; `PROVIDER=mock` and `AUTH_PROVIDER=development` are rejected when `NODE_ENV=production`. `apikeys` commands use the database (`SQLITE_PATH`/`DATABASE_CLIENT`) and `HASH_SECRET` to hash new secrets.

## Embedding the CLI

`runCli(argv, { env?, io? })` runs a command in-process and returns the exit code without calling `process.exit`, which makes it safe for tests and other embedders:

```ts
import { runCli } from './dist/cli/program'; // internal module, not part of the public SDK entry

const io = {
  write: (text: string) => process.stdout.write(text),
  writeError: (text: string) => process.stderr.write(text),
  prompt: async () => 'demo@example.test',
};
const code = await runCli(['search', '+14155552671', '--json'], { env: process.env, io });
```

The installed `callerintel` binary wires `createNodeCliIo()` and `process.argv` and sets `process.exitCode` from the returned code. `createProgram({ io, env })` is also exported for help/usage inspection.
