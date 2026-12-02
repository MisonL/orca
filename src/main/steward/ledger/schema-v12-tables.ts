/**
 * v12: one sidecar row per accepted IM event, holding where a human answer should be written back.
 *
 * The trigger row keeps the event and its dedupe key; the reply target is a separate fact because it
 * is consumed (a callback URL once) and expires, while the trigger is never consumed. Keeping the
 * target out of `RouterTrigger` also keeps a one-time URL out of every ledger read and RPC payload.
 */
export const V12_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS steward_im_replies (
  externalId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  source TEXT NOT NULL,
  targetJson TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER,
  consumedAt INTEGER
);

CREATE INDEX IF NOT EXISTS steward_im_replies_project ON steward_im_replies (projectId);
`

export const V12_TABLES_ADDED_IN = {
  steward_im_replies: 12
} as const
