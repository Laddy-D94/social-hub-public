import type { Client } from "@libsql/client";
import type { SiDraft, Spoke } from "../schema/types.ts";
import {
  GMESSAGES_SEND_NEEDS_MONTAUK,
  isVercelRuntime,
  sendGmessages,
  type GmessagesSendInput,
  type GmessagesSendResult,
} from "./gmessages/send.ts";
import {
  TELEGRAM_SEND_NEEDS_MONTAUK,
  sendTelegram,
  type TelegramSendInput,
  type TelegramSendResult,
} from "./telegram/send.ts";

export type SpokeSendResult = {
  ok: boolean;
  refused: boolean;
  sent?: boolean;
  reason: string;
  code?: string;
  wall?: string;
};

export type SpokeSendOptions = {
  spoke?: Spoke;
  db?: Client;
  gmessages?: Omit<GmessagesSendInput, "db" | "draft">;
  telegram?: Omit<TelegramSendInput, "db" | "draft">;
};

/**
 * Spoke send gate.
 * Never sends unless approved_at AND send_requested_at are set.
 * Telegram / gmessages approved+requested send on Montauk, or return
 * TELEGRAM_SEND_NEEDS_MONTAUK / GMESSAGES_SEND_NEEDS_MONTAUK. Vercel never
 * opens a Telegram session or Chrome. inbox_approve_draft / inbox_request_send
 * never call this.
 */
export async function spokeSend(
  draft: SiDraft,
  options: SpokeSendOptions = {},
): Promise<SpokeSendResult> {
  if (draft.approved_at == null) {
    return {
      ok: false,
      refused: true,
      sent: false,
      reason: "spoke send() refused: approved_at IS NULL — Laine has not approved",
    };
  }
  if (draft.send_requested_at == null) {
    return {
      ok: false,
      refused: true,
      sent: false,
      reason: "spoke send() refused: send_requested_at IS NULL — Desk has not requested send",
    };
  }
  if (options.spoke === "telegram") {
    return sendTelegramFromHub(draft, options);
  }
  if (options.spoke === "gmessages") {
    return sendGmessagesFromHub(draft, options);
  }
  return {
    ok: false,
    refused: true,
    sent: false,
    reason: "TODO: phase 1 spoke send is not implemented (existing Gmail/X connectors later)",
  };
}

async function sendTelegramFromHub(
  draft: SiDraft,
  options: SpokeSendOptions,
): Promise<SpokeSendResult> {
  const extra = options.telegram ?? {};
  const vercel = extra.isVercel ?? isVercelRuntime();
  if (vercel || !options.db) {
    return {
      ok: false,
      refused: true,
      sent: false,
      code: TELEGRAM_SEND_NEEDS_MONTAUK,
      wall: "needs_montauk",
      reason:
        "TELEGRAM_SEND_NEEDS_MONTAUK: telegram send is Montauk-only (user-session MTProto). "
        + "Vercel/CI must never invent a session. On Montauk: npm run telegram:send -- --draft <id>.",
    };
  }
  const result: TelegramSendResult = await sendTelegram({
    ...extra,
    db: options.db,
    draft,
    isVercel: vercel,
  });
  return {
    ok: result.ok,
    refused: result.refused,
    sent: result.sent,
    reason: result.reason,
    code: result.ok ? undefined : result.code,
    wall: result.ok ? undefined : result.wall,
  };
}

async function sendGmessagesFromHub(
  draft: SiDraft,
  options: SpokeSendOptions,
): Promise<SpokeSendResult> {
  const extra = options.gmessages ?? {};
  const vercel = extra.isVercel ?? isVercelRuntime();
  if (vercel || !options.db) {
    return {
      ok: false,
      refused: true,
      sent: false,
      code: GMESSAGES_SEND_NEEDS_MONTAUK,
      wall: "needs_montauk",
      reason:
        "GMESSAGES_SEND_NEEDS_MONTAUK: gmessages send is Montauk-only (paired Chrome profile). "
        + "Vercel/CI must never open Chrome. On Montauk: npm run gmessages:send -- --draft <id>.",
    };
  }
  const result: GmessagesSendResult = await sendGmessages({
    ...extra,
    db: options.db,
    draft,
    isVercel: vercel,
  });
  return {
    ok: result.ok,
    refused: result.refused,
    sent: result.sent,
    reason: result.reason,
    code: result.ok ? undefined : result.code,
    wall: result.ok ? undefined : result.wall,
  };
}

export type SpokeSender = (draft: SiDraft) => Promise<SpokeSendResult>;
