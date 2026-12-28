/**
 * Phase 2 tests: physical value-of-attention scoring (value.ts) and unified content judge (mail/sort.ts)
 * across personal mail, group reply-alls, automated invitations, newsletters, sign-in codes, and notices.
 */
import { describe, expect, test } from 'bun:test';
import type { Facts } from '../src/learn.ts';
import { emptyModel, wordDelta } from '../src/learn.ts';
import { decideNotice } from '../src/notices/triage.ts';
import type { Participation } from '../src/loudness.ts';
import { judgeMailContent, keywordSortJudge, sortBucket, sortText, SORT_INSTRUCT, SORT_QUESTIONS } from '../src/mail/sort.ts';
import { mailWaitVector, noticeWaitVector, scoreValue } from '../src/value.ts';

const AWAY = { desk: false, inChat: false, hour: 14, weekend: false, sinceSoundMs: null };
const DESK = { desk: true, inChat: false, hour: 14, weekend: false, sinceSoundMs: null };

const mailFacts = (overrides: Partial<Facts> = {}): Facts => ({
  conversation: 'mth_1',
  spaces: ['acc_mail1'],
  shape: 'mail',
  network: 'email',
  author: 'idn_stranger',
  bot: false,
  urgent: false,
  media: false,
  base: 'digest',
  known: false,
  ...overrides,
});

const mailPart = (overrides: Partial<Participation> = {}): Participation => ({
  intimacy: 0.25,
  recent: 0,
  habit: 0,
  ...overrides,
});

describe('Phase 2: unified physical value scoring for mail and notices', () => {
  test('group reply-all with thread-level known people and content lift clears inbox even from an unknown replier', () => {
    const res = scoreValue({
      facts: mailFacts({ known: false, everyone: true, chatBond: 0.65 }),
      part: mailPart({ intimacy: 0.14 }),
      wait: mailWaitVector({ mailKind: 'group', stopNow: 0.02, actionOrInvite: 0.05 }),
      readMin: 0.8,
      replyMin: 2.5,
      pReply: 0.08,
      priceCtx: AWAY,
      mailKind: 'group',
      contentLift: 0.35,
    });
    expect(res.band).toBe('inbox');
    expect(res.endorsedMin).toBeGreaterThan(0.24);
  });

  test('automated org invitation lifts into show/inbox while low-open promo stays unread', () => {
    const invite = scoreValue({
      facts: mailFacts({ bot: true, mention: true }),
      part: mailPart(),
      wait: mailWaitVector({ mailKind: 'automated', stopNow: 0.05, actionOrInvite: 0.95 }),
      readMin: 0.4,
      replyMin: 1.2,
      pReply: 0.6,
      priceCtx: AWAY,
      mailKind: 'automated',
      contentLift: 0.95,
      senderOpenRate: 0.08,
    });
    expect(['show', 'inbox']).toContain(invite.band);

    const promo = scoreValue({
      facts: mailFacts({ bot: true }),
      part: mailPart(),
      wait: mailWaitVector({ mailKind: 'newsletter', stopNow: 0.01, actionOrInvite: 0.01 }),
      readMin: 0.3,
      replyMin: 0.3,
      pReply: 0,
      priceCtx: AWAY,
      mailKind: 'newsletter',
      contentLift: 0.01,
      senderOpenRate: 0.02,
    });
    expect(promo.band).toBe('unread');
  });

  test('regularly-read newsletter lands in inbox and never sounds or clutters the shade', () => {
    const newsletter = scoreValue({
      facts: mailFacts({ bot: true }),
      part: mailPart({ read: 0.5 }),
      wait: mailWaitVector({ mailKind: 'newsletter', stopNow: 0.01, actionOrInvite: 0.02 }),
      readMin: 2.5,
      replyMin: 2.5,
      pReply: 0,
      priceCtx: AWAY,
      mailKind: 'newsletter',
      contentLift: 0.6,
      senderOpenRate: 0.48,
    });
    expect(newsletter.band).toBe('inbox');
    expect(newsletter.spoilageShowMin).toBeLessThan(0.18);
  });

  test('sign-in code alerts via spoilage physics unless spoofed', () => {
    const code = scoreValue({
      facts: mailFacts({ bot: true, mention: true }),
      part: mailPart(),
      wait: mailWaitVector({ code: true, spoofed: false, mailKind: 'automated' }),
      readMin: 0.2,
      replyMin: 0.5,
      pReply: 0.9,
      priceCtx: AWAY,
      mailKind: 'automated',
      contentLift: 0.9,
    });
    expect(code.band).toBe('sound');

    const spoofedCode = scoreValue({
      facts: mailFacts({ bot: true, mention: true }),
      part: mailPart(),
      wait: mailWaitVector({ code: true, spoofed: true, mailKind: 'automated' }),
      readMin: 0.2,
      replyMin: 0.5,
      pReply: 0.1,
      priceCtx: AWAY,
      mailKind: 'automated',
      contentLift: 0.2,
      spoofed: true,
    });
    expect(spoofedCode.band).not.toBe('sound');
  });

  test('notices map high/normal/low urgency smoothly through physical spoilage and cost', () => {
    const noticeFacts = (overrides: Partial<Facts> = {}): Facts => ({
      conversation: 'ntg_1',
      spaces: ['acc_gh'],
      shape: 'notice',
      network: 'notice:github',
      author: 'alice',
      bot: false,
      urgent: false,
      media: false,
      base: 'digest',
      ...overrides,
    });

    const high = scoreValue({
      facts: noticeFacts({ mention: true }),
      part: mailPart(),
      wait: noticeWaitVector('high'),
      readMin: 0.3,
      replyMin: 1.0,
      pReply: 0.7,
      priceCtx: AWAY,
      noticeUrgency: 'high',
    });
    expect(high.band).toBe('sound');

    const normalMentionDesk = scoreValue({
      facts: noticeFacts({ mention: true }),
      part: mailPart(),
      wait: noticeWaitVector('normal', 0.04),
      readMin: 0.35,
      replyMin: 1.2,
      pReply: 0.4,
      priceCtx: DESK,
      noticeUrgency: 'normal',
    });
    expect(['show', 'inbox']).toContain(normalMentionDesk.band);

    const low = scoreValue({
      facts: noticeFacts(),
      part: mailPart(),
      wait: noticeWaitVector('low'),
      readMin: 0.2,
      replyMin: 0.4,
      pReply: 0.02,
      priceCtx: AWAY,
      noticeUrgency: 'low',
    });
    expect(low.band).toBe('unread');
  });

  test('the demo judge keeps generic code hints in the subject and distinguishes coupon and account expiry', async () => {
    const texts = [
      sortText({ subject: '482913 is your PIN', preview: 'Enter it in the app.' }),
      sortText({ subject: 'Your Acme code', preview: 'Share a referral code for $10.' }),
      sortText({ subject: 'Winter sale', preview: 'Sign in to apply your discount code.' }),
      sortText({ subject: 'What is new', preview: 'Code examples inside.' }),
      sortText({ subject: 'Account access', preview: 'Your verification code is 482913.' }),
      sortText({ subject: 'Your promo codes expire tonight', preview: 'Enter them at checkout to claim this special price.' }),
      sortText({ subject: 'Your card expires next week' }),
      sortText({ subject: 'Turn off renewal before your plan expires' }),
    ];
    const answer = async (key: string) => {
      const q = SORT_QUESTIONS.find((q) => q.key === key)!;
      return (await keywordSortJudge(q.question, texts, SORT_INSTRUCT)).map((p) => p! > 0.5);
    };
    expect(await answer('code')).toEqual([true, true, false, false, true, false, false, false]);
    expect((await answer('act')).slice(5)).toEqual([false, true, true]);
    expect((await answer('promo'))[5]).toBe(true);
    const content = await judgeMailContent(keywordSortJudge, [texts[5]]);
    expect(content[0]!.interesting).toBeLessThan(0.2);
  });

  test('unified content judge and bulk sorter classify org invitations as act/personal', async () => {
    const inviteText = 'From: GitHub\nSubject: [GitHub] @alice has invited you to join the @acme-lang organization\nClick to accept.';
    const promoText = 'From: Store\nSubject: 50% off sale!\nShop now to unsubscribe.';
    const scores = await judgeMailContent(keywordSortJudge, [inviteText, promoText]);
    expect(scores[0]!.actionOrInvite).toBeGreaterThan(0.5);
    expect(scores[1]!.actionOrInvite).toBeLessThan(0.2);
    expect(scores[0]!.interesting).toBeGreaterThan(scores[1]!.interesting);

    const ans = await Promise.all(SORT_QUESTIONS.map((q) => keywordSortJudge(q.question, [inviteText], SORT_INSTRUCT)));
    const vec = ans.map((a) => a[0] as number);
    expect(sortBucket({ code: false, answers: vec, pRead: 0.05 })).toBe('act');
  });

  test('wordDelta preserves positive and negative learned word weights without double-counting entity weights under Hindsight', () => {
    const m = emptyModel();
    m.w.important['w:deploy'] = 1.6;
    m.w.important['w:newsletter'] = -1.4;
    m.w.important['conv:ntg_1'] = 2.0;
    m.w.important['author:alice'] = 2.0;
    expect(wordDelta(m, 'important', ['deploy'])).toBeCloseTo(1.6, 6);
    expect(wordDelta(m, 'important', ['newsletter'])).toBeCloseTo(-1.4, 6);

    const base = {
      id: 'ntc_1',
      account: 'acc_gh',
      group: 'ntg_1',
      source: 'github',
      title: 'deploy status',
      body: null,
      url: null,
      reason: 'subscribed',
      context: 'org/repo',
      subject: null,
      actors: [{ name: 'alice', url: null }],
      urgency: 'normal' as const,
      at: 1_760_000_000_000,
      unread: true,
    };
    const common = { thresholds: { alert: 0.5, important: 0.6 }, now: 1_760_000_001_000, explicitLogMult: 0.1 };
    const neutral = decideNotice(base, { ...common, model: emptyModel() }).loud!.shadowVal!.multiplier;
    const entityOnly = emptyModel();
    entityOnly.w.important['conv:ntg_1'] = 2.0;
    entityOnly.w.important['author:alice'] = 2.0;
    // With explicitLogMult from Hindsight, entity-only weights in learn.ts must NOT double-count.
    expect(decideNotice(base, { ...common, model: entityOnly }).loud!.shadowVal!.multiplier).toBe(neutral);
    // Even when Hindsight has n = 0 evidence yet (useHindsight: true, explicitLogMult: undefined), entity weights stay ignored.
    const noPost = { thresholds: { alert: 0.5, important: 0.6 }, now: 1_760_000_001_000, useHindsight: true };
    const noPostNeutral = decideNotice(base, { ...noPost, model: emptyModel() }).loud!.shadowVal!.multiplier;
    expect(decideNotice(base, { ...noPost, model: entityOnly }).loud!.shadowVal!.multiplier).toBe(noPostNeutral);
    // Positive learned word weight ('deploy') MUST still lift multiplier even when explicitLogMult is present.
    const lifted = decideNotice(base, { ...common, model: m, namer: { conversation: () => 'org/repo', space: () => 'acc', person: () => 'Alice', network: () => 'GitHub' } });
    expect(lifted.loud!.shadowVal!.multiplier).toBeGreaterThan(neutral);
    // And when a word weight flips the band, Why reasons cite the word ('deploy') and NEVER the ignored entity weights
    // (even though conv/author weights have larger magnitude and would otherwise take the top-2 slots).
    const damped = emptyModel();
    damped.w.important['w:deploy'] = -2.0;
    damped.w.important['conv:ntg_1'] = -4.0;
    damped.w.important['author:alice'] = -4.0;
    const flipped = decideNotice(base, { thresholds: { alert: 0.5, important: 0.6 }, now: 1_760_000_001_000, useHindsight: true, model: damped, namer: { conversation: () => 'org/repo', space: () => 'acc', person: () => 'Alice', network: () => 'GitHub' } });
    expect(flipped.decidedBy).toBe('learned');
    expect(flipped.reasons.some((r) => r.includes('Less likely to matter') && r.includes('deploy'))).toBe(true);
    expect(flipped.reasons.some((r) => r.includes('org/repo') || r.includes('Alice'))).toBe(false);
    // Negative learned word weight ('newsletter') MUST still damp multiplier.
    expect(decideNotice({ ...base, title: 'newsletter digest' }, { ...common, model: m }).loud!.shadowVal!.multiplier).toBeLessThan(neutral);
  });
});
