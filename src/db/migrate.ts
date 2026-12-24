import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Client } from "@libsql/client";
import { readHubEnv } from "../env.ts";
import { createHubClient, enableForeignKeys } from "./client.ts";

/** cwd first so a bundled Vercel function still finds includeFiles: migrations/**. */
function defaultMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), "migrations"),
    join(here, "../../migrations"),
    join(here, "../migrations"),
    join(here, "migrations"),
  ];
  return candidates.find((dir) => existsSync(dir)) ?? candidates[0];
}

const MIGRATIONS_DIR = defaultMigrationsDir();

type ApplyMigrationsOptions = {
  migrationsDir?: string;
  databaseUrl?: string;
};

export async function applyMigrations(
  db: Client,
  migrationsDirOrOptions: string | ApplyMigrationsOptions = MIGRATIONS_DIR,
): Promise<string[]> {
  const { migrationsDir, databaseUrl } = resolveApplyMigrationsArgs(migrationsDirOrOptions);
  await enableForeignKeys(db);
  // sqld over HTTP rejects `PRAGMA busy_timeout` (SQL_PARSE_ERROR). Set it only
  // for a file: URL, which local SQLite accepts. http, https, libsql, and turso skip it.
  if (databaseUrl !== undefined && databaseUrlSupportsBusyTimeout(databaseUrl)) {
    await db.execute("PRAGMA busy_timeout = 5000");
  }
  await db.execute(`
    CREATE TABLE IF NOT EXISTS si_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);

  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const applied: string[] = [];

  for (const file of files) {
    const existing = await db.execute({
      sql: "SELECT id FROM si_schema_migrations WHERE id = ?",
      args: [file],
    });
    if (existing.rows.length > 0) {
      continue;
    }
    const sql = await readFile(join(migrationsDir, file), "utf8");
    // batch() keeps one connection (transaction() drops :memory:) and commits the
    // script plus the bookkeeping row together. INSERT OR IGNORE so a second
    // migrator that lost the race does not hit the primary key.
    const results = await db.batch(
      [
        ...splitSqlScript(sql),
        {
          sql: "INSERT OR IGNORE INTO si_schema_migrations (id, applied_at) VALUES (?, ?)",
          args: [file, Date.now()],
        },
      ],
      "write",
    );
    const inserted = results[results.length - 1];
    if (inserted && inserted.rowsAffected > 0) {
      applied.push(file);
    }
  }

  return applied;
}

export async function assertMigrationsCurrent(
  db: Client,
  migrationsDir = MIGRATIONS_DIR,
): Promise<void> {
  const files = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  let appliedIds: Set<string>;
  try {
    const existing = await db.execute("SELECT id FROM si_schema_migrations");
    appliedIds = new Set(existing.rows.map((row) => String(row.id)));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (!/no such table/i.test(detail)) {
      throw err;
    }
    throw new Error(`si_schema_migrations is missing (${detail}). run npm run migrate`);
  }

  const pending = files.filter((file) => !appliedIds.has(file));
  if (pending.length > 0) {
    throw new Error(`schema is behind (${pending.join(", ")}). run npm run migrate`);
  }
}

/** Split a migration script on semicolons outside quotes. Line comments are kept. */
function splitSqlScript(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] ?? "";
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === ";" && !inSingle && !inDouble) {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/** Local file SQLite accepts PRAGMA busy_timeout. sqld over HTTP does not. */
function databaseUrlSupportsBusyTimeout(databaseUrl: string): boolean {
  return /^file:/i.test(databaseUrl.trim());
}

function resolveApplyMigrationsArgs(
  migrationsDirOrOptions: string | ApplyMigrationsOptions,
): { migrationsDir: string; databaseUrl?: string } {
  if (typeof migrationsDirOrOptions === "string") {
    return { migrationsDir: migrationsDirOrOptions };
  }
  return {
    migrationsDir: migrationsDirOrOptions.migrationsDir ?? MIGRATIONS_DIR,
    databaseUrl: migrationsDirOrOptions.databaseUrl,
  };
}

async function main(): Promise<void> {
  const env = readHubEnv();
  const db = createHubClient(env);
  try {
    const applied = await applyMigrations(db, { databaseUrl: env.databaseUrl });
    console.log(
      applied.length === 0
        ? "migrations: already up to date"
        : `migrations: applied ${applied.join(", ")}`,
    );
  } finally {
    db.close();
  }
}

const invokedDirectly =
  !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
