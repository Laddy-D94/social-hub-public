import type { Direction, Participant, Spoke } from "../schema/types.ts";

export type CanonicalInbound = {
  spoke: Spoke;
  externalAccountKey: string;
  accountHandle?: string;
  accountDisplayName?: string;
  spokeThreadKey: string;
  spokeMessageKey: string;
  title?: string;
  participants: Participant[];
  direction: Direction;
  senderHandle?: string;
  bodyText?: string;
  bodyHtml?: string;
  attachments?: unknown[];
  sentAt?: number;
  receivedAt?: number;
  labels?: string[];
  subject?: string;
  from?: string;
  rawRef?: string;
};
