import { join, resolve } from 'node:path';
import { followFromEnv } from '../follows.ts';
import { BRISK, paceFromEnv } from '../readingpace.ts';
import { exploreOn, mailRankMode, rankMode } from '../ranker.ts';

export type HubConfig = ReturnType<typeof parseHubConfig>;

export function parseHubConfig(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env) {
  const flag = (n: string) => args.includes(`--${n}`) || env[`DITHER_${n.toUpperCase()}`] === '1';
  const opt = (n: string, d: string) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : (env[`DITHER_${n.toUpperCase().replace(/-/g, '_')}`] ?? d);
  };

  const repoRoot = resolve(import.meta.dir, '../../../..');
  // A demo world is its own hub with its own data dir (.data-demo unless told otherwise), never mixed into a real one.
  const demo = flag('demo');
  const dataDir = resolve(opt('data', join(repoRoot, demo ? '.data-demo' : '.data')));
  const port = Number(opt('port', '8460'));
  const hostname = opt('host', '0.0.0.0');
  const webDist = resolve(opt('web', join(repoRoot, 'packages/web/dist')));
  const tlsCert = opt('tls-cert', '');
  const tlsKey = opt('tls-key', '');
  const tls = tlsCert && tlsKey ? { cert: resolve(tlsCert), key: resolve(tlsKey), ca: resolve(opt('tls-ca', join(dataDir, 'tls/ca.crt'))) } : undefined;
  const plainPort = Number(opt('plain-port', String(port + 1)));

  return {
    repoRoot, demo, dataDir, port, hostname, webDist, tls, plainPort,
    traceOn: opt('trace', '1') !== '0',
    version: env.DITHER_VERSION,
    activityFeatures: args.includes('--activity-features') || env.DITHER_ACTIVITY_FEATURES === '1',
    adversarial: flag('adversarial'),
    embeddings: flag('embeddings'),
    rank: rankMode(env.DITHER_INBOX_RANK),
    explore: exploreOn(env.DITHER_INBOX_EXPLORE),
    mailRank: mailRankMode(env.DITHER_INBOX_MAIL),
    jevUrl: env.DITHER_JEV_URL ?? 'http://127.0.0.1:7862',
    ollamaUrl: env.DITHER_OLLAMA_URL ?? 'http://127.0.0.1:11434',
    alertModel: env.DITHER_ALERT_MODEL ?? (demo ? 'keyword' : 'jev'),
    categoryModel: env.DITHER_CATEGORY_MODEL ?? (demo ? 'keyword' : 'jev'),
    sortModel: env.DITHER_SORT_MODEL ?? (demo ? 'keyword' : 'jev'),
    pushSubject: env.DITHER_PUSH_SUBJECT ?? env.DITHER_PUBLIC_URL ?? 'https://github.com/libdither/dither-chat',
    accountsUrl: env.DITHER_ACCOUNTS_URL,
    accountsPage: env.DITHER_ACCOUNTS_PUBLIC_URL || null,
    calendarUrl: env.DITHER_CALENDAR_URL,
    keepAll: !demo || !!env.DITHER_DEMO_MAIL_KEEP,
    chatter: env.DITHER_DEMO_CHATTER !== '0',
    packMedia: !demo && env.DITHER_JXL_PACK !== '0',
    match: !demo && env.DITHER_MATCH_MODEL !== 'off',
    vision: !demo && env.DITHER_VISION_EMBED !== 'off',
    pace: demo ? BRISK : paceFromEnv(env),
    follow: followFromEnv(env),
    turn: turnConfig(env),
  };
}

function turnConfig(env: Record<string, string | undefined>) {
  const urls = env.DITHER_TURN_URLS?.split(',').map((u) => u.trim()).filter(Boolean);
  const secret = env.DITHER_TURN_SECRET;
  const cfKey = env.DITHER_CF_TURN_KEY_ID?.trim();
  const cfToken = env.DITHER_CF_TURN_API_TOKEN?.trim();
  const cfTtl = Number(env.DITHER_CF_TURN_TTL);
  const cloudflare = cfKey && cfToken ? { keyId: cfKey, apiToken: cfToken, ...(Number.isFinite(cfTtl) && cfTtl > 0 ? { ttlSeconds: cfTtl } : {}) } : undefined;
  if (!(urls?.length && secret) && !cloudflare) return undefined;
  return { ...(urls?.length && secret ? { urls, secret } : {}), ...(cloudflare ? { cloudflare } : {}) };
}
