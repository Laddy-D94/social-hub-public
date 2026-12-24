import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inboxListOpen } from "../inbox/list-open.ts";
import { setupDb } from "../test/harness.ts";
import { normalizeFixtureDoc, type FixtureDoc } from "./index.ts";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "../../fixtures");

async function loadFixture(name: string): Promise<FixtureDoc> {
  return JSON.parse(await readFile(join(fixturesDir, name), "utf8")) as FixtureDoc;
}

describe("gmail + x fixture normalize", () => {
  it("upserts gmail inbound and is idempotent on spoke_message_key", async () => {
    const db = await setupDb();
    const fixture = await loadFixture("gmail-inbound.json");
    const first = await normalizeFixtureDoc(db, fixture);
    const second = await normalizeFixtureDoc(db, fixture);

    assert.equal(first[0]?.inserted, true);
    assert.equal(first[0]?.dropped, false);
    assert.equal(first[0]?.lane, "social");
    assert.equal(second[0]?.inserted, false);
    assert.equal(second[0]?.message?.id, first[0]?.message?.id);

    const messages = await db.execute("SELECT COUNT(*) AS n FROM si_messages");
    assert.equal(Number(messages.rows[0]?.n), 1);
    const inbound = await db.execute(
      "SELECT COUNT(*) AS n FROM si_actions WHERE action = 'inbound.received'",
    );
    assert.equal(Number(inbound.rows[0]?.n), 1);

    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    db.close();
  });

  it("upserts x mention fixtures idempotently", async () => {
    const db = await setupDb();
    const fixture = await loadFixture("x-mention.json");
    const first = await normalizeFixtureDoc(db, fixture);
    const second = await normalizeFixtureDoc(db, fixture);
    assert.equal(first[0]?.inserted, true);
    assert.equal(first[0]?.lane, "social");
    assert.equal(first[0]?.message?.spoke_message_key, "1960000000000000001");
    assert.equal(second[0]?.inserted, false);
    const messages = await db.execute("SELECT COUNT(*) AS n FROM si_messages");
    assert.equal(Number(messages.rows[0]?.n), 1);
    db.close();
  });

  it("upserts gmessages conversation fixtures idempotently", async () => {
    const db = await setupDb();
    const fixture = await loadFixture("gmessages-inbound.json");
    const first = await normalizeFixtureDoc(db, fixture);
    const second = await normalizeFixtureDoc(db, fixture);
    assert.equal(first[0]?.inserted, true);
    assert.equal(first[0]?.lane, "social");
    assert.equal(first[0]?.account?.spoke, "gmessages");
    assert.equal(first[0]?.message?.spoke_message_key, "rcs:conv:alex:msg-1001");
    assert.equal(second[0]?.inserted, false);
    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    db.close();
  });

  it("upserts telegram dialog fixtures idempotently", async () => {
    const db = await setupDb();
    const fixture = await loadFixture("telegram-inbound.json");
    const first = await normalizeFixtureDoc(db, fixture);
    const second = await normalizeFixtureDoc(db, fixture);
    assert.equal(first[0]?.inserted, true);
    assert.equal(first[0]?.lane, "social");
    assert.equal(first[0]?.account?.spoke, "telegram");
    assert.equal(first[0]?.message?.spoke_message_key, "200000002:41");
    assert.equal(second[0]?.inserted, false);
    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    db.close();
  });

  it("does not surface job mail as lane=social", async () => {
    const db = await setupDb();
    const social = await normalizeFixtureDoc(db, await loadFixture("gmail-inbound.json"));
    const job = await normalizeFixtureDoc(db, await loadFixture("gmail-job-mail.json"));

    assert.equal(social[0]?.lane, "social");
    assert.ok(job[0]?.dropped || job[0]?.lane === "job");
    assert.notEqual(job[0]?.lane, "social");

    const open = await inboxListOpen(db);
    assert.equal(open.length, 1);
    assert.equal(open[0]?.id, social[0]?.thread?.id);

    const jobThreads = await db.execute("SELECT lane FROM si_threads WHERE lane != 'social'");
    if (!job[0]?.dropped) {
      assert.ok(jobThreads.rows.some((row) => row.lane === "job"));
    }

    const dropOnly = await normalizeFixtureDoc(db, {
      spoke: "gmail",
      account: {
        external_account_key: "owner@example.com",
        handle: "owner@example.com",
      },
      message: {
        id: "18fdroponly000000001",
        threadId: "18fdropthread0000001",
        subject: "Delegated examining packet",
        sender: "HR <hr@usajobs.gov>",
        date: "2026-09-04T17:30:00.000Z",
        label_ids: ["INBOX"],
        plaintext_body: "vacancy announcement via delegated examining",
      },
    });
    // USAJOBS host matches lane=job first (priority 10). A keyword-only drop:
    const keywordDrop = await normalizeFixtureDoc(db, {
      spoke: "gmail",
      account: {
        external_account_key: "owner@example.com",
        handle: "owner@example.com",
      },
      message: {
        id: "18fdropkeyword0000001",
        threadId: "18fdropkeywordthread1",
        subject: "Delegated examining reminder",
        sender: "noreply@example.net",
        date: "2026-09-04T17:45:00.000Z",
        label_ids: ["INBOX"],
        plaintext_body: "This vacancy announcement uses delegated examining.",
      },
    });
    assert.equal(keywordDrop[0]?.dropped, true);
    assert.equal(keywordDrop[0]?.lane, null);
    assert.equal((await inboxListOpen(db)).length, 1);
    void dropOnly;
    db.close();
  });
});
