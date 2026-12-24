import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inboxListOpen } from "../../inbox/list-open.ts";
import { normalizeFixtureDoc } from "../../normalize/index.ts";
import { applyMigrations } from "../../db/migrate.ts";
import { createMemoryClient } from "../../db/client.ts";
import { seedPendingDraft, setupDb } from "../../test/harness.ts";
import { getSpoke, isRegisteredSpoke, listSpokes, registeredSpokes } from "../registry.ts";
import { spokeSend } from "../send.ts";
import { mapTelegramFixture } from "./adapter.ts";
import {
  connectTelegram,
  connectTelegramMocked,
  telegramOtpWallParagraph,
} from "./connect.ts";
import type { TelegramFixture } from "./types.ts";

const TELEGRAM_FIXTURE: TelegramFixture = {
  spoke: "telegram",
  account: {
    external_account_key: "100000001",
    handle: "owner_tg",
    display_name: "Laine",
  },
  dialog: {
    id: "200000002",
    messages: [
      {
        id: 41,
        chat_id: 200000002,
        date: "2026-09-04T18:40:00.000Z",
        out: false,
        text: "You around later?",
        from_user: {
          id: 200000002,
          username: "alex_tg",
          first_name: "Alex",
        },
        chat: {
          id: 200000002,
          username: "alex_tg",
          first_name: "Alex",
          type: "private",
        },
      },
    ],
  },
};

describe("telegram spoke registration", () => {
  it("registers telegram as an inbox MTProto user-session spoke (not Bot API, not parked)", () => {
    const ids = listSpokes().map((spoke) => spoke.id);
    assert.deepEqual(ids, ["gmail", "x", "telegram", "gmessages", "android_notif"]);

    assert.equal(isRegisteredSpoke("telegram"), true);
    assert.equal(isRegisteredSpoke("gmail"), true);
    assert.equal(isRegisteredSpoke("x"), true);
    assert.equal(isRegisteredSpoke("gmessages"), true);
    assert.equal(isRegisteredSpoke("android_notif"), false);

    const telegram = getSpoke("telegram");
    assert.equal(telegram.kind, "inbox");
    assert.equal(telegram.api, "mtproto_user_session");
    assert.equal(telegram.phase, "connect_wall");
    assert.equal(telegram.draftOnly, true);
    assert.equal(telegram.implemented, true);
    assert.ok(registeredSpokes().some((spoke) => spoke.id === "telegram"));
  });
});

describe("telegram schema CHECK", () => {
  it("accepts spoke=telegram on accounts and cursors after migrations", async () => {
    const db = await createMemoryClient();
    const applied = await applyMigrations(db);
    assert.ok(applied.includes("0001_social_inbox.sql"));

    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
            VALUES ('tg-acc', 'telegram', '100000001', 'owner_tg', 'Laine', 'needs_reauth', NULL, ?, ?)`,
      args: [now, now],
    });
    await db.execute({
      sql: `INSERT INTO si_spoke_cursors (id, account_id, spoke, cursor_key, cursor_value, updated_at)
            VALUES ('tg-cur', 'tg-acc', 'telegram', 'dialogs', NULL, ?)`,
      args: [now],
    });

    const accounts = await db.execute("SELECT spoke, status FROM si_accounts WHERE id = 'tg-acc'");
    assert.equal(accounts.rows[0]?.spoke, "telegram");
    assert.equal(accounts.rows[0]?.status, "needs_reauth");

    await assert.rejects(
      () =>
        db.execute({
          sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
                VALUES ('bad', 'signal', 'x', NULL, NULL, 'active', NULL, ?, ?)`,
          args: [now, now],
        }),
      /CHECK|constraint/i,
    );
    db.close();
  });
});

describe("telegram fixture normalize", () => {
  it("maps Telethon/Pyrogram dialog JSON and upserts idempotently", async () => {
    const mapped = mapTelegramFixture(TELEGRAM_FIXTURE);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.spoke, "telegram");
    assert.equal(mapped[0]?.spokeThreadKey, "200000002");
    assert.equal(mapped[0]?.spokeMessageKey, "200000002:41");
    assert.equal(mapped[0]?.direction, "in");
    assert.equal(mapped[0]?.senderHandle, "alex_tg");

    const db = await setupDb();
    const first = await normalizeFixtureDoc(db, TELEGRAM_FIXTURE);
    const second = await normalizeFixtureDoc(db, TELEGRAM_FIXTURE);
    assert.equal(first[0]?.inserted, true);
    assert.equal(first[0]?.lane, "social");
    assert.equal(first[0]?.account?.spoke, "telegram");
    assert.equal(second[0]?.inserted, false);
    assert.equal(second[0]?.message?.id, first[0]?.message?.id);

    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.id, first[0]?.thread?.id);
    db.close();
  });

  it("maps a raw Telethon-shaped message (peer_id / from_id / message)", () => {
    const [item] = mapTelegramFixture({
      spoke: "telegram",
      account: { external_account_key: "100000001", handle: "owner_tg" },
      message: {
        id: 7,
        date: 1757000000,
        message: "telethon shape",
        out: false,
        peer_id: { _: "PeerUser", user_id: 200000002 },
        from_id: { _: "PeerUser", user_id: 200000002 },
      },
    });
    assert.equal(item?.spokeThreadKey, "200000002");
    assert.equal(item?.spokeMessageKey, "200000002:7");
    assert.equal(item?.bodyText, "telethon shape");
    assert.equal(item?.direction, "in");
  });
});

describe("telegram dry / mocked connect — OTP wall", () => {
  it("fails cleanly at missing api creds without hanging or sending a code", () => {
    const started = Date.now();
    const result = connectTelegram({ dryRun: true, env: {} });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 100, `dry connect hung (${elapsed}ms)`);
    assert.equal(result.ok, false);
    assert.equal(result.hanging, false);
    assert.equal(result.waitedForCode, false);
    assert.equal(result.sentCode, false);
    assert.equal(result.liveClientOpened, false);
    assert.equal(result.wall, "missing_api");
    assert.equal(result.code, "TELEGRAM_MISSING_API");
    assert.equal(result.api, "mtproto_user_session");
    assert.ok(result.elapsedMs < 100);
    assert.match(result.reason, /OTP|2FA|api/i);
    assert.ok(result.mustNot.some((line) => /invent/i.test(line)));
  });

  it("mocked connect with dummy api_id/hash stops at the OTP wall instead of hanging", () => {
    const result = connectTelegramMocked({
      dryRun: true,
      env: {
        apiId: "test-not-a-real-api-id",
        apiHash: "test-not-a-real-api-hash",
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.wall, "otp");
    assert.equal(result.code, "TELEGRAM_OTP_WALL");
    assert.equal(result.hanging, false);
    assert.equal(result.waitedForCode, false);
    assert.equal(result.sentCode, false);
    assert.equal(result.liveClientOpened, false);
    assert.match(result.reason, /OTP/);
    assert.ok(result.humanMust.some((line) => /Montauk/i.test(line)));
    assert.ok(result.mustNot.some((line) => /Bot API/i.test(line)));
    assert.match(telegramOtpWallParagraph(), /Montauk/);
  });

  it("rejects Bot API as an inbox spoke", () => {
    const result = connectTelegramMocked({
      env: { botToken: "test-not-a-real-bot-token" },
    });
    assert.equal(result.wall, "bot_api_rejected");
    assert.equal(result.code, "TELEGRAM_BOT_API_REJECTED");
    assert.equal(result.sentCode, false);
    assert.match(result.reason, /Bot API/);
  });

  it("live=true still does not send a code or wait", () => {
    const result = connectTelegram({
      live: true,
      env: {
        apiId: "test-not-a-real-api-id",
        apiHash: "test-not-a-real-api-hash",
        phone: "+15555550100",
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.sentCode, false);
    assert.equal(result.waitedForCode, false);
    assert.equal(result.liveClientOpened, false);
    assert.equal(result.hanging, false);
    assert.ok(result.wall === "otp" || result.wall === "2fa");
  });
});

describe("telegram outbound", () => {
  it("refuses send until send_requested_at; then walls off Montauk", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    const missingRequest = await spokeSend(
      { ...draft, approved_at: Date.now(), approved_by: "laine", status: "approved" },
      { spoke: "telegram" },
    );
    assert.equal(missingRequest.ok, false);
    assert.equal(missingRequest.refused, true);
    assert.match(missingRequest.reason, /send_requested_at IS NULL/);

    const wall = await spokeSend(
      {
        ...draft,
        approved_at: Date.now(),
        approved_by: "laine",
        send_requested_at: Date.now(),
        status: "approved",
      },
      { spoke: "telegram" },
    );
    assert.equal(wall.ok, false);
    assert.equal(wall.refused, true);
    assert.match(wall.reason, /TELEGRAM_SEND_NEEDS_MONTAUK/);
    db.close();
  });
});
