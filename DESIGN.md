# Social Hub — schema sketch (v0.1)

**As of:** 2026-09-04  
**Author:** Forge (for Chief of Staff / Social Desk)  
**Hands constraints:** folded in (same day)  
**Status:** design freeze (source of truth). **Phase 1 implemented** in this repo (2026-09-04): `si_*` migrations, Social Desk MCP, Gmail+X fixture normalize. **Telegram spoke (no live session on this box)** implemented later: wheel registration, fixture normalize, dry connect that stops at the OTP/2FA wall; the operator PC poll after login. **Google Messages spoke (no QR-wait pairing)** implemented later: wheel registration, fixture normalize, dry connect that stops at the pairing wall; the operator PC Playwright/DOM poll after Laine has paired. Live Turso `social-inbox` creds come from Laine — not in-repo.  
**Still do not implement:** Messages **live** pairing that sits for a QR, notification-mirror APK, or auto-send  
**Do not:** User Memory / `grok_history_patch` / memory-search `conversations` table / job-mail

Repo: https://github.com/Laddy-D94/social-hub

---

## Goal

Hub-and-spokes **social inbox**. Social Desk talks to the **HUB only**. Spokes ingest/send; Laine always approves outbound.

```
Gmail / X / (later Telegram / Messages / Android notif)
        │  inbound normalize
        ▼
     ┌──────┐
     │ HUB  │  ← Social Desk (agent) only
     └──┬───┘
        │  draft → Laine approve → request_send queues → spoke send
        ▼
      spoke send
```

**Sent never without explicit go.** `approved_at` stays null until Laine; `inbox_request_send` only queues approval / send-after-approve — it does not fire the spoke.

Hunt / job mail stays with **Job Hunter**. Signal is **out** (not a spoke).

---

## Where it lives (locked)

| Option | Verdict |
| --- | --- |
| `grok-continuity` | **No.** Continuity seed/rehydrate for Grok chats. |
| Additive tables inside the external memory-search DB | **No.** Do **not** reuse memory-search `conversations` / chat archive tables. |
| **New Turso/libSQL database `social-inbox` + repo `social-hub`** | **Yes.** Isolated DB + migrations + MCP. |

Secrets / sessions for spokes stay on **the operator PC** (or spoke env) — not on the shared agent box.

---

## Spoke rollout order (Hands)

| Phase | Spoke | Notes |
| --- | --- | --- |
| **1 (now)** | **Gmail + X** | Normalize existing connector traffic into hub. **No new scrapers.** Prove schema + Social Desk MCP. |
| **2** | **Telegram** | Telethon or Pyrogram **user-session** (not Bot API). Operator-PC poll + gated send after both stamps. |
| **3** | **Google Messages for Web** | Playwright/DOM on `messages.google.com`. |
| **4** | **Notification-mirror** | Separate APK last. **Not** a GrokHeavy sidecar. |
| — | **Signal** | Out. |

### Telegram constraints (normalize + connect wall shipped; do not implement live login)

- Bot API **cannot** read personal DMs → user client session required. Repo picked **MTProto user-session** (Telethon/Pyrogram) so this spoke matches Gmail/X inbox ingest, not a bot chat toy.
- Needs phone OTP + 2FA, `api_id` / `api_hash`. Dry `connectTelegram()` / `npm run telegram:connect` stops there and does not send a code. Live `npm run telegram:login` is operator-PC-only (stdin in that terminal). After the session exists on the operator PC, `npm run telegram:poll` normalizes recent personal dialogs into `si_*` (no OTP, no send).
- Session file lives on **the operator PC**, never the shared box. Never invent a session on Vercel/CI.
- Outbound send is **operator-PC-only** user-session MTProto (`npm run telegram:send`) after **both** `approved_at` and `send_requested_at`. Vercel returns `TELEGRAM_SEND_NEEDS_MONTAUK`. No Bot API. No auto-send. `inbox_approve_draft` / `inbox_request_send` never send.

### Google Messages constraints (normalize + pairing wall + the operator PC poll shipped)

- Target: `messages.google.com/web` (conversations at `/web/conversations`).
- Persistent Chrome profile, preferably **the operator PC** (`C:\Users\<user>\.social-hub\gmessages-chrome` or `GMESSAGES_PROFILE_PATH`).
- Headed browser; Laine does pairing. Dry `connectGmessages()` / `npm run gmessages:connect` stops there and does not open Chrome or wait for a QR.
- After the profile is paired on the operator PC, `npm run gmessages:poll` launches Chromium with that `--user-data-dir`, scrapes personal conversations via Playwright DOM, and upserts `conversationId:messageId` into `si_*`. Missing profile / unpaired page exits immediately (`missing_profile` / `needs_pairing`). Never prints cookies / SID / HSID / localStorage. Tests mock Playwright.
- Outbound send is **operator-PC-only** Playwright/DOM (`npm run gmessages:send`) after **both** `approved_at` and `send_requested_at`. Vercel returns `GMESSAGES_SEND_NEEDS_MONTAUK` and never opens Chrome. Telegram send is the same gate on MTProto (`telegram:send` / `TELEGRAM_SEND_NEEDS_MONTAUK`).

### Notification-mirror

- Separate APK; last phase; not GrokHeavy.

---

## Principles

1. Hub is spoke-agnostic; Desk never imports Gmail/X/Telegram SDKs.
2. Append-only **actions** audit (`si_actions`) plus mutable threads/messages/drafts.
3. Idempotent ingest: unique `(account_id, spoke_message_key)`.
4. Drafts first-class; `approved_at IS NULL` until Laine.
5. Job exclusion at the edge (`lane=job` / drop rules); Desk only surfaces `lane=social`.
6. Zero writes to Turso User Memory / grok.com MEMORY.md / `grok_history_*`.

---

## Core schema (Turso `social-inbox`)

Hands asked for: **threads, messages, drafts (`approved_at` null until Laine), actions audit.** Below is that core plus thin support tables for accounts/cursors/rules.

### `si_accounts`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PK | ulid |
| `spoke` | TEXT NOT NULL | `gmail` \| `x` \| `telegram` \| `gmessages` \| `android_notif` |
| `external_account_key` | TEXT NOT NULL | |
| `handle` | TEXT | |
| `display_name` | TEXT | |
| `status` | TEXT NOT NULL | `active` \| `paused` \| `needs_reauth` \| `disabled` |
| `meta_json` | TEXT | non-secret |
| `created_at` / `updated_at` | INTEGER | ms |

Unique `(spoke, external_account_key)`. No session secrets in-row.

### `si_threads`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PK | |
| `account_id` | TEXT NOT NULL | |
| `spoke_thread_key` | TEXT NOT NULL | |
| `title` | TEXT | |
| `participants_json` | TEXT | |
| `status` | TEXT NOT NULL | `open` \| `muted` \| `archived` \| `spam` |
| `lane` | TEXT NOT NULL DEFAULT `social` | `social` \| `job` \| `noise` |
| `last_inbound_at` / `last_outbound_at` | INTEGER | |
| `unread_count` | INTEGER DEFAULT 0 | |
| `tags_json` | TEXT | |
| `created_at` / `updated_at` | INTEGER | |

Unique `(account_id, spoke_thread_key)`.

### `si_messages`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PK | |
| `thread_id` / `account_id` | TEXT NOT NULL | |
| `direction` | TEXT NOT NULL | `in` \| `out` |
| `spoke_message_key` | TEXT NOT NULL | |
| `sender_handle` | TEXT | |
| `body_text` | TEXT | |
| `body_html` | TEXT | optional |
| `attachments_json` | TEXT | refs only |
| `sent_at` / `received_at` | INTEGER | |
| `draft_id` | TEXT | when mirrored from approved send |
| `raw_ref` | TEXT | optional blob pointer |
| `created_at` | INTEGER | |

Unique `(account_id, spoke_message_key)`.

### `si_drafts`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PK | |
| `thread_id` / `account_id` | TEXT NOT NULL | |
| `in_reply_to_message_id` | TEXT | |
| `body_text` | TEXT NOT NULL | |
| `status` | TEXT NOT NULL | `pending_review` \| `approved` \| `rejected` \| `sending` \| `sent` \| `failed` \| `cancelled` |
| `created_by` | TEXT NOT NULL | `social_desk` \| `laine` \| `system` |
| `review_note` | TEXT | |
| **`approved_at`** | INTEGER **NULL** | **null until Laine explicitly approves** |
| `approved_by` | TEXT | |
| `send_requested_at` | INTEGER | set by `inbox_request_send` |
| `spoke_send_result_json` | TEXT | |
| `created_at` / `updated_at` | INTEGER | |

### `si_actions` (audit log)

Append-only. Explicit audit trail Hands called for.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PK | |
| `action` | TEXT NOT NULL | see catalog |
| `entity_type` | TEXT | `thread` \| `message` \| `draft` \| `account` |
| `entity_id` | TEXT | |
| `account_id` | TEXT | |
| `payload_json` | TEXT | small |
| `actor` | TEXT NOT NULL | `spoke` \| `social_desk` \| `laine` \| `system` |
| `created_at` | INTEGER | |

### Support (thin)

- `si_spoke_cursors` — poll checkpoints per account  
- `si_inbox_rules` — edge filters; seed job-lane exclusions with Job Hunter later  

---

## Action catalog (v0)

| `action` | When |
| --- | --- |
| `account.connected` / `account.needs_reauth` | |
| `inbound.received` | new inbound message |
| `thread.marked` | mute/archive/open via `inbox_mark` |
| `draft.upserted` | create/edit |
| `draft.send_requested` | Desk queued approval/send ask |
| `draft.approved` / `draft.rejected` | **Laine only** |
| `outbound.sending` / `outbound.sent` / `outbound.failed` | spoke runner |
| `rule.applied` | lane/drop |
| `spoke.sync_ok` / `spoke.sync_error` | |

---

## Outbound state machine

```
pending_review ── Laine approve (sets approved_at) ──► approved
       │                                              │
       └── reject ──► rejected                        ├── inbox_request_send may run before or after approve;
                                                      │   send worker only runs when approved_at IS NOT NULL
                                                      ▼
                                                   sending ──► sent
                                                      │
                                                      └──► failed
```

**Invariant:** spoke `send()` is never called while `approved_at IS NULL`.

Phase-1 Gmail/X may share one worker. Telegram and gmessages send are operator-PC-only after both stamps; Vercel never opens a Telegram session or Chrome. `inbox_approve_draft` / `inbox_request_send` never call spoke `send()`.

---

## Social Desk MCP (target names — Hands)

| Tool | Role |
| --- | --- |
| `inbox_list_open` | Open `lane=social` threads (unread/recent) |
| `inbox_get_thread` | Messages + drafts for one thread |
| `inbox_upsert_draft` | Create/edit draft text |
| `inbox_mark` | mute / archive / read / open |
| `inbox_request_send` | **Queues approval only** (or queues send-after-approve). Never silent spoke send. |
| `inbox_approve_draft` | **Laine only.** Sets `approved_at` / `approved_by`. Never silent spoke send. Write-gated. |

Auth: separate Bearer from `MEMORY_MCP_TOKEN`. Reads may be open to Desk; writes gated.

Spoke runners are **not** Desk MCP tools.

---

## Phase 1 implement slice (when greenlit)

**Shipped in-repo (phase 1 code).** Live Turso `social-inbox` + `SOCIAL_MCP_TOKEN` still come from Laine. See README / HANDOFF.

1. Migrations for tables above on **new** Turso `social-inbox`.
2. Normalize **existing** Gmail + X inbound into `si_*` (no new scrapers).
3. MCP read/write tools named above; wire Social Desk connector here only.
4. Approval path: draft → Laine sets `approved_at` → worker sends via existing Gmail/X connectors. Phase 1 `inbox_request_send` queues only; spoke `send()` is a refuse/TODO stub.
5. Telegram fixture normalize + dry connect wall + the operator PC poll/send are in-repo; still **no** memory-search schema touch, **no** Bot API, **no** invented session.
6. Messages fixture normalize + dry pairing wall + the operator PC Playwright poll/send are in-repo; still **no** QR wait, **no** invented cookies, **no** headed Chromium in CI/Vercel.

---

## Non-goals

- Auto-send without Laine
- Job / USAJOBS mail
- Signal
- GrokHeavy sidecar for notifications
- Continuity seeds (`grok-continuity`)
- User Memory / chat-archive coupling

---

## Open questions (non-blocking for schema)

1. Does `inbox_request_send` on an unapproved draft only notify Laine, or also flip status to `pending_review` if somehow draft-only?
2. Gmail job labels list for `si_inbox_rules` seed — Job Hunter + Hands.
3. Runner host for phase-1 worker: the operator PC cron vs Vercel.

---

## Next

1. CoS / Laine: accept this doc as the freeze for phase-1 schema.  
2. On go: migrations + Gmail/X normalize + Desk MCP — still no live Telegram login / live Messages pairing.  
3. Hands: freeze external key shapes for Gmail thread/message and X DM ids when implementing adapters. Telegram dialog keys are `chat_id` / `chat_id:message_id`. Messages keys are `conversationId:messageId`.
