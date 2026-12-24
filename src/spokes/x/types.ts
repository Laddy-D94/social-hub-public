/**
 * Already-fetched X payloads from the existing X connector
 * (mentions / timeline / posts-by-id). No new scrapers.
 */

export type XUser = {
  id?: string;
  username?: string;
  name?: string;
};

export type XPost = {
  id: string;
  text?: string;
  author_id?: string;
  conversation_id?: string;
  created_at?: string;
  in_reply_to_user_id?: string;
  username?: string;
  author?: XUser;
};

export type XAccountRef = {
  external_account_key: string;
  handle?: string;
  display_name?: string;
};

export type XFixture = {
  spoke?: "x";
  account: XAccountRef;
  post?: XPost;
  posts?: XPost[];
  data?: XPost | XPost[];
  includes?: { users?: XUser[] };
};
