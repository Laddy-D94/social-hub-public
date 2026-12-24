import { defaultTelegramSessionPath, loginTelegram, sanitizeTelegramError } from "./login.ts";

/**
 * Montauk-only live login. Sends a phone OTP, then waits on this terminal.
 * Never prints api_id, api_hash, phone, OTP, 2FA, or the session string.
 */
async function main(): Promise<void> {
  const result = await loginTelegram({ requireTty: true });
  if (!result.ok) {
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 2;
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        spoke: "telegram",
        api: result.api,
        session_written: true,
        session_path: result.sessionPath,
        sent_code: result.sentCode,
        used_2fa: result.used2FA,
        already_authorized: result.alreadyAuthorized,
        default_session_path: defaultTelegramSessionPath(),
      },
      null,
      2,
    ),
  );
}

main().catch((err: unknown) => {
  console.error(sanitizeTelegramError(err));
  process.exitCode = 1;
});
