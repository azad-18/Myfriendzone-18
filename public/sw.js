/* eslint-disable no-restricted-globals */
/**
 * MyFriendZone Service Worker (v1)
 * - Caches App Shell, static bundles, fonts, and icons for offline boot
 * - Caches Vault Media (/api/drive/stream/:fileId) with canonical keys
 * - Synthesizes HTTP 206 Partial Content byte-range responses from cached 200 OK blobs
 *   so <video> playback, scrubbing, and <img> viewing work seamlessly when offline.
 */

const SHELL_CACHE = 'myfriendzone-shell-v4';
const VAULT_MEDIA_CACHE = 'myfriendzone-vault-media-v4';
const FONT_CACHE = 'myfriendzone-fonts-v4';

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest?v=4',
  '/pwa-192x192.png?v=4',
  '/pwa-512x512.png?v=4',
  '/pwa-maskable-512x512.png?v=4',
  '/apple-touch-icon.png?v=4',
];

// Extract canonical cache URL and fileId for /api/drive/stream/:fileId requests
function parseVaultStreamUrl(requestUrl) {
  try {
    const u = new URL(requestUrl, self.location.origin);
    const match = u.pathname.match(/^\/api\/drive\/stream\/([^/?#]+)/);
    if (!match) return null;
    const fileId = decodeURIComponent(match[1]);
    const canonicalUrl = `${u.origin}/api/drive/stream/${encodeURIComponent(fileId)}`;
    const isDownload = u.searchParams.get('download') === 'true';
    const fileName = u.searchParams.get('name') || `vault-${fileId}`;
    return {
      fileId,
      canonicalUrl,
      isDownload,
      fileName,
    };
  } catch {
    return null;
  }
}

// Track in-flight background full-file caching to avoid duplicate fetches
const inFlightMediaCaches = new Set();

async function listCachedVaultFileIds() {
  try {
    const cache = await caches.open(VAULT_MEDIA_CACHE);
    const requests = await cache.keys();
    const ids = [];
    for (const req of requests) {
      const parsed = parseVaultStreamUrl(req.url);
      if (parsed && parsed.fileId) {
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
  } catch {
    // ignore
  }
}

async function cacheFullVaultStream(canonicalUrl, fileId) {
  if (!canonicalUrl || inFlightMediaCaches.has(canonicalUrl)) return false;
  inFlightMediaCaches.add(canonicalUrl);
  try {
    const cache = await caches.open(VAULT_MEDIA_CACHE);
    const existing = await cache.match(canonicalUrl);
    if (existing && existing.status === 200) {
      return true;
    }

    // Fetch full media without Range header so Cache API receives a 200 OK response
    const response = await fetch(canonicalUrl, {
      method: 'GET',
      credentials: 'same-origin',
    });

    if (response && response.ok && response.status === 200) {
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

// Build a 200 OK or 206 Partial Content response from a cached 200 OK response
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
        const maxChunk = 2 * 1024 * 1024; // Cap open-ended range slices to 2MB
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
    } catch {
      // Fallback to full response below if range slicing fails
    }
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

  if (data.type === 'CACHE_VAULT_ITEM' && data.fileId) {
    const parsed = parseVaultStreamUrl(
      data.url || `/api/drive/stream/${encodeURIComponent(data.fileId)}`
    );
    if (parsed) {
      event.waitUntil(cacheFullVaultStream(parsed.canonicalUrl, parsed.fileId));
    }
    return;
  }

  if (data.type === 'CACHE_VAULT_BATCH' && Array.isArray(data.items)) {
    event.waitUntil(
      (async () => {
        for (const item of data.items.slice(0, 30)) {
          if (!item || !item.fileId) continue;
          const parsed = parseVaultStreamUrl(
            item.url || `/api/drive/stream/${encodeURIComponent(item.fileId)}`
          );
          if (parsed) {
            await cacheFullVaultStream(parsed.canonicalUrl, parsed.fileId);
          }
        }
        const cachedIds = await listCachedVaultFileIds();
        await broadcastToClients({
          type: 'CACHED_VAULT_IDS_LIST',
          cachedIds,
        });
      })()
    );
    return;
  }

  if (data.type === 'REMOVE_VAULT_ITEM' && data.fileId) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(VAULT_MEDIA_CACHE);
        const canonicalUrl = `${self.location.origin}/api/drive/stream/${encodeURIComponent(
          data.fileId
        )}`;
        await cache.delete(canonicalUrl);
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

  // 1. Vault Media Stream Endpoint (/api/drive/stream/:fileId)
  // - For Byte-Range (<video>) requests when online: stream directly from server (HTTP 206) without
  //   blocking on full-file ArrayBuffer allocations in the Service Worker.
  // - For photos/small files or when offline: serve from VAULT_MEDIA_CACHE with 206 range synthesis fallback.
  const vaultParsed = parseVaultStreamUrl(request.url);
  if (vaultParsed) {
    const hasRange = Boolean(request.headers.get('range'));
    const isVideoReq = request.destination === 'video' || hasRange;
    // When online, let the browser's native C++ media player handle HTTP 206 Byte-Range
    // video requests directly without Service Worker buffering or interception.
    if (isVideoReq && self.navigator && self.navigator.onLine !== false) {
      return;
    }

    event.respondWith(
      (async () => {
        const cache = await caches.open(VAULT_MEDIA_CACHE);

        if (!hasRange) {
          const cached = await cache.match(vaultParsed.canonicalUrl);
          if (cached && cached.status === 200) {
            return serveCachedVaultMedia(cached, request, vaultParsed);
          }
        }

        try {
          const networkResponse = await fetch(request);

          if (!hasRange && networkResponse.ok && networkResponse.status === 200) {
            const contentLength = Number(
              networkResponse.headers.get('content-length') || 0
            );
            // Only auto-cache responses <= 15MB in Service Worker storage
            if (contentLength >= 0 && contentLength <= 15 * 1024 * 1024) {
              await cache.put(
                vaultParsed.canonicalUrl,
                networkResponse.clone()
              );
              listCachedVaultFileIds().then((cachedIds) => {
                broadcastToClients({
                  type: 'VAULT_MEDIA_CACHED',
                  fileId: vaultParsed.fileId,
                  cachedIds,
                });
              });
            }
          }

          return networkResponse;
        } catch {
          // Offline fallback: synthesize 200 or 206 Range from cached copy
          const fallbackCached = await cache.match(vaultParsed.canonicalUrl);
          if (fallbackCached) {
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

  // 2. Google Fonts -> Cache-First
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

  // Skip Firebase / Google APIs / hot-update requests so Firestore & Auth manage their own transport
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.includes('__vite') ||
    url.pathname.includes('@vite')
  ) {
    return;
  }

  // 3. HTML Navigation Requests -> Network-First with App Shell Fallback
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

  // 4. Same-Origin Static Assets (JS, CSS, SVG, PNG, fonts, Vite modules) -> Network-First with Offline Cache Fallback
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
        if (cached) {
          return cached;
        }
        return Response.error();
      }
    })()
  );
});
