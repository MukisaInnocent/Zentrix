import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { attachment, createProductFiles, S3ProductFiles } from '../../src/providers/product-files.js';

// Signed S3 links for shop files. Signing needs no network.
const s3 = new S3Client({ region: 'eu-west-1', requestChecksumCalculation: 'WHEN_REQUIRED', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example' } });
const files = new S3ProductFiles('shop-bucket', s3);

describe('shop file links', () => {
  it('signs the exact size into an upload link and no checksum of an empty body', async () => {
    const url = new URL(await files.uploadUrl('uploads/u/1', 1234));
    expect(url.host).toBe('shop-bucket.s3.eu-west-1.amazonaws.com');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('1800');
    expect([...url.searchParams.keys()].some(k => /checksum/i.test(k))).toBe(false);
  });

  it('downloads as an attachment, for 1 minute', async () => {
    const url = new URL(await files.downloadUrl('files/1', 'My guide.pdf'));
    expect(url.searchParams.get('response-content-disposition')).toBe(`attachment; filename="My guide.pdf"; filename*=UTF-8''My%20guide.pdf`);
    expect(url.searchParams.get('response-content-type')).toBe('application/octet-stream');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
  });

  it('keeps quotes and line breaks in a file name out of the header', () => {
    expect(attachment('a"b\r\nX: é.pdf')).toBe(`attachment; filename="a_b__X: _.pdf"; filename*=UTF-8''a%22b%0D%0AX%3A%20%C3%A9.pdf`);
  });

  it('uses the bucket when one is set', () => {
    const config = loadConfig({ APP_MODE: 'test', NODE_ENV: 'test', DATABASE_URL: 'postgres://x@localhost/x', CSRF_SECRET: 'x'.repeat(32), DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), PUBLIC_ORIGIN: 'http://localhost:3000', PRODUCTS_S3_BUCKET: 'shop-bucket' });
    expect(createProductFiles(config)).toBeInstanceOf(S3ProductFiles);
    expect(createProductFiles({ ...config, productsS3Bucket: null, appMode: 'live' })).toBeNull();
  });
});
