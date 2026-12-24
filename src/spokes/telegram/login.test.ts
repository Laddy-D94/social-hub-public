import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { connectTelegram } from "./connect.ts";
import {
  defaultTelegramSessionPath,
  loginTelegram,
  PHONE_CODE_PROMPT,
  TWO_FA_PROMPT,
  type TelegramUserClient,
} from "./login.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");

function forbiddenCreate(): Promise<TelegramUserClient> {
  throw new Error("live MTProto client must not be created");
}

describe("telegram live login preflight", () => {
  it("exits at missing_api without opening a client or sending a code", async () => {
    let created = 0;
    const result = await loginTelegram({
      env: {},
      requireTty: false,
      createClient: async () => {
        created += 1;
        return forbiddenCreate();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "missing_api");
    assert.equal(result.code, "TELEGRAM_MISSING_API");
    assert.equal(result.sentCode, false);
    assert.equal(result.waitedForCode, false);
    assert.equal(created, 0);
  });

  it("treats a non-numeric api id as missing_api (does not invent one)", async () => {
    let created = 0;
    const result = await loginTelegram({
      env: {
        apiId: "test-not-a-real-api-id",
        apiHash: "test-not-a-real-api-hash",
        phone: "+15555550100",
      },
      requireTty: false,
      createClient: async () => {
        created += 1;
        return forbiddenCreate();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "missing_api");
    assert.equal(created, 0);
  });

  it("refuses missing phone without sending a code", async () => {
    let created = 0;
    const result = await loginTelegram({
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash" },
      requireTty: false,
      createClient: async () => {
        created += 1;
        return forbiddenCreate();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "missing_phone");
    assert.equal(result.sentCode, false);
    assert.equal(created, 0);
  });

  it("rejects Bot API before opening a client", async () => {
    let created = 0;
    const result = await loginTelegram({
      env: { botToken: "test-not-a-real-bot-token", apiId: "12345", apiHash: "x", phone: "+15555550100" },
      requireTty: false,
      createClient: async () => {
        created += 1;
        return forbiddenCreate();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "bot_api_rejected");
    assert.equal(created, 0);
  });

  it("refuses to sit for a code when stdin is not a TTY", async () => {
    let created = 0;
    const result = await loginTelegram({
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash", phone: "+15555550100" },
      requireTty: true,
      isTty: false,
      createClient: async () => {
        created += 1;
        return forbiddenCreate();
      },
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.wall, "not_tty");
    assert.equal(result.sentCode, false);
    assert.equal(created, 0);
  });
});

describe("telegram live login mocked client", () => {
  it("sends a code via the client, prompts phone then 2FA, writes a gitignored session file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "social-hub-tg-"));
    const sessionPath = join(dir, "telegram.session");
    const prompts: string[] = [];
    const lines: string[] = [];
    const phone = "+15555550100";
    const sessionBody = "TEST_SESSION_STRING_NOT_FOR_COMMIT";

    const result = await loginTelegram({
      requireTty: false,
      sessionPath,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash", phone },
      io: {
        readLine: async (prompt) => {
          prompts.push(prompt);
          if (prompt === PHONE_CODE_PROMPT) return "12345";
          if (prompt === TWO_FA_PROMPT) return "cloud-pw";
          throw new Error(`unexpected prompt: ${prompt}`);
        },
        writeLine: (message) => lines.push(message),
      },
      createClient: async () => ({
        start: async (auth) => {
          const presented = typeof auth.phoneNumber === "function"
            ? await auth.phoneNumber()
            : auth.phoneNumber;
          assert.equal(presented, phone);
          const code = await auth.phoneCode();
          assert.equal(code, "12345");
          const password = await auth.password();
          assert.equal(password, "cloud-pw");
        },
        session: { save: () => sessionBody },
      }),
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.sentCode, true);
    assert.equal(result.used2FA, true);
    assert.equal(result.alreadyAuthorized, false);
    assert.equal(result.sessionPath, sessionPath);
    assert.equal(await readFile(sessionPath, "utf8"), sessionBody);
    assert.deepEqual(prompts, [PHONE_CODE_PROMPT, TWO_FA_PROMPT]);
    for (const line of lines) {
      assert.equal(line.includes(phone), false);
      assert.equal(line.includes(sessionBody), false);
      assert.equal(line.includes("test-not-a-real-api-hash"), false);
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("reuses an authorized session without sending a code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "social-hub-tg-"));
    const sessionPath = join(dir, "telegram.session");
    let started = 0;
    const result = await loginTelegram({
      requireTty: false,
      sessionPath,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash", phone: "+15555550100" },
      io: {
        readLine: async () => {
          throw new Error("should not prompt");
        },
        writeLine: () => {},
      },
      createClient: async () => ({
        connect: async () => {},
        checkAuthorization: async () => true,
        start: async () => {
          started += 1;
        },
        session: { save: () => "EXISTING_SESSION_NOT_FOR_COMMIT" },
      }),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.alreadyAuthorized, true);
    assert.equal(result.sentCode, false);
    assert.equal(started, 0);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("telegram login isolation + session path", () => {
  it("dry connect still never sends a code even with live:true", () => {
    const result = connectTelegram({
      live: true,
      env: { apiId: "12345", apiHash: "test-not-a-real-api-hash", phone: "+15555550100" },
    });
    assert.equal(result.sentCode, false);
    assert.equal(result.liveClientOpened, false);
    assert.equal(result.waitedForCode, false);
  });

  it("dry connect and connect CLI sources never import login or teleproto", () => {
    const connectSrc = readFileSync(join(here, "connect.ts"), "utf8");
    const cliSrc = readFileSync(join(here, "cli.ts"), "utf8");
    for (const [name, src] of [
      ["connect.ts", connectSrc],
      ["cli.ts", cliSrc],
    ] as const) {
      assert.equal(src.includes("teleproto"), false, `${name} must not import teleproto`);
      assert.equal(src.includes("from \"./login"), false, `${name} must not import login`);
      assert.equal(src.includes("from \"telegram\""), false, `${name} must not import gramjs`);
    }
  });

  it("default session path is under .social-hub or data, and gitignore covers *.session", () => {
    const homePath = defaultTelegramSessionPath({ USERPROFILE: "C:\\Users\\user", HOME: undefined });
    assert.equal(homePath.replace(/\\/g, "/"), "C:/Users/user/.social-hub/telegram.session");
    const nixPath = defaultTelegramSessionPath({ HOME: "/home/user", USERPROFILE: undefined });
    assert.equal(nixPath, "/home/user/.social-hub/telegram.session");
    const repoPath = defaultTelegramSessionPath({
      TELEGRAM_SESSION_PATH: "/workspace/data/telegram.session",
    });
    assert.equal(repoPath, "/workspace/data/telegram.session");
    const montauk = defaultTelegramSessionPath({ USERPROFILE: undefined, HOME: undefined });
    assert.equal(montauk, "C:\\Users\\<user>\\.social-hub\\telegram.session");

    const gi = readFileSync(join(repoRoot, ".gitignore"), "utf8");
    assert.match(gi, /^\*\.session$/m);
    assert.match(gi, /^\.social-hub\/$/m);
    assert.match(gi, /^data\/$/m);
  });
});
