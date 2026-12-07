/**
 * One approval request (docs/approvals.md) inside its notice: what a service asks, structured views for merges and
 * virtual-card actions (with the exact signed body and payload always inspectable), a message box, and one button per
 * action. Actions that need no signature (Deny, and what the asker marked `any`) are answered here; one that needs a
 * signature goes to the laptop signer, which asks for your finger, else it says to answer on the phone.
 */
import { useEffect, useState } from 'preact/hooks';
import { api } from '../api.ts';
import { ago } from '../format.ts';
import { Icon } from './icons.tsx';
import './approval.css';

interface ActionDef {
  id: string;
  label: string;
  needs: 'signed' | 'any';
}

/** GET /api/approvals/:id (the hub's approvals.ts ApprovalView), as much as this shows. */
interface Approval {
  id: string;
  kind: string;
  asker: string;
  title: string;
  body: string;
  payload: string;
  actions: ActionDef[];
  created: number;
  expires: number;
  state: 'waiting' | 'answered' | 'expired' | 'cancelled' | 'sent';
  action: string | null;
  message: string | null;
  signed: boolean;
  device: { id: string; name: string; kind: string } | null;
  via: 'device' | 'page' | null;
  cancelReason: string | null;
  signing: string | null;
}

const KIND: Record<string, string> = {
  rebuild: 'Rebuild',
  deploy: 'Deploy',
  merge: 'Merge',
  policy: 'Standing approval',
  card: 'Card',
  alert: 'Alert',
};

const CARD_OP: Record<string, string> = {
  create: 'Create card',
  update: 'Update card',
  pause: 'Pause card',
  resume: 'Resume card',
  close: 'Close card',
  reveal: 'Reveal card details',
};

const CARD_TYPE: Record<string, string> = {
  SINGLE_USE: 'Single-use',
  MERCHANT_LOCKED: 'Merchant-locked',
  UNLOCKED: 'Unlocked',
};

const CARD_DUR: Record<string, string> = {
  TRANSACTION: 'per transaction',
  MONTHLY: 'monthly',
  ANNUALLY: 'yearly',
  FOREVER: 'total',
};

const until = (t: number) => {
  const s = Math.round((t - Date.now()) / 1000);
  if (s <= 0) return 'now';
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 2 * 86_400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} days`;
};

function outcome(a: Approval): string {
  if (a.state === 'expired') return 'Expired without an answer';
  if (a.state === 'cancelled') return `Cancelled${a.cancelReason ? `: ${a.cancelReason}` : ''}`;
  if (a.state === 'sent') return 'An alert: nothing to answer';
  const label = a.actions.find((x) => x.id === a.action)?.label ?? a.action ?? '';
  const where = a.via === 'page' ? 'here' : `on ${a.device?.name ?? 'a device'}`;
  return `${label}, ${where}${a.signed ? ', signed' : ''}`;
}

function parseKVPayload(payload: string): { format: string; fields: Map<string, string[]> } | null {
  const lines = payload.replace(/\n$/, '').split('\n').filter(Boolean);
  if (!lines.length) return null;
  const fields = new Map<string, string[]>();
  for (const l of lines.slice(1)) {
    const sp = l.indexOf(' ');
    if (sp <= 0) continue;
    const k = l.slice(0, sp);
    const v = l.slice(sp + 1);
    fields.set(k, [...(fields.get(k) ?? []), v]);
  }
  return { format: lines[0]!, fields };
}

interface ParsedMerge {
  repo?: string;
  branch?: string;
  target?: string;
  hosts: string[];
  commits: { subject: string; sha?: string; details: string[] }[];
  files: { path: string; stat: string }[];
  fileSummary?: string;
  ci: { name: string; status: 'ok' | 'failed' | 'pending' | 'info'; detail?: string }[];
  ciFailed: boolean;
}

function parseMerge(body: string, payload: string): ParsedMerge | null {
  const kv = parseKVPayload(payload);
  const repo = kv?.fields.get('repo')?.[0];
  const branch = kv?.fields.get('branch')?.[0];
  const target = kv?.fields.get('target')?.[0];

  const sections = new Map<string, string[]>();
  let cur = '_top';
  for (const raw of body.split('\n')) {
    const t = raw.trim();
    if (/^(What changed|Commits|Files|Changes|CI|CI \(FAILED\)):$/i.test(t)) {
      cur = t.slice(0, -1).toLowerCase();
      sections.set(cur, []);
      continue;
    }
    if (/^Git:/i.test(t)) {
      cur = '_git';
      continue;
    }
    sections.set(cur, [...(sections.get(cur) ?? []), raw]);
  }

  const hosts: string[] = [];
  for (const l of sections.get('_top') ?? []) {
    const m = /Hosts:\s*([^·]+)/i.exec(l);
    if (m?.[1]) for (const h of m[1].split(',')) if (h.trim()) hosts.push(h.trim());
  }

  const commits: ParsedMerge['commits'] = [];
  const rawCommits = sections.get('what changed') ?? sections.get('commits') ?? [];
  for (const raw of rawCommits) {
    if (!raw.trim()) continue;
    if (raw.startsWith('• ')) {
      const m = /^•\s+(.+?)(?:\s+\(([0-9a-f]{7,12})\))?$/.exec(raw.trim());
      commits.push({ subject: m?.[1] ?? raw.slice(2).trim(), sha: m?.[2], details: [] });
    } else if (/^\s{2,}/.test(raw) && commits.length) {
      commits[commits.length - 1]!.details.push(raw.trim());
    } else if (/^[0-9a-f]{7,12}\s+/.test(raw.trim())) {
      const m = /^([0-9a-f]{7,12})\s+(.+)$/.exec(raw.trim());
      if (m) commits.push({ subject: m[2]!, sha: m[1], details: [] });
    } else if (raw.trim() !== '(none)' && raw.trim() !== '(no commits)') {
      commits.push({ subject: raw.trim(), details: [] });
    }
  }

  const files: ParsedMerge['files'] = [];
  let fileSummary: string | undefined;
  for (const raw of sections.get('files') ?? sections.get('changes') ?? []) {
    const t = raw.trim();
    if (!t || t === '(none)') continue;
    if (/^\d+\s+files?\s+changed/.test(t)) {
      fileSummary = t;
      continue;
    }
    const bar = t.indexOf('|');
    if (bar > 0) files.push({ path: t.slice(0, bar).trim(), stat: t.slice(bar + 1).trim() });
  }

  const ciFailed = sections.has('ci (failed)');
  const ciRaw = sections.get('ci (failed)') ?? sections.get('ci') ?? [];
  const ci: ParsedMerge['ci'] = [];
  for (const raw of ciRaw) {
    const t = raw.trim();
    if (!t || t.startsWith('(no CI')) continue;
    const parts = t.split(/\s+/);
    const st = parts[1]?.toLowerCase();
    if (parts[0] && (st === 'ok' || st === 'failed' || st === 'pending')) {
      ci.push({ name: parts[0], status: st, detail: parts.slice(2).join(' ') || undefined });
    } else {
      ci.push({ name: t, status: 'info' });
    }
  }

  if (!commits.length && !files.length && !ci.length && !repo) return null;
  return { repo, branch, target, hosts, commits, files, fileSummary, ci, ciFailed };
}

interface ParsedCard {
  op: string;
  memo?: string;
  type?: string;
  limit?: string;
  cardId?: string;
  funding?: string;
  account?: string;
  reason?: string;
}

function parseCard(body: string, payload: string): ParsedCard | null {
  const kv = parseKVPayload(payload);
  if (!kv || kv.format !== 'dither-card-v1') return null;
  const op = kv.fields.get('op')?.[0];
  if (!op) return null;
  const centsRaw = kv.fields.get('limit-cents')?.[0];
  const dur = kv.fields.get('limit-duration')?.[0];
  const limit = centsRaw !== undefined && dur ? `$${(Number(centsRaw) / 100).toFixed(2)} ${CARD_DUR[dur] ?? dur.toLowerCase()}` : undefined;
  const reasonMatch = /^Reason:\s*(.+)$/ms.exec(body);
  return {
    op,
    memo: kv.fields.get('memo')?.[0],
    type: kv.fields.get('type')?.[0],
    limit,
    cardId: kv.fields.get('card-id')?.[0],
    funding: kv.fields.get('funding')?.[0],
    account: kv.fields.get('account')?.[0],
    reason: reasonMatch?.[1]?.trim(),
  };
}

function MergeSummary({ m }: { m: ParsedMerge }) {
  const collapseFiles = m.files.length > 6;
  return (
    <div class="approval-structured approval-merge">
      <div class="approval-pills">
        {m.repo && (
          <span class="approval-pill repo">
            {m.repo}
            {m.branch ? ` · ${m.branch}` : ''}
            {m.target ? ` → ${m.target}` : ''}
          </span>
        )}
        {m.hosts.map((h) => (
          <span key={h} class="approval-pill host">
            {h}
          </span>
        ))}
        {m.ci.map((c) => (
          <span key={`${c.name}-${c.status}`} class={`approval-pill ci-${c.status}`} title={c.detail}>
            {c.status === 'ok' ? '✓ ' : c.status === 'failed' ? '✗ ' : ''}
            {c.name}
            {c.status !== 'info' ? ` ${c.status}` : ''}
          </span>
        ))}
      </div>

      {m.commits.length > 0 && (
        <div class="approval-section">
          <div class="approval-section-label">What's changing</div>
          <ul class="approval-commits">
            {m.commits.map((c, idx) => (
              <li key={idx}>
                <div class="approval-commit-subject">
                  <span>{c.subject}</span>
                  {c.sha && <code class="approval-sha">{c.sha}</code>}
                </div>
                {c.details.length > 0 && (
                  <ul class="approval-commit-details">
                    {c.details.map((d, di) => (
                      <li key={di}>{d.replace(/^[-*]\s+/, '')}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {m.files.length > 0 &&
        (collapseFiles ? (
          <details class="approval-files-details">
            <summary>
              Files changed ({m.files.length}
              {m.fileSummary ? ` · ${m.fileSummary.replace(/^\d+\s+files?\s+changed,\s*/i, '')}` : ''})
            </summary>
            <ul class="approval-files">
              {m.files.map((f) => (
                <li key={f.path}>
                  <span class="approval-file-path">{f.path}</span>
                  <span class="approval-file-stat">{f.stat}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <div class="approval-section">
            <div class="approval-section-label">
              Files ({m.files.length}
              {m.fileSummary ? ` · ${m.fileSummary.replace(/^\d+\s+files?\s+changed,\s*/i, '')}` : ''})
            </div>
            <ul class="approval-files">
              {m.files.map((f) => (
                <li key={f.path}>
                  <span class="approval-file-path">{f.path}</span>
                  <span class="approval-file-stat">{f.stat}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
    </div>
  );
}

function CardSummary({ c }: { c: ParsedCard }) {
  const destructive = c.op === 'close' || c.op === 'reveal';
  return (
    <div class={`approval-structured approval-virtual-card ${destructive ? 'is-sensitive' : ''}`}>
      <div class="approval-vc-head">
        <span class={`approval-pill ${destructive ? 'ci-failed' : 'vc-op'}`}>{CARD_OP[c.op] ?? c.op}</span>
        {c.memo && <span class="approval-vc-memo">{c.memo}</span>}
        {c.limit && <span class="approval-vc-limit">{c.limit}</span>}
      </div>
      <div class="approval-pills">
        {c.type && <span class="approval-pill">{CARD_TYPE[c.type] ?? c.type}</span>}
        {c.cardId && <span class="approval-pill mono">card {c.cardId}</span>}
        {c.funding && <span class="approval-pill mono">funding {c.funding}</span>}
        {c.account && <span class="approval-pill mono">{c.account}</span>}
      </div>
      {c.reason && <div class="approval-vc-reason">{c.reason}</div>}
    </div>
  );
}

export function ApprovalCard({ id }: { id: string }) {
  const [a, setA] = useState<Approval | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  // Follow it while it waits: a long poll at a time, until it ends or the card goes.
  useEffect(() => {
    let live = true;
    void (async () => {
      let wait = 0;
      while (live) {
        try {
          const v = await api<Approval>(`/api/approvals/${id}${wait ? `?wait=${wait}` : ''}`);
          if (!live) return;
          setA(v);
          setErr(null);
          if (v.state !== 'waiting') return;
          wait = 50;
        } catch (e: any) {
          if (!live) return;
          setErr(String(e?.message ?? e));
          if (e?.status === 404) return;
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    })();
    return () => void (live = false);
  }, [id]);

  const answer = async (act: ActionDef) => {
    setBusy(act.id);
    setErr(null);
    try {
      const r = await api<{ answered: boolean; signing: boolean; request: Approval }>(`/api/approvals/${id}/answer`, { body: { action: act.id, message: message.trim() || undefined } });
      setA(r.request);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(null);
    }
  };

  if (!a) return <div class="approval-card loading">{err ?? 'Loading the request…'}</div>;
  const waiting = a.state === 'waiting';
  const merge = a.kind === 'merge' ? parseMerge(a.body, a.payload) : null;
  const card = a.kind === 'card' ? parseCard(a.body, a.payload) : null;
  const structured = !!(merge || card);

  return (
    <div class={`approval-card state-${a.state}`} data-approval={a.id}>
      <div class="approval-meta">
        <span class="approval-kind">{KIND[a.kind] ?? a.kind}</span> asked by <b>{a.asker}</b> · {ago(a.created)}
        {waiting && <> · expires in {until(a.expires)}</>}
      </div>
      {merge && <MergeSummary m={merge} />}
      {card && <CardSummary c={card} />}
      {!structured && a.body && <pre class="approval-body">{a.body}</pre>}
      {(a.payload || (structured && a.body)) && (
        <details class="approval-payload">
          <summary>{structured ? 'Signed text & payload' : 'What a signature covers'}</summary>
          {structured && a.body && <pre>{a.body}</pre>}
          {a.payload && <pre>{a.payload}</pre>}
        </details>
      )}
      {waiting ? (
        <>
          {a.signing && (
            <div class="approval-signing" role="status">
              <Icon name="lock" size={14} /> Touch the laptop's fingerprint reader to sign “{a.actions.find((x) => x.id === a.signing)?.label ?? a.signing}”, or answer on your phone.
            </div>
          )}
          <textarea class="approval-message" rows={2} maxLength={1000} placeholder="A message back (optional)" value={message} onInput={(e) => setMessage((e.target as HTMLTextAreaElement).value)} />
          <div class="notice-actions approval-actions">
            {a.actions.map((act) => (
              <button
                key={act.id}
                class={`chip-btn ${act.id === 'deny' ? 'deny' : act.needs === 'signed' ? 'primary' : ''}`}
                data-act={act.id}
                disabled={!!busy}
                title={act.needs === 'signed' ? 'Needs a signature: your phone, or the laptop signer' : undefined}
                onClick={() => void answer(act)}
              >
                {act.needs === 'signed' && <Icon name="lock" size={13} />} {busy === act.id ? '…' : act.label}
              </button>
            ))}
          </div>
        </>
      ) : (
        <div class="approval-outcome">
          <Icon name={a.state === 'answered' && a.action !== 'deny' ? 'check' : 'x'} size={14} /> {outcome(a)}
          {a.message && <div class="approval-said">“{a.message}”</div>}
        </div>
      )}
      {err && (
        <div class="approval-error" role="alert">
          {err}
        </div>
      )}
    </div>
  );
}
