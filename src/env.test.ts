import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ensureDatabaseUrl, readHubEnv } from "./env.ts";

describe("readHubEnv libSQL aliases", () => {
  it("keeps TURSO_DATABASE_URL and TURSO_AUTH_TOKEN working", () => {
    const env = readHubEnv({
      TURSO_DATABASE_URL: "file:./data/social-inbox.db",
      TURSO_AUTH_TOKEN: "turso-token",
      SOCIAL_MCP_TOKEN: "desk",
    });
    assert.equal(env.databaseUrl, "file:./data/social-inbox.db");
    assert.equal(env.authToken, "turso-token");
    assert.equal(env.socialMcpToken, "desk");
  });

  it("accepts LIBSQL_URL and LIBSQL_AUTH_TOKEN on their own", () => {
    const env = readHubEnv({
      LIBSQL_URL: "libsql://<tailnet-ip>:18082?tls=0",
      LIBSQL_AUTH_TOKEN: "jwt-token",
    });
    assert.equal(env.databaseUrl, "libsql://<tailnet-ip>:18082?tls=0");
    assert.equal(env.authToken, "jwt-token");
    assert.equal(env.socialMcpToken, undefined);
  });

  it("prefers LIBSQL_* when both names are set", () => {
    const env = readHubEnv({
      LIBSQL_URL: "http://127.0.0.1:18082",
      TURSO_DATABASE_URL: "libsql://old.turso.io",
      LIBSQL_AUTH_TOKEN: "new-token",
      TURSO_AUTH_TOKEN: "old-token",
    });
    assert.equal(env.databaseUrl, "http://127.0.0.1:18082");
    assert.equal(env.authToken, "new-token");
  });

  it("does not send a leftover TURSO_AUTH_TOKEN when LIBSQL_URL is set", () => {
    const unset = readHubEnv({
      LIBSQL_URL: "http://127.0.0.1:18082",
      TURSO_DATABASE_URL: "libsql://old.turso.io",
      TURSO_AUTH_TOKEN: "leftover-turso-token",
    });
    assert.equal(unset.databaseUrl, "http://127.0.0.1:18082");
    assert.equal(unset.authToken, undefined);

    const blank = readHubEnv({
      LIBSQL_URL: "http://127.0.0.1:18082",
      LIBSQL_AUTH_TOKEN: "  ",
      TURSO_AUTH_TOKEN: "leftover-turso-token",
    });
    assert.equal(blank.authToken, undefined);
  });

  it("falls through when an alias is blank", () => {
    const env = readHubEnv({
      LIBSQL_URL: "  ",
      TURSO_DATABASE_URL: " file:./data/social-inbox.db ",
      LIBSQL_AUTH_TOKEN: "",
      TURSO_AUTH_TOKEN: " keep ",
    });
    assert.equal(env.databaseUrl, "file:./data/social-inbox.db");
    assert.equal(env.authToken, "keep");
  });

  it("defaults a local file URL only when both names are unset", () => {
    const empty: NodeJS.ProcessEnv = {};
    ensureDatabaseUrl(empty);
    assert.equal(empty.TURSO_DATABASE_URL, "file:./data/social-inbox.db");

    const remote: NodeJS.ProcessEnv = { LIBSQL_URL: "http://127.0.0.1:18082" };
    ensureDatabaseUrl(remote);
    assert.equal(remote.TURSO_DATABASE_URL, undefined);
    assert.equal(remote.LIBSQL_URL, "http://127.0.0.1:18082");
  });

  it("names both URL variables when neither is set", () => {
    assert.throws(
      () => readHubEnv({}),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        assert.match(message, /LIBSQL_URL/);
        assert.match(message, /TURSO_DATABASE_URL/);
        return true;
      },
    );
  });
});
