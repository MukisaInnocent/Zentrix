import { Router, type Request } from 'express';
import { isMobileLike, parseInternational, PHONE_HELP } from '../../lib/phone.js';
import { z } from 'zod';
import { maybeOne, one, rows } from '../../db/sql.js';
import { withTransaction } from '../../db/tx.js';
import { parse } from '../../http/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { Services } from '../../services.js';
import { audit } from '../audit/audit.js';
import { requireStaff } from '../auth/middleware.js';
import { revokeUserSessions } from '../auth/sessions.js';
import { CHANGE_KINDS, grantChange, openGrants } from '../auth/changes.js';
import { idempotent } from '../ledger/idempotency.js';
import { changeInviter } from '../referrals/reassign.js';
import { deactivateMember } from '../payments/deactivate.js';
import { notifyMovedRewards, notifyReferralRewards } from '../notifications/notify.js';
import { loadProfile } from '../users/profile.js';

const Uuid = z.uuid();
const ReasonSchema = z.strictObject({ reason: z.string().trim().min(5).max(500) });
const PhoneSchema = z.strictObject({
  phone: z.string().trim().min(4).max(32),
  verification: z.string().trim().min(10, { error: 'Describe how you verified the member\'s identity.' }).max(500),
});
const VerifySchema = z.strictObject({
  verification: z.string().trim().min(10, { error: 'Describe how you checked that this number belongs to the member.' }).max(500),
});
const UnlockSchema = z.strictObject({
  kind: z.enum(CHANGE_KINDS),
  verification: z.string().trim().min(10, { error: 'Describe how you verified the member\'s identity.' }).max(500),
});
const RoleSchema = z.strictObject({ role: z.enum(['member', 'advertiser', 'support', 'reviewer', 'finance', 'compliance', 'admin']), grant: z.boolean() });
const InviterSchema = z.strictObject({
  username: z.string().trim().min(3, { error: 'Enter the username of the new inviter.' }).max(40),
  reason: z.string().trim().min(5, { error: 'Say why the inviter changes.' }).max(500),
});
// status: active = paid the activation fee (has a membership), inactive = not yet paid (owner, 2026-11-03).
const ListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['all', 'active', 'inactive']).default('all'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});

// Sort keys map to fixed column names only, never to input text.
// Qualified with b. so the numbers sort, not the text columns of the same name.
const BALANCE_SORT = { balance: 'b.balance', deposit: 'b.deposit', tasks: 'b.tasks', total: 'b.balance + b.deposit + b.tasks' } as const;
const BalancesQuery = z.object({
  q: z.string().trim().max(100).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('UGX'),
  sort: z.enum(['balance', 'deposit', 'tasks', 'total']).default('balance'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});

const PAGE = 25;
const WITHDRAWAL_LOCK_MS = 48 * 3_600_000;

async function memberId(services: Services, publicId: unknown): Promise<number> {
  const id = Uuid.safeParse(publicId);
  if (!id.success) throw notFound();
  const row = await maybeOne<{ id: string }>(services.pool, 'SELECT id FROM users WHERE public_id = $1', [id.data]);
  if (!row) throw notFound();
  return Number(row.id);
}

function notSelf(req: Request, userId: number): void {
  if (req.auth?.userId === userId) throw forbidden('admin.self_action', 'Another staff member must do this for your own account.');
}

export function membersRouter(services: Services): Router {
  const { pool } = services;
  const router = Router();

  router.get('/', requireStaff('support', 'compliance', 'finance'), async (req, res) => {
    const { q, status, page } = parse(ListQuery, req.query);
    const term = q ? q.toLowerCase() : null;
    const list = await rows<{
      public_id: string; username: string; email: string; phone_e164: string; country_code: string; status: string;
      created_at: Date; email_verified: boolean; phone_verified: boolean; open_flags: string; roles: string[]; activated: boolean;
    }>(
      pool,
      `SELECT u.public_id, u.username, u.email, u.phone_e164, u.country_code, u.status, u.created_at,
              u.email_verified_at IS NOT NULL AS email_verified, u.phone_verified_at IS NOT NULL AS phone_verified,
              (SELECT count(*) FROM fraud_flags f WHERE f.user_id = u.id AND f.status = 'open') AS open_flags,
              coalesce((SELECT array_agg(role ORDER BY role) FROM user_roles r WHERE r.user_id = u.id), '{}') AS roles,
              EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id) AS activated
       FROM users u
       WHERE u.anonymized_at IS NULL AND ($1::text IS NULL OR u.username LIKE $1 || '%' OR u.email LIKE $1 || '%' OR u.phone_e164 LIKE '%' || $1 || '%')
         AND ($4 = 'all' OR ($4 = 'active') = EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id))
       ORDER BY u.created_at DESC LIMIT $2 OFFSET $3`,
      [term, PAGE + 1, (page - 1) * PAGE, status],
    );
    res.json({
      page,
      hasMore: list.length > PAGE,
      members: list.slice(0, PAGE).map(m => ({
        id: m.public_id, username: m.username, email: m.email, phone: m.phone_e164, country: m.country_code, status: m.status,
        createdAt: m.created_at, emailVerified: m.email_verified, phoneVerified: m.phone_verified,
        openFlags: Number(m.open_flags), roles: m.roles, activated: m.activated,
      })),
    });
  });

  // Member balances in one currency, greatest first (owner, 2026-11-03). Balance is the main balance less any debt (as
  // on the member's dashboard); total adds the deposit and task balances. Staff and system accounts are left out.
  router.get('/balances', requireStaff('support', 'compliance', 'finance'), async (req, res) => {
    const { q, currency, sort, page } = parse(BalancesQuery, req.query);
    const term = q ? q.toLowerCase().replace(/^@/, '') : null;
    const currencies = (await rows<{ currency_code: string }>(pool, 'SELECT DISTINCT currency_code FROM users WHERE anonymized_at IS NULL ORDER BY currency_code')).map(r => r.currency_code);
    const list = await rows<{
      public_id: string; username: string; phone_e164: string; country_code: string; balance: string; deposit: string; tasks: string; held: string; total: string;
    }>(
      pool,
      `WITH b AS (
         SELECT u.public_id, u.username, u.phone_e164, u.country_code, u.created_at,
                coalesce(sum(a.balance_minor) FILTER (WHERE a.kind = 'member_main'), 0) - coalesce(sum(a.balance_minor) FILTER (WHERE a.kind = 'member_debt'), 0) AS balance,
                coalesce(sum(a.balance_minor) FILTER (WHERE a.kind = 'member_deposit'), 0) AS deposit,
                coalesce(sum(a.balance_minor) FILTER (WHERE a.kind = 'member_task'), 0) AS tasks,
                coalesce(sum(a.balance_minor) FILTER (WHERE a.kind = 'member_withdrawal_hold'), 0) AS held
         FROM users u
         LEFT JOIN accounts a ON a.user_id = u.id AND a.currency_code = u.currency_code
         WHERE u.anonymized_at IS NULL AND u.currency_code = $1 AND u.username NOT LIKE 'zx\\_%'
           AND NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles ro ON ro.name = ur.role WHERE ur.user_id = u.id AND ro.is_staff)
           AND ($2::text IS NULL OR u.username LIKE $2 || '%' OR u.phone_e164 LIKE '%' || $2 || '%')
         GROUP BY u.id
       )
       SELECT public_id, username, phone_e164, country_code, balance::text, deposit::text, tasks::text, held::text, (balance + deposit + tasks)::text AS total
       FROM b ORDER BY ${BALANCE_SORT[sort]} DESC, b.created_at DESC LIMIT $3 OFFSET $4`,
      [currency, term, PAGE + 1, (page - 1) * PAGE],
    );
    res.json({
      currency, sort, page, hasMore: list.length > PAGE, currencies,
      members: list.slice(0, PAGE).map(m => ({
        id: m.public_id, username: m.username, phone: m.phone_e164, country: m.country_code,
        balanceMinor: m.balance, depositMinor: m.deposit, tasksMinor: m.tasks, heldMinor: m.held, totalMinor: m.total,
      })),
    });
  });

  router.get('/:id', requireStaff('support', 'compliance', 'finance'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    const profile = await loadProfile(pool, userId);
    if (!profile) throw notFound();
    const [extra, events, flags, trail] = await Promise.all([
      one<{ status_reason: string | null; withdrawals_locked_until: Date | null; locked_until: Date | null; active_sessions: string }>(
        pool,
        `SELECT status_reason, withdrawals_locked_until, locked_until,
                (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions
         FROM users u WHERE id = $1`,
        [userId],
      ),
      rows(pool, 'SELECT kind, ip, created_at FROM auth_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [userId]),
      rows(pool, 'SELECT id, kind, severity, details, status, created_at FROM fraud_flags WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [userId]),
      rows(pool, `SELECT action, reason, created_at FROM audit_log WHERE target_type = 'user' AND target_id = $1 ORDER BY id DESC LIMIT 20`, [profile.id]),
    ]);
    await audit(pool, req, { action: 'member.viewed', targetType: 'user', targetId: profile.id });
    res.json({
      unlocked: Object.fromEntries((await openGrants(pool, userId)).map(g => [g.kind, g.expiresAt])),
      member: { ...profile, statusReason: extra.status_reason, withdrawalsLockedUntil: extra.withdrawals_locked_until, loginLockedUntil: extra.locked_until, activeSessions: Number(extra.active_sessions) },
      authEvents: events,
      fraudFlags: flags,
      auditTrail: trail,
    });
  });

  for (const action of ['freeze', 'unfreeze'] as const) {
    router.post(`/:id/${action}`, requireStaff('compliance'), async (req, res) => {
      const userId = await memberId(services, req.params.id);
      notSelf(req, userId);
      const { reason } = parse(ReasonSchema, req.body);
      const target = action === 'freeze' ? 'frozen' : 'active';
      await withTransaction(pool, async db => {
        const before = await one<{ public_id: string; status: string }>(db, 'SELECT public_id, status FROM users WHERE id = $1 FOR UPDATE', [userId]);
        if (before.status === 'closed') throw badRequest('admin.member_closed', 'This account is closed.');
        await db.query('UPDATE users SET status = $2, status_reason = $3 WHERE id = $1', [userId, target, reason]);
        await audit(db, req, { action: `member.${action}`, targetType: 'user', targetId: before.public_id, before: { status: before.status }, after: { status: target }, reason });
      });
      res.json({ ok: true });
    });
  }

  // Only an admin changes a member's phone, after verifying identity; withdrawals lock for 48 hours (section 10).
  router.post('/:id/phone', requireStaff('admin'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    notSelf(req, userId);
    const input = parse(PhoneSchema, req.body);
    const member = await one<{ dial_code: string }>(pool, 'SELECT c.dial_code FROM users u JOIN countries c ON c.code = u.country_code WHERE u.id = $1', [userId]);
    const phone = parseInternational(input.phone);
    if (!phone || phone.countryCallingCode !== member.dial_code || !isMobileLike(phone)) {
      throw badRequest('validation_failed', `Enter a valid mobile number starting with +${member.dial_code}. ${PHONE_HELP}`, { phone: ['Enter a valid mobile number.'] });
    }
    const lockUntil = new Date(services.now().getTime() + WITHDRAWAL_LOCK_MS);
    await withTransaction(pool, async db => {
      const before = await one<{ public_id: string; phone_e164: string }>(db, 'SELECT public_id, phone_e164 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      await db.query(`SELECT set_config('zentrix.admin_change', 'on', true)`);
      await db.query('UPDATE users SET phone_e164 = $2, phone_verified_at = now(), withdrawals_locked_until = $3 WHERE id = $1', [userId, phone.number, lockUntil]);
      await revokeUserSessions(db, userId, 'phone_changed_by_admin');
      await audit(db, req, {
        action: 'member.phone_changed', targetType: 'user', targetId: before.public_id,
        before: { phone: before.phone_e164 }, after: { phone: phone.number, withdrawalsLockedUntil: lockUntil.toISOString() },
        reason: input.verification,
      });
    });
    res.json({ ok: true, withdrawalsLockedUntil: lockUntil });
  });

  // Owner, 2026-11-01: live mode has no SMS provider yet, so outside LivePay an admin confirms the member's number
  // (for example by calling it) before their first withdrawal. Payouts still go only to that number. Audited.
  router.post('/:id/phone/verify', requireStaff('admin'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    notSelf(req, userId);
    const { verification } = parse(VerifySchema, req.body);
    await withTransaction(pool, async db => {
      const before = await one<{ public_id: string; phone_e164: string; phone_verified_at: Date | null }>(db, 'SELECT public_id, phone_e164, phone_verified_at FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (before.phone_verified_at) throw conflict('member.phone_already_verified', 'This number is already verified.');
      await db.query('UPDATE users SET phone_verified_at = now() WHERE id = $1', [userId]);
      await db.query(`INSERT INTO auth_events (user_id, kind, details) VALUES ($1, 'phone_verified', '{"by":"admin"}')`, [userId]);
      await audit(db, req, { action: 'member.phone_verified', targetType: 'user', targetId: before.public_id, before: { phoneVerified: false }, after: { phone: before.phone_e164, phoneVerified: true }, reason: verification });
    });
    res.json({ ok: true });
  });

  // Changes who invited the member, by username. Referral rewards follow the new line (see referrals/reassign.ts);
  // it moves money, so it runs as an idempotent SERIALIZABLE money operation and is audited with every reward moved.
  router.post('/:id/inviter', requireStaff('admin'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    notSelf(req, userId);
    const { username, reason } = parse(InviterSchema, req.body);
    const result = await idempotent(pool, req, `member.inviter.${userId}`, async db => {
      const target = await one<{ public_id: string }>(db, 'SELECT public_id FROM users WHERE id = $1', [userId]);
      const change = await changeInviter(db, req.auth!.userId, userId, username);
      await audit(db, req, {
        action: 'member.inviter_changed', targetType: 'user', targetId: target.public_id,
        before: { inviter: change.before }, after: { inviter: change.after, movedRewards: change.moved }, reason,
      });
      return { status: 200, body: { ok: true, inviter: change.after, previousInviter: change.before, moved: change.moved } };
    });
    // Emails (owner, 2026-11-08): the old receivers hear that a reward was taken back, the new ones that they earned it.
    if (!result.replayed) {
      try {
        await notifyMovedRewards(services, result.body.moved as Parameters<typeof notifyMovedRewards>[1]);
        await notifyReferralRewards(services);
      } catch (err) {
        services.logger.error({ err }, 'inviter change emails failed');
      }
    }
    res.status(result.status).json(result.body);
  });

  // Deactivates a member activated by mistake (owner, 2026-12-23): reverses the fee and the referral rewards it paid
  // (payments/deactivate.ts). Money moves, so it is an idempotent SERIALIZABLE operation, audited with every reward.
  router.post('/:id/deactivate', requireStaff('admin'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    notSelf(req, userId);
    const { reason } = parse(ReasonSchema, req.body);
    const result = await idempotent(pool, req, `member.deactivate.${userId}`, async db => {
      const target = await one<{ public_id: string }>(db, 'SELECT public_id FROM users WHERE id = $1', [userId]);
      const done = await deactivateMember(db, req.auth!.userId, userId, reason);
      await audit(db, req, {
        action: 'member.deactivated', targetType: 'user', targetId: target.public_id,
        before: { activated: true, membership: done.receiptNo, fee: `${done.currency} ${done.feeMinor}`, receipt: done.receiptNumber },
        after: { activated: false, rewardsTakenBack: done.rewards }, reason,
      });
      return { status: 200, body: { ok: true, ...done } };
    });
    if (!result.replayed) {
      try {
        await notifyMovedRewards(services, result.body.rewards as Parameters<typeof notifyMovedRewards>[1], 'referral_reward_reversed');
      } catch (err) {
        services.logger.error({ err }, 'deactivation emails failed');
      }
    }
    res.status(result.status).json(result.body);
  });

  // Unlocks one password, email or phone change for 24 hours after the admin has checked who is asking.
  router.post('/:id/unlock', requireStaff('admin'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    notSelf(req, userId);
    const { kind, verification } = parse(UnlockSchema, req.body);
    const expiresAt = await withTransaction(pool, async db => {
      const target = await one<{ public_id: string }>(db, 'SELECT public_id FROM users WHERE id = $1', [userId]);
      const until = await grantChange(db, req.auth!.userId, userId, kind, verification);
      await audit(db, req, { action: 'member.change_unlocked', targetType: 'user', targetId: target.public_id, after: { kind, expiresAt: until.toISOString() }, reason: verification });
      return until;
    });
    res.json({ ok: true, kind, expiresAt });
  });

  router.post('/:id/roles', requireStaff('admin'), async (req, res) => {
    const userId = await memberId(services, req.params.id);
    notSelf(req, userId);
    const { role, grant } = parse(RoleSchema, req.body);
    await withTransaction(pool, async db => {
      const target = await one<{ public_id: string }>(db, 'SELECT public_id FROM users WHERE id = $1', [userId]);
      const changed = grant
        ? await db.query('INSERT INTO user_roles (user_id, role, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [userId, role, req.auth!.userId])
        : await db.query('DELETE FROM user_roles WHERE user_id = $1 AND role = $2', [userId, role]);
      if (changed.rowCount === 1) {
        await revokeUserSessions(db, userId, 'roles_changed');
        await audit(db, req, { action: grant ? 'member.role_granted' : 'member.role_revoked', targetType: 'user', targetId: target.public_id, after: { role } });
      }
    });
    res.json({ ok: true });
  });

  return router;
}
