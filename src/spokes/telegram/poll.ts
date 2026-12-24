/**
 * Montauk-only Telegram dialog poller.
 *
 * Uses the same user-session MTProto client as telegram:login (teleproto).
 * Never prompts for OTP. Never sends. Never prints api/hash/session bytes.
 * If the session file is missing, stop at needs_session immediately.
 */

import { ulid } from "ulid";
import type { Client } from "@libsql/client";
import { recordAction } from "../../schema/actions.ts";
import { upsertCanonical, type NormalizeResult } from "../../normalize/upsert.ts";
import {
  connectTelegram,
  readTelegramConnectEnv,
  TELEGRAM_API,
  type TelegramConnectEnv,
} from "./connect.ts";
import { mapTelegramFixture } from "./adapter.ts";
import type {
  TelegramAccountRef,
  TelegramConnectorMessage,
  TelegramFixture,
  TelegramPeer,
} from "./types.ts";
import {
  defaultTelegramSessionPath,
  parseTelegramApiId,
  telegramSessionFileExists,
} from "./session-path.ts";

/**
 * Max personal (DM) dialogs to ingest. Was 20 *total* getDialogs rows —
 * groups/channels fill that window, so personal chats past rank ~20 were missed.
 */
export const DEFAULT_DIALOG_LIMIT = 100;
export const DEFAULT_MESSAGE_LIMIT = 30;
/** Safety cap on raw getDialogs rows (groups + channels + DMs) while paging. */
export const DEFAULT_DIALOG_FETCH_CEILING = 500;
/** teleproto pages internally in 100-dialog MTProto chunks. */
export const DIALOG_PAGE_SIZE = 100;

export type TelegramPollDialog = {
  id: string | number;
  title?: string;
  isUser?: boolean;
  isGroup?: boolean;
  isChannel?: boolean;
  entity?: TelegramPeer;
  /** Last-message unix date (seconds) — used as getDialogs offsetDate. */
  date?: string | number;
  /** Last-message id — used as getDialogs offsetId. */
  topMessageId?: number;
};

export type TelegramGetDialogsParams = {
  limit?: number;
  /** Unix seconds — teleproto `DateLike` is `number` only. */
  offsetDate?: number;
  offsetId?: number;
  offsetPeer?: string | number;
};

export type TelegramPollMessage = {
  id: string | number;
  date?: string | number;
  out?: boolean;
  text?: string;
  message?: string;
  sender?: TelegramPeer;
  chat?: TelegramPeer;
};

export type TelegramPollMe = {
  id: string | number;
  username?: string;
  first_name?: string;
  last_name?: string;
};

export type TelegramPollClient = {
  connect?: () => Promise<boolean | void>;
  checkAuthorization?: () => Promise<boolean>;
  disconnect?: () => Promise<void>;
  getMe: () => Promise<TelegramPollMe>;
  getDialogs: (params?: TelegramGetDialogsParams) => Promise<TelegramPollDialog[]>;
  getMessages: (
    dialog: TelegramPollDialog,
    params?: { limit?: number },
  ) => Promise<TelegramPollMessage[]>;
};

export type TelegramPollInput = {
  env?: TelegramConnectEnv;
  sessionPath?: string;
  db: Client;
  createClient?: (opts: {
    apiId: number;
    apiHash: string;
    sessionPath: string;
  }) => Promise<TelegramPollClient>;
  dialogLimit?: number;
  messageLimit?: number;
  sessionExists?: (path: string) => boolean;
};

export type TelegramPollSuccess = {
  ok: true;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  draftOnly: true;
  sent: false;
  promptedOtp: false;
  dialogsSeen: number;
  personalDialogs: number;
  messagesSeen: number;
  inserted: number;
  duplicate: number;
  dropped: number;
  accountId?: string;
  spokeMessageKeys: string[];
};

export type TelegramPollFailure = {
  ok: false;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  dryRun: true;
  hanging: false;
  waitedForCode: false;
  sentCode: false;
  promptedOtp: false;
  sent: false;
  liveClientOpened: false;
  wall: "missing_api" | "bot_api_rejected" | "needs_session" | "needs_reauth";
  code:
    | "TELEGRAM_MISSING_API"
    | "TELEGRAM_BOT_API_REJECTED"
    | "TELEGRAM_NEEDS_SESSION"
    | "TELEGRAM_NEEDS_REAUTH";
  reason: string;
  alreadyWired: string[];
  humanMust: string[];
  mustNot: string[];
  elapsedMs: number;
};

export type TelegramPollResult = TelegramPollSuccess | TelegramPollFailure;

export function isPersonalDialog(dialog: TelegramPollDialog): boolean {
  if (dialog.isChannel || dialog.isGroup) return false;
  if (dialog.isUser === false) return false;
  if (dialog.entity?.type === "bot") return false;
  return true;
}

export function readPositiveInt(raw: string | undefined): number | undefined {
  if (raw == null || !String(raw).trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** CLI `--dialogs` wins, then `TELEGRAM_DIALOG_LIMIT`, then 100 personal dialogs. */
export function resolveTelegramDialogLimit(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit != null && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  return readPositiveInt(env.TELEGRAM_DIALOG_LIMIT) ?? DEFAULT_DIALOG_LIMIT;
}

/** CLI `--messages` wins, then `TELEGRAM_MESSAGE_LIMIT`, then 30. */
export function resolveTelegramMessageLimit(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit != null && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  return readPositiveInt(env.TELEGRAM_MESSAGE_LIMIT) ?? DEFAULT_MESSAGE_LIMIT;
}

export function dialogOffsetFromLast(
  dialog: TelegramPollDialog,
): Pick<TelegramGetDialogsParams, "offsetDate" | "offsetId" | "offsetPeer"> | undefined {
  const offsetId =
    dialog.topMessageId != null && Number.isFinite(Number(dialog.topMessageId))
      ? Number(dialog.topMessageId)
      : undefined;
  const offsetDate = toOffsetDate(dialog.date);
  const offsetPeer = dialog.id != null && String(dialog.id) !== "" ? dialog.id : undefined;
  if (offsetId == null && offsetDate == null) return undefined;
  return { offsetId, offsetDate, offsetPeer };
}

function toOffsetDate(date: string | number | Date | undefined): number | undefined {
  if (date == null) return undefined;
  if (date instanceof Date) {
    const ms = date.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  if (typeof date === "number" && Number.isFinite(date)) return date;
  if (typeof date === "string" && date.trim()) {
    const parsed = Date.parse(date);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined;
  }
  return undefined;
}

/**
 * Page getDialogs until `dialogLimit` personal chats, an empty page, or `fetchCeiling`.
 *
 * teleproto getDialogs accepts offsetDate/offsetId/offsetPeer and also paginates
 * internally (100-dialog chunks) when given a high limit. Clients that only
 * support a single `limit` still work: one fetch, then stop if there is no
 * offsetDate/offsetId to continue from.
 */
export async function collectPersonalDialogs(
  client: Pick<TelegramPollClient, "getDialogs">,
  opts: { dialogLimit: number; fetchCeiling?: number; pageSize?: number },
): Promise<{ dialogs: TelegramPollDialog[]; personal: TelegramPollDialog[] }> {
  const dialogLimit = Math.max(1, Math.floor(opts.dialogLimit));
  const fetchCeiling = Math.max(1, Math.floor(opts.fetchCeiling ?? DEFAULT_DIALOG_FETCH_CEILING));
  const pageSize = Math.max(1, Math.floor(opts.pageSize ?? Math.min(dialogLimit, DIALOG_PAGE_SIZE)));
  const seen = new Set<string>();
  const dialogs: TelegramPollDialog[] = [];
  const personal: TelegramPollDialog[] = [];
  let offset: TelegramGetDialogsParams = {};

  while (personal.length < dialogLimit && dialogs.length < fetchCeiling) {
    const limit = Math.min(pageSize, fetchCeiling - dialogs.length);
    const page = await client.getDialogs({ limit, ...offset });
    if (!page.length) break;

    let added = 0;
    for (const dialog of page) {
      const key = String(dialog.id ?? "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      added += 1;
      dialogs.push(dialog);
      if (isPersonalDialog(dialog)) {
        personal.push(dialog);
        if (personal.length >= dialogLimit) break;
      }
      if (dialogs.length >= fetchCeiling) break;
    }

    if (personal.length >= dialogLimit || dialogs.length >= fetchCeiling) break;
    if (added === 0) break;
    if (page.length < limit) break;

    const next = dialogOffsetFromLast(page[page.length - 1]!);
    if (!next) break;
    offset = next;
  }

  return { dialogs, personal };
}

export function pollDialogsToFixture(
  account: TelegramAccountRef,
  dialogs: Array<{ dialog: TelegramPollDialog; messages: TelegramPollMessage[] }>,
): TelegramFixture[] {
  return dialogs.map(({ dialog, messages }) => ({
    spoke: "telegram" as const,
    account,
    dialog: {
      id: dialog.id,
      title: dialog.title,
      messages: messages.map((message) => toConnectorMessage(message, dialog)),
    },
  }));
}

export async function pollTelegram(input: TelegramPollInput): Promise<TelegramPollResult> {
  const started = Date.now();
  const env = input.env ?? readTelegramConnectEnv();
  const preflight = connectTelegram({ dryRun: true, env });

  if (preflight.wall === "bot_api_rejected") {
    return failFromConnect(preflight, started);
  }

  const apiId = parseTelegramApiId(env.apiId);
  const apiHash = env.apiHash;
  if (apiId == null || !apiHash) {
    const missing = connectTelegram({
      dryRun: true,
      env: { ...env, apiId: undefined, apiHash: undefined },
    });
    return failFromConnect(missing, started);
  }

  const sessionPath = input.sessionPath ?? defaultTelegramSessionPath();
  const exists = input.sessionExists ?? telegramSessionFileExists;
  if (!exists(sessionPath)) {
    return {
      ok: false,
      spoke: "telegram",
      api: TELEGRAM_API,
      dryRun: true,
      hanging: false,
      waitedForCode: false,
      sentCode: false,
      promptedOtp: false,
      sent: false,
      liveClientOpened: false,
      wall: "needs_session",
      code: "TELEGRAM_NEEDS_SESSION",
      reason:
        "Telegram session file is missing. Run npm run telegram:login on Montauk only, then npm run telegram:poll on that same PC. This poller does not send a login code and does not invent a session.",
      alreadyWired: preflight.alreadyWired,
      humanMust: preflight.humanMust,
      mustNot: preflight.mustNot,
      elapsedMs: Date.now() - started,
    };
  }

  const createClient = input.createClient ?? createPollClient;
  let client: TelegramPollClient | undefined;
  try {
    client = await createClient({ apiId, apiHash, sessionPath });
    if (client.connect) await client.connect();
    if (client.checkAuthorization && !(await client.checkAuthorization())) {
      return {
        ok: false,
        spoke: "telegram",
        api: TELEGRAM_API,
        dryRun: true,
        hanging: false,
        waitedForCode: false,
        sentCode: false,
        promptedOtp: false,
        sent: false,
        liveClientOpened: false,
        wall: "needs_reauth",
        code: "TELEGRAM_NEEDS_REAUTH",
        reason:
          "Session file exists but is not authorized. Re-run npm run telegram:login on Montauk. Poll does not prompt for OTP.",
        alreadyWired: preflight.alreadyWired,
        humanMust: preflight.humanMust,
        mustNot: preflight.mustNot,
        elapsedMs: Date.now() - started,
      };
    }

    const me = await client.getMe();
    const account = accountFromMe(me);
    const dialogLimit = resolveTelegramDialogLimit(input.dialogLimit);
    const messageLimit = resolveTelegramMessageLimit(input.messageLimit);
    const { dialogs, personal } = await collectPersonalDialogs(client, { dialogLimit });
    const bundles: Array<{ dialog: TelegramPollDialog; messages: TelegramPollMessage[] }> = [];
    for (const dialog of personal) {
      const messages = await client.getMessages(dialog, { limit: messageLimit });
      bundles.push({ dialog, messages });
    }

    const fixtures = pollDialogsToFixture(account, bundles);
    const results: NormalizeResult[] = [];
    for (const fixture of fixtures) {
      for (const item of mapTelegramFixture(fixture)) {
        results.push(await upsertCanonical(input.db, item));
      }
    }

    const accountId = results.find((r) => r.account)?.account?.id;
    await writePollCursor(input.db, accountId, {
      polled_at: Date.now(),
      dialogs: personal.length,
      messages: results.length,
    });
    await recordAction(input.db, {
      action: "spoke.sync_ok",
      actor: "spoke",
      entityType: accountId ? "account" : undefined,
      entityId: accountId,
      accountId,
      payload: {
        spoke: "telegram",
        dialogs: personal.length,
        inserted: results.filter((r) => r.inserted).length,
      },
    });

    return {
      ok: true,
      spoke: "telegram",
      api: TELEGRAM_API,
      draftOnly: true,
      sent: false,
      promptedOtp: false,
      dialogsSeen: dialogs.length,
      personalDialogs: personal.length,
      messagesSeen: bundles.reduce((n, b) => n + b.messages.length, 0),
      inserted: results.filter((r) => r.inserted).length,
      duplicate: results.filter((r) => !r.inserted && !r.dropped).length,
      dropped: results.filter((r) => r.dropped).length,
      accountId,
      spokeMessageKeys: results
        .map((r) => r.message?.spoke_message_key)
        .filter((key): key is string => Boolean(key)),
    };
  } finally {
    try {
      await client?.disconnect?.();
    } catch {
      // ignore
    }
  }
}

export async function createPollClient(opts: {
  apiId: number;
  apiHash: string;
  sessionPath: string;
}): Promise<TelegramPollClient> {
  const { TelegramClient } = await import("teleproto");
  const sessions = await import("teleproto/sessions/index.js");
  const { readFileSync } = await import("node:fs");
  let existing = "";
  try {
    existing = readFileSync(opts.sessionPath, "utf8").trim();
  } catch {
    existing = "";
  }
  const client = new TelegramClient(
    new sessions.StringSession(existing),
    opts.apiId,
    opts.apiHash,
    { connectionRetries: 5 },
  );
  return {
    connect: () => client.connect(),
    checkAuthorization: () => client.checkAuthorization(),
    disconnect: () => client.disconnect(),
    getMe: async () => {
      const me = await client.getMe();
      return {
        id: String(me.id),
        username: me.username,
        first_name: me.firstName,
        last_name: me.lastName,
      };
    },
    getDialogs: async (params) => {
      const dialogs = await client.getDialogs({
        limit: params?.limit ?? DEFAULT_DIALOG_LIMIT,
        ...(params?.offsetDate != null ? { offsetDate: params.offsetDate } : {}),
        ...(params?.offsetId != null ? { offsetId: params.offsetId } : {}),
        ...(params?.offsetPeer != null ? { offsetPeer: params.offsetPeer } : {}),
      });
      return dialogs.map((dialog) => ({
        id: dialog.id != null ? String(dialog.id) : "",
        title: dialog.title ?? dialog.name,
        isUser: dialog.isUser,
        isGroup: dialog.isGroup,
        isChannel: dialog.isChannel,
        entity: entityToPeer(dialog.entity),
        date: dialog.date,
        topMessageId: dialog.message?.id ?? dialog.dialog?.topMessage,
      }));
    },
    getMessages: async (dialog, params) => {
      const entity = dialog.id;
      const messages = await client.getMessages(entity, {
        limit: params?.limit ?? DEFAULT_MESSAGE_LIMIT,
      });
      return messages.map((message) => ({
        id: message.id,
        date: message.date,
        out: message.out,
        text: message.text,
        message: message.message ?? message.text,
        sender: entityToPeer(message.sender),
        chat: dialog.entity,
      }));
    },
  };
}

function accountFromMe(me: TelegramPollMe): TelegramAccountRef {
  const handle = me.username;
  const display = [me.first_name, me.last_name].filter(Boolean).join(" ").trim();
  return {
    external_account_key: String(me.id),
    handle,
    display_name: display || handle,
  };
}

function toConnectorMessage(
  message: TelegramPollMessage,
  dialog: TelegramPollDialog,
): TelegramConnectorMessage {
  return {
    id: message.id,
    chat_id: dialog.id,
    date: message.date,
    out: message.out,
    text: message.text ?? message.message,
    message: message.message ?? message.text,
    from_user: message.sender,
    chat: message.chat ?? dialog.entity ?? {
      id: dialog.id,
      title: dialog.title,
      type: "private",
    },
  };
}

function entityToPeer(entity: unknown): TelegramPeer | undefined {
  if (!entity || typeof entity !== "object") return undefined;
  const value = entity as Record<string, unknown>;
  const id = value.id ?? value.userId;
  const bot = value.bot === true || value.type === "bot";
  return {
    id: id != null ? String(id) : undefined,
    username: typeof value.username === "string" ? value.username : undefined,
    first_name:
      typeof value.firstName === "string"
        ? value.firstName
        : typeof value.first_name === "string"
          ? value.first_name
        : undefined,
    last_name:
      typeof value.lastName === "string"
        ? value.lastName
        : typeof value.last_name === "string"
          ? value.last_name
        : undefined,
    title: typeof value.title === "string" ? value.title : undefined,
    type: bot ? "bot" : "private",
  };
}

async function writePollCursor(
  db: Client,
  accountId: string | undefined,
  value: { polled_at: number; dialogs: number; messages: number },
): Promise<void> {
  if (!accountId) return;
  const existing = await db.execute({
    sql: "SELECT id FROM si_spoke_cursors WHERE account_id = ? AND cursor_key = ?",
    args: [accountId, "dialogs"],
  });
  const now = Date.now();
  const payload = JSON.stringify(value);
  if (existing.rows.length > 0) {
    await db.execute({
      sql: "UPDATE si_spoke_cursors SET cursor_value = ?, updated_at = ? WHERE account_id = ? AND cursor_key = ?",
      args: [payload, now, accountId, "dialogs"],
    });
    return;
  }
  await db.execute({
    sql: `INSERT INTO si_spoke_cursors (id, account_id, spoke, cursor_key, cursor_value, updated_at)
          VALUES (?, ?, 'telegram', 'dialogs', ?, ?)`,
    args: [ulid(), accountId, payload, now],
  });
}

function failFromConnect(
  preflight: ReturnType<typeof connectTelegram>,
  started: number,
): TelegramPollFailure {
  const wall = preflight.wall === "bot_api_rejected" ? "bot_api_rejected" : "missing_api";
  const code = wall === "bot_api_rejected" ? "TELEGRAM_BOT_API_REJECTED" : "TELEGRAM_MISSING_API";
  return {
    ok: false,
    spoke: "telegram",
    api: TELEGRAM_API,
    dryRun: true,
    hanging: false,
    waitedForCode: false,
    sentCode: false,
    promptedOtp: false,
    sent: false,
    liveClientOpened: false,
    wall,
    code,
    reason: preflight.reason,
    alreadyWired: preflight.alreadyWired,
    humanMust: preflight.humanMust,
    mustNot: preflight.mustNot,
    elapsedMs: Date.now() - started,
  };
}
