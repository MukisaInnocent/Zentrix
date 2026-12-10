import { describe, expect, it } from 'vitest';
import { memberFailureNote } from '../../src/modules/payments/provider.js';
import type { ProviderOutcome } from '../../src/providers/livepay.js';

// Owner, 2026-12-10: members read a plain sentence, never the provider's codes ("LivePay refused the request: HTTP 403").
const base = { provider: 'livepay' as const, reference: 'DP-AB12CD34', at: '2026-12-10T18:00:00Z' };

describe('the failure note members read', () => {
  it('a refused prompt says to try again later, without the HTTP code', () => {
    const note = memberFailureNote({ ...base, op: 'collect', accepted: 'no', httpStatus: 403 }, 'collect');
    expect(note).toBe('The mobile money service could not send the payment prompt right now. Please try again in a few minutes, or use another payment method.');
    expect(note).not.toMatch(/403|LivePay|HTTP/);
  });

  it('translates the network\'s codes', () => {
    const failed = (message: string): ProviderOutcome => ({ ...base, op: 'status', status: 'failed', message });
    expect(memberFailureNote(failed('LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED'), 'collect'))
      .toBe('The payment was declined: not enough balance on the paying number, or its limit was reached.');
    expect(memberFailureNote(failed('Transaction cancelled by user'), 'collect')).toBe('The payment was cancelled or not approved in time.');
    expect(memberFailureNote(failed('ERR_X_123'), 'collect')).toBe('The payment did not go through.');
    expect(memberFailureNote({ ...base, op: 'status', status: 'missing' }, 'collect')).toBe('The mobile money service has no record of this payment.');
  });
});
