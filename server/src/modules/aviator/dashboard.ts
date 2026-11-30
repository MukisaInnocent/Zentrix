import type { Db } from '../../db/sql.js';
import { one, rows } from '../../db/sql.js';
import { notFound } from '../../lib/errors.js';

// The staff console's Aviator dashboard (owner, 2026-11-30): company profit, money deposited directly, money
// transferred in from the members' other balances, money sent out, and how many members cash out, win and lose.
// Read only, one currency at a time. Every figure comes from records written in the same database transaction as
// their ledger posting (bets, transfers, Aviator deposits and withdrawals); `books` checks them against the ledger's
// own balances. Amounts are summed in hundredths of the major unit and sent as major units, like the other tabs.

const DAY = 86_400_000;
const EAT = 3 * 3_600_000; // East Africa Time is UTC+3 all year
export const PERIODS = ['today', 'yesterday', '7', '30', '90', 'all'] as const;
export type Period = (typeof PERIODS)[number];
export const MOVE_KINDS = ['deposit', 'transfer_in', 'transfer_out', 'withdrawal'] as const;
export type MoveKind = (typeof MOVE_KINDS)[number];
export const OUTCOMES = ['all', 'profit', 'loss', 'even', 'won', 'in', 'out'] as const;
export type Outcome = (typeof OUTCOMES)[number];

const big = (v: string | null | undefined) => BigInt(v ?? '0');
const amount = (v: bigint) => Number(v) / 100;
const money = (v: string | null | undefined) => amount(big(v));
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function periodRange(period: Period, now: Date): { from: Date; to: Date } {
  const midnight = Math.floor((now.getTime() + EAT) / DAY) * DAY - EAT;
  const open = new Date('9999-01-01T00:00:00Z');
  if (period === 'all') return { from: new Date(0), to: open };
  if (period === 'today') return { from: new Date(midnight), to: open };
  if (period === 'yesterday') return { from: new Date(midnight - DAY), to: new Date(midnight) };
  return { from: new Date(midnight - (Number(period) - 1) * DAY), to: open };
}

interface Currency { code: string; enabled: boolean; floorMinor: bigint; scale: string }
async function currencies(db: Db): Promise<Currency[]> {
  const list = await rows<{ currency_code: string; exponent: number; enabled: boolean; floor_minor: string }>(db,
    `SELECT a.currency_code, c.exponent, a.enabled, a.floor_minor FROM aviator_currencies a JOIN currencies c ON c.code = a.currency_code
     WHERE c.exponent <= 2 ORDER BY a.enabled DESC, a.currency_code`);
  return list.map(c => ({ code: c.currency_code, enabled: c.enabled, floorMinor: BigInt(c.floor_minor), scale: (10n ** BigInt(2 - c.exponent)).toString() }));
}
async function pick(db: Db, code: string) {
  const list = await currencies(db);
  const currency = code ? list.find(c => c.code === code) : list[0];
  if (!currency) throw notFound('aviator.no_currency', 'Set up this currency for Aviator first');
  return { list, currency };
}

// All money in and out of the Aviator balances, one row each, in hundredths. `at` is when the money moved (confirmed
// or paid), otherwise when it was asked for. $1 = currency, $2 = hundredths per minor unit.
const MOVES = `(
  SELECT 'deposit' AS kind, d.user_id, coalesce(d.credited_amount_minor, d.claimed_amount_minor) * $2::bigint AS amount, 0::bigint AS fee,
         CASE d.status WHEN 'confirmed' THEN 'done' WHEN 'pending' THEN 'waiting' ELSE 'closed' END AS state, d.status,
         CASE WHEN d.status = 'confirmed' THEN d.reviewed_at ELSE d.created_at END AS at, d.reference, d.public_id::text AS public_id
  FROM deposits d WHERE d.purpose = 'aviator' AND d.currency_code = $1
  UNION ALL
  SELECT CASE r.kind WHEN 'deposit' THEN 'transfer_in' ELSE 'transfer_out' END, r.user_id, r.amount, 0, 'done', r.status, r.created_at, NULL, NULL
  FROM aviator_requests r WHERE r.currency_code = $1 AND r.ledger_txn IS NOT NULL
  UNION ALL
  SELECT 'withdrawal', w.user_id, w.amount_minor * $2::bigint, w.fee_minor * $2::bigint,
         CASE WHEN w.status = 'paid' THEN 'done' WHEN w.status IN ('failed', 'cancelled') THEN 'closed' ELSE 'waiting' END, w.status,
         CASE WHEN w.status = 'paid' THEN w.paid_at ELSE w.created_at END, w.reference, w.public_id::text
  FROM withdrawals w WHERE w.source = 'aviator' AND w.currency_code = $1
)`;
const DONE = `state = 'done' AND at >= $3 AND at < $4`;

// Play per member (settled bets only). $1 = currency, $3 and $4 = the period.
const PLAY = `(
  SELECT user_id, count(*) AS bets, count(*) FILTER (WHERE result = 'win') AS wins, sum(amount) AS staked, sum(payout) AS paid, max(created_at) AS last_bet
  FROM aviator_bets WHERE currency_code = $1 AND $2::bigint > 0 AND result IN ('win', 'loss') AND created_at >= $3 AND created_at < $4 GROUP BY user_id
)`;

type Bucket = 'hour' | 'day' | 'month';
const FORMAT: Record<Bucket, string> = { hour: 'YYYY-MM-DD HH24', day: 'YYYY-MM-DD', month: 'YYYY-MM' };
const LENGTH: Record<Bucket, number> = { hour: 13, day: 10, month: 7 };

// Every bucket key from the start to the end of the period, so a day without bets shows as zero.
function bucketKeys(bucket: Bucket, from: Date, to: Date): string[] {
  const key = (t: number) => new Date(t + EAT).toISOString().slice(0, LENGTH[bucket]).replace('T', ' ');
  const step = bucket === 'hour' ? 3_600_000 : DAY;
  const keys = new Set<string>();
  for (let t = from.getTime(); t < to.getTime(); t += step) keys.add(key(t));
  return [...keys.add(key(to.getTime()))];
}

async function loadPlay(db: Db, args: unknown[], now: Date) {
  const play = await one<Record<'players' | 'bets' | 'wins' | 'staked' | 'paid' | 'in_profit' | 'in_loss' | 'won_total' | 'lost_total' | 'winners', string | null>>(db,
    `SELECT count(*) AS players, sum(bets) AS bets, sum(wins) AS wins, sum(staked) AS staked, sum(paid) AS paid,
            count(*) FILTER (WHERE paid > staked) AS in_profit, count(*) FILTER (WHERE paid < staked) AS in_loss,
            sum(paid - staked) FILTER (WHERE paid > staked) AS won_total, sum(staked - paid) FILTER (WHERE paid < staked) AS lost_total,
            count(*) FILTER (WHERE wins > 0) AS winners FROM ${PLAY} p`, args);
  const ever = await one<Record<'today' | 'week' | 'month' | 'total' | 'in_flight' | 'staked' | 'paid' | 'rounds', string | null>>(db,
    `SELECT sum(amount - payout) FILTER (WHERE result <> 'pending' AND created_at >= $2) AS today,
            sum(amount - payout) FILTER (WHERE result <> 'pending' AND created_at >= $3) AS week,
            sum(amount - payout) FILTER (WHERE result <> 'pending' AND created_at >= $4) AS month,
            sum(amount - payout) FILTER (WHERE result <> 'pending') AS total, sum(amount) FILTER (WHERE result = 'pending') AS in_flight,
            sum(amount) AS staked, sum(payout) AS paid,
            count(DISTINCT round_id) FILTER (WHERE result <> 'pending' AND created_at >= $5 AND created_at < $6) AS rounds
     FROM aviator_bets WHERE currency_code = $1`,
    [args[0], periodRange('today', now).from, periodRange('7', now).from, periodRange('30', now).from, args[2], args[3]]);
  return { play, ever };
}

async function loadFlows(db: Db, args: unknown[]) {
  const flows = new Map((await rows<{ kind: MoveKind; n: string; members: string; amount: string; fee: string }>(db,
    `SELECT kind, count(*) AS n, count(DISTINCT user_id) AS members, sum(amount)::text AS amount, sum(fee)::text AS fee FROM ${MOVES} m WHERE ${DONE} GROUP BY kind`, args)).map(r => [r.kind, r]));
  const sides = await one<{ put_in: string; took_out: string }>(db,
    `SELECT count(DISTINCT user_id) FILTER (WHERE kind IN ('deposit', 'transfer_in')) AS put_in,
            count(DISTINCT user_id) FILTER (WHERE kind IN ('transfer_out', 'withdrawal')) AS took_out FROM ${MOVES} m WHERE ${DONE}`, args);
  // Which balance each transfer in was taken from, from the ledger's own entries.
  const sources = new Map((await rows<{ kind: string; total: string }>(db,
    `SELECT a.kind, (sum(e.amount_minor) * $2::bigint)::text AS total FROM aviator_requests r
     JOIN ledger_entries e ON e.transaction_id = r.ledger_txn AND e.side = 'debit' JOIN accounts a ON a.id = e.account_id
     WHERE r.currency_code = $1 AND r.kind = 'deposit' AND r.created_at >= $3 AND r.created_at < $4 GROUP BY a.kind`, args)).map(r => [r.kind, r.total]));
  const waiting = new Map((await rows<{ kind: MoveKind; n: string; amount: string }>(db,
    `SELECT kind, count(*) AS n, sum(amount)::text AS amount FROM ${MOVES} m WHERE state = 'waiting' GROUP BY kind`, args.slice(0, 2))).map(r => [r.kind, r]));
  const ever = await one<{ money_in: string | null; money_out: string | null; first: Date | null }>(db,
    `SELECT sum(amount) FILTER (WHERE kind IN ('deposit', 'transfer_in') AND state = 'done')::text AS money_in,
            sum(amount + fee) FILTER (WHERE kind IN ('transfer_out', 'withdrawal') AND state IN ('done', 'waiting'))::text AS money_out,
            min(at) FILTER (WHERE state = 'done') AS first FROM ${MOVES} m`, args.slice(0, 2));
  const flow = (kind: MoveKind) => {
    const f = flows.get(kind);
    return { amount: big(f?.amount), fee: big(f?.fee), count: Number(f?.n ?? 0), members: Number(f?.members ?? 0) };
  };
  const wait = (kind: MoveKind) => ({ amount: money(waiting.get(kind)?.amount), count: Number(waiting.get(kind)?.n ?? 0) });
  return { flow, wait, ever, putIn: Number(sides.put_in), tookOut: Number(sides.took_out), fromDeposit: money(sources.get('member_deposit')), fromMain: money(sources.get('member_main')) };
}

async function loadSeries(db: Db, args: unknown[], bucket: Bucket, start: Date, end: Date) {
  const withFormat = [...args, FORMAT[bucket]];
  const key = (column: string) => `to_char(${column} AT TIME ZONE 'Africa/Kampala', $5)`;
  const playBy = new Map((await rows<{ key: string; bets: string; players: string; staked: string; paid: string }>(db,
    `SELECT ${key('created_at')} AS key, count(*) AS bets, count(DISTINCT user_id) AS players, sum(amount)::text AS staked, sum(payout)::text AS paid
     FROM aviator_bets WHERE currency_code = $1 AND $2::bigint > 0 AND result IN ('win', 'loss') AND created_at >= $3 AND created_at < $4 GROUP BY 1`, withFormat)).map(r => [r.key, r]));
  const moveBy = new Map((await rows<{ key: string; deposited: string | null; transferred: string | null; out: string | null }>(db,
    `SELECT ${key('at')} AS key, sum(amount) FILTER (WHERE kind = 'deposit')::text AS deposited, sum(amount) FILTER (WHERE kind = 'transfer_in')::text AS transferred,
            sum(amount) FILTER (WHERE kind IN ('transfer_out', 'withdrawal'))::text AS out FROM ${MOVES} m WHERE ${DONE} GROUP BY 1`, withFormat)).map(r => [r.key, r]));
  return bucketKeys(bucket, start, end).map(k => {
    const p = playBy.get(k);
    const m = moveBy.get(k);
    return {
      key: k, bets: Number(p?.bets ?? 0), players: Number(p?.players ?? 0), staked: money(p?.staked), paid: money(p?.paid), profit: amount(big(p?.staked) - big(p?.paid)),
      deposited: money(m?.deposited), transferred: money(m?.transferred), moneyIn: amount(big(m?.deposited) + big(m?.transferred)), moneyOut: money(m?.out),
    };
  });
}

async function loadPeople(db: Db, args: unknown[]) {
  const top = async (won: boolean) => (await rows<{ public_id: string; username: string; bets: string; staked: string; paid: string }>(db,
    `SELECT u.public_id, u.username, p.bets, p.staked, p.paid FROM ${PLAY} p JOIN users u ON u.id = p.user_id
     WHERE p.paid ${won ? '>' : '<'} p.staked ORDER BY p.paid - p.staked ${won ? 'DESC' : 'ASC'} LIMIT 8`, args))
    .map(p => ({ userId: p.public_id, username: p.username, bets: Number(p.bets), staked: money(p.staked), paid: money(p.paid), net: amount(big(p.paid) - big(p.staked)) }));
  const biggest = await rows<{ public_id: string; username: string; round_id: string; amount: string; multiplier: number; payout: string; created_at: Date }>(db,
    `SELECT u.public_id, u.username, b.round_id, b.amount, b.multiplier, b.payout, b.created_at FROM aviator_bets b JOIN users u ON u.id = b.user_id
     WHERE b.result = 'win' AND b.currency_code = $1 AND b.created_at >= $2 AND b.created_at < $3 ORDER BY b.payout - b.amount DESC LIMIT 8`, [args[0], args[2], args[3]]);
  return {
    topWinners: await top(true), topLosers: await top(false),
    biggestWins: biggest.map(b => ({
      userId: b.public_id, username: b.username, round: Number(b.round_id), amount: money(b.amount), multiplier: Math.round(b.multiplier * 100) / 100,
      payout: money(b.payout), profit: amount(big(b.payout) - big(b.amount)), date: b.created_at.toISOString(),
    })),
  };
}

export async function dashboard(db: Db, code: string, period: Period, now: Date) {
  const { list, currency: cur } = await pick(db, code);
  const { from, to } = periodRange(period, now);
  const args = [cur.code, cur.scale, from, to];

  const { play, ever } = await loadPlay(db, args, now);
  const flows = await loadFlows(db, args);
  const held = await one<{ members: string | null; players: string; house: string | null }>(db,
    `SELECT (sum(balance_minor) FILTER (WHERE kind = 'member_aviator') * $2::bigint)::text AS members,
            count(*) FILTER (WHERE kind = 'member_aviator' AND balance_minor > 0) AS players,
            (sum(balance_minor) FILTER (WHERE kind = 'aviator_house') * $2::bigint)::text AS house
     FROM accounts WHERE kind IN ('member_aviator', 'aviator_house') AND currency_code = $1`, [cur.code, cur.scale]);
  const houseMoves = await one<{ funded: string | null; returned: string | null; net_ever: string | null }>(db,
    `SELECT (sum(e.amount_minor) FILTER (WHERE e.side = 'credit' AND t.created_at >= $3 AND t.created_at < $4) * $2::bigint)::text AS funded,
            (sum(e.amount_minor) FILTER (WHERE e.side = 'debit' AND t.created_at >= $3 AND t.created_at < $4) * $2::bigint)::text AS returned,
            (sum(CASE e.side WHEN 'credit' THEN e.amount_minor ELSE -e.amount_minor END) * $2::bigint)::text AS net_ever
     FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id JOIN accounts a ON a.id = e.account_id AND a.kind = 'aviator_house'
     WHERE t.ref_type = 'aviator_house' AND t.ref_id = $1`, args);
  const firstBet = await one<{ at: Date | null }>(db, 'SELECT min(created_at) AS at FROM aviator_bets WHERE currency_code = $1', [cur.code]);
  const firsts = [firstBet.at, flows.ever.first, now].filter(d => d !== null).map(d => d.getTime());
  const start = period === 'all' ? new Date(Math.min(...firsts)) : from;
  const end = to < now ? new Date(to.getTime() - 1) : now;
  const bucket: Bucket = period === 'today' || period === 'yesterday' ? 'hour' : end.getTime() - start.getTime() > 92 * DAY ? 'month' : 'day';
  const series = await loadSeries(db, args, bucket, start, end);
  const people = await loadPeople(db, args);
  const settings = await one<{ paused: boolean; house_edge: number }>(db, 'SELECT paused, house_edge::float8 AS house_edge FROM aviator_settings WHERE id = 1');

  const staked = big(play.staked);
  const paid = big(play.paid);
  const deposits = flows.flow('deposit');
  const transfersIn = flows.flow('transfer_in');
  const transfersOut = flows.flow('transfer_out');
  const withdrawals = flows.flow('withdrawal');
  const moneyIn = deposits.amount + transfersIn.amount;
  const moneyOut = transfersOut.amount + withdrawals.amount;
  const view = (f: typeof deposits) => ({ amount: amount(f.amount), count: f.count, members: f.members });
  const players = Number(play.players);
  const bets = Number(play.bets ?? 0);
  const scale = BigInt(cur.scale);
  const won = Number(play.wins ?? 0);
  const house = big(held.house);
  const floor = cur.floorMinor * BigInt(cur.scale);
  // All time: what players hold is money in, less money out (with charges and withdrawals still waiting), less
  // stakes, plus winnings; the house is what admins put in, plus stakes, less winnings. Both must match the ledger.
  const expectedMembers = big(flows.ever.money_in) - big(flows.ever.money_out) - big(ever.staked) + big(ever.paid);
  const expectedHouse = big(houseMoves.net_ever) + big(ever.staked) - big(ever.paid);

  return {
    period, currency: cur.code, currencies: list.map(c => c.code), enabled: cur.enabled, paused: settings.paused, generatedAt: now.toISOString(), bucket,
    profit: {
      period: amount(staked - paid), today: money(ever.today), week: money(ever.week), month: money(ever.month), total: money(ever.total),
      staked: amount(staked), paid: amount(paid), charges: amount(withdrawals.fee),
      margin: staked > 0n ? Number(staked - paid) / Number(staked) : null, returned: staked > 0n ? Number(paid) / Number(staked) : null,
      targetMargin: Math.round(settings.house_edge * 10_000) / 10_000,
    },
    moneyIn: {
      total: amount(moneyIn), members: flows.putIn, deposited: view(deposits),
      transferred: { ...view(transfersIn), fromDeposit: flows.fromDeposit, fromMain: flows.fromMain }, waiting: flows.wait('deposit'),
    },
    moneyOut: {
      total: amount(moneyOut), members: flows.tookOut, withdrawn: { ...view(withdrawals), charges: amount(withdrawals.fee) },
      transferred: view(transfersOut), waiting: flows.wait('withdrawal'),
    },
    netIn: amount(moneyIn - moneyOut),
    members: {
      players, inProfit: Number(play.in_profit), inLoss: Number(play.in_loss), even: players - Number(play.in_profit) - Number(play.in_loss),
      wonTotal: money(play.won_total), lostTotal: money(play.lost_total), cashedOut: Number(play.winners),
      putIn: flows.putIn, tookOut: flows.tookOut, withBalance: Number(held.players),
    },
    bets: { total: bets, won, lost: bets - won, average: bets ? amount((staked / BigInt(bets) / scale) * scale) : 0, rounds: Number(ever.rounds) },
    house: { balance: amount(house), floor: amount(floor), above: amount(house - floor), atFloor: house <= floor, funded: money(houseMoves.funded), returned: money(houseMoves.returned) },
    memberBalances: money(held.members),
    books: {
      moneyIn: money(flows.ever.money_in), moneyOut: money(flows.ever.money_out), balances: money(held.members), inFlight: money(ever.in_flight), profit: money(ever.total),
      agree: expectedMembers === big(held.members) && expectedHouse === house,
      difference: amount(big(held.members) - expectedMembers), houseDifference: amount(house - expectedHouse),
    },
    series, ...people,
  };
}

const like = (q: string) => q.replace(/[%_\\]/g, m => `\\${m}`);
const PAGE = 50;

interface MoveRow { kind: MoveKind; username: string; member_id: string; amount: string; fee: string; state: string; status: string; at: Date; reference: string | null; public_id: string | null }
const moveView = (m: MoveRow) => ({
  kind: m.kind, userId: m.member_id, username: m.username, amount: money(m.amount), fee: money(m.fee), state: m.state, status: m.status,
  at: iso(m.at), reference: m.reference, paymentId: m.public_id,
});
const MOVE_SELECT = `SELECT m.kind, u.username, u.public_id AS member_id, m.amount::text, m.fee::text, m.state, m.status, m.at, m.reference, m.public_id
  FROM ${MOVES} m JOIN users u ON u.id = m.user_id`;

// Every deposit, transfer and withdrawal, newest first, also those waiting or refused.
export async function movements(db: Db, code: string, period: Period, kind: MoveKind | 'all', q: string, page: number, now: Date) {
  const { currency: cur } = await pick(db, code);
  const { from, to } = periodRange(period, now);
  const list = await rows<MoveRow>(db,
    `${MOVE_SELECT} WHERE m.at >= $3 AND m.at < $4 AND ($5 = 'all' OR m.kind = $5) AND ($6 = '' OR u.username ILIKE '%' || $6 || '%')
     ORDER BY m.at DESC, m.kind, u.username LIMIT $7 OFFSET $8`,
    [cur.code, cur.scale, from, to, kind, like(q), PAGE + 1, (page - 1) * PAGE]);
  return { currency: cur.code, page, hasMore: list.length > PAGE, movements: list.slice(0, PAGE).map(moveView) };
}

export async function memberMovements(db: Db, userId: number) {
  const u = await one<{ currency_code: string; exponent: number }>(db, 'SELECT u.currency_code, c.exponent FROM users u JOIN currencies c ON c.code = u.currency_code WHERE u.id = $1', [userId]);
  if (u.exponent > 2) return [];
  const scale = (10n ** BigInt(2 - u.exponent)).toString();
  return (await rows<MoveRow>(db, `${MOVE_SELECT} WHERE m.user_id = $3 ORDER BY m.at DESC LIMIT 50`, [u.currency_code, scale, userId])).map(moveView);
}

export async function movementsCsv(db: Db, limit: number): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for (const c of await currencies(db)) {
    const list = await rows<MoveRow>(db, `${MOVE_SELECT} ORDER BY m.at DESC LIMIT $3`, [c.code, c.scale, limit]);
    for (const m of list) out.push([m.kind, m.username, c.code, money(m.amount), money(m.fee), m.status, m.reference, m.at]);
  }
  return out;
}

const OUTCOME_SQL: Record<Outcome, string> = {
  all: 'true', profit: 'p.paid > p.staked', loss: 'p.paid < p.staked', even: 'p.paid = p.staked', won: 'p.wins > 0',
  in: 'f.deposited IS NOT NULL OR f.transferred IS NOT NULL', out: 'f.out IS NOT NULL',
};
const SORT_SQL = {
  recent: 'p.last_bet DESC NULLS LAST', won: 'coalesce(p.paid - p.staked, 0) DESC', lost: 'coalesce(p.paid - p.staked, 0) ASC',
  in: 'coalesce(f.deposited, 0) + coalesce(f.transferred, 0) DESC', out: 'coalesce(f.out, 0) DESC', balance: 'w.balance_minor DESC',
} as const;
export type PlayerSort = keyof typeof SORT_SQL;
export const PLAYER_SORTS = Object.keys(SORT_SQL) as [PlayerSort, ...PlayerSort[]];

// Players: what each member put in, staked, won and took out in the period, and their Aviator balance now. Members
// with nothing in the period are left out, except over all time.
export async function players(db: Db, code: string, period: Period, outcome: Outcome, sort: PlayerSort, q: string, page: number, now: Date) {
  const { currency: cur } = await pick(db, code);
  const { from, to } = periodRange(period, now);
  const list = await rows<Record<'public_id' | 'username' | 'status', string> & Record<'balance' | 'bets' | 'wins' | 'staked' | 'paid' | 'deposited' | 'transferred' | 'out', string | null> & { last_bet: Date | null }>(db,
    `WITH p AS ${PLAY}, f AS (
       SELECT user_id, sum(amount) FILTER (WHERE kind = 'deposit') AS deposited, sum(amount) FILTER (WHERE kind = 'transfer_in') AS transferred,
              sum(amount) FILTER (WHERE kind IN ('transfer_out', 'withdrawal')) AS out
       FROM ${MOVES} m WHERE ${DONE} GROUP BY user_id)
     SELECT u.public_id, u.username, u.status, (w.balance_minor * $2::bigint)::text AS balance, p.bets, p.wins, p.staked::text, p.paid::text,
            f.deposited::text, f.transferred::text, f.out::text, p.last_bet
     FROM accounts w JOIN users u ON u.id = w.user_id LEFT JOIN p ON p.user_id = u.id LEFT JOIN f ON f.user_id = u.id
     WHERE w.kind = 'member_aviator' AND w.currency_code = $1 AND ($5::boolean OR p.user_id IS NOT NULL OR f.user_id IS NOT NULL)
       AND ($6 = '' OR u.username ILIKE '%' || $6 || '%') AND (${OUTCOME_SQL[outcome]})
     ORDER BY ${SORT_SQL[sort]}, u.username LIMIT $7 OFFSET $8`,
    [cur.code, cur.scale, from, to, period === 'all', like(q), PAGE + 1, (page - 1) * PAGE]);
  return {
    currency: cur.code, page, hasMore: list.length > PAGE,
    players: list.slice(0, PAGE).map(p => ({
      userId: p.public_id, username: p.username, status: p.status, balance: money(p.balance), bets: Number(p.bets ?? 0), wins: Number(p.wins ?? 0),
      deposited: money(p.deposited), transferred: money(p.transferred), out: money(p.out), staked: money(p.staked), paid: money(p.paid),
      net: amount(big(p.paid) - big(p.staked)), lastBet: iso(p.last_bet),
    })),
  };
}
