import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseFingerprint } from '../../src/ops/fingerprint.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { registerMember } from '../helpers/factories.js';

// Account move (owner, 2026-11-30): the fingerprint must be stable on an unchanged database and change with any row.
let app: TestApp;
beforeAll(async () => {
  app = await startTestApp({ TEST_AUTO_APPROVE: 'true' });
  await registerMember(app, {});
});
afterAll(async () => {
  await app.close();
});

describe('database fingerprint', () => {
  it('is identical twice on an unchanged database and covers every table, sequence and the money summary', async () => {
    const a = await databaseFingerprint(app.owner);
    const b = await databaseFingerprint(app.owner);
    expect(b.digest).toBe(a.digest);
    expect(a.tables).toHaveProperty('ledger_entries');
    expect(a.tables).toHaveProperty('users');
    expect(a.tables).not.toHaveProperty('rate_limits');
    expect(a.migrations.count).toBeGreaterThan(40);
    expect(Object.keys(a.sequences).length).toBeGreaterThan(0);
    expect(a.appRoleGrants).not.toBe('');
  });

  it('changes when any row changes, and is not changed by rate-limit counters', async () => {
    const before = await databaseFingerprint(app.owner);
    await app.owner.query(`INSERT INTO rate_limits (key, hits, reset_at) VALUES ('fingerprint-test', 1, now() + interval '1 minute') ON CONFLICT (key) DO NOTHING`);
    expect((await databaseFingerprint(app.owner)).digest).toBe(before.digest);
    await app.owner.query(`UPDATE users SET updated_at = updated_at + interval '1 second' WHERE id = (SELECT min(id) FROM users)`);
    const after = await databaseFingerprint(app.owner);
    expect(after.digest).not.toBe(before.digest);
    expect(after.tables.users!.md5).not.toBe(before.tables.users!.md5);
    expect(after.tables.users!.rows).toBe(before.tables.users!.rows);
  });
});

describe('encryption key check', () => {
  it('opens stored authenticator secrets with the right key and not with another', async () => {
    const { checkEncryptionKey } = await import('../../src/ops/fingerprint.js');
    const { createStaff } = await import('../helpers/factories.js');
    await createStaff(app, ['admin']);
    const good = await checkEncryptionKey(app.owner, app.services.config.dataEncryptionKey);
    expect(good.secrets).toBeGreaterThan(0);
    expect(good).toMatchObject({ opened: good.secrets, failed: 0 });
    const bad = await checkEncryptionKey(app.owner, Buffer.alloc(32, 7));
    expect(bad).toMatchObject({ opened: 0, failed: bad.secrets });
  });
});
