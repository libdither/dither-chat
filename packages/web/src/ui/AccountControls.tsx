import { http } from '@dither-chat/protocol';
import { useState } from 'preact/hooks';
import type { AccountRow } from '../accountrows.ts';
import { askConfirm } from '../confirm.ts';
import { netName } from '../model.ts';
import { api, callEndpoint, toast } from '../state.ts';
import type { AccountId } from './ids.ts';
import { useMutation, useResource, type Reader } from './lifetime.ts';
import { Loading } from './Loader.tsx';
import { AccountControlsView, LogView } from './AccountControls.view.tsx';

const readLog: Reader<AccountId, string> = async (id, signal) =>
  (await api<string | null>(`/api/accounts/${encodeURIComponent(id)}/log`, { signal })) ?? '';

function AccountLog({ id }: { id: AccountId }) {
  const log = useResource(id, readLog, { pollMs: 4000 });
  return log && <LogView log={log} loading={<Loading inline label="Loading…" />} />;
}

type Command = { kind: 'restart' } | { kind: 'toggle'; enabled: boolean } | { kind: 'remove'; purge: boolean };

/** Mounted only while the hub controls this account. Losing the session capability
 * also ends a pending confirmation and forgets the destructive checkbox. */
export function AccountControls({ row, canPurge, openLive, onRemoved }: {
  row: AccountRow;
  canPurge: boolean;
  openLive?: () => void;
  onRemoved: () => void;
}) {
  const id = row.id as AccountId;
  const [showLog, setShowLog] = useState(false);
  const [purge, setPurge] = useState(false);
  const a = row.chat;
  const disabled = a ? a.status === 'disabled' : !row.managed?.enabled;
  const { pending, run } = useMutation<Command>(id, async (command, life) => {
    switch (command.kind) {
      case 'restart': return callEndpoint(http.accountAction, { params: { id }, body: { action: 'restart' } });
      case 'toggle': return callEndpoint(http.editAccount, { params: { id }, body: { enabled: command.enabled } });
      case 'remove': {
        const ok = await askConfirm({
          title: 'Remove account?',
          body: `Remove the ${row.platform} account “${row.name}” from dither-chat${command.purge ? ', and delete its session' : ''}?`,
          confirmLabel: 'Remove account',
          danger: true,
        }, life);
        if (!ok || life.aborted) return;
        await callEndpoint(http.removeAccount, { params: { id }, query: { purge: command.purge ? '1' : undefined } });
        onRemoved();
      }
    }
  }, (e) => toast({ kind: 'error', title: 'Action failed', body: (e as Error).message }));
  const remove = () => void run({ kind: 'remove', purge: canPurge && purge });
  return <AccountControlsView controls={{
    kind: 'managed', adapter: !!a, disabled, busy: pending?.kind,
    restart: () => void run({ kind: 'restart' }),
    toggle: () => void run({ kind: 'toggle', enabled: disabled }),
    openLive, toggleLog: () => setShowLog(!showLog), log: showLog && <AccountLog id={id} />,
    consequence: a
      ? `Disconnects the adapter and drops anything only this account could see. The account on ${netName(a.network)} itself is untouched.`
      : `Stops it and removes it from dither-accounts. Its mail here goes a day later; the account at ${row.platform} itself is untouched.`,
    removal: canPurge
      ? { kind: 'session', unlink: a?.network === 'signal' || a?.network === 'whatsapp', checked: purge, check: setPurge, remove }
      : { kind: 'disconnect', remove },
  }} />;
}
