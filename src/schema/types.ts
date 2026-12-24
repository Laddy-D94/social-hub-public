export const SPOKES = ["gmail", "x", "telegram", "gmessages", "android_notif"] as const;
export type Spoke = (typeof SPOKES)[number];

export const ACCOUNT_STATUSES = ["active", "paused", "needs_reauth", "disabled"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const THREAD_STATUSES = ["open", "muted", "archived", "spam"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export const LANES = ["social", "job", "noise"] as const;
export type Lane = (typeof LANES)[number];

export const DIRECTIONS = ["in", "out"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const DRAFT_STATUSES = [
  "pending_review",
  "approved",
  "rejected",
  "sending",
  "sent",
  "failed",
  "cancelled",
] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

export const DRAFT_AUTHORS = ["social_desk", "laine", "system"] as const;
export type DraftAuthor = (typeof DRAFT_AUTHORS)[number];

export const ACTORS = ["spoke", "social_desk", "laine", "system"] as const;
export type Actor = (typeof ACTORS)[number];

export const ENTITY_TYPES = ["thread", "message", "draft", "account"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const ACTIONS = [
  "account.connected",
  "account.needs_reauth",
  "inbound.received",
  "thread.marked",
  "draft.upserted",
  "draft.send_requested",
  "draft.approved",
  "draft.rejected",
  "outbound.sending",
  "outbound.sent",
  "outbound.failed",
  "rule.applied",
  "spoke.sync_ok",
  "spoke.sync_error",
] as const;
export type ActionName = (typeof ACTIONS)[number];

export type SiAccount = {
  id: string;
  spoke: Spoke;
  external_account_key: string;
  handle: string | null;
  display_name: string | null;
  status: AccountStatus;
  meta_json: string | null;
  created_at: number;
  updated_at: number;
};

export type SiThread = {
  id: string;
  account_id: string;
  spoke_thread_key: string;
  title: string | null;
  participants_json: string | null;
  status: ThreadStatus;
  lane: Lane;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
  unread_count: number;
  tags_json: string | null;
  created_at: number;
  updated_at: number;
};

export type SiMessage = {
  id: string;
  thread_id: string;
  account_id: string;
  direction: Direction;
  spoke_message_key: string;
  sender_handle: string | null;
  body_text: string | null;
  body_html: string | null;
  attachments_json: string | null;
  sent_at: number | null;
  received_at: number | null;
  draft_id: string | null;
  raw_ref: string | null;
  created_at: number;
};

export type SiDraft = {
  id: string;
  thread_id: string;
  account_id: string;
  in_reply_to_message_id: string | null;
  body_text: string;
  status: DraftStatus;
  created_by: DraftAuthor;
  review_note: string | null;
  approved_at: number | null;
  approved_by: string | null;
  send_requested_at: number | null;
  spoke_send_result_json: string | null;
  created_at: number;
  updated_at: number;
};

export type SiAction = {
  id: string;
  action: ActionName | string;
  entity_type: EntityType | null;
  entity_id: string | null;
  account_id: string | null;
  payload_json: string | null;
  actor: Actor;
  created_at: number;
};

export type SiInboxRule = {
  id: string;
  spoke: Spoke | null;
  name: string;
  enabled: number;
  priority: number;
  match_json: string;
  action: "lane" | "drop";
  lane: Lane | null;
  created_at: number;
  updated_at: number;
};

export type InboxRuleMatch = {
  labels?: string[];
  from_hosts?: string[];
  from_contains?: string[];
  subject_contains?: string[];
  keywords?: string[];
};

export type Participant = {
  handle?: string;
  display_name?: string;
  role?: "self" | "peer" | "other";
};
