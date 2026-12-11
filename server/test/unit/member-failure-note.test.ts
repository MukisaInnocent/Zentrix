import { describe, expect, it } from 'vitest';
import { memberFailureNote } from '../../src/modules/payments/provider.js';
import { memberReviewNote } from '../../src/modules/payments/deposits.js';
import type { ProviderOutcome } from '../../src/providers/livepay.js';

// Owner, 2026-12-10: members read a plain sentence, never the provider's codes ("LivePay refused the request: HTTP 403").
const base = { provider: 'livepay' as const, reference: 'DP-AB12CD34', at: '2026-12-10T18:00:00Z' };

describe('the failure note members read', () => {
  it('a refused prompt says to try again later, without the HTTP code', () => {
    const note = memberFailureNote({ ...base, op: 'collect', accepted: 'no', httpStatus: 403 }, 'collect');
    expect(note).toBe('The mobile money service was busy at that moment.');
    expect(note).not.toMatch(/403|LivePay|HTTP/);
  });

  it('translates the network\'s codes', () => {
    const failed = (message: string): ProviderOutcome => ({ ...base, op: 'status', status: 'failed', message });
    expect(memberFailureNote(failed('LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED'), 'collect'))
      .toBe('There was not enough money on the paying number, or its limit was reached.');
    expect(memberFailureNote(failed('Transaction cancelled by user'), 'collect')).toBe('The payment was cancelled or not approved in time.');
    expect(memberFailureNote(failed('ERR_X_123'), 'collect')).toBe('The mobile money network did not complete it.');
    expect(memberFailureNote({ ...base, op: 'status', status: 'missing' }, 'collect')).toBe('The payment was not approved on the phone.');
  });
});

// Owner, 2026-12-11: payments that failed earlier kept the provider's words; members read a plain sentence for those too.
describe('older failure notes shown to members', () => {
  it('turns provider wording into plain words and leaves staff notes alone', () => {
    expect(memberReviewNote('LivePay refused the request: HTTP 403')).toBe('The mobile money service was busy at that moment.');
    expect(memberReviewNote('LivePay reported the payment as failed: LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED'))
      .toBe('There was not enough money on the paying number, or its limit was reached.');
    expect(memberReviewNote('ObPay: transaction cancelled')).toBe('The payment was cancelled or not approved in time.');
    expect(memberReviewNote('We could not find this transaction ID on our statement.')).toBe('We could not find this transaction ID on our statement.');
    expect(memberReviewNote(null)).toBeNull();
  });
});
