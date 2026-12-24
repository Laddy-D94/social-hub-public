/**
 * Shared Messages for Web Chromium launch.
 * Persistent --user-data-dir only. Never reads or prints cookies / SID / HSID.
 */

import {
  GMESSAGES_CONVERSATIONS_URL,
  GMESSAGES_WEB_URL,
} from "./profile-path.ts";
import type { GmessagesScrapedConversation } from "./scrape.ts";

export type GmessagesLaunchOpts = {
  profilePath: string;
  headless: boolean;
};

export type GmessagesLaunched = {
  context: import("playwright-core").BrowserContext;
  page: import("playwright-core").Page;
};

export async function launchGmessagesPersistentContext(
  opts: GmessagesLaunchOpts,
): Promise<GmessagesLaunched> {
  const { chromium } = await import("playwright-core");
  const chromePath = process.env.GMESSAGES_CHROME_PATH?.trim();
  const channel = process.env.GMESSAGES_CHROME_CHANNEL?.trim();
  const common = {
    headless: opts.headless,
    viewport: { width: 1400, height: 900 },
    timeout: 20_000,
    acceptDownloads: false,
    // Google rejects account sign-in (accounts.google.com/v3/signin/rejected ->
    // /web/welcome) for automation-flagged Chrome, and --password-store=basic
    // can't read keyring-encrypted cookies from a profile paired in plain Chrome.
    ignoreDefaultArgs: ["--enable-automation", "--password-store=basic", "--use-mock-keychain"],
    args: ["--disable-blink-features=AutomationControlled"],
  };

  // launchPersistentContext is Chromium --user-data-dir=opts.profilePath.
  // Do not also pass --user-data-dir in args (Playwright rejects the duplicate).
  const context = chromePath
    ? await chromium.launchPersistentContext(opts.profilePath, {
      ...common,
      executablePath: chromePath,
    })
    : await launchWithChannel(chromium, opts.profilePath, common, channel || "chrome");

  const page = context.pages()[0] ?? await context.newPage();
  return { context, page };
}

export async function launchWithChannel(
  chromium: typeof import("playwright-core").chromium,
  profilePath: string,
  common: {
    headless: boolean;
    viewport: { width: number; height: number };
    timeout: number;
    acceptDownloads: boolean;
  },
  channel: string,
): Promise<import("playwright-core").BrowserContext> {
  try {
    return await chromium.launchPersistentContext(profilePath, { ...common, channel });
  } catch {
    return chromium.launchPersistentContext(profilePath, common);
  }
}

export type ConversationClickResult = {
  clicked: boolean;
  method:
    | "deep_evaluate"
    | "href_locator"
    | "a11y_listitem"
    | "a11y_link"
    | "a11y_row"
    | "cdp"
    | "index"
    | "none";
};

/**
 * Open a conversation row. Pierces open shadow, then a11y roles, then CDP
 * (closed shadow). Do not rely on goto /web/conversations/<id> alone.
 */
export async function clickConversationRow(
  page: import("playwright-core").Page,
  conversation: GmessagesScrapedConversation,
): Promise<ConversationClickResult> {
  const id = conversation.id && !conversation.id.startsWith("title:")
    ? conversation.id
    : undefined;
  const title = conversation.title?.trim();

  if (id) {
    const deep = await page.evaluate(
      `(() => {
        var needle = ${JSON.stringify(id)};
        function queryAllDeep(selector) {
          var out = [];
          var seen = [];
          function walk(root) {
            if (!root || !root.querySelectorAll) return;
            var found = root.querySelectorAll(selector);
            for (var i = 0; i < found.length; i++) {
              if (seen.indexOf(found[i]) >= 0) continue;
              seen.push(found[i]);
              out.push(found[i]);
            }
            var all = root.querySelectorAll("*");
            for (var j = 0; j < all.length; j++) {
              if (all[j].shadowRoot) walk(all[j].shadowRoot);
            }
          }
          walk(document);
          return out;
        }
        var nodes = queryAllDeep('a[href*="/conversations/"], mws-conversation-list-item, [data-e2e-conversation-id], [data-conversation-id]');
        for (var i = 0; i < nodes.length; i++) {
          var el = nodes[i];
          var href = (el.getAttribute && el.getAttribute("href")) || "";
          var dataId = (el.getAttribute && (el.getAttribute("data-e2e-conversation-id") || el.getAttribute("data-conversation-id"))) || "";
          if (href.indexOf(needle) >= 0 || dataId === needle) {
            el.click();
            return true;
          }
          var inner = el.querySelector ? el.querySelector('a[href*="/conversations/"]') : null;
          var innerHref = (inner && inner.getAttribute && inner.getAttribute("href")) || "";
          if (inner && innerHref.indexOf(needle) >= 0) {
            inner.click();
            return true;
          }
        }
        return false;
      })()`,
    ).catch(() => false);
    if (deep) return { clicked: true, method: "deep_evaluate" };

    const hrefClicked = await page.locator(`a[href*="${id}"]`).first()
      .click({ timeout: 4_000 }).then(() => true).catch(() => false);
    if (hrefClicked) return { clicked: true, method: "href_locator" };
  }

  if (title) {
    const name = new RegExp(escapeRegExp(title), "i");
    const listitem = await page.getByRole("listitem", { name }).first()
      .click({ timeout: 5_000 }).then(() => true).catch(() => false);
    if (listitem) return { clicked: true, method: "a11y_listitem" };
    const link = await page.getByRole("link", { name }).first()
      .click({ timeout: 4_000 }).then(() => true).catch(() => false);
    if (link) return { clicked: true, method: "a11y_link" };
    const row = await page.getByRole("row", { name }).first()
      .click({ timeout: 3_000 }).then(() => true).catch(() => false);
    if (row) return { clicked: true, method: "a11y_row" };
  }

  const cdp = await clickConversationViaCdp(page, { id, title });
  if (cdp) return { clicked: true, method: "cdp" };

  if (conversation.index != null) {
    const items = page.locator(
      "mws-conversation-list-item, [data-e2e-conversation-id], a[href*='/conversations/']",
    );
    const indexed = await items.nth(conversation.index).click({ timeout: 8_000 })
      .then(() => true).catch(() => false);
    if (indexed) return { clicked: true, method: "index" };
  }
  return { clicked: false, method: "none" };
}

type CdpDomNode = {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  contentDocument?: CdpDomNode;
  shadowRootType?: string;
};

async function clickConversationViaCdp(
  page: import("playwright-core").Page,
  target: { id?: string; title?: string },
): Promise<boolean> {
  if (!target.id && !target.title) return false;
  try {
    const client = await page.context().newCDPSession(page);
    try {
      const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
      const backendNodeId = findCdpConversationNode(root as CdpDomNode, target);
      if (backendNodeId == null) return false;
      await client.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);
      const resolved = await client.send("DOM.resolveNode", { backendNodeId });
      const objectId = resolved.object?.objectId;
      if (!objectId) return false;
      await client.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function () { this.click(); }",
      });
      return true;
    } finally {
      await client.detach().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

function findCdpConversationNode(
  node: CdpDomNode | undefined,
  target: { id?: string; title?: string },
): number | undefined {
  if (!node) return undefined;
  const attrs = cdpAttrMap(node.attributes);
  const href = attrs.href || "";
  const dataId = attrs["data-e2e-conversation-id"] || attrs["data-conversation-id"] || "";
  const label = (attrs["aria-label"] || attrs["data-e2e-conversation-name"] || "").toLowerCase();
  const title = target.title?.toLowerCase();
  if (target.id && (href.includes(target.id) || dataId === target.id) && node.backendNodeId != null) {
    return node.backendNodeId;
  }
  if (title && label.includes(title) && node.backendNodeId != null) {
    return node.backendNodeId;
  }
  for (const child of node.children ?? []) {
    const found = findCdpConversationNode(child, target);
    if (found != null) return found;
  }
  for (const shadow of node.shadowRoots ?? []) {
    const found = findCdpConversationNode(shadow, target);
    if (found != null) return found;
  }
  if (node.contentDocument) return findCdpConversationNode(node.contentDocument, target);
  return undefined;
}

function cdpAttrMap(attributes: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attributes) return out;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    out[attributes[i] ?? ""] = attributes[i + 1] ?? "";
  }
  return out;
}

export function pagePathname(page: import("playwright-core").Page): string {
  try {
    return new URL(page.url()).pathname;
  } catch {
    return String(page.url() ?? "").split("?")[0] || "";
  }
}

export function conversationPathIsOpen(path: string, id?: string): boolean {
  if (!id || id.startsWith("title:")) return false;
  const escaped = escapeRegExp(id);
  return new RegExp(`/conversations/${escaped}(?:/|$|\\?|#)`, "i").test(path);
}

export function conversationHref(id: string): string {
  return `${GMESSAGES_CONVERSATIONS_URL}/${encodeURIComponent(id)}`;
}

export function conversationsStartUrl(): string {
  return GMESSAGES_CONVERSATIONS_URL;
}

export function webStartUrl(): string {
  return GMESSAGES_WEB_URL;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
