/**
 * Shared shapes for the static browser-only demo bundle (scripts/pr-demo.ts, harvest.ts, shim.ts).
 */

export type DemoSide = 'before' | 'after';

export interface DemoRoutePreset {
  label: string;
  hash: string;
}

export interface DemoMeta {
  title: string;
  pr?: number;
  baseRef: string;
  baseSha?: string;
  headSha: string;
  scenario: string | null;
  builtAt: number;
  sides: DemoSide[];
  routes: DemoRoutePreset[];
  about?: string;
}

export interface DemoManifest {
  version: 1;
  harvestedAt: number;
  scenario: string | null;
  routes: string[];
  conversations: Record<string, string>;
  streams: Record<string, string>;
  personChats: Record<string, string>;
  mailChats: Record<string, string>;
  mediaMap: Record<string, string>;
  mediaInfo: Record<string, unknown>;
  files: {
    bootstrap: string;
    inbox: string;
    mail: string;
    feed: string;
    graph: string;
    profiles: string;
    extras: string;
  };
}

export interface MailBundle {
  overview: unknown;
  triage: unknown;
  lists: Record<string, unknown>;
  threads: Record<string, unknown>;
  bodies: Record<string, unknown>;
  settings: unknown;
  keep: unknown;
  outbox: unknown;
  drafts: unknown;
}

export interface FeedBundle {
  sources: unknown;
  entries: Record<string, unknown>;
  drafts: unknown;
}

export interface GraphBundle {
  graph: unknown;
  activity: unknown;
  time?: unknown;
  tuning: unknown;
}

export interface ProfilesBundle {
  persons: Record<string, unknown>;
  identities: Record<string, unknown>;
  abouts: Record<string, unknown>;
  activity: Record<string, unknown>;
  activityChart: Record<string, unknown>;
  voice: Record<string, unknown>;
  close: Record<string, unknown>;
  day: Record<string, unknown>;
  answer: Record<string, unknown>;
  clocks: Record<string, unknown>;
  chats: Record<string, unknown>;
  convAbouts: Record<string, unknown>;
  spaceAbouts: Record<string, unknown>;
}

export interface ExtrasBundle {
  attention: unknown;
  attentionModel: unknown;
  attentionReport: unknown;
  attentionNeedsReply: unknown;
  attentionExplain: Record<string, unknown>;
  foryou: unknown;
  foryouFresh: unknown;
  foryouStats: unknown;
  notices: unknown;
  matches: unknown;
  matchesPictures: unknown;
  calls: unknown;
  callsRinging: unknown;
  voice: unknown;
  surfaces: unknown;
  retention: unknown;
  retentionLog: unknown;
  retentionKept: unknown;
  activity: unknown;
  voiceSounds: unknown;
  requests: unknown;
  translateSettings: unknown;
  privacy: unknown;
  sendSettings: unknown;
  sendingCut: unknown;
  triagePolicy: unknown;
  modelScores: unknown;
  loudnessState: unknown;
  loudnessFeed: unknown;
  loudnessFeedCount: unknown;
  directoryStats: unknown;
  usage: unknown;
  usageClicks: unknown;
  jobs: unknown;
  catchUp: unknown;
  imports: unknown;
  uploadsTools: unknown;
  accountsKinds: unknown;
  push: unknown;
  readAll: unknown;
  scheduled?: unknown;
  saved?: unknown;
}

export interface ApiRequest {
  u: URL;
  path: string;
  method: string;
  readBody(): Promise<any>;
  num(key: string): number | null;
}
