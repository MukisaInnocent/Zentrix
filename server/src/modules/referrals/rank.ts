// The member's rank on the dashboard (owner, 2026-12-23), from activated direct invites (the Leaderboard's count).
// A label only: no prize or bonus comes with any rank (rule 3). Each rank starts at `from` activated invites.
export const RANKS = [
  { name: 'Starter', from: 0 },
  { name: 'Active', from: 10 },
  { name: 'Expert', from: 20 },
  { name: 'Elite', from: 50 },
] as const;

export interface Rank {
  name: (typeof RANKS)[number]['name'];
  activeInvites: number;
  // The next rank and how many activated invites it starts at; null at the top rank.
  next: { name: (typeof RANKS)[number]['name']; from: number } | null;
}

export function rankFor(activeInvites: number): Rank {
  const at = RANKS.findLastIndex(r => activeInvites >= r.from);
  const current = RANKS[Math.max(0, at)]!;
  const next = RANKS[at + 1];
  return { name: current.name, activeInvites, next: next ? { name: next.name, from: next.from } : null };
}
