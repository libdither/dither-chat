/**
 * Every component that draws from the client's copy of the hub's data, and that Preact may skip, reads what says that
 * data changed (docs/perf.md "What redraws"). Cheap enough for every CI run: bun run check:redraws.
 *
 * ObservableTable reads subscribe directly. Plain fields, timelines and peek reads still need a change signal.
 * @preact/signals skips
 * drawing a component again when its parent does and its props are all the same, if the component read a signal while
 * it rendered or keeps state of its own (useState, useReducer, useComputed, useSignal). Components wrapped in `memo()`
 * or `memoOn()` also skip redraws when their props or `look` string stay the same. Such a component that reads `db`
 * without a matching change signal (versions.ts: `rev`, `metaRev`, `placesRev`, `mailRev`, `presenceRev`, scoped
 * domain/entity signals, or `timelineRev`) shows what it read the last time something else made it draw. Key `db.*`
 * domains (`spaces`, `rules`, `accounts`, `identities`) must match one of their own domain/coarse signals, not an
 * unrelated scoped signal. The server sidebar's channel tree read unread counts from `db` and one setting, so a read
 * made on another device never reached it.
 *
 * A component Preact never skips draws whenever its parent does: what it reads counts as its parent's. What a
 * component reads while it renders counts, through any number of calls in packages/web/src (including a `memoOn`
 * wrapper's `look` callback, which runs during render). What runs later does not: event handlers (a function in a JSX
 * attribute), effects, callbacks and timers, untracked(), and useState's and useRef's first values. One that is right
 * without a change signal (its props or `memoOn` look change whenever what it reads does) says why in a comment
 * starting `redraws:` in the lines just before it.
 *
 * scripts/redraws-known.json lists the components found when this check began, to be fixed: one of those passes, and
 * one that no longer needs to be there fails until it is taken off. It should only shrink.
 *
 *   bun scripts/check-redraws.ts            the problems, if any
 *   bun scripts/check-redraws.ts --why      with, for each, a chain of calls that reaches the data
 *   bun scripts/check-redraws.ts --update   writes scripts/redraws-known.json from what it finds
 */
import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { SourceIndex, standalone, type CheckResult } from './check-source.ts';

const ROOT = join(import.meta.dir, '..');
const WEB = join(ROOT, 'packages/web');
const SRC = join(WEB, 'src');
const KNOWN_FILE = join(import.meta.dir, 'redraws-known.json');

/** The data no signal stands for, and the signals that move when it changes, by the file that declares them. */
const STORE_FIELDS = new Set(['db', 'timelines', 'quoted']);
const DATA: Record<string, Set<string>> = { 'store.ts': STORE_FIELDS, 'client/store.ts': STORE_FIELDS };
const VERSIONS: Record<string, Set<string>> = {
  'versions.ts': new Set([
    'rev',
    'metaRev',
    'placesRev',
    'mailRev',
    'presenceRev',
    'identitiesRev',
    'accountsRev',
    'spacesRev',
    'rulesRev',
    'globalRulesRev',
    'requestsRev',
    'convNamesRev',
    'reactionUsageRev',
  ]),
};
/** Called, these give a change signal: `timelineRev(key).value`, `convRev(id).value`, `reactionScopeRev(id).value`, `identityRev(id).value`, `personRev(id).value`. */
const VERSION_FNS: Record<string, Set<string>> = {
  'versions.ts': new Set(['timelineRev', 'convRev', 'reactionScopeRev', 'identityRev', 'personRev']),
};
/**
 * Key `db.*` domains and the signals that move when they change. A skippable component reading one of these domains
 * while rendering must subscribe to at least one matching signal, not an unrelated scoped signal.
 */
const DOMAIN_SIGNALS: Record<string, ReadonlySet<string>> = {
  folders: new Set(['spacesRev', 'placesRev', 'metaRev', 'rev']),
  placePrefs: new Set(['spacesRev', 'convRev', 'placesRev', 'metaRev', 'rev']),
  mail: new Set(['mailRev']),
  persons: new Set(['identitiesRev', 'identityRev', 'personRev', 'metaRev', 'rev', 'placesRev']),
  conversations: new Set(['convRev', 'convNamesRev', 'placesRev', 'metaRev', 'rev']),
  timelines: new Set(['timelineRev']),
  quoted: new Set(['timelineRev']),
  spaces: new Set(['spacesRev', 'placesRev', 'metaRev', 'rev']),
  rules: new Set(['rulesRev', 'globalRulesRev', 'placesRev', 'metaRev', 'rev']),
  accounts: new Set(['accountsRev', 'placesRev', 'metaRev', 'rev']),
  identities: new Set(['identitiesRev', 'identityRev', 'personRev', 'metaRev', 'rev']),
};

const TABLES = new Set(['accounts', 'identities', 'persons', 'spaces', 'conversations']);
const TRACKED_METHODS = new Set(['get', 'has', 'keys', 'values', 'entries', 'forEach']);

function member(n: ts.Node): string | undefined {
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === n) return p.name.text;
  if (ts.isElementAccessExpression(p) && p.expression === n && ts.isStringLiteral(p.argumentExpression)) return p.argumentExpression.text;
}

/** Only the read itself is covered. A get(a) cannot cover a peek(b), even on the same table. */
function subscribes(table: ts.Node): boolean {
  const prop = member(table);
  if (prop === 'size') return true;
  if (prop && TRACKED_METHODS.has(prop)) return ts.isCallExpression(table.parent.parent) && table.parent.parent.expression === table.parent;
  const p = table.parent;
  return ts.isSpreadElement(p) || (ts.isForOfStatement(p) && p.expression === table);
}

type Fn = ts.FunctionLikeDeclaration;
const isFn = (n: ts.Node): n is Fn =>
  ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) ||
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isGetAccessorDeclaration(n);

/** Calls whose function argument does not run while the caller renders. */
const LATER = new Set([
  'useEffect',
  'useLayoutEffect',
  'useSubscription',
  'useMutation',
  'useResource',
  'useRead',
  'usePagedResource',
  'useCallback',
  'useSignalEffect',
  'useState',
  'useRef',
  'useReducer',
  'effect',
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'requestIdleCallback',
  'queueMicrotask',
  'addEventListener',
  'then',
  'catch',
  'finally',
  'untracked',
  'onceListed',
  'idle',
  'later',
  'useMenu',
  'onMenu',
  'useLongPress',
  'scopedOpener',
  'scopedTreeOpener',
]);
/** Calls whose first argument is a value only read on the first render: `useState(db.x.get(id))`. */
const FIRST_ONLY = new Set(['useState', 'useRef']);
/** Hooks that keep state on the component that calls them, so that @preact/signals may skip it. */
const STATEFUL = new Set(['useState', 'useReducer', 'useComputed', 'useSignal']);

interface Reads {
  /** A chain of calls that ends at the data, if it reads it. */
  data: string[] | null;
  /** Key `db.<domain>` fields read, mapped to a call chain ending at `db.<domain>`. */
  domains: Map<string, string[]>;
  /** It reads a change signal. */
  version: boolean;
  /** Specific change signals read (declared names in versions.ts). */
  signals: Set<string>;
  /** It reads some signal, or keeps state, or is wrapped in memo/memoOn: Preact may skip it when its props stay the same. */
  skippable: boolean;
}
const NONE: Reads = { data: null, domains: new Map(), version: false, signals: new Set(), skippable: false };

interface RedrawAnalysis {
  checked: number;
  found: string[];
  problems: string[];
}

export function analyzeRedraws(
  program: ts.Program,
  srcDir: string,
  opts: { known?: ReadonlySet<string>; why?: boolean } = {},
): RedrawAnalysis {
  const checker = program.getTypeChecker();
  const known = opts.known ?? new Set<string>();
  const why = opts.why ?? false;
  const prefix = srcDir.endsWith('/') ? srcDir : `${srcDir}/`;
  const ours = (f: ts.SourceFile) => f.fileName.startsWith(prefix) && !/\.test\.tsx?$/.test(f.fileName);

  /** The declaration a name stands for, through imports and re-exports (state.ts passes store.ts on). */
  function declOf(n: ts.Node): ts.Declaration | undefined {
    let s = checker.getSymbolAtLocation(n);
    if (!s) return undefined;
    if (s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    return s.valueDeclaration ?? s.declarations?.[0];
  }
  function named(d: ts.Declaration | undefined, table: Record<string, Set<string>>): string | null {
    if (!d) return null;
    // A destructured client or versions object, including aliases such as { db: local }.
    if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent)) {
      const key = d.propertyName ?? d.name;
      if (ts.isIdentifier(key)) {
        const field = checker.getTypeAtLocation(d.parent).getProperty(key.text)?.valueDeclaration;
        if (field && !ts.isBindingElement(field)) d = field;
      }
    }
    const f = d.getSourceFile();
    if (!ours(f)) return null;
    const set = table[relative(srcDir, f.fileName)];
    const name = (d as ts.NamedDeclaration).name;
    return set && name && ts.isIdentifier(name) && set.has(name.text) ? name.text : null;
  }

  /** The function a call or a name runs, when it is one of ours: a declaration, or a const holding a function. */
  function fnOf(callee: ts.Node): Fn | undefined {
    const d = declOf(callee);
    if (!d || !ours(d.getSourceFile())) return undefined;
    if (isFn(d)) return d;
    // Bound helpers returned by a factory, e.g. const { channelView } = createStream(client).
    if (ts.isBindingElement(d) || ts.isShorthandPropertyAssignment(d)) {
      const fn = checker.getTypeAtLocation(callee).getCallSignatures()[0]?.declaration;
      if (fn && isFn(fn) && ours(fn.getSourceFile())) return fn;
    }
    if (ts.isVariableDeclaration(d) && d.initializer) {
      let init: ts.Expression = d.initializer;
      // memo(function Row(…) {…}), forwardRef((…) => …), memoOn('Row', function Row(…) {…}, look)
      while (ts.isCallExpression(init)) {
        const wrap = init.expression.getText();
        if (/^(memo|forwardRef)$/.test(wrap) && init.arguments.length >= 1) init = init.arguments[0];
        else if (wrap === 'memoOn' && init.arguments.length >= 2) init = init.arguments[1];
        else break;
      }
      if (isFn(init)) return init;
      if (ts.isIdentifier(init)) return fnOf(init);
    }
    return undefined;
  }

  /** Whether `e`'s value is a signal (`Signal`, `ReadonlySignal`), so `e.value` subscribes what renders. */
  function isSignal(e: ts.Expression): boolean {
    const t = checker.getNonNullableType(checker.getTypeAtLocation(e));
    const name = (t.aliasSymbol ?? t.getSymbol())?.getName();
    return name === 'Signal' || name === 'ReadonlySignal' || name === 'Computed';
  }

  const label = (f: Fn) => {
    const n =
      f.name && ts.isIdentifier(f.name)
        ? f.name.text
        : ts.isVariableDeclaration(f.parent) && ts.isIdentifier(f.parent.name)
          ? f.parent.name.text
          : ts.isCallExpression(f.parent) && ts.isVariableDeclaration(f.parent.parent) && ts.isIdentifier(f.parent.parent.name)
            ? f.parent.parent.name.text
            : ts.isCallExpression(f.parent) && f.parent.expression.getText() === 'memoOn' && f.parent.arguments[1] === f && ts.isStringLiteral(f.parent.arguments[0])
              ? f.parent.arguments[0].text
              : '(function)';
    const sf = f.getSourceFile();
    return `${n} (${relative(srcDir, sf.fileName)}:${sf.getLineAndCharacterOfPosition(f.getStart()).line + 1})`;
  };

  /** Components wrapped in `memo(fn)` or `memoOn(name, fn, look)` (inline or by reference). */
  const memoized = new Map<Fn, { call: ts.CallExpression; look: ts.Expression | null }>();
  for (const sf of program.getSourceFiles()) {
    if (!ours(sf)) continue;
    const scanMemo = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const wrap = n.expression.getText();
        if (wrap === 'memo' && n.arguments.length >= 1) {
          const target = isFn(n.arguments[0]) ? n.arguments[0] : fnOf(n.arguments[0]);
          if (target) memoized.set(target, { call: n, look: null });
        } else if (wrap === 'memoOn' && n.arguments.length >= 2) {
          const target = isFn(n.arguments[1]) ? n.arguments[1] : fnOf(n.arguments[1]);
          if (target) memoized.set(target, { call: n, look: n.arguments[2] ?? null });
        }
      }
      ts.forEachChild(n, scanMemo);
    };
    scanMemo(sf);
  }

  /** The function of `const x = computed(() => …)`, for `x.value`. */
  function followed(e: ts.Expression): Fn | undefined {
    const d = declOf(e);
    if (!d || !ours(d.getSourceFile()) || !ts.isVariableDeclaration(d) || !d.initializer) return undefined;
    const init = d.initializer;
    if (!ts.isCallExpression(init) || init.expression.getText() !== 'computed') return undefined;
    const f = init.arguments[0];
    return f && isFn(f) ? f : undefined;
  }

  const summaries = new Map<Fn, Reads>();

  /**
   * What `fn` reads while it runs: its own body, a `memoOn` wrapper's `look` callback, the callbacks it runs at once
   * (`.map`), the functions it calls, and the components it draws that Preact never skips (they draw when it does).
   */
  function readsOf(fn: Fn): Reads {
    const seen = summaries.get(fn);
    if (seen) return seen;
    summaries.set(fn, NONE); // a call back into it, while working it out, adds nothing new
    const out: Reads = { data: null, domains: new Map(), version: false, signals: new Set(), skippable: false };
    const take = (r: Reads, via: string, own: boolean) => {
      if (r.data && !out.data) out.data = [via, ...r.data];
      for (const [dom, chain] of r.domains) if (!out.domains.has(dom)) out.domains.set(dom, [via, ...chain]);
      if (own) {
        if (r.version) out.version = true;
        for (const sig of r.signals) out.signals.add(sig);
        if (r.skippable) out.skippable = true;
      }
    };
    // memo(function Row(…) {…}) and memoOn('Row', function Row(…) {…}, look) compare props / look themselves.
    const memo = memoized.get(fn);
    if (memo) {
      out.skippable = true;
      if (memo.look) {
        const lookFn = isFn(memo.look) ? memo.look : fnOf(memo.look);
        if (lookFn && lookFn !== fn) take(readsOf(lookFn), `${label(lookFn)} [look]`, true);
      }
    }
    const visit = (n: ts.Node) => {
      if (ts.isTypeNode(n)) return;
      if (n !== fn && isFn(n)) {
        // A function written here runs at once only as a callback argument (`.map(c => …)`, useMemo) or a render prop
        // between JSX tags; one in a JSX attribute is a handler, one kept in a name runs when called (followed below).
        const p = n.parent;
        if (ts.isCallExpression(p) && p.arguments.includes(n as ts.Expression)) {
          const callee = ts.isPropertyAccessExpression(p.expression) ? p.expression.name.text : p.expression.getText();
          if (LATER.has(callee)) return;
        } else if (!ts.isJsxExpression(p) || ts.isJsxAttribute(p.parent)) return;
      }
      if (ts.isCallExpression(n)) {
        const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText();
        if (STATEFUL.has(callee)) out.skippable = true;
        if (FIRST_ONLY.has(callee)) {
          n.arguments.slice(1).forEach(visit);
          return;
        }
        const f = fnOf(n.expression);
        if (f && f !== fn) take(readsOf(f), label(f), true);
      }
      // Binding a store field or returning it from the factory does not read the collection.
      if (ts.isIdentifier(n) && (ts.isBindingElement(n.parent) || ts.isShorthandPropertyAssignment(n.parent) ||
        (ts.isVariableDeclaration(n.parent) && n.parent.name === n))) return;
      // Both the compatibility exports and properties of an injected ClientStore carry these reads.
      const field = ts.isPropertyAccessExpression(n) && STORE_FIELDS.has(n.name.text) ? n.name
        : ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression) && STORE_FIELDS.has(n.argumentExpression.text) ? n.argumentExpression
        : ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) ? n
        : null;
      if (field) {
        const data = named(declOf(field), DATA);
        if (data) {
          const prop = data === 'db' ? member(n) : data;
          if ((data === 'quoted' && subscribes(n)) || (data === 'db' && prop && TABLES.has(prop) && subscribes(n.parent))) {
            out.skippable = true;
          } else {
            if (!out.data) out.data = [data];
            if (prop && prop in DOMAIN_SIGNALS && !out.domains.has(prop)) {
              out.domains.set(prop, [data === 'db' ? `db.${prop}` : data]);
            } else if (
              data === 'db' &&
              ts.isVariableDeclaration(n.parent) &&
              n.parent.initializer === n &&
              ts.isObjectBindingPattern(n.parent.name)
            ) {
              for (const el of n.parent.name.elements) {
                const prop = el.propertyName
                  ? ts.isIdentifier(el.propertyName)
                    ? el.propertyName.text
                    : null
                  : ts.isIdentifier(el.name)
                    ? el.name.text
                    : null;
                if (prop && prop in DOMAIN_SIGNALS && !out.domains.has(prop)) out.domains.set(prop, [`db.${prop}`]);
              }
            }
          }
        }
      }
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'value' && isSignal(n.expression)) {
        out.skippable = true;
        const e = n.expression;
        const sig = named(declOf(ts.isCallExpression(e) ? e.expression : e), ts.isCallExpression(e) ? VERSION_FNS : VERSIONS);
        if (sig) {
          out.version = true;
          out.signals.add(sig);
        }
        // A computed of ours that reads a change signal moves when it does, and only when its value changes with it.
        const f = followed(e);
        if (f) {
          const fr = readsOf(f);
          if (fr.version) out.version = true;
          for (const s of fr.signals) out.signals.add(s);
        }
      }
      // <Child …/>: one Preact never skips draws when this one does, so what it reads is this one's to watch.
      if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
        const c = fnOf(n.tagName);
        if (c && c !== fn) {
          const r = readsOf(c);
          if (!r.skippable) take(r, `<${label(c)}>`, false);
        }
      }
      ts.forEachChild(n, visit);
    };
    if (fn.body) visit(fn.body);
    summaries.set(fn, out);
    return out;
  }

  /** A component: a function named with a capital whose body has JSX, in a .tsx file. */
  function components(sf: ts.SourceFile): Fn[] {
    const out: Fn[] = [];
    const hasJsx = (n: ts.Node): boolean =>
      ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || ts.forEachChild(n, hasJsx) === true;
    const visit = (n: ts.Node) => {
      if (isFn(n)) {
        const name = label(n).split(' ')[0];
        if (/^[A-Z]/.test(name) && n.body && hasJsx(n.body)) out.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  }

  const hasRedrawsComment = (node: ts.Node): boolean => {
    const sf = node.getSourceFile();
    const lines = sf.text.split('\n');
    let at: ts.Node = node;
    while (at.parent && !ts.isSourceFile(at.parent) && !ts.isBlock(at.parent)) at = at.parent;
    const line = sf.getLineAndCharacterOfPosition(at.getStart()).line;
    return /redraws:/.test(lines.slice(Math.max(0, line - 4), line + 1).join('\n'));
  };

  const problems: string[] = [];
  const found: string[] = [];
  let checked = 0;
  for (const sf of program.getSourceFiles()) {
    if (!ours(sf) || !sf.fileName.endsWith('.tsx')) continue;
    for (const c of components(sf)) {
      checked++;
      const r = readsOf(c);
      if (!r.data || !r.skippable) continue;
      const missingDomains: [string, string[]][] = [];
      if (r.version) {
        for (const [dom, chain] of r.domains) {
          const allowed = DOMAIN_SIGNALS[dom];
          if (![...r.signals].some((s) => allowed.has(s))) missingDomains.push([dom, chain]);
        }
        if (!missingDomains.length) continue;
      }
      const memo = memoized.get(c);
      if (hasRedrawsComment(c) || (memo && hasRedrawsComment(memo.call))) continue;
      const key = `${relative(srcDir, sf.fileName)} ${label(c).split(' ')[0]}`;
      found.push(key);
      if (known.has(key) && !why) continue;
      if (!r.version) {
        problems.push(
          `  ${label(c)} reads ${r.data.at(-1)} while it renders, and no change signal${known.has(key) ? ' (known)' : ''}${why && r.data.length > 1 ? `\n      via ${r.data.slice(0, -1).join(' → ')}` : ''}`,
        );
      } else {
        for (const [dom, chain] of missingDomains) {
          const allowed = [...DOMAIN_SIGNALS[dom]].join('/');
          const subscribed = [...r.signals].sort().join(', ');
          problems.push(
            `  ${label(c)} reads ${chain.at(-1)} while it renders, without ${allowed} (subscribes only to ${subscribed})${known.has(key) ? ' (known)' : ''}${why && chain.length > 1 ? `\n      via ${chain.slice(0, -1).join(' → ')}` : ''}`,
          );
        }
      }
    }
  }
  return { checked, found, problems };
}

export function runRedraws(index = new SourceIndex(), { why = false, update = false } = {}): CheckResult {
  const known = new Set<string>((JSON.parse(index.text(KNOWN_FILE)) as { known: string[] }).known);

  const { checked, found, problems } = analyzeRedraws(index.webProgram(), SRC, { known, why });
  if (update) {
    const note = "bun scripts/check-redraws.ts --update: components that read the hub's data while they render, may be skipped by Preact, and read no change signal, when the check began. It should only shrink.";
    writeFileSync(KNOWN_FILE, `${JSON.stringify({ note, known: [...new Set(found)].sort() }, null, 1)}\n`);
    return { problems: 0, summary: `check-redraws: wrote ${new Set(found).size} to scripts/redraws-known.json` };
  }
  for (const k of known)
    if (!found.includes(k)) problems.push(`  ${k} is in scripts/redraws-known.json but reads what says its data changed now: take it off`);

  const fresh = problems.filter((p) => !p.includes('(known)'));
  const messages: string[] = [];
  if (fresh.length || why) {
    if (problems.length) messages.push(`check-redraws: ${problems.length} problem${problems.length > 1 ? 's' : ''}:\n${problems.join('\n')}\n`);
    if (fresh.length) {
      messages.push('A component Preact may skip draws again only when its props change or a signal it read moves. Read the');
      messages.push('change signal for what it shows (rev for lists and counts, metaRev for names and settings, timelineRev(key)');
      messages.push("for a timeline's messages), or say why its props are enough: `// redraws: <reason>` (docs/perf.md \"What");
      messages.push('redraws"). bun scripts/check-redraws.ts --why shows how each reaches the data.');
      return { problems: fresh.length, summary: messages.join('\n') };
    }
  }
  messages.push(
    `check-redraws: ${checked} components; those that read the hub's data and may be skipped read what says it changed${known.size ? `, but for ${known.size} known (scripts/redraws-known.json)` : ''}`,
  );
  return { problems: 0, summary: messages.join('\n') };
}

if (import.meta.main) standalone(runRedraws(undefined, { why: process.argv.includes('--why'), update: process.argv.includes('--update') }));
