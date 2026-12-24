import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/** Montauk default. Persistent Chrome user-data-dir never leaves that PC. */
export const MONTAUK_GMESSAGES_PROFILE_PATH =
  "C:\\Users\\<user>\\.social-hub\\gmessages-chrome";

export const GMESSAGES_TARGET = "https://messages.google.com";
export const GMESSAGES_WEB_URL = "https://messages.google.com/web";
export const GMESSAGES_CONVERSATIONS_URL = "https://messages.google.com/web/conversations";

export function defaultGmessagesProfilePath(
  source: NodeJS.ProcessEnv = process.env,
): string {
  const override = source.GMESSAGES_PROFILE_PATH?.trim();
  if (override) return override;
  const home = source.USERPROFILE?.trim() || source.HOME?.trim();
  if (home) return join(home, ".social-hub", "gmessages-chrome");
  return MONTAUK_GMESSAGES_PROFILE_PATH;
}

/** Directory existence only — never reads cookies or profile bytes. */
export function gmessagesProfileExists(path: string): boolean {
  try {
    if (!existsSync(path)) return false;
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Redact cookie / SID / HSID / localStorage fragments from errors and CLI output.
 * Never print session material.
 */
export function sanitizeGmessagesError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text
    .replace(/\b(SID|HSID|SSID|OSID|APISID|SAPISID|__Secure-[A-Za-z0-9_-]+)=[^\s;,"']+/gi, "$1=[redacted]")
    .replace(/localStorage(?:\.[a-zA-Z0-9_]+)?\s*[:=]\s*["']?[^"'\s;]+/gi, "localStorage=[redacted]")
    .replace(/document\.cookie\s*[:=]\s*[^;\n]+/gi, "document.cookie=[redacted]")
    .replace(/Cookie:\s*[^\n]+/gi, "Cookie: [redacted]")
    .replace(/\b(SID|HSID|SSID)\b/g, "[redacted]")
    .slice(0, 400);
}
