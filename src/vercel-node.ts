import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleVercelRequest } from "./vercel.js";

/**
 * @vercel/node (req, res) adapter. api/index.ts and api/[...path].ts default-export
 * this so the Node builder bundles `src/**` (no leftover `../src/*.ts` specifiers).
 */
export default async function handleVercelNode(req: VercelRequest, res: VercelResponse): Promise<void> {
  const response = await handleVercelRequest(toWebRequest(req));
  await send(res, response);
}

function header(req: VercelRequest, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function toWebRequest(req: VercelRequest): Request {
  const proto = header(req, "x-forwarded-proto") ?? "https";
  const host = header(req, "x-forwarded-host") ?? header(req, "host") ?? "localhost";
  const url = `${proto}://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
  }
  const method = (req.method ?? "GET").toUpperCase();
  const init: RequestInit = { method, headers };
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (typeof req.body === "string") {
      init.body = req.body;
    } else if (Buffer.isBuffer(req.body)) {
      init.body = new Uint8Array(req.body);
    } else if (req.body != null) {
      init.body = JSON.stringify(req.body);
    }
  }
  return new Request(url, init);
}

async function send(res: VercelResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (response.status === 204) {
    res.end();
    return;
  }
  res.end(Buffer.from(await response.arrayBuffer()));
}
