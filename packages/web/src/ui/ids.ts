/** The wire format uses strings. Assign their role at the record/route boundary,
 * before passing them to a command. These distinguish roles, not permissions. */
declare const role: unique symbol;
type Id<K> = string & { readonly [role]: K };
export type AccountId = Id<'account'>;
export type ConversationId = Id<'conversation'>;
export type MessageId = Id<'message'>;
