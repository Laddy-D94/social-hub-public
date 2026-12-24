/**
 * Montauk-only Google Messages for Web outbound send.
 *
 * Playwright/DOM on the persistent Chrome profile. Never copies cookies.
 * Never prints SID / HSID / localStorage. Vercel must never open Chrome.
 *
 * Live send only when draft has BOTH approved_at and send_requested_at.
 */

import type { Client } from "@libsql/client";
import { asDraft, asThread } from "../../db/rows.ts";
import { recordAction } from "../../schema/actions.ts";
import type { SiDraft, SiThread } from "../../schema/types.ts";
import {
  clickConversationRow,
  conversationHref,
  conversationPathIsOpen,
  launchGmessagesPersistentContext,
  pagePathname,
  type ConversationClickResult,
} from "./browser.ts";
import {
  connectGmessages,
  GMESSAGES_API,
  readGmessagesConnectEnv,
  type GmessagesConnectEnv,
} from "./connect.ts";
import {
  discoverGmessagesConversations,
  LIST_READY_TIMEOUT_MS,
  resolveGmessagesHeadless,
} from "./poll.ts";
import {
  defaultGmessagesProfilePath,
  GMESSAGES_CONVERSATIONS_URL,
  GMESSAGES_TARGET,
  GMESSAGES_WEB_URL,
  gmessagesProfileExists,
  sanitizeGmessagesError,
} from "./profile-path.ts";
import {
  detectPairingFromSnapshot,
  GMESSAGES_EVALUATE_SOURCES,
  gmessagesEvaluateExpression,
  sanitizeConversationHref,
  type GmessagesDomState,
  type GmessagesPairingSnapshot,
  type GmessagesSelectorCounts,
} from "./scrape.ts";

/** Pure JS for page.evaluate — never a tsx function (no `__name`). */
const SEND_EVALUATE_SOURCES = {
  /**
   * Score Messages compose fields in open shadow. Skip sidebar search.
   * opts.action: probe | focus | type | verify. opts.body used for type/verify.
   */
  composerAction: `function (opts) {
  opts = opts || {};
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
  function hostChain(el) {
    var tags = [];
    var node = el;
    for (var d = 0; d < 14 && node; d++) {
      var name = String(node.tagName || "").toLowerCase();
      if (name) tags.push(name);
      var root = node.getRootNode ? node.getRootNode() : null;
      node = node.parentElement || (root && root.host) || null;
    }
    return tags;
  }
  function isSearchChrome(el) {
    var aria = ((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("placeholder"))) || "").toLowerCase();
    var role = ((el.getAttribute && el.getAttribute("role")) || "").toLowerCase();
    var type = ((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
    if (role === "searchbox" || type === "search" || /\\bsearch\\b/.test(aria)) return true;
    var tags = hostChain(el);
    for (var i = 0; i < tags.length; i++) {
      if (/search/.test(tags[i]) || tags[i] === "mws-conversations-list") return true;
    }
    return false;
  }
  function inCompose(el) {
    var tags = hostChain(el);
    for (var i = 0; i < tags.length; i++) {
      if (
        tags[i] === "mws-message-compose"
        || tags[i] === "mw-message-compose"
        || tags[i] === "mws-composer"
        || tags[i] === "mw-composer"
        || tags[i] === "mws-message-send-container"
      ) return true;
    }
    return false;
  }
  function scoreOf(el) {
    if (isSearchChrome(el)) return -1;
    var aria = ((el.getAttribute && el.getAttribute("aria-label")) || "").toLowerCase();
    var tag = String(el.tagName || "").toLowerCase();
    var editable = el.getAttribute && el.getAttribute("contenteditable") === "true";
    var score = 0;
    if (inCompose(el)) score += 80;
    if (/\\b(message|rcs|sms)\\b/.test(aria)) score += 50;
    if (tag === "textarea") score += 30;
    if (editable) score += 20;
    if (tag === "input") score += 5;
    return score;
  }
  function normalize(value) {
    return String(value || "").replace(/\\s+/g, " ").trim().toLowerCase();
  }
  function readValue(el) {
    if (!el) return "";
    if (typeof el.value === "string" && el.value) return el.value;
    return String(el.innerText || el.textContent || "");
  }
  function containsDraft(value, body) {
    var have = normalize(value);
    var want = normalize(body);
    if (!want) return false;
    if (have.indexOf(want) >= 0) return true;
    var prefix = want.slice(0, 40);
    return prefix.length >= 16 && have.indexOf(prefix) >= 0;
  }
  function setNativeValue(el, value) {
    var proto = null;
    if (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement) proto = HTMLTextAreaElement.prototype;
    else if (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement) proto = HTMLInputElement.prototype;
    if (proto) {
      var desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
    } else if (el.isContentEditable || (el.getAttribute && el.getAttribute("contenteditable") === "true")) {
      try {
        document.execCommand("selectAll", false, null);
        if (!document.execCommand("insertText", false, value)) el.textContent = value;
      } catch (errCmd) {
        el.textContent = value;
      }
    } else if ("value" in el) {
      el.value = value;
    }
    try {
      el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, composed: true, inputType: "insertFromPaste", data: value }));
    } catch (errBefore) {}
    try {
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertFromPaste", data: value }));
    } catch (errInput) {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  var nodes = queryAllDeep(
    "mws-message-compose textarea, mw-message-compose textarea, mws-message-compose [contenteditable='true'], textarea[aria-label*='message' i], textarea[aria-label*='RCS' i], textarea[aria-label*='SMS' i], textarea[aria-label*='Message' i], [contenteditable='true'][aria-label*='message' i], textarea",
  );
  var composeHosts = queryAllDeep("mws-message-compose, mw-message-compose, mws-composer, mw-composer").length;
  var best = null;
  var bestScore = 0;
  var skipped = 0;
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var score = scoreOf(el);
    if (score < 0) {
      skipped += 1;
      continue;
    }
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  var current = best ? readValue(best) : "";
  var probe = {
    ok: Boolean(best && bestScore >= 30),
    tag: best ? String(best.tagName || "").toLowerCase() : "",
    aria: best && best.getAttribute ? String(best.getAttribute("aria-label") || "").slice(0, 80) : "",
    in_compose: best ? inCompose(best) : false,
    score: bestScore,
    candidates: nodes.length,
    skipped_search: skipped,
    compose_hosts: composeHosts,
    has_draft: containsDraft(current, opts.body),
    value_len: current.replace(/\\s+/g, " ").trim().length,
    value_prefix: current.replace(/\\s+/g, " ").trim().slice(0, 40),
  };
  if (!best || bestScore < 30) return probe;
  if (opts.action === "probe") return probe;
  try {
    best.focus();
    if (typeof best.click === "function") best.click();
  } catch (err) {}
  probe.focused = true;
  if (opts.action === "verify") {
    current = readValue(best);
    probe.has_draft = containsDraft(current, opts.body);
    probe.value_len = current.replace(/\\s+/g, " ").trim().length;
    probe.value_prefix = current.replace(/\\s+/g, " ").trim().slice(0, 40);
    probe.ok = probe.has_draft;
    return probe;
  }
  if (opts.action === "type") {
    var body = String(opts.body || "");
    try {
      setNativeValue(best, body);
      current = readValue(best);
      probe.typed = containsDraft(current, body);
      probe.has_draft = probe.typed;
      probe.value_len = current.replace(/\\s+/g, " ").trim().length;
      probe.value_prefix = current.replace(/\\s+/g, " ").trim().slice(0, 40);
    } catch (err2) {
      probe.typed = false;
      probe.has_draft = false;
    }
    probe.ok = Boolean(probe.has_draft);
    return probe;
  }
  probe.ok = true;
  return probe;
}`,
  /**
   * Click Send only inside the same mws-message-compose / form as the scored
   * textarea. Never pick from page-wide Send controls (sidebar / other threads).
   * opts.action: probe | click.
   */
  sendAction: `function (opts) {
  opts = opts || {};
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
  function hostChain(el) {
    var tags = [];
    var node = el;
    for (var d = 0; d < 14 && node; d++) {
      var name = String(node.tagName || "").toLowerCase();
      if (name) tags.push(name);
      var root = node.getRootNode ? node.getRootNode() : null;
      node = node.parentElement || (root && root.host) || null;
    }
    return tags;
  }
  function composeHostOf(el) {
    var node = el;
    for (var d = 0; d < 16 && node; d++) {
      var name = String(node.tagName || "").toLowerCase();
      if (
        name === "mws-message-compose"
        || name === "mw-message-compose"
        || name === "mws-composer"
        || name === "mw-composer"
        || name === "form"
      ) return node;
      var root = node.getRootNode ? node.getRootNode() : null;
      node = node.parentElement || (root && root.host) || null;
    }
    return null;
  }
  function isSearchChrome(el) {
    var aria = ((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("placeholder"))) || "").toLowerCase();
    var tags = hostChain(el);
    if (/\\bsearch\\b/.test(aria)) return true;
    for (var i = 0; i < tags.length; i++) {
      if (/search/.test(tags[i]) || tags[i] === "mws-conversations-list") return true;
    }
    return false;
  }
  function inCompose(el) {
    return Boolean(composeHostOf(el));
  }
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    var aria = el.getAttribute && el.getAttribute("aria-disabled");
    if (aria === "true") return true;
    return false;
  }
  function distanceTo(a, b) {
    if (!a || !b || !a.getBoundingClientRect || !b.getBoundingClientRect) return 9999;
    try {
      var ra = a.getBoundingClientRect();
      var rb = b.getBoundingClientRect();
      var dx = (ra.left + ra.width / 2) - (rb.left + rb.width / 2);
      var dy = (ra.top + ra.height / 2) - (rb.top + rb.height / 2);
      return Math.sqrt(dx * dx + dy * dy);
    } catch (errDist) {
      return 9999;
    }
  }
  function textareaScore(el) {
    if (isSearchChrome(el)) return -1;
    var aria = ((el.getAttribute && el.getAttribute("aria-label")) || "").toLowerCase();
    var tag = String(el.tagName || "").toLowerCase();
    var editable = el.getAttribute && el.getAttribute("contenteditable") === "true";
    var score = 0;
    if (inCompose(el)) score += 80;
    if (/\\b(message|rcs|sms)\\b/.test(aria)) score += 50;
    if (tag === "textarea") score += 30;
    if (editable) score += 20;
    return score;
  }
  var textareas = queryAllDeep(
    "mws-message-compose textarea, mw-message-compose textarea, mws-message-compose [contenteditable='true'], textarea[aria-label*='message' i], textarea[aria-label*='RCS' i], textarea[aria-label*='SMS' i], textarea",
  );
  var textarea = null;
  var textareaBest = 0;
  for (var t = 0; t < textareas.length; t++) {
    var ts = textareaScore(textareas[t]);
    if (ts > textareaBest) {
      textarea = textareas[t];
      textareaBest = ts;
    }
  }
  var host = textarea ? composeHostOf(textarea) : null;
  var nodes = queryAllDeep(
    "mws-send-button, mw-send-button, mws-message-send-button, mw-message-send-button, [data-e2e-send-button], button[aria-label='Send'], button[aria-label*='Send' i], [aria-label='Send message'], [aria-label*='paper-plane' i], [aria-label*='paper plane' i], mws-message-send-container button, mws-message-compose button[aria-label*='Send' i]",
  );
  function sameHost(el) {
    if (!el) return false;
    var elHost = composeHostOf(el);
    if (host && elHost === host) return true;
    if (host && host.contains && host.contains(el)) return true;
    if (!host && elHost) return true;
    return false;
  }
  function scoreOf(el) {
    if (isSearchChrome(el)) return -1;
    if (!sameHost(el)) return -1;
    var aria = ((el.getAttribute && el.getAttribute("aria-label")) || "").toLowerCase();
    var name = ((el.getAttribute && (el.getAttribute("data-e2e-action") || el.getAttribute("icon") || el.getAttribute("aria-roledescription"))) || "").toLowerCase();
    var tag = String(el.tagName || "").toLowerCase();
    var blob = aria + " " + name + " " + tag;
    if (/feedback|money|gift|attach|emoji|sticker/.test(blob)) return -1;
    var score = 200;
    if (inCompose(el)) score += 80;
    if (tag === "mws-send-button" || tag === "mw-send-button" || tag === "mws-message-send-button" || tag === "mw-message-send-button") score += 70;
    if (/^send$/.test(aria) || /^send message$/.test(aria) || /^send rcs/.test(aria)) score += 60;
    if (/\\bsend\\b/.test(aria)) score += 40;
    if (/paper[-\\s]?plane/.test(blob)) score += 40;
    if (el.getAttribute && el.getAttribute("data-e2e-send-button") != null) score += 50;
    if (!isDisabled(el)) score += 15;
    var dist = distanceTo(el, textarea);
    if (dist < 9000) score += Math.max(0, 120 - Math.round(dist / 4));
    return score;
  }
  var best = null;
  var bestScore = 0;
  var enabled = 0;
  var disabled = 0;
  var enabledGlobal = 0;
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    if (!isDisabled(el) && !isSearchChrome(el)) enabledGlobal += 1;
    var score = scoreOf(el);
    if (score < 0) continue;
    if (isDisabled(el)) disabled += 1;
    else enabled += 1;
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  var probe = {
    found: Boolean(best),
    ok: false,
    clicked: false,
    enabled: enabled,
    disabled: disabled,
    enabled_global: enabledGlobal,
    candidates: nodes.length,
    tag: best ? String(best.tagName || "").toLowerCase() : "",
    aria: best && best.getAttribute ? String(best.getAttribute("aria-label") || "").slice(0, 80) : "",
    in_compose: best ? inCompose(best) : false,
    path: "none",
  };
  if (opts.action === "probe") {
    probe.ok = enabled > 0;
    return probe;
  }
  if (!best || !sameHost(best)) return probe;
  if (isDisabled(best) && enabled === 0) return probe;
  var target = best;
  if (isDisabled(best) && enabled > 0) {
    for (var e = 0; e < nodes.length; e++) {
      if (scoreOf(nodes[e]) >= 0 && !isDisabled(nodes[e])) {
        target = nodes[e];
        break;
      }
    }
  }
  try {
    if (typeof target.click === "function") target.click();
    var inner = target.querySelector ? target.querySelector("button, [role='button']") : null;
    if (inner && inner !== target && typeof inner.click === "function") inner.click();
    probe.ok = true;
    probe.clicked = true;
    probe.path = "button";
    probe.in_compose = inCompose(target);
    probe.tag = String(target.tagName || "").toLowerCase();
    probe.aria = target.getAttribute ? String(target.getAttribute("aria-label") || "").slice(0, 80) : probe.aria;
  } catch (errClick) {
    probe.ok = false;
    probe.clicked = false;
  }
  return probe;
}`,
  outboundAck: `function (needle) {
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
  function hostChain(el) {
    var tags = [];
    var node = el;
    for (var d = 0; d < 12 && node; d++) {
      var name = String(node.tagName || "").toLowerCase();
      if (name) tags.push(name);
      var root = node.getRootNode ? node.getRootNode() : null;
      node = node.parentElement || (root && root.host) || null;
    }
    return tags;
  }
  function inComposeOrList(el) {
    var tags = hostChain(el);
    for (var i = 0; i < tags.length; i++) {
      if (
        tags[i] === "mws-message-compose"
        || tags[i] === "mw-message-compose"
        || tags[i] === "mws-composer"
        || tags[i] === "mws-conversations-list"
        || tags[i] === "mws-conversation-list-item"
        || tags[i] === "mw-conversation-list-item"
      ) return true;
    }
    return false;
  }
  function normalize(value) {
    return String(value || "").replace(/\\s+/g, " ").trim().toLowerCase();
  }
  function matchesNeedle(blob, want, prefix) {
    if (!want) return false;
    if (blob.indexOf(want) >= 0) return true;
    return prefix.length >= 16 && blob.indexOf(prefix) >= 0;
  }
  var want = normalize(needle);
  var prefix = want.slice(0, 40);
  if (!want) return { ok: false, matched: false };
  var nodes = queryAllDeep("[aria-label*='You said' i], [aria-label*='said:'], [aria-label*='Sent on' i], mws-text-message-part, mms-text-message-part, mws-message-wrapper, [data-e2e-message-id], [data-message-id]");
  for (var i = nodes.length - 1; i >= 0; i--) {
    var el = nodes[i];
    if (!el || inComposeOrList(el)) continue;
    var aria = (el.getAttribute && el.getAttribute("aria-label")) || "";
    var text = String(el.textContent || "").replace(/\\s+/g, " ").trim();
    var blob = normalize(aria + " " + text);
    if (!matchesNeedle(blob, want, prefix)) continue;
    var you = /you said:/i.test(aria) || /\\bsent on\\b/i.test(aria) || /^(you|me)$/i.test(((aria.match(/^([^:]+) said:/i) || [])[1] || "").trim());
    var outgoingHost = hostChain(el).some(function (tag) {
      return /outgoing|sent-message|mws-outgoing/.test(tag);
    });
    if (you || outgoingHost) return { ok: true, matched: true, ack: "dom_outbound" };
  }
  return { ok: false, matched: false };
}`,
} as const;

export const GMESSAGES_SEND_NEEDS_MONTAUK = "GMESSAGES_SEND_NEEDS_MONTAUK";
export const GMESSAGES_COMPOSER_NOT_FOUND = "GMESSAGES_COMPOSER_NOT_FOUND";
export const GMESSAGES_SEND_NO_ACK = "GMESSAGES_SEND_NO_ACK";
/** Same order as poll list settle — do not fail the composer on a 12s textbox click. */
export const COMPOSER_SETTLE_MS = LIST_READY_TIMEOUT_MS;
/** Poll thread-pane wait (message parts / networkidle / messagesReady). */
export const PANE_TIMEOUT_MS = 12_000;
/** Wait for the outbound bubble after Send — same order as poll list settle. */
export const OUTBOUND_ACK_TIMEOUT_MS = LIST_READY_TIMEOUT_MS;
export const SEND_BUTTON_WAIT_MS = 8_000;

export type GmessagesComposerProbe = {
  ok?: boolean;
  tag?: string;
  aria?: string;
  in_compose?: boolean;
  score?: number;
  candidates?: number;
  skipped_search?: number;
  compose_hosts?: number;
  focused?: boolean;
  typed?: boolean;
  has_draft?: boolean;
  value_len?: number;
  value_prefix?: string;
};

export type GmessagesSendPress = {
  send_path: "button" | "enter" | "none";
  send_button_found: boolean;
  send_clicked: boolean;
  send_enabled?: number;
  send_disabled?: number;
  send_enabled_global?: number;
  send_aria?: string;
  send_in_compose?: boolean;
  enter_retry?: boolean;
  composer_cleared?: boolean;
};

export type GmessagesSendDebug = {
  path?: string;
  conversation_id?: string;
  conversation_links?: number;
  list_items?: number;
  text_message_parts?: number;
  said_aria?: number;
  composer?: number;
  compose_hosts?: number;
  shadow_walked?: boolean;
  open_shadow_roots?: number;
  closed_shadow_hint?: boolean;
  composer_probe?: GmessagesComposerProbe;
  composer_has_draft?: boolean;
  composer_value_len?: number;
  send_path?: GmessagesSendPress["send_path"];
  send_button_found?: boolean;
  send_clicked?: boolean;
  send_enabled?: number;
  send_disabled?: number;
  send_enabled_global?: number;
  send_aria?: string;
  send_in_compose?: boolean;
  enter_retry?: boolean;
  composer_cleared?: boolean;
  list_click_fired?: boolean;
  list_click_method?: ConversationClickResult["method"] | "goto";
  list_click_attempts?: number;
  fallback_list_nav?: boolean;
  path_has_conversation_id?: boolean;
  pane_ready?: boolean;
};

export type GmessagesOpenedConversation = {
  id: string;
  title?: string;
  composerReady: boolean;
  listClickFired?: boolean;
  listClickMethod?: ConversationClickResult["method"] | "goto";
  path?: string;
  pathHasConversationId?: boolean;
  paneReady?: boolean;
  fallbackListNav?: boolean;
};

/**
 * Path `/web/conversations/<id>` is not a ready pane. Force a list-row click
 * whenever composer / message parts are still missing (closed shadow).
 */
export function shouldForceListClick(opts: {
  pathHasConversationId: boolean;
  paneReady: boolean;
}): boolean {
  void opts.pathHasConversationId;
  return !opts.paneReady;
}

export type GmessagesSendSession = {
  gotoStart: () => Promise<void>;
  detectState: () => Promise<GmessagesDomState>;
  openConversation: (target: {
    id?: string;
    title?: string;
  }) => Promise<GmessagesOpenedConversation>;
  typeComposer: (body: string) => Promise<{ typed: boolean; hasDraft?: boolean; valueLen?: number }>;
  pressSend: () => Promise<GmessagesSendPress>;
  confirmOutbound: (body: string) => Promise<{
    appeared: boolean;
    ack?: string;
    composer_cleared?: boolean;
  }>;
  debugSnapshot?: () => Promise<GmessagesSendDebug>;
  close: () => Promise<void>;
};

export type GmessagesSendInput = {
  db: Client;
  draft: SiDraft;
  thread?: SiThread;
  env?: GmessagesConnectEnv;
  profilePath?: string;
  profileExists?: (path: string) => boolean;
  resolveProfilePath?: (env: GmessagesConnectEnv) => string;
  createSession?: (opts: {
    profilePath: string;
    headless: boolean;
  }) => Promise<GmessagesSendSession>;
  headless?: boolean;
  conversationId?: string;
  conversationTitle?: string;
  /** Injected for tests. Default reads process.env.VERCEL / VERCEL_ENV. */
  isVercel?: boolean;
  persist?: boolean;
};

export type GmessagesSendSuccess = {
  ok: true;
  refused: false;
  sent: true;
  spoke: "gmessages";
  api: typeof GMESSAGES_API;
  target: typeof GMESSAGES_WEB_URL;
  inventedCookies: false;
  playwrightLaunched: true;
  draftId: string;
  conversationId: string;
  conversationTitle?: string;
  ack: string;
  code?: undefined;
  wall?: undefined;
  reason: string;
};

export type GmessagesSendFailure = {
  ok: false;
  refused: boolean;
  sent: false;
  spoke: "gmessages";
  api: typeof GMESSAGES_API;
  target: typeof GMESSAGES_TARGET | typeof GMESSAGES_WEB_URL;
  inventedCookies: false;
  playwrightLaunched: boolean;
  draftId?: string;
  conversationId?: string;
  code: string;
  wall?: string;
  reason: string;
  debug?: GmessagesSendDebug;
};

export type GmessagesSendResult = GmessagesSendSuccess | GmessagesSendFailure;

export function isVercelRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VERCEL || env.VERCEL_ENV);
}

export function publicSendResult(result: GmessagesSendResult): Record<string, unknown> {
  const base = {
    ok: result.ok,
    spoke: result.spoke,
    api: result.api,
    target: result.target,
    sent: result.sent,
    refused: result.refused,
    invented_cookies: result.inventedCookies,
    playwright_launched: result.playwrightLaunched,
    reason: sanitizeGmessagesError(result.reason),
  };
  if (result.ok) {
    return {
      ...base,
      draft_id: result.draftId,
      conversation_id: result.conversationId,
      conversation_title: result.conversationTitle,
      ack: result.ack,
    };
  }
  return {
    ...base,
    draft_id: result.draftId,
    conversation_id: result.conversationId,
    code: result.code,
    wall: result.wall,
    ...(result.debug ? { debug: result.debug } : {}),
  };
}

export function assertNoSessionMaterial(value: unknown): void {
  const text = JSON.stringify(value);
  if (/\b(SID|HSID|SSID|OSID|APISID|SAPISID)=/i.test(text)) {
    throw new Error("refusing to persist session material in spoke_send_result_json");
  }
}

export async function sendGmessages(input: GmessagesSendInput): Promise<GmessagesSendResult> {
  const persist = input.persist !== false;
  const draft = input.draft;
  if (draft.approved_at == null) {
    return refuse(draft, {
      refused: true,
      launched: false,
      code: "GMESSAGES_SEND_NOT_APPROVED",
      reason: "spoke send() refused: approved_at IS NULL — Laine has not approved",
    });
  }
  if (draft.send_requested_at == null) {
    return refuse(draft, {
      refused: true,
      launched: false,
      code: "GMESSAGES_SEND_NOT_REQUESTED",
      reason: "spoke send() refused: send_requested_at IS NULL — Desk has not requested send",
    });
  }

  const env = input.env ?? readGmessagesConnectEnv();
  if (env.cookies || env.cookieJson) {
    return refuse(draft, {
      refused: true,
      launched: false,
      code: "GMESSAGES_COOKIES_REJECTED",
      wall: "cookies_rejected",
      reason:
        "Cookies/session tokens were presented. Send never invents, stores, or loads Messages cookies. Pairing stays on the Montauk Chrome profile. Stopped before any browser launch.",
    });
  }

  const onVercel = input.isVercel ?? isVercelRuntime();
  if (onVercel) {
    return needsMontauk(draft, {
      launched: false,
      reason:
        "gmessages send is Montauk-only. Vercel must never open Chrome. On Montauk: npm run gmessages:send -- --draft <id> after inbox_approve_draft (or --approve).",
    });
  }

  const resolvePath = input.resolveProfilePath
    ?? ((e: GmessagesConnectEnv) => e.profilePath?.trim() || defaultGmessagesProfilePath());
  const profilePath = input.profilePath?.trim() || resolvePath(env);
  const exists = input.profileExists ?? gmessagesProfileExists;
  if (!profilePath || !exists(profilePath)) {
    const preflight = connectGmessages({
      dryRun: true,
      env,
      profileExists: exists,
      resolveProfilePath: () => profilePath,
    });
    return needsMontauk(draft, {
      launched: false,
      reason:
        "Messages Chrome profile is missing. On Montauk, use %USERPROFILE%\\.social-hub\\gmessages-chrome or GMESSAGES_PROFILE_PATH, then npm run gmessages:send. Vercel/CI must never open Chrome. "
        + preflight.reason,
    });
  }

  const thread = input.thread ?? await loadThread(input.db, draft.thread_id);
  const conversationId = input.conversationId?.trim()
    || thread?.spoke_thread_key?.trim()
    || "";
  const conversationTitle = input.conversationTitle?.trim() || thread?.title?.trim() || "";
  if (!conversationId && !conversationTitle) {
    return refuse(draft, {
      refused: true,
      launched: false,
      code: "GMESSAGES_SEND_NO_CONVERSATION",
      reason: "draft thread has no spoke_thread_key or title to open in Messages for Web",
    });
  }

  const createSession = input.createSession ?? createPlaywrightSendSession;
  const headless = input.headless ?? resolveGmessagesHeadless();
  let session: GmessagesSendSession | undefined;
  const sendingAt = Date.now();
  try {
    if (persist) {
      await markSending(input.db, draft, sendingAt);
    }
    session = await createSession({ profilePath, headless });
    await session.gotoStart();
    const state = await session.detectState();
    if (state !== "paired") {
      const result = refuse(draft, {
        refused: true,
        launched: true,
        code: "GMESSAGES_PAIRING_WALL",
        wall: "needs_pairing",
        conversationId,
        reason:
          "Chrome profile exists but Messages for Web is not paired. Send does not wait for a QR. On Montauk, pair headed at https://messages.google.com/web, then re-run npm run gmessages:send.",
      });
      if (persist) await persistFailure(input.db, draft, result, sendingAt);
      return result;
    }

    const opened = await session.openConversation({
      id: conversationId || undefined,
      title: conversationTitle || undefined,
    });
    if (!opened.composerReady) {
      const debug = await collectSendDebug(session, opened.id, {
        list_click_fired: opened.listClickFired,
        list_click_method: opened.listClickMethod,
        path: opened.path,
        path_has_conversation_id: opened.pathHasConversationId,
        pane_ready: opened.paneReady,
        fallback_list_nav: opened.fallbackListNav,
      });
      const result = refuse(draft, {
        refused: false,
        launched: true,
        code: GMESSAGES_COMPOSER_NOT_FOUND,
        wall: "composer_not_found",
        conversationId: opened.id,
        debug,
        reason:
          "Conversation pane / compose box was not ready "
          + `(path=${debug.path ?? opened.path ?? "unknown"} `
          + `list_click=${debug.list_click_fired === true ? "1" : "0"} `
          + `list_click_method=${debug.list_click_method ?? "none"} `
          + `composer=${debug.composer ?? 0} parts=${debug.text_message_parts ?? 0} `
          + `closed_shadow=${debug.closed_shadow_hint === true ? "1" : "0"} `
          + `path_has_id=${debug.path_has_conversation_id === true ? "1" : "0"} `
          + `pane_ready=${debug.pane_ready === true ? "1" : "0"}). `
          + "Path matching /web/conversations/<id> is not enough when composer/parts are missing — "
          + "send force-clicks the personal list row (a11y/CDP) and waits for closed-shadow hydrate. "
          + "Re-run on Montauk after the personal pane is visible.",
      });
      if (persist) await persistFailure(input.db, draft, result, sendingAt);
      return result;
    }
    const typed = await session.typeComposer(draft.body_text);
    if (!typed.typed || typed.hasDraft === false) {
      const debug = await collectSendDebug(session, opened.id, {
        composer_has_draft: typed.hasDraft === true,
        composer_value_len: typed.valueLen,
      });
      const result = refuse(draft, {
        refused: false,
        launched: true,
        code: GMESSAGES_COMPOSER_NOT_FOUND,
        wall: "composer_not_found",
        conversationId: opened.id,
        debug,
        reason:
          "Conversation pane opened but the compose box did not contain the draft text. "
          + `debug path=${debug.path ?? "unknown"} composer=${debug.composer ?? 0} `
          + `has_draft=${typed.hasDraft === true ? "1" : "0"}.`,
      });
      if (persist) await persistFailure(input.db, draft, result, sendingAt);
      return result;
    }
    const press = await session.pressSend();
    const ack = await session.confirmOutbound(draft.body_text);
    if (!ack.appeared) {
      const debug = await collectSendDebug(session, opened.id, {
        ...press,
        composer_cleared: ack.composer_cleared === true,
        composer_has_draft: ack.composer_cleared !== true,
      });
      const result = refuse(draft, {
        refused: false,
        launched: true,
        code: GMESSAGES_SEND_NO_ACK,
        conversationId: opened.id,
        debug,
        reason:
          "Typed and pressed send, but outbound text did not appear and the composer still has the draft. "
          + `send_path=${press.send_path} send_clicked=${press.send_clicked ? "1" : "0"} `
          + `send_in_compose=${press.send_in_compose === true ? "1" : "0"} `
          + `composer_cleared=${ack.composer_cleared === true ? "1" : "0"} `
          + `send_aria=${press.send_aria || "none"}. `
          + "Draft is failed; re-check the personal thread in headed Messages before retrying.",
      });
      if (persist) await persistFailure(input.db, draft, result, sendingAt);
      return result;
    }

    const success: GmessagesSendSuccess = {
      ok: true,
      refused: false,
      sent: true,
      spoke: "gmessages",
      api: GMESSAGES_API,
      target: GMESSAGES_WEB_URL,
      inventedCookies: false,
      playwrightLaunched: true,
      draftId: draft.id,
      conversationId: opened.id,
      conversationTitle: opened.title ?? conversationTitle ?? undefined,
      ack: ack.ack ?? "dom_outbound",
      reason: "gmessages outbound sent via Playwright/DOM on the Montauk Chrome profile",
    };
    if (persist) await persistSuccess(input.db, draft, success, sendingAt);
    return success;
  } catch (err) {
    const text = sanitizeGmessagesError(err);
    const composerMiss = /locator\.click|Timeout \d+ms exceeded|compose/i.test(text);
    const debug = session ? await collectSendDebug(session, conversationId).catch(() => undefined) : undefined;
    const result = refuse(draft, {
      refused: false,
      launched: Boolean(session),
      code: composerMiss ? GMESSAGES_COMPOSER_NOT_FOUND : "GMESSAGES_SEND_FAILED",
      wall: composerMiss ? "composer_not_found" : undefined,
      conversationId,
      debug,
      reason: text,
    });
    if (persist) await persistFailure(input.db, draft, result, sendingAt).catch(() => undefined);
    return result;
  } finally {
    try {
      await session?.close();
    } catch {
      // ignore
    }
  }
}

export async function createPlaywrightSendSession(opts: {
  profilePath: string;
  headless: boolean;
}): Promise<GmessagesSendSession> {
  const { context, page } = await launchGmessagesPersistentContext(opts);
  let lastPress: GmessagesSendPress | undefined;
  let lastTyped: { hasDraft?: boolean; valueLen?: number } | undefined;
  let lastBody: string | undefined;
  let lastOpen: Partial<GmessagesSendDebug> | undefined;
  return {
    gotoStart: async () => {
      try {
        await page.goto(GMESSAGES_CONVERSATIONS_URL, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
      } catch {
        await page.goto(GMESSAGES_WEB_URL, {
          waitUntil: "domcontentloaded",
          timeout: 15_000,
        });
      }
      await page.waitForTimeout(750);
    },
    detectState: async () => {
      const snapshot = await page.evaluate(
        GMESSAGES_EVALUATE_SOURCES.pairingSnapshot,
      ) as GmessagesPairingSnapshot;
      return detectPairingFromSnapshot(snapshot);
    },
    openConversation: async (target) => {
      const opened = await openConversationOnPage(page, target);
      lastOpen = {
        list_click_fired: opened.listClickFired,
        list_click_method: opened.listClickMethod,
        path: opened.path,
        path_has_conversation_id: opened.pathHasConversationId,
        pane_ready: opened.paneReady,
        fallback_list_nav: opened.fallbackListNav,
      };
      return opened;
    },
    typeComposer: async (body) => {
      await focusComposeField(page);
      await page.evaluate(
        gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, { action: "focus" }),
      ).catch(() => undefined);
      let probe = await page.evaluate(
        gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, {
          action: "type",
          body,
        }),
      ) as GmessagesComposerProbe;
      if (!probe?.has_draft) {
        await page.evaluate(
          gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, { action: "focus" }),
        ).catch(() => undefined);
        await page.keyboard.press("Control+A").catch(() => undefined);
        await page.keyboard.insertText(body);
        await page.waitForTimeout(250);
        probe = await page.evaluate(
          gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, {
            action: "verify",
            body,
          }),
        ) as GmessagesComposerProbe;
      }
      if (!probe?.has_draft) {
        const scoped = page.locator(
          "mws-message-compose textarea, mw-message-compose textarea, mws-message-compose [contenteditable='true'], textarea[aria-label*='Message' i], textarea[aria-label*='message' i], textarea[aria-label*='RCS' i], textarea[aria-label*='SMS' i]",
        ).last();
        const filled = await scoped.fill(body, { timeout: 5_000 }).then(() => true).catch(() => false);
        if (!filled) {
          await fillComposeViaA11y(page, body);
        }
        await page.waitForTimeout(250);
        probe = await page.evaluate(
          gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, {
            action: "verify",
            body,
          }),
        ) as GmessagesComposerProbe;
      }
      if (!probe?.has_draft) {
        const cdpFilled = await fillComposeViaCdp(page, body);
        if (cdpFilled) {
          await page.waitForTimeout(200);
          probe = {
            ...probe,
            has_draft: true,
            typed: true,
            ok: true,
            value_len: body.replace(/\s+/g, " ").trim().length,
          };
        }
      }
      lastBody = body;
      lastTyped = { hasDraft: Boolean(probe?.has_draft), valueLen: probe?.value_len };
      return {
        typed: Boolean(probe?.has_draft),
        hasDraft: Boolean(probe?.has_draft),
        valueLen: probe?.value_len,
      };
    },
    debugSnapshot: async () =>
      snapshotSendDebug(page, undefined, {
        ...lastOpen,
        ...lastPress,
        composer_has_draft: lastTyped?.hasDraft,
        composer_value_len: lastTyped?.valueLen,
        composer_cleared: lastPress?.composer_cleared,
      }, lastBody),
    pressSend: async () => {
      const press = await clickRealSend(page);
      lastPress = press;
      return press;
    },
    confirmOutbound: async (body) => {
      lastBody = body;
      const result = await confirmSendOrRetry(page, body, lastPress);
      lastPress = {
        ...(lastPress ?? {
          send_path: "none",
          send_button_found: false,
          send_clicked: false,
        }),
        enter_retry: result.enter_retry,
        composer_cleared: result.composer_cleared,
        send_path: result.send_path ?? lastPress?.send_path ?? "none",
      };
      lastTyped = {
        hasDraft: result.composer_cleared !== true,
        valueLen: result.value_len,
      };
      return result;
    },
    close: async () => {
      await context.close();
    },
  };
}

type SendActionProbe = {
  found?: boolean;
  clicked?: boolean;
  enabled?: number;
  disabled?: number;
  enabled_global?: number;
  path?: string;
  aria?: string;
  in_compose?: boolean;
};

async function clickRealSend(page: import("playwright-core").Page): Promise<GmessagesSendPress> {
  const deadline = Date.now() + SEND_BUTTON_WAIT_MS;
  let probe: SendActionProbe = {};
  while (Date.now() < deadline) {
    probe = await page.evaluate(
      gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.sendAction, { action: "probe" }),
    ) as SendActionProbe;
    if ((probe.enabled ?? 0) > 0 && probe.in_compose) break;
    await page.waitForTimeout(400);
  }
  const clicked = await page.evaluate(
    gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.sendAction, { action: "click" }),
  ) as SendActionProbe;
  if (clicked?.clicked && clicked.in_compose !== false) {
    await page.waitForTimeout(800);
    return pressFromProbe(clicked, "button", true);
  }
  const scoped = page.locator("mws-message-compose, mw-message-compose, mws-composer, mw-composer")
    .locator(
      "mws-send-button, mw-send-button, mws-message-send-button, mw-message-send-button, [data-e2e-send-button], button[aria-label='Send'], button[aria-label*='Send' i], [aria-label='Send message']",
    ).last();
  const locatorClicked = await scoped.click({ timeout: 5_000 }).then(() => true).catch(() => false);
  if (locatorClicked) {
    await page.waitForTimeout(800);
    return pressFromProbe(clicked ?? probe, "button", true);
  }
  const a11ySend = page.locator("mws-message-compose, mw-message-compose")
    .getByRole("button", { name: /^send(?:\s+message|\s+rcs)?$/i }).first();
  const a11yClicked = await a11ySend.click({ timeout: 3_000 }).then(() => true).catch(() => false);
  if (a11yClicked) {
    await page.waitForTimeout(800);
    return pressFromProbe(clicked ?? probe, "button", true);
  }
  return pressFromProbe(clicked ?? probe, "none", false);
}

function pressFromProbe(
  probe: SendActionProbe,
  path: GmessagesSendPress["send_path"],
  clicked: boolean,
): GmessagesSendPress {
  return {
    send_path: path,
    send_button_found: Boolean(probe.found || clicked),
    send_clicked: clicked,
    send_enabled: probe.enabled,
    send_disabled: probe.disabled,
    send_enabled_global: probe.enabled_global,
    send_aria: probe.aria,
    send_in_compose: probe.in_compose === true || (clicked && path === "button"),
  };
}

async function confirmSendOrRetry(
  page: import("playwright-core").Page,
  body: string,
  press?: GmessagesSendPress,
): Promise<{
  appeared: boolean;
  ack?: string;
  composer_cleared?: boolean;
  enter_retry?: boolean;
  send_path?: GmessagesSendPress["send_path"];
  value_len?: number;
}> {
  const check = async () => {
    const bubble = await page.evaluate(
      gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.outboundAck, body),
    ) as { ok?: boolean; ack?: string };
    const a11y = await outboundViaA11y(page, body);
    const verify = await page.evaluate(
      gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, {
        action: "verify",
        body,
      }),
    ) as GmessagesComposerProbe;
    const cleared = verify.has_draft === false;
    if (bubble?.ok) {
      return { appeared: true, ack: bubble.ack ?? "dom_outbound", composer_cleared: cleared, value_len: verify.value_len };
    }
    if (a11y) {
      return { appeared: true, ack: "a11y_you_said", composer_cleared: cleared, value_len: verify.value_len };
    }
    if (cleared) {
      return { appeared: true, ack: "composer_cleared", composer_cleared: true, value_len: verify.value_len };
    }
    return { appeared: false, composer_cleared: false, value_len: verify.value_len };
  };

  for (let i = 0; i < 4; i += 1) {
    const early = await check();
    if (early.appeared) return { ...early, enter_retry: false, send_path: press?.send_path };
    await page.waitForTimeout(500);
  }

  const mid = await check();
  if (mid.appeared) return { ...mid, enter_retry: false, send_path: press?.send_path };
  let enterRetry = false;
  if (mid.composer_cleared !== true) {
    enterRetry = true;
    await focusComposeField(page);
    await page.keyboard.press("Control+Enter").catch(() => undefined);
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter").catch(() => undefined);
    await page.waitForTimeout(400);
  }

  const deadline = Date.now() + OUTBOUND_ACK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const later = await check();
    if (later.appeared) {
      return {
        ...later,
        enter_retry: enterRetry,
        send_path: press?.send_clicked ? press.send_path : enterRetry ? "enter" : press?.send_path,
      };
    }
    await page.waitForTimeout(750);
  }
  const final = await check();
  return {
    ...final,
    enter_retry: enterRetry,
    send_path: press?.send_clicked ? press.send_path : enterRetry ? "enter" : press?.send_path ?? "none",
  };
}

async function outboundViaA11y(
  page: import("playwright-core").Page,
  body: string,
): Promise<boolean> {
  const want = body.replace(/\s+/g, " ").trim().toLowerCase();
  const prefix = want.slice(0, 40);
  const labels = page.getByLabel(/you said:|sent on/i);
  const count = await labels.count().catch(() => 0);
  const n = Math.min(count, 20);
  for (let i = n - 1; i >= 0; i -= 1) {
    const name = (
      await labels.nth(i).getAttribute("aria-label").catch(() => null)
      ?? await labels.nth(i).innerText().catch(() => "")
    ).replace(/\s+/g, " ").trim().toLowerCase();
    if (!name) continue;
    if (name.includes(want) || (prefix.length >= 16 && name.includes(prefix))) return true;
  }
  return false;
}

async function openConversationOnPage(
  page: import("playwright-core").Page,
  target: { id?: string; title?: string },
): Promise<GmessagesOpenedConversation> {
  const id = target.id?.trim();
  const title = target.title?.trim();
  let click: { clicked: boolean; method: ConversationClickResult["method"] | "goto" } = {
    clicked: false,
    method: "none",
  };
  let fallbackListNav = false;

  if (id && !id.startsWith("title:")) {
    await page.goto(conversationHref(id), {
      waitUntil: "domcontentloaded",
      timeout: 15_000,
    }).catch(() => undefined);
    await page.waitForTimeout(750);
  }

  const pathHasId = conversationPathIsOpen(pagePathname(page), id);
  const paneReadyAfterGoto = await conversationPaneReady(page);
  // Path `/web/conversations/<id>` alone never skips the list click.
  if (!shouldForceListClick({ pathHasConversationId: pathHasId, paneReady: paneReadyAfterGoto })) {
    click = { clicked: false, method: "goto" };
  } else {
    click = await clickListUntilPaneReady(page, { id, title });
    if (!(await conversationPaneReady(page))) {
      fallbackListNav = true;
      await page.goto(GMESSAGES_CONVERSATIONS_URL, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      }).catch(() => undefined);
      await page.waitForTimeout(750);
      const fromList = await clickListUntilPaneReady(page, { id, title });
      if (fromList.clicked || fromList.method !== "none") click = fromList;
    }
  }

  await page.waitForLoadState("networkidle", { timeout: PANE_TIMEOUT_MS }).catch(() => undefined);
  await page.waitForFunction(
    GMESSAGES_EVALUATE_SOURCES.messagesReady,
    undefined,
    { timeout: PANE_TIMEOUT_MS },
  ).catch(() => undefined);
  let ready = await settleComposer(page);
  if (!ready) {
    const extra = await clickListUntilPaneReady(page, { id, title });
    if (extra.clicked) click = extra;
    ready = await settleComposer(page);
  }
  const path = sanitizeConversationHref(pagePathname(page)) || pagePathname(page);
  const paneReady = ready || await conversationPaneReady(page);
  return {
    id: id || title || "unknown",
    title,
    composerReady: paneReady,
    listClickFired: click.clicked,
    listClickMethod: click.method,
    path,
    pathHasConversationId: conversationPathIsOpen(path, id),
    paneReady,
    fallbackListNav,
  };
}

async function clickListUntilPaneReady(
  page: import("playwright-core").Page,
  target: { id?: string; title?: string },
): Promise<ConversationClickResult> {
  const id = target.id?.trim();
  const title = target.title?.trim();
  const listed = await discoverGmessagesConversations(page, 50).catch(() => []);
  const match = listed.find((row) => {
    if (id && (row.id === id || row.href?.includes(id))) return true;
    if (title && row.title && row.title.toLowerCase() === title.toLowerCase()) return true;
    return false;
  });
  let click: ConversationClickResult = { clicked: false, method: "none" };
  const deadline = Date.now() + COMPOSER_SETTLE_MS;
  while (Date.now() < deadline && !(await conversationPaneReady(page))) {
    click = await clickConversationRow(page, match ?? {
      id: id || (title ? `title:${title}` : ""),
      title,
    });
    await page.waitForTimeout(800);
    if (await conversationPaneReady(page)) break;
    if (!click.clicked) break;
    await page.waitForTimeout(700);
  }
  return click;
}

async function conversationPaneReady(
  page: import("playwright-core").Page,
): Promise<boolean> {
  if (await composeA11yLocator(page).first().isVisible().catch(() => false)) return true;
  if (await composeLabelLocator(page).first().isVisible().catch(() => false)) return true;
  if (await page.getByLabel(/said:/i).first().isVisible().catch(() => false)) return true;
  try {
    const probe = await page.evaluate(
      gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, { action: "probe" }),
    ) as GmessagesComposerProbe;
    if (probe?.ok) return true;
  } catch {
    // closed shadow
  }
  if (await a11yTreeHasComposer(page)) return true;
  if (await cdpComposerPresent(page)) return true;
  return false;
}

function composeA11yLocator(page: import("playwright-core").Page) {
  return page.getByRole("textbox", { name: /^(?!.*search).*(message|rcs|sms)/i });
}

function composeLabelLocator(page: import("playwright-core").Page) {
  return page.getByLabel(/type an (?:rcs |sms )?message|rcs message|sms message/i);
}

function axName(value: { value?: unknown } | undefined): string {
  return value?.value != null ? String(value.value).replace(/\s+/g, " ").trim() : "";
}

async function a11yTreeHasComposer(page: import("playwright-core").Page): Promise<boolean> {
  try {
    const client = await page.context().newCDPSession(page);
    try {
      await client.send("Accessibility.enable");
      const { nodes } = await client.send("Accessibility.getFullAXTree");
      for (const node of nodes ?? []) {
        if (node.ignored) continue;
        const role = axName(node.role).toLowerCase();
        const name = axName(node.name).toLowerCase();
        if (!name || /\bsearch\b/.test(name)) continue;
        if ((role === "textbox" || role === "combobox" || role === "searchbox") && /message|rcs|sms/.test(name)) {
          return true;
        }
      }
      return false;
    } finally {
      await client.send("Accessibility.disable").catch(() => undefined);
      await client.detach().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

async function cdpComposerPresent(page: import("playwright-core").Page): Promise<boolean> {
  try {
    const client = await page.context().newCDPSession(page);
    try {
      const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
      return findCdpComposerNode(root as {
        nodeName?: string;
        backendNodeId?: number;
        attributes?: string[];
        children?: unknown[];
        shadowRoots?: unknown[];
        contentDocument?: unknown;
      }) != null;
    } finally {
      await client.detach().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

async function focusComposeField(page: import("playwright-core").Page): Promise<void> {
  await composeA11yLocator(page).first().click({ timeout: 3_000 }).catch(() => undefined);
}

async function fillComposeViaA11y(
  page: import("playwright-core").Page,
  body: string,
): Promise<boolean> {
  const box = composeA11yLocator(page).first();
  const clicked = await box.click({ timeout: 4_000 }).then(() => true).catch(() => false);
  if (!clicked) return false;
  const filled = await box.fill(body, { timeout: 4_000 }).then(() => true).catch(() => false);
  if (filled) return true;
  await page.keyboard.insertText(body);
  return true;
}

async function fillComposeViaCdp(
  page: import("playwright-core").Page,
  body: string,
): Promise<boolean> {
  try {
    const client = await page.context().newCDPSession(page);
    try {
      const { root } = await client.send("DOM.getDocument", { depth: -1, pierce: true });
      const backendNodeId = findCdpComposerNode(root as {
        nodeName?: string;
        backendNodeId?: number;
        attributes?: string[];
        children?: unknown[];
        shadowRoots?: unknown[];
        contentDocument?: unknown;
      });
      if (backendNodeId == null) return false;
      const resolved = await client.send("DOM.resolveNode", { backendNodeId });
      const objectId = resolved.object?.objectId;
      if (!objectId) return false;
      const result = await client.send("Runtime.callFunctionOn", {
        objectId,
        arguments: [{ value: body }],
        returnByValue: true,
        functionDeclaration: `function (value) {
          var el = this;
          try { el.focus(); } catch (err) {}
          if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
            var desc = Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value");
            if (desc && desc.set) desc.set.call(el, value);
            else el.value = value;
          } else {
            el.textContent = value;
          }
          try { el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertFromPaste", data: value })); }
          catch (err2) { el.dispatchEvent(new Event("input", { bubbles: true })); }
          var have = String(el.value || el.innerText || el.textContent || "").toLowerCase();
          return have.indexOf(String(value).slice(0, 24).toLowerCase()) >= 0;
        }`,
      });
      return Boolean(result.result?.value);
    } finally {
      await client.detach().catch(() => undefined);
    }
  } catch {
    return false;
  }
}

function findCdpComposerNode(node: {
  nodeName?: string;
  backendNodeId?: number;
  attributes?: string[];
  children?: unknown[];
  shadowRoots?: unknown[];
  contentDocument?: unknown;
} | undefined): number | undefined {
  if (!node) return undefined;
  const attrs: Record<string, string> = {};
  const list = node.attributes ?? [];
  for (let i = 0; i + 1 < list.length; i += 2) attrs[list[i] ?? ""] = list[i + 1] ?? "";
  const tag = String(node.nodeName ?? "").toLowerCase();
  const aria = `${attrs["aria-label"] ?? ""} ${attrs.placeholder ?? ""}`.toLowerCase();
  const search = /\bsearch\b/.test(aria);
  const composeHint = /message|rcs|sms/.test(aria) || tag === "textarea" || attrs.contenteditable === "true";
  if (!search && composeHint && node.backendNodeId != null) {
    if (tag === "textarea" || attrs.contenteditable === "true" || /message|rcs|sms/.test(aria)) {
      if (tag === "textarea" || attrs.contenteditable === "true") return node.backendNodeId;
    }
  }
  for (const child of node.children ?? []) {
    const found = findCdpComposerNode(child as typeof node);
    if (found != null) return found;
  }
  for (const shadow of node.shadowRoots ?? []) {
    const found = findCdpComposerNode(shadow as typeof node);
    if (found != null) return found;
  }
  if (node.contentDocument) return findCdpComposerNode(node.contentDocument as typeof node);
  return undefined;
}

async function settleComposer(
  page: import("playwright-core").Page,
): Promise<boolean> {
  const deadline = Date.now() + COMPOSER_SETTLE_MS;
  while (Date.now() < deadline) {
    if (await focusIfComposerReady(page)) return true;
    await page.waitForTimeout(1_000);
  }
  return focusIfComposerReady(page);
}

async function focusIfComposerReady(page: import("playwright-core").Page): Promise<boolean> {
  try {
    const probe = await page.evaluate(
      gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, { action: "probe" }),
    ) as GmessagesComposerProbe;
    if (probe?.ok) {
      await page.evaluate(
        gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, { action: "focus" }),
      ).catch(() => undefined);
      return true;
    }
  } catch {
    // closed shadow
  }
  if (await composeA11yLocator(page).first().isVisible().catch(() => false)) {
    await focusComposeField(page);
    return true;
  }
  if (await composeLabelLocator(page).first().isVisible().catch(() => false)) {
    await composeLabelLocator(page).first().click({ timeout: 2_000 }).catch(() => undefined);
    return true;
  }
  if (await a11yTreeHasComposer(page) || await cdpComposerPresent(page)) {
    await focusComposeField(page);
    await composeLabelLocator(page).first().click({ timeout: 2_000 }).catch(() => undefined);
    return true;
  }
  return false;
}

async function snapshotSendDebug(
  page: import("playwright-core").Page,
  conversationId?: string,
  extra?: Partial<GmessagesSendDebug>,
  draftBody?: string,
): Promise<GmessagesSendDebug> {
  let path: string | undefined;
  try {
    path = new URL(page.url()).pathname;
  } catch {
    path = String(page.url() ?? "").split("?")[0] || undefined;
  }
  let counts: GmessagesSelectorCounts | undefined;
  try {
    counts = await page.evaluate(GMESSAGES_EVALUATE_SOURCES.debugCounts) as GmessagesSelectorCounts;
  } catch {
    counts = undefined;
  }
  let probe: GmessagesComposerProbe | undefined;
  try {
    probe = await page.evaluate(
      gmessagesEvaluateExpression(SEND_EVALUATE_SOURCES.composerAction, {
        action: draftBody ? "verify" : "probe",
        body: draftBody,
      }),
    ) as GmessagesComposerProbe;
  } catch {
    probe = undefined;
  }
  return {
    path: path ? sanitizeConversationHref(path) || path : undefined,
    conversation_id: conversationId,
    conversation_links: counts?.conversation_links,
    list_items: counts?.list_items,
    text_message_parts: counts?.text_message_parts,
    said_aria: counts?.said_aria,
    composer: counts?.composer,
    compose_hosts: probe?.compose_hosts,
    shadow_walked: counts?.shadow_walked,
    open_shadow_roots: counts?.open_shadow_roots ?? counts?.shadow_roots,
    closed_shadow_hint: counts?.closed_shadow_hint,
    composer_probe: probe
      ? {
        ok: probe.ok,
        tag: probe.tag,
        aria: probe.aria,
        in_compose: probe.in_compose,
        score: probe.score,
        candidates: probe.candidates,
        skipped_search: probe.skipped_search,
        compose_hosts: probe.compose_hosts,
        has_draft: probe.has_draft,
        value_len: probe.value_len,
        value_prefix: probe.value_prefix,
      }
      : undefined,
    composer_has_draft: extra?.composer_has_draft ?? probe?.has_draft,
    composer_value_len: extra?.composer_value_len ?? probe?.value_len,
    send_path: extra?.send_path,
    send_button_found: extra?.send_button_found,
    send_clicked: extra?.send_clicked,
    send_enabled: extra?.send_enabled,
    send_disabled: extra?.send_disabled,
    send_enabled_global: extra?.send_enabled_global,
    send_aria: extra?.send_aria,
    send_in_compose: extra?.send_in_compose,
    enter_retry: extra?.enter_retry,
    composer_cleared: extra?.composer_cleared,
    list_click_fired: extra?.list_click_fired,
    list_click_method: extra?.list_click_method,
    list_click_attempts: extra?.list_click_attempts,
    fallback_list_nav: extra?.fallback_list_nav,
    path_has_conversation_id: extra?.path_has_conversation_id,
    pane_ready: extra?.pane_ready,
  };
}

async function collectSendDebug(
  session: GmessagesSendSession,
  conversationId?: string,
  extra?: Partial<GmessagesSendDebug>,
): Promise<GmessagesSendDebug> {
  try {
    const debug = await session.debugSnapshot?.();
    if (debug) {
      const defined = Object.fromEntries(
        Object.entries(extra ?? {}).filter(([, value]) => value !== undefined),
      ) as Partial<GmessagesSendDebug>;
      return {
        ...debug,
        ...defined,
        conversation_id: defined.conversation_id ?? debug.conversation_id ?? conversationId,
      };
    }
  } catch {
    // ignore
  }
  return { conversation_id: conversationId, ...extra };
}

async function loadThread(db: Client, threadId: string): Promise<SiThread | undefined> {
  const result = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [threadId],
  });
  if (result.rows.length === 0) return undefined;
  return asThread(result.rows[0]!);
}

async function markSending(db: Client, draft: SiDraft, now: number): Promise<void> {
  await db.execute({
    sql: `UPDATE si_drafts SET status = 'sending', updated_at = ? WHERE id = ?`,
    args: [now, draft.id],
  });
  await recordAction(db, {
    action: "outbound.sending",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: { spoke: "gmessages", approved_at: draft.approved_at, send_requested_at: draft.send_requested_at },
    now,
  });
}

async function persistSuccess(
  db: Client,
  draft: SiDraft,
  result: GmessagesSendSuccess,
  started: number,
): Promise<void> {
  const now = Date.now();
  const payload = publicSendResult(result);
  assertNoSessionMaterial(payload);
  await db.execute({
    sql: `UPDATE si_drafts
          SET status = 'sent',
              spoke_send_result_json = ?,
              updated_at = ?
          WHERE id = ?`,
    args: [JSON.stringify(payload), now, draft.id],
  });
  await recordAction(db, {
    action: "outbound.sent",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: { ...payload, elapsed_ms: now - started },
    now,
  });
}

async function persistFailure(
  db: Client,
  draft: SiDraft,
  result: GmessagesSendFailure,
  started: number,
): Promise<void> {
  const now = Date.now();
  const payload = publicSendResult(result);
  assertNoSessionMaterial(payload);
  const current = await db.execute({
    sql: "SELECT status FROM si_drafts WHERE id = ?",
    args: [draft.id],
  });
  const status = String(current.rows[0]?.status ?? "");
  if (status === "sending") {
    await db.execute({
      sql: `UPDATE si_drafts
            SET status = 'failed',
                spoke_send_result_json = ?,
                updated_at = ?
            WHERE id = ?`,
      args: [JSON.stringify(payload), now, draft.id],
    });
  }
  await recordAction(db, {
    action: "outbound.failed",
    actor: "laine",
    entityType: "draft",
    entityId: draft.id,
    accountId: draft.account_id,
    payload: { ...payload, elapsed_ms: now - started },
    now,
  });
}

function needsMontauk(
  draft: SiDraft,
  opts: { launched: boolean; reason: string },
): GmessagesSendFailure {
  return refuse(draft, {
    refused: true,
    launched: opts.launched,
    code: GMESSAGES_SEND_NEEDS_MONTAUK,
    wall: "needs_montauk",
    reason: opts.reason,
  });
}

function refuse(
  draft: SiDraft,
  opts: {
    refused: boolean;
    launched: boolean;
    code: string;
    wall?: string;
    reason: string;
    conversationId?: string;
    debug?: GmessagesSendDebug;
  },
): GmessagesSendFailure {
  return {
    ok: false,
    refused: opts.refused,
    sent: false,
    spoke: "gmessages",
    api: GMESSAGES_API,
    target: GMESSAGES_WEB_URL,
    inventedCookies: false,
    playwrightLaunched: opts.launched,
    draftId: draft.id,
    conversationId: opts.conversationId,
    code: opts.code,
    wall: opts.wall,
    reason: opts.reason,
    debug: opts.debug,
  };
}

export async function loadDraftForSend(db: Client, draftId: string): Promise<{
  draft: SiDraft;
  thread: SiThread;
}> {
  const existing = await db.execute({
    sql: "SELECT * FROM si_drafts WHERE id = ?",
    args: [draftId],
  });
  if (existing.rows.length === 0) {
    throw new Error(`draft not found: ${draftId}`);
  }
  const draft = asDraft(existing.rows[0]!);
  const threadRow = await db.execute({
    sql: "SELECT * FROM si_threads WHERE id = ?",
    args: [draft.thread_id],
  });
  if (threadRow.rows.length === 0) {
    throw new Error(`thread not found: ${draft.thread_id}`);
  }
  return { draft, thread: asThread(threadRow.rows[0]!) };
}
