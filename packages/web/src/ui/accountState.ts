/** Open state of the Add Account modal, kept in a leaf so App.tsx and Settings.tsx do not pull Accounts.tsx into startup. */
import { signal } from '@preact/signals';

export const addingAccount = signal(false);
