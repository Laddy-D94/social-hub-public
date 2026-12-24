/**
 * Montauk-only live Telegram user-session login.
 *
 * Separate from dry `connectTelegram()` / `npm run telegram:connect`,
 * which must never send a code. Live MTProto also exists in poll.ts
 * (authorized session only — poll never calls start / OTP). Not Bot API.
 *
 * Secrets stay in env + local stdin + a gitignored session file.
 * Never accept OTP/2FA via MCP, chat, or Turso. Never print api/phone/code/session.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  connectTelegram,
  readTelegramConnectEnv,
  TELEGRAM_API,
  type TelegramConnectEnv,
  type TelegramConnectResult,
} from "./connect.ts";
import {
  defaultTelegramSessionPath,
  parseTelegramApiId,
  sanitizeTelegramError,
} from "./session-path.ts";

export {
  defaultTelegramSessionPath,
  parseTelegramApiId,
  sanitizeTelegramError,
} from "./session-path.ts";
export { MONTAUK_TELEGRAM_SESSION_PATH } from "./session-path.ts";

export const PHONE_CODE_PROMPT =
  "Phone code (this terminal only — never paste into chat): ";
export const TWO_FA_PROMPT =
  "2FA cloud password (this terminal only — never paste into chat): ";

export type TelegramLoginIO = {
  readLine: (prompt: string) => Promise<string>;
  writeLine: (message: string) => void;
};

export type TelegramStartAuth = {
  phoneNumber: string | (() => Promise<string>);
  phoneCode: () => Promise<string>;
  password: () => Promise<string>;
  onError?: (err: Error) => void;
};

export type TelegramUserClient = {
  start: (auth: TelegramStartAuth) => Promise<void>;
  connect?: () => Promise<boolean | void>;
  checkAuthorization?: () => Promise<boolean>;
  disconnect?: () => Promise<void>;
  session?: { save: () => string };
};

export type TelegramLoginInput = {
  env?: TelegramConnectEnv;
  sessionPath?: string;
  io?: TelegramLoginIO;
  createClient?: (opts: {
    apiId: number;
    apiHash: string;
    sessionPath: string;
  }) => Promise<TelegramUserClient>;
  /** CLI defaults true so agents without a TTY cannot sit for a code. */
  requireTty?: boolean;
  isTty?: boolean;
};

export type TelegramLoginSuccess = {
  ok: true;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  sessionPath: string;
  sentCode: boolean;
  used2FA: boolean;
  alreadyAuthorized: boolean;
};

export type TelegramLoginFailure = TelegramConnectResult | {
  ok: false;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  dryRun: true;
  hanging: false;
  waitedForCode: false;
  sentCode: false;
  liveClientOpened: false;
  wall: "missing_phone" | "not_tty";
  code: "TELEGRAM_MISSING_PHONE" | "TELEGRAM_LOGIN_NEEDS_TTY";
  reason: string;
  alreadyWired: string[];
  humanMust: string[];
  mustNot: string[];
  elapsedMs: number;
};

export type TelegramLoginResult = TelegramLoginSuccess | TelegramLoginFailure;

export function createStdinIo(): TelegramLoginIO {
  return {
    async readLine(prompt: string): Promise<string> {
      const rl = createInterface({ input, output });
      try {
        const value = await rl.question(prompt);
        return value.trim();
      } finally {
        rl.close();
      }
    },
    writeLine(message: string): void {
      console.log(message);
    },
  };
}

export async function loginTelegram(
  input: TelegramLoginInput = {},
): Promise<TelegramLoginResult> {
  const started = Date.now();
  const env = input.env ?? readTelegramConnectEnv();
  const preflight = connectTelegram({ dryRun: true, env });

  if (preflight.wall === "bot_api_rejected" || preflight.wall === "missing_api") {
    return { ...preflight, elapsedMs: Date.now() - started };
  }

  const apiId = parseTelegramApiId(env.apiId);
  const apiHash = env.apiHash;
  if (apiId == null || !apiHash) {
    return {
      ...connectTelegram({ dryRun: true, env: { ...env, apiId: undefined, apiHash: undefined } }),
      elapsedMs: Date.now() - started,
    };
  }

  if (!env.phone) {
    return fail({
      wall: "missing_phone",
      code: "TELEGRAM_MISSING_PHONE",
      reason:
        "TELEGRAM_PHONE is unset. Set it on Montauk only. Live login does not invent a number and did not send a code.",
      alreadyWired: preflight.alreadyWired,
      humanMust: preflight.humanMust,
      mustNot: preflight.mustNot,
      elapsedMs: Date.now() - started,
    });
  }

  const requireTty = input.requireTty !== false;
  const isTty = input.isTty ?? Boolean(process.stdin.isTTY);
  if (requireTty && !isTty) {
    return fail({
      wall: "not_tty",
      code: "TELEGRAM_LOGIN_NEEDS_TTY",
      reason:
        "npm run telegram:login must run on Montauk in a real terminal so you can type the phone code here. Not MCP, not chat, not a pipe.",
      alreadyWired: preflight.alreadyWired,
      humanMust: preflight.humanMust,
      mustNot: preflight.mustNot,
      elapsedMs: Date.now() - started,
    });
  }

  const sessionPath = input.sessionPath ?? defaultTelegramSessionPath();
  const io = input.io ?? createStdinIo();
  const createClient = input.createClient ?? createMtprotoClient;
  const phone = env.phone;

  let client: TelegramUserClient | undefined;
  let sentCode = false;
  let used2FA = false;
  try {
    client = await createClient({ apiId, apiHash, sessionPath });

    if (client.connect && client.checkAuthorization) {
      await client.connect();
      if (await client.checkAuthorization()) {
        await writeSessionFile(sessionPath, client);
        return {
          ok: true,
          spoke: "telegram",
          api: TELEGRAM_API,
          sessionPath,
          sentCode: false,
          used2FA: false,
          alreadyAuthorized: true,
        };
      }
    }

    io.writeLine(
      "Sending a Telegram login code to the phone in TELEGRAM_PHONE (number not printed). Type the code in this terminal only.",
    );
    sentCode = true;
    await client.start({
      phoneNumber: async () => phone,
      phoneCode: async () => io.readLine(PHONE_CODE_PROMPT),
      password: async () => {
        used2FA = true;
        return io.readLine(TWO_FA_PROMPT);
      },
      onError: (err) => {
        io.writeLine(sanitizeTelegramError(err));
      },
    });
    await writeSessionFile(sessionPath, client);
    return {
      ok: true,
      spoke: "telegram",
      api: TELEGRAM_API,
      sessionPath,
      sentCode,
      used2FA,
      alreadyAuthorized: false,
    };
  } catch (err) {
    throw new Error(sanitizeTelegramError(err));
  } finally {
    try {
      await client?.disconnect?.();
    } catch {
      // ignore disconnect failures after login
    }
  }
}

export async function createMtprotoClient(opts: {
  apiId: number;
  apiHash: string;
  sessionPath: string;
}): Promise<TelegramUserClient> {
  const { TelegramClient } = await import("teleproto");
  const sessions = await import("teleproto/sessions/index.js");
  const existing = readExistingSession(opts.sessionPath);
  const client = new TelegramClient(
    new sessions.StringSession(existing),
    opts.apiId,
    opts.apiHash,
    { connectionRetries: 5 },
  );
  return {
    start: (auth) =>
      client.start({
        phoneNumber: auth.phoneNumber,
        phoneCode: auth.phoneCode,
        password: auth.password,
        onError: auth.onError ?? ((err: Error) => {
          console.error(sanitizeTelegramError(err));
        }),
      }),
    connect: () => client.connect(),
    checkAuthorization: () => client.checkAuthorization(),
    disconnect: () => client.disconnect(),
    session: {
      save: () => String(client.session.save()),
    },
  };
}

function readExistingSession(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  } catch {
    return "";
  }
}

async function writeSessionFile(path: string, client: TelegramUserClient): Promise<void> {
  const saved = client.session?.save() ?? "";
  if (!saved) {
    throw new Error("MTProto client returned an empty session — not writing a file");
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, saved, { encoding: "utf8", mode: 0o600 });
}

function fail(
  fields: Pick<
    Extract<TelegramLoginFailure, { wall: "missing_phone" | "not_tty" }>,
    "wall" | "code" | "reason" | "alreadyWired" | "humanMust" | "mustNot" | "elapsedMs"
  >,
): TelegramLoginFailure {
  return {
    ok: false,
    spoke: "telegram",
    api: TELEGRAM_API,
    dryRun: true,
    hanging: false,
    waitedForCode: false,
    sentCode: false,
    liveClientOpened: false,
    ...fields,
  };
}
