import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHubClient } from "../../db/client.ts";
import { assertMigrationsCurrent } from "../../db/migrate.ts";
import { ensureDatabaseUrl, readHubEnv } from "../../env.ts";
import { inboxApproveDraft } from "../../inbox/approve-draft.ts";
import { resolveGmessagesHeadless } from "./poll.ts";
import { sanitizeGmessagesError } from "./profile-path.ts";
import {
  loadDraftForSend,
  publicSendResult,
  sendGmessages,
} from "./send.ts";

/**
 * Montauk-only Messages for Web send. Chrome profile stays on that PC.
 * Never prints cookies, SID, HSID, or localStorage.
 * Requires approved_at AND send_requested_at (use --approve to set Laine approved_at).
 */
async function main(): Promise<void> {
  loadDotenvQuiet();
  ensureDatabaseUrl();

  const draftId = readFlag("--draft");
  if (!draftId) {
    console.error("usage: npm run gmessages:send -- --draft <id> [--approve] [--headed|--headless]");
    process.exitCode = 2;
    return;
  }

  const env = readHubEnv();
  const db = createHubClient(env);
  try {
    await assertMigrationsCurrent(db);
    if (process.argv.includes("--approve")) {
      await inboxApproveDraft(db, { draftId, approvedBy: "laine" });
    }
    const { draft, thread } = await loadDraftForSend(db, draftId);
    const result = await sendGmessages({
      db,
      draft,
      thread,
      headless: resolveGmessagesHeadless(process.argv),
      conversationId: readFlag("--conversation") ?? thread.spoke_thread_key,
      conversationTitle: readFlag("--title") ?? thread.title ?? undefined,
    });
    console.log(JSON.stringify(publicSendResult(result), null, 2));
    process.exitCode = result.ok ? 0 : 2;
  } finally {
    db.close();
  }
}

function readFlag(name: string): string | undefined {
  const argv = process.argv;
  const idx = argv.indexOf(name);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("-")) {
    return argv[idx + 1];
  }
  const pref = argv.find((arg) => arg.startsWith(`${name}=`));
  if (!pref) return undefined;
  return pref.slice(name.length + 1) || undefined;
}

/** Load .env into process.env without printing values (Turso / tokens stay off stdout). */
function loadDotenvQuiet(file = resolve(process.cwd(), ".env")): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || process.env[key] != null) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\""))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

main().catch((err: unknown) => {
  console.error(sanitizeGmessagesError(err));
  process.exitCode = 1;
});
