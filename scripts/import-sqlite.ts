import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createClient, type Client, type InValue } from "@libsql/client";
import { readHubAuthToken, readHubEnv } from "../src/env.ts";

export type ImportTableCount = {
  table: string;
  sourceRows: number;
  inserted: number;
  skipped: number;
};

export type ImportResult = {
  dryRun: boolean;
  tables: ImportTableCount[];
};

const TABLE_ORDER = [
  "si_accounts",
  "si_threads",
  "si_messages",
  "si_drafts",
  "si_actions",
  "si_spoke_cursors",
  "si_inbox_rules",
  "si_schema_migrations",
];

export async function importSiTables(options: {
  sourceUrl: string;
  targetUrl: string;
  targetAuthToken?: string;
  dryRun?: boolean;
}): Promise<ImportResult> {
  const dryRun = options.dryRun !== false;
  const source = createClient({ url: options.sourceUrl });
  const target = dryRun
    ? undefined
    : createClient({
        url: options.targetUrl,
        authToken: options.targetAuthToken,
      });
  try {
    const tables = await listSiTables(source);
    const counts: ImportTableCount[] = [];
    for (const table of tables) {
      counts.push(await copyTable(source, target, table, dryRun));
    }
    return { dryRun, tables: counts };
  } finally {
    source.close();
    target?.close();
  }
}

export function formatImportReport(
  result: ImportResult,
  _endpoints?: { sourceUrl?: string; targetUrl?: string },
): string {
  void _endpoints;
  const lines = [result.dryRun ? "import: dry-run (no writes)" : "import: wrote"];
  for (const table of result.tables) {
    lines.push(
      `${table.table} source=${table.sourceRows} inserted=${table.inserted} skipped=${table.skipped}`,
    );
  }
  return lines.join("\n");
}

async function listSiTables(db: Client): Promise<string[]> {
  const result = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'si\\_%' ESCAPE '\\' ORDER BY name",
  );
  const names = result.rows
    .map((row) => String(row.name))
    .filter((name) => /^si_[a-z0-9_]+$/.test(name));
  const rank = new Map(TABLE_ORDER.map((name, index) => [name, index]));
  return names.sort(
    (a, b) => (rank.get(a) ?? 1000) - (rank.get(b) ?? 1000) || a.localeCompare(b),
  );
}

async function copyTable(
  source: Client,
  target: Client | undefined,
  table: string,
  dryRun: boolean,
): Promise<ImportTableCount> {
  const safe = siTable(table);
  const info = await source.execute(`PRAGMA table_info(${quoteIdent(safe)})`);
  const columns = info.rows.map((row) => siColumn(String(row.name)));
  const quotedCols = columns.map(quoteIdent).join(", ");
  const placeholders = columns.map(() => "?").join(", ");
  const selected = await source.execute(`SELECT ${quotedCols} FROM ${quoteIdent(safe)}`);
  if (dryRun || !target) {
    return { table: safe, sourceRows: selected.rows.length, inserted: 0, skipped: 0 };
  }

  const sql = `INSERT OR IGNORE INTO ${quoteIdent(safe)} (${quotedCols}) VALUES (${placeholders})`;
  let inserted = 0;
  let skipped = 0;
  for (const row of selected.rows) {
    const args = columns.map((column) => cell(row[column]));
    const result = await target.execute({ sql, args });
    if (result.rowsAffected > 0) inserted += 1;
    else skipped += 1;
  }
  return { table: safe, sourceRows: selected.rows.length, inserted, skipped };
}

function cell(value: unknown): InValue {
  if (value == null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function siTable(name: string): string {
  if (!/^si_[a-z0-9_]+$/.test(name)) {
    throw new Error("refusing to import a table outside si_*");
  }
  return name;
}

function siColumn(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error("refusing to import an unexpected column");
  }
  return name;
}

function quoteIdent(name: string): string {
  return `"${name}"`;
}

function toClientUrl(input: string): string {
  const trimmed = input.trim();
  if (
    trimmed === ":memory:"
    || trimmed.startsWith("file:")
    || trimmed.startsWith("libsql:")
    || trimmed.startsWith("http:")
    || trimmed.startsWith("https:")
    || trimmed.startsWith("ws:")
    || trimmed.startsWith("wss:")
  ) {
    return trimmed;
  }
  return `file:${resolve(trimmed)}`;
}

function optionalAuthToken(source: NodeJS.ProcessEnv): string | undefined {
  return readHubAuthToken(source);
}

function redact(text: string): string {
  return text
    .replace(/authToken=[^\s&'"]+/gi, "authToken=[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted-jwt]");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.source) {
    console.error(
      "usage: npm run import:sqlite -- --source <sqlite-file> [--target <libsql-url>] [--execute]",
    );
    console.error("dry-run is the default. --execute writes INSERT OR IGNORE. Tokens are not printed.");
    process.exitCode = 2;
    return;
  }

  const sourceUrl = toClientUrl(args.source);
  let targetUrl = args.target ? toClientUrl(args.target) : undefined;
  let targetAuthToken: string | undefined;
  if (!targetUrl) {
    if (args.execute) {
      const env = readHubEnv();
      targetUrl = env.databaseUrl;
      targetAuthToken = env.authToken;
    } else {
      targetUrl = "file::memory:";
    }
  } else {
    targetAuthToken = optionalAuthToken(process.env);
  }

  const result = await importSiTables({
    sourceUrl,
    targetUrl,
    targetAuthToken,
    dryRun: !args.execute,
  });
  console.log(formatImportReport(result, { sourceUrl, targetUrl }));
}

function parseArgs(argv: string[]): { source?: string; target?: string; execute: boolean } {
  let source: string | undefined;
  let target: string | undefined;
  let execute = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--execute") {
      execute = true;
    } else if (arg === "--dry-run") {
      execute = false;
    } else if (arg === "--source") {
      source = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--source=")) {
      source = arg.slice("--source=".length);
    } else if (arg === "--target") {
      target = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (!arg.startsWith("-") && !source) {
      source = arg;
    }
  }
  return { source, target, execute };
}

const invokedDirectly =
  !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(redact(message));
    process.exit(1);
  });
}
