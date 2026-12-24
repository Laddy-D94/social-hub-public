import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inboxListOpen } from "../../inbox/list-open.ts";
import { normalizeFixtureDoc } from "../../normalize/index.ts";
import { applyMigrations } from "../../db/migrate.ts";
import { createMemoryClient } from "../../db/client.ts";
import { seedPendingDraft, setupDb } from "../../test/harness.ts";
import { getSpoke, isRegisteredSpoke, listSpokes, registeredSpokes } from "../registry.ts";
import { spokeSend } from "../send.ts";
import { mapGmessagesFixture } from "./adapter.ts";
import {
  connectGmessages,
  connectGmessagesMocked,
  gmessagesPairingWallParagraph,
} from "./connect.ts";
import { defaultGmessagesProfilePath, MONTAUK_GMESSAGES_PROFILE_PATH } from "./profile-path.ts";
import type { GmessagesFixture } from "./types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

const GMESSAGES_FIXTURE: GmessagesFixture = {
  spoke: "gmessages",
  account: {
    external_account_key: "+15555550100",
    handle: "+15555550100",
    display_name: "Laine",
  },
  conversation: {
    id: "rcs:conv:alex",
    title: "Alex",
    messages: [
      {
        id: "msg-1001",
        conversationId: "rcs:conv:alex",
        timestamp: "2026-09-09T16:20:00.000Z",
        incoming: true,
        text: "On my way",
        sender: {
          phone: "+15555550199",
          name: "Alex",
        },
      },
    ],
  },
};

describe("gmessages spoke registration", () => {
  it("registers gmessages as an inbox Playwright/DOM spoke (not parked)", () => {
    const ids = listSpokes().map((spoke) => spoke.id);
    assert.deepEqual(ids, ["gmail", "x", "telegram", "gmessages", "android_notif"]);

    assert.equal(isRegisteredSpoke("gmessages"), true);
    assert.equal(isRegisteredSpoke("gmail"), true);
    assert.equal(isRegisteredSpoke("x"), true);
    assert.equal(isRegisteredSpoke("telegram"), true);
    assert.equal(isRegisteredSpoke("android_notif"), false);

    const gmessages = getSpoke("gmessages");
    assert.equal(gmessages.kind, "inbox");
    assert.equal(gmessages.api, "playwright_dom");
    assert.equal(gmessages.phase, "connect_wall");
    assert.equal(gmessages.draftOnly, true);
    assert.equal(gmessages.implemented, true);
    assert.ok(registeredSpokes().some((spoke) => spoke.id === "gmessages"));

    const parked = getSpoke("android_notif");
    assert.equal(parked.phase, "parked");
    assert.equal(parked.implemented, false);
  });
});

describe("gmessages schema CHECK", () => {
  it("accepts spoke=gmessages on accounts and cursors after migrations", async () => {
    const db = await createMemoryClient();
    const applied = await applyMigrations(db);
    assert.ok(applied.includes("0001_social_inbox.sql"));

    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
            VALUES ('gm-acc', 'gmessages', '+15555550100', '+15555550100', 'Laine', 'needs_reauth', NULL, ?, ?)`,
      args: [now, now],
    });
    await db.execute({
      sql: `INSERT INTO si_spoke_cursors (id, account_id, spoke, cursor_key, cursor_value, updated_at)
            VALUES ('gm-cur', 'gm-acc', 'gmessages', 'conversations', NULL, ?)`,
      args: [now],
    });

    const accounts = await db.execute("SELECT spoke, status FROM si_accounts WHERE id = 'gm-acc'");
    assert.equal(accounts.rows[0]?.spoke, "gmessages");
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

describe("gmessages fixture normalize", () => {
  it("maps Messages conversation JSON and upserts idempotently", async () => {
    const mapped = mapGmessagesFixture(GMESSAGES_FIXTURE);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.spoke, "gmessages");
    assert.equal(mapped[0]?.spokeThreadKey, "rcs:conv:alex");
    assert.equal(mapped[0]?.spokeMessageKey, "rcs:conv:alex:msg-1001");
    assert.equal(mapped[0]?.direction, "in");
    assert.equal(mapped[0]?.senderHandle, "+15555550199");

    const db = await setupDb();
    const first = await normalizeFixtureDoc(db, GMESSAGES_FIXTURE);
    const second = await normalizeFixtureDoc(db, GMESSAGES_FIXTURE);
    assert.equal(first[0]?.inserted, true);
    assert.equal(first[0]?.lane, "social");
    assert.equal(first[0]?.account?.spoke, "gmessages");
    assert.equal(second[0]?.inserted, false);
    assert.equal(second[0]?.message?.id, first[0]?.message?.id);

    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.id, first[0]?.thread?.id);
    db.close();
  });

  it("maps a raw Playwright-shaped message (conversation_id / message_id / isIncoming)", () => {
    const [item] = mapGmessagesFixture({
      spoke: "gmessages",
      account: { external_account_key: "+15555550100", handle: "+15555550100" },
      message: {
        message_id: "77",
        conversation_id: "sms:alex",
        created_at: 1757000000,
        body: "playwright shape",
        isIncoming: true,
        sender_phone: "+15555550199",
      },
    });
    assert.equal(item?.spokeThreadKey, "sms:alex");
    assert.equal(item?.spokeMessageKey, "sms:alex:77");
    assert.equal(item?.bodyText, "playwright shape");
    assert.equal(item?.direction, "in");
    assert.equal(item?.senderHandle, "+15555550199");
  });
});

describe("gmessages dry / mocked connect — pairing wall", () => {
  it("fails cleanly at missing_profile without hanging or opening Chrome", () => {
    const started = Date.now();
    const result = connectGmessages({
      dryRun: true,
      env: {},
      resolveProfilePath: () => "C:\\Users\\<user>\\.social-hub\\gmessages-chrome",
      profileExists: () => false,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 100, `dry connect hung (${elapsed}ms)`);
    assert.equal(result.ok, false);
    assert.equal(result.hanging, false);
    assert.equal(result.waitedForQr, false);
    assert.equal(result.headedBrowserOpened, false);
    assert.equal(result.playwrightLaunched, false);
    assert.equal(result.chromiumLaunched, false);
    assert.equal(result.inventedCookies, false);
    assert.equal(result.wall, "missing_profile");
    assert.equal(result.code, "GMESSAGES_MISSING_PROFILE");
    assert.equal(result.api, "playwright_dom");
    assert.equal(result.target, "https://messages.google.com");
    assert.ok(result.elapsedMs < 100);
    assert.match(result.reason, /profile|QR|pairing/i);
    assert.ok(result.mustNot.some((line) => /invent/i.test(line)));
  });

  it("mocked connect with an existing profile path stops at needs_pairing instead of hanging", () => {
    const result = connectGmessagesMocked({
      dryRun: true,
      env: { profilePath: "C:\\Users\\<user>\\.social-hub\\gmessages-chrome" },
      profileExists: () => true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.wall, "needs_pairing");
    assert.equal(result.code, "GMESSAGES_PAIRING_WALL");
    assert.equal(result.hanging, false);
    assert.equal(result.waitedForQr, false);
    assert.equal(result.headedBrowserOpened, false);
    assert.equal(result.playwrightLaunched, false);
    assert.equal(result.chromiumLaunched, false);
    assert.match(result.reason, /QR|pairing|Chromium/i);
    assert.ok(result.humanMust.some((line) => /Montauk/i.test(line)));
    assert.ok(result.mustNot.some((line) => /cookie/i.test(line)));
    assert.match(gmessagesPairingWallParagraph(), /Montauk/);
    assert.match(gmessagesPairingWallParagraph(), /messages\.google\.com/);
  });

  it("rejects presented cookies instead of inventing or loading a session", () => {
    const result = connectGmessagesMocked({
      env: {
        profilePath: "C:\\Users\\<user>\\.social-hub\\gmessages-chrome",
        cookies: "SID=test-not-a-real-cookie",
      },
      profileExists: () => true,
    });
    assert.equal(result.wall, "cookies_rejected");
    assert.equal(result.code, "GMESSAGES_COOKIES_REJECTED");
    assert.equal(result.inventedCookies, false);
    assert.equal(result.headedBrowserOpened, false);
    assert.match(result.reason, /[Cc]ookie/);
  });

  it("live=true still does not open Chrome or wait for a QR", () => {
    const result = connectGmessages({
      live: true,
      env: { profilePath: "C:\\Users\\<user>\\.social-hub\\gmessages-chrome" },
      profileExists: () => true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.waitedForQr, false);
    assert.equal(result.headedBrowserOpened, false);
    assert.equal(result.playwrightLaunched, false);
    assert.equal(result.chromiumLaunched, false);
    assert.equal(result.hanging, false);
    assert.ok(result.wall === "needs_pairing" || result.wall === "missing_profile");
  });
});

describe("gmessages connect isolation + profile path", () => {
  it("dry connect and connect CLI sources never import playwright or launch chromium", () => {
    const connectSrc = readFileSync(join(here, "connect.ts"), "utf8");
    const cliSrc = readFileSync(join(here, "cli.ts"), "utf8");
    const adapterSrc = readFileSync(join(here, "adapter.ts"), "utf8");
    for (const [name, src] of [
      ["connect.ts", connectSrc],
      ["cli.ts", cliSrc],
      ["adapter.ts", adapterSrc],
    ] as const) {
      assert.equal(
        /from\s+["']playwright/.test(src) || /require\(["']playwright/.test(src),
        false,
        `${name} must not import playwright`,
      );
      assert.equal(
        /from\s+["']puppeteer/.test(src) || /require\(["']puppeteer/.test(src),
        false,
        `${name} must not import puppeteer`,
      );
      assert.equal(src.includes("chromium.launch"), false, `${name} must not launch chromium`);
    }
  });

  it("default profile path is under .social-hub and gitignore covers it", () => {
    const homePath = defaultGmessagesProfilePath({
      USERPROFILE: "C:\\Users\\user",
      HOME: undefined,
    });
    assert.equal(homePath.replace(/\\/g, "/"), "C:/Users/user/.social-hub/gmessages-chrome");
    const nixPath = defaultGmessagesProfilePath({ HOME: "/home/user", USERPROFILE: undefined });
    assert.equal(nixPath, "/home/user/.social-hub/gmessages-chrome");
    const repoPath = defaultGmessagesProfilePath({
      GMESSAGES_PROFILE_PATH: "/workspace/data/gmessages-chrome",
    });
    assert.equal(repoPath, "/workspace/data/gmessages-chrome");
    const montauk = defaultGmessagesProfilePath({ USERPROFILE: undefined, HOME: undefined });
    assert.equal(montauk, MONTAUK_GMESSAGES_PROFILE_PATH);

    const gi = readFileSync(join(repoRoot, ".gitignore"), "utf8");
    assert.match(gi, /^\.social-hub\/$/m);
    assert.match(gi, /^data\/$/m);
  });
});

describe("gmessages outbound", () => {
  it("refuses send until send_requested_at; then walls off Montauk", async () => {
    const db = await setupDb();
    const { draft } = await seedPendingDraft(db);
    const missingRequest = await spokeSend(
      { ...draft, approved_at: Date.now(), approved_by: "laine", status: "approved" },
      { spoke: "gmessages" },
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
      { spoke: "gmessages" },
    );
    assert.equal(wall.ok, false);
    assert.equal(wall.refused, true);
    assert.match(wall.reason, /GMESSAGES_SEND_NEEDS_MONTAUK/);
    db.close();
  });
});
