/**
 * Montauk-only Telegram user-session outbound send.
 *
 * teleproto / MTProto — never Bot API. Session file stays on that PC.
 * Never prints TELEGRAM_API_ID, TELEGRAM_API_HASH, phone, or session bytes.
 * Vercel / CI must never invent a session or open a live client.
 *
 * Live send only when draft has BOTH approved_at and send_requested_at.
 */

import type { Client } from "@libsql/client";
import { asDraft, asThread } from "../../db/rows.ts";
import { recordAction } from "../../schema/actions.ts";
import type { Participant, SiDraft, SiThread } from "../../schema/types.ts";
import {
  connectTelegram,
  readTelegramConnectEnv,
  TELEGRAM_API,
  type TelegramConnectEnv,
} from "./connect.ts";
import { isPersonalDialog } from "./poll.ts";
import {
  defaultTelegramSessionPath,
  parseTelegramApiId,
  sanitizeTelegramError,
  telegramSessionFileExists,
} from "./session-path.ts";

export const TELEGRAM_SEND_NEEDS_MONTAUK = "TELEGRAM_SEND_NEEDS_MONTAUK";
export const TELEGRAM_NEEDS_SESSION = "TELEGRAM_NEEDS_SESSION";
export const TELEGRAM_SEND_NOT_APPROVED = "TELEGRAM_SEND_NOT_APPROVED";
export const TELEGRAM_SEND_NOT_REQUESTED = "TELEGRAM_SEND_NOT_REQUESTED";
export const TELEGRAM_SEND_NOT_PERSONAL = "TELEGRAM_SEND_NOT_PERSONAL";
export const TELEGRAM_SEND_NO_PEER = "TELEGRAM_SEND_NO_PEER";
export const TELEGRAM_SEND_NO_ACK = "TELEGRAM_SEND_NO_ACK";
export const TELEGRAM_SEND_FAILED = "TELEGRAM_SEND_FAILED";
export const TELEGRAM_SEND_EMPTY_BODY = "TELEGRAM_SEND_EMPTY_BODY";
export const TELEGRAM_SERVICE_USER_ID = "777000";

export type TelegramSendPeerInfo = {
  id: string;
  isUser?: boolean;
  isGroup?: boolean;
  isChannel?: boolean;
  bot?: boolean;
  type?: string;
};

export type TelegramSendClient = {
  connect?: () => Promise<boolean | void>;
  checkAuthorization?: () => Promise<boolean>;
  disconnect?: () => Promise<void>;
  getEntity?: (peer: string) => Promise<TelegramSendPeerInfo | undefined>;
  sendMessage: (
    peer: string,
    params: { message: string },
  ) => Promise<{ id: string | number } | undefined>;
};

export type TelegramSendDebug = {
  peer_id?: string;
  peer_kind?: "user_id" | "username";
  entity_type?: string;
  entity_is_user?: boolean;
  entity_is_bot?: boolean;
  entity_is_channel?: boolean;
  entity_is_group?: boolean;
  live_client_opened?: boolean;
};

export type TelegramSendInput = {
  db: Client;
  draft: SiDraft;
  thread?: SiThread;
  env?: TelegramConnectEnv;
  sessionPath?: string;
  sessionExists?: (path: string) => boolean;
  createClient?: (opts: {
    apiId: number;
    apiHash: string;
    sessionPath: string;
  }) => Promise<TelegramSendClient>;
  peerId?: string;
  /** Injected for tests. Default reads process.env.VERCEL / VERCEL_ENV. */
  isVercel?: boolean;
  persist?: boolean;
};

export type TelegramSendSuccess = {
  ok: true;
  refused: false;
  sent: true;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  target: "mtproto";
  inventedSession: false;
  liveClientOpened: true;
  draftId: string;
  peerId: string;
  telegramMessageId: string;
  ack: "mtproto_message_id";
  code?: undefined;
  wall?: undefined;
  reason: string;
};

export type TelegramSendFailure = {
  ok: false;
  refused: boolean;
  sent: false;
  spoke: "telegram";
  api: typeof TELEGRAM_API;
  target: "mtproto";
  inventedSession: false;
  liveClientOpened: boolean;
  draftId?: string;
  peerId?: string;
  code: string;
  wall?: string;
  reason: string;
  debug?: TelegramSendDebug;
};

export type TelegramSendResult = TelegramSendSuccess | TelegramSendFailure;

export function isVercelRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VERCEL || env.VERCEL_ENV);
}

export function publicSendResult(result: TelegramSendResult): Record<string, unknown> {
  const base = {
    ok: result.ok,
    spoke: result.spoke,
    api: result.api,
    target: result.target,
    sent: result.sent,
    refused: result.refused,
    invented_session: result.inventedSession,
    live_client_opened: result.liveClientOpened,
    reason: sanitizeTelegramError(result.reason),
  };
  if (result.ok) {
    return {
      ...base,
      draft_id: result.draftId,
      peer_id: result.peerId,
      telegram_message_id: result.telegramMessageId,
      ack: result.ack,
    };
  }
  return {
    ...base,
    draft_id: result.draftId,
    peer_id: result.peerId,
    code: result.code,
    wall: result.wall,
    ...(result.debug ? { debug: result.debug } : {}),
  };
}

export function assertNoSessionMaterial(value: unknown): void {
  const text = JSON.stringify(value);
  if (/\b(SID|HSID|SSID|OSID|APISID|SAPISID)=/i.test(text)) {
    throw new Error("refusing to persist session material in spoke_send_result_json");
  }
  if (/TELEGRAM_API_HASH\s*[:=]|api_hash\s*[:=]\s*[a-f0-9]{16,}/i.test(text)) {
    throw new Error("refusing to persist session material in spoke_send_result_json");
  }
  if (/TELEGRAM_PHONE\s*[:=]|\+\d{10,15}/.test(text)) {
    throw new Error("refusing to persist session material in spoke_send_result_json");
  }
  if (/1[AB][A-Za-z0-9+/]{50,}/.test(text)) {
    throw new Error("refusing to persist session material in spoke_send_result_json");
  }
}

/** Telegram service notifications — not a personal peer to prove against. */
export function isTelegramServicePeer(id: string): boolean {
  return id.trim() === TELEGRAM_SERVICE_USER_ID;
}

export function isPersonalSendPeer(peer: TelegramSendPeerInfo): boolean {
  if (isTelegramServicePeer(peer.id)) return false;
  const isChannel = peer.isChannel === true || peer.type === "channel";
  const isGroup = peer.isGroup === true
    || peer.type === "group"
    || peer.type === "supergroup"
    || peer.type === "chat";
  const bot = peer.bot === true || peer.type === "bot";
  return isPersonalDialog({
    id: peer.id,
    isUser: bot || isChannel || isGroup ? false : peer.isUser,
    isGroup,
    isChannel,
    entity: bot ? { type: "bot" } : undefined,
  });
}

export type ResolvedSendPeer = {
  peerId: string;
  kind: "user_id" | "username";
};

export function resolveSendPeer(opts: {
  thread?: SiThread;
  peerId?: string;
}): { ok: true; peer: ResolvedSendPeer } | { ok: false; code: string; reason: string } {
  const raw = opts.peerId?.trim()
    || opts.thread?.spoke_thread_key?.trim()
    || peerFromParticipants(opts.thread?.participants_json);
  if (!raw) {
    return {
      ok: false,
      code: TELEGRAM_SEND_NO_PEER,
      reason: "draft thread has no spoke_thread_key or peer participant to send to",
    };
  }
  const classified = classifyPeerRef(raw);
  if (classified.kind === "service") {
    return {
      ok: false,
      code: TELEGRAM_SEND_NOT_PERSONAL,
      reason:
        "Refusing Telegram service peer 777000. Send personal dialogs only (e.g. a personal spoke_thread_key). "
        + "Channels, bots, and service notifications are out.",
    };
  }
  if (classified.kind === "not_personal") {
    return {
      ok: false,
      code: TELEGRAM_SEND_NOT_PERSONAL,
      reason:
        "Refusing non-personal Telegram peer (channel, group, or bot). "
        + "Send uses the same personal-dialog filter as telegram:poll.",
    };
  }
  return { ok: true, peer: { peerId: classified.value, kind: classified.kind } };
}

export function classifyPeerRef(
  raw: string,
):
  | { kind: "user_id"; value: string }
  | { kind: "username"; value: string }
  | { kind: "service" }
  | { kind: "not_personal" } {
  const id = raw.trim().replace(/^tg:/, "");
  if (!id) return { kind: "not_personal" };
  if (isTelegramServicePeer(id)) return { kind: "service" };
  if (/^-/.test(id) || /^-100\d+$/.test(id)) return { kind: "not_personal" };
  if (/^\d+$/.test(id)) return { kind: "user_id", value: id };
  const username = id.replace(/^@/, "");
  if (/^[A-Za-z]\w{3,31}$/.test(username) && !/bot$/i.test(username)) {
    return { kind: "username", value: username };
  }
  return { kind: "not_personal" };
}

export async function sendTelegram(input: TelegramSendInput): Promise<TelegramSendResult> {
  const persist = input.persist !== false;
  const draft = input.draft;
  if (draft.approved_at == null) {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: TELEGRAM_SEND_NOT_APPROVED,
      reason: "spoke send() refused: approved_at IS NULL — Laine has not approved",
    });
  }
  if (draft.send_requested_at == null) {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: TELEGRAM_SEND_NOT_REQUESTED,
      reason: "spoke send() refused: send_requested_at IS NULL — Desk has not requested send",
    });
  }

  const body = draft.body_text.trim();
  if (!body) {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: TELEGRAM_SEND_EMPTY_BODY,
      reason: "draft body_text is empty — nothing to send",
    });
  }

  const env = input.env ?? readTelegramConnectEnv();
  const preflight = connectTelegram({ dryRun: true, env });
  if (preflight.wall === "bot_api_rejected") {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: "TELEGRAM_BOT_API_REJECTED",
      wall: "bot_api_rejected",
      reason:
        "Bot API rejected — this hub spoke is a personal inbox. Send uses a Montauk user-session MTProto client only.",
    });
  }

  const apiId = parseTelegramApiId(env.apiId);
  const apiHash = env.apiHash;
  if (apiId == null || !apiHash) {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: "TELEGRAM_MISSING_API",
      wall: "missing_api",
      reason:
        "TELEGRAM_MISSING_API: TELEGRAM_API_ID / TELEGRAM_API_HASH are unset. "
        + "Set them on Montauk only (never Vercel). This send does not invent them.",
    });
  }

  const onVercel = input.isVercel ?? isVercelRuntime();
  if (onVercel) {
    return needsMontauk(draft, {
      opened: false,
      reason:
        "telegram send is Montauk-only (user-session MTProto). Vercel must never invent a session. "
        + "On Montauk: npm run telegram:send -- --draft <id> after inbox_approve_draft (or --approve).",
    });
  }

  const sessionPath = input.sessionPath?.trim() || env.sessionPath?.trim() || defaultTelegramSessionPath();
  const exists = input.sessionExists ?? telegramSessionFileExists;
  if (!sessionPath || !exists(sessionPath)) {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: TELEGRAM_NEEDS_SESSION,
      wall: "needs_session",
      reason:
        "TELEGRAM_NEEDS_SESSION: Telegram session file is missing. "
        + "Run npm run telegram:login on Montauk only, then npm run telegram:send on that same PC. "
        + "This sender does not invent a session and does not send a login code.",
    });
  }

  const thread = input.thread ?? await loadThread(input.db, draft.thread_id);
  const resolved = resolveSendPeer({ thread, peerId: input.peerId });
  if (!resolved.ok) {
    return refuse(draft, {
      refused: true,
      opened: false,
      code: resolved.code,
      wall: resolved.code === TELEGRAM_SEND_NOT_PERSONAL ? "not_personal" : undefined,
      reason: resolved.reason,
    });
  }

  const createClient = input.createClient ?? createSendClient;
  let client: TelegramSendClient | undefined;
  const sendingAt = Date.now();
  try {
    if (persist) {
      await markSending(input.db, draft, sendingAt);
    }
    client = await createClient({ apiId, apiHash, sessionPath });
    if (client.connect) await client.connect();
    if (client.checkAuthorization && !(await client.checkAuthorization())) {
      const result = refuse(draft, {
        refused: true,
        opened: true,
        code: "TELEGRAM_NEEDS_REAUTH",
        wall: "needs_reauth",
        peerId: resolved.peer.peerId,
        reason:
          "Session file exists but is not authorized. Re-run npm run telegram:login on Montauk. Send does not prompt for OTP.",
      });
      if (persist) await persistFailure(input.db, draft, result, sendingAt);
      return result;
    }

    let entity: TelegramSendPeerInfo | undefined;
    if (client.getEntity) {
      entity = await client.getEntity(resolved.peer.peerId);
      if (entity && !isPersonalSendPeer(entity)) {
        const result = refuse(draft, {
          refused: true,
          opened: true,
          code: TELEGRAM_SEND_NOT_PERSONAL,
          wall: "not_personal",
          peerId: resolved.peer.peerId,
          debug: debugFromEntity(resolved.peer, entity, true),
          reason:
            "Resolved Telegram entity is not a personal user dialog (channel, group, bot, or service). Send refused.",
        });
        if (persist) await persistFailure(input.db, draft, result, sendingAt);
        return result;
      }
    }

    const sent = await client.sendMessage(resolved.peer.peerId, { message: body });
    const messageId = sent?.id != null ? String(sent.id) : "";
    if (!messageId) {
      const result = refuse(draft, {
        refused: false,
        opened: true,
        code: TELEGRAM_SEND_NO_ACK,
        peerId: resolved.peer.peerId,
        debug: debugFromEntity(resolved.peer, entity, true),
        reason:
          "MTProto send returned no message id. Draft is failed; re-check the personal dialog on Montauk before retrying.",
      });
      if (persist) await persistFailure(input.db, draft, result, sendingAt);
      return result;
    }

    const success: TelegramSendSuccess = {
      ok: true,
      refused: false,
      sent: true,
      spoke: "telegram",
      api: TELEGRAM_API,
      target: "mtproto",
      inventedSession: false,
      liveClientOpened: true,
      draftId: draft.id,
      peerId: resolved.peer.peerId,
      telegramMessageId: messageId,
      ack: "mtproto_message_id",
      reason: "telegram outbound sent via user-session MTProto on Montauk",
    };
    if (persist) await persistSuccess(input.db, draft, success, sendingAt);
    return success;
  } catch (err) {
    const result = refuse(draft, {
      refused: false,
      opened: Boolean(client),
      code: TELEGRAM_SEND_FAILED,
      peerId: resolved.peer.peerId,
      reason: sanitizeTelegramError(err),
    });
    if (persist) await persistFailure(input.db, draft, result, sendingAt).catch(() => undefined);
    return result;
  } finally {
    try {
      await client?.disconnect?.();
    } catch {
      // ignore
    }
  }
}

export async function createSendClient(opts: {
  apiId: number;
  apiHash: string;
  sessionPath: string;
}): Promise<TelegramSendClient> {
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
    getEntity: async (peer) => {
      const entity = await client.getEntity(entityArg(peer));
      return entityToSendPeer(entity, peer);
    },
    sendMessage: async (peer, params) => {
      const sent = await client.sendMessage(entityArg(peer), {
        message: params.message,
        parseMode: null,
        linkPreview: false,
      });
      return { id: sent.id };
    },
  };
}

function entityArg(peer: string): string | number {
  if (/^\d+$/.test(peer)) {
    const n = Number(peer);
    if (Number.isSafeInteger(n)) return n;
  }
  return peer;
}

function entityToSendPeer(entity: unknown, fallbackId: string): TelegramSendPeerInfo {
  if (!entity || typeof entity !== "object") {
    return { id: fallbackId, isUser: true };
  }
  const value = entity as Record<string, unknown>;
  const className = String(value.className ?? value.class_name ?? "");
  const bot = value.bot === true || value.type === "bot";
  const isChannel = className === "Channel" || value.broadcast === true || value.type === "channel";
  const isGroup = className === "Chat"
    || value.megagroup === true
    || value.type === "group"
    || value.type === "supergroup"
    || value.type === "chat";
  const isUser = className === "User"
    || value.firstName != null
    || value.first_name != null
    || (!isChannel && !isGroup && !bot);
  return {
    id: value.id != null ? String(value.id) : fallbackId,
    bot,
    isUser,
    isChannel,
    isGroup,
    type: bot ? "bot" : isChannel ? "channel" : isGroup ? "group" : "private",
  };
}

function debugFromEntity(
  peer: ResolvedSendPeer,
  entity: TelegramSendPeerInfo | undefined,
  opened: boolean,
): TelegramSendDebug {
  return {
    peer_id: peer.peerId,
    peer_kind: peer.kind,
    entity_type: entity?.type,
    entity_is_user: entity?.isUser,
    entity_is_bot: entity?.bot,
    entity_is_channel: entity?.isChannel,
    entity_is_group: entity?.isGroup,
    live_client_opened: opened,
  };
}

function peerFromParticipants(json: string | null | undefined): string | undefined {
  if (!json) return undefined;
  try {
    const parts = JSON.parse(json) as Participant[];
    if (!Array.isArray(parts)) return undefined;
    const peer = parts.find((item) => item.role === "peer") ?? parts.find((item) => item.role !== "self");
    const handle = peer?.handle?.trim();
    return handle || undefined;
  } catch {
    return undefined;
  }
}

async function loadThread(db: Client, threadId: string): Promise<SiThread | undefined> {
  const result = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [threadId],
  });
  if (result.rows.length === 0) return undefined;
  return asThread(result.rows[0]!);
}

async function markSending(db: Client, draft: SiDraft, now: number): Promise<void> {
  await db.execute({
    sql: `UPDATE si_drafts SET status = 'sending', updated_at = ? WHERE id = ?`,
    args: [now, draft.id],
  });
  await recordAction(db, {
    action: "outbound.sending",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: { spoke: "telegram", approved_at: draft.approved_at, send_requested_at: draft.send_requested_at },
    now,
  });
}

async function persistSuccess(
  db: Client,
  draft: SiDraft,
  result: TelegramSendSuccess,
  started: number,
): Promise<void> {
  const now = Date.now();
  const payload = publicSendResult(result);
  assertNoSessionMaterial(payload);
  await db.execute({
    sql: `UPDATE si_drafts
          SET status = 'sent',
              spoke_send_result_json = ?,
              updated_at = ?
          WHERE id = ?`,
    args: [JSON.stringify(payload), now, draft.id],
  });
  await recordAction(db, {
    action: "outbound.sent",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: { ...payload, elapsed_ms: now - started },
    now,
  });
}

async function persistFailure(
  db: Client,
  draft: SiDraft,
  result: TelegramSendFailure,
  started: number,
): Promise<void> {
  const now = Date.now();
  const payload = publicSendResult(result);
  assertNoSessionMaterial(payload);
  const current = await db.execute({
    sql: "SELECT status FROM si_drafts WHERE id = ?",
    args: [draft.id],
  });
  const status = String(current.rows[0]?.status ?? "");
  if (status === "sending") {
    await db.execute({
      sql: `UPDATE si_drafts
            SET status = 'failed',
                spoke_send_result_json = ?,
                updated_at = ?
            WHERE id = ?`,
      args: [JSON.stringify(payload), now, draft.id],
    });
  }
  await recordAction(db, {
    action: "outbound.failed",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: { ...payload, elapsed_ms: now - started },
    now,
  });
}

function needsMontauk(
  draft: SiDraft,
  opts: { opened: boolean; reason: string },
): TelegramSendFailure {
  return refuse(draft, {
    refused: true,
    opened: opts.opened,
    code: TELEGRAM_SEND_NEEDS_MONTAUK,
    wall: "needs_montauk",
    reason: opts.reason,
  });
}

function refuse(
  draft: SiDraft,
  opts: {
    refused: boolean;
    opened: boolean;
    code: string;
    wall?: string;
    reason: string;
    peerId?: string;
    debug?: TelegramSendDebug;
  },
): TelegramSendFailure {
  return {
    ok: false,
    refused: opts.refused,
    sent: false,
    spoke: "telegram",
    api: TELEGRAM_API,
    target: "mtproto",
    inventedSession: false,
    liveClientOpened: opts.opened,
    draftId: draft.id,
    peerId: opts.peerId,
    code: opts.code,
    wall: opts.wall,
    reason: opts.reason,
    debug: opts.debug,
  };
}

export async function loadDraftForSend(db: Client, draftId: string): Promise<{
  draft: SiDraft;
  thread: SiThread;
}> {
  const existing = await db.execute({
    sql: "SELECT * FROM si_drafts WHERE id = ?",
    args: [draftId],
  });
  if (existing.rows.length === 0) {
    throw new Error(`draft not found: ${draftId}`);
  }
  const draft = asDraft(existing.rows[0]!);
  const threadRow = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [draft.thread_id],
  });
  if (threadRow.rows.length === 0) {
    throw new Error(`thread not found: ${draft.thread_id}`);
  }
  return { draft, thread: asThread(threadRow.rows[0]!) };
}
