/**
 * Word by word, what an edit changed (docs/history.md "A message's history"): for the history list, which shows each
 * edit as the words it took out and put in with a few words around them, and for the chat, which underlines in the
 * message the words its last edit put in.
 */

/** A run of text the same in both, taken out, or put in. */
export interface Part {
  k: '=' | '-' | '+';
  t: string;
}

export const tokens = (s: string) => s.match(/\s+|[^\s]+/g) ?? [];
export const space = (t: string) => /^\s+$/.test(t);
/** Past this many cells (words before × words after, once the same start and end are set aside) it is all one change. */
const MAX_CELLS = 2_000_000;

/**
 * The words of `a` and `b` as runs kept, taken out and put in. Changes with only a space between read as one change
 * ("a" → "the big blue"), and a space both sides of a change share stays outside it.
 */
export function wordDiff(a: string, b: string): Part[] {
  const A = tokens(a), B = tokens(b);
  // Most edits touch one spot: the same start and end are kept as they are, and only the middle is compared.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let post = 0;
  while (post < A.length - pre && post < B.length - pre && A[A.length - 1 - post] === B[B.length - 1 - post]) post++;
  const a2 = A.slice(pre, A.length - post), b2 = B.slice(pre, B.length - post);
  const raw: Part[] = [];
  const push = (k: Part['k'], t: string) => {
    const last = raw[raw.length - 1];
    if (last && last.k === k) last.t += t;
    else raw.push({ k, t });
  };
  for (const t of A.slice(0, pre)) push('=', t);
  const n = a2.length, m = b2.length;
  if (n * m > MAX_CELLS) {
    for (const t of a2) push('-', t);
    for (const t of b2) push('+', t);
  } else {
    // Longest common run of words, from the end, so the walk below goes forwards.
    const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) push('=', a2[i++]), j++;
      else if (L[i + 1][j] >= L[i][j + 1]) push('-', a2[i++]);
      else push('+', b2[j++]);
    }
    while (i < n) push('-', a2[i++]);
    while (j < m) push('+', b2[j++]);
  }
  for (const t of A.slice(A.length - post)) push('=', t);
  // Join changes that only a space keeps apart; each joined change is what it took out, then what it put in.
  const out: Part[] = [];
  for (let k = 0; k < raw.length; ) {
    if (raw[k].k === '=') {
      out.push(raw[k++]);
      continue;
    }
    let del = '', ins = '';
    while (k < raw.length) {
      const p = raw[k];
      if (p.k === '-') del += p.t;
      else if (p.k === '+') ins += p.t;
      else if (space(p.t) && raw[k + 1] && raw[k + 1].k !== '=') {
        del += p.t;
        ins += p.t;
      } else break;
      k++;
    }
    // A space both sides share, before or after the change, stays outside it.
    const lead = (del || ins).match(/^\s+/)?.[0] ?? '';
    if (lead && (!del || del.startsWith(lead)) && (!ins || ins.startsWith(lead)) && (del || ins).length > lead.length) {
      if (del) del = del.slice(lead.length);
      if (ins) ins = ins.slice(lead.length);
      const prev = out[out.length - 1];
      if (prev?.k === '=') prev.t += lead;
      else out.push({ k: '=', t: lead });
    }
    const tail = (del || ins).match(/\s+$/)?.[0] ?? '';
    const shared = tail && (!del || del.endsWith(tail)) && (!ins || ins.endsWith(tail));
    if (shared) {
      if (del) del = del.slice(0, -tail.length);
      if (ins) ins = ins.slice(0, -tail.length);
    }
    if (del) out.push({ k: '-', t: del });
    if (ins) out.push({ k: '+', t: ins });
    if (shared) {
      if (raw[k]?.k === '=') raw[k] = { k: '=', t: tail + raw[k].t };
      else out.push({ k: '=', t: tail });
    }
  }
  return out;
}

// ------------------------------------------------------------------ marking the chat's message

/** One character of an HTML string's text: `&amp;` and the like count as one, as the page shows them. */
const ENTITY = /^&(#\d+|#x[\da-f]+|[a-z]+\d*);/i;

/** The text an HTML string shows: what is outside its tags, an entity as one character (its source kept). */
function textOf(html: string): string[] {
  const chars: string[] = [];
  for (let i = 0; i < html.length; ) {
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    const ent = html[i] === '&' ? html.slice(i).match(ENTITY)?.[0] : undefined;
    chars.push(ent ?? html[i]);
    i += ent?.length ?? 1;
  }
  return chars;
}

/**
 * `html` (a rendered message) with the words its edits put in wrapped in `<span class="msg-changed">`, comparing it
 * with `prevHtml` (one prior version, or several oldest-first, rendered the same way) as text, so markdown's marks are
 * not words. A change across tags is wrapped piece by piece inside each. With several versions, each span carries its
 * edit pass (`data-edit-pass`, 1..N), older passes cool via `msg-changed-older` / `msg-changed-oldest`, and words
 * replacing an earlier edit carry `msg-changed-reedit`. Nothing is marked when no word of the old text is left, as a
 * rewrite has nothing to point at; or when edits only took words out.
 */
export function markChanged(html: string, prevHtml: string | string[]): string {
  const prevs = Array.isArray(prevHtml) ? prevHtml : [prevHtml];
  if (!prevs.length) return html;
  // Entities back to the characters they stand for, for comparing; each still one position.
  const plain = (cs: string[]) => cs.map((c) => (c.length > 1 ? decode(c) : c)).join('');
  const nowText = plain(textOf(html));
  const versions = [...prevs.map((h) => plain(textOf(h))), nowText];
  const totalPasses = versions.length - 1;
  // Per-character provenance carried forward through each edit step: pass (0 = original, 1..N) and re-edited flag.
  let pass = new Uint8Array(versions[0].length);
  let reEdit = new Uint8Array(versions[0].length);
  for (let step = 1; step <= totalPasses; step++) {
    const parts = wordDiff(versions[step - 1], versions[step]);
    if (!parts.some((p) => p.k === '=' && /\S/.test(p.t))) {
      pass = new Uint8Array(versions[step].length);
      reEdit = new Uint8Array(versions[step].length);
      continue;
    }
    const nextPass = new Uint8Array(versions[step].length);
    const nextReEdit = new Uint8Array(versions[step].length);
    let oldPos = 0, newPos = 0, delEdited = false;
    for (const p of parts) {
      if (p.k === '=') {
        delEdited = false;
        for (let i = 0; i < p.t.length; i++) {
          nextPass[newPos + i] = pass[oldPos + i];
          nextReEdit[newPos + i] = reEdit[oldPos + i];
        }
        oldPos += p.t.length;
        newPos += p.t.length;
      } else if (p.k === '-') {
        for (let i = 0; i < p.t.length; i++) {
          if (pass[oldPos + i] > 0 && !/\s/.test(p.t[i])) {
            delEdited = true;
            break;
          }
        }
        oldPos += p.t.length;
      } else {
        for (let i = 0; i < p.t.length; i++) {
          nextPass[newPos + i] = step;
          nextReEdit[newPos + i] = delEdited ? 1 : 0;
        }
        newPos += p.t.length;
        delEdited = false;
      }
    }
    pass = nextPass;
    reEdit = nextReEdit;
  }
  let hasMarked = false;
  for (let i = 0; i < nowText.length; i++) {
    if (pass[i] > 0 && !/\s/.test(nowText[i])) {
      hasMarked = true;
      break;
    }
  }
  if (!hasMarked) return html;
  const openTag = (code: number) => {
    if (totalPasses === 1) return '<span class="msg-changed">';
    const step = code >> 1;
    const re = code & 1;
    const age = Math.min(2, totalPasses - step);
    let cls = 'msg-changed';
    if (age === 1) cls += ' msg-changed-older';
    else if (age >= 2) cls += ' msg-changed-oldest';
    if (re) cls += ' msg-changed-reedit';
    return `<span class="${cls}" data-edit-pass="${step}">`;
  };
  // The positions are by UTF-16 unit of the decoded text; walk the HTML with the same count.
  let out = '', pos = 0, openCode = 0;
  const close = () => {
    if (openCode) out += '</span>';
    openCode = 0;
  };
  for (let i = 0; i < html.length; ) {
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      const tag = html.slice(i, end < 0 ? html.length : end + 1);
      close();
      out += tag;
      i += tag.length;
      continue;
    }
    const ent = html[i] === '&' ? html.slice(i).match(ENTITY)?.[0] : undefined;
    const src = ent ?? html[i];
    const decoded = ent ? decode(ent) : html[i];
    const len = decoded.length;
    const isWs = /\s/.test(decoded);
    const code = !isWs && pass[pos] > 0 ? (pass[pos] << 1) | reEdit[pos] : 0;
    // A space between two words from the same edit pass stays inside the mark, so the underline runs on.
    const bridge = openCode !== 0 && isWs && nextCode(pass, reEdit, pos + len, nowText) === openCode;
    if (code) {
      if (openCode !== code) {
        close();
        out += openTag(code);
        openCode = code;
      }
    } else if (!bridge) close();
    out += src;
    pos += len;
    i += src.length;
  }
  close();
  return out;
}

/** The mark code of the next non-whitespace character past a run of spaces. */
function nextCode(pass: Uint8Array, reEdit: Uint8Array, from: number, text: string): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i < text.length && pass[i] > 0 ? (pass[i] << 1) | reEdit[i] : 0;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decode(ent: string): string {
  const name = ent.slice(1, -1);
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : ent;
  }
  return NAMED[name] ?? ent;
}
