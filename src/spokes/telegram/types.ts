/**
 * Already-fetched Telegram user-session payloads (Telethon / Pyrogram
 * dialog + message JSON). Inbox spoke — not Bot API.
 *
 * No live scrape and no GramJS/Telethon client in this slice.
 * Adapters only consume these JSON objects, same as Gmail/X.
 */

export type TelegramAccountRef = {
  external_account_key: string;
  handle?: string;
  display_name?: string;
};

export type TelegramPeer = {
  id?: string | number;
  user_id?: string | number;
  chat_id?: string | number;
  channel_id?: string | number;
  _?: string;
  type?: "user" | "chat" | "channel" | "private" | "group" | "supergroup" | "bot";
  username?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
};

export type TelegramMediaRef = {
  type?: string;
  file_name?: string;
  filename?: string;
  mime_type?: string;
};

/** Telethon Message.to_dict / Pyrogram Message / hub fixture message. */
export type TelegramConnectorMessage = {
  id: string | number;
  chat_id?: string | number;
  peer_id?: string | number | TelegramPeer;
  from_id?: string | number | TelegramPeer;
  from_user?: TelegramPeer;
  chat?: TelegramPeer;
  sender?: TelegramPeer;
  text?: string;
  message?: string;
  caption?: string;
  date?: string | number;
  out?: boolean;
  outgoing?: boolean;
  media?: TelegramMediaRef;
};

export type TelegramFixture = {
  spoke?: "telegram";
  account: TelegramAccountRef;
  message?: TelegramConnectorMessage;
  messages?: TelegramConnectorMessage[];
  dialog?: {
    id: string | number;
    title?: string;
    messages: TelegramConnectorMessage[];
  };
};
