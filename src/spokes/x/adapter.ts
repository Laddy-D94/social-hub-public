import type { Participant } from "../../schema/types.ts";
import type { CanonicalInbound } from "../../normalize/canonical.ts";
import type { XAccountRef, XFixture, XPost, XUser } from "./types.ts";

export function mapXFixture(fixture: XFixture): CanonicalInbound[] {
  const posts = collectPosts(fixture);
  if (posts.length === 0) {
    throw new Error("x fixture requires post, posts, or data");
  }
  const users = new Map<string, XUser>();
  for (const user of fixture.includes?.users ?? []) {
    if (user.id) users.set(user.id, user);
  }
  return posts.map((post) => mapXPost(fixture.account, post, users));
}

export function mapXPost(
  account: XAccountRef,
  post: XPost,
  users = new Map<string, XUser>(),
): CanonicalInbound {
  const author = post.author ?? (post.author_id ? users.get(post.author_id) : undefined);
  const senderHandle = author?.username ?? post.username ?? post.author_id ?? "unknown";
  const createdAt = post.created_at ? Date.parse(post.created_at) : undefined;
  const threadKey = post.conversation_id ?? post.id;
  const self = (account.handle ?? "").replace(/^@/, "").toLowerCase();
  const outbound = senderHandle.replace(/^@/, "").toLowerCase() === self
    || post.author_id === account.external_account_key;

  return {
    spoke: "x",
    externalAccountKey: account.external_account_key,
    accountHandle: account.handle,
    accountDisplayName: account.display_name,
    spokeThreadKey: threadKey,
    spokeMessageKey: post.id,
    title: excerpt(post.text),
    participants: (
      [
        { handle: account.handle, display_name: account.display_name, role: "self" as const },
        { handle: senderHandle, display_name: author?.name, role: outbound ? ("self" as const) : ("peer" as const) },
      ] satisfies Participant[]
    ).filter((p, i, arr) => arr.findIndex((x) => x.handle === p.handle) === i),
    direction: outbound ? "out" : "in",
    senderHandle,
    bodyText: post.text,
    sentAt: outbound ? createdAt : undefined,
    receivedAt: outbound ? undefined : createdAt,
    from: senderHandle,
    subject: excerpt(post.text),
  };
}

function collectPosts(fixture: XFixture): XPost[] {
  if (fixture.posts?.length) return fixture.posts;
  if (fixture.post) return [fixture.post];
  if (Array.isArray(fixture.data)) return fixture.data;
  if (fixture.data) return [fixture.data];
  return [];
}

function excerpt(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
