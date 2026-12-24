import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createClient } from "@libsql/client";
import { applyMigrations } from "./migrate.ts";
import { formatImportReport, importSiTables } from "../../scripts/import-sqlite.ts";

describe("importSiTables", () => {
  it("round-trips si_* rows from a file db and is idempotent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "si-import-"));
    const sourceUrl = `file:${join(dir, "source.db")}`;
    const targetUrl = `file:${join(dir, "target.db")}`;
    const source = createClient({ url: sourceUrl });
    const target = createClient({ url: targetUrl });
    try {
      await applyMigrations(source);
      await applyMigrations(target);
      const now = Date.now();
      await source.execute({
        sql: `INSERT INTO si_accounts (id, spoke, external_account_key, handle, display_name, status, meta_json, created_at, updated_at)
              VALUES ('acc1', 'telegram', '100', 'laine', NULL, 'active', NULL, ?, ?)`,
        args: [now, now],
      });
      await source.execute({
        sql: `INSERT INTO si_threads (id, account_id, spoke_thread_key, title, participants_json, status, lane, last_inbound_at, last_outbound_at, unread_count, tags_json, created_at, updated_at)
              VALUES ('thr1', 'acc1', 'chat-1', 'Alex', NULL, 'open', 'social', NULL, NULL, 0, NULL, ?, ?)`,
        args: [now, now],
      });

      const preview = await importSiTables({ sourceUrl, targetUrl, dryRun: true });
      assert.equal(preview.dryRun, true);
      const previewAccounts = preview.tables.find((table) => table.table === "si_accounts");
      assert.equal(previewAccounts?.sourceRows, 1);
      assert.equal(previewAccounts?.inserted, 0);
      const before = await target.execute("SELECT COUNT(*) AS n FROM si_accounts");
      assert.equal(Number(before.rows[0]?.n), 0);

      const first = await importSiTables({ sourceUrl, targetUrl, dryRun: false });
      assert.equal(first.dryRun, false);
      assert.equal(first.tables.find((table) => table.table === "si_accounts")?.inserted, 1);
      assert.equal(first.tables.find((table) => table.table === "si_threads")?.inserted, 1);

      const second = await importSiTables({ sourceUrl, targetUrl, dryRun: false });
      assert.equal(second.tables.find((table) => table.table === "si_accounts")?.inserted, 0);
      assert.equal(second.tables.find((table) => table.table === "si_accounts")?.skipped, 1);
      assert.equal(second.tables.find((table) => table.table === "si_threads")?.inserted, 0);

      const accounts = await target.execute("SELECT id, spoke FROM si_accounts");
      assert.equal(accounts.rows.length, 1);
      assert.equal(String(accounts.rows[0]?.id), "acc1");
      const threads = await target.execute("SELECT id, account_id FROM si_threads");
      assert.equal(String(threads.rows[0]?.id), "thr1");
      assert.equal(String(threads.rows[0]?.account_id), "acc1");
    } finally {
      source.close();
      target.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("defaults to dry-run and does not print secrets", () => {
    const report = formatImportReport(
      {
        dryRun: true,
        tables: [{ table: "si_accounts", sourceRows: 2, inserted: 0, skipped: 0 }],
      },
      {
        sourceUrl: "file:/tmp/source.db",
        targetUrl: "libsql://<tailnet-ip>:18082?tls=0&authToken=super-secret-token",
      },
    );
    assert.match(report, /dry-run/);
    assert.match(report, /si_accounts/);
    assert.match(report, /source=2/);
    assert.equal(report.includes("super-secret-token"), false);
    assert.equal(report.includes("authToken"), false);
  });
});
