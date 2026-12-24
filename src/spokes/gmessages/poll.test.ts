import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

process.env.GMESSAGES_EMPTY_RETRY_MS ??= "0";
import { inboxListOpen } from "../../inbox/list-open.ts";
import { setupDb } from "../../test/harness.ts";
import { mapGmessagesFixture } from "./adapter.ts";
import {
  DEFAULT_CONVERSATION_LIMIT,
  DEFAULT_GMESSAGES_ACCOUNT_KEY,
  DEFAULT_MESSAGE_LIMIT,
  LIST_READY_TIMEOUT_MS,
  MIN_VISIBLE_SCRAPE_MS,
  pollConversationsToFixture,
  isPreviewOnlyMessage,
  pollGmessages,
  resolveGmessagesConversationLimit,
  resolveGmessagesHeadless,
  resolveGmessagesMessageLimit,
  type GmessagesPollSession,
} from "./poll.ts";
import {
  defaultGmessagesProfilePath,
  MONTAUK_GMESSAGES_PROFILE_PATH,
  sanitizeGmessagesError,
} from "./profile-path.ts";
import {
  conversationListIsReady,
  conversationPathSegment,
  conversationsFromAccessibilityNames,
  dedupeScrapedMessages,
  detectPairingFromSnapshot,
  GMESSAGES_EVALUATE_SOURCES,
  gmessagesEvaluateExpression,
  isAccountSwitcherConversation,
  isPersonalConversation,
  isRealConversation,
  isReservedConversationId,
  listRowPreviewText,
  parseMessageAria,
  sanitizeConversationHref,
} from "./scrape.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

function forbiddenSession(): Promise<GmessagesPollSession> {
  throw new Error("live Playwright session must not be created");
}

function mockSession(overrides: Partial<GmessagesPollSession> = {}): GmessagesPollSession {
  return {
    gotoStart: async () => {},
    detectState: async () => "paired",
    listConversations: async () => [
      {
        id: "rcs:conv:alex",
        title: "Alex",
        isGroup: false,
      },
      {
        id: "rcs:group:family",
        title: "Family",
        isGroup: true,
      },
    ],
    readConversation: async (conversation) => {
      if (conversation.id !== "rcs:conv:alex") {
        throw new Error("should not fetch non-personal conversations");
      }
      return [
        {
          id: "msg-1001",
          conversationId: "rcs:conv:alex",
          timestamp: "2026-09-09T16:20:00.000Z",
          incoming: true,
          text: "On my way",
          senderName: "Alex",
          senderPhone: "+15555550199",
        },
      ];
    },
    close: async () => {},
    ...overrides,
  };
}

describe("gmessages poll preflight", () => {
  it("exits missing_profile immediately without launching Playwright", async () => {
    const db = await setupDb();
    let created = 0;
    const result = await pollGmessages({
      db,
      env: {},
      profilePath: "C:\\Users\\<user>\\.social-hub\\gmessages-chrome",
      profileExists: () => false,
      createSession: async () => {
        created += 1;
        return forbiddenSession();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "missing_profile");
    assert.equal(result.code, "GMESSAGES_MISSING_PROFILE");
    assert.equal(result.waitedForQr, false);
    assert.equal(result.playwrightLaunched, false);
    assert.equal(result.chromiumLaunched, false);
    assert.equal(result.sent, false);
    assert.equal(created, 0);
    db.close();
  });

  it("rejects presented cookies without launching Playwright", async () => {
    const db = await setupDb();
    let created = 0;
    const result = await pollGmessages({
      db,
      env: {
        profilePath: "C:\\Users\\<user>\\.social-hub\\gmessages-chrome",
        cookies: "SID=test-not-a-real-cookie",
      },
      profileExists: () => true,
      createSession: async () => {
        created += 1;
        return forbiddenSession();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "cookies_rejected");
    assert.equal(result.code, "GMESSAGES_COOKIES_REJECTED");
    assert.equal(result.playwrightLaunched, false);
    assert.equal(created, 0);
    db.close();
  });

  it("unpaired page is needs_pairing and does not wait for a QR or scrape", async () => {
    const db = await setupDb();
    let listed = 0;
    let closed = 0;
    const result = await pollGmessages({
      db,
      env: { profilePath: "C:\\Users\\<user>\\.social-hub\\gmessages-chrome" },
      profileExists: () => true,
      createSession: async () =>
        mockSession({
          detectState: async () => "needs_pairing",
          listConversations: async () => {
            listed += 1;
            throw new Error("should not scrape when unpaired");
          },
          close: async () => {
            closed += 1;
          },
        }),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "needs_pairing");
    assert.equal(result.code, "GMESSAGES_PAIRING_WALL");
    assert.equal(result.waitedForQr, false);
    assert.equal(result.playwrightLaunched, true);
    assert.equal(result.sent, false);
    assert.equal(listed, 0);
    assert.equal(closed, 1);
    assert.match(result.reason, /not paired|QR/i);
    db.close();
  });
});

describe("gmessages poll mocked conversations", () => {
  it("normalizes personal conversations into si_* with conversationId:messageId and is idempotent", async () => {
    const db = await setupDb();
    const account = {
      external_account_key: "+15555550100",
      handle: "+15555550100",
      display_name: "Laine",
    };
    const first = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account,
      createSession: async () => mockSession(),
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.sent, false);
    assert.equal(first.waitedForQr, false);
    assert.equal(first.draftOnly, true);
    assert.equal(first.personalConversations, 1);
    assert.equal(first.inserted, 1);
    assert.equal(first.spokeMessageKeys[0], "rcs:conv:alex:msg-1001");

    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.lane, "social");

    const second = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account,
      createSession: async () => mockSession(),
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
    const cursor = await db.execute(
      "SELECT spoke, cursor_key FROM si_spoke_cursors",
    );
    assert.equal(cursor.rows[0]?.spoke, "gmessages");
    assert.equal(cursor.rows[0]?.cursor_key, "conversations");
    db.close();
  });

  it("maps poll conversations through the same fixture adapter keys", () => {
    const fixtures = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [
        {
          conversation: { id: "rcs:conv:alex", title: "Alex", isGroup: false },
          messages: [
            {
              id: "msg-1001",
              conversationId: "rcs:conv:alex",
              timestamp: "2026-09-09T16:20:00.000Z",
              incoming: true,
              text: "On my way",
              senderPhone: "+15555550199",
              senderName: "Alex",
            },
          ],
        },
      ],
    );
    const mapped = mapGmessagesFixture(fixtures[0]!);
    assert.equal(mapped[0]?.spokeMessageKey, "rcs:conv:alex:msg-1001");
    assert.equal(mapped[0]?.spokeThreadKey, "rcs:conv:alex");
    assert.equal(mapped[0]?.spoke, "gmessages");
  });

  it("skips group conversations", () => {
    assert.equal(isPersonalConversation({ id: "1", isGroup: false }), true);
    assert.equal(isPersonalConversation({ id: "2", isGroup: true }), false);
  });

  it("list ready waiter ignores compose /conversations/new and accepts an opaque id", () => {
    assert.equal(conversationListIsReady({ hrefs: ["/web/conversations/new"] }), false);
    assert.equal(conversationListIsReady({ hrefs: ["/web/conversations/new&ec=GBRA-AM"] }), false);
    assert.equal(conversationListIsReady({ hrefs: ["/web/conversations/new%26ec%3DGBRA-AM"] }), false);
    assert.equal(conversationListIsReady({ hrefs: ["/web/conversations/start"] }), false);
    assert.equal(conversationListIsReady({ hrefs: ["/web/conversations/abc123"] }), true);
    assert.equal(conversationListIsReady({ listItemCount: 1 }), true);
    assert.equal(conversationListIsReady({ a11yRowCount: 1, hrefs: ["/web/conversations/new"] }), true);
    assert.equal(sanitizeConversationHref("/web/conversations/new&ec=GBRA-AM"), "/web/conversations/new");
    assert.equal(sanitizeConversationHref("/web/conversations/new%26ec%3DGBRA-AM"), "/web/conversations/new");
    assert.equal(sanitizeConversationHref("/web/conversations/abc123?foo=1"), "/web/conversations/abc123");
    assert.match(GMESSAGES_EVALUATE_SOURCES.listReady, /function reservedId/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.listReady, /queryAllDeep/);
    assert.equal(LIST_READY_TIMEOUT_MS, 45_000);
  });

  it("a11y/title fallback produces a fixture when CSS list_items=0", async () => {
    const fromA11y = conversationsFromAccessibilityNames([
      "Start chat",
      "Alex, On my way, 4:20 PM",
    ]);
    assert.equal(fromA11y.length, 1);
    assert.equal(fromA11y[0]?.id, "title:Alex");
    assert.equal(fromA11y[0]?.snippet, "On my way");
    assert.equal(isRealConversation(fromA11y[0]!), true);

    // Preview-only (no opened pane) is never persisted.
    assert.equal(
      pollConversationsToFixture(
        { external_account_key: "+15555550100", handle: "+15555550100" },
        [{ conversation: fromA11y[0]!, messages: [] }],
      ).length,
      0,
    );
    const fixtures = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [{ conversation: fromA11y[0]!, messages: [{ id: "m1", text: "On my way", timestamp: 1789000000000, incoming: true }] }],
    );
    assert.equal(fixtures.length, 1);
    assert.equal(fixtures[0]?.conversations?.[0]?.id, "title:Alex");
    assert.equal(fixtures[0]?.conversations?.[0]?.messages?.[0]?.text, "On my way");
    const mapped = mapGmessagesFixture(fixtures[0]!);
    assert.equal(mapped[0]?.spokeMessageKey, "title:Alex:m1");
    assert.equal(/new(%26|&)/i.test(mapped[0]?.spokeMessageKey ?? ""), false);

    const db = await setupDb();
    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account: { external_account_key: "+15555550100", handle: "+15555550100" },
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => fromA11y,
          readConversation: async () => [{ id: "m1", text: "On my way", timestamp: 1789000000000, incoming: true }],
        }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.personalConversations, 1);
    assert.equal(result.spokeMessageKeys[0], "title:Alex:m1");
    db.close();
  });

  it("collapses dom+aria copies of the same SMS into one inbound aria key", async () => {
    const conversation = {
      id: "convAlex01",
      title: "Alex",
      href: "/web/conversations/convAlex01",
      isGroup: false,
    };
    const collapsed = dedupeScrapedMessages([
      {
        id: "dom:3::On my way",
        conversationId: "convAlex01",
        text: "On my way",
        incoming: true,
      },
      {
        id: "aria:1757430000000:On my way",
        conversationId: "convAlex01",
        timestamp: 1_757_430_000_000,
        incoming: true,
        text: "On my way",
        senderName: "Alex",
      },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.id, "aria:1757430000000:On my way");

    const fixtures = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [{ conversation, messages: [
        {
          id: "dom:3::On my way",
          conversationId: "convAlex01",
          text: "On my way",
          incoming: true,
        },
        {
          id: "aria:1757430000000:On my way",
          conversationId: "convAlex01",
          timestamp: 1_757_430_000_000,
          incoming: true,
          text: "On my way",
          senderName: "Alex",
        },
      ] }],
    );
    assert.equal(fixtures[0]?.conversations?.[0]?.messages?.length, 1);
    const mapped = mapGmessagesFixture(fixtures[0]!);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.spokeMessageKey, "convAlex01:aria:1757430000000:On my way");
    assert.equal(mapped[0]?.direction, "in");
    assert.equal(mapped[0]?.bodyText, "On my way");

    const db = await setupDb();
    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account: { external_account_key: "+15555550100", handle: "+15555550100" },
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => [conversation],
          readConversation: async () => [
            {
              id: "dom:3::On my way",
              conversationId: "convAlex01",
              text: "On my way",
              incoming: true,
            },
            {
              id: "aria:1757430000000:On my way",
              conversationId: "convAlex01",
              timestamp: 1_757_430_000_000,
              incoming: true,
              text: "On my way",
              senderName: "Alex",
            },
          ],
        }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.inserted, 1);
    assert.equal(result.messagesSeen, 1);
    assert.deepEqual(result.spokeMessageKeys, ["convAlex01:aria:1757430000000:On my way"]);
    db.close();
  });

  it("collapses dom+aria twins even when incoming/outbound disagree", () => {
    const collapsed = dedupeScrapedMessages([
      {
        id: "dom:0::We're leaving the house.",
        conversationId: "convAlex01",
        text: "We're leaving the house.",
        incoming: true,
      },
      {
        id: "aria:1788973560000:We're leaving the house.",
        conversationId: "convAlex01",
        text: "We're leaving the house.",
        incoming: false,
        outbound: true,
        timestamp: 1_788_973_560_000,
        senderName: "Alex",
      },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.id, "aria:1788973560000:We're leaving the house.");
    assert.equal(collapsed[0]?.incoming, false);
    assert.equal(collapsed[0]?.outbound, true);
    assert.equal(collapsed[0]?.timestamp, 1_788_973_560_000);

    const undefinedDir = dedupeScrapedMessages([
      {
        id: "dom:10::Here!❤️",
        conversationId: "convAlex01",
        text: "Here!❤️",
      },
      {
        id: "aria:1788989940000:Here!.",
        conversationId: "convAlex01",
        text: "Here!.",
        incoming: true,
        timestamp: 1_788_989_940_000,
      },
    ]);
    assert.equal(undefinedDir.length, 1);
    assert.equal(undefinedDir[0]?.id, "aria:1788989940000:Here!.");
    assert.equal(undefinedDir[0]?.incoming, true);
    assert.equal(undefinedDir[0]?.text, "Here!❤️");

    const fixtures = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [{
        conversation: { id: "convAlex01", title: "Alex", isGroup: false },
        messages: [
          {
            id: "dom:0::We're leaving the house.",
            conversationId: "convAlex01",
            text: "We're leaving the house.",
            incoming: true,
          },
          {
            id: "aria:1788973560000:We're leaving the house.",
            conversationId: "convAlex01",
            text: "We're leaving the house.",
            outbound: true,
            incoming: false,
            timestamp: 1_788_973_560_000,
          },
        ],
      }],
    );
    const mapped = mapGmessagesFixture(fixtures[0]!);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.spokeMessageKey, "convAlex01:aria:1788973560000:We're leaving the house.");
  });

  it("collapses twins when one side is missing conversationId", () => {
    const collapsed = dedupeScrapedMessages([
      {
        id: "dom:8::Eating lunch in Springfield",
        text: "Eating lunch in Springfield",
        incoming: true,
      },
      {
        id: "aria:1788978180000:Eating lunch in Springfield",
        conversationId: "convAlex01",
        text: "Eating lunch in Springfield",
        incoming: false,
        timestamp: 1_788_978_180_000,
      },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.id, "aria:1788978180000:Eating lunch in Springfield");
    assert.equal(collapsed[0]?.conversationId, "convAlex01");

    const fixtures = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [{
        conversation: { id: "convAlex01", title: "Alex", isGroup: false },
        messages: [
          {
            id: "dom:8::Eating lunch in Springfield",
            text: "Eating lunch in Springfield",
            incoming: true,
          },
          {
            id: "aria:1788978180000:Eating lunch in Springfield",
            conversationId: "convAlex01",
            text: "Eating lunch in Springfield",
            incoming: false,
            timestamp: 1_788_978_180_000,
          },
        ],
      }],
    );
    const mapped = mapGmessagesFixture(fixtures[0]!);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.spokeMessageKey, "convAlex01:aria:1788978180000:Eating lunch in Springfield");
  });

  it("collapses prefix twins like Springfield vs Springfield Heights", () => {
    const collapsed = dedupeScrapedMessages([
      {
        id: "dom:8::Eating lunch in Springfield",
        conversationId: "convAlex01",
        text: "Eating lunch in Springfield Heights",
        incoming: true,
      },
      {
        id: "aria:1788978180000:Eating lunch in Springfield",
        conversationId: "convAlex01",
        text: "Eating lunch in Springfield",
        incoming: false,
        timestamp: 1_788_978_180_000,
      },
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0]?.id, "aria:1788978180000:Eating lunch in Springfield");
    assert.equal(collapsed[0]?.text, "Eating lunch in Springfield Heights");
    assert.equal(collapsed[0]?.conversationId, "convAlex01");

    const distinct = dedupeScrapedMessages([
      {
        id: "dom:2::Have fun and be safe!! W",
        conversationId: "convAlex01",
        text: "Have fun and be safe!! W",
      },
      {
        id: "aria:1:Have fun be safe and don",
        conversationId: "convAlex01",
        text: "Have fun be safe and don",
      },
    ]);
    assert.equal(distinct.length, 2);
  });

  it("drops Google Account title / account-switcher chrome rows", async () => {
    const junk = {
      id: "title:Google Account: Inbox Owner (foo)",
      title: "Google Account: Inbox Owner (foo)",
      label: "Google Account: Inbox Owner (foo), Switch account, 4:20 PM",
      isGroup: false,
    };
    assert.equal(isAccountSwitcherConversation(junk), true);
    assert.equal(isRealConversation(junk), false);
    assert.equal(isPersonalConversation(junk), false);

    const fromA11y = conversationsFromAccessibilityNames([
      "Google Account: Inbox Owner (foo), Switch account, 4:20 PM",
      "Start chat",
      "Alex, On my way, 4:20 PM",
    ]);
    assert.equal(fromA11y.length, 1);
    assert.equal(fromA11y[0]?.id, "title:Alex");

    const dropped = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [{ conversation: junk, messages: [{ id: "snippet:junk", text: "Switch", incoming: true }] }],
    );
    assert.equal(dropped.length, 0);

    const db = await setupDb();
    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account: { external_account_key: "+15555550100", handle: "+15555550100" },
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => [junk],
          readConversation: async () => {
            throw new Error("must not open Google Account chrome");
          },
        }),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "no_threads");
    assert.ok(result.debug?.dropped_ids.some((id) => /google account/i.test(id)));
    db.close();
  });

  it("honors GMESSAGES_CONVERSATION_LIMIT / GMESSAGES_MESSAGE_LIMIT and CLI overrides", async () => {
    assert.equal(DEFAULT_CONVERSATION_LIMIT, 50);
    assert.equal(DEFAULT_MESSAGE_LIMIT, 30);
    assert.equal(resolveGmessagesConversationLimit(undefined, {}), 50);
    assert.equal(resolveGmessagesConversationLimit(undefined, { GMESSAGES_CONVERSATION_LIMIT: "12" }), 12);
    assert.equal(resolveGmessagesConversationLimit(9, { GMESSAGES_CONVERSATION_LIMIT: "12" }), 9);
    assert.equal(resolveGmessagesConversationLimit(undefined, { GMESSAGES_CONVERSATION_LIMIT: "nope" }), 50);
    assert.equal(resolveGmessagesMessageLimit(undefined, { GMESSAGES_MESSAGE_LIMIT: "4" }), 4);
    assert.equal(resolveGmessagesMessageLimit(8, { GMESSAGES_MESSAGE_LIMIT: "4" }), 8);

    const previousConversation = process.env.GMESSAGES_CONVERSATION_LIMIT;
    const previousMessage = process.env.GMESSAGES_MESSAGE_LIMIT;
    process.env.GMESSAGES_CONVERSATION_LIMIT = "6";
    process.env.GMESSAGES_MESSAGE_LIMIT = "5";
    let listedLimit = 0;
    let readLimit = 0;
    try {
      const db = await setupDb();
      const result = await pollGmessages({
        db,
        env: { profilePath: "/tmp/gmessages-chrome" },
        profileExists: () => true,
        account: { external_account_key: "+15555550100", handle: "+15555550100" },
        minVisibleWaitMs: 0,
        createSession: async () =>
          mockSession({
            listConversations: async (limit) => {
              listedLimit = limit;
              return [{ id: "rcs:conv:alex", title: "Alex", isGroup: false }];
            },
            readConversation: async (conversation, limit) => {
              readLimit = limit;
              return [
                {
                  id: "msg-1001",
                  conversationId: conversation.id,
                  incoming: true,
                  text: "On my way",
                  senderPhone: "+15555550199",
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
      if (previousConversation === undefined) delete process.env.GMESSAGES_CONVERSATION_LIMIT;
      else process.env.GMESSAGES_CONVERSATION_LIMIT = previousConversation;
      if (previousMessage === undefined) delete process.env.GMESSAGES_MESSAGE_LIMIT;
      else process.env.GMESSAGES_MESSAGE_LIMIT = previousMessage;
    }
  });

  it("drops Start-chat / compose hrefs like new&ec= and keeps a real thread", async () => {
    const composeAmp = {
      id: "new&ec=GBRA-AM",
      title: "Start chat",
      href: "/web/conversations/new&ec=GBRA-AM",
      snippet: "Start a conversation",
      isGroup: false,
    };
    const composeQuery = {
      id: "new?ec=GBRA-AM",
      title: "Start chat",
      href: "/web/conversations/new?ec=GBRA-AM",
      snippet: "Compose",
      isGroup: false,
    };
    const composeEncoded = {
      id: "new%26ec%3DGBRA-AM",
      title: "Start chat",
      href: "/web/conversations/new%26ec%3DGBRA-AM",
      snippet: "Start a conversation",
      isGroup: false,
    };
    const real = {
      id: "abc123",
      title: "Alex",
      href: "/web/conversations/abc123",
      snippet: "On my way",
      isGroup: false,
    };

    assert.equal(conversationPathSegment("/web/conversations/new&ec=GBRA-AM"), "new");
    assert.equal(conversationPathSegment("/web/conversations/new?ec=GBRA-AM"), "new");
    assert.equal(conversationPathSegment("new&ec=GBRA-AM"), "new");
    assert.equal(conversationPathSegment("new%26ec%3DGBRA-AM"), "new");
    assert.equal(conversationPathSegment("/web/conversations/new%26ec%3DGBRA-AM"), "new");
    assert.equal(conversationPathSegment("/web/conversations/abc123"), "abc123");
    assert.equal(isReservedConversationId(composeAmp.id), true);
    assert.equal(isReservedConversationId(composeQuery.href), true);
    assert.equal(isReservedConversationId(composeEncoded.id), true);
    assert.equal(isReservedConversationId(composeEncoded.href), true);
    assert.equal(isRealConversation(composeAmp), false);
    assert.equal(isRealConversation(composeEncoded), false);
    assert.equal(isPersonalConversation(composeAmp), false);
    assert.equal(isRealConversation(real), true);

    const droppedOnly = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [
        { conversation: composeAmp, messages: [] },
        { conversation: composeQuery, messages: [] },
        { conversation: composeEncoded, messages: [] },
      ],
    );
    assert.equal(droppedOnly.length, 0);

    const mixed = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [
        { conversation: composeAmp, messages: [] },
        { conversation: real, messages: [] },
      ],
    );
    // No opened pane -> nothing persisted (no preview-only rows).
    assert.equal(mixed.length, 0);
    const opened = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [
        { conversation: composeAmp, messages: [] },
        { conversation: real, messages: [{ id: "m1", text: "On my way", timestamp: 1789000000000, incoming: true }] },
      ],
    );
    assert.equal(opened.length, 1);
    assert.equal(opened[0]?.conversations?.length, 1);
    assert.equal(opened[0]?.conversations?.[0]?.id, "abc123");
    const mapped = mapGmessagesFixture(opened[0]!);
    assert.equal(mapped[0]?.spokeMessageKey, "abc123:m1");
    assert.equal(mapped[0]?.spokeMessageKey.includes("new&"), false);

    const db = await setupDb();
    const account = {
      external_account_key: "+15555550100",
      handle: "+15555550100",
      display_name: "Laine",
    };
    const composeOnly = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account,
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => [composeAmp, composeQuery, composeEncoded],
          readConversation: async () => {
            throw new Error("must not open Start-chat / compose links");
          },
        }),
    });
    assert.equal(composeOnly.ok, false);
    if (composeOnly.ok) return;
    assert.equal(composeOnly.wall, "no_threads");
    assert.equal(composeOnly.code, "GMESSAGES_EMPTY_SCRAPE");
    assert.match(composeOnly.reason, /list=0, personal=0/);
    assert.ok(composeOnly.debug?.dropped_ids.some((id) => id.includes("new")));
    assert.equal(JSON.stringify(composeOnly).includes("snippet:new"), false);

    const withReal = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account,
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => [composeAmp, composeQuery, composeEncoded, real],
          readConversation: async (conversation) => {
            if (!isRealConversation(conversation)) {
              throw new Error(`must not read reserved id ${conversation.id}`);
            }
            return [{ id: "m1", text: "On my way", timestamp: 1789000000000, incoming: true }];
          },
        }),
    });
    assert.equal(withReal.ok, true);
    if (!withReal.ok) return;
    assert.equal(withReal.conversationsSeen, 1);
    assert.equal(withReal.personalConversations, 1);
    assert.equal(withReal.spokeMessageKeys[0], "abc123:m1");
    assert.equal(
      withReal.spokeMessageKeys.some((key) =>
        /new(%26|&)/i.test(key) || key.includes(":snippet:new")
      ),
      false,
    );
    db.close();
  });

  it("empty scrape while paired is no_threads, not a fixture throw", async () => {
    const db = await setupDb();
    const emptyList = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      createSession: async () =>
        mockSession({
          listConversations: async () => [],
          readConversation: async () => {
            throw new Error("should not read conversations when the list is empty");
          },
        }),
    });
    assert.equal(emptyList.ok, false);
    if (emptyList.ok) return;
    assert.equal(emptyList.wall, "no_threads");
    assert.equal(emptyList.code, "GMESSAGES_EMPTY_SCRAPE");
    assert.equal(emptyList.sent, false);
    assert.equal(emptyList.waitedForQr, false);
    assert.ok(emptyList.humanMust.some((line) => /threads|selectors/i.test(line)));
    assert.equal(emptyList.reason.includes("fixture requires"), false);

    const emptyMessages = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => [{ id: "sms:ghost", title: "Ghost", isGroup: false }],
          readConversation: async () => [],
          currentUrl: async () => "/web/conversations/sms:ghost",
          selectorCounts: async () => ({
            conversation_links: 1,
            list_items: 1,
            text_message_parts: 0,
            said_aria: 0,
            composer: 1,
          }),
        }),
    });
    assert.equal(emptyMessages.ok, false);
    if (emptyMessages.ok) return;
    assert.equal(emptyMessages.wall, "no_threads");
    assert.equal(emptyMessages.code, "GMESSAGES_EMPTY_SCRAPE");
    assert.deepEqual(emptyMessages.debug?.conversation_ids, ["sms:ghost"]);
    assert.deepEqual(emptyMessages.debug?.snippets_present, [false]);
    assert.equal(emptyMessages.debug?.open_url, "/web/conversations/sms:ghost");
    assert.equal(emptyMessages.debug?.selectors_matched?.conversation_links, 1);
    assert.match(emptyMessages.reason, /debug: ids=sms:ghost/);
    db.close();
  });

  it("list row with snippet and empty message pane is skipped, never a preview-only row", async () => {
    const db = await setupDb();
    const account = {
      external_account_key: "+15555550100",
      handle: "+15555550100",
      display_name: "Laine",
    };
    const row = {
      id: "abc123",
      title: "Alex",
      href: "/web/conversations/abc123",
      snippet: "On my way",
      isGroup: false,
    };
    assert.equal(pollConversationsToFixture(account, [{ conversation: row, messages: [] }]).length, 0);
    assert.equal(
      pollConversationsToFixture(account, [
        { conversation: row, messages: [{ id: "snippet:abc123", text: "On my way", incoming: true }] },
      ]).length,
      0,
    );
    assert.equal(isPreviewOnlyMessage({ id: "snippet:abc123", text: "x" }), true);
    assert.equal(isPreviewOnlyMessage({ id: "m1", text: "x" }), false);

    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account,
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => [row],
          readConversation: async () => [],
        }),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "GMESSAGES_EMPTY_SCRAPE");
    assert.equal((await inboxListOpen(db)).length, 0);
    db.close();
  });

  it("fails the run without saving when most conversations do not open", async () => {
    const db = await setupDb();
    const rows = ["c1", "c2", "c3"].map((id) => ({ id, title: id, href: `/web/conversations/${id}`, isGroup: false }));
    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account: { external_account_key: "+15555550100", handle: "+15555550100" },
      minVisibleWaitMs: 0,
      createSession: async () =>
        mockSession({
          listConversations: async () => rows,
          readConversation: async (conversation) =>
            conversation.id === "c1" ? [{ id: "m1", text: "On my way", timestamp: 1789000000000, incoming: true }] : [],
        }),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "partial_scrape");
    assert.equal(result.code, "GMESSAGES_PARTIAL_SCRAPE");
    assert.equal(result.sent, false);
    assert.equal((await inboxListOpen(db)).length, 0);
    db.close();
  });

  it("list-row preview helper reads aria-label, but previews are not persisted", () => {
    const fixtures = pollConversationsToFixture(
      { external_account_key: "+15555550100", handle: "+15555550100" },
      [
        {
          conversation: {
            id: "abc123",
            title: "Alex",
            label: "Alex, On my way, 4:20 PM",
            isGroup: false,
          },
          messages: [],
        },
      ],
    );
    assert.equal(fixtures.length, 0);
    assert.equal(listRowPreviewText({ title: "Alex", label: "Alex, On my way, 4:20 PM" }), "On my way");
    assert.equal(listRowPreviewText({ snippet: "Already here" }), "Already here");
    assert.equal(listRowPreviewText({ title: "Ghost" }), "");
  });

  it("maps a realistic scraped payload through normalize", async () => {
    const db = await setupDb();
    const account = {
      external_account_key: "+15555550100",
      handle: "+15555550100",
      display_name: "Laine",
    };
    const fixtures = pollConversationsToFixture(account, [
      {
        conversation: {
          id: "abc123",
          title: "Alex",
          href: "/web/conversations/abc123",
          snippet: "On my way",
          isGroup: false,
        },
        messages: [
          {
            id: "aria:1757430000000:On my way",
            conversationId: "abc123",
            timestamp: "2026-09-09T16:20:00.000Z",
            incoming: true,
            text: "On my way",
            senderName: "Alex",
            senderPhone: "+15555550199",
          },
        ],
      },
    ]);
    assert.equal(fixtures.length, 1);
    assert.ok(fixtures[0]?.conversations?.length);
    const mapped = mapGmessagesFixture(fixtures[0]!);
    assert.equal(mapped[0]?.spokeMessageKey, "abc123:aria:1757430000000:On my way");
    assert.equal(mapped[0]?.spokeThreadKey, "abc123");
    assert.equal(mapped[0]?.bodyText, "On my way");

    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gmessages-chrome" },
      profileExists: () => true,
      account,
      createSession: async () =>
        mockSession({
          listConversations: async () => [
            {
              id: "abc123",
              title: "Alex",
              href: "/web/conversations/abc123",
              snippet: "On my way",
              isGroup: false,
            },
          ],
          readConversation: async () => [
            {
              id: "aria:1757430000000:On my way",
              conversationId: "abc123",
              timestamp: "2026-09-09T16:20:00.000Z",
              incoming: true,
              text: "On my way",
              senderName: "Alex",
              senderPhone: "+15555550199",
            },
          ],
        }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.inserted, 1);
    assert.equal(result.spokeMessageKeys[0], "abc123:aria:1757430000000:On my way");
    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.lane, "social");
    db.close();
  });
});

describe("gmessages other-session claim", () => {
  it("other_session reports GMESSAGES_OTHER_SESSION and does not scrape", async () => {
    const db = await setupDb();
    let listed = 0;
    const result = await pollGmessages({
      db,
      env: { profilePath: "/tmp/gm-profile" },
      profileExists: () => true,
      createSession: async () =>
        mockSession({
          detectState: async () => "other_session",
          listConversations: async () => {
            listed += 1;
            return [];
          },
        }),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "other_session");
    assert.equal(result.code, "GMESSAGES_OTHER_SESSION");
    assert.equal(result.sent, false);
    assert.equal(listed, 0);
  });

  it("detects the 'open in more than one tab' dialog as other_session", () => {
    assert.equal(
      detectPairingFromSnapshot({
        url: "https://messages.google.com/web/conversations",
        hasConversationList: true,
        bodyText: "Use Google Messages for web here? Google Messages for web is open in more than one tab or browser Use here",
      }),
      "other_session",
    );
  });
});

describe("gmessages poll DOM helpers", () => {
  it("detects pairing vs inbox without waiting for a QR", () => {
    assert.equal(
      detectPairingFromSnapshot({
        url: "https://messages.google.com/web/authentication",
        hasQr: true,
      }),
      "needs_pairing",
    );
    assert.equal(
      detectPairingFromSnapshot({
        url: "https://messages.google.com/web",
        hasQr: true,
        bodyText: "Scan the QR code",
      }),
      "needs_pairing",
    );
    assert.equal(
      detectPairingFromSnapshot({
        url: "https://messages.google.com/web/conversations",
        hasConversationList: true,
        hasQr: false,
      }),
      "paired",
    );
  });

  it("parses Messages aria-labels into inbound text", () => {
    const parsed = parseMessageAria(
      "Alex said: On my way Received on Sep 9, 2026 at 4:20 PM.",
    );
    assert.equal(parsed.senderName, "Alex");
    assert.equal(parsed.text, "On my way");
    assert.equal(parsed.incoming, true);
    const outbound = parseMessageAria(
      "You said: See you soon Sent on Sep 9, 2026 at 4:21 PM.",
    );
    assert.equal(outbound.incoming, false);
    assert.equal(outbound.text, "See you soon");
  });

  it("defaults headed unless --headless or GMESSAGES_HEADLESS", () => {
    assert.equal(resolveGmessagesHeadless(["node", "poll"], {}), false);
    assert.equal(resolveGmessagesHeadless(["node", "poll", "--headless"], {}), true);
    assert.equal(resolveGmessagesHeadless(["node", "poll", "--headed"], { GMESSAGES_HEADLESS: "1" }), false);
    assert.equal(resolveGmessagesHeadless(["node", "poll"], { GMESSAGES_HEADLESS: "1" }), true);
  });
});

describe("gmessages poll isolation", () => {
  it("poll CLI / scrape never send, never sit for a QR, never print SID/HSID/cookies", () => {
    const pollSrc = readFileSync(join(here, "poll.ts"), "utf8");
    const cliSrc = readFileSync(join(here, "poll-cli.ts"), "utf8");
    const scrapeSrc = readFileSync(join(here, "scrape.ts"), "utf8");
    for (const src of [pollSrc, cliSrc, scrapeSrc]) {
      assert.equal(src.includes("spokeSend"), false);
      assert.equal(src.includes("waitForQr"), false);
      assert.equal(/aria-label\*=['"]Send['"]/.test(src), false);
      assert.equal(src.includes("localStorage.getItem"), false);
      assert.equal(src.includes("document.cookie"), false);
      assert.equal(src.includes("context.cookies(") || src.includes("page.context().cookies"), false);
    }
    assert.match(pollSrc, /user-data-dir/);
    assert.match(pollSrc, /messages\.google\.com\/web/);
    assert.equal(DEFAULT_GMESSAGES_ACCOUNT_KEY, "gmessages-web");
    assert.equal(
      MONTAUK_GMESSAGES_PROFILE_PATH,
      "C:\\Users\\<user>\\.social-hub\\gmessages-chrome",
    );
    const gi = readFileSync(join(repoRoot, ".gitignore"), "utf8");
    assert.match(gi, /^\.social-hub\/$/m);
    const fallback = defaultGmessagesProfilePath({ USERPROFILE: undefined, HOME: undefined });
    assert.equal(fallback, MONTAUK_GMESSAGES_PROFILE_PATH);
  });

  it("sanitizes SID / HSID / localStorage out of errors", () => {
    const redacted = sanitizeGmessagesError(
      "launch failed SID=secrettoken HSID=other localStorage.foo=bar Cookie: SID=x",
    );
    assert.equal(redacted.includes("secrettoken"), false);
    assert.equal(redacted.includes("other"), false);
    assert.match(redacted, /redacted/i);
  });

  it("evaluate payload source does not contain __name", () => {
    const payloads = [
      GMESSAGES_EVALUATE_SOURCES.pairingSnapshot,
      gmessagesEvaluateExpression(GMESSAGES_EVALUATE_SOURCES.conversations, 20),
      gmessagesEvaluateExpression(GMESSAGES_EVALUATE_SOURCES.messages, 30),
      GMESSAGES_EVALUATE_SOURCES.messagesReady,
      GMESSAGES_EVALUATE_SOURCES.listReady,
      GMESSAGES_EVALUATE_SOURCES.debugCounts,
    ];
    for (const source of payloads) {
      assert.equal(typeof source, "string");
      assert.equal(source.includes("__name"), false, source.slice(0, 80));
    }
    for (const source of Object.values(GMESSAGES_EVALUATE_SOURCES)) {
      assert.equal(typeof source, "string");
      assert.equal(source.includes("__name"), false);
    }
    const pollSrc = readFileSync(join(here, "poll.ts"), "utf8");
    const scrapeSrc = readFileSync(join(here, "scrape.ts"), "utf8");
    assert.equal(pollSrc.includes("page.evaluate(extract"), false);
    assert.equal(pollSrc.includes("page.evaluate(evaluate"), false);
    assert.equal(pollSrc.includes("page.$eval("), false);
    assert.equal(pollSrc.includes("frame.evaluate(extract"), false);
    assert.match(pollSrc, /frame\.evaluate\(\s*gmessagesEvaluateExpression/);
    assert.match(pollSrc, /gmessagesEvaluateExpression/);
    assert.match(pollSrc, /Accessibility\.getFullAXTree/);
    assert.equal(pollSrc.includes("Network.getCookies"), false);
    assert.equal(pollSrc.includes("Network.getAllCookies"), false);
    assert.match(scrapeSrc, /GMESSAGES_EVALUATE_SOURCES/);
    assert.doesNotMatch(
      scrapeSrc,
      /export function (evaluatePairingSnapshot|extractConversationsFromDom|extractMessagesFromDom)/,
    );
    assert.doesNotMatch(GMESSAGES_EVALUATE_SOURCES.messagesReady, /location\.pathname/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.conversations, /\[\^\/\?#&\]\+/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.conversations, /function reservedId/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.conversations, /decode\(raw\)/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.messages, /\[\^\/\?#&\]\+/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.messages, /\^new\(%26\|&\)/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.messages, /function idRank/);
    assert.match(GMESSAGES_EVALUATE_SOURCES.messages, /aria:/);
    assert.equal(MIN_VISIBLE_SCRAPE_MS, 5_000);
    assert.doesNotThrow(() => {
      void new Function(`return ${GMESSAGES_EVALUATE_SOURCES.pairingSnapshot}`);
      void new Function(`return (${GMESSAGES_EVALUATE_SOURCES.conversations})`);
      void new Function(`return (${GMESSAGES_EVALUATE_SOURCES.messages})`);
      void new Function(`return (${GMESSAGES_EVALUATE_SOURCES.messagesReady})`);
      void new Function(`return ${GMESSAGES_EVALUATE_SOURCES.listReady}`);
      void new Function(`return ${GMESSAGES_EVALUATE_SOURCES.debugCounts}`);
    });
  });

  it("does not read the Montauk profile path in tests", () => {
    assert.equal(
      defaultGmessagesProfilePath({ GMESSAGES_PROFILE_PATH: "/tmp/not-montauk-gmessages" }).includes(
        "ladri",
      ),
      false,
    );
  });
});
