import type { Participant } from "../../schema/types.ts";
import type { CanonicalInbound } from "../../normalize/canonical.ts";
import type {
  GmessagesAccountRef,
  GmessagesConnectorMessage,
  GmessagesConversation,
  GmessagesFixture,
  GmessagesParticipant,
} from "./types.ts";

export function mapGmessagesFixture(fixture: GmessagesFixture): CanonicalInbound[] {
  const items = collectItems(fixture);
  if (items.length === 0) {
    throw new Error(
      "gmessages fixture requires message, messages, conversation.messages, or conversations",
    );
  }
  return items.map(({ message, conversation }) =>
    mapGmessagesMessage(fixture.account, message, conversation),
  );
}

export function mapGmessagesMessage(
  account: GmessagesAccountRef,
  message: GmessagesConnectorMessage,
  conversation?: GmessagesConversation,
): CanonicalInbound {
  const conversationId = resolveConversationId(message, conversation);
  const messageId = resolveMessageId(message);
  const sender = resolveSender(message);
  const senderHandle = handleOf(sender) || "unknown";
  const outbound = isOutbound(message, account, sender);
  const body = message.text ?? message.body ?? message.snippet;
  const createdAt = parseGmessagesDate(message.timestamp ?? message.created_at ?? message.ts);
  const title = fixtureTitle(message, conversation, body, conversationId);
  const selfHandle = account.handle ?? account.external_account_key;

  return {
    spoke: "gmessages",
    externalAccountKey: account.external_account_key,
    accountHandle: account.handle,
    accountDisplayName: account.display_name,
    spokeThreadKey: conversationId,
    spokeMessageKey: `${conversationId}:${messageId}`,
    title,
    participants: uniqueParticipants([
      { handle: selfHandle, display_name: account.display_name, role: "self" },
      {
        handle: senderHandle,
        display_name: displayNameOf(sender),
        role: outbound ? "self" : "peer",
      },
      ...(conversation?.participants ?? []).map((peer) => ({
        handle: handleOf(peer),
        display_name: displayNameOf(peer),
        role: "peer" as const,
      })),
    ]),
    direction: outbound ? "out" : "in",
    senderHandle,
    bodyText: body,
    attachments: message.attachments?.map((att) => ({
      filename: att.filename ?? att.file_name,
      mime_type: att.mime_type,
      type: att.type,
    })),
    sentAt: outbound ? createdAt : undefined,
    receivedAt: outbound ? undefined : createdAt,
    from: senderHandle,
    subject: title,
  };
}

function collectItems(
  fixture: GmessagesFixture,
): Array<{ message: GmessagesConnectorMessage; conversation?: GmessagesConversation }> {
  if (fixture.conversation?.messages?.length) {
    return fixture.conversation.messages.map((message) => ({
      message,
      conversation: fixture.conversation,
    }));
  }
  if (fixture.conversations?.length) {
    return fixture.conversations.flatMap((conversation) =>
      (conversation.messages ?? []).map((message) => ({ message, conversation })),
    );
  }
  if (fixture.messages?.length) {
    return fixture.messages.map((message) => ({
      message,
      conversation: fixture.conversation,
    }));
  }
  if (fixture.message) {
    return [{ message: fixture.message, conversation: fixture.conversation }];
  }
  return [];
}

function resolveConversationId(
  message: GmessagesConnectorMessage,
  conversation?: GmessagesConversation,
): string {
  if (message.conversationId) return String(message.conversationId);
  if (message.conversation_id) return String(message.conversation_id);
  if (conversation?.id) return String(conversation.id);
  if (conversation?.conversationId) return String(conversation.conversationId);
  if (conversation?.conversation_id) return String(conversation.conversation_id);
  return resolveMessageId(message);
}

function resolveMessageId(message: GmessagesConnectorMessage): string {
  if (message.id != null) return String(message.id);
  if (message.messageId != null) return String(message.messageId);
  if (message.message_id != null) return String(message.message_id);
  throw new Error("gmessages message requires id, messageId, or message_id");
}

function resolveSender(message: GmessagesConnectorMessage): GmessagesParticipant | undefined {
  if (typeof message.sender === "string") {
    return { phone: message.sender };
  }
  if (message.sender) return message.sender;
  if (message.senderPhone) return { phone: message.senderPhone };
  if (message.sender_phone) return { phone: message.sender_phone };
  return undefined;
}

function isOutbound(
  message: GmessagesConnectorMessage,
  account: GmessagesAccountRef,
  sender: GmessagesParticipant | undefined,
): boolean {
  if (message.outbound === true || message.outgoing === true) return true;
  if (message.incoming === true || message.isIncoming === true) return false;
  if (message.direction === "out" || message.direction === "outgoing") return true;
  if (message.direction === "in" || message.direction === "incoming") return false;
  const senderKey = normalizePhone(handleOf(sender));
  const self = normalizePhone(account.external_account_key);
  if (senderKey && self && senderKey === self) return true;
  const handle = normalizePhone(account.handle ?? "");
  return Boolean(handle && senderKey && handle === senderKey);
}

function handleOf(peer: GmessagesParticipant | undefined): string {
  if (!peer) return "";
  return peer.phone ?? peer.phoneNumber ?? peer.phone_number ?? "";
}

function displayNameOf(peer: GmessagesParticipant | undefined): string | undefined {
  if (!peer) return undefined;
  return peer.name ?? peer.displayName ?? peer.display_name;
}

function fixtureTitle(
  message: GmessagesConnectorMessage,
  conversation: GmessagesConversation | undefined,
  body: string | undefined,
  conversationId: string,
): string | undefined {
  if (conversation?.title) return conversation.title;
  if (conversation?.name) return conversation.name;
  const senderName = displayNameOf(resolveSender(message));
  if (senderName) return senderName;
  if (body) return excerpt(body);
  return `sms:${conversationId}`;
}

function excerpt(text: string): string {
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function parseGmessagesDate(value: string | number | undefined): number | undefined {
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

function normalizePhone(value: string): string {
  return value.replace(/[^\d+]/g, "");
}

function uniqueParticipants(items: Participant[]): Participant[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = normalizePhone(item.handle ?? "") || (item.handle ?? "").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
