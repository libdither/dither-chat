/**
 * Blind in-chat EVOI hindsight question strip shown directly above the composer (Phase 3).
 *
 * Strictly blind: the model's predicted multiplier is never fetched or rendered before the user clicks.
 * Only fetches when `db.attention` says one of `convIds` has an active pending question (zero requests
 * on ordinary chats). Answering reveals the before -> after multiplier update briefly and fades out.
 */
import { useEffect, useState } from 'preact/hooks';
import type * as P from '@dither-chat/protocol';
import { formatEstTime } from '@dither-chat/protocol';
import { dismissQuestion, questionOf } from '../replymarks.ts';
import { api, applyEvents, db, rev } from '../state.ts';

const SESSION_CHOICES: readonly { id: P.HindsightRating; label: string }[] = [
  { id: 'more', label: 'Way more' },
  { id: 'worth', label: 'Worth it' },
  { id: 'less', label: 'Less' },
  { id: 'waste', label: 'Waste' },
];

const DELAY_CHOICES: readonly { id: P.HindsightRating; label: string }[] = [
  { id: 'interrupt', label: 'Interrupt me' },
  { id: 'fine_later', label: 'Fine later' },
];

export function HindsightBar({ convIds }: { convIds: readonly string[] }) {
  rev.value;
  const qMeta = questionOf(convIds);
  const qId = qMeta?.id ?? null;
  const qConv = qId ? convIds.find((id) => db.attention.get(id)?.question?.id === qId) ?? null : null;
  const [question, setQuestion] = useState<P.HindsightQuestion | null>(null);
  const [saved, setSaved] = useState<P.HindsightAnswerResult | null>(null);
  const [busy, setBusy] = useState(false);

  const convKey = convIds.join(',');
  useEffect(() => {
    setSaved(null);
  }, [convKey]);

  useEffect(() => {
    if (!qId || !qConv) {
      setQuestion(null);
      return;
    }
    let live = true;
    api<{ questions: P.HindsightQuestion[] }>(`/api/attention/questions?conversation=${encodeURIComponent(qConv)}`)
      .then((r) => {
        if (!live) return;
        setQuestion(r.questions.find((x) => x.id === qId) ?? r.questions[0] ?? null);
      })
      .catch(() => {
        if (live) setQuestion(null);
      });
    return () => {
      live = false;
    };
  }, [qId, qConv]);

  if (saved) {
    return (
      <div class="hindsight-bar saved" role="status" data-hindsight-saved>
        <span>
          Saved · time value here updated <b>{saved.beforeMult.toFixed(1)}×</b> → <b>{saved.afterMult.toFixed(1)}×</b>
        </span>
        <button type="button" class="icon-btn small" aria-label="Close" onClick={() => setSaved(null)}>
          ×
        </button>
      </div>
    );
  }

  if (!question) return null;

  const answer = async (rating: P.HindsightRating) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api<P.HindsightAnswerResult>(`/api/attention/questions/${encodeURIComponent(question.id)}`, {
        method: 'POST',
        body: { rating },
      });
      const cur = db.attention.get(question.conversationId);
      if (cur?.question?.id === question.id) {
        const { question: _, ...rest } = cur;
        applyEvents([{ t: 'attention', items: [rest], removed: [] }]);
      }
      setQuestion(null);
      setSaved(res);
    } catch {
      // Leave card intact on network error.
    } finally {
      setBusy(false);
    }
  };

  const dismiss = () => {
    setQuestion(null);
    void dismissQuestion(question.id, convIds);
  };

  const choices = question.kind === 'delay' ? DELAY_CHOICES : SESSION_CHOICES;
  const spent = formatEstTime(question.actualMin).replace(/^~/, '');
  const prompt =
    question.kind === 'delay' && question.delayMin
      ? `You saw this ${formatEstTime(question.delayMin).replace(/^~/, '')} late — should it have sounded?`
      : `You spent ${spent} here — worth ${spent}?`;

  return (
    <div class="hindsight-bar" role="region" aria-label="Quick attention check" data-hindsight-card={question.id}>
      <div class="hindsight-top">
        <div class="hindsight-text">
          <span class="hindsight-q">{prompt}</span>
          <span class="hindsight-sub">
            Cuts uncertainty here by ~{question.dropPct}% · est. ~{Math.round(question.evoiMin)}m saved over 30d
          </span>
        </div>
        <button type="button" class="icon-btn small hindsight-x" aria-label="Dismiss question" title="Dismiss (asks less often)" data-track="hindsight dismiss" onClick={dismiss}>
          ×
        </button>
      </div>
      <div class="hindsight-actions">
        {choices.map((c) => (
          <button key={c.id} type="button" class="chip-btn" disabled={busy} data-hindsight-choice={c.id} data-track={`hindsight ${c.id}`} onClick={() => void answer(c.id)}>
            {c.label}
          </button>
        ))}
      </div>
    </div>
  );
}
