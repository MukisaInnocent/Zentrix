import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { handler as jobsHandler } from '../../src/lambda/jobs.js';
import { maintenanceMode } from '../../src/lib/maintenance.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { registerMember } from '../helpers/factories.js';

// Planned maintenance for the account move (owner, 2026-11-30).
let app: TestApp;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any>;

beforeAll(async () => {
  app = await startTestApp({});
});
afterEach(() => {
  delete process.env.MAINTENANCE_MODE;
});
afterAll(async () => {
  await app.close();
});

describe('maintenance mode', () => {
  it('reads off, api and full, and treats anything unknown as full', () => {
    expect(maintenanceMode({})).toBe('off');
    expect(maintenanceMode({ MAINTENANCE_MODE: 'off' })).toBe('off');
    expect(maintenanceMode({ MAINTENANCE_MODE: 'API' })).toBe('api');
    expect(maintenanceMode({ MAINTENANCE_MODE: 'full' })).toBe('full');
    expect(maintenanceMode({ MAINTENANCE_MODE: 'of' })).toBe('full');
  });

  it('api: members and staff get 503 with the message; webhooks and health checks still answer', async () => {
    const m = await registerMember(app, {});
    expect((await m.client.get<Body>('/api/me')).status).toBe(200);
    process.env.MAINTENANCE_MODE = 'api';
    const blocked = await m.client.get<Body>('/api/me');
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe('maintenance');
    expect((await app.client().post<Body>('/api/auth/login', { identifier: 'x', password: 'y' })).status).toBe(503);
    // The webhook reaches its handler (which refuses the unsigned body), not the maintenance answer.
    const hook = await app.client().post<Body>('/api/webhooks/livepay', {});
    expect(hook.status).not.toBe(503);
    expect((await app.client().get<Body>('/healthz')).status).toBe(200);
  });

  it('full: webhooks get 503 too, and the jobs function does nothing', async () => {
    process.env.MAINTENANCE_MODE = 'full';
    expect((await app.client().post<Body>('/api/webhooks/livepay', {})).status).toBe(503);
    expect((await app.client().post<Body>('/api/webhooks/resend', {})).status).toBe(503);
    expect(await jobsHandler({ job: 'reconciliation' })).toEqual({ job: 'maintenance', ran: false });
    delete process.env.MAINTENANCE_MODE;
    expect((await app.client().get<Body>('/healthz')).status).toBe(200);
  });
});
