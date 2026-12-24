# social-hub

Hub-and-spokes **social inbox** for the operator. Social Desk talks to this hub only.

- **Design freeze:** [DESIGN.md](DESIGN.md) (schema sketch v0.1 — still the source of truth)
- **DB:** dedicated libSQL database conceptually named `social-inbox` (`si_*` tables). **Not** memory-search / User Memory. Turso has plan-locked that database. The next host is <your-host> (tailnet only): [`deploy/glowies/README.md`](deploy/glowies/README.md). Vercel stays up and unused until Laine points Switchboard back at it.
- **Phase 1 (this repo):** schema + Social Desk MCP + Gmail/X **fixture** normalize. No scrapers, no auto-send.
- **Telegram:** wheel registration + fixture normalize + dry connect (`telegram:connect`, never sends a code) + operator-PC-only live login (`telegram:login`) + operator-PC-only dialog poll (`telegram:poll`) + operator-PC-only approved outbound send (`telegram:send`).
- **Google Messages:** wheel registration + fixture normalize + dry connect (`gmessages:connect`, never opens Chrome / never waits for a QR) + operator-PC-only live scrape poll (`gmessages:poll`) + operator-PC-only approved outbound send (`gmessages:send`). No QR-wait pairing, no notif-mirror. Vercel never opens Chrome.

Hunt / job mail stays with Job Hunter. Job-lane rules keep that mail out of `lane=social`.

## Local run

Node ≥ 20. Live Turso creds come from **Laine** — they are not in this repo.

```bash
cp .env.example .env
# local file DB is enough to prove phase 1:
# TURSO_DATABASE_URL=file:./data/social-inbox.db
# SOCIAL_MCP_TOKEN=dev-only-not-for-prod

npm install
npm test
npm run typecheck
npm run migrate
npm run normalize:fixture -- fixtures/gmail-inbound.json
npm run normalize:fixture -- fixtures/x-mention.json
npm run normalize:fixture -- fixtures/telegram-inbound.json
npm run normalize:fixture -- fixtures/gmessages-inbound.json
npm run telegram:connect   # prints the OTP wall JSON; exit 2; never waits for a code
npm run gmessages:connect  # pairing wall JSON; exit 2; never opens Chrome / never waits for a QR
# operator PC only: npm run telegram:login
# operator PC only: npm run telegram:poll
# operator PC only (approved + send_requested): npm run telegram:send -- --draft <id>
# operator PC only (already paired): npm run gmessages:poll
# operator PC only (approved + send_requested): npm run gmessages:send -- --draft <id>
```

MCP (stdio — Cursor / Grok desktop):

```bash
npm run mcp
```

MCP (HTTP JSON-RPC — local or Vercel):

```bash
npm run mcp:http
# GET  / and /health
# POST /mcp   initialize | tools/list | tools/call
```

Public HTTPS (same role as `https://<memory-search-deployment>.vercel.app/mcp`):

- Production: `https://<your-deployment>.vercel.app/mcp` (aliases `https://<your-deployment-alias>.vercel.app/mcp`, `https://<your-git-preview>.vercel.app/mcp`)
- Preview: `https://social-hub-<hash>-<team>.vercel.app/mcp`
- Desk: `Authorization: Bearer <SOCIAL_MCP_TOKEN>` (or `x-social-token`)

Writes fail closed if `SOCIAL_MCP_TOKEN` is unset. Separate from `MEMORY_MCP_TOKEN`. Do not reuse the memory-search Turso URL or token. Import this GitHub repo on Vercel (Hobby, framework **Other / Node**), set the three env vars on Production + Preview, deploy. Merge to `main` redeploys. Exact UI steps are in [HANDOFF.md](HANDOFF.md).

## Env

| Variable | Required | Purpose |
| --- | --- | --- |
| `LIBSQL_URL` | one of the URL vars | Generic libSQL URL: `libsql://…`, `http://…`, or `file:./data/social-inbox.db`. Wins over `TURSO_DATABASE_URL` when both are set. |
| `TURSO_DATABASE_URL` | one of the URL vars | Same URL. Kept so existing env files work. `turso://` is rewritten to `libsql://`. **Not** memory-search. |
| `LIBSQL_AUTH_TOKEN` | remote sqld / Turso | Client JWT. Sent only when `LIBSQL_URL` is set. Never commit. |
| `TURSO_AUTH_TOKEN` | remote sqld / Turso | Sent only when the URL is `TURSO_DATABASE_URL`. A leftover value is not sent alongside `LIBSQL_URL`. Never commit. From Laine. |
| `SOCIAL_MCP_TOKEN` | mutating Desk tools | Fail closed if unset. From Laine. |
| `PORT` / `HOST` | optional | HTTP bind (`8788` / `127.0.0.1` or the `<your-host>` tailnet IP). Never `0.0.0.0` on `<your-host>`. |
| `GMESSAGES_PROFILE_PATH` | the operator PC poll | Chrome `--user-data-dir`. Default `%USERPROFILE%\.social-hub\gmessages-chrome`. |
| `GMESSAGES_HEADLESS` | optional | `1` = headless `gmessages:poll`. Default headed. |

`normalize:fixture` and the poll/send CLIs default to `file:./data/social-inbox.db` when neither URL is set. They do not migrate. Run `npm run migrate` first; a stale or empty database fails with `run npm run migrate`. `npm run mcp` and `npm run mcp:http` migrate once at process start. Vercel `loadHub()` does not.

## Social Desk MCP tools

| Tool | Role |
| --- | --- |
| `inbox_list_open` | Open `lane=social` threads (unread/recent) |
| `inbox_get_thread` | Messages + drafts for one thread |
| `inbox_upsert_draft` | Create/edit draft. `approved_at` stays NULL. |
| `inbox_mark` | mute / archive / read / open |
| `inbox_request_send` | Queues Laine approval only (`send_requested_at`, `draft.send_requested`). **Never** calls spoke `send()`. **Never** auto-approves. |
| `inbox_approve_draft` | Laine approve (`approved_at` / `approved_by`). **Never** calls spoke `send()`. Write-gated. |

Spoke runners are **not** Desk MCP tools. Normalize lives in `src/normalize` + `src/spokes/{gmail,x,telegram,gmessages}`. Telegram connect is a dry CLI (`telegram:connect`), not a Desk tool. Telegram poll (`telegram:poll`) and send (`telegram:send`) are operator-PC-only. Messages connect is a dry CLI (`gmessages:connect`), not a Desk tool. Messages poll (`gmessages:poll`) and send (`gmessages:send`) are operator-PC-only.

## Outbound invariant

`approved_at` is NULL until Laine (`inbox_approve_draft` or the operator PC `--approve`). `inbox_request_send` only queues. `spokeSend` refuses unless **both** `approved_at` and `send_requested_at` are set. Telegram approved+requested send is the operator PC user-session MTProto (`npm run telegram:send`); otherwise `TELEGRAM_SEND_NEEDS_MONTAUK` / `TELEGRAM_NEEDS_SESSION`. Gmessages approved+requested send is the operator PC Playwright/DOM (`npm run gmessages:send`); otherwise `GMESSAGES_SEND_NEEDS_MONTAUK`. Vercel never opens Chrome or a Telegram session. Gmail/X stay TODO.

## Layout

```
migrations/          si_* schema + placeholder job rules
api/                 Vercel serverless entry (rewrites / /health /mcp)
src/db/              libSQL client + migrate
src/schema/          types + si_actions writer
src/mcp/             Desk tools (stdio + HTTP)
src/inbox/           list / get / draft / mark / request_send / approve_draft
src/spokes/registry.ts  wheel catalog (gmail/x/telegram/gmessages implemented; android_notif parked)
src/spokes/gmail     existing Gmail connector payload types + mapper
src/spokes/x         existing X connector payload types + mapper
src/spokes/telegram  user-session MTProto types + mapper + dry connect + the operator PC login/poll/send CLIs
src/spokes/gmessages Playwright/DOM types + mapper + dry pairing CLI + the operator PC poll/send CLIs
src/normalize/       rules + idempotent upsert
src/http.ts          Node createServer + shared MCP request handler
src/health.ts        GET / and /health JSON (no Turso)
src/vercel.ts        Vercel adapter (health first; Turso only on MCP)
src/vercel-node.ts   @vercel/node (req, res) bridge
api/*.ts             default-export the Node handler (`.js` imports, not `.ts`)
fixtures/            sample Gmail / X / Telegram / Messages JSON (no live API)
```

## Telegram OTP / 2FA wall

Telegram is an **inbox spoke** (user-account MTProto via teleproto / GramJS), not Bot API. Dry `npm run telegram:connect` exits 2 without sending a code. Live login is **operator PC only**: `npm run telegram:login`. After the session exists on that PC, `npm run telegram:poll` fetches recent personal dialogs into `si_*` (no OTP, no send). Approved+requested outbound is `npm run telegram:send -- --draft <id>` on that same PC. Session file: `C:\Users\<user>\.social-hub\telegram.session` (gitignored). Never copy it off the operator PC. Vercel returns `TELEGRAM_SEND_NEEDS_MONTAUK` and never invents a session.

## Google Messages pairing wall + poll

Messages is an **inbox spoke** (Playwright/DOM on `messages.google.com/web`), not a notification mirror. Dry `npm run gmessages:connect` exits 2 without opening Chrome or waiting for a QR. Live pairing is **operator PC only**, headed, with a persistent profile at `C:\Users\<user>\.social-hub\gmessages-chrome` (or `GMESSAGES_PROFILE_PATH`). After that profile is paired, `npm run gmessages:poll` on the operator PC scrapes recent personal conversations into `si_*` (no QR wait). Approved+requested outbound is `npm run gmessages:send -- --draft <id>` on that same PC (headed by default). Tests mock Playwright — CI never opens Google.

See [HANDOFF.md](HANDOFF.md) for pickup notes.
