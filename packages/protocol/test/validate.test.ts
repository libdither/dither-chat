import { describe, expect, test } from 'bun:test';
import { asHubId, asNativeId, isHubId, isNativeId } from '../src/brands.ts';
import {
  isKnownAdapterEventType,
  validateAdapterEvent,
  validateHubCommand,
  validateManagerAccount,
  validateManagerEvent,
} from '../src/validate.ts';

describe('branded ID helpers', () => {
  test('identify hub ids vs native ids cleanly', () => {
    const h = asHubId('cnv_AbCdEf0123456789');
    const n = asNativeId('123456789012345678');
    expect(isHubId(h)).toBe(true);
    expect(isNativeId(h)).toBe(false);
    expect(isNativeId(n)).toBe(true);
    expect(isHubId(n)).toBe(false);
    expect(isHubId('!room:example.org')).toBe(false);
    expect(isNativeId('!room:example.org')).toBe(true);
    expect(isNativeId('')).toBe(false);
    expect(isHubId(null)).toBe(false);
  });
});

describe('validateAdapterEvent', () => {
  test('accepts well-formed adapter events including gap with dropped count', () => {
    expect(validateAdapterEvent({ t: 'hello', network: 'matrix', version: '0.1.0', capabilities: ['send'] }).ok).toBe(true);
    expect(validateAdapterEvent({ t: 'status', status: 'online' }).ok).toBe(true);
    expect(validateAdapterEvent({ t: 'gap', from: 1_700_000_000_000, to: 1_700_000_001_000, dropped: 4 }).ok).toBe(true);
    expect(validateAdapterEvent({ t: 'gap', dropped: 12 }).ok).toBe(true);
    expect(
      validateAdapterEvent({
        t: 'message',
        message: { nativeId: 'm1', conversation: 'c1', author: 'u1', ts: 1_700_000_000_000, body: 'hello' },
        live: true,
      }).ok,
    ).toBe(true);
    expect(validateAdapterEvent({ t: 'reply', id: 'r1', ok: true, result: {} }).ok).toBe(true);
    expect(validateAdapterEvent({ t: 'reply', id: 'r2', ok: false, error: 'boom' }).ok).toBe(true);
    expect(isKnownAdapterEventType('gap')).toBe(true);
    expect(isKnownAdapterEventType('mail.sync')).toBe(false);
  });

  test('rejects malformed or unknown adapter events', () => {
    expect(validateAdapterEvent(null).ok).toBe(false);
    expect(validateAdapterEvent('hello').ok).toBe(false);
    expect(validateAdapterEvent([]).ok).toBe(false);
    expect(validateAdapterEvent({}).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'not_a_real_event' }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'hello', network: '', capabilities: [] }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'hello', network: 'discord', capabilities: 'send' }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'gap', from: Number.NaN }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'gap', dropped: -1 }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'message', message: { nativeId: 'm1', conversation: 'c1' } }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'reply', id: 'r1', ok: false }).ok).toBe(false);
    expect(validateAdapterEvent({ t: 'log', level: 'fatal', msg: 'x' }).ok).toBe(false);
  });
});

describe('validateHubCommand', () => {
  test('accepts valid commands and shutdown', () => {
    expect(validateHubCommand({ t: 'shutdown' }).ok).toBe(true);
    expect(validateHubCommand({ t: 'send', id: 'c1', conversation: 'chan1', body: 'hi' }).ok).toBe(true);
    expect(validateHubCommand({ t: 'history', id: 'c2', conversation: 'chan1', limit: 50 }).ok).toBe(true);
    expect(validateHubCommand({ t: 'moderate', id: 'c3', target: { kind: 'conversation', nativeId: 'g1' }, action: { op: 'ban', who: 'u1' } }).ok).toBe(true);
  });

  test('rejects missing id, invalid payload, or unknown command', () => {
    expect(validateHubCommand(null).ok).toBe(false);
    expect(validateHubCommand({ t: 'send', conversation: 'chan1', body: 'hi' }).ok).toBe(false);
    expect(validateHubCommand({ t: 'send', id: 'c1', body: 'hi' }).ok).toBe(false);
    expect(validateHubCommand({ t: 'history', id: 'c2', conversation: 'chan1', limit: 0 }).ok).toBe(false);
    expect(validateHubCommand({ t: 'bogus', id: 'c3' }).ok).toBe(false);
  });
});

describe('manager frame validators', () => {
  test('validateManagerEvent accepts non-empty event envelopes and rejects garbage', () => {
    expect(validateManagerEvent({ t: 'mail.message', id: '1' }).ok).toBe(true);
    expect(validateManagerEvent({ t: 'approvals.answer', id: 'a1' }).ok).toBe(true);
    expect(validateManagerEvent({ t: '' }).ok).toBe(false);
    expect(validateManagerEvent(42).ok).toBe(false);
  });

  test('validateManagerAccount checks required fields and grant levels', () => {
    const valid = {
      id: 'acc_1',
      kind: 'discord',
      label: 'Demo',
      interfaces: ['chat'],
      running: true,
      online: true,
      enabled: true,
      grants: { chat: 'manage' },
      dryRun: false,
    };
    expect(validateManagerAccount(valid).ok).toBe(true);
    expect(validateManagerAccount({ ...valid, id: '' }).ok).toBe(false);
    expect(validateManagerAccount({ ...valid, grants: { chat: 'root' } }).ok).toBe(false);
    expect(validateManagerAccount({ ...valid, interfaces: 'chat' }).ok).toBe(false);
    expect(validateManagerAccount(null).ok).toBe(false);
  });
});
