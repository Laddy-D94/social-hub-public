import type { CanonicalInbound } from "../../normalize/canonical.ts";
import type {
  GmailAccountRef,
  GmailApiMessage,
  GmailApiPart,
  GmailConnectorMessage,
  GmailFixture,
} from "./types.ts";

export function isGmailApiMessage(
  message: GmailConnectorMessage | GmailApiMessage,
): message is GmailApiMessage {
  return "payload" in message && message.payload != null;
}

export function mapGmailFixture(fixture: GmailFixture): CanonicalInbound[] {
  if (fixture.thread?.messages?.length) {
    return fixture.thread.messages.map((message) =>
      mapGmailMessage(fixture.account, message, fixture.thread?.id),
    );
  }
  if (!fixture.message) {
    throw new Error("gmail fixture requires message or thread.messages");
  }
  return [mapGmailMessage(fixture.account, fixture.message, fixture.thread?.id)];
}

export function mapGmailMessage(
  account: GmailAccountRef,
  message: GmailConnectorMessage | GmailApiMessage,
  fallbackThreadId?: string,
): CanonicalInbound {
  if (isGmailApiMessage(message)) {
    return mapGmailApiMessage(account, message, fallbackThreadId);
  }
  return mapGmailConnectorMessage(account, message, fallbackThreadId);
}

function mapGmailConnectorMessage(
  account: GmailAccountRef,
  message: GmailConnectorMessage,
  fallbackThreadId?: string,
): CanonicalInbound {
  const sender = message.sender ?? message.from ?? "";
  const senderHandle = extractEmail(sender) ?? sender;
  const subject = message.subject ?? message.snippet ?? "";
  const labels = message.label_ids ?? message.labelIds ?? [];
  const threadKey = message.threadId ?? message.thread_id ?? fallbackThreadId ?? message.id;
  const receivedAt = parseDateMs(message.date) ?? parseInternalDate(message.internalDate);
  const recipients = [
    ...(message.to_recipients ?? []),
    ...(message.cc_recipients ?? []),
  ].map((value) => extractEmail(value) ?? value);

  return {
    spoke: "gmail",
    externalAccountKey: account.external_account_key,
    accountHandle: account.handle ?? account.external_account_key,
    accountDisplayName: account.display_name,
    spokeThreadKey: threadKey,
    spokeMessageKey: message.id,
    title: subject || undefined,
    participants: uniqueParticipants([
      { handle: account.handle ?? account.external_account_key, role: "self" },
      { handle: senderHandle, display_name: displayName(sender), role: "peer" },
      ...recipients.map((handle) => ({ handle, role: "other" as const })),
    ]),
    direction: isSelf(senderHandle, account) ? "out" : "in",
    senderHandle,
    bodyText: message.plaintext_body ?? message.snippet,
    bodyHtml: message.html_body,
    attachments: (message.attachments ?? []).map((att) => ({
      filename: att.filename,
      mime_type: att.mime_type,
      attachment_id: att.attachment_id,
      size: att.size,
    })),
    sentAt: isSelf(senderHandle, account) ? receivedAt : undefined,
    receivedAt: isSelf(senderHandle, account) ? undefined : receivedAt,
    labels,
    subject,
    from: sender,
  };
}

function mapGmailApiMessage(
  account: GmailAccountRef,
  message: GmailApiMessage,
  fallbackThreadId?: string,
): CanonicalInbound {
  const headers = message.payload?.headers ?? [];
  const subject = header(headers, "subject") ?? message.snippet ?? "";
  const from = header(headers, "from") ?? "";
  const to = splitAddresses(header(headers, "to"));
  const cc = splitAddresses(header(headers, "cc"));
  const senderHandle = extractEmail(from) ?? from;
  const receivedAt = parseInternalDate(message.internalDate);
  const { text, html } = extractBodies(message.payload);

  return {
    spoke: "gmail",
    externalAccountKey: account.external_account_key,
    accountHandle: account.handle ?? account.external_account_key,
    accountDisplayName: account.display_name,
    spokeThreadKey: message.threadId ?? fallbackThreadId ?? message.id,
    spokeMessageKey: message.id,
    title: subject || undefined,
    participants: uniqueParticipants([
      { handle: account.handle ?? account.external_account_key, role: "self" },
      { handle: senderHandle, display_name: displayName(from), role: "peer" },
      ...[...to, ...cc].map((handle) => ({ handle, role: "other" as const })),
    ]),
    direction: isSelf(senderHandle, account) ? "out" : "in",
    senderHandle,
    bodyText: text ?? message.snippet,
    bodyHtml: html,
    attachments: listAttachments(message.payload).map((filename) => ({ filename })),
    sentAt: isSelf(senderHandle, account) ? receivedAt : undefined,
    receivedAt: isSelf(senderHandle, account) ? undefined : receivedAt,
    labels: message.labelIds ?? [],
    subject,
    from,
  };
}

function header(headers: Array<{ name?: string; value?: string }>, name: string): string | undefined {
  const found = headers.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return found?.value;
}

function extractBodies(part: GmailApiPart | undefined): { text?: string; html?: string } {
  if (!part) return {};
  const mime = part.mimeType ?? "";
  if (mime === "text/plain" && part.body?.data) {
    return { text: decodeB64(part.body.data) };
  }
  if (mime === "text/html" && part.body?.data) {
    return { html: decodeB64(part.body.data) };
  }
  const collected = { text: undefined as string | undefined, html: undefined as string | undefined };
  for (const child of part.parts ?? []) {
    const nested = extractBodies(child);
    collected.text ??= nested.text;
    collected.html ??= nested.html;
  }
  return collected;
}

function listAttachments(part: GmailApiPart | undefined, acc: string[] = []): string[] {
  if (!part) return acc;
  if (part.filename) acc.push(part.filename);
  for (const child of part.parts ?? []) listAttachments(child, acc);
  return acc;
}

function decodeB64(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function parseDateMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseInternalDate(value: string | number | undefined): number | undefined {
  if (value == null) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return parseDateMs(String(value));
  return n < 1e12 ? n : n;
}

function extractEmail(value: string): string | undefined {
  const match = value.match(/<([^>]+)>/) ?? value.match(/(\S+@\S+)/);
  return match?.[1]?.trim().toLowerCase();
}

function displayName(value: string): string | undefined {
  const match = value.match(/^\s*"?([^"<]+)"?\s*</);
  const name = match?.[1]?.trim();
  return name || undefined;
}

function splitAddresses(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => extractEmail(part) ?? part.trim())
    .filter(Boolean);
}

function isSelf(senderHandle: string, account: GmailAccountRef): boolean {
  const self = (account.handle ?? account.external_account_key).toLowerCase();
  return senderHandle.toLowerCase() === self || senderHandle.toLowerCase() === account.external_account_key.toLowerCase();
}

function uniqueParticipants(
  items: Array<{ handle?: string; display_name?: string; role?: "self" | "peer" | "other" }>,
) {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = (item.handle ?? "").toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
