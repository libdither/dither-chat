/**
 * How it sorts copy & disclosure/vote controls (HowItSorts.tsx, HowItSorts.css, Marks.tsx) and Notification
 * calibration choice affordances (CalibrationPane.tsx, calibration.css).
 */
import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type * as P from '@dither-chat/protocol';
import type { VNode } from 'preact';
import { answers, resetStateMock, stateMock } from './fixtures/state.ts';

mock.module('../src/state.ts', stateMock);

const { MarkToggles } = await import('../src/ui/Marks.tsx');

const triage = (decision: P.TriageDecision, marks?: P.TriageMarks): P.TriageView => ({
  decision,
  score: 0.5,
  reasons: [],
  decidedBy: 'model',
  feedback: null,
  ...(marks ? { marks } : {}),
});

/** Collect every VNode of a given intrinsic tag in a Preact tree. */
function findTags(node: unknown, tag: string, out: VNode<Record<string, any>>[] = []): VNode<Record<string, any>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const c of node) findTags(c, tag, out);
    return out;
  }
  const v = node as VNode<Record<string, any>>;
  if (v.type === tag) out.push(v);
  if (v.props && 'children' in v.props) findTags(v.props.children, tag, out);
  return out;
}

test('MarkToggles renders unified grouped Louder/Quieter buttons across chat, mail, and notices', () => {
  const cases: { id: string; decision: P.TriageDecision; marks?: P.TriageMarks; pressed: [boolean, boolean] }[] = [
    { id: 'msg_1', decision: 'quiet', pressed: [false, false] },
    { id: 'msg_2', decision: 'digest', marks: { alert: true }, pressed: [true, false] },
    { id: 'mml_1', decision: 'digest', marks: { less: true }, pressed: [false, true] },
    { id: 'not_1', decision: 'push', marks: { alert: false }, pressed: [false, true] },
  ];

  for (const c of cases) {
    const tree = MarkToggles({ m: { id: c.id, triage: triage(c.decision, c.marks) }, small: true }) as VNode<Record<string, any>>;
    expect(tree.props.role).toBe('group');
    expect(tree.props['aria-label']).toBe('Louder or quieter');
    expect(tree.props.class).toContain('mark-toggles');
    expect(tree.props.class).toContain('small');

    const btns = findTags(tree, 'button');
    expect(btns.map((b) => [b.props.type, b.props['data-mark'], b.props['aria-label'], b.props['aria-pressed']])).toEqual([
      ['button', 'louder', 'Louder', c.pressed[0]],
      ['button', 'quieter', 'Quieter', c.pressed[1]],
    ]);
  }
});

test('rapid changes send one direction at a time and pressing the selected arrow undoes it', async () => {
  resetStateMock();
  const { answer } = await import('../src/loudness.ts');
  const { inbox } = stateMock();
  const id = 'msg_example';
  inbox.value = [{ id, triage: triage('quiet') } as P.MessageView];
  const sent: unknown[] = [];
  const first = Promise.withResolvers<void>();
  answers.set('/api/loudness/answers', (o) => {
    sent.push(o?.body);
    return first.promise;
  });
  answers.set(`/api/messages/${id}/feedback`, (o) => sent.push(o?.body));
  answers.set('/api/triage/policy', () => null);
  try {
    const up = answer(inbox.value[0]!, 'louder');
    expect(inbox.value[0]!.triage?.marks).toEqual({ alert: true });
    const down = answer(inbox.value[0]!, 'quieter');
    expect(inbox.value[0]!.triage?.marks).toEqual({ less: true });
    const undo = answer(inbox.value[0]!, 'quieter');
    expect(inbox.value[0]!.triage?.marks).toEqual({});
    expect(sent).toHaveLength(1);
    first.resolve();
    await Promise.all([up, down, undo]);
    expect(sent).toEqual([
      { messageId: id, answer: 'louder', source: 'sheet' },
      { messageId: id, answer: 'quieter', source: 'sheet' },
      { alert: null, less: false },
    ]);
  } finally {
    resetStateMock();
  }
});

test('the bell shows a good vote, a replacement direction or undo, restoring the last choice on failure', async () => {
  resetStateMock();
  const { answer, rateDecision } = await import('../src/loudness.ts');
  const { inbox } = stateMock();
  const id = 'msg_bell';
  inbox.value = [{ id, triage: triage('quiet', { less: true }) } as P.MessageView];
  const message = () => inbox.value[0]!;
  const votes: unknown[] = [];
  answers.set('/api/loudness/vote', (o) => {
    votes.push(o?.body);
    return { conflict: null };
  });
  answers.set('/api/loudness/answers', () => ({ ok: true }));
  answers.set('/api/triage/policy', () => null);
  try {
    await rateDecision(message(), 'up');
    expect(message().triage).toMatchObject({ decision: 'quiet', rating: 'up', marks: {} });
    await rateDecision(message(), null);
    expect(message().triage?.rating).toBeUndefined();
    expect(votes).toEqual([{ messageId: id, vote: 'up' }, { messageId: id, vote: null }]);
    await rateDecision(message(), 'up');
    await answer(message(), 'louder');
    expect(message().triage?.rating).toBeUndefined();
    expect(message().triage?.marks).toEqual({ alert: true });
    answers.delete('/api/loudness/vote');
    await rateDecision(message(), 'up');
    expect(message().triage?.rating).toBeUndefined();
    expect(message().triage?.marks).toEqual({ alert: true });
  } finally {
    resetStateMock();
  }
});

test('bellVoteOf and answer keep Sound, No sound, Louder, Quieter, and Good decision distinct and undoable', async () => {
  resetStateMock();
  const { answer, bellVoteOf, rateDecision } = await import('../src/loudness.ts');
  const { inbox } = stateMock();
  const quietId = 'msg_bell_quiet';
  const pushId = 'msg_bell_push';
  inbox.value = [
    { id: quietId, triage: triage('quiet') } as P.MessageView,
    { id: pushId, triage: triage('push') } as P.MessageView,
  ];
  const sent: unknown[] = [];
  answers.set('/api/loudness/answers', (o) => {
    sent.push(o?.body);
    return { ok: true };
  });
  answers.set('/api/loudness/vote', (o) => {
    sent.push(o?.body);
    return { conflict: null };
  });
  answers.set(`/api/messages/${quietId}/feedback`, (o) => sent.push(o?.body));
  answers.set(`/api/messages/${pushId}/feedback`, (o) => sent.push(o?.body));
  answers.set('/api/triage/policy', () => null);
  try {
    expect(bellVoteOf(inbox.value[0]!.triage)).toBeNull();
    await answer(inbox.value[0]!, 'sooner');
    expect(bellVoteOf(inbox.value[0]!.triage)).toBe('ring');
    expect(inbox.value[0]!.triage).toMatchObject({ answer: 'sooner', marks: { alert: true } });
    await answer(inbox.value[0]!, 'louder');
    expect(bellVoteOf(inbox.value[0]!.triage)).toBe('more');
    await answer(inbox.value[0]!, 'louder');
    expect(bellVoteOf(inbox.value[0]!.triage)).toBeNull();

    await answer(inbox.value[1]!, 'could_wait');
    expect(bellVoteOf(inbox.value[1]!.triage)).toBe('quiet');
    expect(inbox.value[1]!.triage).toMatchObject({ answer: 'could_wait', marks: { alert: false } });
    await answer(inbox.value[1]!, 'quieter');
    expect(bellVoteOf(inbox.value[1]!.triage)).toBe('less');
    expect(inbox.value[1]!.triage).toMatchObject({ answer: 'quieter', marks: { alert: false, less: true } });
    await rateDecision(inbox.value[1]!, 'up');
    expect(bellVoteOf(inbox.value[1]!.triage)).toBe('agree');
    expect(inbox.value[1]!.triage?.answer).toBeUndefined();
    await rateDecision(inbox.value[1]!, null);
    expect(bellVoteOf(inbox.value[1]!.triage)).toBeNull();
    expect(sent).toEqual([
      { messageId: quietId, answer: 'sooner', source: 'sheet' },
      { messageId: quietId, answer: 'louder', source: 'sheet' },
      { alert: null, less: false },
      { messageId: pushId, answer: 'could_wait', source: 'sheet' },
      { messageId: pushId, answer: 'quieter', source: 'sheet' },
      { messageId: pushId, vote: 'up' },
      { messageId: pushId, vote: null },
    ]);
  } finally {
    resetStateMock();
  }
});

test('How it sorts copy stays unified on Louder/Quieter and distinguishes Why from vote chevrons', () => {
  const src = readFileSync(new URL('../src/ui/HowItSorts.tsx', import.meta.url), 'utf8');
  expect(src).not.toContain('Catch up');
  expect(src).not.toContain('Less like this');
  expect(src).not.toContain("lower the list's level");
  expect(src).not.toContain('the bell says it should have alerted');
  expect(src).toContain('Use Louder and Quieter on any line to teach future decisions');
  expect(src).toContain('The unread ones count on the inbox');
  expect(src).toContain('How readily it sounds in Settings → Notifications');
  expect(src).toContain('model-why-caret');

  const whyStart = src.indexOf('model-why-btn');
  const whyBtn = src.slice(src.lastIndexOf('<button', whyStart), src.indexOf('</button>', whyStart));
  expect(whyBtn).toContain('type="button"');
  expect(whyBtn).not.toContain('chevron');

  const css = readFileSync(new URL('../src/ui/HowItSorts.css', import.meta.url), 'utf8');
  expect(css).toContain('.btn.small.model-why-btn');
  expect(css).toContain('.model-why-caret');
  expect(css).toContain('border-radius: var(--radius-sm)');
  expect(css).not.toContain('999px');
});

test('Calibration choice buttons show an interactive prompt, pressed state, and framed CSS rules', () => {
  const tsx = readFileSync(new URL('../src/ui/CalibrationPane.tsx', import.meta.url), 'utf8');
  expect(tsx).toContain('How should this have arrived?');
  expect(tsx).toContain('class="cal-prompt"');
  expect(tsx).toContain('type="button"');
  expect(tsx).toContain('aria-pressed={mine === a}');
  expect(tsx).toContain("aria-label={past ? 'Sound, Show or Inbox' : 'How should this have arrived?'}");

  const css = readFileSync(new URL('../src/ui/calibration.css', import.meta.url), 'utf8');
  expect(css).toContain('.cal-prompt');
  expect(css).toContain('button.cal-act:hover');
  expect(css).toContain('button.cal-act:active');
  expect(css).toContain('button.cal-act:focus-visible');
  expect(css).toContain('.cal-answered button.cal-act:not(.cal-chosen)');
  expect(css).not.toContain('999px');

  // Every block in calibration.css closes cleanly.
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  let depth = 0;
  for (const ch of stripped) {
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
  }
  expect(depth).toBe(0);
});
