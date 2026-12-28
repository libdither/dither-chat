import type { Network } from '@dither-chat/protocol';
import { db } from './state.ts';

// Event threads currently choose an account by network. Only offer a link when that choice is unique.
export function singleEventAccount(network: Network): string | undefined {
  const accounts = [...db.accounts.values()].filter(a => a.network === network);
  return accounts.length === 1 ? accounts[0]?.id : undefined;
}
