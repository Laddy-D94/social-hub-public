import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createHubClient } from "../../db/client.ts";
import { assertMigrationsCurrent } from "../../db/migrate.ts";
import { ensureDatabaseUrl, readHubEnv } from "../../env.ts";
import { pollTelegram } from "./poll.ts";
import { sanitizeTelegramError } from "./session-path.ts";

/**
 * Montauk-only dialog poll. Session stays on that PC.
 * Never prints api_id, api_hash, or the session string. Never prompts OTP. Never sends.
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
    const result = await pollTelegram({
      db,
      dialogLimit: readIntFlag("--dialogs"),
      messageLimit: readIntFlag("--messages"),
    });
    if (!result.ok) {
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = 2;
      return;
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          spoke: result.spoke,
          api: result.api,
          draft_only: result.draftOnly,
          sent: result.sent,
          prompted_otp: result.promptedOtp,
          dialogs_seen: result.dialogsSeen,
          personal_dialogs: result.personalDialogs,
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

main().catch((err: unknown) => {
  console.error(sanitizeTelegramError(err));
  process.exitCode = 1;
});
