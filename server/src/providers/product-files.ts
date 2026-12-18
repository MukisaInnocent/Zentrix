import { createHmac } from 'node:crypto';
import { copyFile, mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import express, { Router } from 'express';
import type { Config } from '../config/env.js';
import { safeEqual } from '../lib/crypto.js';
import { forbidden, notFound } from '../lib/errors.js';
import { DATA_DIR } from '../lib/paths.js';

// Files members sell in the shop (owner, 2026-12-18). The browser sends and fetches them with short-lived signed links,
// so on AWS they go straight to a private S3 bucket and never through the API (API Gateway takes 10 MB at most). An
// upload lands under uploads/ and is copied to files/ when the product is saved: the upload link stays usable for a
// while, and must not be able to replace a file staff have already approved.

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const UPLOAD_SECONDS = 30 * 60;
// Only the start of a download has to fall inside this time.
const DOWNLOAD_SECONDS = 60;
// Every file is stored and served as plain bytes for download, so a browser never runs or displays one.
export const UPLOAD_TYPE = 'application/octet-stream';

export interface ProductFiles {
  uploadUrl(key: string, size: number): Promise<string>;
  // The size and first bytes of a stored file, or null when there is none.
  inspect(key: string): Promise<{ size: number; head: Buffer } | null>;
  copy(from: string, to: string): Promise<void>;
  remove(key: string): Promise<void>;
  downloadUrl(key: string, fileName: string): Promise<string>;
}

export function attachment(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export class S3ProductFiles implements ProductFiles {
  private readonly s3: S3Client;
  constructor(private readonly bucket: string, client?: S3Client) {
    // WHEN_REQUIRED: otherwise the SDK signs the checksum of an empty body into the link and every upload fails.
    this.s3 = client ?? new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' });
  }

  uploadUrl(key: string, size: number): Promise<string> {
    const command = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: UPLOAD_TYPE, ContentLength: size });
    return getSignedUrl(this.s3, command, { expiresIn: UPLOAD_SECONDS, signableHeaders: new Set(['host', 'content-type', 'content-length']) });
  }

  async inspect(key: string): Promise<{ size: number; head: Buffer } | null> {
    try {
      const info = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      const size = info.ContentLength ?? 0;
      if (size === 0) return { size, head: Buffer.alloc(0) };
      const start = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: 'bytes=0-15' }));
      return { size, head: Buffer.from(await start.Body!.transformToByteArray()) };
    } catch (err) {
      if (['NotFound', 'NoSuchKey'].includes((err as { name?: string }).name ?? '')) return null;
      throw err;
    }
  }

  async copy(from: string, to: string): Promise<void> {
    await this.s3.send(new CopyObjectCommand({ Bucket: this.bucket, CopySource: `${this.bucket}/${from}`, Key: to }));
  }

  async remove(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  downloadUrl(key: string, fileName: string): Promise<string> {
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentDisposition: attachment(fileName), ResponseContentType: UPLOAD_TYPE });
    return getSignedUrl(this.s3, command, { expiresIn: DOWNLOAD_SECONDS });
  }
}

const LOCAL_PATH = '/api/product-files';
const KEY = /^(uploads\/[0-9a-f-]{36}|files)\/[0-9a-f-]{36}$/;

// Local development and tests: files on disk, behind links signed by this server.
export class LocalProductFiles implements ProductFiles {
  constructor(private readonly dir: string, private readonly secret: string) {}

  file(key: string): string {
    if (!KEY.test(key)) throw notFound();
    return path.join(this.dir, ...key.split('/'));
  }

  private signature(op: string, key: string, expires: string, detail: string): string {
    return createHmac('sha256', this.secret).update(['product-file', op, key, expires, detail].join('\n')).digest('base64url');
  }

  private link(op: string, key: string, seconds: number, detail: string): string {
    const expires = String(Math.floor(Date.now() / 1000) + seconds);
    return `${LOCAL_PATH}?${new URLSearchParams({ op, key, expires, detail, sig: this.signature(op, key, expires, detail) }).toString()}`;
  }

  check(op: string, query: Record<string, unknown>): { key: string; detail: string } {
    const text = (name: string) => (typeof query[name] === 'string' ? query[name] : '');
    const [key, expires, detail] = [text('key'), text('expires'), text('detail')];
    const good = safeEqual(Buffer.from(text('sig')), Buffer.from(this.signature(op, key, expires, detail)));
    if (!good || Number(expires) * 1000 < Date.now()) throw forbidden('shop.link_expired', 'This link has expired. Please try again.');
    return { key, detail };
  }

  uploadUrl(key: string, size: number): Promise<string> {
    return Promise.resolve(this.link('put', key, UPLOAD_SECONDS, String(size)));
  }

  async save(key: string, data: Buffer): Promise<void> {
    await mkdir(path.dirname(this.file(key)), { recursive: true });
    await writeFile(this.file(key), data);
  }

  async inspect(key: string): Promise<{ size: number; head: Buffer } | null> {
    try {
      const { size } = await stat(this.file(key));
      const handle = await open(this.file(key), 'r');
      try {
        const head = Buffer.alloc(Math.min(size, 16));
        await handle.read(head, 0, head.length, 0);
        return { size, head };
      } finally {
        await handle.close();
      }
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return null;
      throw err;
    }
  }

  async copy(from: string, to: string): Promise<void> {
    await mkdir(path.dirname(this.file(to)), { recursive: true });
    await copyFile(this.file(from), this.file(to));
  }

  async remove(key: string): Promise<void> {
    await rm(this.file(key), { force: true });
  }

  downloadUrl(key: string, fileName: string): Promise<string> {
    return Promise.resolve(this.link('get', key, DOWNLOAD_SECONDS, fileName));
  }

  // Plays the part of S3: the signature is the only check, as with a real signed link.
  router(): Router {
    const router = Router();
    router.put('/', (req, _res, next) => {
      this.check('put', req.query);
      next();
    }, express.raw({ type: () => true, limit: MAX_FILE_BYTES }), async (req, res) => {
      const { key, detail } = this.check('put', req.query);
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (data.length !== Number(detail)) throw forbidden('shop.link_expired', 'The file does not match this upload link.');
      await this.save(key, data);
      res.status(200).end();
    });
    router.get('/', (req, res) => {
      const { key, detail } = this.check('get', req.query);
      // dotfiles: the development folder is .data.
      res.sendFile(this.file(key), { dotfiles: 'allow', headers: { 'Content-Disposition': attachment(detail), 'Content-Type': UPLOAD_TYPE, 'Cache-Control': 'no-store' } });
    });
    return router;
  }
}

// Null in live mode without a bucket: the shop then says uploads are not open yet instead of losing files.
export function createProductFiles(config: Config): ProductFiles | null {
  if (config.productsS3Bucket) return new S3ProductFiles(config.productsS3Bucket);
  if (config.appMode === 'live') return null;
  return new LocalProductFiles(path.join(config.nodeEnv === 'test' ? tmpdir() : DATA_DIR, 'pexerearn-product-files'), config.csrfSecret);
}
