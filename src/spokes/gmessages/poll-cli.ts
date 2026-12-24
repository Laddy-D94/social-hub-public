import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHubClient } from "../../db/client.ts";
import { assertMigrationsCurrent } from "../../db/migrate.ts";
import { ensureDatabaseUrl, readHubEnv } from "../../env.ts";
import { pollGmessages, resolveGmessagesHeadless } from "./poll.ts";
import { sanitizeGmessagesError } from "./profile-path.ts";

/**
 * Montauk-only Messages for Web poll. Chrome profile stays on that PC.
 * Never prints cookies, SID, HSID, or localStorage. Never waits for a QR.
 * Never sends.
 */
async function main(): Promise<void> {
  ensureDatabaseUrl();
  const env = readHubEnv();
  if (env.databaseUrl.startsWith("file:")) {
    const filePath = env.databaseUrl.replace(/^file:/, "");
    if (filePath !== ":memory:") {
      await mkdir(dirname(resolve(filePath)), { recursive: true });
    }
  }

  const db = createHubClient(env);
  try {
    await assertMigrationsCurrent(db);
    const result = await pollGmessages({
      db,
      headless: resolveGmessagesHeadless(process.argv),
      conversationLimit: readIntFlag("--conversations"),
      messageLimit: readIntFlag("--messages"),
    });
    if (!result.ok) {
      console.log(JSON.stringify(publicFailure(result), null, 2));
      process.exitCode = 2;
      return;
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          spoke: result.spoke,
          api: result.api,
          target: result.target,
          draft_only: result.draftOnly,
          sent: result.sent,
          waited_for_qr: result.waitedForQr,
          conversations_seen: result.conversationsSeen,
          personal_conversations: result.personalConversations,
          messages_seen: result.messagesSeen,
          inserted: result.inserted,
          duplicate: result.duplicate,
          dropped: result.dropped,
          account_id: result.accountId,
          spoke_message_keys: result.spokeMessageKeys,
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}

function readIntFlag(name: string): number | undefined {
  const argv = process.argv;
  const idx = argv.indexOf(name);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("-")) {
    const n = Number(argv[idx + 1]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }
  const pref = argv.find((arg) => arg.startsWith(`${name}=`));
  if (!pref) return undefined;
  const n = Number(pref.slice(name.length + 1));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function publicFailure(result: Awaited<ReturnType<typeof pollGmessages>>): unknown {
  if (result.ok) return result;
  return {
    ok: false,
    spoke: result.spoke,
    api: result.api,
    target: result.target,
    dry_run: result.dryRun,
    hanging: result.hanging,
    waited_for_qr: result.waitedForQr,
    headed_browser_opened: result.headedBrowserOpened,
    playwright_launched: result.playwrightLaunched,
    chromium_launched: result.chromiumLaunched,
    invented_cookies: result.inventedCookies,
    sent: result.sent,
    wall: result.wall,
    code: result.code,
    reason: sanitizeGmessagesError(result.reason),
    profile_path: result.profilePath,
    already_wired: result.alreadyWired,
    human_must: result.humanMust,
    must_not: result.mustNot,
    elapsed_ms: result.elapsedMs,
    ...(result.debug ? { debug: result.debug } : {}),
  };
}

main().catch((err: unknown) => {
  console.error(sanitizeGmessagesError(err));
  process.exitCode = 1;
});
