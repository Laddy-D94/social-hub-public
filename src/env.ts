export type HubEnv = {
  databaseUrl: string;
  authToken?: string;
  socialMcpToken?: string;
};

/**
 * `LIBSQL_URL` / `LIBSQL_AUTH_TOKEN` are the generic names.
 * `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` keep working.
 * A set `LIBSQL_URL` uses only `LIBSQL_AUTH_TOKEN` (unset means no token).
 * `TURSO_AUTH_TOKEN` is used only when the URL comes from `TURSO_DATABASE_URL`.
 * The URL is any libSQL client URL: `file:`, `libsql:`, `http:`, or `https:`.
 */
export function readHubEnv(source: NodeJS.ProcessEnv = process.env): HubEnv {
  const databaseUrl = firstSet(source.LIBSQL_URL, source.TURSO_DATABASE_URL);
  if (!databaseUrl) {
    throw new Error(
      "LIBSQL_URL or TURSO_DATABASE_URL is required (libsql:// or http:// host, or file:./data/social-inbox.db). Live creds come from Laine.",
    );
  }
  return {
    databaseUrl,
    authToken: readHubAuthToken(source),
    socialMcpToken: emptyToUndef(source.SOCIAL_MCP_TOKEN),
  };
}

/** Auth token for the URL family actually selected. Never mixes the two. */
export function readHubAuthToken(source: NodeJS.ProcessEnv = process.env): string | undefined {
  if (firstSet(source.LIBSQL_URL)) {
    return firstSet(source.LIBSQL_AUTH_TOKEN);
  }
  return firstSet(source.TURSO_AUTH_TOKEN);
}

/** CLIs default to a local file DB only when neither URL is set. Does not override LIBSQL_URL. */
export function ensureDatabaseUrl(source: NodeJS.ProcessEnv = process.env): void {
  if (!firstSet(source.LIBSQL_URL, source.TURSO_DATABASE_URL)) {
    source.TURSO_DATABASE_URL = "file:./data/social-inbox.db";
  }
}

export function requireWriteToken(env: Pick<HubEnv, "socialMcpToken">): string {
  if (!env.socialMcpToken) {
    throw new Error(
      "SOCIAL_MCP_TOKEN is unset — mutating Social Desk tools fail closed. Ask Laine for the write token. This is not MEMORY_MCP_TOKEN.",
    );
  }
  return env.socialMcpToken;
}

export function assertWriteAuthorized(
  env: Pick<HubEnv, "socialMcpToken">,
  presented: string | undefined,
): void {
  const expected = requireWriteToken(env);
  if (!presented || presented !== expected) {
    throw new Error("unauthorized: SOCIAL_MCP_TOKEN required for writes");
  }
}

function firstSet(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function emptyToUndef(value: string | undefined): string | undefined {
  return firstSet(value);
}
