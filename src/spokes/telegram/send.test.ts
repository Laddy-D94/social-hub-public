import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inboxApproveDraft } from "../../inbox/approve-draft.ts";
import { inboxRequestSend } from "../../inbox/request-send.ts";
import { asAction, asDraft } from "../../db/rows.ts";
import { normalizeFixtureDoc } from "../../normalize/index.ts";
import { loadFixture, setupDb } from "../../test/harness.ts";
import { spokeSend } from "../send.ts";
import {
  TELEGRAM_SEND_NEEDS_MONTAUK,
  TELEGRAM_NEEDS_SESSION,
  TELEGRAM_SEND_NO_ACK,
  TELEGRAM_SEND_NOT_PERSONAL,
  TELEGRAM_SERVICE_USER_ID,
  classifyPeerRef,
  isPersonalSendPeer,
  publicSendResult,
  resolveSendPeer,
  sendTelegram,
  type TelegramSendClient,
} from "./send.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

function forbiddenClient(): Promise<TelegramSendClient> {
  throw new Error("live MTProto client must not be created");
}

function mockSendClient(overrides: Partial<TelegramSendClient> = {}): TelegramSendClient {
  return {
    connect: async () => {},
    checkAuthorization: async () => true,
    disconnect: async () => {},
    getEntity: async (peer) => ({
      id: peer,
      isUser: true,
      type: "private",
    }),
    sendMessage: async () => ({ id: 9001 }),
    ...overrides,
  };
}

async function seedTelegramDraft(db: Awaited<ReturnType<typeof setupDb>>) {
  const results = await normalizeFixtureDoc(db, await loadFixture("telegram-inbound.json"));
  const thread = results[0]?.thread;
  if (!thread) throw new Error("failed to seed telegram thread");
  const { inboxUpsertDraft } = await import("../../inbox/upsert-draft.ts");
  const draft = await inboxUpsertDraft(db, {
    threadId: thread.id,
    bodyText: "Hey Alex — around later? Hub send prove, not the service chat.",
  });
  return { thread, draft };
}

describe("telegram send gates", () => {
  it("refuses without approved_at", async () => {
    const db = await setupDb();
    const { draft } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const requested = asDraft(
      (await db.execute({ sql: "SELECT * FROM si_drafts WHERE id = ?", args: [draft.id] })).rows[0]!,
    );
    let created = 0;
    const result = await sendTelegram({
      db,
      draft: requested,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.refused, true);
    assert.equal(result.sent, false);
    assert.match(result.reason, /approved_at IS NULL/);
    assert.equal(created, 0);
    db.close();
  });

  it("refuses without send_requested_at", async () => {
    const db = await setupDb();
    const { draft } = await seedTelegramDraft(db);
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.refused, true);
    assert.match(result.reason, /send_requested_at IS NULL/);
    assert.equal(created, 0);
    db.close();
  });

  it("returns TELEGRAM_SEND_NEEDS_MONTAUK on Vercel without opening a client", async () => {
    const db = await setupDb();
    const { draft } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      isVercel: true,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, TELEGRAM_SEND_NEEDS_MONTAUK);
    assert.equal(result.wall, "needs_montauk");
    assert.equal(result.liveClientOpened, false);
    assert.equal(result.inventedSession, false);
    assert.equal(created, 0);
    db.close();
  });

  it("returns TELEGRAM_NEEDS_SESSION when the session file is missing", async () => {
    const db = await setupDb();
    const { draft } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => false,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, TELEGRAM_NEEDS_SESSION);
    assert.equal(result.wall, "needs_session");
    assert.equal(result.liveClientOpened, false);
    assert.equal(created, 0);
    db.close();
  });

  it("returns TELEGRAM_MISSING_API without opening a client", async () => {
    const db = await setupDb();
    const { draft } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      env: {},
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "TELEGRAM_MISSING_API");
    assert.equal(created, 0);
    db.close();
  });

  it("rejects Bot API before opening a client", async () => {
    const db = await setupDb();
    const { draft } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      env: { botToken: "test-not-a-real-bot-token", apiId: "12345", apiHash: "x" },
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "TELEGRAM_BOT_API_REJECTED");
    assert.equal(created, 0);
    db.close();
  });
});

describe("telegram send mocked client", () => {
  it("approved + send_requested path records success and marks draft sent", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id, approvedBy: "laine" });
    let typed = "";
    let openedPeer = "";
    let closed = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      thread,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockSendClient({
          sendMessage: async (peer, params) => {
            openedPeer = peer;
            typed = params.message;
            return { id: 4242 };
          },
          disconnect: async () => {
            closed += 1;
          },
        }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.sent, true);
    assert.equal(result.peerId, "200000002");
    assert.equal(result.telegramMessageId, "4242");
    assert.equal(result.ack, "mtproto_message_id");
    assert.equal(openedPeer, "200000002");
    assert.match(typed, /Hey Alex/);
    assert.equal(closed, 1);
    assert.equal(result.inventedSession, false);

    const stored = asDraft(
      (await db.execute({ sql: "SELECT * FROM si_drafts WHERE id = ?", args: [draft.id] })).rows[0]!,
    );
    assert.equal(stored.status, "sent");
    assert.ok(stored.spoke_send_result_json);
    const payload = JSON.parse(stored.spoke_send_result_json) as {
      ok: boolean;
      sent: boolean;
      peer_id: string;
      telegram_message_id: string;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.sent, true);
    assert.equal(payload.peer_id, "200000002");
    assert.equal(payload.telegram_message_id, "4242");
    assert.equal(JSON.stringify(payload).includes("TELEGRAM_API_HASH"), false);
    assert.equal(JSON.stringify(publicSendResult(result)).includes("api_hash"), false);

    const actions = await db.execute({
      sql: "SELECT * FROM si_actions WHERE entity_id = ? ORDER BY created_at",
      args: [draft.id],
    });
    const names = actions.rows.map((row) => asAction(row).action);
    assert.ok(names.includes("draft.approved"));
    assert.ok(names.includes("outbound.sending"));
    assert.ok(names.includes("outbound.sent"));
    db.close();
  });

  it("spokeSend approved telegram path with mocked client succeeds", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    const result = await spokeSend(approved.draft, {
      spoke: "telegram",
      db,
      telegram: {
        thread,
        env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
        sessionExists: () => true,
        createClient: async () => mockSendClient(),
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    db.close();
  });

  it("returns TELEGRAM_SEND_NOT_PERSONAL for service 777000 without sending", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let sent = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      thread,
      peerId: TELEGRAM_SERVICE_USER_ID,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockSendClient({
          sendMessage: async () => {
            sent += 1;
            return { id: 1 };
          },
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, TELEGRAM_SEND_NOT_PERSONAL);
    assert.equal(result.wall, "not_personal");
    assert.equal(sent, 0);
    db.close();
  });

  it("returns TELEGRAM_SEND_NOT_PERSONAL for a channel id without sending", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let sent = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      thread,
      peerId: "-100999888777",
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockSendClient({
          sendMessage: async () => {
            sent += 1;
            return { id: 1 };
          },
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, TELEGRAM_SEND_NOT_PERSONAL);
    assert.equal(sent, 0);
    db.close();
  });

  it("returns TELEGRAM_SEND_NOT_PERSONAL when getEntity says bot", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let sent = 0;
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      thread,
      peerId: "200000002",
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockSendClient({
          getEntity: async () => ({ id: "200000002", bot: true, type: "bot", isUser: false }),
          sendMessage: async () => {
            sent += 1;
            return { id: 1 };
          },
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, TELEGRAM_SEND_NOT_PERSONAL);
    assert.equal(sent, 0);
    db.close();
  });

  it("returns TELEGRAM_SEND_NO_ACK when Telegram returns no message id", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedTelegramDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    const result = await sendTelegram({
      db,
      draft: approved.draft,
      thread,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockSendClient({
          sendMessage: async () => ({ id: "" }),
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.sent, false);
    assert.equal(result.code, TELEGRAM_SEND_NO_ACK);
    const stored = asDraft(
      (await db.execute({ sql: "SELECT * FROM si_drafts WHERE id = ?", args: [draft.id] })).rows[0]!,
    );
    assert.equal(stored.status, "failed");
    const publicJson = JSON.stringify(publicSendResult(result));
    assert.equal(publicJson.includes("TELEGRAM_API_HASH"), false);
    assert.match(publicJson, /TELEGRAM_SEND_NO_ACK/);
    db.close();
  });
});

describe("telegram send peer filter", () => {
  it("classifies personal user ids and refuses service / channels / bot usernames", () => {
    assert.deepEqual(classifyPeerRef("200000010"), { kind: "user_id", value: "200000010" });
    assert.equal(classifyPeerRef("777000").kind, "service");
    assert.equal(classifyPeerRef("-100123").kind, "not_personal");
    assert.equal(classifyPeerRef("@SomeChannelBot").kind, "not_personal");
    assert.deepEqual(classifyPeerRef("alex_tg"), { kind: "username", value: "alex_tg" });
    assert.equal(isPersonalSendPeer({ id: "200000010", isUser: true }), true);
    assert.equal(isPersonalSendPeer({ id: "777000", isUser: true }), false);
    assert.equal(isPersonalSendPeer({ id: "1", isChannel: true }), false);
    assert.equal(isPersonalSendPeer({ id: "2", bot: true, type: "bot" }), false);
    const resolved = resolveSendPeer({
      thread: {
        id: "t",
        account_id: "a",
        spoke_thread_key: "200000010",
        title: "Contact Beta",
        participants_json: null,
        status: "open",
        lane: "social",
        last_inbound_at: null,
        last_outbound_at: null,
        unread_count: 0,
        tags_json: null,
        created_at: 0,
        updated_at: 0,
      },
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) assert.equal(resolved.peer.peerId, "200000010");
  });
});

describe("telegram send isolation", () => {
  it("send sources never sit for OTP and never use Bot API", () => {
    const sendSrc = readFileSync(join(here, "send.ts"), "utf8");
    const cliSrc = readFileSync(join(here, "send-cli.ts"), "utf8");
    for (const src of [sendSrc, cliSrc]) {
      assert.equal(src.includes("phoneCode"), false);
      assert.equal(src.includes("PHONE_CODE_PROMPT"), false);
      assert.equal(src.includes(".start("), false);
      assert.equal(src.includes("TELEGRAM_BOT_TOKEN"), false);
    }
    assert.match(sendSrc, /sendMessage/);
    assert.match(sendSrc, /parseMode: null/);
    assert.match(sendSrc, /TELEGRAM_SEND_NEEDS_MONTAUK/);
    assert.match(sendSrc, /TELEGRAM_NEEDS_SESSION/);
    assert.match(sendSrc, /TELEGRAM_SEND_NOT_PERSONAL/);
    assert.match(sendSrc, /777000/);
    assert.match(sendSrc, /isPersonalDialog/);
    assert.match(cliSrc, /--draft/);
    assert.match(cliSrc, /--approve/);
    const gi = readFileSync(join(repoRoot, ".gitignore"), "utf8");
    assert.match(gi, /^\*\.session$/m);
    assert.match(gi, /^\.social-hub\/$/m);
  });

  it("public send result redacts phone / hash material", () => {
    const dumped = publicSendResult({
      ok: false,
      refused: true,
      sent: false,
      spoke: "telegram",
      api: "mtproto_user_session",
      target: "mtproto",
      inventedSession: false,
      liveClientOpened: false,
      code: "TELEGRAM_SEND_FAILED",
      reason: "launch failed +15555550100 TELEGRAM_API_HASH=abcdef1234567890deadbeef",
    });
    const text = JSON.stringify(dumped);
    assert.equal(text.includes("15555550100"), false);
    assert.equal(text.includes("abcdef1234567890deadbeef"), false);
    assert.match(String(dumped.reason), /redacted/i);
  });
});
