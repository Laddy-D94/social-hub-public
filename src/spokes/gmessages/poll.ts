/**
 * Montauk-only Google Messages for Web poller.
 *
 * Launches Chromium with the persistent --user-data-dir profile, opens
 * messages.google.com/web, scrapes personal conversations via Playwright DOM,
 * and upserts through the existing gmessages adapter.
 *
 * Draft-only. Never sends. Never waits for a QR if already paired.
 * Missing profile or unpaired page → exit immediately (missing_profile / needs_pairing).
 * Never prints cookies, SID, HSID, or localStorage.
 */

import { ulid } from "ulid";
import type { Client } from "@libsql/client";
import { recordAction } from "../../schema/actions.ts";
import { upsertCanonical, type NormalizeResult } from "../../normalize/upsert.ts";
import { mapGmessagesFixture } from "./adapter.ts";
import {
  connectGmessages,
  GMESSAGES_API,
  readGmessagesConnectEnv,
  type GmessagesConnectEnv,
  type GmessagesConnectResult,
  type GmessagesWallKind,
} from "./connect.ts";
import {
  clickConversationRow,
  launchGmessagesPersistentContext,
} from "./browser.ts";
import {
  defaultGmessagesProfilePath,
  GMESSAGES_CONVERSATIONS_URL,
  GMESSAGES_TARGET,
  GMESSAGES_WEB_URL,
  gmessagesProfileExists,
  sanitizeGmessagesError,
} from "./profile-path.ts";
import {
  detectPairingFromSnapshot,
  isGmessagesListSettling,
  GMESSAGES_OTHER_SESSION_TEXT,
  GMESSAGES_EVALUATE_SOURCES,
  gmessagesEvaluateExpression,
  conversationsFromAccessibilityNames,
  dedupeScrapedMessages,
  isPersonalConversation,
  isRealConversation,
  isReservedConversationId,
  listRowPreviewText,
  sanitizeConversationHref,
  type GmessagesDomState,
  type GmessagesPairingSnapshot,
  type GmessagesScrapedConversation,
  type GmessagesScrapedMessage,
  type GmessagesSelectorCounts,
} from "./scrape.ts";
import type {
  GmessagesAccountRef,
  GmessagesConnectorMessage,
  GmessagesFixture,
  GmessagesParticipant,
} from "./types.ts";

export const DEFAULT_CONVERSATION_LIMIT = 50;
export const DEFAULT_MESSAGE_LIMIT = 30;
export const DEFAULT_GMESSAGES_ACCOUNT_KEY = "gmessages-web";
/** Do not emit GMESSAGES_EMPTY_SCRAPE sooner than this when conversations are visible. */
export const MIN_VISIBLE_SCRAPE_MS = 5_000;
/** Wait for a real list row (not Start-chat /conversations/new). */
export const LIST_READY_TIMEOUT_MS = 45_000;
const THREAD_PANE_TIMEOUT_MS = 12_000;

export type GmessagesPollSession = {
  gotoStart: () => Promise<void>;
  detectState: () => Promise<GmessagesDomState>;
  scrapeAccount?: () => Promise<GmessagesAccountRef | undefined>;
  listConversations: (limit: number) => Promise<GmessagesScrapedConversation[]>;
  readConversation: (
    conversation: GmessagesScrapedConversation,
    limit: number,
  ) => Promise<GmessagesScrapedMessage[]>;
  /** Pathname only in the live session. Never cookies / query. */
  currentUrl?: () => Promise<string>;
  selectorCounts?: () => Promise<GmessagesSelectorCounts>;
  close: () => Promise<void>;
};

export type GmessagesPollInput = {
  env?: GmessagesConnectEnv;
  profilePath?: string;
  db: Client;
  createSession?: (opts: {
    profilePath: string;
    headless: boolean;
  }) => Promise<GmessagesPollSession>;
  conversationLimit?: number;
  messageLimit?: number;
  profileExists?: (path: string) => boolean;
  resolveProfilePath?: (env: GmessagesConnectEnv) => string;
  headless?: boolean;
  /** Delay before the single empty-list re-list (default 15s). */
  emptyRetryMs?: number;
  account?: GmessagesAccountRef;
  /** Tests pass 0. Live default is MIN_VISIBLE_SCRAPE_MS. */
  minVisibleWaitMs?: number;
};

export type GmessagesEmptyScrapeDebug = {
  conversation_ids: string[];
  dropped_ids: string[];
  snippets_present: boolean[];
  hrefs: string[];
  open_url?: string;
  selectors_matched?: Omit<
    GmessagesSelectorCounts,
    "path" | "link_hrefs" | "shadow_walked" | "shadow_roots" | "open_shadow_roots" | "closed_shadow_hint" | "a11y_row_names"
  >;
  link_hrefs?: string[];
  shadow_walked?: boolean;
  open_shadow_roots?: number;
  closed_shadow_hint?: boolean;
  a11y_row_names?: number;
};

export type GmessagesPollSuccess = {
  ok: true;
  spoke: "gmessages";
  api: typeof GMESSAGES_API;
  target: typeof GMESSAGES_WEB_URL;
  draftOnly: true;
  sent: false;
  waitedForQr: false;
  playwrightLaunched: true;
  conversationsSeen: number;
  personalConversations: number;
  messagesSeen: number;
  inserted: number;
  duplicate: number;
  dropped: number;
  accountId?: string;
  spokeMessageKeys: string[];
};

export type GmessagesPollWall = GmessagesWallKind | "no_threads" | "phone_unreachable" | "other_session" | "partial_scrape";
export type GmessagesPollCode =
  | GmessagesConnectResult["code"]
  | "GMESSAGES_EMPTY_SCRAPE"
  | "GMESSAGES_PHONE_UNREACHABLE"
  | "GMESSAGES_OTHER_SESSION"
  | "GMESSAGES_PARTIAL_SCRAPE";

export type GmessagesPollFailure = {
  ok: false;
  spoke: "gmessages";
  api: typeof GMESSAGES_API;
  target: typeof GMESSAGES_TARGET | typeof GMESSAGES_WEB_URL;
  dryRun: true;
  hanging: false;
  waitedForQr: false;
  headedBrowserOpened: boolean;
  playwrightLaunched: boolean;
  chromiumLaunched: boolean;
  inventedCookies: false;
  sent: false;
  wall: GmessagesPollWall;
  code: GmessagesPollCode;
  reason: string;
  profilePath: string;
  alreadyWired: string[];
  humanMust: string[];
  mustNot: string[];
  elapsedMs: number;
  debug?: GmessagesEmptyScrapeDebug;
};

export type GmessagesPollResult = GmessagesPollSuccess | GmessagesPollFailure;

export function resolveGmessagesHeadless(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv.includes("--headed")) return false;
  if (argv.includes("--headless")) return true;
  const headed = env.GMESSAGES_HEADED?.trim().toLowerCase();
  if (headed === "1" || headed === "true") return false;
  const headless = env.GMESSAGES_HEADLESS?.trim().toLowerCase();
  if (headless === "1" || headless === "true") return true;
  return false;
}

export function readPositiveInt(raw: string | undefined): number | undefined {
  if (raw == null || !String(raw).trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** CLI `--conversations` wins, then `GMESSAGES_CONVERSATION_LIMIT`, then 50. */
export function resolveGmessagesConversationLimit(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit != null && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  return readPositiveInt(env.GMESSAGES_CONVERSATION_LIMIT) ?? DEFAULT_CONVERSATION_LIMIT;
}

/** CLI `--messages` wins, then `GMESSAGES_MESSAGE_LIMIT`, then 30. */
export function resolveGmessagesMessageLimit(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicit != null && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  return readPositiveInt(env.GMESSAGES_MESSAGE_LIMIT) ?? DEFAULT_MESSAGE_LIMIT;
}

export function pollConversationsToFixture(
  account: GmessagesAccountRef,
  bundles: Array<{
    conversation: GmessagesScrapedConversation;
    messages: GmessagesScrapedMessage[];
  }>,
): GmessagesFixture[] {
  const conversations: NonNullable<GmessagesFixture["conversations"]> = [];
  for (const bundle of bundles) {
    if (
      !isRealConversation(bundle.conversation)
      || isReservedConversationId(bundle.conversation.id)
      || /new(%26|&)/i.test(bundle.conversation.id)
      || (bundle.conversation.href ? isReservedConversationId(bundle.conversation.href) : false)
    ) {
      continue;
    }
    // Never persist preview-only rows: a list snippet has no timestamp and
    // re-keys an existing message. Skip the conversation instead.
    const rawMessages = bundle.messages.filter((message) => !isPreviewOnlyMessage(message));
    const messages = dedupeScrapedMessages(
      rawMessages.map((message) => ({
        ...message,
        conversationId: message.conversationId || bundle.conversation.id,
      })),
    );
    if (messages.length === 0) continue;
    conversations.push({
      id: bundle.conversation.id,
      conversationId: bundle.conversation.id,
      title: bundle.conversation.title,
      messages: messages.map((message) => toConnectorMessage(message, bundle.conversation)),
    });
  }
  if (conversations.length === 0) return [];
  return [{ spoke: "gmessages", account, conversations }];
}

export async function pollGmessages(input: GmessagesPollInput): Promise<GmessagesPollResult> {
  const started = Date.now();
  const env = input.env ?? readGmessagesConnectEnv();
  const resolvePath = input.resolveProfilePath
    ?? ((e: GmessagesConnectEnv) => e.profilePath?.trim() || defaultGmessagesProfilePath());
  const profilePath = input.profilePath?.trim() || resolvePath(env);
  const exists = input.profileExists ?? gmessagesProfileExists;
  const preflight = connectGmessages({
    dryRun: true,
    env,
    profileExists: exists,
    resolveProfilePath: () => profilePath,
  });

  if (env.cookies || env.cookieJson) {
    return failFromConnect(preflight, started, { launched: false });
  }
  if (!profilePath || !exists(profilePath)) {
    return failFromConnect(preflight, started, {
      launched: false,
      reason:
        "Messages Chrome profile is missing. On Montauk, use C:\\Users\\<user>\\.social-hub\\gmessages-chrome or GMESSAGES_PROFILE_PATH, pair headed at https://messages.google.com/web, then re-run npm run gmessages:poll. Poll does not create the dir, does not invent cookies, and does not wait for a QR.",
    });
  }

  const createSession = input.createSession ?? createPlaywrightSession;
  const headless = input.headless ?? resolveGmessagesHeadless();
  let session: GmessagesPollSession | undefined;
  try {
    session = await createSession({ profilePath, headless });
    await session.gotoStart();
    const state = await session.detectState();
    if (state === "other_session") {
      const base = failFromConnect(
        connectGmessages({
          dryRun: true,
          env,
          profileExists: () => true,
          resolveProfilePath: () => profilePath,
        }),
        started,
        {
          launched: true,
          reason: "Messages for Web is open in another tab or browser and the 'Use here' claim did not take. Poll does not send.",
        },
      );
      return { ...base, wall: "other_session", code: "GMESSAGES_OTHER_SESSION" };
    }
    if (state === "phone_unreachable") {
      const base = failFromConnect(
        connectGmessages({
          dryRun: true,
          env,
          profileExists: () => true,
          resolveProfilePath: () => profilePath,
        }),
        started,
        { launched: true, reason: phoneUnreachableReason() },
      );
      return { ...base, wall: "phone_unreachable", code: "GMESSAGES_PHONE_UNREACHABLE" };
    }
    if (state !== "paired") {
      return failFromConnect(
        connectGmessages({
          dryRun: true,
          env,
          profileExists: () => true,
          resolveProfilePath: () => profilePath,
        }),
        started,
        { launched: true, reason: unpairedReason() },
      );
    }

    const account = input.account
      ?? (await session.scrapeAccount?.())
      ?? accountFromEnv();
    const conversationLimit = resolveGmessagesConversationLimit(input.conversationLimit);
    const messageLimit = resolveGmessagesMessageLimit(input.messageLimit);
    const minVisibleWaitMs = input.minVisibleWaitMs ?? MIN_VISIBLE_SCRAPE_MS;
    let listed = await session.listConversations(conversationLimit);
    if (!listed.some(hasRealConversationId)) {
      // List shell only (e.g. "Main menu" / "Google" chrome rows): wait once, re-list.
      await new Promise((resolve) => setTimeout(resolve, input.emptyRetryMs ?? emptyListRetryMs()));
      listed = await session.listConversations(conversationLimit);
    }
    let conversations = listed.filter(isRealConversation);
    let personal = conversations.filter(isPersonalConversation);
    let droppedIds = listed.filter((row) => !isRealConversation(row)).map((row) => row.id);
    const bundles: Array<{
      conversation: GmessagesScrapedConversation;
      messages: GmessagesScrapedMessage[];
    }> = [];
    for (const conversation of personal) {
      const messages = await session.readConversation(conversation, messageLimit);
      bundles.push({ conversation, messages });
    }

    if (personal.length > 0 && bundles.every((bundle) => bundle.messages.length === 0)) {
      const refreshed = await session.listConversations(conversationLimit);
      const listedAgain = refreshed.length > 0 ? refreshed : listed;
      conversations = listedAgain.filter(isRealConversation);
      personal = conversations.filter(isPersonalConversation);
      droppedIds = listedAgain.filter((row) => !isRealConversation(row)).map((row) => row.id);
      const first = personal[0];
      if (first) {
        const prior = bundles.find((bundle) => bundle.conversation.id === first.id)?.conversation;
        const conversation = mergeConversation(prior ?? first, first);
        const messages = await session.readConversation(conversation, messageLimit);
        const idx = bundles.findIndex((bundle) => bundle.conversation.id === conversation.id);
        if (idx >= 0) bundles[idx] = { conversation, messages };
        else bundles.unshift({ conversation, messages });
      }
    }

    const opened = bundles.filter((bundle) => bundle.messages.some((m) => !isPreviewOnlyMessage(m))).length;
    if (opened > 0 && (bundles.length - opened) * 2 > bundles.length) {
      // Most conversations failed to open (phone dropping mid-run): save nothing.
      const base = failFromConnect(
        connectGmessages({
          dryRun: true,
          env,
          profileExists: () => true,
          resolveProfilePath: () => profilePath,
        }),
        started,
        {
          launched: true,
          reason: `Only ${opened}/${bundles.length} conversations opened; refusing to save a partial scrape. Poll does not send.`,
        },
      );
      return { ...base, wall: "partial_scrape", code: "GMESSAGES_PARTIAL_SCRAPE" };
    }

    const fixtures = pollConversationsToFixture(account, bundles);
    if (fixtures.length === 0) {
      return await emptyAfterHunt(preflight, started, profilePath, {
        conversations,
        personal,
        droppedIds,
        session,
        minVisibleWaitMs,
      });
    }

    const results: NormalizeResult[] = [];
    for (const fixture of fixtures) {
      const mapped = mapPollFixture(fixture).filter((item) => {
        const thread = item.spokeThreadKey ?? "";
        const key = item.spokeMessageKey ?? "";
        return !isReservedConversationId(thread)
          && !/new(%26|&)/i.test(thread)
          && !/new(%26|&)/i.test(key);
      });
      if (mapped.length === 0) {
        return await emptyAfterHunt(preflight, started, profilePath, {
          conversations,
          personal,
          droppedIds,
          session,
          minVisibleWaitMs,
        });
      }
      for (const item of mapped) {
        results.push(await upsertCanonical(input.db, item));
      }
    }

    const accountId = results.find((r) => r.account)?.account?.id;
    await writePollCursor(input.db, accountId, {
      polled_at: Date.now(),
      conversations: personal.length,
      messages: results.length,
    });
    await recordAction(input.db, {
      action: "spoke.sync_ok",
      actor: "spoke",
      entityType: accountId ? "account" : undefined,
      entityId: accountId,
      accountId,
      payload: {
        spoke: "gmessages",
        conversations: personal.length,
        inserted: results.filter((r) => r.inserted).length,
      },
    });

    return {
      ok: true,
      spoke: "gmessages",
      api: GMESSAGES_API,
      target: GMESSAGES_WEB_URL,
      draftOnly: true,
      sent: false,
      waitedForQr: false,
      playwrightLaunched: true,
      conversationsSeen: conversations.length,
      personalConversations: personal.length,
      messagesSeen: fixtures.reduce((n, fixture) => {
        const convos = fixture.conversations ?? [];
        return n + convos.reduce((m, conversation) => m + (conversation.messages?.length ?? 0), 0);
      }, 0),
      inserted: results.filter((r) => r.inserted).length,
      duplicate: results.filter((r) => !r.inserted && !r.dropped).length,
      dropped: results.filter((r) => r.dropped).length,
      accountId,
      spokeMessageKeys: results
        .map((r) => r.message?.spoke_message_key)
        .filter((key): key is string => Boolean(key)),
    };
  } catch (err) {
    throw new Error(sanitizeGmessagesError(err));
  } finally {
    try {
      await session?.close();
    } catch {
      // ignore
    }
  }
}

export async function createPlaywrightSession(opts: {
  profilePath: string;
  headless: boolean;
}): Promise<GmessagesPollSession> {
  // launchPersistentContext is Chromium --user-data-dir=opts.profilePath (see browser.ts).
  const { context, page } = await launchGmessagesPersistentContext(opts);
  const discovery = { a11yRowNames: 0, closedShadowHint: false };

  return {
    gotoStart: async () => {
      try {
        await page.goto(GMESSAGES_CONVERSATIONS_URL, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
      } catch {
        await page.goto(GMESSAGES_WEB_URL, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
      }
      await page.waitForTimeout(750);
    },
    detectState: async () => {
      // The web app bounces through splash / "Connecting" / transient routes before
      // settling, so sample for a bounded window instead of a single 750ms read.
      // Never waits for a QR scan: an unpaired page is reported at the deadline.
      let deadline = Date.now() + DETECT_SETTLE_MS;
      let state: GmessagesDomState = "needs_pairing";
      let settling = false;
      let claimed = false;
      let reloadedUnreachable = false;
      for (;;) {
        try {
          const snapshot = await page.evaluate(
            GMESSAGES_EVALUATE_SOURCES.pairingSnapshot,
          ) as GmessagesPairingSnapshot;
          state = detectPairingFromSnapshot(snapshot);
          // Paired only once a conversation shows or "Connecting" is gone.
          // The other-session dialog can appear seconds after the empty list shell,
          // so keep sampling until a conversation row shows (or the deadline).
          settling = state === "paired" && (isGmessagesListSettling(snapshot) || !snapshot.hasConversationItem);
          if (process.env.GMESSAGES_DEBUG_DETECT === "1") {
            console.error(JSON.stringify({ detect: state, settling, claimed, item: snapshot.hasConversationItem, list: snapshot.hasConversationList, path: (snapshot.url ?? "").replace(/^https:\/\/messages\.google\.com/, ""), other: GMESSAGES_OTHER_SESSION_TEXT.test(snapshot.bodyText ?? "") }));
          }
        } catch {
          // SPA navigated mid-evaluate (splash -> conversations); sample again.
        }
        if (state === "other_session" && !claimed) {
          // Laine-sealed: this profile owns Messages for Web. Click only the
          // dialog's "Use here" button, then keep settling.
          claimed = true;
          if (await claimGmessagesSession(page)) {
            deadline = Date.now() + DETECT_SETTLE_MS;
            continue;
          }
          return state;
        }
        if (state === "phone_unreachable" && !reloadedUnreachable) {
          reloadedUnreachable = true;
          await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
          await page.waitForTimeout(unreachableRetryMs());
          deadline = Date.now() + DETECT_SETTLE_MS;
          continue;
        }
        if (state === "phone_unreachable" && reloadedUnreachable) return state;
        if (state === "paired" && !settling) return state;
        // Still "Connecting" at the deadline: paired, let the empty-list retry decide.
        if (Date.now() >= deadline) return state;
        await page.waitForTimeout(1_000);
      }
    },
    listConversations: async (limit) => {
      const found = await settleConversationList(page, limit, discovery);
      return found;
    },
    readConversation: async (conversation, limit) => {
      const href = conversation.href
        ?? (conversation.id && !conversation.id.startsWith("title:")
          ? `${GMESSAGES_CONVERSATIONS_URL}/${encodeURIComponent(conversation.id)}`
          : undefined);
      if (href && /\/conversations\/[^/?#]+/.test(href)) {
        const url = href.startsWith("http")
          ? href
          : new URL(href, GMESSAGES_WEB_URL).toString();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => undefined);
      }
      await clickConversationRow(page, conversation);
      await page.waitForLoadState("networkidle", { timeout: THREAD_PANE_TIMEOUT_MS }).catch(() => undefined);
      await page.waitForSelector(
        "mws-text-message-part, mms-text-message-part, mws-message-wrapper, [aria-label*='said:'], [data-e2e-message-id], [data-message-id]",
        { timeout: THREAD_PANE_TIMEOUT_MS },
      ).catch(() => undefined);
      await page.waitForFunction(
        GMESSAGES_EVALUATE_SOURCES.messagesReady,
        undefined,
        { timeout: THREAD_PANE_TIMEOUT_MS },
      ).catch(() => undefined);
      await page.waitForTimeout(800);
      const raw = await page.evaluate(
        gmessagesEvaluateExpression(GMESSAGES_EVALUATE_SOURCES.messages, limit),
      ) as GmessagesScrapedMessage[];
      return dedupeScrapedMessages(
        (Array.isArray(raw) ? raw : []).map((message) => ({
          ...message,
          conversationId: message.conversationId || conversation.id,
        })),
      );
    },
    currentUrl: async () => {
      try {
        return new URL(page.url()).pathname;
      } catch {
        return String(page.url() ?? "").split("?")[0] ?? "";
      }
    },
    selectorCounts: async () => {
      const counts = await page.evaluate(
        GMESSAGES_EVALUATE_SOURCES.debugCounts,
      ) as GmessagesSelectorCounts;
      return {
        ...counts,
        a11y_row_names: discovery.a11yRowNames,
        closed_shadow_hint: counts.closed_shadow_hint || discovery.closedShadowHint,
        open_shadow_roots: counts.open_shadow_roots ?? counts.shadow_roots,
        shadow_walked: Boolean(counts.shadow_walked || (counts.open_shadow_roots ?? 0) > 0),
      };
    },
    close: async () => {
      await context.close();
    },
  };
}

type PageLike = import("playwright-core").Page;

/** Same list discovery poll uses (CSS frames, a11y names, locators, CDP pierce). */
export async function discoverGmessagesConversations(
  page: PageLike,
  limit = DEFAULT_CONVERSATION_LIMIT,
): Promise<GmessagesScrapedConversation[]> {
  return discoverConversations(page, limit, { a11yRowNames: 0, closedShadowHint: false });
}

async function settleConversationList(
  page: PageLike,
  limit: number,
  discovery: { a11yRowNames: number; closedShadowHint: boolean },
): Promise<GmessagesScrapedConversation[]> {
  const deadline = Date.now() + LIST_READY_TIMEOUT_MS;
  let lastCount = -1;
  let stableTicks = 0;
  let best: GmessagesScrapedConversation[] = [];
  while (Date.now() < deadline) {
    const merged = await discoverConversations(page, limit, discovery);
    if (merged.length > best.length) best = merged;
    if (merged.length > 0 && merged.length === lastCount) {
      stableTicks += 1;
      if (stableTicks >= 2) return merged.slice(0, limit);
    } else {
      stableTicks = 0;
      lastCount = merged.length;
    }
    await page.waitForTimeout(1_000);
  }
  return best.slice(0, limit);
}

async function discoverConversations(
  page: PageLike,
  limit: number,
  discovery: { a11yRowNames: number; closedShadowHint: boolean },
): Promise<GmessagesScrapedConversation[]> {
  const css = await evaluateConversationsOnFrames(page, limit);
  let merged = mergeConversationLists([], css.filter(isRealConversation));
  const a11y = await listFromAccessibility(page, limit);
  discovery.a11yRowNames = a11y.length;
  if (merged.length === 0) merged = mergeConversationLists(merged, a11y);
  if (merged.length === 0) {
    merged = mergeConversationLists(merged, await listFromLocators(page, limit));
  }
  if (merged.length === 0) {
    const cdp = await listFromCdpPierce(page, limit);
    discovery.closedShadowHint = cdp.closedHint || discovery.closedShadowHint;
    merged = mergeConversationLists(merged, cdp.conversations);
  }
  return merged.slice(0, limit);
}

async function evaluateConversationsOnFrames(
  page: PageLike,
  limit: number,
): Promise<GmessagesScrapedConversation[]> {
  const out: GmessagesScrapedConversation[] = [];
  for (const frame of page.frames()) {
    try {
      const rows = await frame.evaluate(
        gmessagesEvaluateExpression(GMESSAGES_EVALUATE_SOURCES.conversations, limit),
      ) as GmessagesScrapedConversation[];
      if (Array.isArray(rows)) out.push(...rows);
    } catch {
      // cross-origin / detached
    }
  }
  return out;
}

function mergeConversationLists(
  current: GmessagesScrapedConversation[],
  extra: GmessagesScrapedConversation[],
): GmessagesScrapedConversation[] {
  const seen = new Set(current.map((row) => row.id));
  const out = current.slice();
  for (const row of extra) {
    if (!isRealConversation(row) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

const A11Y_SKIP_ROLES = new Set([
  "button",
  "textbox",
  "searchbox",
  "heading",
  "navigation",
  "menuitem",
  "tab",
  "image",
  "img",
  "checkbox",
  "switch",
]);

function axString(value: { value?: unknown } | undefined): string {
  return value?.value != null ? String(value.value).replace(/\s+/g, " ").trim() : "";
}

async function listFromAccessibility(
  page: PageLike,
  limit: number,
): Promise<GmessagesScrapedConversation[]> {
  try {
    const client = await page.context().newCDPSession(page);
    try {
      await client.send("Accessibility.enable");
      const { nodes } = await client.send("Accessibility.getFullAXTree");
      const names: string[] = [];
      for (const node of nodes ?? []) {
        if (node.ignored) continue;
        const role = axString(node.role).toLowerCase();
        const name = axString(node.name);
        if (!name || A11Y_SKIP_ROLES.has(role)) continue;
        const rowLike = /^(listitem|option|row|link|cell|gridcell)$/.test(role)
          || /,\s*.+,/.test(name);
        if (rowLike) names.push(name);
      }
      return conversationsFromAccessibilityNames(names).slice(0, limit);
    } finally {
      await client.send("Accessibility.disable").catch(() => undefined);
      await client.detach().catch(() => undefined);
    }
  } catch {
    return [];
  }
}

async function listFromLocators(
  page: PageLike,
  limit: number,
): Promise<GmessagesScrapedConversation[]> {
  const names: string[] = [];
  const locators = [
    page.getByRole("listitem"),
    page.getByRole("option"),
    page.getByRole("row"),
  ];
  for (const loc of locators) {
    const count = await loc.count().catch(() => 0);
    const n = Math.min(count, limit);
    for (let i = 0; i < n; i += 1) {
      const item = loc.nth(i);
      const label = (await item.getAttribute("aria-label").catch(() => null))?.trim()
        || (await item.innerText().catch(() => "")).split("\n")[0]?.trim();
      if (label) names.push(label);
    }
    if (names.length > 0) break;
  }
  return conversationsFromAccessibilityNames(names).slice(0, limit);
}

async function listFromCdpPierce(
  page: PageLike,
  limit: number,
): Promise<{ conversations: GmessagesScrapedConversation[]; closedHint: boolean }> {
  try {
    const client = await page.context().newCDPSession(page);
    try {
      const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
      const names: string[] = [];
      const hrefs: string[] = [];
      let closedHint = false;
      walkCdpNode(root as CdpDomNode, names, hrefs, (hint) => {
        if (hint) closedHint = true;
      });
      const fromHref: GmessagesScrapedConversation[] = [];
      for (const href of hrefs) {
        if (isReservedConversationId(href)) continue;
        const id = href.match(/\/conversations\/([^/?#&]+)/i)?.[1];
        if (!id || isReservedConversationId(id)) continue;
        fromHref.push({ id, href, isGroup: false });
      }
      const fromNames = conversationsFromAccessibilityNames(names);
      return {
        conversations: mergeConversationLists(fromHref, fromNames).slice(0, limit),
        closedHint,
      };
    } finally {
      await client.detach().catch(() => undefined);
    }
  } catch {
    return { conversations: [], closedHint: false };
  }
}

type CdpDomNode = {
  nodeName?: string;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  contentDocument?: CdpDomNode;
  shadowRootType?: string;
};

function walkCdpNode(
  node: CdpDomNode | undefined,
  names: string[],
  hrefs: string[],
  onClosed: (closed: boolean) => void,
): void {
  if (!node) return;
  if (node.shadowRootType === "closed") onClosed(true);
  const attrs = cdpAttrs(node.attributes);
  const href = attrs.href || "";
  if (href.includes("/conversations/")) hrefs.push(href);
  const label = attrs["aria-label"] || attrs["data-e2e-conversation-name"] || "";
  if (label) names.push(label);
  const tag = String(node.nodeName ?? "").toLowerCase();
  if (/^mw[s]?-/.test(tag) && !(node.shadowRoots && node.shadowRoots.length > 0)) {
    onClosed(true);
  }
  for (const child of node.children ?? []) walkCdpNode(child, names, hrefs, onClosed);
  for (const shadow of node.shadowRoots ?? []) walkCdpNode(shadow, names, hrefs, onClosed);
  if (node.contentDocument) walkCdpNode(node.contentDocument, names, hrefs, onClosed);
}

function cdpAttrs(attributes: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attributes) return out;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    out[attributes[i] ?? ""] = attributes[i + 1] ?? "";
  }
  return out;
}

export function isPreviewOnlyMessage(message: GmessagesScrapedMessage): boolean {
  return message.id.startsWith("snippet:") && (message.timestamp == null || message.timestamp === "");
}

/** Kept for reference; poll no longer persists list-row previews. */
export function snippetFallbackMessages(
  conversation: GmessagesScrapedConversation,
): GmessagesScrapedMessage[] {
  const text = listRowPreviewText(conversation);
  if (!text) return [];
  return [
    {
      id: `snippet:${conversation.id}`,
      conversationId: conversation.id,
      text,
      incoming: true,
      senderName: conversation.title,
    },
  ];
}

function mergeConversation(
  previous: GmessagesScrapedConversation,
  next: GmessagesScrapedConversation,
): GmessagesScrapedConversation {
  return {
    ...previous,
    ...next,
    snippet: previous.snippet || next.snippet,
    label: previous.label || next.label,
    href: previous.href || next.href,
    title: previous.title || next.title,
  };
}

async function ensureMinVisibleWait(started: number, minMs: number): Promise<void> {
  if (minMs <= 0) return;
  const remaining = minMs - (Date.now() - started);
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

async function collectEmptyDebug(
  session: GmessagesPollSession | undefined,
  personal: GmessagesScrapedConversation[],
  droppedIds: string[] = [],
): Promise<GmessagesEmptyScrapeDebug> {
  let open_url: string | undefined;
  let selectors_matched: GmessagesEmptyScrapeDebug["selectors_matched"];
  let link_hrefs: string[] | undefined;
  let shadow_walked: boolean | undefined;
  let open_shadow_roots: number | undefined;
  let closed_shadow_hint: boolean | undefined;
  let a11y_row_names: number | undefined;
  try {
    const raw = await session?.currentUrl?.();
    if (raw) {
      try {
        open_url = new URL(raw, GMESSAGES_WEB_URL).pathname;
      } catch {
        open_url = raw.split("?")[0];
      }
    }
  } catch {
    // ignore
  }
  try {
    const counts = await session?.selectorCounts?.();
    if (counts) {
      selectors_matched = {
        conversation_links: counts.conversation_links,
        list_items: counts.list_items,
        text_message_parts: counts.text_message_parts,
        said_aria: counts.said_aria,
        composer: counts.composer,
      };
      link_hrefs = counts.link_hrefs?.map((href) => sanitizeConversationHref(href)).filter(Boolean);
      shadow_walked = counts.shadow_walked;
      open_shadow_roots = counts.open_shadow_roots ?? counts.shadow_roots;
      closed_shadow_hint = counts.closed_shadow_hint;
      a11y_row_names = counts.a11y_row_names;
    }
  } catch {
    // ignore
  }
  return {
    conversation_ids: personal.map((conversation) => conversation.id),
    dropped_ids: droppedIds,
    snippets_present: personal.map((conversation) => Boolean(listRowPreviewText(conversation))),
    hrefs: personal
      .map((conversation) => conversation.href)
      .filter((href): href is string => Boolean(href))
      .map((href) => sanitizeConversationHref(href)),
    open_url,
    selectors_matched,
    link_hrefs,
    shadow_walked,
    open_shadow_roots,
    closed_shadow_hint,
    a11y_row_names,
  };
}

async function emptyAfterHunt(
  preflight: GmessagesConnectResult,
  started: number,
  profilePath: string,
  opts: {
    conversations: GmessagesScrapedConversation[];
    personal: GmessagesScrapedConversation[];
    droppedIds: string[];
    session?: GmessagesPollSession;
    minVisibleWaitMs: number;
  },
): Promise<GmessagesPollFailure> {
  const debug = await collectEmptyDebug(opts.session, opts.personal, opts.droppedIds);
  const hunting = opts.conversations.length > 0
    || opts.personal.length > 0
    || (debug.selectors_matched?.conversation_links ?? 0) > 0
    || (debug.link_hrefs?.length ?? 0) > 0
    || (debug.a11y_row_names ?? 0) > 0;
  if (hunting) {
    const floor = opts.minVisibleWaitMs > 0
      ? Math.max(opts.minVisibleWaitMs, LIST_READY_TIMEOUT_MS)
      : 0;
    await ensureMinVisibleWait(started, floor);
  }
  return emptyScrapeWall(preflight, started, profilePath, {
    conversationsSeen: opts.conversations.length,
    personalConversations: opts.personal.length,
    debug,
  });
}

function mapPollFixture(fixture: GmessagesFixture) {
  try {
    return mapGmessagesFixture(fixture);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    if (/fixture requires/i.test(text)) return [];
    throw err;
  }
}

function emptyScrapeWall(
  preflight: GmessagesConnectResult,
  started: number,
  profilePath: string,
  seen: {
    conversationsSeen: number;
    personalConversations: number;
    debug?: GmessagesEmptyScrapeDebug;
  },
): GmessagesPollFailure {
  const debug = seen.debug;
  const debugHint = debug
    ? ` debug: ids=${debug.conversation_ids.join(",") || "none"}`
      + ` dropped=${debug.dropped_ids.join(",") || "none"}`
      + ` snippets=${debug.snippets_present.map((flag) => (flag ? "1" : "0")).join(",") || "none"}`
      + ` open=${debug.open_url ?? "unknown"}`
      + ` links=${(debug.link_hrefs ?? []).join(",") || "none"}`
      + ` a11y=${debug.a11y_row_names ?? 0}`
      + ` shadow=${debug.shadow_walked === true ? "1" : "0"}`
      + ` open_shadow=${debug.open_shadow_roots ?? 0}`
      + ` closed_shadow=${debug.closed_shadow_hint === true ? "1" : "0"}`
      + ` selectors=${JSON.stringify(debug.selectors_matched ?? {})}`
    : "";
  return {
    ok: false,
    spoke: "gmessages",
    api: GMESSAGES_API,
    target: GMESSAGES_WEB_URL,
    dryRun: true,
    hanging: false,
    waitedForQr: false,
    headedBrowserOpened: true,
    playwrightLaunched: true,
    chromiumLaunched: true,
    inventedCookies: false,
    sent: false,
    wall: "no_threads",
    code: "GMESSAGES_EMPTY_SCRAPE",
    reason:
      "Messages for Web is paired but the DOM scrape found no personal conversations/messages "
      + `(list=${seen.conversationsSeen}, personal=${seen.personalConversations}). `
      + "Inbox may be empty, or the page structure changed. Poll does not send and does not wait for a QR."
      + debugHint,
    profilePath,
    alreadyWired: preflight.alreadyWired,
    humanMust: [
      ...preflight.humanMust,
      "On Montauk, confirm https://messages.google.com/web/conversations shows threads in headed Chrome with that user-data-dir, then re-run npm run gmessages:poll. If threads are visible and this wall repeats, the DOM selectors need an update.",
    ],
    mustNot: preflight.mustNot,
    elapsedMs: Date.now() - started,
    debug,
  };
}

function accountFromEnv(): GmessagesAccountRef {
  const key = process.env.GMESSAGES_ACCOUNT_KEY?.trim() || DEFAULT_GMESSAGES_ACCOUNT_KEY;
  return {
    external_account_key: key,
    handle: key,
    display_name: "Messages for Web",
  };
}

function toConnectorMessage(
  message: GmessagesScrapedMessage,
  conversation: GmessagesScrapedConversation,
): GmessagesConnectorMessage {
  const sender: GmessagesParticipant | undefined = message.senderPhone || message.senderName
    ? {
      phone: message.senderPhone,
      name: message.senderName,
    }
    : undefined;
  return {
    id: message.id,
    conversationId: message.conversationId ?? conversation.id,
    text: message.text,
    timestamp: message.timestamp,
    incoming: message.incoming,
    outbound: message.outbound,
    sender,
  };
}

async function writePollCursor(
  db: Client,
  accountId: string | undefined,
  value: { polled_at: number; conversations: number; messages: number },
): Promise<void> {
  if (!accountId) return;
  const existing = await db.execute({
    sql: "SELECT id FROM si_spoke_cursors WHERE account_id = ? AND cursor_key = ?",
    args: [accountId, "conversations"],
  });
  const now = Date.now();
  const payload = JSON.stringify(value);
  if (existing.rows.length > 0) {
    await db.execute({
      sql: "UPDATE si_spoke_cursors SET cursor_value = ?, updated_at = ? WHERE account_id = ? AND cursor_key = ?",
      args: [payload, now, accountId, "conversations"],
    });
    return;
  }
  await db.execute({
    sql: `INSERT INTO si_spoke_cursors (id, account_id, spoke, cursor_key, cursor_value, updated_at)
          VALUES (?, ?, 'gmessages', 'conversations', ?, ?)`,
    args: [ulid(), accountId, payload, now],
  });
}

function unreachableRetryMs(): number {
  return Number(process.env.GMESSAGES_UNREACHABLE_RETRY_MS ?? 15_000);
}

function emptyListRetryMs(): number {
  return Number(process.env.GMESSAGES_EMPTY_RETRY_MS ?? 15_000);
}

/** Click only the "Use here" button inside the other-session dialog. */
async function claimGmessagesSession(page: import("playwright-core").Page): Promise<boolean> {
  try {
    const dialog = page.locator("mat-dialog-container").filter({ hasText: GMESSAGES_OTHER_SESSION_TEXT });
    const button = dialog.getByRole("button", { name: /^use here$/i });
    if ((await button.count()) !== 1) return false;
    await button.click({ timeout: 5_000 });
    console.error("gmessages: clicked Use here (claimed Messages for Web session)");
    await dialog.waitFor({ state: "detached", timeout: 15_000 });
    // After the claim the list stays an empty shell until the app reloads.
    await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

function hasRealConversationId(row: { id?: string }): boolean {
  return Boolean(row.id) && !row.id!.startsWith("title:");
}

const DETECT_SETTLE_MS = Number(process.env.GMESSAGES_DETECT_SETTLE_MS ?? 20_000);

function phoneUnreachableReason(): string {
  return (
    "Messages for Web is paired but says it cannot reach the phone (unableToConnect). " +
    "Check the phone has data/Wi-Fi and Messages is not battery-restricted, then re-run gmessages:poll. Do not re-pair."
  );
}

function unpairedReason(): string {
  return (
    "Chrome profile exists but Messages for Web is not paired. Poll does not wait for a QR. " +
    "On Montauk, launch headed Chromium with that user-data-dir, open https://messages.google.com/web, " +
    "scan the QR if asked, then re-run npm run gmessages:poll. Do not paste cookies."
  );
}

function failFromConnect(
  preflight: GmessagesConnectResult,
  started: number,
  opts: { launched: boolean; reason?: string },
): GmessagesPollFailure {
  return {
    ok: false,
    spoke: "gmessages",
    api: GMESSAGES_API,
    target: preflight.target,
    dryRun: true,
    hanging: false,
    waitedForQr: false,
    headedBrowserOpened: opts.launched,
    playwrightLaunched: opts.launched,
    chromiumLaunched: opts.launched,
    inventedCookies: false,
    sent: false,
    wall: preflight.wall,
    code: preflight.code,
    reason: opts.reason ?? preflight.reason,
    profilePath: preflight.profilePath,
    alreadyWired: preflight.alreadyWired,
    humanMust: preflight.humanMust,
    mustNot: preflight.mustNot,
    elapsedMs: Date.now() - started,
  };
}
