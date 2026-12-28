/** bun scripts/scenario-catalog.ts [--check] — verification scripts and the jobs that exercise them. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Inventory = Map<string, Set<string>>;

function add(inventory: Inventory, path: string, owner: string) {
  if (!inventory.has(path)) inventory.set(path, new Set());
  inventory.get(path)!.add(owner);
}

const automated = new Map<string, Set<string>>();
function job(owner: string, names: string[]) {
  for (const name of names) add(automated, `scripts/verify-${name}.ts`, owner);
}
job('ci.yml/boot[1]', ['icons', 'login', 'clear', 'update', 'offline', 'link', 'arrived', 'notification-click']);
job('ci.yml/boot[2]', ['layout', 'emoji', 'loading', 'timeline-scroll', 'keyboard', 'presence', 'calibration', 'edit', 'context-menus', 'x-kinds']);
job('ci.yml/boot[3]', ['pictures', 'video', 'playing', 'their-time', 'sidebar-counts', 'surfaces', 'call-phone']);
job('ci.yml/back', ['back']);
job('ci.yml/response-seed', ['response']);
for (const shard of [1, 2, 3, 4]) job(`ci.yml/response[${shard}]`, ['response']);
job('ci.yml/memory', ['memory']);
job('ci.yml/perf', ['perf', 'scroll-up']);
job('ci.yml/mail', ['mail']);
job('mail-nightly.yml/mail', ['mail']);
job('perf-nightly.yml/measure', ['memory', 'perf', 'scroll-up']);
job('android-device.yml/emulator', ['android', 'android-call', 'android-media', 'android-arrived', 'android-clear']);

const manual = new Map<string, string>();
function area(description: string, names: string[]) {
  for (const name of names) manual.set(`scripts/manual/verify-${name}.ts`, description);
}
area('Account list, migration and approvals', ['accounts', 'accounts-matrix', 'approvals', 'telegram-approve']);
area('Activity and usage counts', ['activity', 'clicks']);
area('Adding contacts, invites and requests', ['add', 'invites', 'people-links', 'qr', 'requests']);
area('Group creation and moderation', ['add-members', 'disappearing', 'groups', 'moderation']);
area('History and retention', ['history', 'adversarial', 'mail-keep']);
area('Android camera', ['android-camera']);
area('Voice, video and stage calls', ['call', 'call-pair', 'call-window', 'calls-demo', 'stage-demo']);
area('Files and attachments', ['attach', 'uploads', 'viewers']);
area('Channels, topics and unread state', ['channel-rows', 'next-unread', 'server-channel']);
area('Chat headers and account names', ['chat-header', 'nicknames']);
area('Composer and message actions', ['composer', 'mentions', 'menus', 'previews', 'reactions', 'stickers', 'typing']);
area('Desktop helper pairing', ['desk']);
area('Notifications and push actions', ['devices', 'notices', 'push', 'reply']);
area('Matrix encryption testbed', ['e2ee']);
area('Feed pages, posts and replies', ['feed-networks', 'feed-page', 'follow-post', 'foryou', 'x-answer', 'x-feed', 'x-threads']);
area('Server organization', ['folders', 'organize']);
area('People and profiles', ['activity-chart', 'graph', 'name-picture', 'picture', 'profile', 'profile-relationships', 'same-person']);
area('Search and indexing', ['indexing', 'search']);
area('Inbox ranking and reply marks', ['needs-reply', 'reply-marks', 'scorecard', 'triage']);
area('Navigation and layouts', ['palette', 'panes', 'phone', 'place-keys']);
area('PWA installation', ['pwa']);
area('Send queue and reconnects', ['sends', 'sync']);

interface Workflow {
  jobs: Record<string, {
    strategy?: { matrix?: { shard?: number[] } };
    steps?: { if?: string; run?: string; with?: { script?: string } }[];
  }>;
}

/** Read actual commands, ignoring YAML comments, path filters and step names. */
export function workflowOwners(workflows: Record<string, string>, androidRunner: string): Inventory {
  const owners: Inventory = new Map();
  const references = /(?:scripts\/)?(?:manual\/)?verify-[\w.-]+\.ts\b/g;
  for (const [file, yaml] of Object.entries(workflows)) {
    const workflow = Bun.YAML.parse(yaml) as Workflow;
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        const command = step.run ?? step.with?.script ?? '';
        const paths = command.replace(/^\s*#.*$/gm, '').match(references) ?? [];
        if (!paths.length) continue;
        const condition = step.if ?? '';
        const shard = /matrix\.shard\s*==\s*(\d+)\b/.exec(condition);
        if (condition.includes('matrix.shard') && !shard) throw new Error(`Unsupported shard condition in ${file}/${name}: ${condition}`);
        const shards = job.strategy?.matrix?.shard;
        const targets = shards ? shards.filter((n) => !shard || n === Number(shard[1])) : [undefined];
        for (const n of targets) {
          const owner = file + '/' + name + (n === undefined ? '' : `[${n}]`);
          for (const path of paths) {
            const script = path.startsWith('scripts/') ? path : 'scripts/' + path;
            add(owners, script, owner);
            // The emulator action runs a driver which invokes the three checks in sequence.
            if (script === 'scripts/verify-android.ts') {
              for (const child of androidRunner.match(/scripts\/verify-android-[\w-]+\.ts/g) ?? []) add(owners, child, owner);
            }
          }
        }
      }
    }
  }
  return owners;
}

export function catalogProblems(disk: string[], owners: Inventory, expected = automated, areas = manual) {
  const problems: string[] = [];
  const files = new Set(disk);
  for (const path of new Set([...files, ...expected.keys(), ...areas.keys(), ...owners.keys()])) {
    if (!files.has(path)) problems.push(`missing file: ${path}`);
    if (!expected.has(path) && !areas.has(path)) problems.push(`uncatalogued: ${path}`);
    for (const job of owners.get(path) ?? []) {
      if (!expected.get(path)?.has(job)) problems.push(`unexpected CI owner: ${path} in ${job}`);
    }
    for (const job of expected.get(path) ?? []) {
      if (!owners.get(path)?.has(job)) problems.push(`missing CI owner: ${path} in ${job}`);
    }
  }
  return problems;
}

export function checkScenarioCatalog() {
  const root = join(import.meta.dir, '..');
  const files = ['scripts', 'scripts/manual'].flatMap((dir) => [...new Bun.Glob(dir + '/verify-*.ts').scanSync(root)]);
  const dir = join(root, '.github/workflows');
  const workflows = Object.fromEntries(readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
  const owners = workflowOwners(workflows, readFileSync(join(root, 'scripts/verify-android.ts'), 'utf8'));
  const problems = catalogProblems(files, owners);
  if (problems.length) throw new Error(problems.join('\n'));
  console.log(`Verification catalog covers ${automated.size} automated and ${manual.size} manual scripts`);
}

if (import.meta.main) {
  if (process.argv.includes('--check')) checkScenarioCatalog();
  else {
    for (const [path, jobs] of automated) console.log(path, [...jobs].join(', '));
    for (const [path, description] of manual) console.log(path, description);
  }
}
