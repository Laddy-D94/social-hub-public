import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

/** Montauk default. Session file never leaves that PC. */
export const MONTAUK_TELEGRAM_SESSION_PATH =
  "C:\\Users\\<user>\\.social-hub\\telegram.session";

export function defaultTelegramSessionPath(
  source: NodeJS.ProcessEnv = process.env,
): string {
  const override = source.TELEGRAM_SESSION_PATH?.trim();
  if (override) return override;
  const home = source.USERPROFILE?.trim() || source.HOME?.trim();
  if (home) return join(home, ".social-hub", "telegram.session");
  return MONTAUK_TELEGRAM_SESSION_PATH;
}

export function parseTelegramApiId(raw?: string): number | undefined {
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

export function sanitizeTelegramError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text
    .replace(/\+\d{7,15}/g, "+[redacted]")
    .replace(/TELEGRAM_API_HASH\s*[:=]\s*[A-Za-z0-9]+/gi, "TELEGRAM_API_HASH=[redacted]")
    .replace(/api[_-]?hash\s*[:=]\s*[A-Za-z0-9]+/gi, "api_hash=[redacted]")
    .replace(/TELEGRAM_API_ID\s*[:=]\s*\d+/gi, "TELEGRAM_API_ID=[redacted]")
    .replace(/\b\d{10,15}\b/g, "[redacted]")
    .slice(0, 400);
}

/** Existence only — never reads session bytes. */
export function telegramSessionFileExists(path: string): boolean {
  try {
    if (!existsSync(path)) return false;
    const stat = statSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
