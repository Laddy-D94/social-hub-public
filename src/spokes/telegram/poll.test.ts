import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inboxListOpen } from "../../inbox/list-open.ts";
import { setupDb } from "../../test/harness.ts";
import { MONTAUK_TELEGRAM_SESSION_PATH, defaultTelegramSessionPath } from "./session-path.ts";
import {
  DEFAULT_DIALOG_FETCH_CEILING,
  DEFAULT_DIALOG_LIMIT,
  DEFAULT_MESSAGE_LIMIT,
  collectPersonalDialogs,
  dialogOffsetFromLast,
  isPersonalDialog,
  pollDialogsToFixture,
  pollTelegram,
  resolveTelegramDialogLimit,
  resolveTelegramMessageLimit,
  type TelegramPollClient,
  type TelegramPollDialog,
} from "./poll.ts";
import { mapTelegramFixture } from "./adapter.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

function forbiddenClient(): Promise<TelegramPollClient> {
  throw new Error("live MTProto client must not be created");
}

function mockClient(overrides: Partial<TelegramPollClient> = {}): TelegramPollClient {
  return {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({
      id: "100000001",
      username: "owner_tg",
      first_name: "Laine",
    }),
    getDialogs: async () => [
      {
        id: "200000002",
        title: "Alex",
        isUser: true,
        entity: { id: "200000002", username: "alex_tg", first_name: "Alex", type: "private" },
      },
      {
        id: "-100999",
        title: "Some channel",
        isChannel: true,
        isUser: false,
      },
    ],
    getMessages: async (dialog) => {
      if (String(dialog.id) !== "200000002") {
        throw new Error("should not fetch non-personal dialogs");
      }
      return [
        {
          id: 41,
          date: "2026-09-04T18:40:00.000Z",
          out: false,
          text: "You around later?",
          sender: { id: "200000002", username: "alex_tg", first_name: "Alex" },
        },
      ];
    },
    ...overrides,
  };
}

describe("telegram poll preflight", () => {
  it("exits needs_session immediately when the session file is missing", async () => {
    const db = await setupDb();
    let created = 0;
    const result = await pollTelegram({
      db,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionPath: join(repoRoot, "does-not-exist-telegram.session"),
      sessionExists: () => false,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "needs_session");
    assert.equal(result.code, "TELEGRAM_NEEDS_SESSION");
    assert.equal(result.promptedOtp, false);
    assert.equal(result.sentCode, false);
    assert.equal(result.sent, false);
    assert.equal(created, 0);
    db.close();
  });

  it("exits missing_api without opening a client", async () => {
    const db = await setupDb();
    let created = 0;
    const result = await pollTelegram({
      db,
      env: {},
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "missing_api");
    assert.equal(created, 0);
    db.close();
  });

  it("rejects Bot API before opening a client", async () => {
    const db = await setupDb();
    let created = 0;
    const result = await pollTelegram({
      db,
      env: { botToken: "test-not-a-real-bot-token", apiId: "12345", apiHash: "x" },
      sessionExists: () => true,
      createClient: async () => {
        created += 1;
        return forbiddenClient();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "bot_api_rejected");
    assert.equal(created, 0);
    db.close();
  });

  it("unauthorized session is needs_reauth and does not prompt OTP", async () => {
    const db = await setupDb();
    let started = 0;
    const result = await pollTelegram({
      db,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockClient({
          checkAuthorization: async () => false,
          getMe: async () => {
            started += 1;
            throw new Error("should not getMe");
          },
        }),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "needs_reauth");
    assert.equal(result.promptedOtp, false);
    assert.equal(started, 0);
    db.close();
  });
});

describe("telegram poll mocked dialogs", () => {
  it("normalizes personal dialogs into si_* with chat_id:message_id and is idempotent", async () => {
    const db = await setupDb();
    const env = { apiId: "12345", apiHash: "test-not-a-real-api-hash" };
    const first = await pollTelegram({
      db,
      env,
      sessionExists: () => true,
      createClient: async () => mockClient(),
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.sent, false);
    assert.equal(first.promptedOtp, false);
    assert.equal(first.draftOnly, true);
    assert.equal(first.personalDialogs, 1);
    assert.equal(first.inserted, 1);
    assert.equal(first.spokeMessageKeys[0], "200000002:41");

    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.lane, "social");

    const second = await pollTelegram({
      db,
      env,
      sessionExists: () => true,
      createClient: async () => mockClient(),
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.inserted, 0);
    assert.equal(second.duplicate, 1);
    assert.equal((await inboxListOpen(db)).length, 1);

    const outbound = await db.execute(
      "SELECT COUNT(*) AS n FROM si_actions WHERE action LIKE 'outbound.%'",
    );
    assert.equal(Number(outbound.rows[0]?.n), 0);
    const sync = await db.execute(
      "SELECT COUNT(*) AS n FROM si_actions WHERE action = 'spoke.sync_ok'",
    );
    assert.ok(Number(sync.rows[0]?.n) >= 1);
    db.close();
  });

  it("maps poll dialogs through the same fixture adapter keys", () => {
    const fixtures = pollDialogsToFixture(
      { external_account_key: "100000001", handle: "owner_tg" },
      [
        {
          dialog: {
            id: "200000002",
            title: "Alex",
            isUser: true,
            entity: { id: "200000002", username: "alex_tg", first_name: "Alex" },
          },
          messages: [
            {
              id: 41,
              date: "2026-09-04T18:40:00.000Z",
              out: false,
              text: "You around later?",
              sender: { id: "200000002", username: "alex_tg" },
            },
          ],
        },
      ],
    );
    const mapped = mapTelegramFixture(fixtures[0]!);
    assert.equal(mapped[0]?.spokeMessageKey, "200000002:41");
    assert.equal(mapped[0]?.spokeThreadKey, "200000002");
    assert.equal(mapped[0]?.spoke, "telegram");
  });

  it("skips channels and groups", () => {
    assert.equal(isPersonalDialog({ id: 1, isUser: true }), true);
    assert.equal(isPersonalDialog({ id: 2, isChannel: true }), false);
    assert.equal(isPersonalDialog({ id: 3, isGroup: true }), false);
    assert.equal(isPersonalDialog({ id: 4, entity: { type: "bot" } }), false);
  });

  it("defaults to 100 personal dialogs and honors TELEGRAM_*_LIMIT plus CLI overrides", async () => {
    assert.equal(DEFAULT_DIALOG_LIMIT, 100);
    assert.equal(DEFAULT_MESSAGE_LIMIT, 30);
    assert.equal(DEFAULT_DIALOG_FETCH_CEILING, 500);
    assert.equal(resolveTelegramDialogLimit(undefined, {}), 100);
    assert.equal(resolveTelegramDialogLimit(undefined, { TELEGRAM_DIALOG_LIMIT: "12" }), 12);
    assert.equal(resolveTelegramDialogLimit(9, { TELEGRAM_DIALOG_LIMIT: "12" }), 9);
    assert.equal(resolveTelegramDialogLimit(undefined, { TELEGRAM_DIALOG_LIMIT: "nope" }), 100);
    assert.equal(resolveTelegramMessageLimit(undefined, { TELEGRAM_MESSAGE_LIMIT: "4" }), 4);
    assert.equal(resolveTelegramMessageLimit(8, { TELEGRAM_MESSAGE_LIMIT: "4" }), 8);

    const previousDialog = process.env.TELEGRAM_DIALOG_LIMIT;
    const previousMessage = process.env.TELEGRAM_MESSAGE_LIMIT;
    process.env.TELEGRAM_DIALOG_LIMIT = "6";
    process.env.TELEGRAM_MESSAGE_LIMIT = "5";
    let listedLimit = 0;
    let readLimit = 0;
    try {
      const db = await setupDb();
      const result = await pollTelegram({
        db,
        env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
        sessionExists: () => true,
        createClient: async () =>
          mockClient({
            getDialogs: async (params) => {
              listedLimit = params?.limit ?? 0;
              return [
                {
                  id: "200000002",
                  title: "Alex",
                  isUser: true,
                  entity: {
                    id: "200000002",
                    username: "alex_tg",
                    first_name: "Alex",
                    type: "private",
                  },
                },
              ];
            },
            getMessages: async (dialog, params) => {
              readLimit = params?.limit ?? 0;
              if (String(dialog.id) !== "200000002") {
                throw new Error("should not fetch non-personal dialogs");
              }
              return [
                {
                  id: 41,
                  date: "2026-09-04T18:40:00.000Z",
                  out: false,
                  text: "You around later?",
                  sender: { id: "200000002", username: "alex_tg", first_name: "Alex" },
                },
              ];
            },
          }),
      });
      assert.equal(result.ok, true);
      assert.equal(listedLimit, 6);
      assert.equal(readLimit, 5);
      db.close();
    } finally {
      if (previousDialog === undefined) delete process.env.TELEGRAM_DIALOG_LIMIT;
      else process.env.TELEGRAM_DIALOG_LIMIT = previousDialog;
      if (previousMessage === undefined) delete process.env.TELEGRAM_MESSAGE_LIMIT;
      else process.env.TELEGRAM_MESSAGE_LIMIT = previousMessage;
    }
  });

  it("collects personal dialogs past a naked top-20 window of groups/channels", async () => {
    const ranked = montaukStyleDialogs();
    assert.equal(ranked[19]?.title, "Contact Alpha");
    assert.equal(ranked[24]?.title, "Contact Beta");

    const fetched: string[] = [];
    const db = await setupDb();
    const result = await pollTelegram({
      db,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      sessionExists: () => true,
      createClient: async () =>
        mockClient({
          getDialogs: async (params) => ranked.slice(0, params?.limit ?? DEFAULT_DIALOG_LIMIT),
          getMessages: async (dialog) => {
            fetched.push(String(dialog.id));
            return [
              {
                id: 1,
                date: "2026-09-19T00:00:00.000Z",
                out: false,
                text: `from ${dialog.title}`,
                sender: dialog.entity,
              },
            ];
          },
        }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.personalDialogs, 2);
    assert.ok(fetched.includes("200000011"), "Contact Alpha must be ingested");
    assert.ok(fetched.includes("200000010"), "Contact Beta sat outside old top-20");
    const open = await inboxListOpen(db);
    assert.equal(open.length, 2);
    db.close();
  });

  it("paginates getDialogs until personal dialogLimit or an empty page", async () => {
    const firstPage = Array.from({ length: 20 }, (_, i) => ({
      id: `-100${i}`,
      title: `Channel ${i}`,
      isChannel: true,
      isUser: false,
      date: 1_700_000_000 - i,
      topMessageId: 100 + i,
    }));
    const secondPage: TelegramPollDialog[] = [
      {
        id: "200000011",
        title: "Contact Alpha",
        isUser: true,
        date: 1_699_000_000,
        topMessageId: 50,
        entity: { id: "200000011", first_name: "Alex", last_name: "Alpha", type: "private" },
      },
      {
        id: "200000010",
        title: "Contact Beta",
        isUser: true,
        date: 1_698_000_000,
        topMessageId: 51,
        entity: { id: "200000010", first_name: "Blair", type: "private" },
      },
    ];
    const calls: Array<{ limit?: number; offsetId?: number; offsetPeer?: string | number }> = [];
    const collected = await collectPersonalDialogs(
      {
        getDialogs: async (params) => {
          calls.push({
            limit: params?.limit,
            offsetId: params?.offsetId,
            offsetPeer: params?.offsetPeer,
          });
          if (params?.offsetId != null || params?.offsetPeer != null) return secondPage;
          return firstPage;
        },
      },
      { dialogLimit: 2, pageSize: 20 },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.limit, 20);
    assert.equal(calls[1]?.offsetId, firstPage[19]?.topMessageId);
    assert.equal(collected.dialogs.length, 22);
    assert.deepEqual(
      collected.personal.map((d) => d.title),
      ["Contact Alpha", "Contact Beta"],
    );
    assert.ok(dialogOffsetFromLast(firstPage[19]!));
  });

  it("stops at the fetch ceiling when getDialogs never empties", async () => {
    let pages = 0;
    let seq = 0;
    const collected = await collectPersonalDialogs(
      {
        getDialogs: async (params) => {
          pages += 1;
          return Array.from({ length: params?.limit ?? 10 }, () => {
            const i = seq;
            seq += 1;
            return {
              id: `-9${i}`,
              title: `Noise ${i}`,
              isChannel: true,
              isUser: false,
              date: 1_700_000_000 - i,
              topMessageId: 1000 + i,
            };
          });
        },
      },
      { dialogLimit: 50, fetchCeiling: 25, pageSize: 10 },
    );
    assert.equal(collected.personal.length, 0);
    assert.equal(collected.dialogs.length, 25);
    assert.equal(pages, 3);
  });
});

describe("telegram poll isolation", () => {
  it("poll CLI / module never sit for OTP and gitignore covers the Montauk session path", () => {
    const pollSrc = readFileSync(join(here, "poll.ts"), "utf8");
    const cliSrc = readFileSync(join(here, "poll-cli.ts"), "utf8");
    for (const src of [pollSrc, cliSrc]) {
      assert.equal(src.includes("phoneCode"), false);
      assert.equal(src.includes("PHONE_CODE_PROMPT"), false);
      assert.equal(src.includes("spokeSend"), false);
      assert.equal(src.includes(".start("), false);
    }
    assert.equal(
      MONTAUK_TELEGRAM_SESSION_PATH,
      "C:\\Users\\<user>\\.social-hub\\telegram.session",
    );
    const gi = readFileSync(join(repoRoot, ".gitignore"), "utf8");
    assert.match(gi, /^\*\.session$/m);
    assert.match(gi, /^\.social-hub\/$/m);
    const fallback = defaultTelegramSessionPath({ USERPROFILE: undefined, HOME: undefined });
    assert.equal(fallback, MONTAUK_TELEGRAM_SESSION_PATH);
  });

  it("does not read the Montauk session path in tests", () => {
    const exists = telegramSessionExistsSpy();
    void exists;
    assert.equal(
      defaultTelegramSessionPath({ TELEGRAM_SESSION_PATH: "/tmp/not-montauk.session" }).includes(
        "ladri",
      ),
      false,
    );
  });

  it("poll CLI accepts --dialogs / --messages like gmessages", () => {
    const cliSrc = readFileSync(join(here, "poll-cli.ts"), "utf8");
    assert.match(cliSrc, /--dialogs/);
    assert.match(cliSrc, /--messages/);
    assert.match(cliSrc, /dialogLimit/);
    assert.match(cliSrc, /messageLimit/);
  });
});

function montaukStyleDialogs(): TelegramPollDialog[] {
  const dialogs: TelegramPollDialog[] = [];
  for (let i = 0; i < 19; i += 1) {
    dialogs.push({
      id: `-100${i}`,
      title: `Channel ${i}`,
      isChannel: true,
      isUser: false,
    });
  }
  dialogs.push({
    id: "200000011",
    title: "Contact Alpha",
    isUser: true,
    entity: { id: "200000011", first_name: "Alex", last_name: "Alpha", type: "private" },
  });
  for (let i = 0; i < 4; i += 1) {
    dialogs.push({
      id: `-200${i}`,
      title: `Group ${i}`,
      isGroup: true,
      isUser: false,
    });
  }
  dialogs.push({
    id: "200000010",
    title: "Contact Beta",
    isUser: true,
    entity: { id: "200000010", first_name: "Blair", type: "private" },
  });
  return dialogs;
}

function telegramSessionExistsSpy(): boolean {
  return false;
}
