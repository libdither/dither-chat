/**
 * A mail's words with their formatting, as the chat draws them (docs/mail.md "A mail as a chat message"): a small tree
 * (`MailBlock`, protocol mail.ts) made from the sanitiser's output (sanitize.ts), never from the raw mail, with Bun's
 * HTMLRewriter. The tree holds text and http(s)/mailto links only; the web draws it as elements.
 *
 * - What it keeps: paragraphs and their lines, headings, lists (ordered, with a start), quotes, code blocks, rules;
 *   bold, italic, underline, struck-through text, inline code, links, line breaks. Everything else gives its words
 *   and no looks (span, font, colours).
 * - Whitespace collapses as HTML does, except in a code block. A `<div>` is a line, as mail editors use it, and an
 *   empty line (two breaks in a row) ends a paragraph.
 * - The quoted mail goes, as the chat's words cut the text part at its quote: a quote the sanitiser marked (`dc-quote`)
 *   that only more quotes follow, with an "On … wrote:" line right above it. A quote with words after it (an answer
 *   between the lines) stays, as a quote.
 * - A designed mail is read in the order it is laid out. A table that lays the mail out gives its cells one after
 *   another; one whose rows are short cells side by side (a receipt's lines, a table of data) stays rows (`grid`).
 *   Which is which is decided before the walk (`survey`). Colours, fonts and backgrounds give nothing.
 * - Pictures bigger than a logo stay, as blocks of their own, with the address the sanitiser gave them (this hub's
 *   proxy or a part of the mail) or none while held back. Small ones (a logo, an icon) are left out of the words.
 * - What the mail hides is not words: an element its style (its own, or its sheet's, written into it first) does not
 *   show, and the filler characters of a preview line.
 * - A link drawn as a button says so (`btn`).
 * - The mail's own footer (unsubscribe, why you get it, its sender's address) is found from the end (`foot`).
 * - It gives up (no tree: the chat shows the mail as sent) on size: more than MAX_NODES nodes or MAX_BYTES of JSON
 *   above the quote, or nothing left above it.
 */
import type * as P from '@dither-chat/protocol';
import { linkIsAddress, quoteStart } from '@dither-chat/protocol';
import { inlineCss } from './island.ts';
import { decodeEntities, safeHref } from './sanitize.ts';

/** At most this many nodes above the quote. */
export const MAX_NODES = 4000;
/** At most this many bytes of JSON above the quote. */
export const MAX_BYTES = 96 * 1024;
/** A page of messages carries a tree up to this many bytes of JSON; a longer one comes with the mail's body. */
export const PAGE_BYTES = 8192;
/** What the walk reads before it stops, quote included: past it a mail is not walked further. */
const WALK_NODES = 30000;
/** Pictures kept; the rest are left out. */
const MAX_PICTURES = 40;
/** Lists and quotes nest this deep; deeper ones are read as lines of the one around them. */
const MAX_NEST = 6;
/** Marks (bold in italic in …) nest this deep; deeper ones give their words only. */
const MAX_MARKS = 6;
/** Open elements tracked; deeper ones are read for their words only. */
const MAX_OPEN = 64;

export type BlocksOf = { blocks: P.MailBlock[]; foot?: number } | { none: 'designed' | 'size' | 'empty' };

const MARKS: Record<string, 'b' | 'i' | 'u' | 's' | 'code'> = {
  b: 'b', strong: 'b',
  i: 'i', em: 'i', cite: 'i', var: 'i', dfn: 'i',
  u: 'u', ins: 'u',
  s: 's', del: 's', strike: 's',
  code: 'code', kbd: 'code', samp: 'code', tt: 'code',
};
/** Elements that are a line of their own, as mail editors write lines. */
const LINES = new Set('div section article header footer main aside nav center address figure figcaption details summary dl dt dd'.split(' '));
/** Never in the sanitiser's output; should one come, its text is not words. */
const SKIP = new Set('style script template textarea title noscript noembed noframes xmp iframe object svg math select option head'.split(' '));

class GiveUp extends Error {
  constructor(readonly why: 'designed' | 'size') {
    super(why);
  }
}
/** The rest of the mail is its quote: stop reading. */
class Stop extends Error {}

type Inl = Exclude<P.MailInline, string | { t: 'br' }>;
type Para = { block: { c: P.MailInline[] }; stack: P.MailInline[][] };
/** An element being read: how it closes, and what it is to the elements inside it. */
type Entry = {
  tag: string;
  close: () => void;
  /** A paragraph or heading, closed by the next block as HTML closes it. */
  para?: true;
  /** A list's item. */
  item?: true;
  /** A list. */
  list?: Extract<P.MailBlock, { t: 'list' }>;
  /** A quote. */
  quote?: true;
  /** A table, and a cell of one: a cell left open closes at the next. */
  table?: true;
  cell?: true;
  /** A link's address, for a picture inside it. */
  href?: string;
  /** A mark or link: how to make its node, and the node made in the current paragraph. */
  inline?: { make: () => Inl; node?: Inl; para?: Para };
};

/** A px size an attribute or a style gives, or null. */
const px = (v: string | null | undefined) => (v && /^\s*\d{1,5}(\.\d+)?\s*(px)?\s*$/i.test(v) ? parseFloat(v) : null);

/** What a style hides: the element is in the mail and not on the page (a preview line, a phone-only copy). */
const HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|opacity\s*:\s*0(?:\.0+)?|max-height\s*:\s*0(?:px)?|(?:height|width)\s*:\s*0(?:px)?\s*(?:!important\s*)?;[^]*overflow\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;
/** Characters a preview line is padded with, and other marks that draw nothing. */
const FILLER = /[\u200B-\u200F\u2060\uFEFF\u034F\u00AD\u061C\u180E]/g;
const BACKGROUND = /(?:^|;)\s*background(?:-color)?\s*:\s*(?!transparent|none|inherit|initial|unset)/i;
/** A link the mail draws as a button: a fill of its own and a box to hold it. */
const isButton = (style: string) => BACKGROUND.test(style) && /(?:^|;)\s*(?:padding(?:-\w+)?|border-radius|display\s*:\s*(?:inline-)?block)\s*:?/i.test(style);

/** A picture's size as its attributes and style give it. */
function pictureSize(el: HTMLRewriterTypes.Element, style: string): { w: number | null; h: number | null } {
  const w = px(el.getAttribute('width')) ?? px(style.match(/(?:^|;)\s*width\s*:\s*([\d.]+px)/i)?.[1]);
  const ratio = style.match(/aspect-ratio\s*:\s*([\d.]+)\s*\/\s*([\d.]+)/i);
  const h = px(el.getAttribute('height')) ?? px(style.match(/(?:^|;)\s*height\s*:\s*([\d.]+px)/i)?.[1]) ?? (w !== null && ratio ? (w * Number(ratio[2])) / Number(ratio[1]) : null);
  return { w, h };
}
/** A logo, an icon or a spacer: left out of the words. */
const smallPicture = ({ w, h }: { w: number | null; h: number | null }) => (w !== null && h !== null ? w <= 200 && h <= 120 : (w !== null && w <= 48) || (h !== null && h <= 48));

/** What a table is to the words: rows of short cells side by side (`grid`), or the mail's layout. */
interface TableInfo {
  grid: boolean;
  head: boolean;
}
const CELL_BLOCKS = new Set('ul ol pre blockquote hr'.split(' '));
const CELL_LINES = new Set(['p', 'br', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', ...LINES]);

/**
 * Every table of the mail, in the order they open: a grid when no table is inside it, some row has two cells with
 * words, and every cell is short (at most 220 characters in three lines, no list, quote, code or picture bigger than
 * a logo); at most 8 columns and 400 cells. Anything else lays the mail out.
 */
function survey(html: string): TableInfo[] {
  interface T {
    info: TableInfo;
    nested: boolean;
    blocky: boolean;
    rows: number;
    cells: number;
    cols: number;
    rowCells: number;
    rowFull: number;
    fullRows: number;
    firstTh: number;
    firstCells: number;
    inCell: boolean;
    chars: number;
    lines: number;
    lineHas: boolean;
    maxChars: number;
    maxLines: number;
  }
  const out: TableInfo[] = [];
  const stack: T[] = [];
  const endCell = (t: T) => {
    if (!t.inCell) return;
    t.inCell = false;
    t.maxChars = Math.max(t.maxChars, t.chars);
    t.maxLines = Math.max(t.maxLines, t.lines + (t.lineHas ? 1 : 0));
    if (t.chars > 0) t.rowFull++;
  };
  const endRow = (t: T) => {
    endCell(t);
    t.cols = Math.max(t.cols, t.rowCells);
    if (t.rowFull >= 2) t.fullRows++;
    if (t.rows === 1) t.firstCells = t.rowCells;
    t.rowCells = 0;
    t.rowFull = 0;
  };
  const line = (t: T) => {
    if (!t.lineHas) return;
    t.lines++;
    t.lineHas = false;
  };
  const rw = new HTMLRewriter().on('*', {
    element(el) {
      const tag = el.tagName.toLowerCase();
      const t = stack[stack.length - 1];
      if (tag === 'table') {
        if (t) t.nested = true;
        const n: T = { info: { grid: false, head: false }, nested: false, blocky: false, rows: 0, cells: 0, cols: 0, rowCells: 0, rowFull: 0, fullRows: 0, firstTh: 0, firstCells: 0, inCell: false, chars: 0, lines: 0, lineHas: false, maxChars: 0, maxLines: 0 };
        out.push(n.info);
        if (out.length > 2000) throw new GiveUp('size');
        stack.push(n);
        el.onEndTag(() => {
          const at = stack.lastIndexOf(n);
          if (at < 0) return;
          stack.length = at;
          endRow(n);
          n.info.grid = !n.nested && !n.blocky && n.cols >= 2 && n.cols <= 8 && n.cells <= 400 && n.fullRows >= 1 && n.maxChars <= 220 && n.maxLines <= 3;
          n.info.head = n.info.grid && n.rows > 1 && n.firstTh >= 2 && n.firstTh === n.firstCells;
        });
        return;
      }
      if (!t) return;
      if (tag === 'tr') {
        if (t.rows) endRow(t);
        t.rows++;
        return;
      }
      if (tag === 'td' || tag === 'th') {
        endCell(t);
        if (!t.rows) t.rows = 1;
        t.inCell = true;
        t.cells++;
        t.rowCells += Math.min(8, Math.max(1, Number(el.getAttribute('colspan')) || 1));
        t.chars = 0;
        t.lines = 0;
        t.lineHas = false;
        if (tag === 'th' && t.rows === 1) t.firstTh++;
        return;
      }
      if (!t.inCell) return;
      if (CELL_BLOCKS.has(tag)) t.blocky = true;
      else if (tag === 'img' || ` ${(el.getAttribute('class') ?? '').toLowerCase()} `.includes(' dc-img-blocked ')) {
        if (!smallPicture(pictureSize(el, el.getAttribute('style') ?? ''))) t.blocky = true;
      } else if (CELL_LINES.has(tag)) {
        line(t);
        if (el.canHaveContent) el.onEndTag(() => line(t));
      }
    },
  });
  rw.onDocument({
    text(c) {
      const t = stack[stack.length - 1];
      if (!t?.inCell) return;
      const n = decodeEntities(c.text).replace(FILLER, '').replace(/\s+/g, '').length;
      if (!n) return;
      t.chars += n;
      t.lineHas = true;
    },
  });
  rw.transform(html);
  return out;
}

/** The tree of a sanitised mail's words, or why there is none. */
export function mailBlocks(input: string): BlocksOf {
  let html = input;
  let tables: TableInfo[] = [];
  try {
    // The mail's sheets written into its elements, so what a class hides or draws as a button is seen.
    if (/<style\b/i.test(html)) html = inlineCss(html, 'dc-words');
    if (/<table\b/i.test(html)) tables = survey(html);
  } catch (err) {
    if (err instanceof GiveUp) return { none: err.why };
    throw err;
  }
  let tableAt = 0;
  /** The grid being read, and whether a cell of it is open. */
  let grid: Extract<P.MailBlock, { t: 'grid' }> | null = null;
  let cell = false;
  const root: P.MailBlock[] = [];
  let containers: P.MailBlock[][] = [root];
  let para: Para | null = null;
  let pre: { text: string } | null = null;
  const open: Entry[] = [];
  let nodes = 0;
  let nest = 0;
  let marks = 0;
  let pictures = 0;
  let inCite = 0;
  let skip = 0;
  let pending = '';

  const count = (n = 1) => {
    nodes += n;
    if (nodes > WALK_NODES) throw inCite ? new Stop() : new GiveUp('size');
  };
  const container = () => containers[containers.length - 1];
  const closePara = () => {
    para = null;
  };
  /** A paragraph (or heading) starts, with the marks and links still open made again inside it. */
  const startPara = (block: Extract<P.MailBlock, { c: P.MailInline[] }>): Para => {
    count();
    container().push(block);
    const p: Para = { block, stack: [block.c] };
    para = p;
    for (const e of open) if (e.inline) openInline(e, p);
    return p;
  };
  const openInline = (e: Entry, p: Para) => {
    const n = e.inline!.make();
    p.stack[p.stack.length - 1].push(n);
    p.stack.push(n.c);
    e.inline!.node = n;
    e.inline!.para = p;
  };
  /** A mark or link closed: the paragraph's open nodes are those of the marks and links still open. */
  const closeInline = () => {
    marks--;
    const p = para;
    if (!p) return;
    p.stack = [p.block.c, ...open.flatMap((x) => (x.inline?.para === p ? [x.inline.node!.c] : []))];
  };
  const top = () => {
    const p = para ?? startPara({ t: 'p', c: [] });
    return p.stack[p.stack.length - 1];
  };
  const lastIn = (xs: P.MailInline[]) => xs[xs.length - 1];
  /** A line ends here (a `<div>`'s edge), unless the paragraph is empty or just broke. */
  const softBreak = () => {
    if (!para || pre) return;
    const xs = para.stack[para.stack.length - 1];
    if (!hasWords(para.block.c) && !para.block.c.some(isBr)) return;
    const l = lastIn(xs);
    if (l && typeof l === 'object' && l.t === 'br') return;
    xs.push({ t: 'br' });
  };
  const text = (raw: string) => {
    const t = decodeEntities(raw).replace(FILLER, '');
    if (!t || skip) return;
    if (pre) {
      pre.text += t;
      return;
    }
    const s = t.replace(/[ \t\n\r\f]+/g, ' ');
    if (!para && !s.trim()) return;
    const xs = top();
    const l = lastIn(xs);
    if (typeof l === 'string') xs[xs.length - 1] = l + s;
    else {
      count();
      xs.push(s);
    }
  };
  const flush = () => {
    if (!pending) return;
    const t = pending;
    pending = '';
    text(t);
  };
  /** Closes the open elements down to and with `e`, inner ones first. */
  const closeTo = (e: Entry) => {
    const at = open.lastIndexOf(e);
    if (at < 0) return;
    for (let i = open.length - 1; i >= at; i--) open.pop()!.close();
  };
  /** A block starts: a paragraph left open (`<p>` with no end) closes, as HTML closes it. */
  const blockStart = () => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i].para) return closeTo(open[i]);
      if (!open[i].inline) break;
    }
    closePara();
  };
  /** A cell left open (`<td>` with no end) closes at the next cell or row of its table. */
  const closeCell = () => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i].cell) return closeTo(open[i]);
      if (open[i].table) return;
    }
  };
  /** Opens a container block (a quote, a list's item): what follows goes into `into` until `e` closes. */
  const enter = (into: P.MailBlock[]) => {
    const saved = containers;
    containers = [...containers, into];
    closePara();
    return () => {
      containers = saved;
      closePara();
    };
  };

  const rw = new HTMLRewriter().on('*', {
    element(el) {
      flush();
      const tag = el.tagName.toLowerCase();
      const style = el.getAttribute('style') ?? '';
      const cls = ` ${(el.getAttribute('class') ?? '').toLowerCase()} `;
      const blocked = cls.includes(' dc-img-blocked ');
      // A picture: a small one (a logo) is left out of the words; a bigger one is a block of its own.
      if (tag === 'img' || blocked) {
        if (pre || skip || cell || HIDDEN.test(style)) return;
        // A held picture of no known size is drawn 48 × 32 by the sanitiser: its size is not the picture's.
        const size = cls.includes(' dc-img-unsized ') ? { w: null, h: null } : pictureSize(el, style);
        // A band across the mail that says nothing (an empty alt, four times as wide as tall) is decoration.
        const band = el.getAttribute('alt') === '' && !!size.w && !!size.h && size.w >= 4 * size.h;
        if (smallPicture(size) || band || ++pictures > MAX_PICTURES) return;
        const src = blocked ? null : el.getAttribute('src');
        // Only this hub's own addresses (its proxy, a part of the mail): the tree never names the web.
        if (src !== null && !/^\/api\/mail\//.test(src ?? '')) return;
        const alt = (el.getAttribute('alt') ?? el.getAttribute('aria-label') ?? '').replace(FILLER, '').trim().slice(0, 200);
        const href = [...open].reverse().find((x) => x.href)?.href;
        blockStart();
        count();
        container().push({ t: 'img', ...(src ? { src } : {}), ...(size.w ? { w: Math.round(size.w) } : {}), ...(size.h ? { h: Math.round(size.h) } : {}), ...(alt ? { alt } : {}), ...(href ? { href } : {}) });
        return;
      }
      if (!el.canHaveContent) {
        if (tag === 'br') {
          if (pre) pre.text += '\n';
          else {
            count();
            top().push({ t: 'br' });
          }
        } else if (tag === 'hr' && !pre && !cell) {
          blockStart();
          count();
          container().push({ t: 'hr' });
        }
        return;
      }
      if (open.length >= MAX_OPEN) return;
      if (SKIP.has(tag) || HIDDEN.test(style)) {
        skip++;
        const e: Entry = { tag, close: () => void skip-- };
        open.push(e);
        el.onEndTag(() => {
          flush();
          closeTo(e);
        });
        return;
      }
      // The quoted mail: the rest of the mail from here, or a quote the cut decides on once all is read (cutQuote).
      const isCite = cls.includes(' dc-quote ') && !pre;
      if (isCite && el.getAttribute('data-dc-quote') === 'rest' && !inCite) throw new Stop();
      let e: Entry | null = null;
      if (pre) {
        // Inside a code block only its text counts.
      } else if (tag === 'table') {
        const info = tables[tableAt++];
        blockStart();
        if (info?.grid && !grid) {
          const g: Extract<P.MailBlock, { t: 'grid' }> = { t: 'grid', rows: [], ...(info.head ? { head: true as const } : {}) };
          count();
          container().push(g);
          grid = g;
          e = {
            tag,
            table: true,
            close: () => {
              grid = null;
              cell = false;
              closePara();
            },
          };
        } else e = { tag, table: true, close: closePara };
      } else if (tag === 'tr') {
        closeCell();
        if (grid) grid.rows.push([]);
        else closePara();
      } else if (tag === 'td' || tag === 'th') {
        closeCell();
        if (grid) {
          // A cell of a grid: its words are one line of the row.
          const c: P.MailInline[] = [];
          if (!grid.rows.length) grid.rows.push([]);
          grid.rows[grid.rows.length - 1].push(c);
          count();
          const p: Para = { block: { c }, stack: [c] };
          para = p;
          cell = true;
          for (const x of open) if (x.inline) openInline(x, p);
          e = {
            tag,
            cell: true,
            close: () => {
              cell = false;
              closePara();
            },
          };
        } else {
          // A cell of the layout: what is in it follows what was in the one before.
          blockStart();
          const into = container();
          const at = into.length;
          const filled = el.hasAttribute('bgcolor') || BACKGROUND.test(style);
          e = {
            tag,
            cell: true,
            close: () => {
              closePara();
              if (filled) asButton(into.slice(at));
            },
          };
        }
      } else if (cell && (tag === 'p' || tag === 'li' || tag === 'ul' || tag === 'ol' || tag === 'blockquote' || tag === 'pre' || LINES.has(tag) || /^h[1-6]$/.test(tag))) {
        // In a grid's cell everything is a line of it.
        softBreak();
        e = { tag, close: softBreak };
      } else if (tag === 'blockquote' || isCite) {
        if (nest >= MAX_NEST) {
          softBreak();
          e = { tag, close: softBreak };
        } else {
          blockStart();
          const q: P.MailBlock = { t: 'quote', c: [] };
          count();
          container().push(q);
          if (isCite && containers.length === 1) citeOf.add(q);
          const out = enter(q.c);
          nest++;
          if (isCite) inCite++;
          e = {
            tag,
            quote: true,
            close: () => {
              nest--;
              if (isCite) inCite--;
              out();
            },
          };
        }
      } else if (tag === 'ul' || tag === 'ol') {
        if (nest >= MAX_NEST) {
          softBreak();
          e = { tag, close: softBreak };
        } else {
          blockStart();
          const start = tag === 'ol' ? Number(el.getAttribute('start') ?? 1) : 1;
          const list: P.MailBlock = { t: 'list', ordered: tag === 'ol', items: [], ...(tag === 'ol' && Number.isInteger(start) && start !== 1 && start >= 0 && start < 1e6 ? { start } : {}) };
          count();
          container().push(list);
          const out = enter([]);
          nest++;
          e = {
            tag,
            list,
            close: () => {
              nest--;
              out();
            },
          };
        }
      } else if (tag === 'li') {
        // An item of the list it is in; an item left open closes at the next one.
        for (let i = open.length - 1; i >= 0; i--) {
          if (open[i].item) {
            closeTo(open[i]);
            break;
          }
          if (open[i].list || open[i].quote) break;
        }
        const list = [...open].reverse().find((x) => x.list || x.quote)?.list;
        if (!list) {
          softBreak();
          e = { tag, close: softBreak };
        } else {
          const item: P.MailBlock[] = [];
          list.items.push(item);
          count();
          e = { tag, item: true, close: enter(item) };
        }
      } else if (tag === 'pre') {
        blockStart();
        const b = { t: 'pre' as const, text: '' };
        count();
        container().push(b);
        pre = b;
        e = {
          tag,
          close: () => {
            pre = null;
            closePara();
          },
        };
      } else if (/^h[1-6]$/.test(tag)) {
        blockStart();
        startPara({ t: 'h', level: Number(tag[1]) as 1, c: [] });
        e = { tag, para: true, close: closePara };
      } else if (tag === 'p') {
        blockStart();
        e = { tag, para: true, close: closePara };
      } else if (LINES.has(tag)) {
        softBreak();
        e = { tag, close: softBreak };
      } else if (MARKS[tag] && marks < MAX_MARKS) {
        const t = MARKS[tag];
        e = { tag, close: closeInline, inline: { make: () => (count(), { t, c: [] }) } };
      } else if (tag === 'a') {
        const raw = el.getAttribute('href');
        const href = raw ? safeHref(raw) : null;
        const btn = isButton(style);
        if (href && /^(https?|mailto):/i.test(href) && marks < MAX_MARKS) e = { tag, href, close: closeInline, inline: { make: () => (count(), { t: 'a', href, c: [], ...(btn ? { btn: true as const } : {}) }) } };
      }
      if (!e) {
        // Its words only: an end tag still closes nothing of ours.
        return;
      }
      open.push(e);
      if (e.inline) {
        marks++;
        if (para) openInline(e, para);
      }
      const entry = e;
      el.onEndTag(() => {
        flush();
        closeTo(entry);
      });
    },
  });
  // Text at the document's level too (a mail of bare text and <br>s is in no element).
  rw.onDocument({
    text(t) {
      pending += t.text;
      if (t.lastInTextNode) flush();
    },
  });

  try {
    rw.transform(html);
    flush();
  } catch (err) {
    if (err instanceof GiveUp) return { none: err.why };
    if (!(err instanceof Stop)) throw err;
  }
  const blocks = lead(cutQuote(tidy(root)));
  if (!blocks.length) return { none: 'empty' };
  if (size(blocks) > MAX_NODES || JSON.stringify(blocks).length > MAX_BYTES) return { none: 'size' };
  const foot = footAt(blocks);
  return foot === undefined ? { blocks } : { blocks, foot };
}

/** A filled cell that holds one short link and nothing else is a button, as mail draws them. */
function asButton(added: P.MailBlock[]) {
  if (added.length !== 1 || added[0].t !== 'p') return;
  let xs = added[0].c;
  for (;;) {
    const real = xs.filter((x) => !(typeof x === 'string' ? !x.trim() : x.t === 'br'));
    if (real.length !== 1 || typeof real[0] === 'string' || real[0].t === 'br') return;
    const one = real[0];
    if (one.t === 'a') {
      if (plain(one.c).trim().length <= 40) one.btn = true;
      return;
    }
    xs = one.c;
  }
}

// ------------------------------------------------------------------ after the walk

const isBr = (x: P.MailInline | undefined) => typeof x === 'object' && x.t === 'br';

/** Text with words in it, a link or a break among them aside. */
function hasWords(xs: P.MailInline[]): boolean {
  return xs.some((x) => (typeof x === 'string' ? !!x.trim() : x.t !== 'br' && hasWords(x.c)));
}

/** Inline nodes with HTML's whitespace rules applied: no space at a line's ends, none twice, empty marks gone. */
function tidyInline(xs: P.MailInline[]): P.MailInline[] {
  // Flattened into a run of text and markers, so spaces across mark edges are seen.
  const out: P.MailInline[] = [];
  let lastSpace = true;
  const walk = (ys: P.MailInline[], into: P.MailInline[], marks = '') => {
    for (const y of ys) {
      if (typeof y === 'string') {
        let s = y.replace(/ {2,}/g, ' ');
        if (lastSpace) s = s.replace(/^ +/, '');
        if (!s) continue;
        lastSpace = s.endsWith(' ');
        const l = into[into.length - 1];
        if (typeof l === 'string') into[into.length - 1] = l + s;
        else into.push(s);
      } else if (y.t === 'br') {
        // A space before a break is not drawn.
        trimEnd(into);
        into.push(y);
        lastSpace = true;
      } else if (y.t !== 'a' && marks.includes(y.t + ' ')) {
        // Bold in bold is bold.
        walk(y.c, into, marks);
      } else {
        const c: P.MailInline[] = [];
        walk(y.c, c, y.t === 'a' ? marks : marks + y.t + ' ');
        if (c.length) into.push({ ...y, c });
      }
    }
  };
  walk(xs, out);
  while (isBr(out[0])) out.shift();
  trimEnd(out);
  while (isBr(out[out.length - 1])) {
    out.pop();
    trimEnd(out);
  }
  return out;
}
/** The space at the end of a run, in the last text however deep. */
function trimEnd(xs: P.MailInline[]) {
  for (;;) {
    const l = xs[xs.length - 1];
    if (l === undefined) return;
    if (typeof l === 'string') {
      const s = l.replace(/ +$/, '');
      if (s) xs[xs.length - 1] = s;
      else {
        xs.pop();
        continue;
      }
      return;
    }
    if (l.t === 'br') return;
    trimEnd(l.c);
    if (!l.c.length) {
      xs.pop();
      continue;
    }
    return;
  }
}

/** A paragraph split where it has an empty line (two breaks in a row). */
function splitPara(c: P.MailInline[]): P.MailInline[][] {
  const out: P.MailInline[][] = [[]];
  for (let i = 0; i < c.length; i++) {
    if (isBr(c[i]) && isBr(c[i + 1])) {
      while (isBr(c[i + 1])) i++;
      out.push([]);
      continue;
    }
    out[out.length - 1].push(c[i]);
  }
  return out;
}

function tidy(bs: P.MailBlock[]): P.MailBlock[] {
  const out: P.MailBlock[] = [];
  for (const b of bs) {
    if (b.t === 'p') {
      for (const c of splitPara(tidyInline(b.c))) {
        const t = tidyInline(c);
        if (hasWords(t)) out.push({ t: 'p', c: t });
      }
    } else if (b.t === 'h') {
      const c = tidyInline(b.c);
      if (hasWords(c)) out.push({ ...b, c });
    } else if (b.t === 'list') {
      const items = b.items.map(tidy).filter((i) => i.length);
      if (items.length) out.push({ ...b, items });
    } else if (b.t === 'quote') {
      const c = tidy(b.c);
      if (c.length) {
        const q: P.MailBlock = { t: 'quote', c };
        out.push(q);
        if (citeOf.has(b)) citeOf.add(q);
      }
    } else if (b.t === 'pre') {
      const text = b.text.replace(/^\n/, '').replace(/\s+$/, '');
      if (text.trim()) out.push({ t: 'pre', text });
    } else if (b.t === 'grid') out.push(...tidyGrid(b));
    else out.push(b);
  }
  return out;
}
/**
 * A grid as it reads: cells and rows with no words gone, columns empty in every row gone, and a row of one cell (a
 * title across the table, a note under it) a paragraph between the rows around it.
 */
function tidyGrid(g: Extract<P.MailBlock, { t: 'grid' }>): P.MailBlock[] {
  const rows = g.rows.map((r) => r.map(tidyInline));
  const width = Math.max(0, ...rows.map((r) => r.length));
  const used = Array.from({ length: width }, (_, i) => rows.some((r) => r[i] && hasWords(r[i])));
  const out: P.MailBlock[] = [];
  let run: P.MailInline[][][] = [];
  let first = true;
  const flush = () => {
    if (run.length) out.push({ t: 'grid', rows: run, ...(g.head && first ? { head: true as const } : {}) });
    if (run.length) first = false;
    run = [];
  };
  for (const r of rows) {
    const cells = r.filter((_, i) => used[i]);
    const full = cells.filter(hasWords);
    if (!full.length) continue;
    if (full.length === 1 && !(g.head && first && !run.length)) {
      flush();
      out.push(...tidy([{ t: 'p', c: full[0] }]));
      first = false;
    } else run.push(cells);
  }
  flush();
  return out;
}

/** A block's words as text. */
function blockText(b: P.MailBlock): string {
  if (b.t === 'p' || b.t === 'h') return plain(b.c);
  if (b.t === 'pre') return b.text;
  if (b.t === 'quote') return b.c.map(blockText).join('\n');
  if (b.t === 'list') return b.items.map((i) => i.map(blockText).join('\n')).join('\n');
  if (b.t === 'grid') return b.rows.map((r) => r.map(plain).join(' ')).join('\n');
  return '';
}

const VIEW_ONLINE = /\b(view|read|open)\b.{0,40}\b(browser|online|web ?page|web version)\b|trouble (viewing|reading|seeing)|(email|message) not display|web version/i;
/** A mail's first lines that only say where else to read it ("View in your browser") are not its words. */
function lead(bs: P.MailBlock[]): P.MailBlock[] {
  let at = 0;
  while (at < 2 && at < bs.length - 1 && bs[at].t === 'p' && blockText(bs[at]).length <= 120 && VIEW_ONLINE.test(blockText(bs[at]))) at++;
  return at ? bs.slice(at) : bs;
}

const FOOT =
  /\bunsubscribe\b|\bopt[ -]?out\b|\b(manage|update|change|edit)\b.{0,30}\b(preferences|subscriptions?|notification settings|email settings)\b|\b(email|notification|communication) (preferences|settings)\b|\bview (this|it|the)?.{0,20}\b(in|on) (your |a |the )?(web )?browser\b|\byou(?:['’]| a)re (receiving|getting) this\b|\byou (are )?(received?|get|got) this (e-?mail|message|newsletter)\b|\bthis (e-?mail|message) was (sent|intended)\b|\bsent to you because\b|©|\(c\) ?(19|20)\d\d|\bcopyright\b.{0,12}(19|20)\d\d|\ball rights reserved\b|\bprivacy (policy|notice|statement)\b|\bterms (of (service|use)|(and|&) conditions)\b|\bno longer (wish|want) to receive\b|\b(do not|don['’]t|please do not) reply\b|\bautomated (message|e-?mail|notification)\b|\badd us to your address book\b/i;

/**
 * Where the mail's own footer starts: the earliest block, reading up from the end, that says what a footer says, with
 * only short lines and rules between it and the end (an address, the links to its pages). Never the whole mail, and
 * never a long paragraph that only mentions such a thing.
 */
function footAt(bs: P.MailBlock[]): number | undefined {
  let at: number | undefined;
  let slack = 0;
  for (let i = bs.length - 1; i >= 1; i--) {
    const b = bs[i];
    const text = blockText(b);
    if (b.t !== 'h' && text.length <= 900 && FOOT.test(text)) {
      at = i;
      slack = 0;
      continue;
    }
    if (b.t === 'hr' || b.t === 'img' || (b.t !== 'h' && text.length <= 160)) {
      if (++slack > 3) break;
      continue;
    }
    break;
  }
  // Only under words of the mail's own: a mail that is all footer is shown.
  if (at === undefined) return undefined;
  // The rule that sets it off goes with it.
  while (at > 1 && bs[at - 1].t === 'hr') at--;
  const above = bs.slice(0, at);
  return above.some((b) => b.t === 'img' || b.t === 'grid') || above.reduce((n, b) => n + blockText(b).trim().length, 0) >= 40 ? at : undefined;
}

/** The top-level quotes the sanitiser marked, carried through tidy. */
const citeOf = new WeakSet<object>();

/** The words above the quote: the marked quotes at the end go, with an "On … wrote:" line right above them. */
function cutQuote(bs: P.MailBlock[]): P.MailBlock[] {
  let end = bs.length;
  let cut = false;
  while (end > 0 && citeOf.has(bs[end - 1])) {
    end--;
    cut = true;
  }
  const out = bs.slice(0, end);
  if (!cut) return out;
  const last = out[out.length - 1];
  if (last?.t === 'p') {
    const lines = splitLines(last.c);
    const line = plain(lines[lines.length - 1]);
    // quoteStart reads it as an attribution when it stands right above a quoted line.
    if (quoteStart(`x\n${line}\n> q`) === 2) {
      const keep = lines.slice(0, -1);
      if (keep.length) out[out.length - 1] = { t: 'p', c: keep.flatMap((l, i) => (i ? [{ t: 'br' as const }, ...l] : l)) };
      else out.pop();
    }
  }
  return out;
}

/** A paragraph's lines. */
function splitLines(c: P.MailInline[]): P.MailInline[][] {
  const out: P.MailInline[][] = [[]];
  for (const x of c) {
    if (isBr(x)) out.push([]);
    else out[out.length - 1].push(x);
  }
  return out;
}

/** Inline nodes as plain text. */
function plain(xs: P.MailInline[]): string {
  return xs.map((x) => (typeof x === 'string' ? x : x.t === 'br' ? '\n' : plain(x.c))).join('');
}

function size(bs: P.MailBlock[]): number {
  const inl = (xs: P.MailInline[]): number => xs.reduce((n, x) => n + 1 + (typeof x === 'object' && 'c' in x ? inl(x.c) : 0), 0);
  return bs.reduce((n, b) => n + 1 + (b.t === 'p' || b.t === 'h' ? inl(b.c) : b.t === 'quote' ? size(b.c) : b.t === 'list' ? b.items.reduce((m, i) => m + 1 + size(i), 0) : b.t === 'grid' ? b.rows.reduce((m, r) => m + 1 + r.reduce((k, c) => k + 1 + inl(c), 0), 0) : 0), 0);
}

/** The tree says more than the text would: a heading, list, quote, code, rule, a mark, or a link with words of its own. */
export function carriesMore(bs: P.MailBlock[]): boolean {
  const inl = (xs: P.MailInline[]): boolean => xs.some((x) => typeof x === 'object' && x.t !== 'br' && (x.t !== 'a' || !linkIsAddress(x.href, plain(x.c)) || inl(x.c)));
  return bs.some((b) => (b.t === 'p' ? inl(b.c) : true));
}
