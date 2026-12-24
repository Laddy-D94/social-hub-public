# HANDOFF — social-hub

As of **1 Dec 2026**. Turso plan-locked `social-inbox` (reads and writes). The hub moves to <your-host>: sqld on `<tailnet-ip>:18082`, MCP on port `8788`, tailnet only. Steps, the poller URL, Switchboard retarget, and rollback are in [deploy/glowies/README.md](deploy/glowies/README.md). Vercel stays deployed and unused. Do not change Vercel env, do not deploy, and do not delete `<your-host>` data to roll back.

As of **10 Sep 2026**. Owner: Forge for CoS / Social Desk. **DESIGN.md is the freeze.** This file is how to run what shipped.

Do **not** put secrets here. Live Turso `social-inbox` creds and `SOCIAL_MCP_TOKEN` come from **Laine**.

**Operator PC prove (telegram send):** `cd C:\Users\<user>\social-hub && git pull && npm run telegram:send -- --draft <id>` (add `--approve` only if `approved_at` is still null). Prefer a draft on Contact Beta `spoke_thread_key=200000010` — not Telegram service `777000`.

**Operator PC prove (gmessages send):** `cd C:\Users\<user>\social-hub && npm run gmessages:send -- --draft <draft-id>` (add `--approve` only if `approved_at` is still null)

## Vercel (public HTTPS MCP)

Same role as `https://<memory-search-deployment>.vercel.app/mcp`, **different** Turso DB and token.

| Piece | Pattern |
| --- | --- |
| Production | `https://<your-deployment>.vercel.app` |
| MCP | `https://<your-deployment>.vercel.app/mcp` (aliases `https://<your-deployment-alias>.vercel.app/mcp`, `https://<your-git-preview>.vercel.app/mcp`) |
| Preview | `https://social-hub-<hash>-<team>.vercel.app/mcp` |
| Health | `GET /` and `GET /health` → `{ ok, name: "social-hub", version, db: "social-inbox" }` |

Desk connector: `POST` JSON-RPC (`initialize`, `tools/list`, `tools/call`) to that `/mcp` URL with `Authorization: Bearer <SOCIAL_MCP_TOKEN>` (or `x-social-token`). Reads may stay open; writes fail closed.

This agent does **not** deploy (no Vercel token). Code + docs is enough. Laine links the GitHub repo once.

### Vercel config gotcha (FUNCTION_INVOCATION_FAILED)

Hobby **Other / Node** compiles `api/*.ts` → `api/*.js` and runs that file in `/var/task`. It does **not** leave `.ts` specifiers working:

```
Cannot find module '/var/task/src/vercel.ts' imported from /var/task/api/[...path].js
```

That is a cold-start crash (`x-vercel-error: FUNCTION_INVOCATION_FAILED`, plain text — not our JSON) **before** the handler. Health never runs.

Do **not**:

- `import … from "../src/vercel.ts"` (or any `.ts` extension) from `api/`
- Export only `{ fetch }` and expect `src/` to be loaded as TypeScript
- Set the function runtime to **Edge** (`node:fs` + libsql + migrations need Node)
- Rely on `includeFiles: src/**` alone — that copies `.ts` source; Node will not execute it

Do:

- `@vercel/node` default `(req, res)` handler (`src/vercel-node.ts`) so the Node builder **bundles** `src/**` into the function
- Import the emit path from `api/`: `from "../src/vercel-node.js"` (NodeNext). Local `tsx` + `tsc` resolve `.js` → `.ts`
- `includeFiles: "{src,migrations}/**"` — migrations are read from disk on first MCP POST; `src` is belt-and-suspenders for NFT
- `GET /` and `GET /health` use `src/health.ts` only (no Turso). Missing/wrong `TURSO_*` / `SOCIAL_MCP_TOKEN` must not break health

### Laine — first-time Vercel UI steps (Hobby)

1. Open [vercel.com](https://vercel.com) → **Add New…** → **Project**.
2. Import GitHub repo **`Laddy-D94/social-hub`**.
3. Framework Preset: **Other** (Node). Root Directory: `.`
4. Build Command: leave empty (no frontend). Output Directory: leave empty. Install: default `npm install`.
5. **Environment Variables** — add all three to **Production** and **Preview** (not just Production):

   | Name | Value | Do not use |
   | --- | --- | --- |
   | `TURSO_DATABASE_URL` | hosted `libsql://…` for **social-inbox** (`turso://` is rewritten) | memory-search Turso URL |
   | `TURSO_AUTH_TOKEN` | token for that social-inbox DB | memory-search Turso token |
   | `SOCIAL_MCP_TOKEN` | new write password for Desk | `MEMORY_MCP_TOKEN` |

6. Deploy. Confirm `GET https://<deployment>/health` returns JSON `ok: true`.
7. Wire Social Desk to `https://<deployment>/mcp` with header `Authorization: Bearer <SOCIAL_MCP_TOKEN>`.
8. After that, **every merge to `main` redeploys**. Optional: Settings → Functions → region **Portland (`pdx1`)** if the dashboard override is needed; `vercel.json` already pins `pdx1` (Turso us-west-2).
9. Run `npm run migrate` once against the hosted social-inbox URL (local machine with `.env`) if the first MCP POST should not be the one applying schema. The function also applies migrations on first cold POST (`includeFiles: "{src,migrations}/**"`).

Never commit these values. Never paste them into chat.

## What this is

Hub-and-spokes social inbox. Social Desk talks to **this** MCP only. Spokes ingest; Laine always approves outbound.

Phase 1 (on `main`):

- SQL migrations for a **new** Turso/libSQL DB conceptually named `social-inbox` (`si_*` prefix)
- libSQL client via `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN`
- Social Desk MCP tools (exact names in DESIGN.md)
- Gmail + X **normalize adapters** for already-fetched connector payloads + fixture CLI
- Telegram **user-session** spoke (MTProto, not Bot API): wheel registration, fixture normalize, dry connect that stops at the OTP/2FA wall, operator-PC-only dialog poll, operator-PC-only approved outbound send (`telegram:send`)
- Google Messages **for Web** spoke (`messages.google.com`): wheel registration, fixture normalize, dry connect that stops at the pairing wall (never opens Chrome), operator-PC-only live scrape poll (`gmessages:poll`), operator-PC-only approved outbound send (`gmessages:send`)
- Tests for schema, `approved_at` null, `inbox_request_send` does not send, fixture idempotency, Telegram no-OTP path + mocked the operator PC send gates, Messages dry pairing wall + mocked poll/send

Vercel adapter: `@vercel/node` default export from `api/index.ts` + `api/[...path].ts` (bundles `src/vercel-node.ts`) + `vercel.json` rewrites. Reuses `handleMcpRequest` / tool dispatch from `src/http.ts`. Health is `src/health.ts` (no Turso). Local `npm run mcp:http` (`createServer`) stays.

Not this repo / not this slice: Google Messages **live** pairing QR wait (poll/send exit immediately if unpaired), Android notif APK, User Memory, the external memory-search server, grok-continuity, auto-send without Laine, job-mail routing into Desk. Telegram **dry** connect never sends a code. Telegram **live** login is operator-PC-only (`npm run telegram:login`). Telegram **live** poll/send are operator-PC-only (`npm run telegram:poll`, `npm run telegram:send`). Messages **dry** connect never opens Chrome. Messages **live** poll/send are operator-PC-only (`npm run gmessages:poll`, `npm run gmessages:send`). Vercel never opens Chrome or a Telegram session.

## How to run locally

```bash
cp .env.example .env
# TURSO_DATABASE_URL=file:./data/social-inbox.db
# SOCIAL_MCP_TOKEN=dev-only-local

npm install
npm test
npm run typecheck
npm run migrate
npm run normalize:fixture -- fixtures/gmail-inbound.json
npm run normalize:fixture -- fixtures/gmail-job-mail.json   # must not land lane=social
npm run normalize:fixture -- fixtures/x-mention.json
npm run normalize:fixture -- fixtures/telegram-inbound.json
npm run normalize:fixture -- fixtures/gmessages-inbound.json
npm run telegram:connect   # OTP wall JSON; exit 2; does not wait for a code
npm run gmessages:connect  # pairing wall JSON; exit 2; does not open Chrome
# operator PC only (real terminal): npm run telegram:login
# operator PC only (session already on that PC): npm run telegram:poll
# Operator PC prove telegram send: npm run telegram:send -- --draft <id>
# operator PC only (Messages already paired): npm run gmessages:poll
# Operator PC prove send: npm run gmessages:send -- --draft <draft-id>
npm run mcp          # stdio
npm run mcp:http     # http://127.0.0.1:8788/mcp
```

Hosted Turso: paste Laine's URL + auth token. Do not use the memory-search database. Do not write User Memory / `grok_history_*`.

## Env

| Name | Notes |
| --- | --- |
| `TURSO_DATABASE_URL` | Required for MCP/migrate/Vercel. Fixture CLI defaults to local file DB. `turso://` → `libsql://` in the client. |
| `TURSO_AUTH_TOKEN` | Hosted only. From Laine. |
| `SOCIAL_MCP_TOKEN` | Write gate. Fail closed if unset. **Not** `MEMORY_MCP_TOKEN`. |
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` / `TELEGRAM_PHONE` | operator PC only. Never commit. Never print. Required for `telegram:login`. |
| `TELEGRAM_SESSION_PATH` | Optional. Default `%USERPROFILE%\.social-hub\telegram.session`. |
| `TELEGRAM_DIALOG_LIMIT` | Optional. Default **100** personal DMs for `telegram:poll` (CLI `--dialogs` wins). Previously 20 **total** `getDialogs` rows — groups/channels fill the top of the list, so personal chats outside that window were missed. |
| `TELEGRAM_MESSAGE_LIMIT` | Optional. Default **30** messages per dialog (CLI `--messages` wins). |
| `GMESSAGES_PROFILE_PATH` | Optional. Default `%USERPROFILE%\.social-hub\gmessages-chrome`. operator PC only. Never cookies. |
| `GMESSAGES_HEADLESS` | Optional. `1` = headless Chromium for `gmessages:poll`. Default headed. |
| `GMESSAGES_CHROME_PATH` / `GMESSAGES_CHROME_CHANNEL` | Optional. System Chrome path or Playwright channel (`chrome`). |
| `GMESSAGES_CONVERSATION_LIMIT` | Optional. Default **50** personal threads for `gmessages:poll` (CLI `--conversations` wins). |
| `GMESSAGES_MESSAGE_LIMIT` | Optional. Default **30** messages per thread (CLI `--messages` wins). |
| HTTP writes | `Authorization: Bearer …` or `x-social-token` |
| stdio writes | Token must be set in the process env |

## MCP catalog (0.1.0)

| Tool | Write? | Behavior |
| --- | --- | --- |
| `inbox_list_open` | no | `status=open` AND `lane=social` |
| `inbox_get_thread` | no | messages + drafts; refuses non-social lanes |
| `inbox_upsert_draft` | yes | create/edit; `approved_at` stays NULL |
| `inbox_mark` | yes | mute / archive / read / open + `thread.marked` |
| `inbox_request_send` | yes | `send_requested_at` + `draft.send_requested` only |
| `inbox_approve_draft` | yes | Laine `approved_at` / `approved_by`. Never sends. |

Every mutation writes `si_actions`. `inbox_request_send` and `inbox_approve_draft` do **not** call `spokeSend()`.

## Gmail / X / Telegram normalize

No new scrapers. Adapters consume already-fetched connector JSON:

- Gmail MCP `get_message` / `get_thread` fields (`id`, `threadId`, `sender`, `plaintext_body`, `label_ids`, …) and classic Gmail API `payload.headers` shape
- X MCP post/mention objects (`id`, `text`, `author_id`, `conversation_id`, `created_at`)
- Telegram Telethon/Pyrogram dialog + message JSON (`id`, `peer_id` / `chat_id`, `from_id` / `from_user`, `message` / `text`, `out` / `outgoing`). User-session inbox spoke — **not** Bot API.
- Google Messages conversation + message JSON (`id` / `message_id`, `conversationId` / `conversation_id`, `text` / `body`, `incoming` / `isIncoming`, `sender.phone`). Playwright/DOM inbox spoke — **not** a cookie paste.

Idempotent on `(account_id, spoke_message_key)`. Telegram keys are `chat_id:message_id`. Messages keys are `conversationId:messageId`. New inbound emits `inbound.received`. `si_inbox_rules` seed:

- `placeholder-job-usajobs` → `lane=job`
- `placeholder-job-hunter-drop` → drop

Job mail must not appear in `inbox_list_open`.

## Outbound

```
pending_review ── Laine sets approved_at ──► approved
       │
       └── inbox_request_send may run before or after; it never sends
```

`src/spokes/send.ts` refuses if `approved_at IS NULL` or `send_requested_at IS NULL`. Telegram approved+requested calls the operator-PC MTProto send, or returns `TELEGRAM_SEND_NEEDS_MONTAUK` / `TELEGRAM_NEEDS_SESSION` when not on the operator PC / missing session / Vercel. Gmessages approved+requested calls the operator-PC Playwright send, or returns `GMESSAGES_SEND_NEEDS_MONTAUK` when not on the operator PC / missing profile / Vercel. Gmail/X stay TODO. `inbox_approve_draft` and `inbox_request_send` still never send.

## Telegram OTP / 2FA wall

Telegram is wired as a user-session MTProto inbox spoke (teleproto / GramJS-compatible), not Bot API, because Gmail/X ingest Laine's own mailbox/mentions and Bot API cannot read personal DMs. The hub already accepts `spoke=telegram` in `si_*` CHECKs, registers the spoke on the wheel, and can normalize already-fetched dialog/message JSON into `si_threads`/`si_messages`. Approved+requested outbound is operator-PC-only (`npm run telegram:send`). `npm run telegram:connect` stays dry (exit 2, never sends a code).

**Operator PC live login (human in that terminal only):** export `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_PHONE` on the operator PC — never print them, never paste them into chat. Then:

```bat
cd %USERPROFILE%\src\social-hub
npm install
npm run telegram:login
```

On a Unix operator PC: `cd ~/src/social-hub && npm install && npm run telegram:login`.

Prompt sequence in that terminal:

1. Script says it is sending a login code to the phone in `TELEGRAM_PHONE` (the number is not printed).
2. `Phone code (this terminal only — never paste into chat): ` — type the Telegram login code, Enter.
3. If 2FA is on: `2FA cloud password (this terminal only — never paste into chat): ` — type the cloud password, Enter.
4. Session is written to `%USERPROFILE%\.social-hub\telegram.session` (or `$HOME/.social-hub/telegram.session`, or `TELEGRAM_SESSION_PATH`). `.gitignore` covers `*.session` and `.social-hub/`. Do not commit it.

Do not invent those secrets. Do not sit an agent for a code. Do not start Bot API as a workaround. Do not accept OTP/2FA via MCP, chat, or Turso.

**Operator PC dialog poll (session stays on that PC):** after login has written the session, on the operator PC only:

```bat
cd %USERPROFILE%\src\social-hub
npm run telegram:poll
```

Optional: `npm run telegram:poll -- --dialogs 100 --messages 30`. Default dialog cap is 100 **personal** DMs (`TELEGRAM_DIALOG_LIMIT` / `--dialogs`); message cap is 30 (`TELEGRAM_MESSAGE_LIMIT` / `--messages`). Poll pages teleproto `getDialogs` (`offsetDate` / `offsetId` / `offsetPeer`; teleproto also chunks internally at 100) until that many personal dialogs are collected, the page is empty, or a hard fetch ceiling (500 total rows). If a client only supports a single `limit`, one fetch is enough — raise the limit rather than assuming the first 20 rows are DMs.

Reads `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` from env and the session from `TELEGRAM_SESSION_PATH` or `C:\Users\<user>\.social-hub\telegram.session`. Never prints those values or the session string. Does not prompt for OTP. Does not send. If the session file is missing, exits 2 with `TELEGRAM_NEEDS_SESSION`.

A successful poll writes recent personal dialogs into `si_accounts` / `si_threads` / `si_messages` (idempotent `chat_id:message_id` keys), a `si_spoke_cursors` row (`cursor_key=dialogs`), and `spoke.sync_ok`. Open social threads then show up in `inbox_list_open`. Session file never leaves the operator PC. `isPersonalDialog` still drops groups, channels, and bots.

**Operator PC prove (telegram send, personal peer):** after poll has a thread (prefer Contact Beta `spoke_thread_key=200000010`, not service `777000` or self `<telegram-self-id>`), upsert + `inbox_request_send`, then:

```bat
cd C:\Users\<user>\social-hub
npm run telegram:send -- --draft <id>
```

Add `--approve` only if `approved_at` is still null. Or approve remotely first (write-gated): MCP `inbox_approve_draft` `{ "draft_id": "<id>" }` with `Authorization: Bearer <SOCIAL_MCP_TOKEN>`, then the same operator-PC command. Send uses the existing user-session MTProto client (teleproto `sendMessage`, plain text). Success is a Telegram message id plus draft `status=sent`. Vercel / missing session / missing API env return `TELEGRAM_SEND_NEEDS_MONTAUK` / `TELEGRAM_NEEDS_SESSION` / `TELEGRAM_MISSING_API` — never invent a session. Channels, bots, and `777000` are refused (`TELEGRAM_SEND_NOT_PERSONAL`). Never prints `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, phone, or session bytes.

## Google Messages pairing wall

Messages is wired as a Playwright/DOM inbox spoke targeting `https://messages.google.com`. The hub already accepts `spoke=gmessages` in `si_*` CHECKs, registers the spoke on the wheel, and can normalize already-fetched conversation/message JSON into `si_threads`/`si_messages` (draft-only outbound). `npm run gmessages:connect` stays dry (exit 2, never opens Chrome, never waits for a QR).

**Operator PC live pairing (human at that PC only — later, not this slice):** do not invent cookies. Do not paste SID/HSID/`cookies.json` into chat, MCP, or Turso. On the operator PC, in a real headed session:

```bat
mkdir %USERPROFILE%\.social-hub\gmessages-chrome
cd C:\Users\<user>\social-hub
```

Then launch **headed** Chromium with that persistent user-data-dir and open Messages:

```bat
chrome.exe --user-data-dir=C:\Users\<user>\.social-hub\gmessages-chrome https://messages.google.com/web
```

On a Unix operator PC: `mkdir -p ~/.social-hub/gmessages-chrome` then the same headed Chromium/`google-chrome` with `--user-data-dir=$HOME/.social-hub/gmessages-chrome`. Scan the QR with the phone that owns the SMS/RCS threads. Leave the profile on the operator PC. `.gitignore` covers `.social-hub/`. Do not commit it. Do not copy it off that PC. Override with `GMESSAGES_PROFILE_PATH` if needed.

Do not invent those cookies. Do not sit an agent for a QR. Do not use headless as a pairing workaround. Do not accept pairing via MCP, chat, or Turso.

**Operator PC conversation poll (profile stays on that PC):** after the Chrome profile is paired, on the operator PC only:

```bat
cd C:\Users\<user>\social-hub
npm install
npm run gmessages:poll
```

Optional: `npm run gmessages:poll -- --headless` or `--headed`. Default conversation cap is 50 (`GMESSAGES_CONVERSATION_LIMIT` / `--conversations`); message cap is 30 (`GMESSAGES_MESSAGE_LIMIT` / `--messages`).

Repo checkout on the operator PC is `C:\Users\<user>\social-hub` (not `%USERPROFILE%\src\social-hub`).

Reads `GMESSAGES_PROFILE_PATH` or `C:\Users\<user>\.social-hub\gmessages-chrome` as Chromium `--user-data-dir` (Playwright `launchPersistentContext`). Opens `https://messages.google.com/web/conversations` (falls back to `/web`). When the list shows a personal thread but the message pane is empty, poll opens `/web/conversations/<id>`, waits for the pane (or uses the list-row snippet / aria-label preview), and does not emit `GMESSAGES_EMPTY_SCRAPE` in under 5s while conversations are visible. Never prints cookies, SID, HSID, or localStorage. Does not wait for a QR. Does not send. If the profile dir is missing, exits 2 with `missing_profile` / `GMESSAGES_MISSING_PROFILE`. If the page is still the pairing screen, exits 2 with `needs_pairing` / `GMESSAGES_PAIRING_WALL`. If paired but the DOM scrape finds no personal threads/messages, exits 2 with `no_threads` / `GMESSAGES_EMPTY_SCRAPE` plus a sanitized `debug` dump (conversation ids, snippet flags, open pathname, selector counts — never cookies).

A successful poll writes recent personal conversations into `si_accounts` / `si_threads` / `si_messages` (idempotent `conversationId:messageId` keys), a `si_spoke_cursors` row (`cursor_key=conversations`), and `spoke.sync_ok`. Open social threads then show up in `inbox_list_open`. Chrome profile never leaves the operator PC. Close any other Chrome that already has that user-data-dir open before polling or sending.

**Operator PC prove (gmessages send, a personal thread / `<conversation-id>`):** close other Chrome using that user-data-dir, then `cd C:\Users\<user>\social-hub && npm run gmessages:send -- --draft <draft-id>` (loads `.env` Turso; headed Playwright types the body into that thread and presses send). Add `--approve` only if `approved_at` is still null. Send does **not** treat a path of `/web/conversations/<id>` as a ready pane. After goto, if composer / message parts are still missing (closed shadow), it force-clicks the personal / `<conversation-id>` list row the same way poll does (list items, a11y names, CDP pierce) — path match alone never skips that click — then waits up to 45s for the compose box (Playwright a11y + CDP; `queryAllDeep` cannot see closed roots). If the pane is still empty it navigates to `/web/conversations` (not Escape) and clicks again. Do **not** Escape after open (that returns to the list). Fill the RCS compose box, then click **only** the Send control in that same `mws-message-compose` host (never one of several page-wide Send buttons). Success if the composer clears the draft **or** an outbound bubble matches (`You said` / `Sent`). If the composer still has the draft after the click, retry Enter/Control+Enter once, then `GMESSAGES_SEND_NO_ACK`. Debug includes `list_click_fired`, `path_has_conversation_id`, `pane_ready`, `send_aria`, `send_in_compose`, `composer_cleared` (never cookies).

Or approve remotely first (write-gated): MCP `inbox_approve_draft` `{ "draft_id": "<draft-id>" }` with `Authorization: Bearer <SOCIAL_MCP_TOKEN>`, then on the operator PC `npm run gmessages:send -- --draft <draft-id>`.

## Do not

- Run `telegram:login`, `telegram:poll`, `telegram:send`, `gmessages:poll`, or `gmessages:send` off the operator PC / paste OTP, 2FA, the session file, or Messages cookies into chat / invent session strings
- Expect `telegram:connect` to send a code (it is dry-only, exit 2)
- Copy, commit, or upload `C:\Users\<user>\.social-hub\telegram.session`
- Expect `gmessages:connect` to open Chrome or wait for a QR (it is dry-only, exit 2)
- Run `gmessages:poll` or `gmessages:send` off the operator PC / paste Messages cookies, SID, HSID, or localStorage into chat
- Copy, commit, or upload `C:\Users\<user>\.social-hub\gmessages-chrome`
- Implement live Messages QR-wait pairing / notification-mirror / Signal
- Auto-send or set `approved_at` from Desk (`inbox_approve_draft` is Laine / token-gated; it never sends)
- Touch memory-search schema, User Memory, or grok-continuity
- Commit `.env`, Turso tokens, or `SOCIAL_MCP_TOKEN`
- Point this client at the memory-search Turso database

## Next (not started)

1. Laine: mint Turso `social-inbox` + `SOCIAL_MCP_TOKEN`; import this repo on Vercel (steps above); wire Social Desk to `https://<deployment>/mcp` with Bearer `SOCIAL_MCP_TOKEN`
2. Hands: freeze any remaining Gmail thread/message and X id shapes if live payloads differ from fixtures
3. Job Hunter: replace placeholder `si_inbox_rules` with the real job-label list
4. Laine on the operator PC prove telegram send: `npm run telegram:send -- --draft <id>` against Contact Beta `200000010` (not `777000`). Add `--approve` only if `approved_at` is still null. Human prove after pull — this agent does not claim live delivery.
5. Laine on the operator PC: if not already paired, pair Messages headed at `https://messages.google.com/web` using `C:\Users\<user>\.social-hub\gmessages-chrome`, then `npm run gmessages:poll`.
6. Laine on the operator PC prove: `npm run gmessages:send -- --draft <draft-id>` — message should land in the personal Messages for Web thread. Add `--approve` only if `approved_at` is still null.
7. Still parked: notification-mirror APK
