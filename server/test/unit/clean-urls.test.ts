import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The CloudFront viewer-request function (infra/terraform/modules/pexa/clean-urls.js), run as CloudFront would.
/* eslint-disable @typescript-eslint/no-explicit-any */
const code = readFileSync(path.resolve(__dirname, '../../../infra/terraform/modules/pexa/clean-urls.js'), 'utf8');
const sandbox: { handler?: (event: unknown) => any } = {};
runInNewContext(`${code}\nthis.handler = handler;`, sandbox);
const run = (host: string, uri: string, querystring: Record<string, any> = {}) =>
  sandbox.handler!({ request: { uri, querystring, headers: { host: { value: host } } } });

describe('clean-urls CloudFront function', () => {
  it('serves /name from name.html and moves .html links to the clean address', () => {
    expect(run('pexerearn.com', '/register').uri).toBe('/register.html');
    expect(run('pexerearn.com', '/css/app.css').uri).toBe('/css/app.css');
    const moved = run('pexerearn.com', '/register.html', { ref: { value: 'alice' } });
    expect(moved.statusCode).toBe(301);
    expect(moved.headers.location.value).toBe('/register?ref=alice');
  });

  it('moves www to the bare domain with the path and the invite query kept (owner, 2026-11-30)', () => {
    const r = run('www.pexerearn.com', '/register', { ref: { value: 'alice' } });
    expect(r.statusCode).toBe(301);
    expect(r.headers.location.value).toBe('https://pexerearn.com/register?ref=alice');
    expect(run('www.pexerearn.com', '/').headers.location.value).toBe('https://pexerearn.com/');
  });
});
