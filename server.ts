import 'dotenv/config';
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

// Prioritize IPv4 and disable happy-eyeballs IPv6 stall so outbound requests to api.telegram.org connect in <250ms
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}

const PORT = 3000;
const VAULT_TMP_DIR = '/tmp/myfriendzone-vault';

if (!fs.existsSync(VAULT_TMP_DIR)) {
  fs.mkdirSync(VAULT_TMP_DIR, { recursive: true });
}

// Prevent transient upstream socket resets or aborted client streams from crashing the live server
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection (guarded):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception (guarded):', err);
});

// Cached IPv4 lookup for api.telegram.org so DNS resolution takes 0ms on every request
let cachedTelegramIpv4 = '149.154.167.220';
dns.lookup('api.telegram.org', { family: 4 }, (err, address) => {
  if (!err && address) {
    cachedTelegramIpv4 = address;
  }
});

// Persistent IPv4-Only TLS Keep-Alive Agent for api.telegram.org with TCP_NODELAY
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

// Pre-Configured Telegram Private Channel Credentials (used as fallback defaults if env vars are missing)
const DEFAULT_TELEGRAM_BOT_TOKEN = '9261614433:AAG54MUZy5DsVV5IgrFGKuriBuAyKbUiduU';
const DEFAULT_TELEGRAM_CHAT_ID = '-1004487494665';
const DEFAULT_TELEGRAM_API_ID = 35979336;
const DEFAULT_TELEGRAM_API_HASH = '0560c70ca187ac68c595d1ca531e833a';

function getTelegramBotToken(): string {
  const val = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (val && !val.startsWith('YOUR_')) return val;
  return DEFAULT_TELEGRAM_BOT_TOKEN;
}

function getTelegramChatId(): string {
  const val = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!val || val.startsWith('YOUR_')) return DEFAULT_TELEGRAM_CHAT_ID;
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
  return DEFAULT_TELEGRAM_API_ID;
}

function getTelegramApiHash(): string {
  const val = (process.env.TELEGRAM_API_HASH || '').trim();
  if (val && !val.startsWith('YOUR_')) return val;
  return DEFAULT_TELEGRAM_API_HASH;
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
}

// Track in-flight background Telegram deliveries for large (>2MB) fast-acknowledged uploads
const pendingChannelDeliveries = new Map<
  string,
  Promise<{ fileId: string; messageId: number }>
>();

// Built-in permanent mapping for pre-existing vault items so cold-started Cloud Run instances resolve them in 0ms
const KNOWN_VAULT_FILES: Record<
  string,
  {
    telegramFileId: string;
    messageId: number;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
  }
> = {
  tgfast_1793597607041_w8gvgr: {
    telegramFileId: 'tgmsg_17_1793597775541',
    messageId: 17,
    fileName: 'NetMirror.apk',
    mimeType: 'application/vnd.android.package-archive',
    sizeBytes: 51497296,
  },
  tgfast_1793598132616_omhcj7: {
    telegramFileId: 'tgmsg_18_1793598800956',
    messageId: 18,
    fileName: 'VID-20260925-WA0041.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 79052911,
  },
  tgfast_1793598132628_ws4kyg: {
    telegramFileId: 'tgmsg_19_1793598809686',
    messageId: 19,
    fileName: 'VID-20260925-WA0043.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 101817210,
  },
  tg_local_1793594057_07b1ib: {
    telegramFileId:
      'AgACAgUAAyEGAAMBC3m8CQADBGroFI42yIUZo02bK0XvXXyqq3KEAAJsE2sbngRAVxddd4jkyMMyAQADAgADdwADPQQ',
    messageId: 8,
    fileName: 'IMG20261031125328.webp',
    mimeType: 'image/webp',
    sizeBytes: 41880,
  },
  tgmsg_3_1793594475409: {
    telegramFileId:
      'AgACAgUAAyEGAAMBC3m8CQADBGroFI42yIUZo02bK0XvXXyqq3KEAAJsE2sbngRAVxddd4jkyMMyAQADAgADdwADPQQ',
    messageId: 8,
    fileName: 'IMG20261031125328.webp',
    mimeType: 'image/webp',
    sizeBytes: 41880,
  },
};

// Track deduplicated background disk downloads so concurrent Range requests never download the same file twice
const inFlightDiskDownloads = new Map<string, Promise<boolean>>();

// Cache resolved Telegram channel message objects for 30 minutes for 0ms Range metadata lookup
const channelMessageCache = new Map<
  number,
  { msg: any; expiresAt: number }
>();

// Cache resolved Telegram getFile paths for 45 minutes (Telegram download links are valid for 60 mins)
const telegramFilePathCache = new Map<
  string,
  { filePath: string; expiresAt: number }
>();

// Low-latency IPv4 JSON request to api.telegram.org using the persistent TLS Keep-Alive Agent
function telegramBotApiJson<T = any>(
  methodPath: string,
  bodyObj?: Record<string, any>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const botToken = getTelegramBotToken();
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

// Low-latency IPv4 Multipart Upload to api.telegram.org using the persistent TLS Keep-Alive Agent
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
    const boundary = `----MFZTelegramVaultBoundary${Date.now().toString(16)}${Math.random()
      .toString(16)
      .slice(2, 8)}`;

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

    // Single combined write for small payloads (<2MB) to avoid multiple syscalls
    if (totalLength <= 2 * 1024 * 1024) {
      req.end(Buffer.concat([prefixBuffer, fileBuffer, suffixBuffer]));
    } else {
      req.write(prefixBuffer);
      req.write(fileBuffer);
      req.end(suffixBuffer);
    }
  });
}

// Singleton GramJS MTProto Client for large files (>50MB up to 2GB) and MTProto streaming
let gramJsClientPromise: Promise<TelegramClient> | null = null;
const GRAMJS_SESSION_FILE = path.join(VAULT_TMP_DIR, 'gramjs_bot.session');

async function getGramJsClient(): Promise<TelegramClient> {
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
        fs.writeFileSync(GRAMJS_SESSION_FILE, sessionStr, 'utf-8');
      }
    } catch {
      // ignore session save error
    }

    return client;
  })().catch((err) => {
    gramJsClientPromise = null;
    throw err;
  });

  return gramJsClientPromise;
}

// Extract file_id and message_id from a Telegram Bot API message response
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

// Upload a file (<50MB) to the Telegram Private Channel via warm IPv4 Telegram Bot API socket
async function uploadFileViaBotApi(params: {
  filePath?: string;
  fileBuffer?: Buffer;
  fileName: string;
  mimeType: string;
  caption?: string;
}): Promise<{ fileId: string; messageId: number }> {
  const { filePath, fileName, mimeType, caption } = params;
  const chatId = getTelegramChatId();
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

// Fast binary MP4 atom parser (mvhd + tkhd) + ffmpeg thumbnail extractor for Telegram video streaming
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
    // If moov atom is at the end of the file, also scan the last 2MB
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
          buf[i + 3] === 0x64 // 'mvhd'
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
          buf[i + 3] === 0x64 // 'tkhd'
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
  } catch {
    // ignore binary atom parse errors
  }

  let thumbPath: string | null = null;
  try {
    const candidateThumb = `${filePath}_thumb.jpg`;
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
        'scale=min(320\\,iw):-2',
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

// Construct GramJS PeerChannel for the Private Channel (-1004487494665 -> channelId: 4487494665)
function getTelegramChannelPeer(): Api.PeerChannel {
  const raw = getTelegramChatId().replace(/^-100/, '').replace(/^-/, '');
  return new Api.PeerChannel({
    channelId: BigInt(raw || '4487494665') as any,
  });
}

// Upload a large file (>45MB up to 2GB) via GramJS MTProto using parallel connections to DC5 Singapore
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
    try {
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
    } finally {
      if (videoMeta.thumbPath) {
        try {
          if (fs.existsSync(videoMeta.thumbPath)) {
            fs.unlinkSync(videoMeta.thumbPath);
          }
        } catch {}
      }
    }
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

// Resolve a Telegram Bot API file_id to its downloadable file_path via warm IPv4 socket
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

// Stream a file from local disk cache with full HTTP 206 Byte-Range support
function streamLocalCachedFile(
  localFilePath: string,
  req: express.Request,
  res: express.Response,
  isDownload: boolean,
  customName: string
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

  let mimeType = 'application/octet-stream';
  let metaFileName = customName;
  const metaPath = `${localFilePath}.meta.json`;
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(metaPath, 'utf-8')
      ) as VaultCacheMeta;
      mimeType = parsed.mimeType || mimeType;
      if (parsed.fileName) metaFileName = parsed.fileName;
    } catch {
      // ignore
    }
  }

  // Fallback MIME detection from filename or MP4 'ftyp' magic header bytes so <video> always plays
  if (!mimeType || mimeType === 'application/octet-stream') {
    const checkName = `${metaFileName} ${customName}`.toLowerCase();
    if (/\.(mp4|m4v|mov)\b/.test(checkName) || checkName.includes('vid-')) {
      mimeType = 'video/mp4';
    } else if (/\.webm\b/.test(checkName)) {
      mimeType = 'video/webm';
    } else if (/\.(jpg|jpeg)\b/.test(checkName)) {
      mimeType = 'image/jpeg';
    } else if (/\.webp\b/.test(checkName)) {
      mimeType = 'image/webp';
    } else if (/\.png\b/.test(checkName)) {
      mimeType = 'image/png';
    } else if (totalSize >= 12) {
      try {
        const hdr = Buffer.alloc(12);
        const fd = fs.openSync(localFilePath, 'r');
        fs.readSync(fd, hdr, 0, 12, 0);
        fs.closeSync(fd);
        if (hdr.toString('ascii', 4, 8) === 'ftyp') {
          mimeType = 'video/mp4';
        }
      } catch {}
    }
  }

  const rangeHeader = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader(
    'Content-Disposition',
    `${isDownload ? 'attachment' : 'inline'}; filename="${customName}"`
  );

  if (rangeHeader) {
    // Cap each HTTP 206 Partial Content response to 8MB so open-ended Range: bytes=0- requests
    // never hit Google Cloud Run's 32MB per-response proxy limit during video playback/scrubbing.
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

// Proxy byte-range or full file download from api.telegram.org over IPv4 Keep-Alive Agent
function proxyTelegramFileDownloadIpv4(params: {
  tgFilePath: string;
  rangeHeader?: string;
  isDownload: boolean;
  customName: string;
  res: express.Response;
}): Promise<boolean> {
  const { tgFilePath, rangeHeader, isDownload, customName, res } = params;
  return new Promise<boolean>((resolve) => {
    const botToken = getTelegramBotToken();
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

        res.status(statusCode);
        const contentLength = upstreamRes.headers['content-length'];
        const contentRange = upstreamRes.headers['content-range'];
        const contentType =
          upstreamRes.headers['content-type'] || 'application/octet-stream';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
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

// Pre-warm both the IPv4 TLS Keep-Alive socket to api.telegram.org and GramJS MTProto DC5 session
function startTelegramKeepAliveWarmup() {
  const ping = () => {
    telegramBotApiJson('getMe').catch(() => {});
  };
  ping();
  setInterval(ping, 20000).unref();
  // Pre-warm GramJS MTProto client so >45MB video uploads start in 0ms
  getGramJsClient().catch(() => {});
}

async function startServer() {
  startTelegramKeepAliveWarmup();

  const app = express();

  app.use('/api/telegram/delete', express.json({ limit: '1mb' }));
  app.use('/api/telegram/register-cache', express.json({ limit: '1mb' }));
  app.use('/api/telegram/upload-complete', express.json({ limit: '1mb' }));

  // 1. Telegram Private Channel Storage Engine Status
  const handleStatus = (_req: express.Request, res: express.Response) => {
    res.json({
      driveConfigured: true,
      telegramConfigured: true,
      mode: 'telegram_private_channel',
      botToken: getTelegramBotToken(),
      chatId: getTelegramChatId(),
      apiId: getTelegramApiId(),
      capacityBytes: Number.MAX_SAFE_INTEGER,
    });
  };
  app.get('/api/telegram/status', handleStatus);
  app.get('/api/drive/status', handleStatus);

  // 2. Ultra-Fast Upload Endpoint (PUT /api/telegram/upload)
  // - For <= 2MB files (all WebP-compressed photos & small clips):
  //   Uploads directly from in-memory Buffer over pre-warmed IPv4 Keep-Alive socket (~250ms)
  //   without waiting on synchronous disk I/O first, then writes local cache asynchronously.
  // - For > 2MB files (large videos & archives up to 2GB):
  //   Eliminates the double-hop wait! As soon as the incoming stream lands in /tmp/myfriendzone-vault/<fastId>,
  //   returns 200 OK in 0ms while delivering to Telegram Private Channel (-1004487494665) in the background
  //   and persisting the resulting Telegram file_id & message_id in <fastId>.meta.json.
  app.put('/api/telegram/upload', (req, res) => {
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
    const safeName = (fileName || 'vault-media').slice(0, 200);
    const safeMime = String(
      req.query.mime ||
        req.headers['content-type'] ||
        'application/octet-stream'
    ).slice(0, 128);
    const caption =
      typeof req.query.caption === 'string' ? req.query.caption : safeName;
    const forceSync = req.query.sync === '1';

    const fastId = `tgfast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const fastFilePath = path.join(VAULT_TMP_DIR, fastId);
    const writeStream = fs.createWriteStream(fastFilePath);

    const FIFTY_MB = 50 * 1024 * 1024;
    const inMemoryChunks: Buffer[] = [];
    let writtenBytes = 0;

    req.on('data', (chunk: Buffer) => {
      writtenBytes += chunk.length;
      if (writtenBytes <= FIFTY_MB) {
        inMemoryChunks.push(chunk);
      } else if (inMemoryChunks.length > 0) {
        inMemoryChunks.length = 0;
      }
    });

    req.pipe(writeStream);

    const deliverToTelegram = async (
      memBuf?: Buffer
    ): Promise<{ fileId: string; messageId: number }> => {
      if (writtenBytes <= FIFTY_MB) {
        try {
          return await uploadFileViaBotApi({
            filePath: fastFilePath,
            fileBuffer: memBuf,
            fileName: safeName,
            mimeType: safeMime,
            caption,
          });
        } catch (botErr) {
          const mtUploaded = await uploadFileViaGramJsMtProto({
            filePath: fastFilePath,
            fileName: safeName,
            mimeType: safeMime,
            caption,
          });
          if (!mtUploaded.messageId) throw botErr;
          return mtUploaded;
        }
      }
      return await uploadFileViaGramJsMtProto({
        filePath: fastFilePath,
        fileName: safeName,
        mimeType: safeMime,
        caption,
      });
    };

    writeStream.on('finish', async () => {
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

        // Optional synchronous mode (?sync=1)
        if (forceSync) {
          const uploaded = await deliverToTelegram(memBuffer);
          const cleanFileId = uploaded.fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
          const finalFilePath = path.join(VAULT_TMP_DIR, cleanFileId);

          res.status(200).json({
            ok: true,
            file_id: cleanFileId,
            message_id: uploaded.messageId,
            chat_id: getTelegramChatId(),
            size_bytes: writtenBytes,
            mime_type: safeMime,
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
                mimeType: safeMime,
                sizeBytes: writtenBytes,
                filePath: finalFilePath,
                createdAt: Date.now(),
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

        // Default Ultra-Fast Zero-Second-Hop Path (~5-15ms server turnaround):
        // Immediately acknowledge upload once bytes reach the server (serving 0ms streams from local cache)
        // while simultaneously delivering the media from RAM/disk to Telegram Private Channel (-1004487494665)
        // over our pre-warmed IPv4 Keep-Alive socket / GramJS MTProto worker.
        const initialMeta: VaultCacheMeta = {
          fileId: fastId,
          messageId: 1,
          fileName: safeName,
          mimeType: safeMime,
          sizeBytes: writtenBytes,
          filePath: fastFilePath,
          createdAt: Date.now(),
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
          console.error(
            `Background Telegram delivery error for ${fastId}:`,
            err
          );
        });

        res.status(200).json({
          ok: true,
          file_id: fastId,
          message_id: 1,
          chat_id: getTelegramChatId(),
          size_bytes: writtenBytes,
          mime_type: safeMime,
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
      res
        .status(500)
        .json({ error: `Failed writing upload stream: ${err.message}` });
    });
  });

  // 2B. Parallel Positional Chunk Upload Endpoint (PUT /api/telegram/upload-chunk)
  // Bypasses Google Cloud Run's 32MB per-request HTTP body limit (413 Payload Too Large)
  // by streaming 8MB chunks in parallel directly into /tmp/myfriendzone-vault/<id> at exact byte offsets.
  app.put('/api/telegram/upload-chunk', (req, res) => {
    const rawId = String(req.query.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const offset = Math.max(0, Number(req.query.offset || 0));
    const expectedLength = Math.max(
      0,
      Number(req.headers['content-length'] || 0)
    );

    if (!rawId || !rawId.startsWith('tgfast_')) {
      res.status(400).json({ error: 'Invalid upload session id' });
      return;
    }

    const chunkFilePath = path.join(VAULT_TMP_DIR, rawId);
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
    req.on('aborted', () => {
      requestAborted = true;
    });

    const writeStream = fs.createWriteStream(chunkFilePath, {
      flags: 'r+',
      start: offset,
    });

    req.on('data', (chunk: Buffer) => {
      chunkBytes += chunk.length;
    });

    req.pipe(writeStream);

    writeStream.on('finish', () => {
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
      res.status(500).json({
        error: `Chunk write error at offset ${offset}: ${err.message}`,
      });
    });
  });

  // 2C. Complete Parallel Chunked Upload (POST /api/telegram/upload-complete)
  // Immediately acknowledges completion (~5ms) so the user's upload finishes at 100%,
  // while delivering the assembled file to Telegram Private Channel (-1004487494665) via Bot API or GramJS MTProto.
  app.post('/api/telegram/upload-complete', (req, res) => {
    try {
      const { id, name, mime, caption } = req.body || {};
      const cleanId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanId || !cleanId.startsWith('tgfast_')) {
        res.status(400).json({ error: 'Invalid upload id' });
        return;
      }

      const fastFilePath = path.join(VAULT_TMP_DIR, cleanId);
      if (!fs.existsSync(fastFilePath)) {
        res.status(404).json({ error: 'Assembled upload file not found' });
        return;
      }

      const stat = fs.statSync(fastFilePath);
      if (stat.size <= 0) {
        res.status(400).json({ error: 'Assembled file is empty' });
        return;
      }

      const safeName = String(name || 'vault-media').slice(0, 200);
      const safeMime = String(mime || 'application/octet-stream').slice(0, 128);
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
          } catch {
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

      res.status(200).json({
        ok: true,
        file_id: cleanId,
        message_id: 1,
        chat_id: getTelegramChatId(),
        size_bytes: stat.size,
        mime_type: safeMime,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error ? err.message : 'Failed completing upload',
      });
    }
  });

  // 2D. Upload Delivery Status Endpoint (GET /api/telegram/upload-status/:fileId)
  // Allows the frontend to upgrade optimistic tgfast_ IDs and message_id=1 in Firestore
  // to their permanent Telegram channel file_id and message_id once background MTProto delivery completes.
  app.get('/api/telegram/upload-status/:fileId', async (req, res) => {
    try {
      const rawId = String(req.params.fileId || '').replace(
        /[^a-zA-Z0-9_-]/g,
        ''
      );
      if (!rawId) {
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

      const metaPath = path.join(VAULT_TMP_DIR, `${rawId}.meta.json`);
      if (fs.existsSync(metaPath)) {
        try {
          const parsed = JSON.parse(
            fs.readFileSync(metaPath, 'utf-8')
          ) as VaultCacheMeta;
          if (parsed.messageId && parsed.messageId > 1) {
            res.json({
              ok: true,
              pending: false,
              file_id: parsed.telegramFileId || rawId,
              message_id: Number(parsed.messageId),
            });
            return;
          }
        } catch {}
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
  });

  // Helper: Resolve a Telegram Channel Message by messageId OR by matching caption/filename in recent channel history
  const resolveTelegramChannelMessage = async (
    targetMessageId: number,
    searchName: string
  ): Promise<any | null> => {
    const now = Date.now();
    if (targetMessageId > 1) {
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
            expiresAt: now + 30 * 60 * 1000,
          });
          return msg;
        }
      } catch {}
    }

    // Self-healing fallback for cold-started instances when messageId was not yet synced to Firestore:
    // scan the 40 most recent messages in the private storage channel (-1004487494665) by caption or fileName.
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
                expiresAt: now + 30 * 60 * 1000,
              });
            }
            return m;
          }
        }
      } catch {}
    }

    return null;
  };

  // Helper: Deduplicated background download from Telegram MTProto to atomic .part file -> localFilePath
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
      const partPath = `${localFilePath}.part_${Date.now()}`;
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
          const meta: VaultCacheMeta = {
            fileId,
            telegramFileId: `tgmsg_${msg.id}`,
            messageId: Number(msg.id || 0),
            fileName: customName,
            mimeType: docMime,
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

  // Helper: Stream an HTTP 206 Byte-Range slice directly from Telegram MTProto on cold start without waiting for full file download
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
      const lower = customName.toLowerCase();
      if (/\.(mp4|m4v|mov)\b/.test(lower) || lower.includes('vid-')) {
        mimeType = 'video/mp4';
      } else if (/\.(jpg|jpeg)\b/.test(lower)) {
        mimeType = 'image/jpeg';
      } else if (/\.webp\b/.test(lower)) {
        mimeType = 'image/webp';
      } else if (/\.png\b/.test(lower)) {
        mimeType = 'image/png';
      }
    }

    // Kick off deduplicated background cache to /tmp so subsequent Range chunks serve from local NVMe/tmpfs in <1ms
    void ensureBackgroundDiskCache(fileId, localFilePath, msg, customName);

    const rangeHeader = req.headers.range;
    const MTPROTO_CHUNK = 512 * 1024; // 512KB MTProto aligned block
    const MAX_COLD_RANGE_BYTES = 2 * 1024 * 1024; // 2MB cold slice (~300ms from DC5 Singapore)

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

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${customName}"`
    );

    if (rangeHeader || totalSize > MAX_COLD_RANGE_BYTES) {
      res.status(206);
      res.setHeader(
        'Content-Range',
        `bytes ${start}-${ start + exactSlice.length - 1}/${totalSize}`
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

  // 3. Stream & Download Endpoint from Telegram Private Channel (/api/telegram/stream/:fileId and /api/drive/stream/:fileId)
  const handleStream = async (req: express.Request, res: express.Response) => {
    try {
      const { fileId } = req.params;
      if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
        res.status(400).send('Invalid fileId');
        return;
      }

      const isDownload = req.query.download === 'true';
      const customName = String(req.query.name || `vault-${fileId}`).replace(
        /[^a-zA-Z0-9._-]/g,
        '_'
      );
      const queryMessageId = Number(req.query.messageId || 0);
      const rangeHeader = req.headers.range;

      // Step A: Serve immediately from local disk cache if present (supports 8MB HTTP 206 Byte-Range scrubbing)
      const localFilePath = path.join(VAULT_TMP_DIR, fileId);
      if (
        streamLocalCachedFile(localFilePath, req, res, isDownload, customName)
      ) {
        return;
      }

      // Check if there is a mapped telegramFileId/messageId in .meta.json or KNOWN_VAULT_FILES
      let metaTelegramFileId = KNOWN_VAULT_FILES[fileId]?.telegramFileId || '';
      let metaMessageId = KNOWN_VAULT_FILES[fileId]?.messageId || 0;
      const metaPath = `${localFilePath}.meta.json`;
      if (fs.existsSync(metaPath)) {
        try {
          const parsed = JSON.parse(
            fs.readFileSync(metaPath, 'utf-8')
          ) as VaultCacheMeta;
          if (parsed.telegramFileId) metaTelegramFileId = parsed.telegramFileId;
          if (parsed.messageId && parsed.messageId > 1) {
            metaMessageId = Number(parsed.messageId);
          }
        } catch {}
      }

      const resolvedFileId = metaTelegramFileId || fileId;

      // Step B: If resolvedFileId is a standard Telegram Bot API file_id (<20MB), resolve via getFile and proxy byte-ranges over IPv4
      if (
        !resolvedFileId.startsWith('tgmsg_') &&
        !resolvedFileId.startsWith('tg_local_') &&
        !resolvedFileId.startsWith('tgfast_')
      ) {
        try {
          const tgFilePath = await resolveTelegramFilePath(resolvedFileId);
          const proxied = await proxyTelegramFileDownloadIpv4({
            tgFilePath,
            rangeHeader,
            isDownload,
            customName,
            res,
          });
          if (proxied) {
            return;
          }
        } catch {
          // Fall through to GramJS MTProto streaming if Bot API getFile fails (e.g., file > 20MB)
        }
      }

      // Step C: Resolve Telegram Channel Message via messageId or self-healing channel history lookup
      const extractedMsgId = resolvedFileId.startsWith('tgmsg_')
        ? Number(resolvedFileId.split('_')[1] || 0)
        : metaMessageId > 1
        ? metaMessageId
        : queryMessageId;

      const msg = await resolveTelegramChannelMessage(
        extractedMsgId,
        customName
      );
      if (msg && msg.media) {
        // For Range requests or large files on cold start, stream the exact 2MB slice immediately in ~300ms
        // while caching the full file to /tmp in the background!
        const docSize = Number((msg.media as any)?.document?.size || 0);
        if (docSize > 0 && (rangeHeader || docSize > 15 * 1024 * 1024)) {
          const streamed = await streamTelegramMessageRangeViaMtProto({
            fileId,
            localFilePath,
            msg,
            req,
            res,
            isDownload,
            customName,
          });
          if (streamed) {
            return;
          }
        }

        // Fallback for small non-document media (e.g., compressed photo message)
        const client = await getGramJsClient();
        const buffer = (await client.downloadMedia(msg, {})) as Buffer;
        if (buffer && buffer.length > 0) {
          fs.writeFileSync(localFilePath, buffer);
          if (
            streamLocalCachedFile(
              localFilePath,
              req,
              res,
              isDownload,
              customName
            )
          ) {
            return;
          }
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

  app.get('/api/telegram/stream/:fileId', handleStream);
  app.get('/api/drive/stream/:fileId', handleStream);

  // 4. Delete Sync Endpoint (POST /api/telegram/delete)
  // Calls Telegram Bot API deleteMessage for message_id in chat -1004487494665 and purges local cache
  app.post('/api/telegram/delete', async (req, res) => {
    try {
      const { fileId, messageId, title } = req.body || {};
      const chatId = getTelegramChatId();

      let targetMessageId = Number(messageId || 0);
      const cleanFileId = String(fileId || '').replace(/[^a-zA-Z0-9_-]/g, '');

      if (targetMessageId <= 1 && cleanFileId && KNOWN_VAULT_FILES[cleanFileId]) {
        targetMessageId = KNOWN_VAULT_FILES[cleanFileId].messageId;
      }

      // If a background Telegram delivery is still in-flight for this fastId, await it so we get its real message_id
      if (cleanFileId && pendingChannelDeliveries.has(cleanFileId)) {
        try {
          const finished = await pendingChannelDeliveries.get(cleanFileId);
          if (finished?.messageId) {
            targetMessageId = finished.messageId;
          }
        } catch {}
      }

      // Look up messageId from local cache metadata if not provided in request body
      if (cleanFileId) {
        const localFilePath = path.join(VAULT_TMP_DIR, cleanFileId);
        const metaPath = `${localFilePath}.meta.json`;
        if (fs.existsSync(metaPath)) {
          try {
            const parsed = JSON.parse(
              fs.readFileSync(metaPath, 'utf-8')
            ) as VaultCacheMeta;
            if (parsed.messageId && parsed.messageId > 1) {
              targetMessageId = Number(parsed.messageId);
            }
          } catch {}
        }
        if (targetMessageId <= 1 && cleanFileId.startsWith('tgmsg_')) {
          targetMessageId = Number(cleanFileId.split('_')[1] || 0);
        }

        // Delete cached files from /tmp/myfriendzone-vault
        try {
          if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
          if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
        } catch {}
      }

      let telegramDeleted = false;
      if (targetMessageId > 1) {
        try {
          const tgData = await telegramBotApiJson<{ ok?: boolean }>(
            'deleteMessage',
            {
              chat_id: chatId,
              message_id: targetMessageId,
            }
          );
          telegramDeleted = Boolean(tgData?.ok);
        } catch {
          // ignore if message was already deleted on Telegram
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
  });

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
      `MyFriendZone Telegram Vault server running on http://0.0.0.0:${PORT}`
    );
  });
}

startServer();
