import { describe, expect, it } from 'vitest';
import { rankFor } from '../../src/modules/referrals/rank.js';

// Owner, 2026-12-23: 0-9 Starter, 10-19 Active, 20-49 Expert, 50 and above Elite (activated direct invites).
describe('rankFor', () => {
  it('starts each rank at its first count', () => {
    const names = [0, 9, 10, 19, 20, 49, 50, 500].map(n => rankFor(n).name);
    expect(names).toEqual(['Starter', 'Starter', 'Active', 'Active', 'Expert', 'Expert', 'Elite', 'Elite']);
    expect(rankFor(12).next).toEqual({ name: 'Expert', from: 20 });
    expect(rankFor(50).next).toBeNull();
  });
});
