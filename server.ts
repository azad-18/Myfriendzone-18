import 'dotenv/config';
import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import https from 'https';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createServer as createViteServer } from 'vite';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { CustomFile } from 'telegram/client/uploads.js';

// Prioritize IPv4 and disable happy-eyeballs IPv6 stall so outbound requests connect quickly
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}

const PORT = 3000;
const VAULT_TMP_DIR = path.resolve('/tmp/myfriendzone-vault');
const ADMIN_EMAIL = 'azad.01813k@gmail.com';
const MAX_SINGLE_UPLOAD_BYTES = 32 * 1024 * 1024; // 32MB
const MAX_CHUNK_BYTES = 16 * 1024 * 1024; // 16MB per chunk
const MAX_TOTAL_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2GB
const MEDIA_TOKEN_TTL_SEC = 1800; // 30 minutes

if (!fs.existsSync(VAULT_TMP_DIR)) {
  fs.mkdirSync(VAULT_TMP_DIR, { recursive: true });
}

// Load Firebase project config from firebase-applet-config.json (with env overrides)
interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

const firebaseAppletConfig: FirebaseAppletConfig = (() => {
  try {
    const raw = fs.readFileSync(
      path.join(process.cwd(), 'firebase-applet-config.json'),
      'utf-8'
    );
    return JSON.parse(raw) as FirebaseAppletConfig;
  } catch {
    return { projectId: '', firestoreDatabaseId: '(default)' };
  }
})();

const FIREBASE_PROJECT_ID =
  (process.env.VITE_FIREBASE_PROJECT_ID || '').trim() ||
  firebaseAppletConfig.projectId;
const FIRESTORE_DATABASE_ID =
  (process.env.VITE_FIREBASE_DATABASE_ID || '').trim() ||
  firebaseAppletConfig.firestoreDatabaseId ||
  '(default)';

// HMAC secret for short-lived scoped media stream URLs (per-process random fallback if unset)
const MEDIA_SIGNING_SECRET = (() => {
  const envSecret = (process.env.MEDIA_SIGNING_SECRET || '').trim();
  if (envSecret && envSecret.length >= 32 && !envSecret.startsWith('YOUR_')) {
    return envSecret;
  }
  return crypto.randomBytes(32).toString('hex');
})();

// Prevent transient upstream socket resets or aborted client streams from crashing the server
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection (guarded):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception (guarded):', err);
});

// Strict path confinement inside VAULT_TMP_DIR
function safeVaultPath(fileName: string): string {
  const sanitized = String(fileName || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new Error('Invalid vault file path');
  }
  const resolved = path.resolve(VAULT_TMP_DIR, sanitized);
  if (!resolved.startsWith(VAULT_TMP_DIR + path.sep)) {
    throw new Error('Path traversal rejected');
  }
  return resolved;
}

// Cached IPv4 lookup for api.telegram.org
let cachedTelegramIpv4 = '149.154.167.220';
dns.lookup('api.telegram.org', { family: 4 }, (err, address) => {
  if (!err && address) {
    cachedTelegramIpv4 = address;
  }
});

// Persistent IPv4-Only TLS Keep-Alive Agent for api.telegram.org
const telegramHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  family: 4,
  maxSockets: 64,
  maxFreeSockets: 32,
  timeout: 60000,
  lookup: (hostname, _options, callback) => {
    if (hostname === 'api.telegram.org' && cachedTelegramIpv4) {
      callback(null, cachedTelegramIpv4, 4);
      return;
    }
    dns.lookup(hostname, { family: 4 }, callback);
  },
});

telegramHttpsAgent.on('free', (socket) => {
  try {
    socket.setNoDelay(true);
  } catch {}
});

// Telegram Private Channel Credentials — Strictly loaded from server environment variables
function getTelegramBotToken(): string {
  const val = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (val && !val.startsWith('YOUR_')) return val;
  return '';
}

function getTelegramChatId(): string {
  const val = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!val || val.startsWith('YOUR_')) return '';
  if (val.startsWith('-100')) return val;
  if (val.startsWith('100') && val.length >= 12) return `-${val}`;
  if (/^\d{9,11}$/.test(val)) return `-100${val}`;
  return val;
}

function getTelegramApiId(): number {
  const raw = (process.env.TELEGRAM_API_ID || '').trim();
  const parsed = Number(raw);
  if (raw && !raw.startsWith('YOUR_') && Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return 0;
}

function getTelegramApiHash(): string {
  const val = (process.env.TELEGRAM_API_HASH || '').trim();
  if (val && !val.startsWith('YOUR_')) return val;
  return '';
}

function isTelegramConfigured(): boolean {
  return Boolean(getTelegramBotToken() && getTelegramChatId());
}

function isGramJsConfigured(): boolean {
  return Boolean(
    getTelegramBotToken() &&
      getTelegramChatId() &&
      getTelegramApiId() > 0 &&
      getTelegramApiHash()
  );
}

// ============================================================================
// Firebase Auth ID Token Verification (RS256 via Google Public X.509 Certs)
// No Admin IAM role required — works on Starter Tier & User-Owned projects.
// ============================================================================
const GOOGLE_SECURETOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts: { certs: Record<string, string>; expiresAt: number } | null =
  null;

function fetchGoogleCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedCerts && cachedCerts.expiresAt > now) {
    return Promise.resolve(cachedCerts.certs);
  }
  return new Promise((resolve, reject) => {
    const req = https.get(GOOGLE_SECURETOKEN_CERTS_URL, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            reject(new Error(`Cert fetch failed (${res.statusCode})`));
            return;
          }
          const certs = JSON.parse(
            Buffer.concat(chunks).toString('utf-8')
          ) as Record<string, string>;
          const cc = String(res.headers['cache-control'] || '');
          const maxAgeMatch = cc.match(/max-age=(\d+)/i);
          const ttlMs = maxAgeMatch
            ? Math.max(60, Number(maxAgeMatch[1])) * 1000
            : 3600 * 1000;
          cachedCerts = { certs, expiresAt: Date.now() + ttlMs };
          resolve(certs);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error('Google cert fetch timed out'));
    });
  });
}

function decodeBase64UrlJson<T = Record<string, any>>(segment: string): T {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  const padded = pad ? normalized + '='.repeat(4 - pad) : normalized;
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf-8')) as T;
}

interface VerifiedUser {
  uid: string;
  email: string;
  isAdmin: boolean;
  rawToken: string;
}

async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedUser> {
  if (!FIREBASE_PROJECT_ID) {
    throw new Error('Firebase project ID is not configured');
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed auth token');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token algorithm');
  }

  let certs = await fetchGoogleCerts();
  let certPem = certs[header.kid];
  if (!certPem) {
    // Force refresh once in case Google rotated keys
    cachedCerts = null;
    certs = await fetchGoogleCerts();
    certPem = certs[header.kid];
  }
  if (!certPem) {
    throw new Error('Unknown token signing key');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();

  const sigNorm = signatureB64.replace(/-/g, '+').replace(/_/g, '/');
  const sigPad = sigNorm.length % 4 ? sigNorm + '='.repeat(4 - (sigNorm.length % 4)) : sigNorm;
  const sigBuf = Buffer.from(sigPad, 'base64');

  if (!verifier.verify(certPem, sigBuf)) {
    throw new Error('Invalid token signature');
  }

  const payload = decodeBase64UrlJson<{
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
  }>(payloadB64);

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;

  if (payload.aud !== FIREBASE_PROJECT_ID) {
    throw new Error('Invalid token audience');
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error('Invalid token issuer');
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    throw new Error('Missing token subject');
  }
  if (!payload.exp || payload.exp <= nowSec) {
    throw new Error('Auth token expired');
  }
  if (payload.iat && payload.iat > nowSec + 300) {
    throw new Error('Auth token issued in the future');
  }
  if (!payload.email || payload.email_verified !== true) {
    throw new Error('Verified email required');
  }

  const email = payload.email.trim().toLowerCase();
  return {
    uid: payload.sub,
    email,
    isAdmin: email === ADMIN_EMAIL,
    rawToken: idToken,
  };
}

// Query Firestore REST API using the caller's own verified Firebase ID token
// so Firestore security rules are strictly enforced without needing Admin IAM.
function firestoreRestGetDocument(
  collectionName: string,
  docId: string,
  bearerToken: string
): Promise<{ status: number; fields?: Record<string, any> }> {
  return new Promise((resolve) => {
    const dbPath = `/v1/projects/${encodeURIComponent(
      FIREBASE_PROJECT_ID
    )}/databases/${encodeURIComponent(
      FIRESTORE_DATABASE_ID
    )}/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(
      docId
    )}`;

    const req = https.request(
      {
        hostname: 'firestore.googleapis.com',
        port: 443,
        path: dbPath,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Accept: 'application/json',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode || 500;
          if (status !== 200) {
            resolve({ status });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            resolve({ status: 200, fields: parsed?.fields || {} });
          } catch {
            resolve({ status: 500 });
          }
        });
      }
    );

    req.on('error', () => resolve({ status: 503 }));
    req.setTimeout(8000, () => {
      req.destroy();
      resolve({ status: 504 });
    });
    req.end();
  });
}

function readFsString(fields: Record<string, any> | undefined, key: string): string {
  const val = fields?.[key];
  return typeof val?.stringValue === 'string' ? val.stringValue : '';
}

function readFsNumber(fields: Record<string, any> | undefined, key: string): number {
  const val = fields?.[key];
  if (val?.integerValue !== undefined) return Number(val.integerValue);
  if (val?.doubleValue !== undefined) return Number(val.doubleValue);
  return 0;
}

// Short-lived cache for whitelist checks (60s) to avoid hitting Firestore REST on every chunk
const whitelistCache = new Map<string, { allowed: boolean; expiresAt: number }>();

async function isUserWhitelistedServer(user: VerifiedUser): Promise<boolean> {
  if (user.isAdmin) return true;
  const cacheKey = `${user.uid}:${user.email}`;
  const cached = whitelistCache.get(cacheKey);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.allowed;
  }

  const res = await firestoreRestGetDocument(
    'allowed_users',
    user.email,
    user.rawToken
  );
  const allowed = res.status === 200;
  // Cache positive results for 60s, negative results for 10s
  whitelistCache.set(cacheKey, {
    allowed,
    expiresAt: now + (allowed ? 60_000 : 10_000),
  });
  return allowed;
}

async function authenticateRequest(
  req: express.Request
): Promise<VerifiedUser | null> {
  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    return await verifyFirebaseIdToken(token);
  } catch {
    return null;
  }
}

interface AuthedRequest extends express.Request {
  vaultUser?: VerifiedUser;
}

async function requireWhitelistedUser(
  req: AuthedRequest,
  res: express.Response,
  next: express.NextFunction
) {
  const user = await authenticateRequest(req);
  if (!user) {
    res.status(401).json({ ok: false, error: 'Authentication required' });
    return;
  }
  const allowed = await isUserWhitelistedServer(user);
  if (!allowed) {
    res
      .status(403)
      .json({ ok: false, error: 'Access restricted to approved circle members' });
    return;
  }
  req.vaultUser = user;
  next();
}

// ============================================================================
// Scoped Short-Lived HMAC Media Stream Tokens (for <img>, <video>, <a>)
// ============================================================================
function mintMediaStreamToken(params: {
  fileId: string;
  messageId: number;
  uid: string;
  ttlSec?: number;
}): string {
  const payload = {
    f: params.fileId,
    m: Math.max(0, Math.floor(params.messageId || 0)),
    u: params.uid,
    e: Math.floor(Date.now() / 1000) + (params.ttlSec || MEDIA_TOKEN_TTL_SEC),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf-8').toString(
    'base64url'
  );
  const sig = crypto
    .createHmac('sha256', MEDIA_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyMediaStreamToken(
  token: string,
  expectedFileId: string
): { fileId: string; messageId: number; uid: string } | null {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  if (!payloadB64 || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', MEDIA_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf-8');
  const b = Buffer.from(expectedSig, 'utf-8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf-8')
    ) as { f?: string; m?: number; u?: string; e?: number };
    const nowSec = Math.floor(Date.now() / 1000);
    if (!parsed.e || parsed.e <= nowSec) return null;
    if (!parsed.f || parsed.f !== expectedFileId) return null;
    if (!parsed.u) return null;
    return {
      fileId: parsed.f,
      messageId: Math.max(0, Number(parsed.m || 0)),
      uid: parsed.u,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// In-Memory Sliding Window Rate Limiter
// ============================================================================
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function createRateLimiter(maxRequests: number, windowMs: number, keyPrefix: string) {
  return (
    req: AuthedRequest,
    res: express.Response,
    next: express.NextFunction
  ) => {
    const now = Date.now();
    const id =
      req.vaultUser?.uid ||
      req.ip ||
      String(req.headers['x-forwarded-for'] || 'unknown')
        .split(',')[0]
        .trim();
    const key = `${keyPrefix}:${id}`;
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      res.status(429).json({
        ok: false,
        error: 'Too many requests. Please slow down briefly.',
      });
      return;
    }
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (v.resetAt <= now) rateBuckets.delete(k);
  }
}, 60_000).unref();

// ============================================================================
// Concurrency Semaphore for GramJS MTProto Downloads (Prevents Flood / Drops)
// ============================================================================
class ConcurrencySemaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const gramJsDownloadSemaphore = new ConcurrencySemaphore(3);

// ============================================================================
// Magic-Byte & Extension MIME Detector (Prevents broken <img> octet-stream)
// ============================================================================
function detectMimeFromBuffer(buf: Buffer, hintName = ''): string {
  if (buf && buf.length >= 12) {
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    // PNG: 89 50 4E 47
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return 'image/png';
    }
    // WebP: RIFF....WEBP
    if (
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return 'image/webp';
    }
    // GIF: GIF87a / GIF89a
    if (buf.toString('ascii', 0, 4) === 'GIF8') {
      return 'image/gif';
    }
    // PDF: %PDF
    if (buf.toString('ascii', 0, 4) === '%PDF') {
      return 'application/pdf';
    }
    // WebM / Matroska: 1A 45 DF A3
    if (
      buf[0] === 0x1a &&
      buf[1] === 0x45 &&
      buf[2] === 0xdf &&
      buf[3] === 0xa3
    ) {
      return 'video/webm';
    }
    // ISO Base Media (MP4 / MOV / HEIC / AVIF): ....ftyp
    if (buf.toString('ascii', 4, 8) === 'ftyp') {
      const brand = buf.toString('ascii', 8, 12).toLowerCase();
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
      if (brand === 'heic' || brand === 'mif1') return 'image/heic';
      return 'video/mp4';
    }
    // MP3: ID3 or sync frame
    if (
      buf.toString('ascii', 0, 3) === 'ID3' ||
      (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
    ) {
      return 'audio/mpeg';
    }
    // ZIP / APK
    if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
      return hintName.toLowerCase().endsWith('.apk')
        ? 'application/vnd.android.package-archive'
        : 'application/zip';
    }
  }

  const lower = hintName.toLowerCase();
  if (/\.(jpg|jpeg)\b/.test(lower)) return 'image/jpeg';
  if (/\.png\b/.test(lower)) return 'image/png';
  if (/\.webp\b/.test(lower)) return 'image/webp';
  if (/\.gif\b/.test(lower)) return 'image/gif';
  if (/\.(mp4|m4v|mov)\b/.test(lower) || lower.includes('vid-')) return 'video/mp4';
  if (/\.webm\b/.test(lower)) return 'video/webm';
  if (/\.pdf\b/.test(lower)) return 'application/pdf';
  if (/\.mp3\b/.test(lower)) return 'audio/mpeg';
  if (/\.zip\b/.test(lower)) return 'application/zip';
  if (/\.apk\b/.test(lower)) return 'application/vnd.android.package-archive';
  return 'application/octet-stream';
}

function detectMimeFromFileHeader(filePath: string, hintName = ''): string {
  try {
    const hdr = Buffer.alloc(16);
    const fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, hdr, 0, 16, 0);
    fs.closeSync(fd);
    return detectMimeFromBuffer(hdr.subarray(0, bytesRead), hintName);
  } catch {
    return detectMimeFromBuffer(Buffer.alloc(0), hintName);
  }
}

interface VaultCacheMeta {
  fileId: string;
  telegramFileId?: string;
  messageId?: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  filePath: string;
  createdAt: number;
  ownerUid?: string;
  ownerEmail?: string;
  visibility?: 'group' | 'personal';
}

// Track chunked upload session ownership so users can only append to their own sessions
const chunkSessionOwners = new Map<string, { uid: string; createdAt: number }>();

// Track in-flight background Telegram deliveries
const pendingChannelDeliveries = new Map<
  string,
  Promise<{ fileId: string; messageId: number }>
>();

// Track deduplicated in-flight media & thumbnail downloads from Telegram
const inFlightDiskDownloads = new Map<string, Promise<boolean>>();
const inFlightThumbDownloads = new Map<string, Promise<boolean>>();

// Built-in catalog of existing Telegram group channel items
const KNOWN_VAULT_FILES: Record<
  string,
  {
    telegramFileId: string;
    messageId: number;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    title?: string;
    createdAtSec?: number;
  }
> = {
  tgmsg_3_1793594475409: {
    telegramFileId:
      'AgACAgUAAyEGAAMBC3m8CQADBGroFI42yIUZo02bK0XvXXyqq3KEAAJsE2sbngRAVxddd4jkyMMyAQADAgADdwADPQQ',
    messageId: 3,
    fileName: 'Screenshot_2026_11_02_09_34_01_31_40deb401b9ffe8e1df2f1cc5ba480b12.jpg',
    title: 'Screenshot_2026-11-02-09-34-01-31_40deb401b9ffe8e1df2f1cc5ba480b12',
    mimeType: 'image/jpeg',
    sizeBytes: 403445,
    createdAtSec: 1793594475,
  },
  tg_local_1793594057_07b1ib: {
    telegramFileId:
      'AgACAgUAAyEGAAMBC3m8CQADBGroFI42yIUZo02bK0XvXXyqq3KEAAJsE2sbngRAVxddd4jkyMMyAQADAgADdwADPQQ',
    messageId: 8,
    fileName: 'IMG20261031125328.webp',
    title: 'IMG20261031125328',
    mimeType: 'image/webp',
    sizeBytes: 41880,
    createdAtSec: 1793594659,
  },
  tgfast_1793597607041_w8gvgr: {
    telegramFileId: 'tgmsg_17_1793597775541',
    messageId: 17,
    fileName: 'NetMirror.apk',
    title: 'NetMirror.apk',
    mimeType: 'application/vnd.android.package-archive',
    sizeBytes: 51497296,
    createdAtSec: 1793597775,
  },
  tgfast_1793598132616_omhcj7: {
    telegramFileId: 'tgmsg_18_1793598800956',
    messageId: 18,
    fileName: 'VID-20260925-WA0041.mp4',
    title: 'VID-20260925-WA0041',
    mimeType: 'video/mp4',
    sizeBytes: 79052911,
    createdAtSec: 1793598800,
  },
  tgmsg_18_1793598800000: {
    telegramFileId: 'tgmsg_18_1793598800956',
    messageId: 18,
    fileName: 'VID-20260925-WA0041.mp4',
    title: 'VID-20260925-WA0041',
    mimeType: 'video/mp4',
    sizeBytes: 79052911,
    createdAtSec: 1793598800,
  },
  tgfast_1793598132628_ws4kyg: {
    telegramFileId: 'tgmsg_19_1793598809686',
    messageId: 19,
    fileName: 'VID-20260925-WA0043.mp4',
    title: 'VID-20260925-WA0043',
    mimeType: 'video/mp4',
    sizeBytes: 101817210,
    createdAtSec: 1793598809,
  },
  tgmsg_19_1793598809000: {
    telegramFileId: 'tgmsg_19_1793598809686',
    messageId: 19,
    fileName: 'VID-20260925-WA0043.mp4',
    title: 'VID-20260925-WA0043',
    mimeType: 'video/mp4',
    sizeBytes: 101817210,
    createdAtSec: 1793598809,
  },
  tgmsg_20_1793734598000: {
    telegramFileId: 'tgmsg_20_1793734598000',
    messageId: 20,
    fileName: 'IMG_20261012_205529.jpg',
    title: 'IMG_20261012_205529',
    mimeType: 'image/jpeg',
    sizeBytes: 122205,
    createdAtSec: 1793734598,
  },
  tgmsg_21_1793734600000: {
    telegramFileId: 'tgmsg_21_1793734600000',
    messageId: 21,
    fileName: 'IMG-20261015-WA0062.jpg',
    title: 'IMG-20261015-WA0062',
    mimeType: 'image/jpeg',
    sizeBytes: 197987,
    createdAtSec: 1793734600,
  },
  tgmsg_22_1793734601000: {
    telegramFileId: 'tgmsg_22_1793734601000',
    messageId: 22,
    fileName: 'IMG_20261012_205627.jpg',
    title: 'IMG_20261012_205627',
    mimeType: 'image/jpeg',
    sizeBytes: 155661,
    createdAtSec: 1793734601,
  },
  tgmsg_23_1793734601000: {
    telegramFileId: 'tgmsg_23_1793734601000',
    messageId: 23,
    fileName: 'IMG_20261012_173454.jpg',
    title: 'IMG_20261012_173454',
    mimeType: 'image/jpeg',
    sizeBytes: 209023,
    createdAtSec: 1793734601,
  },
  tgmsg_26_1793781734000: {
    telegramFileId: 'tgmsg_26_1793781734000',
    messageId: 26,
    fileName: 'HC Verma_Physics [Volume (1)].pdf',
    title: 'HC Verma_Physics [Volume (1)]',
    mimeType: 'application/pdf',
    sizeBytes: 7311161,
    createdAtSec: 1793781734,
  },
  tgmsg_27_1793784464000: {
    telegramFileId: 'tgmsg_27_1793784464000',
    messageId: 27,
    fileName: 'IMG20260411181530.jpg',
    title: 'IMG20260411181530',
    mimeType: 'image/jpeg',
    sizeBytes: 204615,
    createdAtSec: 1793784464,
  },
  tgmsg_28_1793784468000: {
    telegramFileId: 'tgmsg_28_1793784468000',
    messageId: 28,
    fileName: 'Riyan_20260411_200703_Sunset_Glow_HD.jpg',
    title: 'Riyan_20260411_200703_🏖️Sunset Glow HD (LMC17) by Riyan',
    mimeType: 'image/jpeg',
    sizeBytes: 332437,
    createdAtSec: 1793784468,
  },
  tgmsg_29_1793784470000: {
    telegramFileId: 'tgmsg_29_1793784470000',
    messageId: 29,
    fileName: 'Riyan_20260410_214940_Sunset_Glow_HD.jpg',
    title: 'Riyan_20260410_214940_🏖️Sunset Glow HD (LMC17) by Riyan',
    mimeType: 'image/jpeg',
    sizeBytes: 321137,
    createdAtSec: 1793784470,
  },
  tgmsg_30_1793784471000: {
    telegramFileId: 'tgmsg_30_1793784471000',
    messageId: 30,
    fileName: 'Riyan_20260411_193036_Sunset_Glow_HD.jpg',
    title: 'Riyan_20260411_193036_🏖️Sunset Glow HD (LMC17) by Riyan',
    mimeType: 'image/jpeg',
    sizeBytes: 432789,
    createdAtSec: 1793784471,
  },
  tgmsg_31_1793784471000: {
    telegramFileId: 'tgmsg_31_1793784471000',
    messageId: 31,
    fileName: 'Riyan_20260411_195633_Sunset_Glow_HD.jpg',
    title: 'Riyan_20260411_195633_🏖️Sunset Glow HD (LMC17) by Riyan',
    mimeType: 'image/jpeg',
    sizeBytes: 384087,
    createdAtSec: 1793784471,
  },
  tgmsg_32_1794323804000: {
    telegramFileId: 'tgmsg_32_1794323804000',
    messageId: 32,
    fileName: 'ihga1dd.zip',
    title: 'Hindi book',
    mimeType: 'application/zip',
    sizeBytes: 31991133,
    createdAtSec: 1794323804,
  },
  tgmsg_33_1794369657000: {
    telegramFileId: 'tgmsg_33_1794369657000',
    messageId: 33,
    fileName: 'Fahim_Imad___Peace..___Instagram.mp3',
    title: 'Fahim_Imad___Peace..___Instagram',
    mimeType: 'audio/mpeg',
    sizeBytes: 596599,
    createdAtSec: 1794369657,
  },
};

const DELETED_MESSAGES_PATH = safeVaultPath('deleted-messages.json');
const deletedChannelMessageIds = new Set<number>([17]);
try {
  if (fs.existsSync(DELETED_MESSAGES_PATH)) {
    const arr = JSON.parse(fs.readFileSync(DELETED_MESSAGES_PATH, 'utf-8'));
    if (Array.isArray(arr)) {
      for (const id of arr) {
        if (typeof id === 'number') deletedChannelMessageIds.add(id);
      }
    }
  }
} catch {}

function markChannelMessageDeleted(msgId: number) {
  if (!msgId || msgId <= 0) return;
  deletedChannelMessageIds.add(msgId);
  try {
    fs.writeFileSync(
      DELETED_MESSAGES_PATH,
      JSON.stringify(Array.from(deletedChannelMessageIds))
    );
  } catch {}
}

// Cache resolved Telegram channel message objects for 20 minutes
const channelMessageCache = new Map<
  number,
  { msg: any; expiresAt: number }
>();

// Cache resolved Telegram getFile paths for 45 minutes
const telegramFilePathCache = new Map<
  string,
  { filePath: string; expiresAt: number }
>();

// Periodic cleanup of stale .part_* files & excess disk cache
function startStaleTempCleanup() {
  const cleanup = () => {
    try {
      const now = Date.now();
      const entries = fs.readdirSync(VAULT_TMP_DIR);
      const cachedFiles: Array<{ fullPath: string; mtimeMs: number; size: number }> = [];
      let totalSize = 0;

      for (const name of entries) {
        if (name === 'gramjs_bot.session' || name === 'deleted-messages.json') {
          continue;
        }
        const fullPath = safeVaultPath(name);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        // Delete abandoned .part_ files older than 1 hour
        if (name.includes('.part_') && now - stat.mtimeMs > 60 * 60 * 1000) {
          try {
            fs.unlinkSync(fullPath);
          } catch {}
          continue;
        }
        totalSize += stat.size;
        cachedFiles.push({ fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      }

      // Prune oldest cached blobs if temp dir exceeds 1.5GB
      const MAX_CACHE_BYTES = 1.5 * 1024 * 1024 * 1024;
      if (totalSize > MAX_CACHE_BYTES) {
        cachedFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const item of cachedFiles) {
          if (totalSize <= MAX_CACHE_BYTES * 0.8) break;
          if (item.fullPath.endsWith('.meta.json')) continue;
          try {
            fs.unlinkSync(item.fullPath);
            totalSize -= item.size;
          } catch {}
        }
      }

      // Prune expired chunkSessionOwners entries (> 6h)
      for (const [k, v] of chunkSessionOwners.entries()) {
        if (now - v.createdAt > 6 * 60 * 60 * 1000) {
          chunkSessionOwners.delete(k);
        }
      }
    } catch {}
  };

  setInterval(cleanup, 30 * 60 * 1000).unref();
}

// Low-latency IPv4 JSON request to api.telegram.org
function telegramBotApiJson<T = any>(
  methodPath: string,
  bodyObj?: Record<string, any>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const botToken = getTelegramBotToken();
    if (!botToken) {
      reject(new Error('Telegram Bot API is not configured on the server'));
      return;
    }
    const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf-8') : null;

    const req = https.request(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/${methodPath}`,
        method: payload ? 'POST' : 'GET',
        family: 4,
        agent: telegramHttpsAgent,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': String(payload.length),
              Connection: 'keep-alive',
            }
          : {
              Connection: 'keep-alive',
            },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf-8');
            const parsed = JSON.parse(raw || '{}') as T;
            resolve(parsed);
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    req.on('socket', (socket) => {
      try {
        socket.setNoDelay(true);
      } catch {}
    });

    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`Telegram API ${methodPath} timed out`));
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

// Low-latency IPv4 Multipart Upload to api.telegram.org
function telegramBotApiPostMultipart(params: {
  method: 'sendPhoto' | 'sendVideo' | 'sendDocument';
  fieldName: 'photo' | 'video' | 'document';
  fileBuffer: Buffer;
  fileName: string;
  mimeType: string;
  chatId: string;
  caption?: string;
}): Promise<any> {
  const {
    method,
    fieldName,
    fileBuffer,
    fileName,
    mimeType,
    chatId,
    caption,
  } = params;

  return new Promise((resolve, reject) => {
    const botToken = getTelegramBotToken();
    if (!botToken || !chatId) {
      reject(new Error('Telegram storage is not configured on the server'));
      return;
    }

    const boundary = `----MFZTelegramVaultBoundary${Date.now().toString(16)}${crypto
      .randomBytes(6)
      .toString('hex')}`;

    const safeFileName = (fileName || 'vault-media')
      .replace(/["\r\n]/g, '_')
      .slice(0, 180);
    const safeMime = (mimeType || 'application/octet-stream').replace(
      /[\r\n]/g,
      ''
    );

    const headerParts: Buffer[] = [];
    const appendTextField = (name: string, value: string) => {
      headerParts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          'utf-8'
        )
      );
    };

    appendTextField('chat_id', chatId);
    if (caption) {
      appendTextField('caption', caption.slice(0, 1024));
    }
    if (method === 'sendVideo') {
      appendTextField('supports_streaming', 'true');
    }

    headerParts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${safeFileName}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
        'utf-8'
      )
    );

    const prefixBuffer = Buffer.concat(headerParts);
    const suffixBuffer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8');
    const totalLength =
      prefixBuffer.length + fileBuffer.length + suffixBuffer.length;

    const req = https.request(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${botToken}/${method}`,
        method: 'POST',
        family: 4,
        agent: telegramHttpsAgent,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalLength),
          Connection: 'keep-alive',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf-8');
            const data = JSON.parse(raw || '{}');
            if (
              res.statusCode &&
              res.statusCode >= 200 &&
              res.statusCode < 300 &&
              data?.ok &&
              data?.result
            ) {
              resolve(data.result);
            } else {
              reject(
                new Error(
                  data?.description ||
                    `Telegram Bot API ${method} failed (${res.statusCode})`
                )
              );
            }
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    req.on('socket', (socket) => {
      try {
        socket.setNoDelay(true);
      } catch {}
    });

    req.on('error', reject);
    req.setTimeout(120000, () => {
      req.destroy(new Error(`Telegram multipart ${method} timed out`));
    });

    if (totalLength <= 2 * 1024 * 1024) {
      req.end(Buffer.concat([prefixBuffer, fileBuffer, suffixBuffer]));
    } else {
      req.write(prefixBuffer);
      req.write(fileBuffer);
      req.end(suffixBuffer);
    }
  });
}

// Singleton GramJS MTProto Client for large files & MTProto streaming
let gramJsClientPromise: Promise<TelegramClient> | null = null;
const GRAMJS_SESSION_FILE = safeVaultPath('gramjs_bot.session');

async function getGramJsClient(): Promise<TelegramClient> {
  if (!isGramJsConfigured()) {
    throw new Error('Telegram MTProto credentials are not configured');
  }
  if (gramJsClientPromise) {
    try {
      const existingClient = await gramJsClientPromise;
      if (existingClient.connected) {
        return existingClient;
      }
      await existingClient.connect();
      if (existingClient.connected) {
        return existingClient;
      }
    } catch {
      gramJsClientPromise = null;
    }
  }

  gramJsClientPromise = (async () => {
    let savedSession = '';
    if (fs.existsSync(GRAMJS_SESSION_FILE)) {
      try {
        savedSession = fs.readFileSync(GRAMJS_SESSION_FILE, 'utf-8').trim();
      } catch {
        savedSession = '';
      }
    }

    const client = new TelegramClient(
      new StringSession(savedSession),
      getTelegramApiId(),
      getTelegramApiHash(),
      {
        connectionRetries: 5,
        useWSS: false,
      }
    );

    await client.start({
      botAuthToken: getTelegramBotToken(),
    });

    try {
      const saved = (client.session as unknown as { save: () => string }).save();
      const sessionStr = String(saved || '');
      if (sessionStr) {
        fs.writeFileSync(GRAMJS_SESSION_FILE, sessionStr, {
          encoding: 'utf-8',
          mode: 0o600,
        });
      }
    } catch {}

    return client;
  })().catch((err) => {
    gramJsClientPromise = null;
    throw err;
  });

  return gramJsClientPromise;
}

function extractTelegramBotApiIds(result: any): {
  fileId: string;
  messageId: number;
} {
  const messageId = Number(result?.message_id || 0);
  let fileId = '';

  if (result?.document?.file_id) {
    fileId = String(result.document.file_id);
  } else if (result?.video?.file_id) {
    fileId = String(result.video.file_id);
  } else if (Array.isArray(result?.photo) && result.photo.length > 0) {
    const largestPhoto = result.photo[result.photo.length - 1];
    fileId = String(largestPhoto?.file_id || '');
  } else if (result?.animation?.file_id) {
    fileId = String(result.animation.file_id);
  } else if (result?.audio?.file_id) {
    fileId = String(result.audio.file_id);
  } else if (result?.voice?.file_id) {
    fileId = String(result.voice.file_id);
  } else if (result?.video_note?.file_id) {
    fileId = String(result.video_note.file_id);
  }

  return { fileId, messageId };
}

async function uploadFileViaBotApi(params: {
  filePath?: string;
  fileBuffer?: Buffer;
  fileName: string;
  mimeType: string;
  caption?: string;
}): Promise<{ fileId: string; messageId: number }> {
  const { filePath, fileName, mimeType, caption } = params;
  const chatId = getTelegramChatId();
  if (!chatId) {
    throw new Error('Telegram channel ID is not configured');
  }
  const fileBuffer =
    params.fileBuffer || (filePath ? fs.readFileSync(filePath) : Buffer.alloc(0));

  const isPhoto =
    mimeType.startsWith('image/') &&
    !mimeType.includes('gif') &&
    !mimeType.includes('svg') &&
    fileBuffer.length <= 10 * 1024 * 1024;
  const isVideo = mimeType.startsWith('video/');

  const tryMethod = async (
    method: 'sendPhoto' | 'sendVideo' | 'sendDocument',
    fieldName: 'photo' | 'video' | 'document'
  ) => {
    const result = await telegramBotApiPostMultipart({
      method,
      fieldName,
      fileBuffer,
      fileName,
      mimeType,
      chatId,
      caption,
    });

    const extracted = extractTelegramBotApiIds(result);
    if (!extracted.fileId || !extracted.messageId) {
      throw new Error(`Telegram ${method} did not return a valid file_id/message_id`);
    }
    return extracted;
  };

  if (isPhoto) {
    try {
      return await tryMethod('sendPhoto', 'photo');
    } catch {
      return await tryMethod('sendDocument', 'document');
    }
  }

  if (isVideo) {
    try {
      return await tryMethod('sendVideo', 'video');
    } catch {
      return await tryMethod('sendDocument', 'document');
    }
  }

  return await tryMethod('sendDocument', 'document');
}

function extractVideoMetadataAndThumb(filePath: string): {
  durationSeconds: number;
  width: number;
  height: number;
  thumbPath: string | null;
} {
  let durationSeconds = 0;
  let width = 0;
  let height = 0;

  try {
    const stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, 'r');
    const scanBytes = Math.min(stat.size, 2 * 1024 * 1024);
    const readBuf = Buffer.alloc(scanBytes);
    const bytesRead = fs.readSync(fd, readBuf, 0, scanBytes, 0);
    let tailBuf: Buffer | null = null;
    if (stat.size > scanBytes) {
      const tailLen = Math.min(stat.size - scanBytes, 2 * 1024 * 1024);
      tailBuf = Buffer.alloc(tailLen);
      fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
    }
    fs.closeSync(fd);

    const parseAtomsFromBuf = (buf: Buffer) => {
      for (let i = 0; i < buf.length - 36; i++) {
        if (
          durationSeconds === 0 &&
          buf[i] === 0x6d &&
          buf[i + 1] === 0x76 &&
          buf[i + 2] === 0x68 &&
          buf[i + 3] === 0x64
        ) {
          const version = buf[i + 4];
          if (version === 0 && i + 24 <= buf.length) {
            const timescale = buf.readUInt32BE(i + 16);
            const duration = buf.readUInt32BE(i + 20);
            if (timescale > 0 && duration > 0 && duration / timescale < 86400) {
              durationSeconds = Math.max(1, Math.round(duration / timescale));
            }
          } else if (version === 1 && i + 36 <= buf.length) {
            const timescale = buf.readUInt32BE(i + 24);
            const duration = Number(buf.readBigUInt64BE(i + 28));
            if (timescale > 0 && duration > 0 && duration / timescale < 86400) {
              durationSeconds = Math.max(1, Math.round(duration / timescale));
            }
          }
        }

        if (
          (width === 0 || height === 0) &&
          buf[i] === 0x74 &&
          buf[i + 1] === 0x6b &&
          buf[i + 2] === 0x68 &&
          buf[i + 3] === 0x64
        ) {
          const version = buf[i + 4];
          const wOffset = version === 1 ? i + 92 : i + 80;
          if (wOffset + 8 <= buf.length) {
            const w = buf.readUInt32BE(wOffset) >>> 16;
            const h = buf.readUInt32BE(wOffset + 4) >>> 16;
            if (w > 0 && h > 0 && w <= 7680 && h <= 7680) {
              width = w;
              height = h;
            }
          }
        }
      }
    };

    parseAtomsFromBuf(readBuf.subarray(0, bytesRead));
    if ((durationSeconds === 0 || width === 0) && tailBuf) {
      parseAtomsFromBuf(tailBuf);
    }
  } catch {}

  let thumbPath: string | null = null;
  try {
    const candidateThumb = `${filePath}.thumb.jpg`;
    const seekTime = durationSeconds >= 3 ? '00:00:02' : '00:00:00';
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        seekTime,
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        'scale=min(360\\,iw):-2',
        '-q:v',
        '5',
        candidateThumb,
      ],
      { timeout: 6000, stdio: 'ignore' }
    );
    if (fs.existsSync(candidateThumb) && fs.statSync(candidateThumb).size > 0) {
      thumbPath = candidateThumb;
    }
  } catch {
    thumbPath = null;
  }

  return {
    durationSeconds: durationSeconds || 1,
    width: width || 848,
    height: height || 478,
    thumbPath,
  };
}

function getTelegramChannelPeer(): Api.PeerChannel {
  const raw = getTelegramChatId().replace(/^-100/, '').replace(/^-/, '');
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error('Telegram channel ID is not configured');
  }
  return new Api.PeerChannel({
    channelId: BigInt(raw) as any,
  });
}

async function uploadFileViaGramJsMtProto(params: {
  filePath: string;
  fileName: string;
  mimeType: string;
  caption?: string;
}): Promise<{ fileId: string; messageId: number }> {
  const { filePath, fileName, mimeType, caption } = params;
  const stat = fs.statSync(filePath);
  const client = await getGramJsClient();
  const chatPeer = getTelegramChannelPeer();

  const isVideo =
    mimeType.startsWith('video/') ||
    /\.(mp4|mov|m4v|webm|mkv)$/i.test(fileName);

  const customFile = new CustomFile(fileName, stat.size, filePath);

  if (isVideo) {
    const videoMeta = extractVideoMetadataAndThumb(filePath);
    const sentMessage: any = await client.sendFile(chatPeer, {
      file: customFile,
      caption: (caption || fileName).slice(0, 1024),
      forceDocument: false,
      supportsStreaming: true,
      thumb: videoMeta.thumbPath || undefined,
      attributes: [
        new Api.DocumentAttributeVideo({
          duration: videoMeta.durationSeconds,
          w: videoMeta.width,
          h: videoMeta.height,
          supportsStreaming: true,
        }),
        new Api.DocumentAttributeFilename({
          fileName,
        }),
      ],
      workers: 8,
    });

    const messageId = Number(sentMessage?.id || 0);
    if (!messageId) {
      throw new Error('GramJS MTProto did not return a valid message_id');
    }
    const fileId = `tgmsg_${messageId}_${Date.now()}`;
    return { fileId, messageId };
  }

  const sentMessage: any = await client.sendFile(chatPeer, {
    file: customFile,
    caption: (caption || fileName).slice(0, 1024),
    forceDocument: true,
    workers: 8,
  });

  const messageId = Number(sentMessage?.id || 0);
  if (!messageId) {
    throw new Error('GramJS MTProto did not return a valid message_id');
  }
  const fileId = `tgmsg_${messageId}_${Date.now()}`;
  return { fileId, messageId };
}

async function resolveTelegramFilePath(fileId: string): Promise<string> {
  const now = Date.now();
  const cached = telegramFilePathCache.get(fileId);
  if (cached && cached.expiresAt > now) {
    return cached.filePath;
  }

  const data = await telegramBotApiJson<{
    ok?: boolean;
    result?: { file_path?: string };
    description?: string;
  }>(`getFile?file_id=${encodeURIComponent(fileId)}`);

  if (!data?.ok || !data?.result?.file_path) {
    throw new Error(data?.description || 'Telegram getFile failed');
  }

  const filePath = data.result.file_path;
  telegramFilePathCache.set(fileId, {
    filePath,
    expiresAt: now + 45 * 60 * 1000,
  });
  return filePath;
}

// Stream a file from local disk cache with full HTTP 206 Byte-Range support & magic-byte MIME detection
function streamLocalCachedFile(
  localFilePath: string,
  req: express.Request,
  res: express.Response,
  isDownload: boolean,
  customName: string,
  explicitMime?: string
): boolean {
  if (!fs.existsSync(localFilePath)) return false;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(localFilePath);
  } catch {
    return false;
  }
  const totalSize = stat.size;
  if (totalSize <= 0) return false;

  let mimeType = explicitMime || 'application/octet-stream';
  let metaFileName = customName;
  const metaPath = `${localFilePath}.meta.json`;
  if (!explicitMime && fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(metaPath, 'utf-8')
      ) as VaultCacheMeta;
      if (parsed.mimeType && parsed.mimeType !== 'application/octet-stream') {
        mimeType = parsed.mimeType;
      }
      if (parsed.fileName) metaFileName = parsed.fileName;
    } catch {}
  }

  if (!mimeType || mimeType === 'application/octet-stream') {
    mimeType = detectMimeFromFileHeader(
      localFilePath,
      `${metaFileName} ${customName}`
    );
  }

  const rangeHeader = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader(
    'Content-Disposition',
    `${isDownload ? 'attachment' : 'inline'}; filename="${customName}"`
  );

  if (rangeHeader) {
    const MAX_STREAM_CHUNK = 8 * 1024 * 1024;
    const parts = rangeHeader.replace(/bytes=/i, '').split('-');
    const start = parseInt(parts[0], 10) || 0;
    const requestedEnd = parts[1]
      ? parseInt(parts[1], 10)
      : start + MAX_STREAM_CHUNK - 1;
    const clampedEnd = Math.min(
      requestedEnd,
      start + MAX_STREAM_CHUNK - 1,
      totalSize - 1
    );
    const chunkSize = clampedEnd - start + 1;

    if (start >= totalSize || start > clampedEnd) {
      res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
      return true;
    }

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${clampedEnd}/${totalSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    const readStream = fs.createReadStream(localFilePath, {
      start,
      end: clampedEnd,
    });
    res.on('close', () => {
      readStream.destroy();
    });
    readStream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    readStream.pipe(res);
    return true;
  }

  res.status(200);
  res.setHeader('Content-Length', String(totalSize));
  const fullStream = fs.createReadStream(localFilePath);
  res.on('close', () => {
    fullStream.destroy();
  });
  fullStream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  fullStream.pipe(res);
  return true;
}

// Proxy download from Telegram Bot API and opportunistically detect true MIME type
function proxyTelegramFileDownloadIpv4(params: {
  tgFilePath: string;
  rangeHeader?: string;
  isDownload: boolean;
  customName: string;
  fallbackMime?: string;
  res: express.Response;
}): Promise<boolean> {
  const { tgFilePath, rangeHeader, isDownload, customName, fallbackMime, res } =
    params;
  return new Promise<boolean>((resolve) => {
    const botToken = getTelegramBotToken();
    if (!botToken) {
      resolve(false);
      return;
    }
    const headers: Record<string, string> = {
      Connection: 'keep-alive',
    };
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }

    const upstreamReq = https.request(
      {
        hostname: 'api.telegram.org',
        port: 443,
        path: `/file/bot${botToken}/${tgFilePath}`,
        method: 'GET',
        family: 4,
        agent: telegramHttpsAgent,
        headers,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode || 500;
        if (statusCode !== 200 && statusCode !== 206) {
          upstreamRes.resume();
          resolve(false);
          return;
        }

        const rawContentType = String(
          upstreamRes.headers['content-type'] || ''
        );
        const contentType =
          rawContentType && rawContentType !== 'application/octet-stream'
            ? rawContentType
            : fallbackMime ||
              detectMimeFromBuffer(Buffer.alloc(0), `${tgFilePath} ${customName}`);

        res.status(statusCode);
        const contentLength = upstreamRes.headers['content-length'];
        const contentRange = upstreamRes.headers['content-range'];

        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        if (contentLength) res.setHeader('Content-Length', contentLength);
        if (contentRange) res.setHeader('Content-Range', contentRange);
        res.setHeader(
          'Content-Disposition',
          `${isDownload ? 'attachment' : 'inline'}; filename="${customName}"`
        );

        upstreamRes.pipe(res);
        resolve(true);
      }
    );

    upstreamReq.on('socket', (socket) => {
      try {
        socket.setNoDelay(true);
      } catch {}
    });

    upstreamReq.on('error', () => resolve(false));
    upstreamReq.setTimeout(45000, () => {
      upstreamReq.destroy();
      resolve(false);
    });
    upstreamReq.end();
  });
}

function startTelegramKeepAliveWarmup() {
  if (!isTelegramConfigured()) return;
  const ping = () => {
    telegramBotApiJson('getMe').catch(() => {});
  };
  ping();
  setInterval(ping, 20000).unref();
  if (isGramJsConfigured()) {
    getGramJsClient().catch(() => {});
  }
}

function readLocalMeta(fileId: string): VaultCacheMeta | null {
  try {
    const metaPath = safeVaultPath(`${fileId}.meta.json`);
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as VaultCacheMeta;
  } catch {
    return null;
  }
}

async function startServer() {
  startTelegramKeepAliveWarmup();
  startStaleTempCleanup();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Global Security Headers & Strict API CORS
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    const origin = req.headers.origin;
    if (origin && req.path.startsWith('/api/')) {
      const host = req.headers.host;
      const appUrl = (process.env.APP_URL || '').trim().replace(/\/$/, '');
      const allowedOrigins = new Set<string>(
        [
          host ? `https://${host}` : '',
          host ? `http://${host}` : '',
          appUrl,
          'http://localhost:3000',
          'http://127.0.0.1:3000',
        ].filter(Boolean)
      );
      if (allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization, Content-Type, Range, X-Vault-File-Name'
        );
      }
      if (req.method === 'OPTIONS') {
        res.status(allowedOrigins.has(origin) ? 204 : 403).end();
        return;
      }
    }
    next();
  });

  const apiRateLimit = createRateLimiter(240, 60_000, 'api');
  const writeRateLimit = createRateLimiter(90, 60_000, 'write');
  const streamRateLimit = createRateLimiter(360, 60_000, 'stream');

  app.use('/api/telegram/delete', express.json({ limit: '64kb' }));
  app.use('/api/telegram/upload-complete', express.json({ limit: '64kb' }));
  app.use('/api/telegram/authorize-media', express.json({ limit: '128kb' }));

  // 1. Storage Status Endpoint (Authenticated, Boolean Flags ONLY — zero secrets exposed)
  const handleStatus = (_req: AuthedRequest, res: express.Response) => {
    const configured = isTelegramConfigured();
    res.json({
      driveConfigured: configured,
      telegramConfigured: configured,
      mtprotoConfigured: isGramJsConfigured(),
      mode: 'telegram_private_channel',
      capacityBytes: Number.MAX_SAFE_INTEGER,
    });
  };
  app.get('/api/telegram/status', apiRateLimit, requireWhitelistedUser, handleStatus);
  app.get('/api/drive/status', apiRateLimit, requireWhitelistedUser, handleStatus);

  // 1B. Authorize Media & Mint Short-Lived Scoped Stream Tokens (POST /api/telegram/authorize-media)
  // Verifies Firestore rules per document using the caller's own Firebase ID token so private/personal
  // media cannot be read or enumerated by unauthorized users.
  app.post(
    '/api/telegram/authorize-media',
    apiRateLimit,
    requireWhitelistedUser,
    async (req: AuthedRequest, res) => {
      try {
        const user = req.vaultUser!;
        const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
        const items = rawItems.slice(0, 100);
        const tokens: Record<string, string> = {};

        await Promise.all(
          items.map(async (item: { fileId?: string; docId?: string }) => {
            const fileId = String(item?.fileId || '').replace(
              /[^a-zA-Z0-9_-]/g,
              ''
            );
            const docId = String(item?.docId || '').replace(
              /[^a-zA-Z0-9_-]/g,
              ''
            );
            if (!fileId || fileId.length > 256) return;

            // Case 1: Firestore-backed media document — verify access directly through Firestore Rules!
            if (
              docId &&
              !docId.startsWith('tgchan_') &&
              !docId.startsWith('optimistic_')
            ) {
              const fsRes = await firestoreRestGetDocument(
                'media_files',
                docId,
                user.rawToken
              );
              if (fsRes.status !== 200 || !fsRes.fields) return;

              const docDriveId = readFsString(fsRes.fields, 'drive_file_id');
              const docFileId = readFsString(fsRes.fields, 'file_id');
              if (fileId !== docDriveId && fileId !== docFileId) {
                return;
              }

              let authoritativeMsgId = readFsNumber(fsRes.fields, 'message_id');
              if (authoritativeMsgId <= 1) {
                const known = KNOWN_VAULT_FILES[fileId];
                const meta = readLocalMeta(fileId);
                authoritativeMsgId =
                  known?.messageId || Number(meta?.messageId || 0);
              }
              if (authoritativeMsgId <= 1 && fileId.startsWith('tgmsg_')) {
                authoritativeMsgId = Number(fileId.split('_')[1] || 0);
              }

              tokens[fileId] = mintMediaStreamToken({
                fileId,
                messageId: authoritativeMsgId,
                uid: user.uid,
              });
              return;
            }

            // Case 2: Known group channel catalog item (already gated by requireWhitelistedUser)
            const known = KNOWN_VAULT_FILES[fileId];
            if (known && !deletedChannelMessageIds.has(known.messageId)) {
              tokens[fileId] = mintMediaStreamToken({
                fileId,
                messageId: known.messageId,
                uid: user.uid,
              });
              return;
            }

            // Case 3: Recently uploaded local cache file owned by this user or group-visible
            const meta = readLocalMeta(fileId);
            if (meta) {
              const isOwner = !meta.ownerUid || meta.ownerUid === user.uid;
              if (user.isAdmin || isOwner || meta.visibility === 'group') {
                tokens[fileId] = mintMediaStreamToken({
                  fileId,
                  messageId: Number(meta.messageId || 0),
                  uid: user.uid,
                });
              }
            }
          })
        );

        res.json({
          ok: true,
          tokens,
          expiresInSec: MEDIA_TOKEN_TTL_SEC,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error:
            err instanceof Error ? err.message : 'Media authorization failed',
        });
      }
    }
  );

  // 2. Single-Request Binary Upload Endpoint (PUT /api/telegram/upload)
  app.put(
    '/api/telegram/upload',
    writeRateLimit,
    requireWhitelistedUser,
    (req: AuthedRequest, res) => {
      if (!isTelegramConfigured()) {
        res.status(503).json({
          ok: false,
          error:
            'Telegram storage is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in server secrets.',
        });
        return;
      }

      const user = req.vaultUser!;
      const rawName =
        typeof req.query.name === 'string'
          ? req.query.name
          : String(req.headers['x-vault-file-name'] || 'vault-media');
      let fileName = rawName;
      try {
        fileName = decodeURIComponent(rawName);
      } catch {
        fileName = rawName;
      }
      const safeName = (fileName || 'vault-media')
        .replace(/[\r\n]/g, '')
        .slice(0, 200);
      const safeMime = String(
        req.query.mime ||
          req.headers['content-type'] ||
          'application/octet-stream'
      )
        .replace(/[\r\n]/g, '')
        .slice(0, 128);
      const caption =
        typeof req.query.caption === 'string' ? req.query.caption : safeName;
      const forceSync = req.query.sync === '1';

      const fastId = `tgfast_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const fastFilePath = safeVaultPath(fastId);
      const writeStream = fs.createWriteStream(fastFilePath);

      const inMemoryChunks: Buffer[] = [];
      let writtenBytes = 0;
      let exceededLimit = false;

      req.on('data', (chunk: Buffer) => {
        writtenBytes += chunk.length;
        if (writtenBytes > MAX_SINGLE_UPLOAD_BYTES) {
          exceededLimit = true;
          req.unpipe(writeStream);
          writeStream.destroy();
          try {
            if (fs.existsSync(fastFilePath)) fs.unlinkSync(fastFilePath);
          } catch {}
          if (!res.headersSent) {
            res.status(413).json({
              ok: false,
              error: 'Single upload exceeds 32MB limit. Use chunked upload.',
            });
          }
          req.resume();
          return;
        }
        inMemoryChunks.push(chunk);
      });

      req.pipe(writeStream);

      const deliverToTelegram = async (
        memBuf?: Buffer
      ): Promise<{ fileId: string; messageId: number }> => {
        try {
          return await uploadFileViaBotApi({
            filePath: fastFilePath,
            fileBuffer: memBuf,
            fileName: safeName,
            mimeType: safeMime,
            caption,
          });
        } catch (botErr) {
          if (!isGramJsConfigured()) throw botErr;
          const mtUploaded = await uploadFileViaGramJsMtProto({
            filePath: fastFilePath,
            fileName: safeName,
            mimeType: safeMime,
            caption,
          });
          if (!mtUploaded.messageId) throw botErr;
          return mtUploaded;
        }
      };

      writeStream.on('finish', async () => {
        if (exceededLimit) return;
        try {
          if (writtenBytes <= 0) {
            try {
              fs.unlinkSync(fastFilePath);
            } catch {}
            res.status(400).json({ error: 'Cannot upload empty (0-byte) file' });
            return;
          }

          const memBuffer =
            inMemoryChunks.length > 0 ? Buffer.concat(inMemoryChunks) : undefined;
          inMemoryChunks.length = 0;

          const detectedMime =
            safeMime && safeMime !== 'application/octet-stream'
              ? safeMime
              : detectMimeFromBuffer(memBuffer || Buffer.alloc(0), safeName);

          if (forceSync) {
            const uploaded = await deliverToTelegram(memBuffer);
            const cleanFileId = uploaded.fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
            const finalFilePath = safeVaultPath(cleanFileId);
            const streamSig = mintMediaStreamToken({
              fileId: cleanFileId,
              messageId: uploaded.messageId,
              uid: user.uid,
            });

            res.status(200).json({
              ok: true,
              file_id: cleanFileId,
              message_id: uploaded.messageId,
              size_bytes: writtenBytes,
              mime_type: detectedMime,
              stream_sig: streamSig,
            });

            setImmediate(() => {
              try {
                try {
                  fs.renameSync(fastFilePath, finalFilePath);
                } catch {
                  fs.copyFileSync(fastFilePath, finalFilePath);
                  try {
                    fs.unlinkSync(fastFilePath);
                  } catch {}
                }
                const meta: VaultCacheMeta = {
                  fileId: cleanFileId,
                  telegramFileId: cleanFileId,
                  messageId: uploaded.messageId,
                  fileName: safeName,
                  mimeType: detectedMime,
                  sizeBytes: writtenBytes,
                  filePath: finalFilePath,
                  createdAt: Date.now(),
                  ownerUid: user.uid,
                  ownerEmail: user.email,
                };
                fs.writeFileSync(
                  `${finalFilePath}.meta.json`,
                  JSON.stringify(meta),
                  'utf-8'
                );
              } catch {}
            });
            return;
          }

          const initialMeta: VaultCacheMeta = {
            fileId: fastId,
            messageId: 1,
            fileName: safeName,
            mimeType: detectedMime,
            sizeBytes: writtenBytes,
            filePath: fastFilePath,
            createdAt: Date.now(),
            ownerUid: user.uid,
            ownerEmail: user.email,
          };
          fs.writeFileSync(
            `${fastFilePath}.meta.json`,
            JSON.stringify(initialMeta),
            'utf-8'
          );

          const bgPromise = deliverToTelegram(memBuffer)
            .then((uploaded) => {
              const cleanTgId = uploaded.fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
              const updatedMeta: VaultCacheMeta = {
                ...initialMeta,
                telegramFileId: cleanTgId,
                messageId: uploaded.messageId,
              };
              try {
                fs.writeFileSync(
                  `${fastFilePath}.meta.json`,
                  JSON.stringify(updatedMeta),
                  'utf-8'
                );
              } catch {}
              return { fileId: cleanTgId, messageId: uploaded.messageId };
            })
            .finally(() => {
              pendingChannelDeliveries.delete(fastId);
            });

          pendingChannelDeliveries.set(fastId, bgPromise);
          bgPromise.catch((err) => {
            console.error(`Background Telegram delivery error for ${fastId}:`, err);
          });

          const streamSig = mintMediaStreamToken({
            fileId: fastId,
            messageId: 1,
            uid: user.uid,
          });

          res.status(200).json({
            ok: true,
            file_id: fastId,
            message_id: 1,
            size_bytes: writtenBytes,
            mime_type: detectedMime,
            stream_sig: streamSig,
          });
        } catch (err) {
          try {
            if (fs.existsSync(fastFilePath)) fs.unlinkSync(fastFilePath);
          } catch {}
          res.status(500).json({
            error:
              err instanceof Error
                ? err.message
                : 'Telegram channel delivery failed',
          });
        }
      });

      writeStream.on('error', (err) => {
        if (!res.headersSent) {
          res
            .status(500)
            .json({ error: `Failed writing upload stream: ${err.message}` });
        }
      });
    }
  );

  // 2B. Parallel Positional Chunk Upload Endpoint (PUT /api/telegram/upload-chunk)
  app.put(
    '/api/telegram/upload-chunk',
    writeRateLimit,
    requireWhitelistedUser,
    (req: AuthedRequest, res) => {
      if (!isTelegramConfigured()) {
        res.status(503).json({
          ok: false,
          error:
            'Telegram storage is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in server secrets.',
        });
        return;
      }

      const user = req.vaultUser!;
      const rawId = String(req.query.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const offset = Number(req.query.offset || 0);
      const expectedLength = Math.max(
        0,
        Number(req.headers['content-length'] || 0)
      );

      if (
        !rawId ||
        !rawId.startsWith('tgfast_') ||
        rawId.length > 64 ||
        !Number.isFinite(offset) ||
        offset < 0 ||
        offset > MAX_TOTAL_FILE_BYTES
      ) {
        res.status(400).json({ error: 'Invalid upload session id or offset' });
        return;
      }

      if (expectedLength > MAX_CHUNK_BYTES) {
        res.status(413).json({ error: 'Chunk exceeds 16MB limit' });
        return;
      }

      const existingOwner = chunkSessionOwners.get(rawId);
      if (existingOwner && existingOwner.uid !== user.uid && !user.isAdmin) {
        res.status(403).json({ error: 'Upload session belongs to another user' });
        return;
      }
      if (!existingOwner) {
        chunkSessionOwners.set(rawId, { uid: user.uid, createdAt: Date.now() });
      }

      const chunkFilePath = safeVaultPath(rawId);
      try {
        if (!fs.existsSync(chunkFilePath)) {
          fs.closeSync(fs.openSync(chunkFilePath, 'w'));
        }
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error ? err.message : 'Failed initializing chunk file',
        });
        return;
      }

      let chunkBytes = 0;
      let requestAborted = false;
      let exceededChunk = false;
      req.on('aborted', () => {
        requestAborted = true;
      });

      const writeStream = fs.createWriteStream(chunkFilePath, {
        flags: 'r+',
        start: offset,
      });

      req.on('data', (chunk: Buffer) => {
        chunkBytes += chunk.length;
        if (chunkBytes > MAX_CHUNK_BYTES || offset + chunkBytes > MAX_TOTAL_FILE_BYTES) {
          exceededChunk = true;
          req.unpipe(writeStream);
          writeStream.destroy();
          if (!res.headersSent) {
            res.status(413).json({ error: 'Chunk size or file size cap exceeded' });
          }
          req.resume();
        }
      });

      req.pipe(writeStream);

      writeStream.on('finish', () => {
        if (exceededChunk) return;
        if (
          requestAborted ||
          (expectedLength > 0 && chunkBytes !== expectedLength)
        ) {
          res.status(400).json({
            error: `Incomplete chunk at offset ${offset} (${chunkBytes}/${expectedLength})`,
          });
          return;
        }
        res.status(200).json({
          ok: true,
          id: rawId,
          offset,
          written: chunkBytes,
        });
      });

      writeStream.on('error', (err) => {
        if (!res.headersSent) {
          res.status(500).json({
            error: `Chunk write error at offset ${offset}: ${err.message}`,
          });
        }
      });
    }
  );

  // 2C. Complete Parallel Chunked Upload (POST /api/telegram/upload-complete)
  app.post(
    '/api/telegram/upload-complete',
    writeRateLimit,
    requireWhitelistedUser,
    (req: AuthedRequest, res) => {
      try {
        if (!isTelegramConfigured()) {
          res.status(503).json({
            ok: false,
            error: 'Telegram storage is not configured on the server.',
          });
          return;
        }

        const user = req.vaultUser!;
        const { id, name, mime, caption } = req.body || {};
        const cleanId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanId || !cleanId.startsWith('tgfast_') || cleanId.length > 64) {
          res.status(400).json({ error: 'Invalid upload id' });
          return;
        }

        const sessionOwner = chunkSessionOwners.get(cleanId);
        if (sessionOwner && sessionOwner.uid !== user.uid && !user.isAdmin) {
          res.status(403).json({ error: 'Upload session belongs to another user' });
          return;
        }

        const fastFilePath = safeVaultPath(cleanId);
        if (!fs.existsSync(fastFilePath)) {
          res.status(404).json({ error: 'Assembled upload file not found' });
          return;
        }

        const stat = fs.statSync(fastFilePath);
        if (stat.size <= 0 || stat.size > MAX_TOTAL_FILE_BYTES) {
          res.status(400).json({ error: 'Assembled file size is invalid' });
          return;
        }

        const safeName = String(name || 'vault-media')
          .replace(/[\r\n]/g, '')
          .slice(0, 200);
        const rawMime = String(mime || 'application/octet-stream')
          .replace(/[\r\n]/g, '')
          .slice(0, 128);
        const safeMime =
          rawMime && rawMime !== 'application/octet-stream'
            ? rawMime
            : detectMimeFromFileHeader(fastFilePath, safeName);
        const safeCaption = String(caption || safeName).slice(0, 1024);
        const FORTY_FIVE_MB = 45 * 1024 * 1024;

        const initialMeta: VaultCacheMeta = {
          fileId: cleanId,
          messageId: 1,
          fileName: safeName,
          mimeType: safeMime,
          sizeBytes: stat.size,
          filePath: fastFilePath,
          createdAt: Date.now(),
          ownerUid: user.uid,
          ownerEmail: user.email,
        };
        fs.writeFileSync(
          `${fastFilePath}.meta.json`,
          JSON.stringify(initialMeta),
          'utf-8'
        );

        const bgPromise = (async () => {
          if (stat.size <= FORTY_FIVE_MB) {
            try {
              return await uploadFileViaBotApi({
                filePath: fastFilePath,
                fileName: safeName,
                mimeType: safeMime,
                caption: safeCaption,
              });
            } catch (botErr) {
              if (!isGramJsConfigured()) throw botErr;
              return await uploadFileViaGramJsMtProto({
                filePath: fastFilePath,
                fileName: safeName,
                mimeType: safeMime,
                caption: safeCaption,
              });
            }
          }
          return await uploadFileViaGramJsMtProto({
            filePath: fastFilePath,
            fileName: safeName,
            mimeType: safeMime,
            caption: safeCaption,
          });
        })()
          .then((uploaded) => {
            const cleanTgId = uploaded.fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
            const updatedMeta: VaultCacheMeta = {
              ...initialMeta,
              telegramFileId: cleanTgId,
              messageId: uploaded.messageId,
            };
            try {
              fs.writeFileSync(
                `${fastFilePath}.meta.json`,
                JSON.stringify(updatedMeta),
                'utf-8'
              );
            } catch {}
            return { fileId: cleanTgId, messageId: uploaded.messageId };
          })
          .finally(() => {
            pendingChannelDeliveries.delete(cleanId);
          });

        pendingChannelDeliveries.set(cleanId, bgPromise);
        bgPromise.catch((err) => {
          console.error(
            `Background MTProto Telegram delivery error for ${cleanId}:`,
            err
          );
        });

        const streamSig = mintMediaStreamToken({
          fileId: cleanId,
          messageId: 1,
          uid: user.uid,
        });

        res.status(200).json({
          ok: true,
          file_id: cleanId,
          message_id: 1,
          size_bytes: stat.size,
          mime_type: safeMime,
          stream_sig: streamSig,
        });
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error ? err.message : 'Failed completing upload',
        });
      }
    }
  );

  // 2D. Upload Delivery Status Endpoint (GET /api/telegram/upload-status/:fileId)
  app.get(
    '/api/telegram/upload-status/:fileId',
    apiRateLimit,
    requireWhitelistedUser,
    async (req: AuthedRequest, res) => {
      try {
        const user = req.vaultUser!;
        const rawId = String(req.params.fileId || '').replace(
          /[^a-zA-Z0-9_-]/g,
          ''
        );
        if (!rawId || rawId.length > 256) {
          res.status(400).json({ ok: false, error: 'Invalid fileId' });
          return;
        }

        if (KNOWN_VAULT_FILES[rawId]) {
          const known = KNOWN_VAULT_FILES[rawId];
          res.json({
            ok: true,
            pending: false,
            file_id: known.telegramFileId,
            message_id: known.messageId,
          });
          return;
        }

        const parsed = readLocalMeta(rawId);
        if (parsed) {
          if (
            parsed.ownerUid &&
            parsed.ownerUid !== user.uid &&
            !user.isAdmin
          ) {
            res.status(403).json({ ok: false, error: 'Forbidden' });
            return;
          }
          if (parsed.messageId && parsed.messageId > 1) {
            res.json({
              ok: true,
              pending: false,
              file_id: parsed.telegramFileId || rawId,
              message_id: Number(parsed.messageId),
            });
            return;
          }
        }

        if (pendingChannelDeliveries.has(rawId)) {
          const deliveryPromise = pendingChannelDeliveries.get(rawId)!;
          const result = await Promise.race([
            deliveryPromise,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 20000)),
          ]);
          if (result && result.messageId > 1) {
            res.json({
              ok: true,
              pending: false,
              file_id: result.fileId,
              message_id: result.messageId,
            });
            return;
          }
          res.json({ ok: true, pending: true });
          return;
        }

        res.json({ ok: true, pending: false, file_id: rawId, message_id: 0 });
      } catch (err) {
        res.status(500).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Status check error',
        });
      }
    }
  );

  // Helper: Resolve a Telegram Channel Message by messageId (with cache & forceRefresh option)
  const resolveTelegramChannelMessage = async (
    targetMessageId: number,
    searchName: string,
    forceRefresh = false
  ): Promise<any | null> => {
    if (!isGramJsConfigured()) return null;

    const now = Date.now();
    if (targetMessageId > 1 && !forceRefresh) {
      const cached = channelMessageCache.get(targetMessageId);
      if (cached && cached.expiresAt > now) {
        return cached.msg;
      }
    }

    const client = await getGramJsClient();
    const chatPeer = getTelegramChannelPeer();

    if (targetMessageId > 1) {
      try {
        const messages = await client.getMessages(chatPeer, {
          ids: [targetMessageId],
        });
        const msg = messages?.[0];
        if (msg && msg.media) {
          channelMessageCache.set(targetMessageId, {
            msg,
            expiresAt: now + 20 * 60 * 1000,
          });
          return msg;
        }
      } catch {}
    }

    const cleanSearch = searchName
      .replace(/^vault-/, '')
      .replace(/\.[^/.]+$/, '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toLowerCase();

    if (cleanSearch.length >= 3) {
      try {
        const recent = await client.getMessages(chatPeer, { limit: 40 });
        for (const m of recent || []) {
          if (!m || !m.media) continue;
          const msgCaption = String((m as any).message || '')
            .replace(/[^a-zA-Z0-9]/g, '')
            .toLowerCase();
          let docFileName = '';
          const attrs = (m.media as any)?.document?.attributes || [];
          for (const attr of attrs) {
            if (attr?.fileName) {
              docFileName = String(attr.fileName)
                .replace(/[^a-zA-Z0-9]/g, '')
                .toLowerCase();
            }
          }
          if (
            (msgCaption &&
              (msgCaption.includes(cleanSearch) ||
                cleanSearch.includes(msgCaption))) ||
            (docFileName &&
              (docFileName.includes(cleanSearch) ||
                cleanSearch.includes(docFileName)))
          ) {
            const foundId = Number(m.id || 0);
            if (foundId > 1) {
              channelMessageCache.set(foundId, {
                msg: m,
                expiresAt: now + 20 * 60 * 1000,
              });
            }
            return m;
          }
        }
      } catch {}
    }

    return null;
  };

  // Helper: Deduplicated, concurrency-limited download of small photo/media to atomic disk cache
  // Always writes .meta.json with true magic-byte MIME type so <img> thumbnails never fail!
  const ensureAtomicMediaDownload = (params: {
    fileId: string;
    localFilePath: string;
    messageId: number;
    customName: string;
    initialMsg: any;
  }): Promise<boolean> => {
    const { fileId, localFilePath, messageId, customName, initialMsg } = params;
    if (fs.existsSync(localFilePath) && fs.statSync(localFilePath).size > 0) {
      return Promise.resolve(true);
    }
    const existing = inFlightDiskDownloads.get(fileId);
    if (existing) return existing;

    const job = gramJsDownloadSemaphore
      .run(async () => {
        if (fs.existsSync(localFilePath) && fs.statSync(localFilePath).size > 0) {
          return true;
        }
        let msg = initialMsg;
        for (let attempt = 0; attempt < 2; attempt++) {
          const partPath = `${localFilePath}.part_${Date.now()}_${crypto
            .randomBytes(3)
            .toString('hex')}`;
          try {
            if (attempt > 0 && messageId > 1) {
              channelMessageCache.delete(messageId);
              msg = await resolveTelegramChannelMessage(
                messageId,
                customName,
                true
              );
              if (!msg || !msg.media) return false;
            }
            const client = await getGramJsClient();
            const buffer = (await client.downloadMedia(msg, {})) as Buffer;
            if (buffer && buffer.length > 0) {
              const docMime = String(
                (msg.media as any)?.document?.mimeType || ''
              );
              const detectedMime =
                docMime && docMime !== 'application/octet-stream'
                  ? docMime
                  : detectMimeFromBuffer(buffer, customName);

              fs.writeFileSync(partPath, buffer);
              fs.renameSync(partPath, localFilePath);

              const meta: VaultCacheMeta = {
                fileId,
                telegramFileId: `tgmsg_${msg.id || messageId}`,
                messageId: Number(msg.id || messageId || 0),
                fileName: customName,
                mimeType: detectedMime,
                sizeBytes: buffer.length,
                filePath: localFilePath,
                createdAt: Date.now(),
              };
              fs.writeFileSync(
                `${localFilePath}.meta.json`,
                JSON.stringify(meta),
                'utf-8'
              );
              return true;
            }
          } catch (err) {
            try {
              if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
            } catch {}
            if (attempt === 1) {
              console.error(`Media download failed for ${fileId}:`, err);
            }
          }
        }
        return false;
      })
      .finally(() => {
        inFlightDiskDownloads.delete(fileId);
      });

    inFlightDiskDownloads.set(fileId, job);
    return job;
  };

  // Helper: Fast Telegram thumbnail extractor (?thumb=1) for videos & photos (~15KB instead of 100MB!)
  const ensureMediaThumbnail = (params: {
    fileId: string;
    localFilePath: string;
    messageId: number;
    customName: string;
    initialMsg: any;
  }): Promise<boolean> => {
    const { fileId, localFilePath, messageId, customName, initialMsg } = params;
    const thumbFilePath = `${localFilePath}.thumb.jpg`;
    if (fs.existsSync(thumbFilePath) && fs.statSync(thumbFilePath).size > 0) {
      return Promise.resolve(true);
    }

    const existing = inFlightThumbDownloads.get(fileId);
    if (existing) return existing;

    const job = gramJsDownloadSemaphore
      .run(async () => {
        if (fs.existsSync(thumbFilePath) && fs.statSync(thumbFilePath).size > 0) {
          return true;
        }
        // If full video is already cached locally, extract crisp frame via ffmpeg
        if (fs.existsSync(localFilePath) && fs.statSync(localFilePath).size > 0) {
          const mime = detectMimeFromFileHeader(localFilePath, customName);
          if (mime.startsWith('video/')) {
            const meta = extractVideoMetadataAndThumb(localFilePath);
            if (meta.thumbPath && fs.existsSync(thumbFilePath)) {
              return true;
            }
          }
        }

        let msg = initialMsg;
        for (let attempt = 0; attempt < 2; attempt++) {
          const partPath = `${thumbFilePath}.part_${Date.now()}_${crypto
            .randomBytes(3)
            .toString('hex')}`;
          try {
            if (attempt > 0 && messageId > 1) {
              channelMessageCache.delete(messageId);
              msg = await resolveTelegramChannelMessage(
                messageId,
                customName,
                true
              );
              if (!msg || !msg.media) return false;
            }

            const client = await getGramJsClient();
            const doc = (msg.media as any)?.document;
            const photo = (msg.media as any)?.photo;

            let buffer: Buffer | undefined;
            if (doc && Array.isArray(doc.thumbs) && doc.thumbs.length > 0) {
              // Pick the largest standard photoSize thumb (skip stripped tiny preview if larger exists)
              const nonStripped = doc.thumbs.filter(
                (t: any) =>
                  t?.className !== 'PhotoStrippedSize' &&
                  t?.className !== 'PhotoPathSize'
              );
              const chosenThumb =
                nonStripped[nonStripped.length - 1] ||
                doc.thumbs[doc.thumbs.length - 1];
              const thumbSelector =
                typeof chosenThumb?.type === 'string'
                  ? chosenThumb.type
                  : chosenThumb;
              buffer = (await client.downloadMedia(msg, {
                thumb: thumbSelector,
              })) as Buffer;
            } else if (photo && Array.isArray(photo.sizes) && photo.sizes.length > 0) {
              // Pass string type (e.g. 'x' / 'm') because GramJS getThumb() skips PhotoSizeProgressive object instances!
              const standardSizes = photo.sizes.filter(
                (s: any) =>
                  s?.className !== 'PhotoStrippedSize' &&
                  s?.className !== 'PhotoPathSize' &&
                  typeof s?.type === 'string'
              );
              const preferred =
                standardSizes.find((s: any) => s.type === 'x') ||
                standardSizes.find((s: any) => s.type === 'm') ||
                standardSizes[standardSizes.length - 1];
              buffer = (await client.downloadMedia(
                msg,
                preferred?.type ? { thumb: preferred.type } : {}
              )) as Buffer;
              if (!buffer || buffer.length <= 100) {
                buffer = (await client.downloadMedia(msg, {})) as Buffer;
              }
            }

            if (buffer && buffer.length > 100) {
              fs.writeFileSync(partPath, buffer);
              fs.renameSync(partPath, thumbFilePath);
              return true;
            }
          } catch {
            try {
              if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
            } catch {}
          }
        }
        return false;
      })
      .finally(() => {
        inFlightThumbDownloads.delete(fileId);
      });

    inFlightThumbDownloads.set(fileId, job);
    return job;
  };

  // Helper: Deduplicated background full download for large MTProto documents
  const ensureBackgroundDiskCache = (
    fileId: string,
    localFilePath: string,
    msg: any,
    customName: string
  ): Promise<boolean> => {
    if (fs.existsSync(localFilePath)) {
      return Promise.resolve(true);
    }
    const existingJob = inFlightDiskDownloads.get(fileId);
    if (existingJob) {
      return existingJob;
    }

    const job = (async () => {
      const partPath = `${localFilePath}.part_${Date.now()}_${crypto
        .randomBytes(3)
        .toString('hex')}`;
      try {
        const client = await getGramJsClient();
        const doc = (msg.media as any)?.document;
        const expectedSize = Number(doc?.size || 0);
        const docMime = String(doc?.mimeType || 'application/octet-stream');

        const writeStream = fs.createWriteStream(partPath);
        let written = 0;

        for await (const chunk of client.iterDownload({
          file: msg.media,
          requestSize: 512 * 1024,
        })) {
          const buf = Buffer.from(chunk as Buffer);
          written += buf.length;
          if (!writeStream.write(buf)) {
            await new Promise<void>((resolve) =>
              writeStream.once('drain', resolve)
            );
          }
        }

        await new Promise<void>((resolve, reject) => {
          writeStream.end(() => resolve());
          writeStream.on('error', reject);
        });

        if (written > 0 && (expectedSize === 0 || written === expectedSize)) {
          fs.renameSync(partPath, localFilePath);
          const resolvedMime =
            docMime && docMime !== 'application/octet-stream'
              ? docMime
              : detectMimeFromFileHeader(localFilePath, customName);
          const meta: VaultCacheMeta = {
            fileId,
            telegramFileId: `tgmsg_${msg.id}`,
            messageId: Number(msg.id || 0),
            fileName: customName,
            mimeType: resolvedMime,
            sizeBytes: written,
            filePath: localFilePath,
            createdAt: Date.now(),
          };
          fs.writeFileSync(
            `${localFilePath}.meta.json`,
            JSON.stringify(meta),
            'utf-8'
          );
          return true;
        }
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {}
        return false;
      } catch {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {}
        return false;
      } finally {
        inFlightDiskDownloads.delete(fileId);
      }
    })();

    inFlightDiskDownloads.set(fileId, job);
    return job;
  };

  // Helper: Stream an HTTP 206 Byte-Range slice directly from Telegram MTProto on cold start
  const streamTelegramMessageRangeViaMtProto = async (params: {
    fileId: string;
    localFilePath: string;
    msg: any;
    req: express.Request;
    res: express.Response;
    isDownload: boolean;
    customName: string;
  }): Promise<boolean> => {
    const { fileId, localFilePath, msg, req, res, isDownload, customName } =
      params;
    const doc = (msg.media as any)?.document;
    const totalSize = Number(doc?.size || 0);
    if (!doc || totalSize <= 0) {
      return false;
    }

    let mimeType = String(doc?.mimeType || 'application/octet-stream');
    if (!mimeType || mimeType === 'application/octet-stream') {
      mimeType = detectMimeFromBuffer(Buffer.alloc(0), customName);
    }

    void ensureBackgroundDiskCache(fileId, localFilePath, msg, customName);

    const rangeHeader = req.headers.range;
    const MTPROTO_CHUNK = 512 * 1024;
    const MAX_COLD_RANGE_BYTES = 2 * 1024 * 1024;

    const start = rangeHeader
      ? parseInt(rangeHeader.replace(/bytes=/i, '').split('-')[0], 10) || 0
      : 0;
    const rawEnd =
      rangeHeader && rangeHeader.replace(/bytes=/i, '').split('-')[1]
        ? parseInt(rangeHeader.replace(/bytes=/i, '').split('-')[1], 10)
        : start + MAX_COLD_RANGE_BYTES - 1;

    const clampedEnd = Math.min(
      rawEnd,
      start + MAX_COLD_RANGE_BYTES - 1,
      totalSize - 1
    );

    if (start >= totalSize || start > clampedEnd) {
      res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
      return true;
    }

    const alignedOffset = Math.floor(start / MTPROTO_CHUNK) * MTPROTO_CHUNK;
    const alignedEnd =
      Math.floor(clampedEnd / MTPROTO_CHUNK) * MTPROTO_CHUNK +
      MTPROTO_CHUNK -
      1;
    const chunksNeeded = Math.max(
      1,
      Math.ceil((alignedEnd - alignedOffset + 1) / MTPROTO_CHUNK)
    );

    const client = await getGramJsClient();
    const zeroBigInt = doc.size?.multiply?.(0);
    const offsetBigInt = zeroBigInt ? zeroBigInt.add(alignedOffset) : undefined;

    const pieces: Buffer[] = [];
    for await (const chunk of client.iterDownload({
      file: msg.media,
      offset: offsetBigInt,
      requestSize: MTPROTO_CHUNK,
      limit: chunksNeeded,
    })) {
      pieces.push(Buffer.from(chunk as Buffer));
    }

    const combined = Buffer.concat(pieces);
    const sliceStart = start - alignedOffset;
    const sliceLength = clampedEnd - start + 1;
    const exactSlice = combined.subarray(sliceStart, sliceStart + sliceLength);

    if (mimeType === 'application/octet-stream' && start === 0) {
      mimeType = detectMimeFromBuffer(exactSlice, customName);
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${customName}"`
    );

    if (rangeHeader || totalSize > MAX_COLD_RANGE_BYTES) {
      res.status(206);
      res.setHeader(
        'Content-Range',
        `bytes ${start}-${start + exactSlice.length - 1}/${totalSize}`
      );
      res.setHeader('Content-Length', String(exactSlice.length));
      res.end(exactSlice);
      return true;
    }

    res.status(200);
    res.setHeader('Content-Length', String(exactSlice.length));
    res.end(exactSlice);
    return true;
  };

  // 3. Authenticated Stream & Thumbnail Endpoint (/api/telegram/stream/:fileId & /api/drive/stream/:fileId)
  // Requires a valid scoped HMAC token (?sig=...) minted by /api/telegram/authorize-media or /api/telegram/channel-feed.
  // Ignores any untrusted client ?messageId= query param to prevent arbitrary message enumeration.
  const handleStream = async (req: AuthedRequest, res: express.Response) => {
    try {
      const { fileId } = req.params;
      if (!fileId || !/^[a-zA-Z0-9_-]{1,256}$/.test(fileId)) {
        res.status(400).send('Invalid fileId');
        return;
      }

      const sigParam = typeof req.query.sig === 'string' ? req.query.sig : '';
      const verifiedSig = verifyMediaStreamToken(sigParam, fileId);
      if (!verifiedSig) {
        res.status(401).json({ ok: false, error: 'Valid media access token required' });
        return;
      }

      const isDownload = req.query.download === 'true';
      const isThumb = req.query.thumb === '1';
      const customName = String(req.query.name || `vault-${fileId}`)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 180);
      const rangeHeader = req.headers.range;
      const localFilePath = safeVaultPath(fileId);
      const thumbFilePath = `${localFilePath}.thumb.jpg`;

      // Fast-path for ?thumb=1 if thumbnail is already cached locally
      if (isThumb && fs.existsSync(thumbFilePath)) {
        if (
          streamLocalCachedFile(
            thumbFilePath,
            req,
            res,
            false,
            `${customName}.jpg`,
            'image/jpeg'
          )
        ) {
          return;
        }
      }

      // Step A: Serve immediately from local disk cache if present
      if (fs.existsSync(localFilePath)) {
        if (isThumb) {
          const cachedMime = detectMimeFromFileHeader(localFilePath, customName);
          if (cachedMime.startsWith('image/')) {
            if (
              streamLocalCachedFile(
                localFilePath,
                req,
                res,
                false,
                customName,
                cachedMime
              )
            ) {
              return;
            }
          } else if (cachedMime.startsWith('video/')) {
            const meta = extractVideoMetadataAndThumb(localFilePath);
            if (
              meta.thumbPath &&
              streamLocalCachedFile(
                meta.thumbPath,
                req,
                res,
                false,
                `${customName}.jpg`,
                'image/jpeg'
              )
            ) {
              return;
            }
          }
        } else if (
          streamLocalCachedFile(localFilePath, req, res, isDownload, customName)
        ) {
          return;
        }
      }

      if (!isTelegramConfigured()) {
        res
          .status(503)
          .send(
            'Telegram storage credentials are not configured on the server'
          );
        return;
      }

      // Resolve authoritative Telegram file_id & message_id strictly from server state + signed token
      const known = KNOWN_VAULT_FILES[fileId];
      const localMeta = readLocalMeta(fileId);
      const metaTelegramFileId =
        localMeta?.telegramFileId || known?.telegramFileId || '';
      const metaMessageId =
        verifiedSig.messageId > 1
          ? verifiedSig.messageId
          : Number(localMeta?.messageId || known?.messageId || 0);
      const resolvedFileId = metaTelegramFileId || fileId;
      const fallbackMime =
        localMeta?.mimeType ||
        known?.mimeType ||
        detectMimeFromBuffer(Buffer.alloc(0), customName);

      // Step B: Standard Telegram Bot API file_id (<20MB) via getFile + IPv4 proxy
      // Skip Bot API proxy when ?thumb=1 is requested for a video (never serve raw MP4 to an <img> tag!)
      const isVideoRequest = fallbackMime.startsWith('video/');
      if (
        !(isThumb && isVideoRequest) &&
        !resolvedFileId.startsWith('tgmsg_') &&
        !resolvedFileId.startsWith('tg_local_') &&
        !resolvedFileId.startsWith('tgfast_')
      ) {
        try {
          const tgFilePath = await resolveTelegramFilePath(resolvedFileId);
          const proxied = await proxyTelegramFileDownloadIpv4({
            tgFilePath,
            rangeHeader: isThumb ? undefined : rangeHeader,
            isDownload: isThumb ? false : isDownload,
            customName,
            fallbackMime,
            res,
          });
          if (proxied) {
            return;
          }
        } catch {
          // Fall through to GramJS MTProto
        }
      }

      // Step C: Resolve Telegram Channel Message via authoritative messageId
      const extractedMsgId =
        metaMessageId > 1
          ? metaMessageId
          : resolvedFileId.startsWith('tgmsg_')
          ? Number(resolvedFileId.split('_')[1] || 0)
          : 0;

      if (extractedMsgId <= 1 && !known) {
        res.status(404).send('Media file not found');
        return;
      }

      const msg = await resolveTelegramChannelMessage(
        extractedMsgId,
        known?.fileName || customName
      );
      if (msg && msg.media) {
        // Fast thumbnail extraction for ?thumb=1 (serves ~15KB JPEG for both videos & photos!)
        const msgDocMime = String((msg.media as any)?.document?.mimeType || '');
        const msgIsVideo =
          msgDocMime.startsWith('video/') || fallbackMime.startsWith('video/');
        if (isThumb) {
          const thumbReady = await ensureMediaThumbnail({
            fileId,
            localFilePath,
            messageId: extractedMsgId,
            customName: known?.fileName || customName,
            initialMsg: msg,
          });
          if (
            thumbReady &&
            streamLocalCachedFile(
              thumbFilePath,
              req,
              res,
              false,
              `${customName}.jpg`,
              'image/jpeg'
            )
          ) {
            return;
          }
          // Never fall through to downloading a full video into RAM for an <img> thumbnail request
          if (msgIsVideo) {
            res.status(404).send('Video thumbnail unavailable');
            return;
          }
        }

        const docSize = Number((msg.media as any)?.document?.size || 0);
        if (!isThumb && docSize > 0 && (rangeHeader || docSize > 15 * 1024 * 1024)) {
          const streamed = await streamTelegramMessageRangeViaMtProto({
            fileId,
            localFilePath,
            msg,
            req,
            res,
            isDownload,
            customName: known?.fileName || customName,
          });
          if (streamed) {
            return;
          }
        }

        // Deduplicated, concurrency-limited atomic download for photos & small documents
        const downloaded = await ensureAtomicMediaDownload({
          fileId,
          localFilePath,
          messageId: extractedMsgId,
          customName: known?.fileName || customName,
          initialMsg: msg,
        });
        if (
          downloaded &&
          streamLocalCachedFile(
            localFilePath,
            req,
            res,
            isThumb ? false : isDownload,
            known?.fileName || customName
          )
        ) {
          return;
        }
      }

      res.status(404).send('Media file not found on Telegram channel');
    } catch (error) {
      if (!res.headersSent) {
        res
          .status(500)
          .send(
            error instanceof Error ? error.message : 'Telegram streaming error'
          );
      }
    }
  };

  app.get('/api/telegram/stream/:fileId', streamRateLimit, handleStream);
  app.get('/api/drive/stream/:fileId', streamRateLimit, handleStream);

  // 4. Authorized Delete Sync Endpoint (POST /api/telegram/delete)
  // Verifies uploader ownership (via Firestore or local upload meta) or Admin role BEFORE deleting.
  app.post(
    '/api/telegram/delete',
    writeRateLimit,
    requireWhitelistedUser,
    async (req: AuthedRequest, res) => {
      try {
        const user = req.vaultUser!;
        const { docId, fileId } = req.body || {};
        const cleanDocId = String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const cleanFileId = String(fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');

        let targetMessageId = 0;
        let resolvedFileId = cleanFileId;
        let authorized = user.isAdmin;

        // Verify ownership from Firestore when deleting a Firestore-backed media record
        if (
          cleanDocId &&
          !cleanDocId.startsWith('tgchan_') &&
          !cleanDocId.startsWith('optimistic_')
        ) {
          const fsRes = await firestoreRestGetDocument(
            'media_files',
            cleanDocId,
            user.rawToken
          );
          if (fsRes.status === 200 && fsRes.fields) {
            const uploaderEmail = readFsString(
              fsRes.fields,
              'uploader_email'
            ).toLowerCase();
            if (uploaderEmail === user.email || user.isAdmin) {
              authorized = true;
            }
            const docMsgId = readFsNumber(fsRes.fields, 'message_id');
            if (docMsgId > 1) targetMessageId = docMsgId;
            const docFileId =
              readFsString(fsRes.fields, 'file_id') ||
              readFsString(fsRes.fields, 'drive_file_id');
            if (docFileId) resolvedFileId = docFileId;
          }
        }

        // Also check local upload cache owner for freshly uploaded items not yet synced
        const localMeta = resolvedFileId ? readLocalMeta(resolvedFileId) : null;
        if (localMeta) {
          if (localMeta.ownerUid && localMeta.ownerUid === user.uid) {
            authorized = true;
          }
          if (targetMessageId <= 1 && localMeta.messageId && localMeta.messageId > 1) {
            targetMessageId = Number(localMeta.messageId);
          }
        }

        if (!authorized) {
          res.status(403).json({
            ok: false,
            error: 'Only the uploader or Admin can delete this media item',
          });
          return;
        }

        if (
          targetMessageId <= 1 &&
          resolvedFileId &&
          KNOWN_VAULT_FILES[resolvedFileId]
        ) {
          targetMessageId = KNOWN_VAULT_FILES[resolvedFileId].messageId;
        }

        if (resolvedFileId && pendingChannelDeliveries.has(resolvedFileId)) {
          try {
            const finished = await pendingChannelDeliveries.get(resolvedFileId);
            if (finished?.messageId) {
              targetMessageId = finished.messageId;
            }
          } catch {}
        }

        if (resolvedFileId) {
          if (targetMessageId <= 1 && resolvedFileId.startsWith('tgmsg_')) {
            targetMessageId = Number(resolvedFileId.split('_')[1] || 0);
          }
          try {
            const localFilePath = safeVaultPath(resolvedFileId);
            const metaPath = `${localFilePath}.meta.json`;
            const thumbPath = `${localFilePath}.thumb.jpg`;
            if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
            if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
            if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
          } catch {}
        }

        let telegramDeleted = false;
        const chatId = getTelegramChatId();
        if (targetMessageId > 1) {
          markChannelMessageDeleted(targetMessageId);
          if (isTelegramConfigured() && chatId) {
            try {
              const tgData = await telegramBotApiJson<{ ok?: boolean }>(
                'deleteMessage',
                {
                  chat_id: chatId,
                  message_id: targetMessageId,
                }
              );
              telegramDeleted = Boolean(tgData?.ok);
            } catch {}
          }
        }

        res.json({
          ok: true,
          telegramDeleted,
          messageId: targetMessageId,
        });
      } catch (error) {
        res.status(500).json({
          ok: false,
          error:
            error instanceof Error ? error.message : 'Telegram delete sync error',
        });
      }
    }
  );

  // 5. Authenticated Channel Media Feed Endpoint (GET /api/telegram/channel-feed)
  // Returns group channel media items with freshly minted per-file stream tokens.
  app.get(
    '/api/telegram/channel-feed',
    apiRateLimit,
    requireWhitelistedUser,
    async (req: AuthedRequest, res) => {
      try {
        const user = req.vaultUser!;
        const byMessageId = new Map<
          number,
          {
            id: string;
            title: string;
            drive_file_id: string;
            file_id: string;
            message_id: number;
            mime_type: string;
            size_bytes: number;
            uploader_email: string;
            uploader_name: string;
            visibility: 'group';
            shared_with: string[];
            created_at_ms: number;
            stream_sig: string;
          }
        >();

        for (const [key, entry] of Object.entries(KNOWN_VAULT_FILES)) {
          if (deletedChannelMessageIds.has(entry.messageId)) continue;
          if (byMessageId.has(entry.messageId) && !key.startsWith('tgmsg_')) {
            continue;
          }
          const createdMs = (entry.createdAtSec || 1793594475) * 1000;
          const canonicalFileId = key.startsWith('tgmsg_')
            ? key
            : entry.telegramFileId || key;
          byMessageId.set(entry.messageId, {
            id: `tgchan_${entry.messageId}`,
            title: entry.title || entry.fileName,
            drive_file_id: canonicalFileId,
            file_id: canonicalFileId,
            message_id: entry.messageId,
            mime_type: entry.mimeType,
            size_bytes: entry.sizeBytes,
            uploader_email: ADMIN_EMAIL,
            uploader_name: 'Azad',
            visibility: 'group',
            shared_with: [],
            created_at_ms: createdMs,
            stream_sig: mintMediaStreamToken({
              fileId: canonicalFileId,
              messageId: entry.messageId,
              uid: user.uid,
            }),
          });
        }

        const items = Array.from(byMessageId.values()).sort(
          (a, b) => b.created_at_ms - a.created_at_ms
        );

        res.json({
          ok: true,
          configured: isTelegramConfigured(),
          items,
        });
      } catch (err) {
        res.status(500).json({
          ok: false,
          items: [],
          error: err instanceof Error ? err.message : 'Channel feed error',
        });
      }
    }
  );

  // Vite middleware for development or static serving for production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `MyFriendZone Vault Server running on http://localhost:${PORT} (Telegram Storage: ${
        isTelegramConfigured() ? 'Configured' : 'Awaiting Environment Secrets'
      })`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start MyFriendZone Vault server:', err);
  process.exit(1);
});
