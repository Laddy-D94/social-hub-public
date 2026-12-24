/**
 * Playwright/DOM extractors for messages.google.com/web.
 *
 * Browser payloads are pure JS strings. Never pass a TS/tsx function to
 * page.evaluate — esbuild injects `__name`, which does not exist in the page.
 * They never read cookies, SID, HSID, or localStorage.
 */

export type GmessagesScrapedConversation = {
  id: string;
  title?: string;
  snippet?: string;
  /** Full list-row aria-label (preview source). Never cookies. */
  label?: string;
  href?: string;
  isGroup?: boolean;
  index?: number;
};

/** Selector counts for a sanitized empty-scrape debug dump. */
export type GmessagesSelectorCounts = {
  conversation_links: number;
  list_items: number;
  text_message_parts: number;
  said_aria: number;
  composer: number;
  path?: string;
  /** Path-only conversation hrefs (`/web/conversations/new` vs opaque id). */
  link_hrefs?: string[];
  shadow_walked?: boolean;
  shadow_roots?: number;
  open_shadow_roots?: number;
  closed_shadow_hint?: boolean;
  /** Count of accessibility-tree row names (not bodies). */
  a11y_row_names?: number;
};

const TIME_LIKE =
  /^(?:\d{1,2}:\d{2}(?:\s*[AP]M)?|\d{1,2}\s*[AP]M|Yesterday|Today|Mon|Tue|Wed|Thu|Fri|Sat|Sun|[A-Z][a-z]{2}\s+\d{1,2})$/i;

/**
 * Preview text from a conversation list row. Messages for Web often puts
 * "Name, snippet, 4:20 PM" in aria-label and does not expose a `.snippet` node.
 */
export function listRowPreviewText(row: {
  snippet?: string;
  title?: string;
  label?: string;
}): string {
  const direct = row.snippet?.trim();
  if (direct) return direct;

  const label = row.label?.trim();
  if (!label) return "";

  const parts = label
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return "";

  let start = 0;
  const title = row.title?.trim();
  if (title && parts[0]?.toLowerCase() === title.toLowerCase()) start = 1;

  let end = parts.length;
  if (TIME_LIKE.test(parts[end - 1] ?? "")) end -= 1;

  const preview = parts.slice(start, end).join(", ").trim();
  if (!preview || preview.toLowerCase() === title?.toLowerCase()) return "";
  return preview;
}

export type GmessagesScrapedMessage = {
  id: string;
  conversationId?: string;
  text?: string;
  timestamp?: string | number;
  incoming?: boolean;
  outbound?: boolean;
  senderName?: string;
  senderPhone?: string;
};

export type GmessagesDomState = "paired" | "needs_pairing" | "phone_unreachable" | "other_session";

export type GmessagesPairingSnapshot = {
  url?: string;
  hasQr?: boolean;
  hasConversationList?: boolean;
  hasComposer?: boolean;
  /** At least one real conversation row/link (not just the empty list shell). */
  hasConversationItem?: boolean;
  bodyText?: string;
};

/** Paired page that is still connecting to the phone with an empty list. */
export function isGmessagesListSettling(snapshot: GmessagesPairingSnapshot): boolean {
  if (snapshot.hasConversationItem) return false;
  return /\bConnecting\b/.test(snapshot.bodyText ?? "");
}

/** "Use Google Messages for web here? ... open in more than one tab or browser" */
export const GMESSAGES_OTHER_SESSION_TEXT = /open in more than one tab or browser|Use Google Messages for web here\?/i;

const PAIRING_HINT =
  /scan (the )?qr|use messages(?: for web)?|link your (?:phone|device)|pair(ing)? (your )?phone|qr code/i;

/** Detect pairing vs inbox from a DOM snapshot. Never waits for a QR scan. */
export function detectPairingFromSnapshot(snapshot: GmessagesPairingSnapshot): GmessagesDomState {
  const url = snapshot.url ?? "";
  if (/\/web\/(?:u\/\d+\/)?authentication\b/i.test(url) || /[?&]pairing=1\b/i.test(url)) {
    return "needs_pairing";
  }
  if (/\/web\/(?:u\/\d+\/)?unableToConnect\b/i.test(url)) return "phone_unreachable";
  if (GMESSAGES_OTHER_SESSION_TEXT.test(snapshot.bodyText ?? "")) return "other_session";
  if (snapshot.hasConversationList || snapshot.hasComposer) {
    return "paired";
  }
  if (snapshot.hasQr) return "needs_pairing";
  if (PAIRING_HINT.test(snapshot.bodyText ?? "")) return "needs_pairing";
  if (/\/web\/(?:u\/\d+\/)?conversations\b/i.test(url)) return "paired";
  return "needs_pairing";
}

/**
 * Pure JS expressions / functions for Playwright page.evaluate.
 * Runtime string values — never a tsx-transformed function (no `__name`).
 */
export const GMESSAGES_EVALUATE_SOURCES = {
  pairingSnapshot: `(() => {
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
  var links = queryAllDeep('a[href*="/conversations/"]');
  var hasThreadLink = false;
  for (var i = 0; i < links.length; i++) {
    var href = links[i].getAttribute("href") || "";
    var decodedHref = href;
    try { decodedHref = decodeURIComponent(href); } catch (err) { decodedHref = href; }
    if (
      /\\/conversations\\/[^/?#&]+/.test(decodedHref)
      && !/\\/conversations\\/(new|start|archived|spam)\\b/i.test(decodedHref)
      && !/\\/conversations\\/new(%26|&)/i.test(href)
      && !/\\/conversations\\/new(%26|&)/i.test(decodedHref)
    ) {
      hasThreadLink = true;
      break;
    }
  }
  return {
    url: location.href,
    hasQr: Boolean(document.querySelector("mw-qr-code, mws-qr-code, [data-e2e-qr-code], img[alt*='QR' i]")),
    hasConversationList: Boolean(
      document.querySelector("mws-conversations-list, mws-conversation-list, mws-conversation-list-item, mw-conversation-list-item")
      || hasThreadLink,
    ),
    hasConversationItem: Boolean(
      document.querySelector("mws-conversation-list-item, mw-conversation-list-item")
      || hasThreadLink,
    ),
    hasComposer: Boolean(
      document.querySelector("textarea[aria-label*='message' i], textarea[aria-label*='RCS' i], textarea[aria-label*='SMS' i]"),
    ),
    bodyText: (document.body && document.body.innerText ? document.body.innerText : "").slice(0, 2000),
  };
})()`,
  conversations: `function (limit) {
  function decode(value) {
    try { return decodeURIComponent(value); } catch (err) { return value; }
  }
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
      var frames = root.querySelectorAll ? root.querySelectorAll("iframe") : [];
      for (var f = 0; f < frames.length; f++) {
        try {
          var doc = frames[f].contentDocument || (frames[f].contentWindow && frames[f].contentWindow.document);
          if (doc) walk(doc);
        } catch (err) {}
      }
    }
    walk(document);
    return out;
  }
  function texts(el) {
    var parts = [];
    if (!el) return parts;
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    var n;
    while ((n = walker.nextNode())) {
      var t = String(n.textContent || "").replace(/\\s+/g, " ").trim();
      if (t) parts.push(t);
    }
    return parts;
  }
  function hrefOf(el) {
    if (!el) return "";
    if (el.getAttribute && el.getAttribute("href")) return el.getAttribute("href");
    var a = el.querySelector ? el.querySelector("a[href*='conversations']") : null;
    return (a && a.getAttribute("href")) || "";
  }
  function reservedId(id) {
    var raw = String(id || "");
    var decoded = decode(raw);
    var cleaned = decoded.split(/[?&#]/)[0].replace(/\\s+/g, "").trim();
    if (!cleaned) return true;
    if (/^(new|start|archived|spam)$/i.test(cleaned)) return true;
    if (/^(new|start|archived|spam)(?:$|[?&#%])/i.test(raw) || /^(new|start|archived|spam)(?:$|[?&#%])/i.test(decoded)) return true;
    if (/^new(%26|&)/i.test(raw) || /^new(%26|&)/i.test(decoded)) return true;
    if (/\\/conversations\\/new(%26|&)/i.test(raw) || /\\/conversations\\/new(%26|&)/i.test(decoded)) return true;
    return false;
  }
  function conversationId(href) {
    var raw = String(href || "");
    var decoded = decode(raw);
    var m = decoded.match(/\\/conversations\\/([^/?#&]+)/) || raw.match(/\\/conversations\\/([^/?#&]+)/);
    if (!m) return "";
    var id = decode(m[1]).split(/[?&#]/)[0];
    if (reservedId(id) || reservedId(m[1]) || reservedId(raw) || reservedId(decoded)) return "";
    return id;
  }
  var listNodes = queryAllDeep(
    "mws-conversation-list-item, mw-conversation-list-item, mws-conversation-item, mw-conversation-item, mws-list-item, mw-list-item, [data-e2e-conversation-id], [data-conversation-id], [data-thread-id]",
  );
  var linkNodes = queryAllDeep("a[href*='/conversations/']");
  var nodes = listNodes.slice();
  for (var li = 0; li < linkNodes.length; li += 1) {
    if (conversationId(hrefOf(linkNodes[li]))) nodes.push(linkNodes[li]);
  }
  var seen = {};
  var out = [];
  var max = Number.isFinite(limit) && limit > 0 ? limit : 20;
  for (var i = 0; i < nodes.length && out.length < max; i += 1) {
    var el = nodes[i];
    if (!el) continue;
    var href = hrefOf(el);
    var attrId =
      (el.getAttribute && (el.getAttribute("data-e2e-conversation-id")
        || el.getAttribute("data-conversation-id")
        || el.getAttribute("data-thread-id")))
      || "";
    if (reservedId(attrId)) attrId = "";
    var hrefId = conversationId(href);
    if (!hrefId && /\\/conversations\\/(new|start|archived|spam)\\b/i.test(href)) continue;
    var rawId = attrId || hrefId;
    var nameEl = el.querySelector
      ? el.querySelector(".name, h2, h3, [data-e2e-conversation-name]")
      : null;
    var bits = texts(el);
    var title =
      (nameEl && nameEl.textContent ? nameEl.textContent : "").replace(/\\s+/g, " ").trim()
      || (el.getAttribute && el.getAttribute("aria-label") ? el.getAttribute("aria-label").split(",")[0].trim() : "")
      || bits[0]
      || "";
    var snippetEl = el.querySelector
      ? el.querySelector(".snippet, .preview, [data-e2e-snippet], [class*='snippet'], [class*='preview']")
      : null;
    var snippet =
      (snippetEl && snippetEl.textContent ? snippetEl.textContent : "").replace(/\\s+/g, " ").trim()
      || bits[1]
      || "";
    var label = (el.getAttribute && el.getAttribute("aria-label")) || "";
    if (!snippet && label) {
      var parts = label.split(",").map(function (p) { return p.replace(/\\s+/g, " ").trim(); }).filter(Boolean);
      if (parts.length >= 2) {
        var last = parts[parts.length - 1] || "";
        var looksTime = /^\\d{1,2}:\\d{2}/.test(last) || /\\b(?:AM|PM)\\b/i.test(last) || /yesterday|today/i.test(last);
        var start = (title && parts[0] && parts[0].toLowerCase() === title.toLowerCase()) ? 1 : 0;
        var end = looksTime ? parts.length - 1 : parts.length;
        snippet = parts.slice(start, end).join(", ").trim();
        if (snippet && title && snippet.toLowerCase() === title.toLowerCase()) snippet = "";
      }
    }
    if (!snippet) {
      var rawText = String(el.innerText || "").replace(/\\r/g, "");
      var lines = rawText.split(/\\n+/).map(function (l) { return l.replace(/\\s+/g, " ").trim(); }).filter(Boolean);
      if (lines.length >= 2) {
        var candidate = lines[1];
        if (candidate && candidate !== title && !/^\\d{1,2}:\\d{2}/.test(candidate)) snippet = candidate;
      }
    }
    var isGroup =
      (el.hasAttribute && el.hasAttribute("data-is-group"))
      || /group (?:mms|rcs|chat|conversation)|,\\s*.+,/i.test(label);
    var id = rawId || (title && !/^(start chat|new conversation|new message|compose)$/i.test(title) ? "title:" + title : "");
    if (!id || reservedId(id) || seen[id]) continue;
    seen[id] = true;
    out.push({
      id: id,
      title: title || undefined,
      snippet: snippet || undefined,
      label: label || undefined,
      href: href || undefined,
      isGroup: isGroup,
      index: i,
    });
  }
  return out;
}`,
  /**
   * True only when a message pane node is present. Do not treat
   * /web/conversations/<id> pathname as ready — Messages may land on that
   * URL before the pane hydrates.
   */
  messagesReady:
    `Boolean(document.querySelector("mws-text-message-part, mms-text-message-part, mws-message-wrapper, [data-e2e-message-id], [data-message-id]")) || Array.from(document.querySelectorAll("[aria-label]")).some(function (el) { return /said:/i.test(el.getAttribute("aria-label") || ""); })`,
  /**
   * True only when a real conversation row exists. A Start-chat
   * `/conversations/new` link is not list-ready.
   */
  listReady: `(() => {
  function decode(value) {
    try { return decodeURIComponent(value); } catch (err) { return value; }
  }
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
      var frames = root.querySelectorAll("iframe");
      for (var f = 0; f < frames.length; f++) {
        try {
          var doc = frames[f].contentDocument || (frames[f].contentWindow && frames[f].contentWindow.document);
          if (doc) walk(doc);
        } catch (err) {}
      }
    }
    walk(document);
    return out;
  }
  function reservedId(id) {
    var raw = String(id || "");
    var decoded = decode(raw);
    var cleaned = decoded.split(/[?&#]/)[0].replace(/\\s+/g, "").trim();
    if (!cleaned) return true;
    if (/^(new|start|archived|spam)$/i.test(cleaned)) return true;
    if (/^(new|start|archived|spam)(?:$|[?&#%])/i.test(raw) || /^(new|start|archived|spam)(?:$|[?&#%])/i.test(decoded)) return true;
    if (/^new(%26|&)/i.test(raw) || /^new(%26|&)/i.test(decoded)) return true;
    if (/\\/conversations\\/new(%26|&)/i.test(raw) || /\\/conversations\\/new(%26|&)/i.test(decoded)) return true;
    return false;
  }
  function conversationId(href) {
    var raw = String(href || "");
    var decoded = decode(raw);
    var m = decoded.match(/\\/conversations\\/([^/?#&]+)/) || raw.match(/\\/conversations\\/([^/?#&]+)/);
    if (!m) return "";
    var id = decode(m[1]).split(/[?&#]/)[0];
    if (reservedId(id) || reservedId(m[1]) || reservedId(raw) || reservedId(decoded)) return "";
    return id;
  }
  function hrefOf(el) {
    if (!el) return "";
    if (el.getAttribute && el.getAttribute("href")) return el.getAttribute("href");
    var a = el.querySelector ? el.querySelector("a[href*='conversations']") : null;
    return (a && a.getAttribute("href")) || "";
  }
  var items = queryAllDeep(
    "mws-conversation-list-item, mw-conversation-list-item, mws-conversation-item, mw-conversation-item, mws-list-item, mw-list-item, [data-e2e-conversation-id], [data-conversation-id], [data-thread-id]",
  );
  for (var i = 0; i < items.length; i++) {
    var el = items[i];
    var attr =
      (el.getAttribute && (el.getAttribute("data-e2e-conversation-id")
        || el.getAttribute("data-conversation-id")
        || el.getAttribute("data-thread-id")))
      || "";
    if (attr && !reservedId(attr)) return true;
    if (conversationId(hrefOf(el))) return true;
  }
  var links = queryAllDeep("a[href*='/conversations/']");
  for (var k = 0; k < links.length; k++) {
    if (conversationId(hrefOf(links[k]))) return true;
  }
  return false;
})()`,
  debugCounts: `(() => {
  function decode(value) {
    try { return decodeURIComponent(value); } catch (err) { return value; }
  }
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
  function reservedId(id) {
    var raw = String(id || "");
    var decoded = decode(raw);
    var cleaned = decoded.split(/[?&#]/)[0].replace(/\\s+/g, "").trim();
    if (!cleaned) return true;
    if (/^(new|start|archived|spam)$/i.test(cleaned)) return true;
    if (/^(new|start|archived|spam)(?:$|[?&#%])/i.test(raw) || /^(new|start|archived|spam)(?:$|[?&#%])/i.test(decoded)) return true;
    if (/^new(%26|&)/i.test(raw) || /^new(%26|&)/i.test(decoded)) return true;
    return false;
  }
  function sanitizeHref(href) {
    var decoded = decode(String(href || ""));
    var m = decoded.match(/\\/(?:web\\/)?conversations\\/([^/?#&]+)/i)
      || String(href || "").match(/\\/(?:web\\/)?conversations\\/([^/?#&]+)/i);
    if (m) {
      var id = decode(m[1]).split(/[?&#]/)[0];
      if (reservedId(id) || reservedId(decoded)) return "/web/conversations/" + String(id || "new").toLowerCase();
      return "/web/conversations/" + id;
    }
    try { return new URL(decoded, location.origin).pathname; } catch (err) {
      return decoded.split(/[?#]/)[0] || "";
    }
  }
  var shadowRoots = 0;
  var closedHint = false;
  function countShadows(root) {
    if (!root || !root.querySelectorAll) return;
    var all = root.querySelectorAll("*");
    for (var s = 0; s < all.length; s++) {
      var tag = (all[s].tagName || "").toLowerCase();
      if (all[s].shadowRoot) {
        shadowRoots += 1;
        countShadows(all[s].shadowRoot);
      } else if (/^mw[s]?-/.test(tag)) {
        closedHint = true;
      }
    }
    var frames = root.querySelectorAll("iframe");
    for (var f = 0; f < frames.length; f++) {
      try {
        var doc = frames[f].contentDocument || (frames[f].contentWindow && frames[f].contentWindow.document);
        if (doc) countShadows(doc);
      } catch (err) {}
    }
  }
  countShadows(document);
  var links = queryAllDeep('a[href*="/conversations/"]');
  var hrefs = [];
  for (var i = 0; i < links.length; i++) {
    var shaped = sanitizeHref(links[i].getAttribute("href") || "");
    if (shaped && hrefs.indexOf(shaped) < 0) hrefs.push(shaped);
  }
  return {
    conversation_links: links.length,
    list_items: queryAllDeep(
      "mws-conversation-list-item, mw-conversation-list-item, mws-conversation-item, mw-conversation-item, mws-list-item, mw-list-item, [data-e2e-conversation-id], [data-conversation-id], [data-thread-id]",
    ).length,
    text_message_parts: queryAllDeep("mws-text-message-part, mms-text-message-part").length,
    said_aria: queryAllDeep("[aria-label]").filter(function (el) {
      return /said:/i.test(el.getAttribute("aria-label") || "");
    }).length,
    composer: queryAllDeep("textarea, [contenteditable='true']").length,
    path: location.pathname || "",
    link_hrefs: hrefs,
    shadow_walked: shadowRoots > 0,
    shadow_roots: shadowRoots,
    open_shadow_roots: shadowRoots,
    closed_shadow_hint: closedHint
  };
})()`,
  messages: `function (limit) {
  function decode(value) {
    try { return decodeURIComponent(value); } catch (err) { return value; }
  }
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
  function parseAria(aria) {
    var trimmed = String(aria || "").trim();
    if (!trimmed) return {};
    var match = trimmed.match(
      /^(?<sender>.+?) said:\\s*(?<content>[\\s\\S]+?)\\s+(?<dir>Sent|Received) on (?<date>.+?) at (?<time>.+?)\\./i,
    );
    if (!match || !match.groups) {
      if (/said:|Sent on|Received on/i.test(trimmed)) return { text: trimmed.slice(0, 2000) };
      return {};
    }
    var sender = match.groups.sender ? match.groups.sender.trim() : "";
    var content = match.groups.content ? match.groups.content.trim() : "";
    var incoming = /^received$/i.test(match.groups.dir || "");
    var outbound = /^sent$/i.test(match.groups.dir || "");
    var when = Date.parse((match.groups.date || "") + " " + (match.groups.time || ""));
    var timestamp = Number.isFinite(when) ? when : undefined;
    var you = sender ? /^(you|me)$/i.test(sender) : false;
    return {
      senderName: sender && !you ? sender : you ? "You" : undefined,
      text: content,
      timestamp: timestamp,
      incoming: you || outbound ? false : incoming ? true : undefined,
      fallbackId: timestamp != null && content ? "aria:" + timestamp + ":" + content.slice(0, 24) : undefined,
    };
  }
  function inConversationList(el) {
    var node = el;
    for (var d = 0; d < 8 && node; d += 1) {
      var name = (node.tagName || "").toLowerCase();
      if (name === "mws-conversation-list-item" || name === "mw-conversation-list-item" || name === "mws-conversations-list") {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }
  var rawHref = String(location.href || "");
  var decodedHref = decode(rawHref);
  var idMatch = decodedHref.match(/\\/conversations\\/([^/?#&]+)/) || rawHref.match(/\\/conversations\\/([^/?#&]+)/);
  var decodedConversation = idMatch ? decode(idMatch[1]).split(/[?&#]/)[0] : undefined;
  if (
    decodedConversation
    && (
      /^(new|start|archived|spam)$/i.test(decodedConversation)
      || /^(new|start|archived|spam)(?:$|[?&#%])/i.test(decodedConversation)
      || /^new(%26|&)/i.test(decodedConversation)
      || /^new(%26|&)/i.test(idMatch[1] || "")
    )
  ) {
    decodedConversation = undefined;
  }
  var nodes = queryAllDeep(
    "mws-text-message-part, mms-text-message-part, mws-message-wrapper, mms-message, [data-message-id], [aria-label*='said:']",
  );
  var max = Number.isFinite(limit) && limit > 0 ? limit : 30;
  var collected = [];
  for (var i = 0; i < nodes.length; i += 1) {
    var el = nodes[i];
    if (!el || inConversationList(el)) continue;
    var parsed = parseAria(el.getAttribute ? el.getAttribute("aria-label") || "" : "");
    var inner = el.querySelector
      ? el.querySelector("mws-text-message-part, .text-msg, [data-e2e-message-text]")
      : null;
    var text =
      parsed.text
      || (inner && inner.textContent ? inner.textContent : "").replace(/\\s+/g, " ").trim();
    if (!text) continue;
    var rawId =
      (el.getAttribute && (el.getAttribute("data-message-id") || el.getAttribute("id")))
      || parsed.fallbackId
      || "dom:" + i + ":" + String(parsed.timestamp || "") + ":" + text.slice(0, 24);
    collected.push({
      id: String(rawId),
      conversationId: decodedConversation,
      text: text,
      timestamp: parsed.timestamp,
      incoming: parsed.incoming,
      outbound: parsed.incoming === false ? true : parsed.incoming === true ? false : undefined,
      senderName: parsed.senderName,
    });
  }
  function idRank(id) {
    var s = String(id || "");
    if (!s) return 99;
    if (s.indexOf("dom:") === 0) return 40;
    if (s.indexOf("snippet:") === 0) return 30;
    if (s.indexOf("aria:") === 0) return 10;
    return 0;
  }
  function preferRow(current, next) {
    var takeNext = idRank(next.id) < idRank(current.id);
    var preferred = takeNext ? next : current;
    var other = takeNext ? current : next;
    var aria = String(preferred.id || "").indexOf("aria:") === 0
      ? preferred
      : String(other.id || "").indexOf("aria:") === 0 ? other : null;
    var incoming = aria && aria.incoming != null
      ? aria.incoming
      : preferred.incoming != null ? preferred.incoming : other.incoming;
    var outbound = aria && aria.outbound != null
      ? aria.outbound
      : preferred.outbound != null ? preferred.outbound : other.outbound;
    if (incoming === true) outbound = false;
    if (incoming === false) outbound = true;
    return {
      id: preferred.id,
      conversationId: preferred.conversationId || other.conversationId,
      text: preferred.text || other.text,
      timestamp: preferred.timestamp != null ? preferred.timestamp : other.timestamp,
      incoming: incoming,
      outbound: outbound,
      senderName: preferred.senderName || other.senderName,
    };
  }
  var best = {};
  var order = [];
  for (var c = 0; c < collected.length; c += 1) {
    var row = collected[c];
    var fp = String(row.conversationId || "") + "::" + String(row.text || "").replace(/\\s+/g, " ").trim().toLowerCase();
    if (!fp || fp === "::") continue;
    if (!best[fp]) {
      best[fp] = row;
      order.push(fp);
      continue;
    }
    best[fp] = preferRow(best[fp], row);
  }
  collected = [];
  for (var o = 0; o < order.length; o += 1) collected.push(best[order[o]]);
  if (collected.length > max) collected = collected.slice(collected.length - max);
  return collected;
}`,
} as const;

/** Build a page.evaluate expression. Source is already JS; arg is JSON-serialized. */
export function gmessagesEvaluateExpression(source: string, arg?: unknown): string {
  if (arguments.length < 2) return source;
  return `(${source})(${JSON.stringify(arg)})`;
}

export function parseMessageAria(aria: string): {
  senderName?: string;
  senderPhone?: string;
  text?: string;
  timestamp?: number;
  incoming?: boolean;
  fallbackId?: string;
} {
  const trimmed = aria.trim();
  if (!trimmed) return {};
  const match = trimmed.match(
    /^(?<sender>.+?) said:\s*(?<content>[\s\S]+?)\s+(?<dir>Sent|Received) on (?<date>.+?) at (?<time>.+?)\./i,
  );
  if (!match?.groups) {
    return { text: trimmed.slice(0, 2000) };
  }
  const sender = match.groups.sender?.trim();
  const content = match.groups.content?.trim();
  const incoming = /^received$/i.test(match.groups.dir ?? "");
  const outbound = /^sent$/i.test(match.groups.dir ?? "");
  const when = Date.parse(`${match.groups.date ?? ""} ${match.groups.time ?? ""}`);
  const timestamp = Number.isFinite(when) ? when : undefined;
  const you = sender ? /^(you|me)$/i.test(sender) : false;
  return {
    senderName: sender && !you ? sender : you ? "You" : undefined,
    text: content,
    timestamp,
    incoming: you || outbound ? false : incoming ? true : undefined,
    fallbackId: timestamp != null && content
      ? `aria:${timestamp}:${content.slice(0, 24)}`
      : undefined,
  };
}

const RESERVED_CONVERSATION_ID = /^(new|start|archived|spam)$/i;
const RESERVED_CONVERSATION_PREFIX = /^(new|start|archived|spam)(?:$|[?&#%])/i;
const COMPOSE_NEW_QUERY = /^new(%26|&)/i;
const COMPOSE_NEW_HREF = /\/conversations\/new(%26|&)/i;
const COMPOSE_TITLE = /^(start chat|new conversation|new message|compose)$/i;
/** Account-switcher chrome, not a personal SMS thread. */
const GOOGLE_ACCOUNT_CHROME = /^(?:title:)?google account(?:\s*:|\s*$)/i;

export function scrapedMessageIdRank(id: string): number {
  const value = String(id ?? "");
  if (!value) return 99;
  if (value.startsWith("dom:")) return 40;
  if (value.startsWith("snippet:")) return 30;
  if (value.startsWith("aria:")) return 10;
  return 0;
}

function normalizeScrapedText(text: string | undefined): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Strip trailing emoji / punctuation so `Here!❤️` and `Here!.` share a fingerprint. */
export function stripTrailingMessageDecorations(text: string): string {
  return text.replace(/(?:[\s.!?,;:…]+|\p{Extended_Pictographic}\uFE0F?)+$/gu, "").trim();
}

function messageFingerprint(
  conversationId: string | undefined,
  text: string | undefined,
): string | undefined {
  const normalized = normalizeScrapedText(text);
  if (!normalized) return undefined;
  return `${conversationId ?? ""}::${normalized}`;
}

function softMessageFingerprint(
  conversationId: string | undefined,
  text: string | undefined,
): string | undefined {
  const normalized = normalizeScrapedText(text);
  if (!normalized) return undefined;
  const soft = stripTrailingMessageDecorations(normalized);
  if (!soft) return undefined;
  return `${conversationId ?? ""}::${soft}`;
}

const PREFIX_MATCH_MIN = 12;
const SHARED_HEAD_CHARS = 24;

function conversationsCompatible(
  a: GmessagesScrapedMessage,
  b: GmessagesScrapedMessage,
): boolean {
  const left = (a.conversationId ?? "").trim();
  const right = (b.conversationId ?? "").trim();
  if (!left || !right) return true;
  return left === right;
}

function textsArePrefixOrHeadMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= PREFIX_MATCH_MIN && longer.startsWith(shorter)) return true;
  return a.length >= SHARED_HEAD_CHARS
    && b.length >= SHARED_HEAD_CHARS
    && a.slice(0, SHARED_HEAD_CHARS) === b.slice(0, SHARED_HEAD_CHARS);
}

function shouldMergeScrapedMessages(
  a: GmessagesScrapedMessage,
  b: GmessagesScrapedMessage,
): boolean {
  if (!conversationsCompatible(a, b)) return false;
  const left = stripTrailingMessageDecorations(normalizeScrapedText(a.text));
  const right = stripTrailingMessageDecorations(normalizeScrapedText(b.text));
  if (!left || !right) return false;
  return textsArePrefixOrHeadMatch(left, right);
}

function pickMergedText(
  preferred: string | undefined,
  other: string | undefined,
): string | undefined {
  const a = preferred?.trim() ?? "";
  const b = other?.trim() ?? "";
  if (!a) return other;
  if (!b) return preferred;
  const softA = stripTrailingMessageDecorations(normalizeScrapedText(a));
  const softB = stripTrailingMessageDecorations(normalizeScrapedText(b));
  if (softA && softB && textsArePrefixOrHeadMatch(softA, softB) && b.length > a.length) {
    return other;
  }
  return preferred;
}

export function preferScrapedMessage(
  current: GmessagesScrapedMessage,
  next: GmessagesScrapedMessage,
): GmessagesScrapedMessage {
  const takeNext = scrapedMessageIdRank(next.id) < scrapedMessageIdRank(current.id);
  const preferred = takeNext ? next : current;
  const other = takeNext ? current : next;
  const aria = preferred.id.startsWith("aria:")
    ? preferred
    : other.id.startsWith("aria:")
      ? other
      : undefined;
  const incoming = aria?.incoming ?? preferred.incoming ?? other.incoming;
  let outbound = aria?.outbound ?? preferred.outbound ?? other.outbound;
  if (incoming === true) outbound = false;
  if (incoming === false) outbound = true;
  return {
    ...other,
    ...preferred,
    id: preferred.id,
    conversationId: preferred.conversationId || other.conversationId,
    text: pickMergedText(preferred.text, other.text),
    timestamp: preferred.timestamp ?? other.timestamp,
    incoming,
    outbound,
    senderName: preferred.senderName || other.senderName,
    senderPhone: preferred.senderPhone || other.senderPhone,
  };
}

/**
 * Collapse the same SMS scraped twice as `dom:N::text` and `aria:ts:text`.
 * Fingerprint is conversationId + normalized text only — direction conflicts
 * do not keep both. Prefer real message-id, then aria, then snippet, then dom.
 */
export function dedupeScrapedMessages(
  messages: GmessagesScrapedMessage[],
): GmessagesScrapedMessage[] {
  const exact = new Map<string, GmessagesScrapedMessage>();
  const exactOrder: string[] = [];
  for (const message of messages) {
    const fp = messageFingerprint(message.conversationId, message.text);
    if (!fp) continue;
    const prev = exact.get(fp);
    if (!prev) {
      exact.set(fp, message);
      exactOrder.push(fp);
      continue;
    }
    exact.set(fp, preferScrapedMessage(prev, message));
  }

  const softToExact = new Map<string, string>();
  const merged = new Map<string, GmessagesScrapedMessage>();
  const outOrder: string[] = [];
  for (const fp of exactOrder) {
    const message = exact.get(fp);
    if (!message) continue;
    const soft = softMessageFingerprint(message.conversationId, message.text) ?? fp;
    const existingFp = softToExact.get(soft);
    if (!existingFp) {
      softToExact.set(soft, fp);
      merged.set(fp, message);
      outOrder.push(fp);
      continue;
    }
    const prev = merged.get(existingFp);
    if (prev) merged.set(existingFp, preferScrapedMessage(prev, message));
  }
  const softMerged = outOrder
    .map((fp) => merged.get(fp))
    .filter((row): row is GmessagesScrapedMessage => Boolean(row));
  return mergePrefixAndOrphanRows(softMerged);
}

function mergePrefixAndOrphanRows(
  rows: GmessagesScrapedMessage[],
): GmessagesScrapedMessage[] {
  const used = new Set<number>();
  const out: GmessagesScrapedMessage[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (used.has(i)) continue;
    let winner = rows[i]!;
    for (let j = i + 1; j < rows.length; j += 1) {
      if (used.has(j)) continue;
      const other = rows[j]!;
      if (!shouldMergeScrapedMessages(winner, other)) continue;
      winner = preferScrapedMessage(winner, other);
      used.add(j);
    }
    out.push(winner);
  }
  return out;
}

/** Account switcher / Google Account chrome — not a personal SMS thread. */
export function isAccountSwitcherConversation(conversation: {
  id?: string;
  title?: string;
  label?: string;
}): boolean {
  for (const field of [conversation.id, conversation.title, conversation.label]) {
    if (!field) continue;
    const raw = String(field).replace(/\s+/g, " ").trim();
    if (GOOGLE_ACCOUNT_CHROME.test(raw)) return true;
    const stripped = raw.replace(/^title:/i, "").trim();
    if (stripped !== raw && GOOGLE_ACCOUNT_CHROME.test(stripped)) return true;
  }
  return false;
}

function decodeHrefOrId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Path segment before `?` / `&` / `#`. Decode first so `new%26ec%3D…`
 * becomes `new`, not `new&ec=…`.
 */
export function conversationPathSegment(hrefOrId: string): string {
  const raw = String(hrefOrId ?? "").trim();
  if (!raw) return "";
  const decoded = decodeHrefOrId(raw);
  const matched = decoded.match(/\/conversations\/([^/?#&]+)/i)
    ?? raw.match(/\/conversations\/([^/?#&]+)/i);
  const segment = (matched?.[1] ?? decoded).split(/[?&#]/)[0]?.trim() ?? "";
  return decodeHrefOrId(segment);
}

/** Start-chat / compose / mailbox folders — not a personal thread. */
export function isReservedConversationId(hrefOrId: string): boolean {
  const raw = String(hrefOrId ?? "").trim();
  if (!raw) return false;
  if (COMPOSE_NEW_QUERY.test(raw) || COMPOSE_NEW_HREF.test(raw)) return true;
  if (RESERVED_CONVERSATION_PREFIX.test(raw)) return true;
  const decoded = decodeHrefOrId(raw);
  if (decoded !== raw) {
    if (COMPOSE_NEW_QUERY.test(decoded) || COMPOSE_NEW_HREF.test(decoded)) return true;
    if (RESERVED_CONVERSATION_PREFIX.test(decoded)) return true;
  }
  return RESERVED_CONVERSATION_ID.test(conversationPathSegment(raw));
}

export function isRealConversation(conversation: GmessagesScrapedConversation): boolean {
  if (!conversation.id?.trim()) return false;
  if (isReservedConversationId(conversation.id)) return false;
  if (conversation.href && isReservedConversationId(conversation.href)) return false;
  if (isAccountSwitcherConversation(conversation)) return false;
  if (conversation.id.startsWith("title:") && COMPOSE_TITLE.test(conversation.id.slice("title:".length))) {
    return false;
  }
  return true;
}

export function isPersonalConversation(conversation: GmessagesScrapedConversation): boolean {
  return isRealConversation(conversation) && conversation.isGroup !== true;
}

/** Path-only conversation href. Query values stripped; reserved ids stay `new`/`start`. */
export function sanitizeConversationHref(href: string): string {
  const raw = String(href ?? "").trim();
  if (!raw) return "";
  const decoded = decodeHrefOrId(raw);
  const matched = decoded.match(/\/(?:web\/)?conversations\/([^/?#&]+)/i)
    ?? raw.match(/\/(?:web\/)?conversations\/([^/?#&]+)/i);
  if (matched?.[1]) {
    const id = conversationPathSegment(matched[1] || decoded);
    if (isReservedConversationId(id) || isReservedConversationId(decoded) || isReservedConversationId(raw)) {
      return `/web/conversations/${(id || "new").toLowerCase()}`;
    }
    return `/web/conversations/${id}`;
  }
  try {
    return new URL(decoded, "https://messages.google.com").pathname;
  } catch {
    return decoded.split(/[?#]/)[0] ?? "";
  }
}

/**
 * List-ready when a real row or opaque `/conversations/<id>` link exists.
 * Compose `/conversations/new` is not ready.
 */
export function conversationListIsReady(hints: {
  listItemCount?: number;
  hrefs?: string[];
  a11yRowCount?: number;
}): boolean {
  if ((hints.listItemCount ?? 0) > 0) return true;
  if ((hints.a11yRowCount ?? 0) > 0) return true;
  for (const href of hints.hrefs ?? []) {
    if (!href || isReservedConversationId(href)) continue;
    const id = conversationPathSegment(href);
    if (id && !isReservedConversationId(id)) return true;
  }
  return false;
}

const A11Y_CHROME_NAME =
  /^(start chat|new conversation|new message|compose|search|menu|settings|more options|google account(?:\s*:.*)?|conversations|messages|archive|spam|select|close|back)$/i;

/** Build personal conversations from accessibility / locator row names when CSS list_items=0. */
export function conversationsFromAccessibilityNames(
  names: string[],
): GmessagesScrapedConversation[] {
  const seen: Record<string, true> = {};
  const out: GmessagesScrapedConversation[] = [];
  for (const raw of names) {
    const label = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!label || label.length > 200) continue;
    const title = label.split(",")[0]?.trim() || label;
    if (!title || A11Y_CHROME_NAME.test(title) || isReservedConversationId(title)) continue;
    if (COMPOSE_TITLE.test(title)) continue;
    const id = `title:${title}`;
    if (seen[id] || !isRealConversation({ id, title, label, isGroup: false })) continue;
    seen[id] = true;
    const snippet = listRowPreviewText({ title, label }) || undefined;
    out.push({
      id,
      title,
      snippet,
      label,
      isGroup: /group (?:mms|rcs|chat|conversation)/i.test(label),
    });
  }
  return out;
}
