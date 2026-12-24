/**
 * Google Messages for Web connect — stops at the pairing wall.
 *
 * Target is messages.google.com with a persistent headed Chrome profile
 * on Montauk. This slice never launches Chromium, never waits for a QR,
 * and never invents cookies.
 */

import {
  defaultGmessagesProfilePath,
  GMESSAGES_TARGET,
  gmessagesProfileExists,
} from "./profile-path.ts";

export const GMESSAGES_API = "playwright_dom" as const;

export type GmessagesConnectEnv = {
  profilePath?: string;
  cookies?: string;
  cookieJson?: string;
};

export type GmessagesConnectInput = {
  /** Default true. Live pairing is not implemented in this slice. */
  dryRun?: boolean;
  /**
   * Even if true, this slice does not open Chrome or wait for a QR.
   * Present so callers cannot accidentally hang on a "live" flag.
   */
  live?: boolean;
  env?: GmessagesConnectEnv;
  /** Injected for tests. Existence only — never reads profile bytes. */
  profileExists?: (path: string) => boolean;
  /** Injected for tests. Default uses GMESSAGES_PROFILE_PATH / Montauk path. */
  resolveProfilePath?: (env: GmessagesConnectEnv) => string;
};

export type GmessagesWallKind = "missing_profile" | "needs_pairing" | "cookies_rejected";

export type GmessagesConnectResult = {
  ok: false;
  spoke: "gmessages";
  api: typeof GMESSAGES_API;
  target: typeof GMESSAGES_TARGET;
  dryRun: true;
  hanging: false;
  waitedForQr: false;
  headedBrowserOpened: false;
  playwrightLaunched: false;
  chromiumLaunched: false;
  inventedCookies: false;
  wall: GmessagesWallKind;
  code: "GMESSAGES_PAIRING_WALL" | "GMESSAGES_MISSING_PROFILE" | "GMESSAGES_COOKIES_REJECTED";
  reason: string;
  profilePath: string;
  alreadyWired: string[];
  humanMust: string[];
  mustNot: string[];
  elapsedMs: number;
};

const ALREADY_WIRED = [
  "gmessages is registered on the social-hub wheel as an inbox spoke (playwright_dom, messages.google.com)",
  "si_accounts / si_spoke_cursors / si_inbox_rules CHECK already include spoke='gmessages'",
  "Messages conversation+message JSON maps to CanonicalInbound and upserts like Gmail/X/Telegram fixtures",
  "normalize:fixture accepts fixtures/gmessages-inbound.json (idempotent on conversationId:messageId)",
  "outbound send is Montauk-only — spoke send() requires approved_at AND send_requested_at, then Playwright/DOM or GMESSAGES_SEND_NEEDS_MONTAUK",
  "dry connect returns this wall immediately; it does not hang, open Chrome, or wait for a QR",
  "Montauk npm run gmessages:poll scrapes a paired profile into si_* (no QR wait). npm run gmessages:send sends an approved+requested draft",
];

const HUMAN_MUST = [
  "On Montauk only (never the shared agent box, never CI): create a persistent Chrome user-data-dir at C:\\Users\\<user>\\.social-hub\\gmessages-chrome (or GMESSAGES_PROFILE_PATH). gitignore covers .social-hub/",
  "On Montauk only, in a real headed session: launch Chromium with that --user-data-dir and open https://messages.google.com",
  "Laine scans the QR with the phone that owns the SMS/RCS threads. Type nothing into chat. Do not paste cookies, SID, HSID, or cookies.json anywhere",
  "Leave the paired profile on Montauk. After pairing, run npm run gmessages:poll on that same PC. Never copy the profile off that PC",
];

const MUST_NOT = [
  "Do not invent session cookies, SID/HSID, cookies.json, or a paired profile",
  "Do not open headed Chromium, Playwright, or Puppeteer from CI, MCP, or this dry CLI",
  "Do not sit an agent, stdin prompt, or webhook waiting for a QR scan",
  "Do not store Messages cookies or the Chrome profile in git, Vercel env, Turso, or chat",
  "Do not build notification-mirror or Signal in this spoke",
];

export function readGmessagesConnectEnv(
  source: NodeJS.ProcessEnv = process.env,
): GmessagesConnectEnv {
  return {
    profilePath: emptyToUndef(source.GMESSAGES_PROFILE_PATH),
    cookies: emptyToUndef(source.GMESSAGES_COOKIES)
      ?? emptyToUndef(source.GMESSAGES_COOKIE_JSON)
      ?? emptyToUndef(source.GOOGLE_MESSAGES_COOKIES)
      ?? emptyToUndef(source.MESSAGES_COOKIES),
    cookieJson: emptyToUndef(source.GMESSAGES_COOKIE_JSON),
  };
}

/**
 * Dry / mocked connect. Always resolves immediately.
 * The next real login step is headed Chromium + QR pairing on Montauk.
 */
export function connectGmessages(input: GmessagesConnectInput = {}): GmessagesConnectResult {
  const started = Date.now();
  const env = input.env ?? readGmessagesConnectEnv();
  const result = decideWall(env, input);
  return { ...result, elapsedMs: Date.now() - started };
}

/**
 * Same as connectGmessages. Named for tests that assert "mocked connect".
 * `live` is ignored except to document that we still do not open Chrome.
 */
export function connectGmessagesMocked(input: GmessagesConnectInput = {}): GmessagesConnectResult {
  return connectGmessages(input);
}

function decideWall(
  env: GmessagesConnectEnv,
  input: GmessagesConnectInput,
): Omit<GmessagesConnectResult, "elapsedMs"> {
  const resolvePath = input.resolveProfilePath
    ?? ((e: GmessagesConnectEnv) => e.profilePath?.trim() || defaultGmessagesProfilePath());
  const profilePath = resolvePath(env);
  const exists = input.profileExists ?? gmessagesProfileExists;

  if (env.cookies || env.cookieJson) {
    return base(profilePath, {
      wall: "cookies_rejected",
      code: "GMESSAGES_COOKIES_REJECTED",
      reason:
        "Cookies/session tokens were presented. This slice never invents, stores, or loads Messages cookies. Pairing is a headed QR scan on Montauk, not a cookie paste. Stopped before any browser launch.",
    });
  }

  if (input.live === true) {
    return pairingWall(
      profilePath,
      "live pairing is not implemented in this slice. The next real step would open headed Chromium at https://messages.google.com and wait for a QR scan. Stopped before any browser launch so nobody sits for a QR.",
    );
  }

  if (!profilePath) {
    return missingProfile(
      defaultGmessagesProfilePath(),
      "GMESSAGES_PROFILE_PATH is unset and no default profile path resolved. After Laine creates C:\\Users\\<user>\\.social-hub\\gmessages-chrome on Montauk, the next real step is headed Chromium + QR. This dry connect does not invent a profile and does not open Chrome.",
    );
  }

  if (!exists(profilePath)) {
    return missingProfile(
      profilePath,
      "Messages Chrome profile is missing. Create the persistent user-data-dir on Montauk (C:\\Users\\<user>\\.social-hub\\gmessages-chrome or GMESSAGES_PROFILE_PATH), then pair headed at https://messages.google.com. This dry connect does not create the dir, does not launch Chromium, and does not wait for a QR.",
    );
  }

  return pairingWall(
    profilePath,
    "A Chrome profile path is present, but this slice never opens headed Chromium and never trusts pairing it did not perform. Next human step on Montauk: launch headed Chromium with that user-data-dir, open https://messages.google.com, scan the QR if asked. Do not paste cookies here.",
  );
}

function pairingWall(
  profilePath: string,
  reason: string,
): Omit<GmessagesConnectResult, "elapsedMs"> {
  return base(profilePath, {
    wall: "needs_pairing",
    code: "GMESSAGES_PAIRING_WALL",
    reason,
  });
}

function missingProfile(
  profilePath: string,
  reason: string,
): Omit<GmessagesConnectResult, "elapsedMs"> {
  return base(profilePath, {
    wall: "missing_profile",
    code: "GMESSAGES_MISSING_PROFILE",
    reason,
  });
}

function base(
  profilePath: string,
  fields: Pick<GmessagesConnectResult, "wall" | "code" | "reason">,
): Omit<GmessagesConnectResult, "elapsedMs"> {
  return {
    ok: false,
    spoke: "gmessages",
    api: GMESSAGES_API,
    target: GMESSAGES_TARGET,
    dryRun: true,
    hanging: false,
    waitedForQr: false,
    headedBrowserOpened: false,
    playwrightLaunched: false,
    chromiumLaunched: false,
    inventedCookies: false,
    alreadyWired: [...ALREADY_WIRED],
    humanMust: [...HUMAN_MUST],
    mustNot: [...MUST_NOT],
    profilePath,
    ...fields,
  };
}

function emptyToUndef(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** One paragraph a human can act on later (PR / HANDOFF). */
export function gmessagesPairingWallParagraph(): string {
  return (
    "Google Messages for Web is wired as an inbox spoke (Playwright/DOM on messages.google.com/web). " +
    "The hub already accepts spoke=gmessages in si_* CHECKs, registers the spoke on the wheel, " +
    "and can normalize already-fetched conversation/message JSON into si_threads/si_messages. " +
    "The wall: a live session needs Laine, on Montauk only, to create a persistent Chrome user-data-dir at " +
    "C:\\Users\\<user>\\.social-hub\\gmessages-chrome (or GMESSAGES_PROFILE_PATH), launch headed Chromium with that " +
    "--user-data-dir, open https://messages.google.com, and scan the QR with Laine's phone. " +
    "Keep that profile on Montauk — never git, Vercel, Turso, or chat. " +
    "On Montauk, pair in a real headed session (not `gmessages:connect`, which stays dry and never opens Chrome). " +
    "After pairing, `npm run gmessages:poll` scrapes recent personal conversations. " +
    "Approved+requested outbound is Montauk-only: `npm run gmessages:send -- --draft <id>`. " +
    "Do not invent cookies, do not sit an agent for a QR, and do not paste SID/HSID/cookies.json into chat."
  );
}
