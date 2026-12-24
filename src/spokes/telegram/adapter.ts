import type { Participant } from "../../schema/types.ts";
import type { CanonicalInbound } from "../../normalize/canonical.ts";
import type {
  TelegramAccountRef,
  TelegramConnectorMessage,
  TelegramFixture,
  TelegramPeer,
} from "./types.ts";

export function mapTelegramFixture(fixture: TelegramFixture): CanonicalInbound[] {
  const messages = collectMessages(fixture);
  if (messages.length === 0) {
    throw new Error("telegram fixture requires message, messages, or dialog.messages");
  }
  const fallbackChatId = fixture.dialog?.id != null ? String(fixture.dialog.id) : undefined;
  return messages.map((message) => mapTelegramMessage(fixture.account, message, fallbackChatId));
}

export function mapTelegramMessage(
  account: TelegramAccountRef,
  message: TelegramConnectorMessage,
  fallbackChatId?: string,
): CanonicalInbound {
  const chatId = resolveChatId(message, fallbackChatId);
  const sender = resolveSender(message);
  const senderHandle = handleOf(sender) || peerKey(sender) || "unknown";
  const outbound = isOutbound(message, account, sender);
  const body = message.text ?? message.message ?? message.caption;
  const createdAt = parseTelegramDate(message.date);
  const title = fixtureTitle(message, body, chatId);
  const selfHandle = account.handle ?? account.external_account_key;

  return {
    spoke: "telegram",
    externalAccountKey: account.external_account_key,
    accountHandle: account.handle,
    accountDisplayName: account.display_name,
    spokeThreadKey: chatId,
    spokeMessageKey: `${chatId}:${String(message.id)}`,
    title,
    participants: uniqueParticipants([
      { handle: selfHandle, display_name: account.display_name, role: "self" },
      {
        handle: senderHandle,
        display_name: displayNameOf(sender),
        role: outbound ? "self" : "peer",
      },
    ]),
    direction: outbound ? "out" : "in",
    senderHandle,
    bodyText: body,
    attachments: message.media
      ? [{
          filename: message.media.file_name ?? message.media.filename,
          mime_type: message.media.mime_type,
          type: message.media.type,
        }]
      : undefined,
    sentAt: outbound ? createdAt : undefined,
    receivedAt: outbound ? undefined : createdAt,
    from: senderHandle,
    subject: title,
  };
}

function collectMessages(fixture: TelegramFixture): TelegramConnectorMessage[] {
  if (fixture.dialog?.messages?.length) return fixture.dialog.messages;
  if (fixture.messages?.length) return fixture.messages;
  if (fixture.message) return [fixture.message];
  return [];
}

function resolveChatId(message: TelegramConnectorMessage, fallback?: string): string {
  if (message.chat_id != null) return String(message.chat_id);
  if (message.chat?.id != null) return String(message.chat.id);
  const fromPeer = peerKey(message.peer_id);
  if (fromPeer) return fromPeer;
  if (fallback) return fallback;
  return String(message.id);
}

function resolveSender(message: TelegramConnectorMessage): TelegramPeer | undefined {
  if (message.from_user) return message.from_user;
  if (message.sender) return message.sender;
  if (message.chat && (message.out === true || message.outgoing === true) === false) {
    if (typeof message.from_id !== "object" || message.from_id == null) {
      return message.chat;
    }
  }
  if (typeof message.from_id === "object" && message.from_id) return message.from_id;
  if (typeof message.peer_id === "object" && message.peer_id) return message.peer_id;
  if (message.from_id != null && typeof message.from_id !== "object") {
    return { id: message.from_id };
  }
  return message.chat;
}

function isOutbound(
  message: TelegramConnectorMessage,
  account: TelegramAccountRef,
  sender: TelegramPeer | undefined,
): boolean {
  if (message.out === true || message.outgoing === true) return true;
  if (message.out === false || message.outgoing === false) return false;
  const senderKey = peerKey(sender);
  const self = account.external_account_key.replace(/^tg:/, "");
  if (senderKey && senderKey === self) return true;
  const handle = (account.handle ?? "").replace(/^@/, "").toLowerCase();
  const senderHandle = handleOf(sender).replace(/^@/, "").toLowerCase();
  return Boolean(handle && senderHandle && handle === senderHandle);
}

function peerKey(peer: string | number | TelegramPeer | undefined): string {
  if (peer == null) return "";
  if (typeof peer === "string" || typeof peer === "number") return String(peer);
  if (peer.user_id != null) return String(peer.user_id);
  if (peer.chat_id != null) return String(peer.chat_id);
  if (peer.channel_id != null) return String(peer.channel_id);
  if (peer.id != null) return String(peer.id);
  return "";
}

function handleOf(peer: TelegramPeer | undefined): string {
  if (!peer) return "";
  if (peer.username) return peer.username;
  return peerKey(peer);
}

function displayNameOf(peer: TelegramPeer | undefined): string | undefined {
  if (!peer) return undefined;
  if (peer.title) return peer.title;
  const name = [peer.first_name, peer.last_name].filter(Boolean).join(" ").trim();
  return name || undefined;
}

function fixtureTitle(
  message: TelegramConnectorMessage,
  body: string | undefined,
  chatId: string,
): string | undefined {
  const chatTitle = message.chat?.title ?? displayNameOf(message.chat);
  if (chatTitle) return chatTitle;
  if (body) return excerpt(body);
  return `tg:${chatId}`;
}

function excerpt(text: string): string {
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function parseTelegramDate(value: string | number | undefined): number | undefined {
  if (value == null) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return value < 1e12 ? value * 1000 : value;
  }
  const iso = Date.parse(value);
  if (Number.isFinite(iso)) return iso;
  const asUnix = Number(value);
  if (Number.isFinite(asUnix)) {
    return asUnix < 1e12 ? asUnix * 1000 : asUnix;
  }
  return undefined;
}

function uniqueParticipants(items: Participant[]): Participant[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = (item.handle ?? "").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
