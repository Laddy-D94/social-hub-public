import { connectGmessages, gmessagesPairingWallParagraph } from "./connect.ts";

/**
 * Print the pairing wall and exit 2.
 * Never waits for a QR. Never opens Chrome.
 */
function main(): void {
  const result = connectGmessages({ dryRun: true });
  const body = {
    ...result,
    wall_paragraph: gmessagesPairingWallParagraph(),
  };
  console.log(JSON.stringify(body, null, 2));
  process.exitCode = 2;
}

main();
