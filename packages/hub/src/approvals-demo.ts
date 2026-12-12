/**
 * A demo world's devices for approvals (docs/approvals.md): a phone that never answers by itself and a laptop signer
 * whose "fingerprint" is always there, so the page's whole flow can be tried (and checked by scripts) without a manager.
 * Invented keys, made at each start.
 */
import { askText, b64u, derSignature, displayHash, mergePayload, messageHash, newId, parseStatement, sha256hex, statementText } from '@dither-chat/approvals';
import type { ApprovalDevice, ApprovalLink, Approvals, DeviceAnswer, MirroredAsk } from './approvals.ts';

const ASK_LINES = 8;

export class DemoApprovalLink implements ApprovalLink {
  approvals: Approvals | null = null;
  private keys = new Map<string, CryptoKeyPair>();
  private spki = new Map<string, string>();
  private held = new Map<string, string>();
  private ready: Promise<void>;
  /** How long the laptop takes to "read the finger". */
  constructor(private touchMs = 600) {
    this.ready = (async () => {
      for (const id of ['dev_DemoPhone', 'dev_DemoLaptop']) {
        const k = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
        this.keys.set(id, k);
        this.spki.set(id, Buffer.from(await crypto.subtle.exportKey('spki', k.publicKey)).toString('base64'));
      }
    })();
  }

  async devices(): Promise<ApprovalDevice[]> {
    await this.ready;
    return [
      { id: 'dev_DemoPhone', name: 'Demo phone', kind: 'phone', approvalKey: this.spki.get('dev_DemoPhone')!, online: false },
      { id: 'dev_DemoLaptop', name: 'Demo laptop', kind: 'desk', approvalKey: this.spki.get('dev_DemoLaptop')!, online: true },
    ];
  }

  async ask(i: { ask: string }): Promise<{ devices: number }> {
    const id = /^id (\S+)$/m.exec(i.ask)?.[1];
    if (id) this.held.set(id, i.ask);
    return { devices: 1 };
  }

  async cancel(id: string): Promise<void> {
    this.held.delete(id);
  }

  async deny(id: string): Promise<{ denied: boolean }> {
    const had = this.held.delete(id);
    return { denied: had };
  }

  async waiting(): Promise<{ items: MirroredAsk[] }> {
    return { items: [] };
  }

  /** Registers an already-seeded demo ask so DemoApprovalLink can sign intents for it. */
  hold(id: string, ask: string) {
    this.held.set(id, ask);
  }

  async intent(id: string, action: string, message: string | null): Promise<{ sent: number }> {
    const ask = this.held.get(id);
    if (!ask || ask.split('\n').length - 1 !== ASK_LINES) return { sent: 0 };
    setTimeout(() => void this.sign(id, ask, action, message), this.touchMs);
    return { sent: 1 };
  }

  private async sign(id: string, ask: string, action: string, message: string | null) {
    await this.ready;
    const device = 'dev_DemoLaptop';
    const signed = Date.now();
    const text = `${ask}action ${action}\nmessage-sha256 ${messageHash(message)}\ndevice ${device}\nsigned ${signed}\n`;
    const s = parseStatement(text);
    if (typeof s === 'string' || statementText(s) !== text) return;
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys.get(device)!.privateKey, new TextEncoder().encode(text) as BufferSource));
    const a: DeviceAnswer = { id, ok: true, action, message, signed, signature: b64u(derSignature(raw)), device, deviceName: 'Demo laptop', deviceKind: 'desk' };
    this.held.delete(id);
    await this.approvals?.answered(a);
  }

  async answers(): Promise<{ answers: DeviceAnswer[] }> {
    return { answers: [] };
  }
}

/** Clean 320x120 dark-mode UI mockup PNG (zero personal data) for demo screenshot preview. */
const DEMO_PREVIEW_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAUAAAAB4CAIAAAAMrLyJAAAB0ElEQVR42u3coQ3CQBSA4W6AqMCAaYLF1DRhATQTkNQwEBsQdmAHdAdAswEGUIgzJU3u0mu/yzfB5f3qJa8olxWQqcIXgIABAQMCBgEDAgYEDAgYBAwIGBAwCPgP2+YAJBAr4FVVA1EJGAQsYBAwIGAQsIBBwICAAQGDgAUMAgYEDAIWMAh4SMD37kEW1CJgAQsYASNgBIyABSxgASNgBIyAEbCABYyABex/QcCAgEHAAgYBAwIGAQsYBCxgEDAgYBCwgEHAwHQD3u1PQCCngBflGvgRMAhYwCBgAYOAQcACBgELGATcH/D5ciNgvgUsYAEjYAELGAELWMAIWMAIWMACRsDWSCBgELCAQcACBgELGAQMAhYwCNhRO5jrUTvAXWgQsIBBwAIGAQMCBgELGAQMTCXg4/VFwEQiYAEj4FQBb9onXwJGwAJGwAIWMAIWsIARsIBBwAJGwAIWMAIeGPA7wydgBCxgELCAEbCABYyABSxgBCxgBGyNZI2EgAUsYAQsYBCwgBGwgAWMgAUsYAQsYBhdwDhqh4AFjIAddgcBCxgEDAgYBCxgEDAgYCB2wEACUQIGxkbAIGBAwICAQcCAgAEBAwIGAQMCBgQMM/YB3RTgezg2L88AAAAASUVORK5CYII=';

/** Seeds realistic invented demo approval chats (Alerts, Accounts, Code review) when `--demo` starts empty. */
export function seedDemoApprovals(approvals: Approvals, link: DemoApprovalLink) {
  const existing = (approvals.db.query('SELECT COUNT(*) AS n FROM request').get() as { n: number }).n;
  if (existing > 0) return;
  const now = Date.now();
  const min = 60_000;
  const hr = 60 * min;

  const insert = (row: {
    id?: string;
    kind: string;
    asker: string;
    title: string;
    body: string;
    payload?: string;
    actions?: { id: string; label: string; needs: 'signed' | 'any' }[];
    urgency?: 'high' | 'normal' | 'low';
    created: number;
    expires: number;
    state: 'waiting' | 'answered' | 'sent';
    action?: string | null;
    message?: string | null;
    signed?: number;
    device?: string | null;
    deviceName?: string | null;
    deviceKind?: string | null;
    via?: 'device' | 'page' | null;
    answeredAt?: number | null;
    imageBase64?: string | null;
    requirePhone?: number;
    external?: number;
    readAt?: number | null;
  }) => {
    const id = row.id ?? newId();
    const payload = row.payload ?? '';
    const ask = askText({
      id,
      kind: row.kind as any,
      asker: row.asker,
      created: row.created,
      expires: row.expires,
      payloadSha256: sha256hex(payload),
      displaySha256: displayHash(row.title, row.body),
    });
    approvals.db
      .query(
        `INSERT INTO request (id, kind, asker, title, body, payload, actions, urgency, topic, created, expires, ask, state, action, message, signed, device, device_name, device_kind, via, answered_at, image_mime, image_base64, require_phone, external, read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        row.kind,
        row.asker,
        row.title,
        row.body,
        payload,
        JSON.stringify(row.actions ?? []),
        row.urgency ?? 'high',
        row.created,
        row.expires,
        ask,
        row.state,
        row.action ?? null,
        row.message ?? null,
        row.signed ?? 0,
        row.device ?? null,
        row.deviceName ?? null,
        row.deviceKind ?? null,
        row.via ?? null,
        row.answeredAt ?? null,
        row.imageBase64 ? 'image/png' : null,
        row.imageBase64 ?? null,
        row.requirePhone ?? 0,
        row.external ?? 0,
        row.readAt ?? null,
      );
    if (row.state === 'waiting') link.hold(id, ask);
  };

  // 1. Alerts chat (like a person sending system alerts)
  insert({
    kind: 'alert',
    asker: 'backup-bot',
    title: 'Nightly backup completed',
    body: 'Snapshot #418 verified (14.2 GB compressed, 0 errors).',
    urgency: 'low',
    created: now - 5 * hr,
    expires: now + 24 * hr,
    state: 'sent',
    readAt: now - 4 * hr,
  });
  insert({
    kind: 'alert',
    asker: 'disk-watch',
    title: 'Root volume at 84% capacity',
    body: '18.4 GB free on / (threshold 80%). Old build caches take 9.1 GB.',
    urgency: 'normal',
    created: now - 22 * min,
    expires: now + 24 * hr,
    state: 'sent',
    readAt: null,
  });

  // 2. Accounts chat (mirrored from dither-accounts: earlier approved lease + waiting guarded press + phone-only card fill)
  insert({
    kind: 'lease',
    asker: 'accounts',
    title: 'browser-cli → Example Cloud (browser, 15m)',
    body: 'Ops: browser.open, browser.read, browser.shot\nMax uses: 10\nReason: Check DNS records before rollout',
    payload: 'dither-lease-v1\napp app_demo\naccount acc_demo\ninterface browser\nop browser.open\nop browser.read\nttl-sec 900\nmax-uses 10\n',
    actions: [
      { id: 'approve', label: 'Approve lease', needs: 'signed' },
      { id: 'deny', label: 'Deny', needs: 'any' },
    ],
    created: now - 2 * hr,
    expires: now - hr,
    state: 'answered',
    action: 'approve',
    message: 'Go ahead',
    signed: 1,
    device: 'dev_DemoLaptop',
    deviceName: 'Demo laptop',
    deviceKind: 'desk',
    via: 'device',
    answeredAt: now - 2 * hr + 35_000,
    external: 1,
  });
  insert({
    kind: 'press',
    asker: 'accounts',
    title: 'Press "Create app" on dash.example.com',
    body: 'App: browser-cli\nURL: https://dash.example.com/realtime/turn/create\nButton: Create app\nReason: Provision TURN relay credentials for demo chat',
    payload: `dither-press-v1\napp app_demo\naccount acc_demo\nurl https://dash.example.com/realtime/turn/create\nbutton Create app\nshot-sha256 ${sha256hex(Buffer.from(DEMO_PREVIEW_PNG, 'base64'))}\n`,
    actions: [
      { id: 'approve', label: 'Press button', needs: 'signed' },
      { id: 'deny', label: 'Deny', needs: 'any' },
    ],
    created: now - 6 * min,
    expires: now + 30 * min,
    state: 'waiting',
    imageBase64: DEMO_PREVIEW_PNG,
    external: 1,
  });
  insert({
    kind: 'fillcard',
    asker: 'accounts',
    title: 'Fill virtual card on billing.example.com',
    body: 'Card: Example Cloud (•••• 4242, $25.00/mo)\nFields: pan, exp, cvv\nReason: Update payment method for relay usage',
    payload: 'dither-fillcard-v1\napp app_demo\nbrowser-account acc_demo\nurl https://billing.example.com/payment\ncard-account acc_cards\ncard-id card_demo\n',
    actions: [
      { id: 'approve', label: 'Fill card', needs: 'signed' },
      { id: 'deny', label: 'Deny', needs: 'any' },
    ],
    created: now - 2 * min,
    expires: now + 30 * min,
    state: 'waiting',
    requirePhone: 1,
    external: 1,
  });

  // 3. Code review chat
  const mergeP = mergePayload({ repo: 'demo-config', target: 'main', branch: 'review/fix-cache', base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40) });
  insert({
    kind: 'merge',
    asker: 'review',
    title: 'Merge review/fix-cache into main (demo-config)',
    body: 'a1b2c3d Cache relay tokens for 10 minutes\n 2 files changed, 28 insertions(+), 6 deletions(-)\nCI: build ok · tests ok',
    payload: mergeP,
    actions: [
      { id: 'approve', label: 'Approve', needs: 'signed' },
      { id: 'deny', label: 'Deny', needs: 'any' },
    ],
    created: now - 14 * min,
    expires: now + 4 * hr,
    state: 'waiting',
  });
}
