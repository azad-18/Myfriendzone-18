/* eslint-disable no-restricted-globals */
/**
 * MyFriendZone Service Worker (v5)
 * - Caches App Shell, static bundles, fonts, and icons for offline boot
 * - Caches authorized Vault Media (/api/drive/stream/:fileId) with canonical keys
 *   (separating ?thumb=1 thumbnails from full media so thumbnails never overwrite full assets)
 * - Synthesizes HTTP 206 Partial Content byte-range responses from cached 200 OK blobs
 *   so <video> playback and <img> viewing work seamlessly when offline.
 */

const SHELL_CACHE = 'myfriendzone-shell-v5';
const VAULT_MEDIA_CACHE = 'myfriendzone-vault-media-v5';
const FONT_CACHE = 'myfriendzone-fonts-v5';

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest?v=4',
  '/pwa-192x192.png?v=4',
  '/pwa-512x512.png?v=4',
  '/pwa-maskable-512x512.png?v=4',
  '/apple-touch-icon.png?v=4',
];

function parseVaultStreamUrl(requestUrl) {
  try {
    const u = new URL(requestUrl, self.location.origin);
    const match = u.pathname.match(/^\/api\/(?:drive|telegram)\/stream\/([^/?#]+)/);
    if (!match) return null;
    const fileId = decodeURIComponent(match[1]);
    const isThumb = u.searchParams.get('thumb') === '1';
    const canonicalUrl = `${u.origin}/api/drive/stream/${encodeURIComponent(fileId)}${
      isThumb ? '?thumb=1' : ''
    }`;
    const isDownload = u.searchParams.get('download') === 'true';
    const fileName = u.searchParams.get('name') || `vault-${fileId}`;
    return {
      fileId,
      isThumb,
      canonicalUrl,
      isDownload,
      fileName,
    };
  } catch {
    return null;
  }
}

const inFlightMediaCaches = new Set();

async function listCachedVaultFileIds() {
  try {
    const cache = await caches.open(VAULT_MEDIA_CACHE);
    const requests = await cache.keys();
    const ids = [];
    for (const req of requests) {
      const parsed = parseVaultStreamUrl(req.url);
      if (parsed && parsed.fileId && !parsed.isThumb) {
        ids.push(parsed.fileId);
      }
    }
    return Array.from(new Set(ids));
  } catch {
    return [];
  }
}

async function broadcastToClients(message) {
  try {
    const clients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    for (const client of clients) {
      client.postMessage(message);
    }
  } catch {}
}

function isCacheableMediaResponse(response) {
  if (!response || !response.ok || response.status !== 200) return false;
  const ct = String(response.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json') || ct.includes('text/html') || ct.includes('text/plain')) {
    return false;
  }
  return true;
}

async function cacheFullVaultStream(fetchUrl, canonicalUrl, fileId) {
  if (!fetchUrl || !canonicalUrl || inFlightMediaCaches.has(canonicalUrl)) return false;
  inFlightMediaCaches.add(canonicalUrl);
  try {
    const cache = await caches.open(VAULT_MEDIA_CACHE);
    const existing = await cache.match(canonicalUrl);
    if (existing && isCacheableMediaResponse(existing)) {
      return true;
    }

    const response = await fetch(fetchUrl, {
      method: 'GET',
      credentials: 'same-origin',
    });

    if (isCacheableMediaResponse(response)) {
      await cache.put(canonicalUrl, response.clone());
      const cachedIds = await listCachedVaultFileIds();
      await broadcastToClients({
        type: 'VAULT_MEDIA_CACHED',
        fileId,
        cachedIds,
      });
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    inFlightMediaCaches.delete(canonicalUrl);
  }
}

async function serveCachedVaultMedia(cachedResponse, request, parsedInfo) {
  const rangeHeader = request.headers.get('range');
  const contentType =
    cachedResponse.headers.get('content-type') || 'application/octet-stream';
  const safeName = String(parsedInfo.fileName || 'vault-media').replace(
    /[^a-zA-Z0-9._-]/g,
    '_'
  );
  const disposition = `${
    parsedInfo.isDownload ? 'attachment' : 'inline'
  }; filename="${safeName}"`;

  if (rangeHeader) {
    try {
      const arrayBuffer = await cachedResponse.clone().arrayBuffer();
      const totalSize = arrayBuffer.byteLength;
      if (totalSize > 0) {
        const parts = rangeHeader.replace(/bytes=/i, '').split('-');
        const start = parseInt(parts[0], 10) || 0;
        const maxChunk = 2 * 1024 * 1024;
        const requestedEnd = parts[1]
          ? parseInt(parts[1], 10)
          : Math.min(start + maxChunk - 1, totalSize - 1);
        const end = Math.min(requestedEnd, totalSize - 1);

        if (start >= totalSize || start > end) {
          return new Response(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${totalSize}`,
            },
          });
        }

        const chunkBuffer = arrayBuffer.slice(start, end + 1);
        return new Response(chunkBuffer, {
          status: 206,
          statusText: 'Partial Content',
          headers: {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(chunkBuffer.byteLength),
            'Content-Disposition': disposition,
            'X-Vault-Offline-Cache': 'HIT-RANGE',
          },
        });
      }
    } catch {}
  }

  const body = await cachedResponse.clone().blob();
  return new Response(body, {
    status: 200,
    statusText: 'OK',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(body.size),
      'Accept-Ranges': 'bytes',
      'Content-Disposition': disposition,
      'X-Vault-Offline-Cache': 'HIT',
    },
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) =>
            fetch(url, { cache: 'reload' }).then((res) => {
              if (res && res.ok && res.status === 200) {
                return cache.put(url, res);
              }
              return null;
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const allowedCaches = new Set([SHELL_CACHE, VAULT_MEDIA_CACHE, FONT_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => {
            if (!allowedCaches.has(key)) {
              return caches.delete(key);
            }
            return null;
          })
        )
      )
      .then(() => self.clients.claim())
      .then(async () => {
        const cachedIds = await listCachedVaultFileIds();
        await broadcastToClients({
          type: 'CACHED_VAULT_IDS_LIST',
          cachedIds,
        });
      })
  );
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'GET_CACHED_VAULT_IDS') {
    event.waitUntil(
      (async () => {
        const cachedIds = await listCachedVaultFileIds();
        if (event.source && typeof event.source.postMessage === 'function') {
          event.source.postMessage({
            type: 'CACHED_VAULT_IDS_LIST',
            cachedIds,
          });
        } else {
          await broadcastToClients({
            type: 'CACHED_VAULT_IDS_LIST',
            cachedIds,
          });
        }
      })()
    );
    return;
  }

  if (data.type === 'CACHE_VAULT_ITEM' && data.fileId && data.url) {
    const parsed = parseVaultStreamUrl(data.url);
    if (parsed) {
      event.waitUntil(
        cacheFullVaultStream(data.url, parsed.canonicalUrl, parsed.fileId)
      );
    }
    return;
  }

  if (data.type === 'REMOVE_VAULT_ITEM' && data.fileId) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(VAULT_MEDIA_CACHE);
        const base = `${self.location.origin}/api/drive/stream/${encodeURIComponent(
          data.fileId
        )}`;
        await cache.delete(base);
        await cache.delete(`${base}?thumb=1`);
        const cachedIds = await listCachedVaultFileIds();
        await broadcastToClients({
          type: 'CACHED_VAULT_IDS_LIST',
          cachedIds,
        });
      })()
    );
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  const vaultParsed = parseVaultStreamUrl(request.url);
  if (vaultParsed) {
    const hasRange = Boolean(request.headers.get('range'));
    const isVideoReq = request.destination === 'video' || hasRange;
    if (isVideoReq && self.navigator && self.navigator.onLine !== false) {
      return;
    }

    event.respondWith(
      (async () => {
        const cache = await caches.open(VAULT_MEDIA_CACHE);

        if (!hasRange) {
          const cached = await cache.match(vaultParsed.canonicalUrl);
          if (cached && isCacheableMediaResponse(cached)) {
            return serveCachedVaultMedia(cached, request, vaultParsed);
          }
        }

        try {
          const networkResponse = await fetch(request);

          if (!hasRange && isCacheableMediaResponse(networkResponse)) {
            const contentLength = Number(
              networkResponse.headers.get('content-length') || 0
            );
            if (contentLength >= 0 && contentLength <= 15 * 1024 * 1024) {
              await cache.put(
                vaultParsed.canonicalUrl,
                networkResponse.clone()
              );
              if (!vaultParsed.isThumb) {
                listCachedVaultFileIds().then((cachedIds) => {
                  broadcastToClients({
                    type: 'VAULT_MEDIA_CACHED',
                    fileId: vaultParsed.fileId,
                    cachedIds,
                  });
                });
              }
            }
          }

          return networkResponse;
        } catch {
          const fallbackCached = await cache.match(vaultParsed.canonicalUrl);
          if (fallbackCached && isCacheableMediaResponse(fallbackCached)) {
            return serveCachedVaultMedia(fallbackCached, request, vaultParsed);
          }
          return new Response(
            JSON.stringify({
              error:
                'Offline: This vault item has not been cached on this device yet.',
            }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      })()
    );
    return;
  }

  if (
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com'
  ) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(FONT_CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const res = await fetch(request);
          if (res && (res.status === 200 || res.type === 'opaque')) {
            await cache.put(request, res.clone());
          }
          return res;
        } catch {
          return cached || Response.error();
        }
      })()
    );
    return;
  }

  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.includes('__vite') ||
    url.pathname.includes('@vite')
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const networkRes = await fetch(request);
          if (networkRes && networkRes.ok && networkRes.status === 200) {
            await cache.put('/', networkRes.clone());
          }
          return networkRes;
        } catch {
          const cachedRoot =
            (await cache.match(request)) ||
            (await cache.match('/')) ||
            (await cache.match('/index.html'));
          if (cachedRoot) return cachedRoot;
          return new Response(
            '<!doctype html><html><body style="background:#1A0508;color:#FFF5F7;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><p>MyFriendZone is offline. Reconnect once to finish caching the app shell.</p></body></html>',
            { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          );
        }
      })()
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const networkRes = await fetch(request);
        if (networkRes && networkRes.ok && networkRes.status === 200) {
          cache.put(request, networkRes.clone());
        }
        return networkRes;
      } catch {
        const cached = await cache.match(request);
        if (cached) return cached;
        return Response.error();
      }
    })()
  );
});
