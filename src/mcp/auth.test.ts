import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertWriteAuthorized, requireWriteToken } from "../env.ts";
import { authorizeTool, extractPresentedToken } from "./auth.ts";

describe("write token fail-closed", () => {
  it("refuses mutating tools when SOCIAL_MCP_TOKEN is unset", () => {
    assert.throws(() => requireWriteToken({}), /fail closed|SOCIAL_MCP_TOKEN/);
    assert.throws(
      () => authorizeTool({ databaseUrl: "file:./data/social-inbox.db" }, "inbox_upsert_draft", "x", "http"),
      /SOCIAL_MCP_TOKEN/,
    );
    assert.throws(
      () => authorizeTool({ databaseUrl: "file:./data/social-inbox.db" }, "inbox_request_send", undefined, "stdio"),
      /SOCIAL_MCP_TOKEN/,
    );
    assert.throws(
      () => authorizeTool({ databaseUrl: "file:./data/social-inbox.db" }, "inbox_approve_draft", undefined, "stdio"),
      /SOCIAL_MCP_TOKEN/,
    );
  });

  it("accepts matching Bearer / x-social-token and ignores reads", () => {
    const env = { databaseUrl: "file:test", socialMcpToken: "desk-write-token" };
    authorizeTool(env, "inbox_list_open", undefined, "http");
    authorizeTool(env, "inbox_mark", "desk-write-token", "http");
    assert.throws(() => assertWriteAuthorized(env, "wrong"), /unauthorized/);
    assert.equal(extractPresentedToken({ authorization: "Bearer desk-write-token" }), "desk-write-token");
    assert.equal(extractPresentedToken({ "x-social-token": "desk-write-token" }), "desk-write-token");
  });
});
