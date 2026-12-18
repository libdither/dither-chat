import { searchValue } from '@dither-chat/protocol';

/** Keep the selected person's id in the route and the readable operator in the editable input.
 * An edit outside the operator preserves it. Editing its name turns it back into free text. */
export function personInput(query: string, name: (id: string) => string | undefined) {
  const parts: { at: number; shown: string; raw: string }[] = [];
  let delta = 0;
  const text = query.replace(/(^|\s)((?:from|mentions):)(per_[\w-]+)(?=\s|$)/gi, (raw, space, op, id, at) => {
    const label = name(id) ?? 'Unknown person';
    const shown = op + searchValue(label.replaceAll('"', '”'));
    parts.push({ at: at + space.length + delta, shown, raw: op + id });
    delta += shown.length - op.length - id.length;
    return space + shown;
  });
  const edit = (next: string) => {
    if (!parts.length) return next;
    let prefix = 0;
    while (prefix < text.length && text[prefix] === next[prefix]) prefix++;
    let suffix = 0;
    while (suffix < Math.min(text.length, next.length) - prefix && text.at(-suffix - 1) === next.at(-suffix - 1)) suffix++;
    let result = next;
    for (let i = parts.length - 1; i >= 0; i--) {
      const { at, shown, raw } = parts[i];
      const pos = at + shown.length <= prefix ? at : at >= text.length - suffix ? at + next.length - text.length : -1;
      if (pos < 0 || (pos && !/\s/.test(next[pos - 1])) || !/\s|^$/.test(next[pos + shown.length] ?? '')) continue;
      result = result.slice(0, pos) + raw + result.slice(pos + shown.length);
    }
    return result;
  };
  // Enter on an already selected name must submit its id, even if another person has the same name.
  const selected = (caret: number) => parts.some(({ at, shown }) => caret > at && caret <= at + shown.length);
  return { text, edit, selected };
}
