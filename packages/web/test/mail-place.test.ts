import { describe, expect, test } from 'bun:test';
import { composePlace, type MailSlot } from '../src/mail/place.ts';

/** A person's chat on screen that shows two of their threads. */
const slot: MailSlot = { place: 'email:acc_demo:sam@rivera.example', has: (t) => t === 'mth_dinner' || t === 'mth_trip' };

describe('where the mail composer opens on a computer', () => {
  test('an answer on a thread the chat on screen shows opens in that chat', () => {
    expect(composePlace({ kind: 'reply', threadId: 'mth_dinner' }, slot)).toBe(slot.place);
    expect(composePlace({ kind: 'replyAll', threadId: 'mth_trip' }, slot)).toBe(slot.place);
  });
  test('an answer on another thread, or with no mail chat on screen, floats', () => {
    expect(composePlace({ kind: 'reply', threadId: 'mth_lease' }, slot)).toBeUndefined();
    expect(composePlace({ kind: 'reply', threadId: 'mth_dinner' }, null)).toBeUndefined();
    expect(composePlace({ kind: 'reply' }, slot)).toBeUndefined();
  });
  test('a forward and a new email float, even on a thread the chat shows', () => {
    expect(composePlace({ kind: 'forward', threadId: 'mth_dinner' }, slot)).toBeUndefined();
    expect(composePlace({ kind: 'new' }, slot)).toBeUndefined();
  });
  test('asked for a place, it opens there: the box of a chat with a new subject, a draft from its pill', () => {
    expect(composePlace({ kind: 'new', inPlace: slot.place }, null)).toBe(slot.place);
    expect(composePlace({ kind: 'forward', threadId: 'mth_dinner', inPlace: slot.place }, slot)).toBe(slot.place);
  });
  test('popped out, it floats whatever chat is open', () => {
    expect(composePlace({ kind: 'reply', threadId: 'mth_dinner', inPlace: slot.place }, slot, true)).toBeUndefined();
  });
});
