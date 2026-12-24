/**
 * Telegram user-session connect — stops at the OTP/2FA wall.
 *
 * This is an inbox spoke (personal DMs / dialogs), same role as Gmail/X.
 * Bot API cannot read those, so it is rejected here.
 *
 * Never: send a login code, prompt stdin, invent api_id/hash/session/OTP,
 * open a GramJS/Telethon client, or wait for a human.
 */

export const TELEGRAM_API = "mtproto_user_session" as const;

export type TelegramConnectEnv = {
  apiId?: string;
  apiHash?: string;
  phone?: string;
  sessionString?: string;
  sessionPath?: string;
  botToken?: string;
};

export type TelegramConnectInput = {
  /** Default true. Live Telegram RPC is not implemented in this slice. */
  dryRun?: boolean;
  /**
   * Even if true, this slice does not send a code or open a client.
   * Present so callers cannot accidentally hang on a "live" flag.
   */
  live?: boolean;
  env?: TelegramConnectEnv;
};

export type TelegramWallKind = "missing_api" | "otp" | "2fa" | "bot_api_rejected";

export type TelegramConnectResult = {
  ok: false;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  dryRun: true;
  hanging: false;
  waitedForCode: false;
  sentCode: false;
  liveClientOpened: false;
  wall: TelegramWallKind;
  code: "TELEGRAM_OTP_WALL" | "TELEGRAM_MISSING_API" | "TELEGRAM_BOT_API_REJECTED";
  reason: string;
  alreadyWired: string[];
  humanMust: string[];
  mustNot: string[];
  elapsedMs: number;
};

const ALREADY_WIRED = [
  "telegram is registered on the social-hub wheel as an inbox spoke (mtproto_user_session, not Bot API)",
  "si_accounts / si_spoke_cursors / si_inbox_rules CHECK already include spoke='telegram'",
  "Telethon/Pyrogram dialog+message JSON maps to CanonicalInbound and upserts like Gmail/X fixtures",
  "normalize:fixture accepts fixtures/telegram-inbound.json (idempotent on chat_id:message_id)",
  "outbound send is Montauk-only after approved_at AND send_requested_at — npm run telegram:send; Vercel returns TELEGRAM_SEND_NEEDS_MONTAUK",
  "dry connect returns this wall immediately; it does not hang or read stdin",
];

const HUMAN_MUST = [
  "On Montauk only (never the shared agent box): create a Telegram API app at my.telegram.org and keep api_id + api_hash in Montauk env — do not commit them, do not paste them into chat or Turso",
  "On Montauk only, in a real terminal: npm run telegram:login (never telegram:connect — that dry CLI cannot send a code)",
  "telegram:login reads TELEGRAM_API_ID / TELEGRAM_API_HASH / TELEGRAM_PHONE from Montauk env, sends the login code to that phone, then prompts this terminal for the phone code and 2FA if asked. Type those here. Never paste them into chat, MCP, or Turso",
  "Session file lands at C:\\Users\\<user>\\.social-hub\\telegram.session (or TELEGRAM_SESSION_PATH). gitignore covers *.session and .social-hub/. After that file exists, on Montauk only: npm run telegram:poll then npm run telegram:send -- --draft <id> — session never leaves that PC",
];

const MUST_NOT = [
  "Do not invent api_id, api_hash, phone, OTP, 2FA password, or session strings",
  "Do not use Bot API / a bot token — bots cannot read personal DMs, so this is not an inbox spoke",
  "Do not sit an agent, stdin prompt, or webhook waiting for a login code",
  "Do not store session material in git, Vercel env, or Turso social-inbox",
  "Do not build Messages-for-Web or notification-mirror in this spoke",
];

export function readTelegramConnectEnv(
  source: NodeJS.ProcessEnv = process.env,
): TelegramConnectEnv {
  return {
    apiId: emptyToUndef(source.TELEGRAM_API_ID),
    apiHash: emptyToUndef(source.TELEGRAM_API_HASH),
    phone: emptyToUndef(source.TELEGRAM_PHONE),
    sessionString: emptyToUndef(source.TELEGRAM_SESSION) ?? emptyToUndef(source.TELEGRAM_SESSION_STRING),
    sessionPath: emptyToUndef(source.TELEGRAM_SESSION_PATH),
    botToken: emptyToUndef(source.TELEGRAM_BOT_TOKEN),
  };
}

/**
 * Dry / mocked connect. Always resolves immediately.
 * The next real login step is a phone OTP (then 2FA if enabled).
 */
export function connectTelegram(input: TelegramConnectInput = {}): TelegramConnectResult {
  const started = Date.now();
  const env = input.env ?? readTelegramConnectEnv();
  const result = decideWall(env, input);
  return { ...result, elapsedMs: Date.now() - started };
}

/**
 * Same as connectTelegram. Named for tests that assert "mocked connect".
 * `live` is ignored except to document that we still do not send a code.
 */
export function connectTelegramMocked(input: TelegramConnectInput = {}): TelegramConnectResult {
  return connectTelegram(input);
}

function decideWall(
  env: TelegramConnectEnv,
  input: TelegramConnectInput,
): Omit<TelegramConnectResult, "elapsedMs"> {
  if (env.botToken || inputLooksLikeBot(env)) {
    return base({
      wall: "bot_api_rejected",
      code: "TELEGRAM_BOT_API_REJECTED",
      reason:
        "Bot API rejected — this hub spoke is a personal inbox (same as Gmail/X), and Bot API cannot read DMs. Use a Telethon/Pyrogram user session on Montauk. Stopped before any Telegram RPC.",
    });
  }

  if (input.live === true) {
    return otpWall(
      "live login is not implemented in this slice. The next real step would send a phone OTP and then wait for 2FA. Stopped before any Telegram RPC so nobody sits for a code.",
    );
  }

  if (!env.apiId || !env.apiHash) {
    return base({
      wall: "missing_api",
      code: "TELEGRAM_MISSING_API",
      reason:
        "TELEGRAM_API_ID / TELEGRAM_API_HASH are unset. After Laine puts those on Montauk (my.telegram.org), the next real step is a phone OTP then 2FA. This dry connect does not invent them and does not call Telegram.",
    });
  }

  if (hasSession(env)) {
    return otpWall(
      "A session path/string was presented, but this slice never opens a live MTProto client and never trusts a session it did not create. Treat the session as absent. Next human step on Montauk: verify the session file with Telethon/Pyrogram, or re-login (OTP then 2FA). Do not paste the session here.",
    );
  }

  return otpWall(
    "api_id/api_hash are present for a dry run only. The next real step is Telegram phone OTP, then 2FA cloud password if enabled. Dry connect stops here — no SendCode, no stdin, no hang.",
  );
}

function otpWall(reason: string): Omit<TelegramConnectResult, "elapsedMs"> {
  return base({
    wall: "otp",
    code: "TELEGRAM_OTP_WALL",
    reason,
  });
}

function base(
  fields: Pick<TelegramConnectResult, "wall" | "code" | "reason">,
): Omit<TelegramConnectResult, "elapsedMs"> {
  return {
    ok: false,
    spoke: "telegram",
    api: TELEGRAM_API,
    dryRun: true,
    hanging: false,
    waitedForCode: false,
    sentCode: false,
    liveClientOpened: false,
    alreadyWired: [...ALREADY_WIRED],
    humanMust: [...HUMAN_MUST],
    mustNot: [...MUST_NOT],
    ...fields,
  };
}

function hasSession(env: TelegramConnectEnv): boolean {
  return Boolean(env.sessionString || env.sessionPath);
}

function inputLooksLikeBot(env: TelegramConnectEnv): boolean {
  const id = env.apiId?.toLowerCase() ?? "";
  return id.startsWith("bot") || Boolean(env.botToken);
}

function emptyToUndef(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** One paragraph a human can act on later (PR / HANDOFF). */
export function telegramOtpWallParagraph(): string {
  return (
    "Telegram is wired as a user-session MTProto inbox spoke (Telethon/Pyrogram), not Bot API, " +
    "because Gmail/X ingest Laine's own mailbox/mentions and Bot API cannot read personal DMs. " +
    "The hub already accepts spoke=telegram in si_* CHECKs, registers the spoke on the wheel, " +
    "and can normalize already-fetched dialog/message JSON into si_threads/si_messages. " +
    "Approved+requested outbound is Montauk-only (`npm run telegram:send`). " +
    "The wall: a live session needs Laine, on Montauk only, to place my.telegram.org api_id/api_hash in Montauk env, " +
    "run Telethon/Pyrogram against Laine's phone, type the Telegram login code (and 2FA cloud password if set), " +
    "and keep the session file on Montauk — never git, Vercel, Turso, or chat. " +
    "On Montauk, finish OTP with `npm run telegram:login` in a real terminal (not `telegram:connect`, which stays dry). " +
    "Do not invent those secrets, do not sit an agent for a code, and do not start Bot API as a workaround."
  );
}
