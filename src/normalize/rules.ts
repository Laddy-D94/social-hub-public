import type { Client } from "@libsql/client";
import { asRule } from "../db/rows.ts";
import type { InboxRuleMatch, Lane, SiInboxRule, Spoke } from "../schema/types.ts";
import type { CanonicalInbound } from "./canonical.ts";

export type RuleDecision =
  | { kind: "keep"; lane: Lane; rule?: SiInboxRule }
  | { kind: "drop"; rule: SiInboxRule };

export async function loadEnabledRules(db: Client, spoke: Spoke): Promise<SiInboxRule[]> {
  const result = await db.execute({
    sql: `SELECT * FROM si_inbox_rules
          WHERE enabled = 1 AND (spoke IS NULL OR spoke = ?)
          ORDER BY priority ASC, name ASC`,
    args: [spoke],
  });
  return result.rows.map(asRule);
}

export function applyRules(item: CanonicalInbound, rules: SiInboxRule[]): RuleDecision {
  for (const rule of rules) {
    if (!matches(item, parseMatch(rule.match_json))) continue;
    if (rule.action === "drop") {
      return { kind: "drop", rule };
    }
    return { kind: "keep", lane: rule.lane ?? "social", rule };
  }
  return { kind: "keep", lane: "social" };
}

function parseMatch(raw: string): InboxRuleMatch {
  try {
    return JSON.parse(raw) as InboxRuleMatch;
  } catch {
    return {};
  }
}

function matches(item: CanonicalInbound, match: InboxRuleMatch): boolean {
  const labels = (item.labels ?? []).map((l) => l.toUpperCase());
  if (match.labels?.some((label) => labels.includes(label.toUpperCase()))) {
    return true;
  }

  const from = (item.from ?? item.senderHandle ?? "").toLowerCase();
  if (match.from_hosts?.some((host) => from.includes(`@${host.toLowerCase()}`) || from.endsWith(host.toLowerCase()))) {
    return true;
  }
  if (match.from_contains?.some((needle) => from.includes(needle.toLowerCase()))) {
    return true;
  }

  const subject = (item.subject ?? item.title ?? "").toLowerCase();
  if (match.subject_contains?.some((needle) => subject.includes(needle.toLowerCase()))) {
    return true;
  }

  const haystack = `${subject} ${item.bodyText ?? ""}`.toLowerCase();
  if (match.keywords?.some((needle) => haystack.includes(needle.toLowerCase()))) {
    return true;
  }

  return false;
}
