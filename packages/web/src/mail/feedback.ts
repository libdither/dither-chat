import type * as P from '@dither-chat/protocol';

/** Mail pages overlapping a vote can return older marks, even after the vote has been saved. */
type Choice = { saved: P.TriageMarks; shown: P.TriageMarks };
const pending = new Map<string, Choice>();
const pages = new Set<Map<string, Choice>>();

/** Votes for one message finish in click order. Only the last can roll back what is shown. */
export function chooseMailMark(id: string, before: P.TriageMarks, next: P.TriageMarks) {
  const choice = pending.get(id) ?? { saved: before, shown: next };
  choice.shown = next;
  pending.set(id, choice);
  for (const page of pages) page.set(id, choice);
  return (saved: boolean) => {
    if (saved) choice.saved = next;
    if (choice.shown !== next) return;
    pending.delete(id);
    if (!saved) {
      choice.shown = choice.saved;
      return choice.saved;
    }
  };
}

/** Keep the page's read flags and other changes. Only a choice made during this request takes precedence. */
export async function withMailMarks<T extends P.MessagePage>(request: Promise<T>): Promise<T> {
  const choices = new Map(pending);
  pages.add(choices);
  try {
    const page = await request;
    if (choices.size) {
      for (const m of page.messages) {
        const choice = choices.get(m.id);
        if (choice && m.triage) m.triage.marks = choice.shown;
      }
    }
    return page;
  } finally {
    pages.delete(choices);
  }
}
