/**
 * How it sorts copy & disclosure/vote controls (HowItSorts.tsx, Marks.tsx) and Notification calibration choice
 * affordances (CalibrationPane.tsx, calibration.css).
 */
import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type * as P from '@dither-chat/protocol';
import type { VNode } from 'preact';

const answered: { id: string; a: string }[] = [];
const marked: { id: string; body: unknown }[] = [];

mock.module('../src/triage.ts', () => ({
  mark: async (m: { id: string }, body: unknown) => void marked.push({ id: m.id, body }),
}));
mock.module('../src/loudness.ts', () => ({
  answer: async (m: { id: string }, a: string) => void answered.push({ id: m.id, a }),
  saidOf: (t: P.TriageView | null | undefined) => (t?.marks?.alert === true ? 'louder' : t?.marks?.less || t?.marks?.alert === false ? 'quieter' : null),
}));
mock.module('../src/ui/LoudnessLazy.tsx', () => ({
  WhyLoudLazy: () => null,
}));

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

test('MarkToggles renders grouped Louder/Quieter buttons for chat and a single Less like this button for mail', () => {
  const chatTree = MarkToggles({ m: { id: 'msg_1', triage: triage('quiet') }, small: true }) as VNode<Record<string, any>>;
  expect(chatTree.props.role).toBe('group');
  expect(chatTree.props['aria-label']).toBe('Louder or quieter');
  expect(chatTree.props.class).toContain('mark-toggles');
  expect(chatTree.props.class).toContain('small');

  const chatBtns = findTags(chatTree, 'button');
  expect(chatBtns.map((b) => [b.props.type, b.props['data-mark'], b.props['aria-label'], b.props['aria-pressed']])).toEqual([
    ['button', 'louder', 'Louder', false],
    ['button', 'quieter', 'Quieter', false],
  ]);

  const mailTree = MarkToggles({ m: { id: 'mml_1', triage: triage('digest', { less: true }) }, small: true }) as VNode<Record<string, any>>;
  expect(mailTree.props.role).toBe('group');
  expect(mailTree.props['aria-label']).toBe('Mail mark');
  const mailBtns = findTags(mailTree, 'button');
  expect(mailBtns.map((b) => [b.props.type, b.props['data-mark'], b.props['aria-label'], b.props['aria-pressed']])).toEqual([['button', 'less', 'Less like this', true]]);
});

test('How it sorts copy matches Louder/Quieter controls and current surfaces, and distinguishes Why from vote chevrons', () => {
  const src = readFileSync(new URL('../src/ui/HowItSorts.tsx', import.meta.url), 'utf8');
  expect(src).not.toContain('Catch up');
  expect(src).not.toContain("lower the list's level");
  expect(src).not.toContain('the bell says it should have alerted');
  expect(src).toContain('up says Louder');
  expect(src).toContain('down says Quieter');
  expect(src).toContain('Less like this');
  expect(src).toContain('The unread ones count on the inbox');
  expect(src).toContain('How readily it sounds in Settings → Notifications');
  expect(src).toContain('model-why-caret');
  // The Why disclosure button does not reuse chevronUp/chevronDown icons.
  const whyBtn = src.slice(src.indexOf('model-why-btn'), src.indexOf('</button>', src.indexOf('model-why-btn')));
  expect(whyBtn).not.toContain('chevron');
});

test('Calibration choice buttons show an interactive prompt, pressed state, and framed CSS rules', () => {
  const tsx = readFileSync(new URL('../src/ui/CalibrationPane.tsx', import.meta.url), 'utf8');
  expect(tsx).toContain('How should this have arrived?');
  expect(tsx).toContain('class="cal-prompt"');
  expect(tsx).toContain('aria-pressed={mine === a}');

  const css = readFileSync(new URL('../src/ui/calibration.css', import.meta.url), 'utf8');
  expect(css).toContain('.cal-prompt');
  expect(css).toContain('button.cal-act:focus-visible');
  expect(css).toContain('button.cal-act:hover');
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
