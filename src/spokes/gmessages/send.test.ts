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
import { conversationPathIsOpen } from "./browser.ts";
import {
  COMPOSER_SETTLE_MS,
  GMESSAGES_COMPOSER_NOT_FOUND,
  GMESSAGES_SEND_NEEDS_MONTAUK,
  GMESSAGES_SEND_NO_ACK,
  OUTBOUND_ACK_TIMEOUT_MS,
  publicSendResult,
  sendGmessages,
  shouldForceListClick,
} from "./send.ts";
import type { GmessagesSendSession } from "./send.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

function forbiddenSession(): Promise<GmessagesSendSession> {
  throw new Error("live Playwright session must not be created");
}

function mockSendSession(overrides: Partial<GmessagesSendSession> = {}): GmessagesSendSession {
  return {
    gotoStart: async () => {},
    detectState: async () => "paired",
    openConversation: async (target) => ({
      id: target.id || "convAlex01",
      title: target.title || "Alex",
      composerReady: true,
    }),
    typeComposer: async () => ({ typed: true, hasDraft: true }),
    pressSend: async () => ({
      send_path: "button",
      send_button_found: true,
      send_clicked: true,
    }),
    confirmOutbound: async () => ({ appeared: true, ack: "dom_outbound" }),
    close: async () => {},
    ...overrides,
  };
}

async function seedGmessagesDraft(db: Awaited<ReturnType<typeof setupDb>>) {
  const results = await normalizeFixtureDoc(db, await loadFixture("gmessages-inbound.json"));
  const thread = results[0]?.thread;
  if (!thread) throw new Error("failed to seed gmessages thread");
  const { inboxUpsertDraft } = await import("../../inbox/upsert-draft.ts");
  const draft = await inboxUpsertDraft(db, {
    threadId: thread.id,
    bodyText:
      "Love you too — glad y’all made it. Have fun, be safe, and don’t let Blackhawk empty your wallet in one sitting 😂",
  });
  return { thread, draft };
}

describe("gmessages send gates", () => {
  it("refuses without approved_at", async () => {
    const db = await setupDb();
    const { draft } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const requested = asDraft(
      (await db.execute({ sql: "SELECT * FROM si_drafts WHERE id = ?", args: [draft.id] })).rows[0]!,
    );
    let created = 0;
    const result = await sendGmessages({
      db,
      draft: requested,
      profileExists: () => true,
      createSession: async () => {
        created += 1;
        return forbiddenSession();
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
    const { draft } = await seedGmessagesDraft(db);
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      profileExists: () => true,
      createSession: async () => {
        created += 1;
        return forbiddenSession();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.refused, true);
    assert.match(result.reason, /send_requested_at IS NULL/);
    assert.equal(created, 0);
    db.close();
  });

  it("returns GMESSAGES_SEND_NEEDS_MONTAUK on Vercel without launching Chrome", async () => {
    const db = await setupDb();
    const { draft } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      isVercel: true,
      profileExists: () => true,
      createSession: async () => {
        created += 1;
        return forbiddenSession();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, GMESSAGES_SEND_NEEDS_MONTAUK);
    assert.equal(result.wall, "needs_montauk");
    assert.equal(result.playwrightLaunched, false);
    assert.equal(created, 0);
    db.close();
  });

  it("returns GMESSAGES_SEND_NEEDS_MONTAUK when profile is missing", async () => {
    const db = await setupDb();
    const { draft } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let created = 0;
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      profileExists: () => false,
      createSession: async () => {
        created += 1;
        return forbiddenSession();
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, GMESSAGES_SEND_NEEDS_MONTAUK);
    assert.equal(result.playwrightLaunched, false);
    assert.equal(created, 0);
    db.close();
  });
});

describe("gmessages send mocked session", () => {
  it("approved + send_requested path records success and marks draft sent", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id, approvedBy: "laine" });
    let typed = "";
    let openedId = "";
    let closed = 0;
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      thread,
      conversationId: "convAlex01",
      conversationTitle: "Alex",
      profileExists: () => true,
      createSession: async () =>
        mockSendSession({
          openConversation: async (target) => {
            openedId = target.id || "";
            return { id: "convAlex01", title: "Alex", composerReady: true };
          },
          typeComposer: async (body) => {
            typed = body;
            return { typed: true };
          },
          close: async () => {
            closed += 1;
          },
        }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.sent, true);
    assert.equal(result.conversationId, "convAlex01");
    assert.equal(result.ack, "dom_outbound");
    assert.equal(openedId, "convAlex01");
    assert.match(typed, /Love you too/);
    assert.equal(closed, 1);
    assert.equal(result.inventedCookies, false);

    const stored = asDraft(
      (await db.execute({ sql: "SELECT * FROM si_drafts WHERE id = ?", args: [draft.id] })).rows[0]!,
    );
    assert.equal(stored.status, "sent");
    assert.ok(stored.spoke_send_result_json);
    const payload = JSON.parse(stored.spoke_send_result_json) as {
      ok: boolean;
      sent: boolean;
      conversation_id: string;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.sent, true);
    assert.equal(payload.conversation_id, "convAlex01");
    assert.equal(JSON.stringify(payload).includes("SID="), false);
    assert.equal(JSON.stringify(publicSendResult(result)).includes("SID="), false);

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

  it("spokeSend approved gmessages path with mocked session succeeds", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    const result = await spokeSend(approved.draft, {
      spoke: "gmessages",
      db,
      gmessages: {
        thread,
        profileExists: () => true,
        createSession: async () => mockSendSession(),
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    db.close();
  });

  it("returns GMESSAGES_COMPOSER_NOT_FOUND with sanitized debug when compose box never appears", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    let typed = 0;
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      thread,
      conversationId: "convAlex01",
      profileExists: () => true,
      createSession: async () =>
        mockSendSession({
          openConversation: async () => ({
            id: "convAlex01",
            title: "Alex",
            composerReady: false,
          }),
          typeComposer: async () => {
            typed += 1;
            return { typed: false };
          },
          debugSnapshot: async () => ({
            path: "/web/conversations/convAlex01",
            conversation_id: "convAlex01",
            composer: 0,
            text_message_parts: 2,
            said_aria: 2,
            shadow_walked: true,
            open_shadow_roots: 3,
            closed_shadow_hint: false,
          }),
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, GMESSAGES_COMPOSER_NOT_FOUND);
    assert.equal(result.wall, "composer_not_found");
    assert.equal(typed, 0);
    assert.equal(result.debug?.path, "/web/conversations/convAlex01");
    assert.equal(result.debug?.composer, 0);
    const publicJson = JSON.stringify(publicSendResult(result));
    assert.equal(publicJson.includes("SID="), false);
    assert.match(publicJson, /composer_not_found|GMESSAGES_COMPOSER_NOT_FOUND/);
    db.close();
  });

  it("returns GMESSAGES_SEND_NO_ACK with send-path debug when outbound bubble never appears", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      thread,
      conversationId: "convAlex01",
      profileExists: () => true,
      createSession: async () =>
        mockSendSession({
          typeComposer: async () => ({ typed: true, hasDraft: true, valueLen: 80 }),
          pressSend: async () => ({
            send_path: "enter",
            send_button_found: false,
            send_clicked: false,
            send_enabled: 0,
            send_disabled: 0,
            send_in_compose: false,
            send_aria: "",
          }),
          confirmOutbound: async () => ({ appeared: false, composer_cleared: false }),
          debugSnapshot: async () => ({
            path: "/web/conversations/convAlex01",
            conversation_id: "convAlex01",
            composer: 1,
            text_message_parts: 3,
            shadow_walked: true,
          }),
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.sent, false);
    assert.equal(result.code, GMESSAGES_SEND_NO_ACK);
    assert.equal(result.debug?.send_path, "enter");
    assert.equal(result.debug?.send_button_found, false);
    assert.equal(result.debug?.send_clicked, false);
    assert.equal(result.debug?.composer_has_draft, true);
    assert.equal(result.debug?.composer_cleared, false);
    assert.equal(result.debug?.send_in_compose, false);
    const publicJson = JSON.stringify(publicSendResult(result));
    assert.equal(publicJson.includes("SID="), false);
    assert.match(publicJson, /GMESSAGES_SEND_NO_ACK/);
    assert.match(publicJson, /"send_path":"enter"/);
    assert.match(publicJson, /composer_cleared/);
    const stored = asDraft(
      (await db.execute({ sql: "SELECT * FROM si_drafts WHERE id = ?", args: [draft.id] })).rows[0]!,
    );
    assert.equal(stored.status, "failed");
    db.close();
  });

  it("forces list click when path already has conversation id but composer is absent", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      thread,
      conversationId: "convAlex01",
      conversationTitle: "Alex",
      profileExists: () => true,
      createSession: async () =>
        mockSendSession({
          openConversation: async () => ({
            id: "convAlex01",
            title: "Alex",
            composerReady: false,
            listClickFired: true,
            listClickMethod: "a11y_listitem",
            path: "/web/conversations/convAlex01",
            pathHasConversationId: true,
            paneReady: false,
            fallbackListNav: true,
          }),
          debugSnapshot: async () => ({
            path: "/web/conversations/convAlex01",
            conversation_id: "convAlex01",
            conversation_links: 2,
            list_items: 0,
            composer: 0,
            text_message_parts: 0,
            compose_hosts: 0,
            shadow_walked: false,
            open_shadow_roots: 0,
            closed_shadow_hint: true,
            list_click_fired: true,
            list_click_method: "a11y_listitem",
            path_has_conversation_id: true,
            pane_ready: false,
            fallback_list_nav: true,
          }),
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, GMESSAGES_COMPOSER_NOT_FOUND);
    assert.equal(result.debug?.path, "/web/conversations/convAlex01");
    assert.equal(result.debug?.list_click_fired, true);
    assert.equal(result.debug?.list_click_method, "a11y_listitem");
    assert.equal(result.debug?.path_has_conversation_id, true);
    assert.equal(result.debug?.pane_ready, false);
    assert.equal(result.debug?.fallback_list_nav, true);
    assert.match(String(result.reason), /Path matching/);
    assert.match(String(result.reason), /force-clicks/);
    assert.notEqual(String(result.debug?.list_click_method), "goto");
    const publicJson = JSON.stringify(publicSendResult(result));
    assert.equal(publicJson.includes("SID="), false);
    db.close();
  });

  it("surfaces list_click_fired and final list path when the personal thread never opens", async () => {
    const db = await setupDb();
    const { draft, thread } = await seedGmessagesDraft(db);
    await inboxRequestSend(db, { draftId: draft.id });
    const approved = await inboxApproveDraft(db, { draftId: draft.id });
    const result = await sendGmessages({
      db,
      draft: approved.draft,
      thread,
      conversationId: "convAlex01",
      conversationTitle: "Alex",
      profileExists: () => true,
      createSession: async () =>
        mockSendSession({
          openConversation: async () => ({
            id: "convAlex01",
            title: "Alex",
            composerReady: false,
            listClickFired: true,
            listClickMethod: "a11y_listitem",
            path: "/web/conversations",
          }),
          debugSnapshot: async () => ({
            path: "/web/conversations",
            conversation_id: "convAlex01",
            conversation_links: 27,
            list_items: 25,
            composer: 0,
            text_message_parts: 0,
            compose_hosts: 0,
            shadow_walked: false,
            open_shadow_roots: 0,
            closed_shadow_hint: true,
            list_click_fired: true,
            list_click_method: "a11y_listitem",
          }),
        }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, GMESSAGES_COMPOSER_NOT_FOUND);
    assert.equal(result.debug?.path, "/web/conversations");
    assert.equal(result.debug?.list_click_fired, true);
    assert.equal(result.debug?.list_click_method, "a11y_listitem");
    const publicJson = JSON.stringify(publicSendResult(result));
    assert.equal(publicJson.includes("SID="), false);
    assert.match(publicJson, /list_click_fired/);
    db.close();
  });
});

describe("gmessages send list-click gate", () => {
  it("does not skip list click just because the path already has the conversation id", () => {
    assert.equal(shouldForceListClick({ pathHasConversationId: true, paneReady: false }), true);
    assert.equal(shouldForceListClick({ pathHasConversationId: false, paneReady: false }), true);
    assert.equal(shouldForceListClick({ pathHasConversationId: true, paneReady: true }), false);
    assert.equal(shouldForceListClick({ pathHasConversationId: false, paneReady: true }), false);
  });
});

describe("gmessages send isolation", () => {
  it("send sources never read cookies / SID / localStorage", () => {
    const sendSrc = readFileSync(join(here, "send.ts"), "utf8");
    const cliSrc = readFileSync(join(here, "send-cli.ts"), "utf8");
    const browserSrc = readFileSync(join(here, "browser.ts"), "utf8");
    for (const src of [sendSrc, cliSrc, browserSrc]) {
      assert.equal(src.includes("localStorage.getItem"), false);
      assert.equal(src.includes("document.cookie"), false);
      assert.equal(src.includes("context.cookies(") || src.includes("page.context().cookies"), false);
      assert.equal(src.includes("Network.getCookies"), false);
      assert.equal(src.includes("Network.getAllCookies"), false);
    }
    assert.match(sendSrc, /user-data-dir|launchGmessagesPersistentContext/);
    assert.match(sendSrc, /messagesReady/);
    assert.match(sendSrc, /mws-message-compose/);
    assert.match(sendSrc, /GMESSAGES_COMPOSER_NOT_FOUND/);
    assert.match(sendSrc, /GMESSAGES_SEND_NO_ACK/);
    assert.match(sendSrc, /mws-send-button|paper-plane/);
    assert.match(sendSrc, /sameHost|composeHostOf/);
    assert.match(sendSrc, /composer_cleared/);
    assert.match(sendSrc, /You said/);
    assert.match(sendSrc, /insertFromPaste/);
    assert.match(sendSrc, /discoverGmessagesConversations/);
    assert.match(sendSrc, /list_click_fired/);
    assert.match(sendSrc, /shouldForceListClick/);
    assert.match(sendSrc, /conversationPaneReady/);
    assert.match(sendSrc, /path_has_conversation_id/);
    assert.match(sendSrc, /conversationPathIsOpen/);
    assert.equal(sendSrc.includes('keyboard.press("Escape")') || sendSrc.includes("press('Escape')"), false);
    assert.match(browserSrc, /DOM\.getDocument/);
    assert.match(browserSrc, /getByRole\("listitem"/);
    assert.equal(conversationPathIsOpen("/web/conversations", "convAlex01"), false);
    assert.equal(conversationPathIsOpen("/web/conversations/convAlex01", "convAlex01"), true);
    assert.equal(COMPOSER_SETTLE_MS, 45_000);
    assert.equal(OUTBOUND_ACK_TIMEOUT_MS, 45_000);
    assert.equal(/\[role=['"]textbox['"]\]/.test(sendSrc), false);
    assert.match(cliSrc, /--draft/);
    const gi = readFileSync(join(repoRoot, ".gitignore"), "utf8");
    assert.match(gi, /^\.social-hub\/$/m);
  });

  it("public send result redacts SID / cookies", () => {
    const dumped = publicSendResult({
      ok: false,
      refused: true,
      sent: false,
      spoke: "gmessages",
      api: "playwright_dom",
      target: "https://messages.google.com/web",
      inventedCookies: false,
      playwrightLaunched: false,
      code: "GMESSAGES_SEND_FAILED",
      reason: "launch failed SID=secrettoken HSID=other Cookie: SID=x",
    });
    const text = JSON.stringify(dumped);
    assert.equal(text.includes("secrettoken"), false);
    assert.equal(text.includes("SID=x"), false);
    assert.match(String(dumped.reason), /redacted/i);
  });
});
