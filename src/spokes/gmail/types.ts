/**
 * Already-fetched Gmail payloads from the existing Gmail connector
 * (get_message / get_thread) plus the classic Gmail API users.messages shape.
 * No live scrape — adapters only consume these JSON objects.
 */

export type GmailConnectorAttachment = {
  attachment_id?: string;
  filename?: string;
  mime_type?: string;
  size?: number;
};

export type GmailConnectorMessage = {
  id: string;
  threadId?: string;
  thread_id?: string;
  snippet?: string;
  subject?: string;
  sender?: string;
  from?: string;
  to_recipients?: string[];
  cc_recipients?: string[];
  bcc_recipients?: string[];
  date?: string;
  label_ids?: string[];
  labelIds?: string[];
  plaintext_body?: string;
  html_body?: string;
  attachment_ids?: string[];
  attachments?: GmailConnectorAttachment[];
  internalDate?: string | number;
};

export type GmailApiHeader = { name?: string; value?: string };

export type GmailApiPart = {
  mimeType?: string;
  filename?: string;
  headers?: GmailApiHeader[];
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailApiPart[];
};

/** Classic Gmail API users.messages.get payload. */
export type GmailApiMessage = {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailApiPart;
};

export type GmailAccountRef = {
  external_account_key: string;
  handle?: string;
  display_name?: string;
};

export type GmailFixture = {
  spoke?: "gmail";
  account: GmailAccountRef;
  message?: GmailConnectorMessage | GmailApiMessage;
  thread?: {
    id: string;
    messages: Array<GmailConnectorMessage | GmailApiMessage>;
  };
};
