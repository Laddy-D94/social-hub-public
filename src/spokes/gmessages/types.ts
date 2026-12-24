/**
 * Already-fetched Google Messages for Web payloads (conversation +
 * message JSON a Playwright/DOM scrape of messages.google.com
 * emits). Inbox spoke — live pairing (QR wait) is not implemented.
 *
 * Adapters only consume these JSON objects, same as Gmail/X/Telegram.
 * Do not invent cookies or open Chromium here.
 */

export type GmessagesAccountRef = {
  external_account_key: string;
  handle?: string;
  display_name?: string;
};

export type GmessagesParticipant = {
  phone?: string;
  phoneNumber?: string;
  phone_number?: string;
  name?: string;
  displayName?: string;
  display_name?: string;
};

export type GmessagesMediaRef = {
  type?: string;
  filename?: string;
  file_name?: string;
  mime_type?: string;
};

/** Hub fixture / future Playwright scrape message. */
export type GmessagesConnectorMessage = {
  id?: string | number;
  messageId?: string | number;
  message_id?: string | number;
  conversationId?: string;
  conversation_id?: string;
  text?: string;
  body?: string;
  snippet?: string;
  timestamp?: string | number;
  created_at?: string | number;
  ts?: string | number;
  incoming?: boolean;
  isIncoming?: boolean;
  outbound?: boolean;
  outgoing?: boolean;
  direction?: "in" | "out" | "incoming" | "outgoing";
  sender?: GmessagesParticipant | string;
  senderPhone?: string;
  sender_phone?: string;
  attachments?: GmessagesMediaRef[];
};

export type GmessagesConversation = {
  id?: string;
  conversationId?: string;
  conversation_id?: string;
  title?: string;
  name?: string;
  participants?: GmessagesParticipant[];
  messages?: GmessagesConnectorMessage[];
};

export type GmessagesFixture = {
  spoke?: "gmessages";
  account: GmessagesAccountRef;
  message?: GmessagesConnectorMessage;
  messages?: GmessagesConnectorMessage[];
  conversation?: GmessagesConversation;
  conversations?: GmessagesConversation[];
};
