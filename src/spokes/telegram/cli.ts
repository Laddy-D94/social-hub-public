import { connectTelegram, telegramOtpWallParagraph } from "./connect.ts";

/**
 * Print the OTP/2FA wall and exit 2.
 * Never waits for a code. Never calls Telegram.
 */
function main(): void {
  const result = connectTelegram({ dryRun: true });
  const body = {
    ...result,
    wall_paragraph: telegramOtpWallParagraph(),
  };
  console.log(JSON.stringify(body, null, 2));
  process.exitCode = 2;
}

main();
