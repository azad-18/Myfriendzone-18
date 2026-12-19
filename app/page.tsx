'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  onSnapshot,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import {
  Lock,
  Upload,
  UserPlus,
  Play,
  Download,
  Users,
  FolderLock,
  Film,
  Image as ImageIcon,
  FileText,
  FileArchive,
  Search,
  Trash2,
  Edit3,
  X,
  Check,
  ShieldAlert,
  LogOut,
  HardDrive,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Eye,
  ChevronDown,
  ChevronUp,
  ShieldCheck,
  Plus,
  Heart,
  Clock,
  Sparkles,
  WifiOff,
  Smartphone,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  auth,
  db,
  googleProvider,
  googleSelectAccountProvider,
  OperationType,
  handleFirestoreError,
} from '../lib/firebase';

// Admin email with full vault oversight & approval privileges
const ADMIN_EMAIL = 'azad.01813k@gmail.com';

export interface AllowedUserRecord {
  id: string;
  email: string;
  name: string;
  added_by: string;
  created_at?: Timestamp | null;
}

export interface FriendRequestRecord {
  id: string;
  email: string;
  name: string;
  requested_by: string;
  created_at?: Timestamp | null;
}

export interface MediaFileRecord {
  id: string;
  title: string;
  drive_file_id: string;
  file_id?: string;
  message_id?: number;
  mime_type: string;
  size_bytes: number;
  uploader_email: string;
  uploader_name: string;
  visibility: 'group' | 'personal';
  shared_with: string[];
  created_at?: Timestamp | null;
  isOptimistic?: boolean;
}

export interface FavoriteRecord {
  id: string;
  user_uid: string;
  user_email: string;
  file_id: string;
  created_at?: Timestamp | null;
}

export interface UploadQueueItem {
  id: string;
  file: File;
  title: string;
  visibility: 'group' | 'personal';
  sharedWith: string[];
  status:
    | 'queued'
    | 'initializing'
    | 'uploading'
    | 'saving'
    | 'completed'
    | 'error'
    | 'cancelled';
  progress: number;
  uploadedBytes: number;
  errorMessage?: string;
}

type ActiveTab = 'group' | 'personal' | 'favorites' | 'friends';
type MediaTypeFilter = 'all' | 'video' | 'image' | 'document';

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0.0 MB';
  const tb = bytes / (1024 * 1024 * 1024 * 1024);
  if (tb >= 1) return `${tb.toFixed(2)} TB`;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${kb.toFixed(1)} KB`;
}

export function formatShortDate(ts?: Timestamp | null): string {
  if (!ts || typeof ts.toDate !== 'function') return 'Just now';
  try {
    return ts.toDate().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return 'Recent';
  }
}

export function getMediaCategory(
  mimeType: string,
  titleOrName = ''
): 'video' | 'image' | 'document' {
  const normalized = (mimeType || '').toLowerCase();
  const lowerName = (titleOrName || '').toLowerCase();
  if (
    normalized.startsWith('video/') ||
    /\.(mp4|mov|mkv|webm|avi|m4v)$/.test(lowerName)
  ) {
    return 'video';
  }
  if (
    normalized.startsWith('image/') ||
    /\.(jpg|jpeg|png|webp|gif|heic|avif|svg)$/.test(lowerName)
  ) {
    return 'image';
  }
  return 'document';
}

// Persistent IndexedDB Media Cache so large videos/photos play & download instantly even after refresh
const IDB_NAME = 'myfriendzone_vault_idb';
const IDB_STORE = 'media_blobs';

function openVaultIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB not supported'));
      return;
    }
    const req = window.indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const dbInstance = req.result;
      if (!dbInstance.objectStoreNames.contains(IDB_STORE)) {
        dbInstance.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const MAX_IDB_AUTO_BLOB_BYTES = 15 * 1024 * 1024;

async function saveMediaBlobToIdb(fileId: string, blob: Blob): Promise<void> {
  try {
    // Do not persist raw Android/iOS <input type="file"> File handles or >15MB videos in IDB
    // because OS file-picker content:// handles expire on reload and break <video> blob: URLs.
    if (
      !blob ||
      blob.size <= 0 ||
      blob.size > MAX_IDB_AUTO_BLOB_BYTES ||
      (typeof File !== 'undefined' && blob instanceof File)
    ) {
      return;
    }
    const idb = await openVaultIdb();
    await new Promise<void>((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(blob, fileId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal if device storage is full
  }
}

async function loadAllMediaBlobsFromIdb(): Promise<Record<string, string>> {
  try {
    const idb = await openVaultIdb();
    return await new Promise<Record<string, string>>((resolve) => {
      const urls: Record<string, string> = {};
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          const key = String(cursor.key);
          const val = cursor.value;
          const isRawFileHandle =
            typeof File !== 'undefined' && val instanceof File;
          const isVideoBlob =
            val instanceof Blob &&
            typeof val.type === 'string' &&
            val.type.toLowerCase().startsWith('video/');
          if (
            val instanceof Blob &&
            !isRawFileHandle &&
            !isVideoBlob &&
            !key.startsWith('tgfast_') &&
            val.size > 0 &&
            val.size <= MAX_IDB_AUTO_BLOB_BYTES
          ) {
            urls[key] = URL.createObjectURL(val);
          } else {
            try {
              cursor.delete();
            } catch {}
          }
          cursor.continue();
        } else {
          resolve(urls);
        }
      };
      cursorReq.onerror = () => resolve(urls);
    });
  } catch {
    return {};
  }
}

async function getMediaBlobFromIdb(fileId: string): Promise<Blob | null> {
  try {
    const idb = await openVaultIdb();
    return await new Promise<Blob | null>((resolve) => {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(fileId);
      req.onsuccess = () => {
        const val = req.result;
        if (val instanceof Blob && val.size > 0) {
          resolve(val);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

function defaultExtensionForMime(mimeType: string, fileName: string): string {
  if (/\.[a-zA-Z0-9]{2,5}$/.test(fileName)) return fileName;
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('mp4')) return `${fileName}.mp4`;
  if (lower.includes('quicktime') || lower.includes('mov')) return `${fileName}.mov`;
  if (lower.includes('webm')) return `${fileName}.webm`;
  if (lower.includes('jpeg') || lower.includes('jpg')) return `${fileName}.jpg`;
  if (lower.includes('png')) return `${fileName}.png`;
  if (lower.includes('webp')) return `${fileName}.webp`;
  if (lower.includes('gif')) return `${fileName}.gif`;
  if (lower.includes('pdf')) return `${fileName}.pdf`;
  return fileName;
}

// Smart Image Optimization: Off-thread hardware-accelerated WebP compression (1600px max, 0.80 quality)
// Shrinks 3MB-10MB phone photos down to ~110KB in ~20ms so Telegram upload finishes in ~250ms.
async function compressPhotoOver2MbToWebP(file: File): Promise<File> {
  const THRESHOLD_BYTES = 120 * 1024;
  if (
    typeof document === 'undefined' ||
    !file.type.startsWith('image/') ||
    file.type.includes('gif') ||
    file.type.includes('svg') ||
    file.size <= THRESHOLD_BYTES
  ) {
    return file;
  }

  const maxDim = 1600;
  const baseName = file.name.replace(/\.[^/.]+$/, '') || 'vault-photo';

  // Fast Path: Decode off main thread via createImageBitmap when supported
  if (typeof window !== 'undefined' && 'createImageBitmap' in window) {
    try {
      const bitmap = await createImageBitmap(file);
      const width = bitmap.width || 1600;
      const height = bitmap.height || 1200;
      const scale = Math.min(1, maxDim / Math.max(width, height, 1));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close?.();
        const webpBlob = await new Promise<Blob | null>((res) =>
          canvas.toBlob((b) => res(b), 'image/webp', 0.8)
        );
        if (webpBlob && webpBlob.size > 0 && webpBlob.size < file.size) {
          return new File([webpBlob], `${baseName}.webp`, {
            type: 'image/webp',
            lastModified: Date.now(),
          });
        }
      } else {
        bitmap.close?.();
      }
    } catch {
      // Fall through to HTMLImageElement fallback
    }
  }

  return new Promise<File>((resolve) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);

    const cleanup = () => {
      try {
        URL.revokeObjectURL(objUrl);
      } catch {}
    };

    img.onload = () => {
      try {
        const width = img.naturalWidth || img.width || 1600;
        const height = img.naturalHeight || img.height || 1200;
        const scale = Math.min(1, maxDim / Math.max(width, height, 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          cleanup();
          resolve(file);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (webpBlob) => {
            cleanup();
            if (webpBlob && webpBlob.size > 0 && webpBlob.size < file.size) {
              const optimizedFile = new File([webpBlob], `${baseName}.webp`, {
                type: 'image/webp',
                lastModified: Date.now(),
              });
              resolve(optimizedFile);
            } else {
              resolve(file);
            }
          },
          'image/webp',
          0.8
        );
      } catch {
        cleanup();
        resolve(file);
      }
    };

    img.onerror = () => {
      cleanup();
      resolve(file);
    };

    img.src = objUrl;
  });
}

async function getVaultAuthToken(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required');
  }
  return await user.getIdToken();
}

// Authenticated Telegram Private Channel Upload (Server-Side Proxy Only — Zero Browser Secrets):
// - Files <= 8MB: Single authenticated PUT /api/telegram/upload
// - Files > 8MB (up to 2GB): 4x Parallel 8MB Positional Chunks -> POST /api/telegram/upload-complete
async function uploadBlobToTelegramChannel(params: {
  blob: Blob;
  fileName: string;
  mimeType: string;
  caption?: string;
  onProgress?: (uploadedBytes: number, pct: number) => void;
  registerXhr?: (xhr: XMLHttpRequest | null) => void;
}): Promise<{ fileId: string; messageId: number; streamSig?: string }> {
  const { blob, fileName, mimeType, caption, onProgress, registerXhr } = params;
  const safeMime = mimeType || blob.type || 'application/octet-stream';
  const safeName = defaultExtensionForMime(safeMime, fileName || 'vault-media');
  const totalBytes = Math.max(1, blob.size);
  const EIGHT_MB = 8 * 1024 * 1024;
  const authToken = await getVaultAuthToken();

  // Helper to upload files <= 8MB in a single authenticated PUT /api/telegram/upload
  const uploadViaSinglePut = () =>
    new Promise<{ fileId: string; messageId: number; streamSig?: string }>(
      (resolve, reject) => {
        const xhr = new XMLHttpRequest();
        registerXhr?.(xhr);
        const url = `/api/telegram/upload?name=${encodeURIComponent(
          safeName
        )}&mime=${encodeURIComponent(safeMime)}&caption=${encodeURIComponent(
          caption || safeName
        )}`;
        xhr.open('PUT', url, true);
        xhr.setRequestHeader('Content-Type', safeMime);
        xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable) {
            const pct = Math.min(
              99,
              Math.max(1, Math.round((evt.loaded / totalBytes) * 99))
            );
            onProgress?.(evt.loaded, pct);
          }
        };

        xhr.onload = () => {
          registerXhr?.(null);
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const parsed = JSON.parse(xhr.responseText || '{}') as {
                ok?: boolean;
                file_id?: string;
                message_id?: number;
                stream_sig?: string;
                error?: string;
              };
              const msgId = Number(parsed?.message_id || 0);
              if (parsed?.file_id && msgId > 0) {
                resolve({
                  fileId: String(parsed.file_id).replace(/[^a-zA-Z0-9_-]/g, '_'),
                  messageId: msgId,
                  streamSig: parsed.stream_sig,
                });
                return;
              }
            } catch {}
          }
          let errMsg = `Upload failed (${xhr.status})`;
          try {
            const parsedErr = JSON.parse(xhr.responseText || '{}');
            if (parsedErr?.error) errMsg = String(parsedErr.error);
          } catch {}
          reject(new Error(errMsg));
        };

        xhr.onerror = () => {
          registerXhr?.(null);
          reject(new Error('Network error during vault upload'));
        };

        xhr.onabort = () => {
          registerXhr?.(null);
          reject(new Error('UPLOAD_ABORTED_BY_USER'));
        };

        xhr.send(blob);
      }
    );

  // Helper to upload large videos/files (>8MB up to 2GB) using 4x Parallel 8MB Positional Chunks
  const uploadViaParallelChunks = async (): Promise<{
    fileId: string;
    messageId: number;
    streamSig?: string;
  }> => {
    const sessionId = `tgfast_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const chunks: Array<{ index: number; offset: number; slice: Blob }> = [];
    let offset = 0;
    let idx = 0;
    while (offset < blob.size) {
      const end = Math.min(offset + EIGHT_MB, blob.size);
      chunks.push({
        index: idx++,
        offset,
        slice: blob.slice(offset, end),
      });
      offset = end;
    }

    const chunkLoaded = new Array<number>(chunks.length).fill(0);
    const activeChunkXhrs = new Set<XMLHttpRequest>();
    let abortedByUser = false;

    const proxyXhr = {
      abort: () => {
        abortedByUser = true;
        activeChunkXhrs.forEach((x) => {
          try {
            x.abort();
          } catch {}
        });
        activeChunkXhrs.clear();
      },
    } as unknown as XMLHttpRequest;
    registerXhr?.(proxyXhr);

    const reportTotalProgress = () => {
      const sumLoaded = chunkLoaded.reduce((a, b) => a + b, 0);
      const pct = Math.min(
        99,
        Math.max(1, Math.round((sumLoaded / totalBytes) * 99))
      );
      onProgress?.(sumLoaded, pct);
    };

    const uploadSingleChunkWithRetry = async (chunkInfo: {
      index: number;
      offset: number;
      slice: Blob;
    }) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (abortedByUser) {
          throw new Error('UPLOAD_ABORTED_BY_USER');
        }
        try {
          const freshToken = await getVaultAuthToken();
          await new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            activeChunkXhrs.add(xhr);
            xhr.open(
              'PUT',
              `/api/telegram/upload-chunk?id=${encodeURIComponent(
                sessionId
              )}&offset=${chunkInfo.offset}&total=${totalBytes}`,
              true
            );
            xhr.setRequestHeader('Content-Type', 'application/octet-stream');
            xhr.setRequestHeader('Authorization', `Bearer ${freshToken}`);

            xhr.upload.onprogress = (evt) => {
              if (evt.lengthComputable) {
                chunkLoaded[chunkInfo.index] = evt.loaded;
                reportTotalProgress();
              }
            };

            xhr.onload = () => {
              activeChunkXhrs.delete(xhr);
              if (xhr.status >= 200 && xhr.status < 300) {
                chunkLoaded[chunkInfo.index] = chunkInfo.slice.size;
                reportTotalProgress();
                resolve();
              } else {
                reject(
                  new Error(`Chunk ${chunkInfo.index} failed (${xhr.status})`)
                );
              }
            };

            xhr.onerror = () => {
              activeChunkXhrs.delete(xhr);
              reject(new Error(`Chunk ${chunkInfo.index} network error`));
            };

            xhr.onabort = () => {
              activeChunkXhrs.delete(xhr);
              abortedByUser = true;
              reject(new Error('UPLOAD_ABORTED_BY_USER'));
            };

            xhr.send(chunkInfo.slice);
          });
          return;
        } catch (err) {
          if (
            abortedByUser ||
            (err instanceof Error && err.message === 'UPLOAD_ABORTED_BY_USER')
          ) {
            throw new Error('UPLOAD_ABORTED_BY_USER');
          }
          if (attempt === 2) throw err;
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        }
      }
    };

    try {
      const CONCURRENCY = 4;
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(CONCURRENCY, chunks.length) },
        async () => {
          while (cursor < chunks.length) {
            const current = chunks[cursor++];
            await uploadSingleChunkWithRetry(current);
          }
        }
      );

      await Promise.all(workers);

      const finalToken = await getVaultAuthToken();
      const completeRes = await fetch('/api/telegram/upload-complete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${finalToken}`,
        },
        body: JSON.stringify({
          id: sessionId,
          name: safeName,
          mime: safeMime,
          caption: caption || safeName,
          size: totalBytes,
        }),
      });

      if (!completeRes.ok) {
        const errData = await completeRes.json().catch(() => ({}));
        throw new Error(
          errData?.error ||
            `Telegram chunk finalize failed (${completeRes.status})`
        );
      }

      const parsed = (await completeRes.json()) as {
        ok?: boolean;
        file_id?: string;
        message_id?: number;
        stream_sig?: string;
      };
      registerXhr?.(null);

      return {
        fileId: String(parsed?.file_id || sessionId).replace(
          /[^a-zA-Z0-9_-]/g,
          '_'
        ),
        messageId: Number(parsed?.message_id || 1),
        streamSig: parsed?.stream_sig,
      };
    } finally {
      registerXhr?.(null);
    }
  };

  if (blob.size > EIGHT_MB) {
    return await uploadViaParallelChunks();
  }

  try {
    return await uploadViaSinglePut();
  } catch (tunnelErr) {
    if (
      tunnelErr instanceof Error &&
      tunnelErr.message === 'UPLOAD_ABORTED_BY_USER'
    ) {
      throw tunnelErr;
    }
    return await uploadViaParallelChunks();
  }
}

// Helper to extract a crisp JPEG frame thumbnail from a video File or stream URL
async function extractVideoThumbnailDataUrl(
  source: File | string
): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  return new Promise<string | null>((resolve) => {
    const video = document.createElement('video');
    const isFile = typeof source !== 'string';
    const url = isFile ? URL.createObjectURL(source) : source;
    let settled = false;

    const finish = (result: string | null) => {
      if (settled) return;
      settled = true;
      if (isFile) {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      }
      video.removeAttribute('src');
      video.load();
      resolve(result);
    };

    const timer = window.setTimeout(() => finish(null), 5000);

    const captureFrame = () => {
      window.clearTimeout(timer);
      try {
        const vw = video.videoWidth || 480;
        const vh = video.videoHeight || 480;
        const maxDim = 480;
        const scale = Math.min(1, maxDim / Math.max(vw, vh, 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
        finish(dataUrl && dataUrl.length > 100 ? dataUrl : null);
      } catch {
        finish(null);
      }
    };

    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    if (!isFile) {
      video.crossOrigin = 'anonymous';
    }

    video.onloadedmetadata = () => {
      try {
        const targetTime =
          video.duration && Number.isFinite(video.duration)
            ? Math.min(0.5, Math.max(0.1, video.duration * 0.1))
            : 0.15;
        video.currentTime = targetTime;
      } catch {
        captureFrame();
      }
    };

    video.onseeked = () => {
      captureFrame();
    };

    video.onloadeddata = () => {
      if (video.readyState >= 2 && video.currentTime > 0) {
        captureFrame();
      }
    };

    video.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };

    video.src = url;
  });
}

export default function MyFriendZoneVaultPage() {
  // Authentication & Whitelist State
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authChecking, setAuthChecking] = useState<boolean>(true);
  const [isWhitelisted, setIsWhitelisted] = useState<boolean>(false);
  const [accessDeniedEmail, setAccessDeniedEmail] = useState<string | null>(null);
  const [accessDeniedName, setAccessDeniedName] = useState<string>('');
  const [accessRequestPending, setAccessRequestPending] = useState<boolean>(false);
  const [accessRequestBusy, setAccessRequestBusy] = useState<boolean>(false);
  const [signInBusy, setSignInBusy] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Navigation, Search & Filters
  const [activeTab, setActiveTab] = useState<ActiveTab>('group');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaTypeFilter>('all');
  // Uploader Filter ('all' or specific member's lowercase email)
  const [selectedUploaderEmail, setSelectedUploaderEmail] = useState<string>('all');

  // Firestore Live Data + Telegram Private Channel Feed
  const [allowedUsers, setAllowedUsers] = useState<AllowedUserRecord[]>([]);
  const [friendRequests, setFriendRequests] = useState<FriendRequestRecord[]>([]);
  const [groupFiles, setGroupFiles] = useState<MediaFileRecord[]>([]);
  const [channelFeedFiles, setChannelFeedFiles] = useState<MediaFileRecord[]>([]);
  const [sharedWithMeFiles, setSharedWithMeFiles] = useState<MediaFileRecord[]>([]);
  const [myPersonalFiles, setMyPersonalFiles] = useState<MediaFileRecord[]>([]);
  const [adminAllPersonalFiles, setAdminAllPersonalFiles] = useState<
    MediaFileRecord[]
  >([]);
  const [favoritesByFileId, setFavoritesByFileId] = useState<
    Record<string, FavoriteRecord>
  >({});
  const [togglingFavoriteIds, setTogglingFavoriteIds] = useState<
    Record<string, boolean>
  >({});
  const [processingRequestIds, setProcessingRequestIds] = useState<
    Record<string, boolean>
  >({});
  const [dataLoading, setDataLoading] = useState<boolean>(true);

  // Telegram Storage Engine Status (Boolean flags only — zero credentials in client state)
  const [driveStatus, setDriveStatus] = useState<{
    driveConfigured: boolean;
    mode: string;
  }>({
    driveConfigured: true,
    mode: 'telegram_private_channel',
  });

  // Short-lived per-file HMAC media stream tokens minted by backend after Firestore/whitelist auth
  const [mediaStreamTokens, setMediaStreamTokens] = useState<
    Record<string, string>
  >({});
  // Per-thumbnail retry counter & failed status so failed images auto-retry cleanly
  const [thumbRetryCounts, setThumbRetryCounts] = useState<
    Record<string, number>
  >({});
  const [thumbFailedIds, setThumbFailedIds] = useState<Record<string, boolean>>(
    {}
  );
  const [videoThumbImgFailedIds, setVideoThumbImgFailedIds] = useState<
    Record<string, boolean>
  >({});

  // Modals / Bottom Sheets State
  const [isUploadModalOpen, setIsUploadModalOpen] = useState<boolean>(false);
  const [isAddFriendModalOpen, setIsAddFriendModalOpen] = useState<boolean>(false);
  const [previewFile, setPreviewFile] = useState<MediaFileRecord | null>(null);
  const [editingFile, setEditingFile] = useState<MediaFileRecord | null>(null);
  const [deletingFile, setDeletingFile] = useState<MediaFileRecord | null>(null);
  const [removingFriend, setRemovingFriend] = useState<AllowedUserRecord | null>(null);

  // Add Friend / Request Friend Form State
  const [friendEmailInput, setFriendEmailInput] = useState<string>('');
  const [friendNameInput, setFriendNameInput] = useState<string>('');
  const [addingFriendBusy, setAddingFriendBusy] = useState<boolean>(false);
  const [removeFriendBusy, setRemoveFriendBusy] = useState<boolean>(false);

  // Upload Staging Modal Form State (hands off to Background Upload Drawer)
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [customSingleTitle, setCustomSingleTitle] = useState<string>('');
  const [uploadVisibility, setUploadVisibility] = useState<'group' | 'personal'>('group');
  const [uploadSharedEmails, setUploadSharedEmails] = useState<string[]>([]);
  const [stagingError, setStagingError] = useState<string | null>(null);

  // Non-Blocking Floating Background Upload Drawer & Instant Optimistic Gallery State
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([]);
  const [optimisticFiles, setOptimisticFiles] = useState<MediaFileRecord[]>([]);
  const [isDrawerMinimized, setIsDrawerMinimized] = useState<boolean>(false);
  const [localBlobUrls, setLocalBlobUrls] = useState<Record<string, string>>({});
  const activeXhrsRef = useRef<Record<string, XMLHttpRequest>>({});

  // Speculative Pre-Upload Cache: starts compressing & uploading the instant a user selects a file in the modal
  const preUploadCacheRef = useRef<
    Map<
      File,
      {
        promise: Promise<{
          fileId: string;
          messageId: number;
          optimizedFile: File;
        }>;
        progress: number;
        uploadedBytes: number;
        onProgressListener?: (uploadedBytes: number, pct: number) => void;
      }
    >
  >(new Map());
  const [stagedPreUploadProgress, setStagedPreUploadProgress] = useState<
    Record<string, number>
  >({});

  // Service Worker & Offline Vault Viewing State
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [swCachedIds, setSwCachedIds] = useState<Record<string, boolean>>({});
  const [cachingOfflineIds, setCachingOfflineIds] = useState<
    Record<string, boolean>
  >({});
  const [offlineOnlyFilter, setOfflineOnlyFilter] = useState<boolean>(false);
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any>(null);
  const [isStandalonePwa, setIsStandalonePwa] = useState<boolean>(false);
  const [ isIosDevice, setIsIosDevice ] = useState<boolean>(false);
  const [showIosInstallModal, setShowIosInstallModal] = useState<boolean>(false);
  const [videoThumbnails, setVideoThumbnails] = useState<Record<string, string>>(
    {}
  );

  // Staged file object URLs for the 3-column Instagram-style upload preview grid
  const stagedFilePreviews = useMemo(() => {
    return stagedFiles.map((file) => ({
      file,
      url: URL.createObjectURL(file),
      category: getMediaCategory(file.type, file.name),
    }));
  }, [stagedFiles]);

  useEffect(() => {
    return () => {
      for (const item of stagedFilePreviews) {
        try {
          URL.revokeObjectURL(item.url);
        } catch {}
      }
    };
  }, [stagedFilePreviews]);

  // Speculative Pre-Upload Effect: Immediately compress & start uploading files as soon as they are selected in the modal
  useEffect(() => {
    if (stagedFiles.length === 0) return;

    stagedFiles.forEach((rawFile) => {
      if (preUploadCacheRef.current.has(rawFile)) return;
      const fileKey = `${rawFile.name}_${rawFile.size}_${rawFile.lastModified}`;

      const entry: {
        promise: Promise<{
          fileId: string;
          messageId: number;
          optimizedFile: File;
        }>;
        progress: number;
        uploadedBytes: number;
        onProgressListener?: (uploadedBytes: number, pct: number) => void;
      } = {
        promise: Promise.resolve({
          fileId: '',
          messageId: 0,
          optimizedFile: rawFile,
        }),
        progress: 2,
        uploadedBytes: 0,
      };

      entry.promise = (async () => {
        const optimizedFile = await compressPhotoOver2MbToWebP(rawFile);
        const defaultCaption =
          rawFile.name.replace(/\.[^/.]+$/, '') || rawFile.name;

        const uploaded = await uploadBlobToTelegramChannel({
          blob: optimizedFile,
          fileName: optimizedFile.name || rawFile.name,
          mimeType:
            optimizedFile.type || rawFile.type || 'application/octet-stream',
          caption: defaultCaption,
          onProgress: (bytes, pct) => {
            entry.progress = pct;
            entry.uploadedBytes = bytes;
            setStagedPreUploadProgress((prev) =>
              prev[fileKey] === pct ? prev : { ...prev, [fileKey]: pct }
            );
            entry.onProgressListener?.(bytes, pct);
          },
        });

        if (uploaded.streamSig) {
          const fid = uploaded.fileId;
          const sig = uploaded.streamSig;
          setMediaStreamTokens((prev) => ({ ...prev, [fid]: sig }));
        }

        entry.progress = 100;
        entry.uploadedBytes = optimizedFile.size;
        setStagedPreUploadProgress((prev) => ({ ...prev, [fileKey]: 100 }));

        return {
          fileId: uploaded.fileId,
          messageId: uploaded.messageId,
          optimizedFile,
        };
      })().catch((err) => {
        preUploadCacheRef.current.delete(rawFile);
        throw err;
      });

      preUploadCacheRef.current.set(rawFile, entry);
    });
  }, [stagedFiles]);

  // Edit File Sharing Modal State
  const [editTitle, setEditTitle] = useState<string>('');
  const [editVisibility, setEditVisibility] = useState<'group' | 'personal'>('group');
  const [editSharedEmails, setEditSharedEmails] = useState<string[]>([]);
  const [editBusy, setEditBusy] = useState<boolean>(false);
  const [deleteBusy, setDeleteBusy] = useState<boolean>(false);

  const showToast = (type: 'success' | 'error', text: string) => {
    setToastMessage({ type, text });
    setTimeout(() => {
      setToastMessage((prev) => (prev?.text === text ? null : prev));
    }, 3500);
  };

  // Helper to check if a vault item is cached for offline viewing (in IndexedDB or Service Worker Cache)
  const isFileCachedOffline = React.useCallback(
    (driveFileId: string): boolean => {
      if (!driveFileId) return false;
      return Boolean(localBlobUrls[driveFileId] || swCachedIds[driveFileId]);
    },
    [localBlobUrls, swCachedIds]
  );

  // Build an authorized media URL using local Blob cache or scoped HMAC token (?sig=...)
  const buildAuthorizedMediaUrl = React.useCallback(
    (
      file: MediaFileRecord,
      opts?: { thumb?: boolean; download?: boolean; retry?: number }
    ): string => {
      const targetId = file.file_id || file.drive_file_id;
      const localUrl =
        localBlobUrls[targetId] || localBlobUrls[file.drive_file_id];
      if (localUrl && !opts?.thumb) {
        return localUrl;
      }
      if (localUrl && opts?.thumb && getMediaCategory(file.mime_type, file.title) === 'image') {
        return localUrl;
      }
      const sig =
        mediaStreamTokens[targetId] || mediaStreamTokens[file.drive_file_id];
      if (!sig) return '';
      const params = new URLSearchParams();
      params.set('sig', sig);
      params.set('name', file.title);
      if (opts?.thumb) params.set('thumb', '1');
      if (opts?.download) params.set('download', 'true');
      if (opts?.retry && opts.retry > 0) params.set('r', String(opts.retry));
      return `/api/drive/stream/${encodeURIComponent(targetId)}?${params.toString()}`;
    },
    [localBlobUrls, mediaStreamTokens]
  );

  // Proactively cache a vault item (image/video/doc) in both Service Worker Cache & IndexedDB for offline playback
  const cacheVaultItemForOffline = React.useCallback(
    async (file: MediaFileRecord, showNotification = false) => {
      const driveFileId = file?.file_id || file?.drive_file_id;
      if (!driveFileId) return;

      const streamUrl = buildAuthorizedMediaUrl(file);
      if (!streamUrl || streamUrl.startsWith('blob:')) return;

      // 1. Ask Service Worker to cache canonical /api/drive/stream/:fileId using the authorized signed URL
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.ready
          .then((reg) => {
            reg.active?.postMessage({
              type: 'CACHE_VAULT_ITEM',
              fileId: driveFileId,
              url: streamUrl,
            });
          })
          .catch(() => {});
      }

      if (localBlobUrls[driveFileId]) {
        setSwCachedIds((prev) =>
          prev[driveFileId] ? prev : { ...prev, [driveFileId]: true }
        );
        if (showNotification) {
          showToast('success', `"${file.title}" is ready for offline viewing.`);
        }
        return;
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        if (showNotification) {
          showToast(
            'error',
            'You are currently offline. Connect once to cache this memory.'
          );
        }
        return;
      }

      setCachingOfflineIds((prev) => ({ ...prev, [driveFileId]: true }));
      try {
        const res = await fetch(streamUrl, { credentials: 'same-origin' });
        if (res.ok && res.status === 200) {
          const blob = await res.blob();
          if (blob.size > 0) {
            await saveMediaBlobToIdb(driveFileId, blob);
            const objUrl = URL.createObjectURL(blob);
            setLocalBlobUrls((prev) => ({ ...prev, [driveFileId]: objUrl }));
            setSwCachedIds((prev) => ({ ...prev, [driveFileId]: true }));
            if (showNotification) {
              showToast(
                'success',
                `"${file.title}" saved for offline viewing!`
              );
            }
          }
        }
      } catch {
        if (showNotification) {
          showToast('error', 'Could not cache file for offline viewing.');
        }
      } finally {
        setCachingOfflineIds((prev) => {
          const next = { ...prev };
          delete next[driveFileId];
          return next;
        });
      }
    },
    [localBlobUrls]
  );

  // Register Service Worker (/sw.js), track online/offline status, and restore IndexedDB & offline metadata
  useEffect(() => {
    loadAllMediaBlobsFromIdb().then((cachedUrls) => {
      if (Object.keys(cachedUrls).length > 0) {
        setLocalBlobUrls((prev) => ({ ...cachedUrls, ...prev }));
        const idMap: Record<string, boolean> = {};
        for (const k of Object.keys(cachedUrls)) idMap[k] = true;
        setSwCachedIds((prev) => ({ ...idMap, ...prev }));
      }
    });

    // Hydrate cached video frame thumbnails from localStorage
    try {
      const rawThumbs = window.localStorage.getItem('mfz_video_thumbs_v1');
      if (rawThumbs) {
        const parsedThumbs = JSON.parse(rawThumbs);
        if (parsedThumbs && typeof parsedThumbs === 'object') {
          setVideoThumbnails((prev) => ({ ...parsedThumbs, ...prev }));
        }
      }
    } catch {
      // ignore
    }

    // Hydrate last known vault snapshot from localStorage so offline startup shows cached cards immediately
    try {
      const rawSnap = window.localStorage.getItem('mfz_vault_offline_snapshot_v1');
      if (rawSnap) {
        const parsed = JSON.parse(rawSnap);
        if (Array.isArray(parsed.allowedUsers) && parsed.allowedUsers.length > 0) {
          setAllowedUsers((prev) => (prev.length > 0 ? prev : parsed.allowedUsers));
        }
        if (Array.isArray(parsed.groupFiles) && parsed.groupFiles.length > 0) {
          setGroupFiles((prev) => (prev.length > 0 ? prev : parsed.groupFiles));
          setDataLoading(false);
        }
        if (
          Array.isArray(parsed.sharedWithMeFiles) &&
          parsed.sharedWithMeFiles.length > 0
        ) {
          setSharedWithMeFiles((prev) =>
            prev.length > 0 ? prev : parsed.sharedWithMeFiles
          );
        }
        if (
          Array.isArray(parsed.myPersonalFiles) &&
          parsed.myPersonalFiles.length > 0
        ) {
          setMyPersonalFiles((prev) =>
            prev.length > 0 ? prev : parsed.myPersonalFiles
          );
        }
        if (
          Array.isArray(parsed.adminAllPersonalFiles) &&
          parsed.adminAllPersonalFiles.length > 0
        ) {
          setAdminAllPersonalFiles((prev) =>
            prev.length > 0 ? prev : parsed.adminAllPersonalFiles
          );
        }
        if (
          parsed.favoritesByFileId &&
          typeof parsed.favoritesByFileId === 'object'
        ) {
          setFavoritesByFileId((prev) =>
            Object.keys(prev).length > 0 ? prev : parsed.favoritesByFileId
          );
        }
      }
    } catch {
      // ignore localStorage read errors
    }

    // Track online/offline connectivity
    const handleOnline = () => {
      setIsOnline(true);
      setOfflineOnlyFilter(false);
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Detect standalone PWA & iOS for install prompt
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true;
    setIsStandalonePwa(standalone);
    const ios =
      /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream;
    setIsIosDevice(ios);

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(e);
    };
    const handleAppInstalled = () => {
      setIsStandalonePwa(true);
      setDeferredInstallPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    // Register Service Worker (/sw.js) for offline vault media & app shell caching
    const handleSwMessage = (event: MessageEvent) => {
      const data = event.data || {};
      if (
        (data.type === 'VAULT_MEDIA_CACHED' ||
          data.type === 'CACHED_VAULT_IDS_LIST') &&
        Array.isArray(data.cachedIds)
      ) {
        const nextMap: Record<string, boolean> = {};
        for (const id of data.cachedIds) {
          if (id) nextMap[String(id)] = true;
        }
        setSwCachedIds((prev) => ({ ...prev, ...nextMap }));
      } else if (data.type === 'VAULT_MEDIA_CACHED' && data.fileId) {
        setSwCachedIds((prev) => ({ ...prev, [String(data.fileId)]: true }));
      }
    };

    if (typeof window !== 'undefined' && 'caches' in window) {
      window.caches
        .keys()
        .then((keys) => {
          for (const key of keys) {
            if (!key.endsWith('-v4')) {
              window.caches.delete(key).catch(() => {});
            }
          }
        })
        .catch(() => {});
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then((reg) => {
          reg.update().catch(() => {});
          reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
          reg.active?.postMessage({ type: 'GET_CACHED_VAULT_IDS' });
        })
        .catch(() => {});
      navigator.serviceWorker.ready
        .then((reg) => {
          reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
          reg.active?.postMessage({ type: 'GET_CACHED_VAULT_IDS' });
        })
        .catch(() => {});
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener(
        'beforeinstallprompt',
        handleBeforeInstallPrompt
      );
      window.removeEventListener('appinstalled', handleAppInstalled);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, []);

  // Persist vault metadata snapshot to localStorage so offline reloads keep the gallery populated
  useEffect(() => {
    if (!currentUser || !isWhitelisted) return;
    if (groupFiles.length === 0 && allowedUsers.length === 0) return;
    try {
      window.localStorage.setItem(
        'mfz_vault_offline_snapshot_v1',
        JSON.stringify({
          allowedUsers,
          groupFiles,
          sharedWithMeFiles,
          myPersonalFiles,
          adminAllPersonalFiles,
          favoritesByFileId,
          updatedAt: Date.now(),
        })
      );
    } catch {
      // ignore quota errors
    }
  }, [
    currentUser,
    isWhitelisted,
    allowedUsers,
    groupFiles,
    sharedWithMeFiles,
    myPersonalFiles,
    adminAllPersonalFiles,
    favoritesByFileId,
  ]);

  // 1. Firebase Auth & Whitelist Verification Flow (Persistent Login + Instant 0ms Session Restore)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!user || !user.email) {
        setCurrentUser(null);
        setIsWhitelisted(false);
        setAuthChecking(false);
        return;
      }

      const normalizedEmail = user.email.trim().toLowerCase();
      const cachedWhitelistedEmail =
        typeof window !== 'undefined'
          ? window.localStorage.getItem('mfz_whitelisted_email')
          : null;
      const wasPreviouslyVerified =
        normalizedEmail === ADMIN_EMAIL ||
        cachedWhitelistedEmail === normalizedEmail;

      // Instant 0ms auto-login for returning whitelisted friends so they never wait on a loading screen
      if (wasPreviouslyVerified) {
        setCurrentUser(user);
        setIsWhitelisted(true);
        setAccessDeniedEmail(null);
        setAuthChecking(false);
      } else {
        setAuthChecking(true);
      }

      const whitelistDocRef = doc(db, 'allowed_users', normalizedEmail);

      try {
        const snap = await getDoc(whitelistDocRef);

        if (snap.exists()) {
          try {
            window.localStorage.setItem('mfz_whitelisted_email', normalizedEmail);
          } catch {}
          setCurrentUser(user);
          setIsWhitelisted(true);
          setAccessDeniedEmail(null);
          setAuthChecking(false);
          return;
        }

        // Auto-whitelist Admin (azad.01813k@gmail.com) on first login
        if (normalizedEmail === ADMIN_EMAIL) {
          await setDoc(whitelistDocRef, {
            email: normalizedEmail,
            name: (user.displayName || 'Vault Admin').slice(0, 100),
            added_by: normalizedEmail,
            created_at: serverTimestamp(),
          });
          try {
            window.localStorage.setItem('mfz_whitelisted_email', normalizedEmail);
          } catch {}
          setCurrentUser(user);
          setIsWhitelisted(true);
          setAccessDeniedEmail(null);
          setAuthChecking(false);
          return;
        }

        // Only revoke cached access if we received an authoritative non-cached response that the user is not in allowed_users
        if (!snap.metadata.fromCache) {
          try {
            if (cachedWhitelistedEmail === normalizedEmail) {
              window.localStorage.removeItem('mfz_whitelisted_email');
            }
          } catch {}

          const fallbackName = (
            user.displayName ||
            normalizedEmail.split('@')[0] ||
            'Friend'
          )
            .trim()
            .slice(0, 100);
          setCurrentUser(null);
          setIsWhitelisted(false);
          setAccessDeniedEmail(normalizedEmail);
          setAccessDeniedName(fallbackName);

          try {
            const reqSnap = await getDoc(
              doc(db, 'friend_requests', normalizedEmail)
            );
            setAccessRequestPending(reqSnap.exists());
          } catch {
            setAccessRequestPending(false);
          }
        }

        setAuthChecking(false);
      } catch {
        // Never sign out on transient mobile network or token refresh errors!
        // If previously verified on this device, keep the user logged in.
        if (wasPreviouslyVerified) {
          setCurrentUser(user);
          setIsWhitelisted(true);
          setAccessDeniedEmail(null);
          setAuthChecking(false);
          return;
        }

        setAuthChecking(false);
      }
    });

    return () => unsubscribe();
  }, []);

  // 1B. Real-Time Listener on Login Prevention Screen:
  // Tracks pending join request status AND auto-enters the vault the instant Admin approves the user
  useEffect(() => {
    if (!accessDeniedEmail || isWhitelisted || !auth.currentUser) return;
    const cleanEmail = accessDeniedEmail.trim().toLowerCase();

    const unsubAllowed = onSnapshot(
      doc(db, 'allowed_users', cleanEmail),
      (snap) => {
        if (snap.exists() && auth.currentUser) {
          try {
            window.localStorage.setItem('mfz_whitelisted_email', cleanEmail);
          } catch {}
          setCurrentUser(auth.currentUser);
          setIsWhitelisted(true);
          setAccessDeniedEmail(null);
          setAccessRequestPending(false);
        }
      },
      () => {}
    );

    const unsubOwnReq = onSnapshot(
      doc(db, 'friend_requests', cleanEmail),
      (snap) => {
        setAccessRequestPending(snap.exists());
      },
      () => {}
    );

    return () => {
      unsubAllowed();
      unsubOwnReq();
    };
  }, [accessDeniedEmail, isWhitelisted]);

  // 2. Attach Real-Time Firestore Listeners ONLY when Authenticated & Whitelisted
  useEffect(() => {
    if (!currentUser || !currentUser.email || !isWhitelisted) {
      setAllowedUsers([]);
      setFriendRequests([]);
      setGroupFiles([]);
      setSharedWithMeFiles([]);
      setMyPersonalFiles([]);
      setAdminAllPersonalFiles([]);
      setFavoritesByFileId({});
      return;
    }

    setDataLoading(true);
    const myEmail = currentUser.email.trim().toLowerCase();
    const isAdminUser = myEmail === ADMIN_EMAIL;

    // Fetch authenticated storage status & Telegram channel feed (with freshly minted stream tokens)
    void (async () => {
      try {
        const idToken = await currentUser.getIdToken();
        const authHeaders = { Authorization: `Bearer ${idToken}` };

        fetch('/api/telegram/status', { headers: authHeaders })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data) {
              setDriveStatus({
                driveConfigured: Boolean(data.driveConfigured),
                mode: data.mode || 'telegram_private_channel',
              });
            }
          })
          .catch(() => {});

        const feedRes = await fetch('/api/telegram/channel-feed', {
          headers: authHeaders,
        });
        if (!feedRes.ok) return;
        const data = await feedRes.json();
        if (data?.ok && Array.isArray(data.items)) {
          const feedTokens: Record<string, string> = {};
          const mapped: MediaFileRecord[] = data.items.map((raw: any) => {
            const fid = String(raw.file_id || raw.drive_file_id || '');
            const did = String(raw.drive_file_id || raw.file_id || '');
            if (raw.stream_sig) {
              if (fid) feedTokens[fid] = String(raw.stream_sig);
              if (did) feedTokens[did] = String(raw.stream_sig);
            }
            return {
              id: String(raw.id || `tgchan_${raw.message_id}`),
              title: String(raw.title || 'Untitled Media'),
              drive_file_id: did,
              file_id: fid,
              message_id: Number(raw.message_id || 0),
              mime_type: String(raw.mime_type || 'application/octet-stream'),
              size_bytes: Number(raw.size_bytes || 0),
              uploader_email: String(
                raw.uploader_email || ADMIN_EMAIL
              ).toLowerCase(),
              uploader_name: String(raw.uploader_name || 'Azad'),
              visibility: 'group',
              shared_with: [],
              created_at: raw.created_at_ms
                ? Timestamp.fromMillis(Number(raw.created_at_ms))
                : null,
            };
          });
          if (Object.keys(feedTokens).length > 0) {
            setMediaStreamTokens((prev) => ({ ...prev, ...feedTokens }));
          }
          setChannelFeedFiles(mapped);
          setDataLoading(false);
        }
      } catch {}
    })();

    const onListenerError = (err: unknown, path: string) => {
      if (!auth.currentUser) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('token-service-api') ||
        msg.includes('user-token-expired') ||
        msg.includes('Fetching auth token failed') ||
        msg.includes('network-request-failed') ||
        msg.includes('unavailable')
      ) {
        // Keep the user logged in using local cache while token/network recovers
        setDataLoading(false);
        return;
      }
      handleFirestoreError(err, OperationType.LIST, path);
    };

    // Listener A1: Approved Whitelisted Friends (allowed_users)
    const unsubUsers = onSnapshot(
      collection(db, 'allowed_users'),
      (snap) => {
        const list: AllowedUserRecord[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            email: String(data.email || d.id).toLowerCase(),
            name: String(data.name || d.id),
            added_by: String(data.added_by || ''),
            created_at: data.created_at || null,
          };
        });
        list.sort((a, b) => a.name.localeCompare(b.name));
        setAllowedUsers(list);
      },
      (err) => {
        onListenerError(err, 'allowed_users');
      }
    );

    // Listener A2: Pending Friend Invitations (friend_requests awaiting Admin approval)
    const unsubRequests = onSnapshot(
      collection(db, 'friend_requests'),
      (snap) => {
        const reqs: FriendRequestRecord[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            email: String(data.email || d.id).toLowerCase(),
            name: String(data.name || d.id),
            requested_by: String(data.requested_by || '').toLowerCase(),
            created_at: data.created_at || null,
          };
        });
        reqs.sort(
          (a, b) =>
            (b.created_at?.toMillis?.() || 0) - (a.created_at?.toMillis?.() || 0)
        );
        setFriendRequests(reqs);
      },
      (err) => {
        onListenerError(err, 'friend_requests');
      }
    );

    // Listener B: Tab 1 — Group Gallery (visibility == 'group')
    const groupQuery = query(
      collection(db, 'media_files'),
      where('visibility', '==', 'group')
    );
    const unsubGroup = onSnapshot(
      groupQuery,
      (snap) => {
        const items: MediaFileRecord[] = snap.docs.map((d) => {
          const data = d.data();
          const tgFileId = String(data.file_id || data.drive_file_id || '');
          const tgMsgId =
            typeof data.message_id === 'number'
              ? data.message_id
              : Number(data.message_id || 0);
          return {
            id: d.id,
            title: String(data.title || 'Untitled Media'),
            drive_file_id: String(data.drive_file_id || tgFileId),
            file_id: tgFileId,
            message_id: tgMsgId,
            mime_type: String(data.mime_type || 'application/octet-stream'),
            size_bytes: Number(data.size_bytes || 0),
            uploader_email: String(data.uploader_email || '').toLowerCase(),
            uploader_name: String(data.uploader_name || 'Friend'),
            visibility: 'group',
            shared_with: Array.isArray(data.shared_with) ? data.shared_with : [],
            created_at: data.created_at || null,
          };
        });
        items.sort(
          (a, b) =>
            (b.created_at?.toMillis?.() || 0) - (a.created_at?.toMillis?.() || 0)
        );
        setGroupFiles(items);
        setDataLoading(false);
      },
      (err) => {
        onListenerError(err, 'media_files');
      }
    );

    // Listener C: Tab 2 — Personal / Shared Media
    // Admin can view ALL personal shared media across the platform to protect from sensitive file sharing.
    // Other users can ONLY see mutual personal shared media (where they are in shared_with OR uploader_email == myEmail).
    let unsubAdminPersonal: (() => void) | null = null;
    let unsubSharedWithMe: (() => void) | null = null;
    let unsubMyPersonal: (() => void) | null = null;

    if (isAdminUser) {
      const allPersonalQuery = query(
        collection(db, 'media_files'),
        where('visibility', '==', 'personal')
      );
      unsubAdminPersonal = onSnapshot(
        allPersonalQuery,
        (snap) => {
          const items: MediaFileRecord[] = snap.docs.map((d) => {
            const data = d.data();
            const tgFileId = String(data.file_id || data.drive_file_id || '');
            const tgMsgId =
              typeof data.message_id === 'number'
                ? data.message_id
                : Number(data.message_id || 0);
            return {
              id: d.id,
              title: String(data.title || 'Untitled Media'),
              drive_file_id: String(data.drive_file_id || tgFileId),
              file_id: tgFileId,
              message_id: tgMsgId,
              mime_type: String(data.mime_type || 'application/octet-stream'),
              size_bytes: Number(data.size_bytes || 0),
              uploader_email: String(data.uploader_email || '').toLowerCase(),
              uploader_name: String(data.uploader_name || 'Friend'),
              visibility: 'personal',
              shared_with: Array.isArray(data.shared_with)
                ? data.shared_with
                : [],
              created_at: data.created_at || null,
            };
          });
          items.sort(
            (a, b) =>
              (b.created_at?.toMillis?.() || 0) -
              (a.created_at?.toMillis?.() || 0)
          );
          setAdminAllPersonalFiles(items);
        },
        (err) => {
          onListenerError(err, 'media_files');
        }
      );
    } else {
      const sharedWithMeQuery = query(
        collection(db, 'media_files'),
        where('visibility', '==', 'personal'),
        where('shared_with', 'array-contains', myEmail)
      );
      unsubSharedWithMe = onSnapshot(
        sharedWithMeQuery,
        (snap) => {
          const items: MediaFileRecord[] = snap.docs.map((d) => {
            const data = d.data();
            const tgFileId = String(data.file_id || data.drive_file_id || '');
            const tgMsgId =
              typeof data.message_id === 'number'
                ? data.message_id
                : Number(data.message_id || 0);
            return {
              id: d.id,
              title: String(data.title || 'Untitled Media'),
              drive_file_id: String(data.drive_file_id || tgFileId),
              file_id: tgFileId,
              message_id: tgMsgId,
              mime_type: String(data.mime_type || 'application/octet-stream'),
              size_bytes: Number(data.size_bytes || 0),
              uploader_email: String(data.uploader_email || '').toLowerCase(),
              uploader_name: String(data.uploader_name || 'Friend'),
              visibility: 'personal',
              shared_with: Array.isArray(data.shared_with)
                ? data.shared_with
                : [],
              created_at: data.created_at || null,
            };
          });
          setSharedWithMeFiles(items);
        },
        (err) => {
          onListenerError(err, 'media_files');
        }
      );

      const myPersonalQuery = query(
        collection(db, 'media_files'),
        where('visibility', '==', 'personal'),
        where('uploader_email', '==', myEmail)
      );
      unsubMyPersonal = onSnapshot(
        myPersonalQuery,
        (snap) => {
          const items: MediaFileRecord[] = snap.docs.map((d) => {
            const data = d.data();
            const tgFileId = String(data.file_id || data.drive_file_id || '');
            const tgMsgId =
              typeof data.message_id === 'number'
                ? data.message_id
                : Number(data.message_id || 0);
            return {
              id: d.id,
              title: String(data.title || 'Untitled Media'),
              drive_file_id: String(data.drive_file_id || tgFileId),
              file_id: tgFileId,
              message_id: tgMsgId,
              mime_type: String(data.mime_type || 'application/octet-stream'),
              size_bytes: Number(data.size_bytes || 0),
              uploader_email: String(data.uploader_email || '').toLowerCase(),
              uploader_name: String(data.uploader_name || 'Friend'),
              visibility: 'personal',
              shared_with: Array.isArray(data.shared_with)
                ? data.shared_with
                : [],
              created_at: data.created_at || null,
            };
          });
          setMyPersonalFiles(items);
        },
        (err) => {
          onListenerError(err, 'media_files');
        }
      );
    }

    // Listener D: Tab 3 — User's Favorites (collection 'favorites' where user_email == myEmail)
    const favoritesQuery = query(
      collection(db, 'favorites'),
      where('user_email', '==', myEmail)
    );
    const unsubFavorites = onSnapshot(
      favoritesQuery,
      (snap) => {
        const nextMap: Record<string, FavoriteRecord> = {};
        for (const d of snap.docs) {
          const data = d.data();
          const fileId = String(data.file_id || '');
          if (fileId) {
            nextMap[fileId] = {
              id: d.id,
              user_uid: String(data.user_uid || ''),
              user_email: String(data.user_email || '').toLowerCase(),
              file_id: fileId,
              created_at: data.created_at || null,
            };
          }
        }
        setFavoritesByFileId(nextMap);
      },
      (err) => {
        onListenerError(err, 'favorites');
      }
    );

    return () => {
      unsubUsers();
      unsubRequests();
      unsubGroup();
      if (unsubAdminPersonal) unsubAdminPersonal();
      if (unsubSharedWithMe) unsubSharedWithMe();
      if (unsubMyPersonal) unsubMyPersonal();
      unsubFavorites();
    };
  }, [currentUser, isWhitelisted]);

  // Group Gallery Files with Instant 0-Second Optimistic Drops + Telegram Channel Feed merged & deduplicated
  const groupGalleryFilesWithOptimistic = useMemo(() => {
    const optGroup = optimisticFiles.filter((f) => f.visibility === 'group');
    const seenMessageIds = new Set<number>();
    const seenFileIds = new Set<string>();

    // Track message_ids and file_ids already present in Firestore (Group or Personal) or Optimistic drops
    const recordSeen = (f: MediaFileRecord) => {
      if (f.message_id && f.message_id > 1) seenMessageIds.add(f.message_id);
      if (f.file_id) seenFileIds.add(f.file_id);
      if (f.drive_file_id) seenFileIds.add(f.drive_file_id);
      const m1 = f.file_id?.match(/^tgmsg_(\d+)_/);
      if (m1) seenMessageIds.add(Number(m1[1]));
      const m2 = f.drive_file_id?.match(/^tgmsg_(\d+)_/);
      if (m2) seenMessageIds.add(Number(m2[1]));
    };

    for (const f of optGroup) recordSeen(f);
    for (const f of groupFiles) recordSeen(f);
    for (const f of adminAllPersonalFiles) recordSeen(f);
    for (const f of sharedWithMeFiles) recordSeen(f);
    for (const f of myPersonalFiles) recordSeen(f);

    const extraFromChannel = channelFeedFiles.filter((cf) => {
      if (cf.message_id && cf.message_id > 1 && seenMessageIds.has(cf.message_id)) {
        return false;
      }
      if (cf.file_id && seenFileIds.has(cf.file_id)) return false;
      if (cf.drive_file_id && seenFileIds.has(cf.drive_file_id)) return false;
      return true;
    });

    const combined = [...groupFiles, ...extraFromChannel].sort(
      (a, b) =>
        (b.created_at?.toMillis?.() || 0) - (a.created_at?.toMillis?.() || 0)
    );

    if (optGroup.length === 0) return combined;
    return [...optGroup, ...combined];
  }, [
    optimisticFiles,
    groupFiles,
    channelFeedFiles,
    adminAllPersonalFiles,
    sharedWithMeFiles,
    myPersonalFiles,
  ]);

  // Personal Gallery Files:
  // - Admin: sees ALL personal shared files across all users for platform safety moderation.
  // - Regular member: sees only mutual personal files (shared_with contains me OR uploader_email == me).
  const personalGalleryFiles = useMemo(() => {
    const optPersonal = optimisticFiles.filter(
      (f) => f.visibility === 'personal'
    );
    const myEmail = currentUser?.email?.trim().toLowerCase() || '';
    if (myEmail === ADMIN_EMAIL) {
      return [...optPersonal, ...adminAllPersonalFiles];
    }
    const map = new Map<string, MediaFileRecord>();
    for (const item of optPersonal) map.set(item.id, item);
    for (const item of sharedWithMeFiles) map.set(item.id, item);
    for (const item of myPersonalFiles) map.set(item.id, item);
    const merged = Array.from(map.values());
    merged.sort(
      (a, b) =>
        (b.created_at?.toMillis?.() || 0) - (a.created_at?.toMillis?.() || 0)
    );
    return merged;
  }, [
    optimisticFiles,
    currentUser,
    adminAllPersonalFiles,
    sharedWithMeFiles,
    myPersonalFiles,
  ]);

  // All accessible media files for the logged-in user (Group + Personal)
  const allAccessibleFiles = useMemo(() => {
    const map = new Map<string, MediaFileRecord>();
    for (const f of groupGalleryFilesWithOptimistic) map.set(f.id, f);
    for (const f of personalGalleryFiles) map.set(f.id, f);
    return Array.from(map.values());
  }, [groupGalleryFilesWithOptimistic, personalGalleryFiles]);

  // Favorited Media Files (Tab 3: 'favorites') sorted by most recently favorited
  const favoriteGalleryFiles = useMemo(() => {
    const list = allAccessibleFiles.filter((file) =>
      Boolean(favoritesByFileId[file.id])
    );
    list.sort((a, b) => {
      const favA = favoritesByFileId[a.id]?.created_at?.toMillis?.() || 0;
      const favB = favoritesByFileId[b.id]?.created_at?.toMillis?.() || 0;
      if (favB !== favA) return favB - favA;
      return (
        (b.created_at?.toMillis?.() || 0) - (a.created_at?.toMillis?.() || 0)
      );
    });
    return list;
  }, [allAccessibleFiles, favoritesByFileId]);

  // Total storage metrics across all visible vault files
  const vaultMetrics = useMemo(() => {
    const totalBytes = allAccessibleFiles.reduce(
      (acc, f) => acc + (f.size_bytes || 0),
      0
    );
    const videoCount = allAccessibleFiles.filter(
      (f) => getMediaCategory(f.mime_type, f.title) === 'video'
    ).length;
    const imageCount = allAccessibleFiles.filter(
      (f) => getMediaCategory(f.mime_type, f.title) === 'image'
    ).length;
    const docCount = allAccessibleFiles.filter(
      (f) => getMediaCategory(f.mime_type, f.title) === 'document'
    ).length;
    return {
      totalBytes,
      totalFiles: allAccessibleFiles.length,
      videoCount,
      imageCount,
      docCount,
    };
  }, [allAccessibleFiles]);

  // Active gallery base list depending on whether Group, Shared With Me, or Favorites tab is selected
  const activeGalleryBaseFiles = useMemo(() => {
    if (activeTab === 'personal') return personalGalleryFiles;
    if (activeTab === 'favorites') return favoriteGalleryFiles;
    return groupGalleryFilesWithOptimistic;
  }, [
    activeTab,
    groupGalleryFilesWithOptimistic,
    personalGalleryFiles,
    favoriteGalleryFiles,
  ]);

  // Helper to resolve any email to the exact name by which they were added to the circle
  const getAddedNameByEmail = React.useCallback(
    (email?: string | null, fallbackName?: string): string => {
      const clean = (email || '').trim().toLowerCase();
      if (!clean) return fallbackName || 'Crew Member';
      const foundMember = allowedUsers.find((u) => u.email === clean);
      if (foundMember && foundMember.name) return foundMember.name;
      const foundReq = friendRequests.find((r) => r.email === clean);
      if (foundReq && foundReq.name) return foundReq.name;
      if (fallbackName && !fallbackName.includes('@')) return fallbackName;
      if (clean === ADMIN_EMAIL) return 'Azad (Admin)';
      return fallbackName ? fallbackName.split('@')[0] : 'Crew Member';
    },
    [allowedUsers, friendRequests]
  );

  // Member Uploader Directory (used by Mobile Horizontal Avatar Strip & Desktop Sidebar)
  const uploaderDirectory = useMemo(() => {
    const countsByEmail = new Map<string, number>();
    const namesByEmail = new Map<string, string>();

    for (const member of allowedUsers) {
      namesByEmail.set(member.email, member.name);
      countsByEmail.set(member.email, 0);
    }

    for (const file of activeGalleryBaseFiles) {
      const email = file.uploader_email.toLowerCase();
      countsByEmail.set(email, (countsByEmail.get(email) || 0) + 1);
      if (!namesByEmail.has(email)) {
        namesByEmail.set(
          email,
          getAddedNameByEmail(email, file.uploader_name)
        );
      }
    }

    const entries = Array.from(namesByEmail.entries()).map(([email, name]) => ({
      email,
      name,
      count: countsByEmail.get(email) || 0,
    }));

    entries.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });

    return entries;
  }, [allowedUsers, activeGalleryBaseFiles, getAddedNameByEmail]);

  // Filtered files for the active gallery tab (Group, Shared With Me, or Favorites)
  const displayedGalleryFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const isAdminViewer =
      currentUser?.email?.trim().toLowerCase() === ADMIN_EMAIL;

    return activeGalleryBaseFiles.filter((file) => {
      if (
        selectedUploaderEmail !== 'all' &&
        file.uploader_email.toLowerCase() !== selectedUploaderEmail
      ) {
        return false;
      }

      if (mediaTypeFilter !== 'all') {
        const cat = getMediaCategory(file.mime_type, file.title);
        if (cat !== mediaTypeFilter) return false;
      }

      if (q) {
        const addedUploaderName = getAddedNameByEmail(
          file.uploader_email,
          file.uploader_name
        ).toLowerCase();
        const matchesTitle = file.title.toLowerCase().includes(q);
        const matchesUploader =
          addedUploaderName.includes(q) ||
          file.uploader_name.toLowerCase().includes(q) ||
          (isAdminViewer && file.uploader_email.toLowerCase().includes(q));
        const matchesMime = file.mime_type.toLowerCase().includes(q);
        if (!matchesTitle && !matchesUploader && !matchesMime) return false;
      }

      if (offlineOnlyFilter && !isFileCachedOffline(file.drive_file_id)) {
        return false;
      }

      return true;
    });
  }, [
    activeGalleryBaseFiles,
    selectedUploaderEmail,
    mediaTypeFilter,
    searchQuery,
    currentUser,
    getAddedNameByEmail,
    offlineOnlyFilter,
    isFileCachedOffline,
  ]);

  // Count how many accessible vault items are currently cached for offline viewing
  const cachedVaultItemsCount = useMemo(() => {
    return allAccessibleFiles.filter((f) => isFileCachedOffline(f.drive_file_id))
      .length;
  }, [allAccessibleFiles, isFileCachedOffline]);

  // Mint & periodically refresh short-lived per-file signed stream tokens for all accessible Firestore & channel files
  const lastAuthorizedKeyRef = useRef<string>('');
  useEffect(() => {
    if (!isOnline || !currentUser || !isWhitelisted || allAccessibleFiles.length === 0) {
      return;
    }

    let cancelled = false;
    let retryTimer: number | null = null;

    const requestMediaTokens = async (forceRefresh = false) => {
      const needed = allAccessibleFiles
        .filter((f) => {
          if (f.isOptimistic) return false;
          const fid = f.file_id || f.drive_file_id;
          if (!fid || fid.startsWith('opt_')) return false;
          return forceRefresh || !mediaStreamTokens[fid];
        })
        .slice(0, 100);

      if (needed.length === 0) return;
      const batchKey = needed.map((f) => `${f.id}:${f.file_id || f.drive_file_id}`).join(',');
      if (!forceRefresh && batchKey === lastAuthorizedKeyRef.current) return;

      try {
        const idToken = await currentUser.getIdToken();
        const res = await fetch('/api/telegram/authorize-media', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            items: needed.map((f) => ({
              fileId: f.file_id || f.drive_file_id,
              docId: f.id,
            })),
          }),
        });
        if (!res.ok) {
          if (!cancelled) {
            retryTimer = window.setTimeout(() => {
              void requestMediaTokens(true);
            }, 3000);
          }
          return;
        }
        const data = await res.json();
        const returnedTokens =
          data?.ok && data?.tokens && typeof data.tokens === 'object'
            ? (data.tokens as Record<string, string>)
            : null;
        if (!cancelled && returnedTokens && Object.keys(returnedTokens).length > 0) {
          lastAuthorizedKeyRef.current = batchKey;
          setMediaStreamTokens((prev) => ({ ...prev, ...returnedTokens }));
          // Clear any stale thumbnail failure state once fresh tokens arrive
          setThumbFailedIds({});
          setVideoThumbImgFailedIds({});
        }
      } catch {
        if (!cancelled) {
          retryTimer = window.setTimeout(() => {
            void requestMediaTokens(true);
          }, 3000);
        }
      }
    };

    void requestMediaTokens(false);
    // Refresh short-lived 30-min tokens every 20 minutes
    const refreshTimer = window.setInterval(() => {
      void requestMediaTokens(true);
    }, 20 * 60 * 1000);
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      window.clearInterval(refreshTimer);
    };
  }, [isOnline, currentUser, isWhitelisted, allAccessibleFiles, mediaStreamTokens]);

  // When a user opens a small file (<= 15MB) in the Preview Modal, warm it for offline viewing
  useEffect(() => {
    if (
      previewFile &&
      isOnline &&
      previewFile.size_bytes <= 15 * 1024 * 1024
    ) {
      void cacheVaultItemForOffline(previewFile, false);
    }
  }, [previewFile, isOnline, cacheVaultItemForOffline]);

  // Automatically backfill permanent Telegram message_id & file_id into Firestore for any fast-acknowledged uploads
  const syncedFirestoreIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isOnline || !currentUser?.email || allAccessibleFiles.length === 0) {
      return;
    }
    const myEmail = currentUser.email.trim().toLowerCase();
    const isAdminUser = myEmail === ADMIN_EMAIL;

    for (const file of allAccessibleFiles) {
      if (file.isOptimistic || !file.id || file.id.startsWith('tgchan_')) continue;
      const canUpdate =
        isAdminUser || file.uploader_email.toLowerCase() === myEmail;
      if (!canUpdate) continue;

      const currentMsgId = Number(file.message_id || 0);
      const rawId = file.drive_file_id || file.file_id || '';
      if (
        currentMsgId <= 1 &&
        rawId &&
        !syncedFirestoreIdsRef.current.has(file.id)
      ) {
        syncedFirestoreIdsRef.current.add(file.id);
        void (async () => {
          for (let attempt = 0; attempt < 6; attempt++) {
            try {
              const idToken = await currentUser.getIdToken();
              const res = await fetch(
                `/api/telegram/upload-status/${encodeURIComponent(rawId)}`,
                { headers: { Authorization: `Bearer ${idToken}` } }
              );
              if (res.ok) {
                const data = await res.json();
                const resolvedMsgId = Number(data?.message_id || 0);
                const resolvedFileId = String(data?.file_id || rawId).replace(
                  /[^a-zA-Z0-9_-]/g,
                  '_'
                );
                if (resolvedMsgId > 1) {
                  await updateDoc(doc(db, 'media_files', file.id), {
                    message_id: resolvedMsgId,
                    file_id: resolvedFileId,
                  });
                  return;
                }
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 4000));
          }
        })();
      }
    }
  }, [isOnline, currentUser, allAccessibleFiles]);

  // Smart Chunked Download Handler so files >20MB bypass Google Cloud Run's 32MB single-response limit
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>(
    {}
  );
  const handleSmartDownload = async (
    file: MediaFileRecord,
    e: React.MouseEvent<HTMLAnchorElement>
  ) => {
    const targetId = file.file_id || file.drive_file_id;
    const existingBlobUrl =
      localBlobUrls[targetId] || localBlobUrls[file.drive_file_id];
    const TWENTY_MB = 20 * 1024 * 1024;

    if (existingBlobUrl || !file.size_bytes || file.size_bytes <= TWENTY_MB) {
      return;
    }

    e.preventDefault();
    if (downloadingIds[file.id]) return;

    setDownloadingIds((prev) => ({ ...prev, [file.id]: true }));
    showToast('success', `Preparing "${file.title}" for high-speed save...`);

    try {
      const totalSize = file.size_bytes;
      const CHUNK_SIZE = 8 * 1024 * 1024;
      const ranges: Array<{ index: number; start: number; end: number }> = [];
      let offset = 0;
      let idx = 0;
      while (offset < totalSize) {
        const end = Math.min(offset + CHUNK_SIZE - 1, totalSize - 1);
        ranges.push({ index: idx++, start: offset, end });
        offset = end + 1;
      }

      const parts = new Array<Blob>(ranges.length);
      let cursor = 0;
      const CONCURRENCY = 4;
      const baseStreamUrl = buildAuthorizedMediaUrl(file);
      if (!baseStreamUrl) {
        throw new Error('Media authorization token is not ready yet');
      }

      const workers = Array.from(
        { length: Math.min(CONCURRENCY, ranges.length) },
        async () => {
          while (cursor < ranges.length) {
            const current = ranges[cursor++];
            const res = await fetch(baseStreamUrl, {
              headers: {
                Range: `bytes=${current.start}-${current.end}`,
              },
            });
            if (!res.ok && res.status !== 206) {
              throw new Error(`Download chunk ${current.index} failed`);
            }
            parts[current.index] = await res.blob();
          }
        }
      );

      await Promise.all(workers);

      const fullBlob = new Blob(parts, {
        type: file.mime_type || 'application/octet-stream',
      });
      const blobUrl = URL.createObjectURL(fullBlob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = file.title;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      showToast('success', `"${file.title}" saved to your device!`);
    } catch {
      showToast('error', `Could not save "${file.title}". Please try again.`);
    } finally {
      setDownloadingIds((prev) => {
        const next = { ...prev };
        delete next[file.id];
        return next;
      });
    }
  };

  // Toggle Heart / Favorite Handler (saves/deletes in 'favorites' collection)
  const handleToggleFavorite = async (
    file: MediaFileRecord,
    e?: React.MouseEvent
  ) => {
    if (e) {
      e.stopPropagation();
    }
    if (!currentUser || !currentUser.email) return;
    if (togglingFavoriteIds[file.id]) return;

    const myEmail = currentUser.email.trim().toLowerCase();
    const existingFav = favoritesByFileId[file.id];
    const deterministicId = `${currentUser.uid}_${file.id}`
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 120);

    setTogglingFavoriteIds((prev) => ({ ...prev, [file.id]: true }));

    try {
      if (existingFav) {
        await deleteDoc(doc(db, 'favorites', existingFav.id));
        showToast('success', `Removed "${file.title}" from Favorites.`);
      } else {
        await setDoc(doc(db, 'favorites', deterministicId), {
          user_uid: currentUser.uid,
          user_email: myEmail,
          file_id: file.id,
          created_at: serverTimestamp(),
        });
        showToast('success', `Saved "${file.title}" to Favorites.`);
      }
    } catch (error) {
      try {
        handleFirestoreError(
          error,
          existingFav ? OperationType.DELETE : OperationType.CREATE,
          `favorites/${existingFav ? existingFav.id : deterministicId}`
        );
      } catch {
        showToast('error', 'Could not update favorite status.');
      }
    } finally {
      setTogglingFavoriteIds((prev) => {
        const next = { ...prev };
        delete next[file.id];
        return next;
      });
    }
  };

  // Sign-In Handler (forceSelectAccount === true only when switching accounts)
  const handleGoogleSignIn = async (
    forceSelectAccount?: boolean | React.MouseEvent
  ) => {
    if (signInBusy) return;
    setSignInBusy(true);
    setAccessDeniedEmail(null);
    try {
      await signInWithPopup(
        auth,
        forceSelectAccount === true ? googleSelectAccountProvider : googleProvider
      );
    } catch (error: unknown) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: string }).code)
          : '';
      const msg = error instanceof Error ? error.message : String(error);
      // Ignore normal user-initiated popup closure, duplicate popup cancellation, or internal popup race assertion
      if (
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request' ||
        msg.includes('Pending promise was never set')
      ) {
        return;
      }
      showToast(
        'error',
        error instanceof Error
          ? error.message
          : 'Could not complete Google Sign-In. Please try again.'
      );
    } finally {
      setSignInBusy(false);
    }
  };

  // Sign-Out Handler (explicit user action only)
  const handleSignOut = async () => {
    try {
      window.localStorage.removeItem('mfz_whitelisted_email');
    } catch {}
    await signOut(auth);
    setCurrentUser(null);
    setIsWhitelisted(false);
  };

  // Add Friend (Admin instant whitelist) OR Request Friend (Member submits for Admin approval)
  const handleAddFriendSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser?.email) return;

    const myEmail = currentUser.email.trim().toLowerCase();
    const isAdminUser = myEmail === ADMIN_EMAIL;
    const cleanEmail = friendEmailInput.trim().toLowerCase();
    const cleanName = friendNameInput.trim().slice(0, 100);
    const emailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

    if (!emailRegex.test(cleanEmail) || cleanEmail.length > 128) {
      showToast('error', 'Please enter a valid Google email address.');
      return;
    }
    if (!cleanName) {
      showToast('error', 'Please enter your friend’s display name.');
      return;
    }

    const existingMember = allowedUsers.find((u) => u.email === cleanEmail);
    if (existingMember) {
      showToast(
        'error',
        isAdminUser
          ? `${existingMember.name} (${cleanEmail}) is already in the Friend Circle.`
          : `${existingMember.name} is already in the Friend Circle.`
      );
      return;
    }

    setAddingFriendBusy(true);
    try {
      if (isAdminUser) {
        // Admin directly adds to allowed_users
        await setDoc(doc(db, 'allowed_users', cleanEmail), {
          email: cleanEmail,
          name: cleanName,
          added_by: myEmail,
          created_at: serverTimestamp(),
        });
        // If there was a pending request for this email, clean it up
        const existingReq = friendRequests.find((r) => r.email === cleanEmail);
        if (existingReq) {
          await deleteDoc(doc(db, 'friend_requests', existingReq.id)).catch(
            () => {}
          );
        }
        setFriendEmailInput('');
        setFriendNameInput('');
        setIsAddFriendModalOpen(false);
        showToast('success', `${cleanName} added to the Friend Circle.`);
      } else {
        // Non-admin member submits to friend_requests for Admin approval
        const existingPending = friendRequests.find(
          (r) => r.email === cleanEmail
        );
        if (existingPending) {
          showToast(
            'error',
            `${existingPending.name} is already awaiting Admin approval.`
          );
          setAddingFriendBusy(false);
          return;
        }
        await setDoc(doc(db, 'friend_requests', cleanEmail), {
          email: cleanEmail,
          name: cleanName,
          requested_by: myEmail,
          created_at: serverTimestamp(),
        });
        setFriendEmailInput('');
        setFriendNameInput('');
        setIsAddFriendModalOpen(false);
        showToast(
          'success',
          `Request sent! ${cleanName} will be added once Admin approves.`
        );
      }
    } catch (error) {
      try {
        handleFirestoreError(
          error,
          OperationType.WRITE,
          isAdminUser
            ? `allowed_users/${cleanEmail}`
            : `friend_requests/${cleanEmail}`
        );
      } catch {
        showToast('error', 'Could not submit friend invitation.');
      }
    } finally {
      setAddingFriendBusy(false);
    }
  };

  // Admin: Approve a Pending Friend Request
  const handleAdminApproveRequest = async (reqRecord: FriendRequestRecord) => {
    if (!currentUser?.email) return;
    setProcessingRequestIds((prev) => ({ ...prev, [reqRecord.id]: true }));
    try {
      await setDoc(doc(db, 'allowed_users', reqRecord.email), {
        email: reqRecord.email,
        name: reqRecord.name.slice(0, 100),
        added_by: reqRecord.requested_by.slice(0, 128),
        created_at: serverTimestamp(),
      });
      await deleteDoc(doc(db, 'friend_requests', reqRecord.id));
      showToast(
        'success',
        `Approved ${reqRecord.name} (${reqRecord.email}) into the Circle.`
      );
    } catch (error) {
      try {
        handleFirestoreError(
          error,
          OperationType.WRITE,
          `allowed_users/${reqRecord.email}`
        );
      } catch {
        showToast('error', 'Failed to approve friend request.');
      }
    } finally {
      setProcessingRequestIds((prev) => {
        const next = { ...prev };
        delete next[reqRecord.id];
        return next;
      });
    }
  };

  // Admin (or Requester): Reject / Cancel a Pending Friend Request
  const handleRejectOrCancelRequest = async (reqRecord: FriendRequestRecord) => {
    setProcessingRequestIds((prev) => ({ ...prev, [reqRecord.id]: true }));
    try {
      await deleteDoc(doc(db, 'friend_requests', reqRecord.id));
      showToast('success', `Removed request for ${reqRecord.name}.`);
    } catch (error) {
      try {
        handleFirestoreError(
          error,
          OperationType.DELETE,
          `friend_requests/${reqRecord.id}`
        );
      } catch {
        showToast('error', 'Failed to remove friend request.');
      }
    } finally {
      setProcessingRequestIds((prev) => {
        const next = { ...prev };
        delete next[reqRecord.id];
        return next;
      });
    }
  };

  // Admin Override: Remove Friend from allowed_users
  const handleConfirmRemoveFriend = async () => {
    if (!removingFriend) return;
    setRemoveFriendBusy(true);
    const targetDocId = removingFriend.id || removingFriend.email;
    try {
      await deleteDoc(doc(db, 'allowed_users', targetDocId));
      const removedName = removingFriend.name;
      if (selectedUploaderEmail === removingFriend.email) {
        setSelectedUploaderEmail('all');
      }
      setRemovingFriend(null);
      showToast('success', `${removedName} deleted from the friend circle.`);
    } catch (error) {
      try {
        handleFirestoreError(
          error,
          OperationType.DELETE,
          `allowed_users/${targetDocId}`
        );
      } catch {
        showToast('error', 'Failed to delete friend from whitelist.');
      }
    } finally {
      setRemoveFriendBusy(false);
    }
  };

  // Toggle friend selection in Upload modal
  const toggleUploadFriendEmail = (email: string) => {
    setUploadSharedEmails((prev) =>
      prev.includes(email)
        ? prev.filter((item) => item !== email)
        : prev.length < 50
        ? [...prev, email]
        : prev
    );
  };

  // High-Speed Telegram Private Channel Upload with Instant 0-Second Optimistic UI & >2MB WebP Compression
  const runBackgroundUploadItem = async (
    item: UploadQueueItem,
    uploaderEmail: string,
    uploaderName: string,
    optimisticFileId: string,
    localObjUrl: string
  ) => {
    const updateItem = (patch: Partial<UploadQueueItem>) => {
      setUploadQueue((prev) =>
        prev.map((q) => (q.id === item.id ? { ...q, ...patch } : q))
      );
    };

    try {
      updateItem({
        status: 'initializing',
        progress: 2,
        uploadedBytes: 0,
      });

      let extractedThumbUrl: string | null = null;
      if (getMediaCategory(item.file.type, item.file.name) === 'video') {
        void extractVideoThumbnailDataUrl(item.file).then((thumbUrl) => {
          if (thumbUrl) {
            extractedThumbUrl = thumbUrl;
            setVideoThumbnails((prev) => ({
              ...prev,
              [optimisticFileId]: thumbUrl,
            }));
          }
        });
      }

      let uploadTargetFile = item.file;
      let telegramFileId = '';
      let telegramMessageId = 0;

      // Fast Path: Check if Speculative Pre-Upload already started or finished while the modal was open!
      const preStaged = preUploadCacheRef.current.get(item.file);
      if (preStaged) {
        updateItem({
          status: 'uploading',
          progress: Math.max(10, preStaged.progress),
          uploadedBytes: Math.round(
            (Math.max(10, preStaged.progress) / 100) * item.file.size
          ),
        });
        preStaged.onProgressListener = (_uploadedBytes, pct) => {
          updateItem({
            status: 'uploading',
            progress: pct,
            uploadedBytes: Math.round((pct / 100) * item.file.size),
          });
        };
        try {
          const preResult = await preStaged.promise;
          preStaged.onProgressListener = undefined;
          preUploadCacheRef.current.delete(item.file);
          if (preResult.fileId && preResult.messageId > 0) {
            uploadTargetFile = preResult.optimizedFile;
            telegramFileId = preResult.fileId;
            telegramMessageId = preResult.messageId;
          }
        } catch {
          preStaged.onProgressListener = undefined;
          preUploadCacheRef.current.delete(item.file);
        }
      }

      // Standard Path if not already pre-uploaded
      if (!telegramFileId || !telegramMessageId) {
        uploadTargetFile = await compressPhotoOver2MbToWebP(item.file);

        updateItem({
          status: 'uploading',
          progress: 8,
          uploadedBytes: Math.round(0.08 * item.file.size),
        });

        const uploaded = await uploadBlobToTelegramChannel({
          blob: uploadTargetFile,
          fileName: uploadTargetFile.name || item.title,
          mimeType:
            uploadTargetFile.type ||
            item.file.type ||
            'application/octet-stream',
          caption: item.title,
          onProgress: (_uploadedBytes, pct) => {
            updateItem({
              status: 'uploading',
              progress: pct,
              uploadedBytes: Math.round((pct / 100) * item.file.size),
            });
          },
          registerXhr: (xhr) => {
            if (xhr) {
              activeXhrsRef.current[item.id] = xhr;
            } else {
              delete activeXhrsRef.current[item.id];
            }
          },
        });

        telegramFileId = uploaded.fileId;
        telegramMessageId = uploaded.messageId;
        if (uploaded.streamSig) {
          const fid = uploaded.fileId;
          const sig = uploaded.streamSig;
          setMediaStreamTokens((prev) => ({ ...prev, [fid]: sig }));
        }
      }

      updateItem({
        status: 'saving',
        progress: 99,
        uploadedBytes: item.file.size,
      });

      // Bind local ObjectURL and IndexedDB cache only for photos/small non-video files;
      // completed videos stream via HTTP 206 8MB Byte-Range chunks from the server.
      const isUploadedVideo =
        getMediaCategory(
          uploadTargetFile.type || item.file.type || '',
          item.title
        ) === 'video';
      if (
        localObjUrl &&
        !isUploadedVideo &&
        item.file.size <= MAX_IDB_AUTO_BLOB_BYTES
      ) {
        setLocalBlobUrls((prev) => ({
          ...prev,
          [telegramFileId]: localObjUrl,
        }));
      }
      if (!isUploadedVideo) {
        void saveMediaBlobToIdb(telegramFileId, uploadTargetFile);
      }

      if (extractedThumbUrl) {
        const thumbToSave = extractedThumbUrl;
        setVideoThumbnails((prev) => {
          const next = { ...prev, [telegramFileId]: thumbToSave };
          try {
            window.localStorage.setItem(
              'mfz_video_thumbs_v1',
              JSON.stringify(next)
            );
          } catch {}
          return next;
        });
      }

      // Save media record in Firestore with Telegram file_id and message_id
      const createdDocRef = await addDoc(collection(db, 'media_files'), {
        title: item.title.slice(0, 200),
        drive_file_id: telegramFileId,
        file_id: telegramFileId,
        message_id: telegramMessageId,
        mime_type: (
          uploadTargetFile.type ||
          item.file.type ||
          'application/octet-stream'
        ).slice(0, 128),
        size_bytes: item.file.size,
        uploader_email: uploaderEmail,
        uploader_name: uploaderName,
        visibility: item.visibility,
        shared_with:
          item.visibility === 'personal' ? item.sharedWith.slice(0, 50) : [],
        created_at: serverTimestamp(),
      });

      // If upload used fast-acknowledgment (message_id === 1), automatically upgrade the Firestore doc
      // with the permanent Telegram channel message_id & file_id as soon as background delivery completes.
      if (telegramMessageId <= 1 || telegramFileId.startsWith('tgfast_')) {
        syncedFirestoreIdsRef.current.add(createdDocRef.id);
        void (async () => {
          for (let poll = 0; poll < 10; poll++) {
            try {
              const idToken = await getVaultAuthToken();
              const stRes = await fetch(
                `/api/telegram/upload-status/${encodeURIComponent(
                  telegramFileId
                )}`,
                { headers: { Authorization: `Bearer ${idToken}` } }
              );
              if (stRes.ok) {
                const stData = await stRes.json();
                const realMsgId = Number(stData?.message_id || 0);
                const realTgId = String(
                  stData?.file_id || telegramFileId
                ).replace(/[^a-zA-Z0-9_-]/g, '_');
                if (realMsgId > 1) {
                  await updateDoc(createdDocRef, {
                    message_id: realMsgId,
                    file_id: realTgId,
                  });
                  break;
                }
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 3000));
          }
        })();
      }

      // Remove temporary optimistic placeholder now that Firestore has the permanent record
      setOptimisticFiles((prev) =>
        prev.filter((f) => f.id !== `optimistic_${item.id}`)
      );

      updateItem({
        status: 'completed',
        progress: 100,
        uploadedBytes: item.file.size,
      });
      showToast(
        'success',
        `"${item.title}" delivered to Telegram Vault!`
      );
    } catch (error) {
      setOptimisticFiles((prev) =>
        prev.filter((f) => f.id !== `optimistic_${item.id}`)
      );
      if (error instanceof Error && error.message === 'UPLOAD_ABORTED_BY_USER') {
        updateItem({ status: 'cancelled', progress: 0, uploadedBytes: 0 });
        return;
      }
      updateItem({
        status: 'error',
        errorMessage: error instanceof Error ? error.message : 'Upload failed',
      });
      showToast(
        'error',
        `Could not finish uploading "${item.title}".`
      );
    }
  };

  // Queue Staged Files into Non-Blocking Background Upload Drawer & Render Instant 0-Second Optimistic Cards
  const handleQueueUploads = (e: React.FormEvent) => {
    e.preventDefault();
    if (stagedFiles.length === 0 || !currentUser?.email) return;

    if (uploadVisibility === 'personal' && uploadSharedEmails.length === 0) {
      setStagingError('Please select at least one friend for Personal sharing.');
      return;
    }

    const myEmail = currentUser.email.trim().toLowerCase();
    const myRecord = allowedUsers.find((u) => u.email === myEmail);
    const uploaderName = (
      myRecord?.name ||
      currentUser.displayName ||
      myEmail.split('@')[0]
    ).slice(0, 100);

    const newItems: UploadQueueItem[] = [];
    const newOptimisticRecords: MediaFileRecord[] = [];
    const newBlobMap: Record<string, string> = {};
    const launchTasks: Array<{
      item: UploadQueueItem;
      optFileId: string;
      blobUrl: string;
    }> = [];

    stagedFiles.forEach((file, idx) => {
      const defaultTitle = file.name.replace(/\.[^/.]+$/, '') || file.name;
      const finalTitle =
        stagedFiles.length === 1 && customSingleTitle.trim()
          ? customSingleTitle.trim().slice(0, 200)
          : defaultTitle.slice(0, 200);

      const itemId = `up_${Date.now()}_${idx}_${Math.random()
        .toString(36)
        .slice(2, 7)}`;
      const optFileId = `opt_${itemId}`;
      const blobUrl = URL.createObjectURL(file);

      const queueItem: UploadQueueItem = {
        id: itemId,
        file,
        title: finalTitle,
        visibility: uploadVisibility,
        sharedWith: [...uploadSharedEmails],
        status: 'queued',
        progress: 0,
        uploadedBytes: 0,
      };

      const optimisticRecord: MediaFileRecord = {
        id: `optimistic_${itemId}`,
        title: finalTitle,
        drive_file_id: optFileId,
        file_id: optFileId,
        message_id: 0,
        mime_type: file.type || 'application/octet-stream',
        size_bytes: file.size,
        uploader_email: myEmail,
        uploader_name: uploaderName,
        visibility: uploadVisibility,
        shared_with:
          uploadVisibility === 'personal' ? [...uploadSharedEmails] : [],
        created_at: Timestamp.now(),
        isOptimistic: true,
      };

      newItems.push(queueItem);
      newOptimisticRecords.push(optimisticRecord);
      newBlobMap[optFileId] = blobUrl;
      launchTasks.push({ item: queueItem, optFileId, blobUrl });
    });

    // Immediately render in the gallery in 0 seconds via local Blob URLs
    setLocalBlobUrls((prev) => ({ ...prev, ...newBlobMap }));
    setOptimisticFiles((prev) => [...newOptimisticRecords, ...prev]);
    setUploadQueue((prev) => [...newItems, ...prev]);
    setIsDrawerMinimized(false);

    // Close modal immediately so user can view/play their dropped memory right away
    setIsUploadModalOpen(false);
    setStagedFiles([]);
    setCustomSingleTitle('');
    setStagingError(null);

    for (const task of launchTasks) {
      void runBackgroundUploadItem(
        task.item,
        myEmail,
        uploaderName,
        task.optFileId,
        task.blobUrl
      );
    }
  };

  // Cancel a specific background upload item
  const handleCancelQueueItem = (itemId: string) => {
    const xhr = activeXhrsRef.current[itemId];
    if (xhr) {
      xhr.abort();
      delete activeXhrsRef.current[itemId];
    }
    setOptimisticFiles((prev) =>
      prev.filter((f) => f.id !== `optimistic_${itemId}`)
    );
    setUploadQueue((prev) =>
      prev.map((q) =>
        q.id === itemId ? { ...q, status: 'cancelled', progress: 0 } : q
      )
    );
  };

  const handleClearFinishedUploads = () => {
    setUploadQueue((prev) =>
      prev.filter(
        (q) =>
          q.status === 'queued' ||
          q.status === 'initializing' ||
          q.status === 'uploading' ||
          q.status === 'saving'
      )
    );
  };

  // Open Edit Sharing Modal
  const openEditModal = (file: MediaFileRecord) => {
    setEditingFile(file);
    setEditTitle(file.title);
    setEditVisibility(file.visibility);
    setEditSharedEmails(file.shared_with || []);
  };

  const handleSaveEditSharing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingFile) return;

    const cleanTitle = editTitle.trim().slice(0, 200);
    if (!cleanTitle) {
      showToast('error', 'Title cannot be empty.');
      return;
    }
    if (editVisibility === 'personal' && editSharedEmails.length === 0) {
      showToast('error', 'Select at least one friend when visibility is Personal.');
      return;
    }

    setEditBusy(true);
    try {
      const ref = doc(db, 'media_files', editingFile.id);
      await updateDoc(ref, {
        title: cleanTitle,
        visibility: editVisibility,
        shared_with: editVisibility === 'personal' ? editSharedEmails.slice(0, 50) : [],
      });
      setEditingFile(null);
      showToast('success', 'Media sharing permissions updated.');
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.UPDATE, `media_files/${editingFile.id}`);
      } catch {
        showToast('error', 'Could not update media permissions.');
      }
    } finally {
      setEditBusy(false);
    }
  };

  // Confirm Delete File Handler (Owner OR Admin Override) — Deletes from Firestore AND Telegram Private Channel
  const handleConfirmDeleteFile = async () => {
    if (!deletingFile) return;
    setDeleteBusy(true);
    try {
      const targetFileId = deletingFile.file_id || deletingFile.drive_file_id;
      const targetMessageId = deletingFile.message_id || 0;

      // 1. Verify ownership & sync deletion with Telegram backend BEFORE deleting Firestore doc
      if (!deletingFile.isOptimistic) {
        try {
          const idToken = await getVaultAuthToken();
          await fetch('/api/telegram/delete', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              docId: deletingFile.id,
              fileId: targetFileId,
            }),
          });
        } catch {}
      }

      if (deletingFile.id.startsWith('tgchan_')) {
        setChannelFeedFiles((prev) =>
          prev.filter(
            (f) =>
              f.id !== deletingFile.id &&
              (targetMessageId <= 1 || f.message_id !== targetMessageId)
          )
        );
      } else if (!deletingFile.isOptimistic) {
        await deleteDoc(doc(db, 'media_files', deletingFile.id));
      } else {
        setOptimisticFiles((prev) =>
          prev.filter((f) => f.id !== deletingFile.id)
        );
      }

      if (targetMessageId > 1) {
        setChannelFeedFiles((prev) =>
          prev.filter((f) => f.message_id !== targetMessageId)
        );
      }

      const deletedTitle = deletingFile.title;
      setDeletingFile(null);
      showToast('success', `"${deletedTitle}" deleted from vault & Telegram.`);
    } catch (error) {
      try {
        handleFirestoreError(error, OperationType.DELETE, `media_files/${deletingFile.id}`);
      } catch {
        showToast('error', 'Failed to delete media file.');
      }
    } finally {
      setDeleteBusy(false);
    }
  };

  // Loading Screen while checking Firebase Auth & Friend Circle access
  if (authChecking) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-[#1A0508] via-[#2C0E12] to-[#3B1119] text-[#FFF5F7] flex flex-col items-center justify-center px-6">
        <motion.div
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          className="w-14 h-14 rounded-2xl bg-[#3B1119]/80 backdrop-blur-xl border border-[#8B1E41]/50 flex items-center justify-center mb-4 shadow-xl"
        >
          <Loader2 className="w-6 h-6 text-[#E91E63] animate-spin" />
        </motion.div>
        <p className="text-sm font-medium text-[#E2B8C6]">
          Opening our circle&apos;s memory lounge...
        </p>
      </div>
    );
  }

  // Submit a Self Join Request from the Login Prevention Screen
  const handleSelfRequestAccess = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!accessDeniedEmail || !auth.currentUser) return;

    const cleanEmail = accessDeniedEmail.trim().toLowerCase();
    const cleanName = (
      accessDeniedName.trim() ||
      auth.currentUser.displayName ||
      cleanEmail.split('@')[0] ||
      'Friend'
    )
      .trim()
      .slice(0, 100);

    setAccessRequestBusy(true);
    try {
      await setDoc(doc(db, 'friend_requests', cleanEmail), {
        email: cleanEmail,
        name: cleanName,
        requested_by: cleanEmail,
        created_at: serverTimestamp(),
      });
      setAccessRequestPending(true);
      showToast('success', 'Access request sent to Admin for approval!');
    } catch (error) {
      try {
        handleFirestoreError(
          error,
          OperationType.CREATE,
          `friend_requests/${cleanEmail}`
        );
      } catch {
        showToast(
          'error',
          'Could not submit access request. Please try again.'
        );
      }
    } finally {
      setAccessRequestBusy(false);
    }
  };

  // Cancel Self Join Request from the Login Prevention Screen
  const handleCancelSelfRequest = async () => {
    if (!accessDeniedEmail || !auth.currentUser) return;
    const cleanEmail = accessDeniedEmail.trim().toLowerCase();
    setAccessRequestBusy(true);
    try {
      await deleteDoc(doc(db, 'friend_requests', cleanEmail));
      setAccessRequestPending(false);
      showToast('success', 'Join request cancelled.');
    } catch {
      showToast('error', 'Could not cancel request.');
    } finally {
      setAccessRequestBusy(false);
    }
  };

  // Screen 1B: Access Denied / Prevention Screen (Logged-in user's email is NOT yet in the Friend Circle)
  if (accessDeniedEmail && !isWhitelisted) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-[#1A0508] via-[#2C0E12] to-[#3B1119] text-[#FFF5F7] flex flex-col justify-between p-5 sm:p-10">
        {/* Toast notification for request status on prevention screen */}
        <AnimatePresence>
          {toastMessage && (
            <motion.div
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -16, scale: 0.95 }}
              transition={{ type: 'spring', damping: 24, stiffness: 340 }}
              className="fixed top-6 left-4 right-4 sm:left-auto sm:right-6 z-50 sm:max-w-sm bg-[#3B1119]/95 backdrop-blur-xl border border-[#C2185B]/60 rounded-2xl px-4 py-3 shadow-2xl flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {toastMessage.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                )}
                <span className="text-xs font-medium text-white truncate">
                  {toastMessage.text}
                </span>
              </div>
              <button
                onClick={() => setToastMessage(null)}
                className="min-w-[36px] min-h-[36px] flex items-center justify-center text-[#E2B8C6] hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <header className="max-w-6xl w-full mx-auto flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <img
              src="/pwa-192x192.png?v=4"
              alt="MyFriendZone Logo"
              className="w-9 h-9 rounded-full object-cover border border-[#C2185B]/60 shadow-md shrink-0"
            />
            <span className="font-display text-base sm:text-lg font-bold tracking-tight text-white">
              MyFriendZone
            </span>
          </div>
          <button
            onClick={async () => {
              try {
                await signOut(auth);
              } catch {}
              setAccessDeniedEmail(null);
              setAccessRequestPending(false);
            }}
            className="min-h-[44px] px-3 text-xs font-medium text-[#E2B8C6] hover:text-white transition-colors cursor-pointer flex items-center"
          >
            Back to Sign In
          </button>
        </header>

        <motion.main
          initial={{ opacity: 0, y: 24, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ type: 'spring', damping: 26, stiffness: 300 }}
          className="max-w-md w-full mx-auto bg-[#3B1119]/80 backdrop-blur-2xl border border-[#8B1E41]/50 rounded-3xl p-6 sm:p-10 text-center shadow-2xl my-auto"
        >
          <div className="w-14 h-14 rounded-2xl bg-[#8B1E41]/30 border border-[#C2185B]/50 flex items-center justify-center mx-auto mb-5">
            <ShieldAlert className="w-7 h-7 text-[#FF6090]" />
          </div>
          <h1 className="font-display text-xl sm:text-2xl font-bold text-white tracking-tight mb-2.5">
            Hold Up — Inner Circle Only
          </h1>
          <p className="text-xs sm:text-sm text-[#E2B8C6] leading-relaxed mb-5">
            Looks like{' '}
            <span className="font-mono text-white break-all">{accessDeniedEmail}</span>{' '}
            isn&apos;t on our crew list yet. Send a join request below so our Crew Curator can approve you.
          </p>

          {accessRequestPending ? (
            <div className="bg-[#2C0E12]/95 border border-emerald-500/40 rounded-2xl p-4 text-left text-xs text-[#E2B8C6] mb-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-emerald-300 font-semibold text-xs">
                  <Clock className="w-4 h-4 animate-pulse shrink-0" />
                  Request Sent — Awaiting Admin Approval
                </span>
              </div>
              <p className="leading-relaxed">
                Your join request for{' '}
                <span className="font-mono text-white break-all">{accessDeniedEmail}</span>{' '}
                is in the queue. As soon as our Admin approves it, this screen will automatically unlock!
              </p>
              <button
                type="button"
                onClick={handleCancelSelfRequest}
                disabled={accessRequestBusy}
                className="w-full min-h-[40px] px-4 rounded-xl bg-[#3B1119] hover:bg-[#4D1621] border border-[#8B1E41]/60 text-[#FFD0E0] font-medium text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
              >
                {accessRequestBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <X className="w-3.5 h-3.5" />
                )}
                <span>Cancel Join Request</span>
              </button>
            </div>
          ) : (
            <form
              onSubmit={handleSelfRequestAccess}
              className="bg-[#2C0E12]/90 border border-[#8B1E41]/40 rounded-2xl p-4 text-left text-xs text-[#E2B8C6] mb-5 space-y-3"
            >
              <div>
                <label className="block text-[11px] font-semibold text-white mb-1.5">
                  Your Display Name
                </label>
                <input
                  type="text"
                  value={accessDeniedName}
                  onChange={(e) => setAccessDeniedName(e.target.value)}
                  placeholder="Enter your name for the crew"
                  maxLength={100}
                  required
                  className="w-full min-h-[42px] px-3.5 rounded-xl bg-[#1A0508]/90 border border-[#8B1E41]/60 text-white placeholder-[#A67584] text-xs focus:outline-none focus:border-[#FF6090]"
                />
              </div>
              <button
                type="submit"
                disabled={accessRequestBusy}
                className="w-full min-h-[46px] px-5 rounded-xl bg-gradient-to-r from-[#C2185B] to-[#E91E63] hover:from-[#D81B60] hover:to-[#FF4081] active:scale-[0.98] text-white font-semibold text-xs sm:text-sm transition-all flex items-center justify-center gap-2 cursor-pointer shadow-lg"
              >
                {accessRequestBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <UserPlus className="w-4 h-4" />
                )}
                <span>Request Access to Join</span>
              </button>
            </form>
          )}

          <button
            onClick={() => void handleGoogleSignIn(true)}
            disabled={signInBusy}
            className="w-full min-h-[46px] px-5 rounded-2xl bg-[#2C0E12] hover:bg-[#3B1119] border border-[#8B1E41]/60 active:scale-[0.98] text-[#FFE4EC] font-semibold text-xs sm:text-sm transition-all flex items-center justify-center gap-2 cursor-pointer"
          >
            {signInBusy ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Lock className="w-4 h-4" />
            )}
            <span>Try Another Google Account</span>
          </button>
        </motion.main>

        <footer className="max-w-6xl w-full mx-auto text-center text-[11px] text-[#A67584]">
          MyFriendZone · Just For Our Crew
        </footer>
      </div>
    );
  }

  // Screen 1A: Separate Dedicated Full-Screen Mobile-First Login Page
  if (!currentUser || !isWhitelisted) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-[#1A0508] via-[#2C0E12] to-[#3B1119] text-[#FFF5F7] flex flex-col justify-between relative overflow-hidden p-5 sm:p-10">
        {/* Ambient Luxury Darkroom Glow */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-32 -left-32 w-80 h-80 sm:w-[500px] sm:h-[500px] rounded-full bg-[#8B1E41]/30 blur-[110px]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-32 -right-32 w-80 h-80 sm:w-[500px] sm:h-[500px] rounded-full bg-[#C2185B]/25 blur-[120px]"
        />

        {/* Minimal Mobile-Friendly Brand Header */}
        <header className="relative z-10 max-w-6xl w-full mx-auto flex items-center justify-between pt-1">
          <div className="flex items-center gap-2.5">
            <img
              src="/pwa-192x192.png?v=4"
              alt="MyFriendZone Logo"
              className="w-9 h-9 rounded-full object-cover border border-[#C2185B]/60 shadow-md shrink-0"
            />
            <span className="font-display text-base sm:text-lg font-bold tracking-tight text-white">
              MyFriendZone
            </span>
          </div>
          <span className="text-[11px] font-mono tracking-wider text-[#E2B8C6]">
            INNER CIRCLE
          </span>
        </header>

        {/* Thumb-Friendly Animated Full-Screen Login Card */}
        <motion.main
          initial={{ opacity: 0, y: 24, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ type: 'spring', damping: 26, stiffness: 280 }}
          className="relative z-10 my-auto max-w-md w-full mx-auto"
        >
          <div className="bg-[#3B1119]/70 backdrop-blur-2xl border border-[#8B1E41]/50 rounded-3xl p-6 sm:p-10 shadow-[0_24px_80px_rgba(0,0,0,0.65)] text-center space-y-6">
            <motion.div
              initial={{ scale: 0.85, rotate: -6 }}
              animate={{ scale: 1, rotate: 0 }}
              transition={{ type: 'spring', damping: 18, stiffness: 260, delay: 0.08 }}
              className="w-20 h-20 rounded-full bg-gradient-to-br from-[#8B1E41] to-[#C2185B] p-[2px] mx-auto shadow-xl"
            >
              <img
                src="/pwa-512x512.png?v=4"
                alt="MyFriendZone Vault Emblem"
                className="w-full h-full rounded-full object-cover"
              />
            </motion.div>

            <div className="space-y-2.5">
              <p className="text-[11px] font-mono tracking-widest text-[#FF80AB] uppercase">
                Late Nights · Uncut Trips · Zero Outsiders
              </p>
              <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
                Where Our Best Memories Live
              </h1>
              <p className="text-xs sm:text-sm text-[#E2B8C6] leading-relaxed">
                Step inside our private lounge to relive chaotic group trips, candid
                photos, and inside jokes that never make it to public social media.
              </p>
            </div>

            {/* 48px Touch-First Google Sign-In CTA */}
            <div className="pt-1">
              <motion.button
                whileTap={{ scale: 0.97 }}
                onClick={handleGoogleSignIn}
                disabled={signInBusy}
                className="w-full min-h-[48px] inline-flex items-center justify-center gap-3 bg-white hover:bg-[#FFF0F5] text-[#2C0E12] font-semibold text-sm px-6 py-3.5 rounded-2xl transition-colors cursor-pointer shadow-lg"
              >
                <svg
                  version="1.1"
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 48 48"
                  className="w-5 h-5 shrink-0"
                >
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                </svg>
                <span>
                  {signInBusy ? 'Checking the Crew List...' : 'Enter with Google'}
                </span>
              </motion.button>
            </div>

            <div className="pt-3 border-t border-[#8B1E41]/30 flex items-center justify-center gap-2 text-[11px] text-[#D4A5B2]">
              <span>Invite-Only Crew</span>
              <span aria-hidden="true">·</span>
              <span>Unfiltered Moments</span>
              <span aria-hidden="true">·</span>
              <span>Always Ours</span>
            </div>
          </div>
        </motion.main>

        <footer className="relative z-10 max-w-6xl w-full mx-auto text-center text-[11px] text-[#A67584]">
          MyFriendZone — Made for Our Crew, Kept Between Us
        </footer>
      </div>
    );
  }

  // Screen 2: Authenticated & Whitelisted Vault Dashboard (Mobile-First + Responsive Desktop)
  const myEmail = currentUser.email?.trim().toLowerCase() || '';
  const isAdmin = myEmail === ADMIN_EMAIL;
  const myDisplayName = getAddedNameByEmail(
    myEmail,
    currentUser.displayName || 'Friend'
  );

  const activeUploadsCount = uploadQueue.filter(
    (q) =>
      q.status === 'queued' ||
      q.status === 'initializing' ||
      q.status === 'uploading' ||
      q.status === 'saving'
  ).length;

  const isGalleryView =
    activeTab === 'group' ||
    activeTab === 'personal' ||
    activeTab === 'favorites';

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#2C0E12] via-[#240A0E] to-[#1A0609] text-[#FFF5F7] flex flex-col pb-24 lg:pb-10">
      {/* Animated Toast Feedback Banner */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: -20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -16, scale: 0.95 }}
            transition={{ type: 'spring', damping: 24, stiffness: 340 }}
            className="fixed top-16 left-4 right-4 sm:left-auto sm:right-6 z-50 sm:max-w-sm bg-[#3B1119]/95 backdrop-blur-xl border border-[#C2185B]/60 rounded-2xl px-4 py-3 shadow-2xl flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {toastMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              )}
              <span className="text-xs font-medium text-white truncate">
                {toastMessage.text}
              </span>
            </div>
            <button
              onClick={() => setToastMessage(null)}
              className="min-w-[36px] min-h-[36px] flex items-center justify-center text-[#E2B8C6] hover:text-white cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Compact Sticky Top App Bar */}
      <header className="sticky top-0 z-30 h-14 lg:h-16 border-b border-[#8B1E41]/40 bg-[#2C0E12]/90 backdrop-blur-xl">
        <div className="max-w-7xl h-full mx-auto px-4 sm:px-6 flex items-center justify-between gap-4">
          {/* Left Slot: Brand Avatar + Wordmark */}
          <button
            onClick={() => setActiveTab('group')}
            className="flex items-center gap-2.5 min-h-[44px] cursor-pointer text-left shrink-0"
          >
            <img
              src="/pwa-192x192.png?v=4"
              alt="MyFriendZone Logo"
              className="w-8 h-8 rounded-full object-cover border border-[#C2185B]/60 shadow-sm shrink-0"
            />
            <div>
              <span className="font-display text-base sm:text-lg font-bold tracking-tight text-white block leading-none">
                MyFriendZone
              </span>
              <span className="text-[10px] font-mono text-[#FF80AB] block mt-0.5">
                {isAdmin ? 'CREW CURATOR' : 'INNER CIRCLE'}
              </span>
            </div>
          </button>

          {/* Center Slot: Desktop Navigation Tabs (4 Single-Line Links — Hidden on Phone) */}
          <nav className="hidden lg:flex items-center gap-6 text-sm font-medium">
            <button
              onClick={() => setActiveTab('group')}
              className={`min-h-[44px] px-1 transition-colors whitespace-nowrap cursor-pointer border-b-2 flex items-center ${
                activeTab === 'group'
                  ? 'text-white border-[#C2185B]'
                  : 'text-[#D4A5B2] border-transparent hover:text-white'
              }`}
            >
              Group Gallery ({groupFiles.length})
            </button>
            <button
              onClick={() => setActiveTab('personal')}
              className={`min-h-[44px] px-1 transition-colors whitespace-nowrap cursor-pointer border-b-2 flex items-center ${
                activeTab === 'personal'
                  ? 'text-white border-[#C2185B]'
                  : 'text-[#D4A5B2] border-transparent hover:text-white'
              }`}
            >
              {isAdmin
                ? `All Personal Shared (${personalGalleryFiles.length})`
                : `Shared With Me (${personalGalleryFiles.length})`}
            </button>
            <button
              onClick={() => setActiveTab('favorites')}
              className={`min-h-[44px] px-1 transition-colors whitespace-nowrap cursor-pointer border-b-2 flex items-center gap-1.5 ${
                activeTab === 'favorites'
                  ? 'text-white border-[#C2185B]'
                  : 'text-[#D4A5B2] border-transparent hover:text-white'
              }`}
            >
              <Heart
                className={`w-3.5 h-3.5 ${
                  activeTab === 'favorites'
                    ? 'fill-[#FF4081] text-[#FF4081]'
                    : 'text-[#FF80AB]'
                }`}
              />
              <span>Favorites ({favoriteGalleryFiles.length})</span>
            </button>
            <button
              onClick={() => setActiveTab('friends')}
              className={`min-h-[44px] px-1 transition-colors whitespace-nowrap cursor-pointer border-b-2 flex items-center gap-1.5 ${
                activeTab === 'friends'
                  ? 'text-white border-[#C2185B]'
                  : 'text-[#D4A5B2] border-transparent hover:text-white'
              }`}
            >
              <span>Friend Circle ({allowedUsers.length})</span>
              {isAdmin && friendRequests.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-md bg-[#E91E63] text-[10px] font-mono font-bold text-white">
                  {friendRequests.length}
                </span>
              )}
            </button>
          </nav>

          {/* Right Slot: PWA Install + Quick Add/Request Friend + Desktop Upload + Sign Out */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {!isStandalonePwa && (deferredInstallPrompt || isIosDevice) && (
              <button
                type="button"
                onClick={async () => {
                  if (deferredInstallPrompt) {
                    await deferredInstallPrompt.prompt();
                    const { outcome } = await deferredInstallPrompt.userChoice;
                    if (outcome === 'accepted') {
                      setDeferredInstallPrompt(null);
                    }
                  } else if (isIosDevice) {
                    setShowIosInstallModal(true);
                  }
                }}
                title="Install MyFriendZone App for Offline Access"
                className="min-h-[40px] sm:min-h-[44px] px-2.5 sm:px-3 rounded-xl bg-[#2C0E12] hover:bg-[#8B1E41]/50 border border-[#C2185B]/50 text-xs font-medium text-[#FFD0E0] flex items-center gap-1.5 cursor-pointer active:scale-95 transition-all"
              >
                <Smartphone className="w-3.5 h-3.5 text-[#FF80AB]" />
                <span className="hidden md:inline">Install App</span>
              </button>
            )}

            <button
              onClick={() => setIsAddFriendModalOpen(true)}
              title={
                isAdmin
                  ? 'Add or Approve Friends'
                  : 'Invite a Friend (Admin Approved)'
              }
              className="relative min-h-[40px] sm:min-h-[44px] px-3 rounded-xl bg-[#3B1119] hover:bg-[#8B1E41]/60 border border-[#8B1E41]/60 text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer active:scale-95 transition-all"
            >
              <UserPlus className="w-4 h-4 text-[#FF80AB]" />
              <span className="hidden sm:inline">
                {isAdmin ? 'Add Friend' : 'Invite Friend'}
              </span>
              {isAdmin && friendRequests.length > 0 && (
                <span className="w-4 h-4 rounded-full bg-[#E91E63] text-[10px] font-mono font-bold text-white flex items-center justify-center">
                  {friendRequests.length}
                </span>
              )}
            </button>

            <button
              onClick={() => {
                setStagingError(null);
                setIsUploadModalOpen(true);
              }}
              className="hidden sm:flex min-h-[44px] px-4 text-xs font-semibold text-white bg-gradient-to-r from-[#8B1E41] to-[#C2185B] hover:from-[#A0234B] hover:to-[#D81B60] rounded-xl transition-all items-center gap-2 cursor-pointer shadow-md"
            >
              <Upload className="w-4 h-4" />
              <span>Drop Memory</span>
            </button>

            <button
              onClick={handleSignOut}
              title={
                isAdmin
                  ? `Sign out (${myDisplayName} · ${myEmail})`
                  : `Sign out (${myDisplayName})`
              }
              className="min-h-[40px] min-w-[40px] sm:min-h-[44px] sm:min-w-[44px] rounded-xl bg-[#3B1119]/80 hover:bg-[#8B1E41]/40 border border-[#8B1E41]/50 text-[#E2B8C6] hover:text-white flex items-center justify-center cursor-pointer active:scale-95 transition-all"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-3.5 sm:px-6 pt-3.5 sm:pt-6 space-y-4 sm:space-y-6">
        {/* Offline Connectivity & Cached Vault Viewing Banner */}
        <AnimatePresence>
          {(!isOnline || offlineOnlyFilter) && (
            <motion.div
              initial={{ opacity: 0, y: -12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -12 }}
              className="bg-gradient-to-r from-[#3B1119] via-[#4A1224] to-[#2C0E12] border border-[#FF80AB]/60 rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-[#1F080C] border border-[#FF80AB]/40 flex items-center justify-center shrink-0">
                  <WifiOff className="w-4 h-4 text-[#FF80AB]" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs sm:text-sm font-semibold text-white truncate">
                    {!isOnline
                      ? 'Offline Mode — Viewing Cached Vault Memories'
                      : 'Filtered to Offline-Ready Vault Memories'}
                  </p>
                  <p className="text-[11px] text-[#FFD0E0] truncate">
                    {cachedVaultItemsCount} previously loaded photo
                    {cachedVaultItemsCount === 1 ? '' : 's'} &amp; video
                    {cachedVaultItemsCount === 1 ? '' : 's'} ready for offline
                    playback on this device.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setOfflineOnlyFilter((prev) => !prev)}
                  className={`min-h-[38px] px-3.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                    offlineOnlyFilter
                      ? 'bg-white text-[#2C0E12]'
                      : 'bg-[#2C0E12] border border-[#FF80AB]/50 text-[#FFD0E0] hover:text-white'
                  }`}
                >
                  {offlineOnlyFilter
                    ? `Showing Cached (${cachedVaultItemsCount})`
                    : `Show Cached Only (${cachedVaultItemsCount})`}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        {/* Pending Admin Approval Alert Banner */}
        <AnimatePresence>
          {isAdmin && friendRequests.length > 0 && activeTab !== 'friends' && (
            <motion.div
              initial={{ opacity: 0, y: -12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -12 }}
              className="bg-gradient-to-r from-[#4A1224] to-[#6A1632] border border-[#FF80AB]/50 rounded-2xl p-3.5 flex items-center justify-between gap-3 shadow-lg"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-[#2C0E12] border border-[#FF80AB]/40 flex items-center justify-center shrink-0">
                  <Clock className="w-4 h-4 text-[#FF80AB]" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-white truncate">
                    {friendRequests.length} Friend Invite
                    {friendRequests.length > 1 ? 's' : ''} Waiting for Your Nod
                  </p>
                  <p className="text-[11px] text-[#FFD0E0] truncate">
                    Tap Review to welcome them into the circle.
                  </p>
                </div>
              </div>
              <button
                onClick={() => setActiveTab('friends')}
                className="min-h-[38px] px-3.5 rounded-xl bg-white text-[#2C0E12] text-xs font-semibold shrink-0 cursor-pointer active:scale-95 transition-transform"
              >
                Review ({friendRequests.length})
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Warm Friend Circle Highlights Strip (Animated entry) */}
        <motion.section
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: 'spring', damping: 24, stiffness: 300 }}
          className="bg-[#3B1119]/65 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl p-3.5 sm:p-5 shadow-lg"
        >
          {/* Mobile Compact View (<640px) */}
          <div className="sm:hidden flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#FF6090] shrink-0" />
                <span className="truncate">Our Shared Memory Box</span>
              </p>
              <p className="text-[11px] text-[#D4A5B2] mt-0.5 tabular-nums">
                {vaultMetrics.videoCount} Videos · {vaultMetrics.imageCount} Photos ·{' '}
                {favoriteGalleryFiles.length} Hearted
              </p>
            </div>
            <motion.button
              whileTap={{ scale: 0.94 }}
              onClick={() => setActiveTab('friends')}
              className="px-3 py-1.5 rounded-xl bg-[#2C0E12]/90 border border-[#8B1E41]/50 text-[11px] font-medium text-[#FFD0E0] shrink-0 cursor-pointer"
            >
              {allowedUsers.length} in Crew
            </motion.button>
          </div>

          {/* Tablet/Desktop 4-Column View (>=640px) */}
          <div className="hidden sm:grid sm:grid-cols-2 lg:grid-cols-4 gap-5 items-center">
            <div>
              <p className="text-xs text-[#D4A5B2] flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#FF6090]" />
                <span>Our Shared Lounge</span>
              </p>
              <p className="text-sm font-semibold text-white mt-0.5">
                Unfiltered Moments &amp; Drops
              </p>
            </div>

            <div className="sm:border-l sm:border-[#8B1E41]/35 sm:pl-5">
              <p className="text-xs text-[#D4A5B2]">Memories Shared</p>
              <p className="text-sm font-semibold text-white mt-0.5 tabular-nums">
                {vaultMetrics.totalFiles} Drops{' '}
                <span className="text-xs font-normal text-[#E2B8C6]">
                  · {vaultMetrics.videoCount} Videos · {vaultMetrics.imageCount} Photos ·{' '}
                  {vaultMetrics.docCount} Files
                </span>
              </p>
            </div>

            <div className="lg:border-l lg:border-[#8B1E41]/35 lg:pl-5">
              <p className="text-xs text-[#D4A5B2]">The Inner Circle</p>
              <p className="text-sm font-semibold text-white mt-0.5 tabular-nums">
                {allowedUsers.length} Friends
                {friendRequests.length > 0
                  ? ` · ${friendRequests.length} Awaiting Approval`
                  : ' · Invite-Only'}
              </p>
            </div>

            <div className="sm:border-l sm:border-[#8B1E41]/35 sm:pl-5 min-w-0">
              <p className="text-xs text-[#E2B8C6] flex items-center gap-1.5">
                {isAdmin ? (
                  <>
                    <ShieldCheck className="w-3.5 h-3.5 text-[#FF80AB] shrink-0" />
                    <span className="text-[#FF80AB] font-medium">
                      Circle Curator (Full Access)
                    </span>
                  </>
                ) : (
                  <span>Signed in as Crew</span>
                )}
              </p>
              <p className="text-sm font-semibold text-white truncate mt-0.5">
                {myDisplayName}
              </p>
              {isAdmin && (
                <p className="text-[11px] font-mono text-[#FFD0E0] truncate">
                  {myEmail}
                </p>
              )}
            </div>
          </div>
        </motion.section>

        {/* Gallery Views: Group Gallery, Shared With Me (or Admin All Personal), and Favorites */}
        {isGalleryView && (
          <motion.section
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ type: 'spring', damping: 26, stiffness: 300 }}
            className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-6 items-start"
          >
            {/* MOBILE UPLOADER FILTER: Horizontal Touch Avatar Scroller (Phone/Tablet <1024px) */}
            <div className="lg:hidden bg-[#3B1119]/60 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl p-3">
              <div className="flex items-center justify-between mb-2 px-1 gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#E2B8C6]">
                  Filter by Member
                </span>
                <div className="flex items-center gap-2">
                  {isAdmin &&
                    selectedUploaderEmail !== 'all' &&
                    selectedUploaderEmail !== ADMIN_EMAIL && (
                      <button
                        type="button"
                        onClick={() => {
                          const target = allowedUsers.find(
                            (u) => u.email === selectedUploaderEmail
                          );
                          if (target) setRemovingFriend(target);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-500/40 text-[11px] text-rose-200 font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Delete Friend</span>
                      </button>
                    )}
                  {selectedUploaderEmail !== 'all' && (
                    <button
                      onClick={() => setSelectedUploaderEmail('all')}
                      className="text-[11px] text-[#FF80AB] font-medium cursor-pointer"
                    >
                      Show All
                    </button>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
                <button
                  onClick={() => setSelectedUploaderEmail('all')}
                  className={`min-h-[44px] px-3.5 py-1.5 rounded-2xl text-xs font-semibold flex items-center gap-2 shrink-0 transition-all cursor-pointer ${
                    selectedUploaderEmail === 'all'
                      ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-white shadow-md'
                      : 'bg-[#2C0E12]/90 border border-[#8B1E41]/40 text-[#E2B8C6]'
                  }`}
                >
                  <Users className="w-3.5 h-3.5" />
                  <span>All ({activeGalleryBaseFiles.length})</span>
                </button>

                {uploaderDirectory.map((member) => {
                  const isSelected = selectedUploaderEmail === member.email;
                  return (
                    <button
                      key={member.email}
                      onClick={() =>
                        setSelectedUploaderEmail(isSelected ? 'all' : member.email)
                      }
                      className={`min-h-[44px] pl-2 pr-3.5 py-1.5 rounded-2xl text-xs flex items-center gap-2 shrink-0 transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-white font-semibold shadow-md'
                          : 'bg-[#2C0E12]/90 border border-[#8B1E41]/40 text-[#E2B8C6]'
                      }`}
                    >
                      <span className="w-7 h-7 rounded-xl bg-[#1F080C] border border-[#C2185B]/40 flex items-center justify-center text-[11px] font-bold text-[#FF80AB] shrink-0">
                        {member.name.charAt(0).toUpperCase()}
                      </span>
                      <span className="truncate max-w-[110px]">
                        {member.name.split(' ')[0]}
                      </span>
                      <span className="font-mono text-[10px] opacity-80 tabular-nums">
                        {member.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* DESKTOP UPLOADER FILTER: Left Sidebar Column (lg:col-span-3, >=1024px) */}
            <aside className="hidden lg:block lg:col-span-3 bg-[#3B1119]/60 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl p-4 space-y-3 sticky top-20">
              <div className="flex items-center justify-between px-2 pb-2 border-b border-[#8B1E41]/30">
                <div>
                  <h2 className="font-display text-sm font-semibold text-white">
                    Filter by Uploader
                  </h2>
                  <p className="text-[11px] text-[#D4A5B2]">
                    Tap a member to filter media
                  </p>
                </div>
                <Users className="w-4 h-4 text-[#FF6090] shrink-0" />
              </div>

              <div className="space-y-1 max-h-[440px] overflow-y-auto pr-1">
                <button
                  onClick={() => setSelectedUploaderEmail('all')}
                  className={`w-full min-h-[44px] px-3 py-2 rounded-xl text-left text-xs font-medium transition-all flex items-center justify-between gap-2 cursor-pointer ${
                    selectedUploaderEmail === 'all'
                      ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-white shadow-sm'
                      : 'text-[#E2B8C6] hover:bg-[#2C0E12]/60 hover:text-white'
                  }`}
                >
                  <span className="truncate">All Circle Members</span>
                  <span className="font-mono text-[11px] tabular-nums opacity-90">
                    {activeGalleryBaseFiles.length}
                  </span>
                </button>

                {uploaderDirectory.map((member) => {
                  const isSelected = selectedUploaderEmail === member.email;
                  const whitelistRecord = allowedUsers.find(
                    (u) => u.email === member.email
                  );
                  return (
                    <div
                      key={member.email}
                      className={`w-full min-h-[44px] px-2.5 py-1.5 rounded-xl text-left text-xs transition-all flex items-center justify-between gap-1.5 ${
                        isSelected
                          ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-white font-semibold shadow-sm'
                          : 'text-[#E2B8C6] hover:bg-[#2C0E12]/60 hover:text-white'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedUploaderEmail(
                            isSelected ? 'all' : member.email
                          )
                        }
                        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="w-7 h-7 rounded-lg bg-[#2C0E12] border border-[#8B1E41]/50 flex items-center justify-center text-[11px] font-bold text-[#FF80AB] shrink-0">
                          {member.name.charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate leading-tight">
                            {member.name}
                            {member.email === myEmail ? ' (You)' : ''}
                          </p>
                          {isAdmin && (
                            <p className="text-[10px] font-mono opacity-75 truncate">
                              {member.email}
                            </p>
                          )}
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="font-mono text-[11px] tabular-nums">
                          {member.count}
                        </span>
                        {isAdmin &&
                          member.email !== ADMIN_EMAIL &&
                          whitelistRecord && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setRemovingFriend(whitelistRecord);
                              }}
                              title={`Delete ${member.name} from Friend Circle`}
                              className="p-1.5 rounded-lg text-rose-300 hover:text-white hover:bg-rose-600/70 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </aside>

            {/* Right Column (9 cols on lg): Gallery Mode Switcher + Search + Type Filters + Media Cards */}
            <div className="lg:col-span-9 space-y-4 sm:space-y-5">
              {/* Mobile-First Gallery Header, Mode Switcher & Search Bar */}
              <div className="bg-[#3B1119]/60 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl p-3.5 sm:p-5 space-y-3">
                {/* Gallery View Switcher (Group · Shared · Favorites) — Hidden on mobile since bottom nav bar is visible */}
                <div className="hidden md:flex items-center gap-1.5 p-1 bg-[#2C0E12]/90 border border-[#8B1E41]/40 rounded-xl">
                  <button
                    onClick={() => setActiveTab('group')}
                    className={`flex-1 relative min-h-[40px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap z-10 ${
                      activeTab === 'group'
                        ? 'text-white'
                        : 'text-[#D4A5B2] hover:text-white'
                    }`}
                  >
                    {activeTab === 'group' && (
                      <motion.span
                        layoutId="galleryModeHighlight"
                        transition={{ type: 'spring', stiffness: 400, damping: 30 }}
                        className="absolute inset-0 rounded-lg bg-gradient-to-r from-[#8B1E41] to-[#C2185B] shadow-sm -z-10"
                      />
                    )}
                    <Film className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">Group ({groupFiles.length})</span>
                  </button>
                  <button
                    onClick={() => setActiveTab('personal')}
                    className={`flex-1 relative min-h-[40px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap z-10 ${
                      activeTab === 'personal'
                        ? 'text-white'
                        : 'text-[#D4A5B2] hover:text-white'
                    }`}
                  >
                    {activeTab === 'personal' && (
                      <motion.span
                        layoutId="galleryModeHighlight"
                        transition={{ type: 'spring', stiffness: 400, damping: 30 }}
                        className="absolute inset-0 rounded-lg bg-gradient-to-r from-[#8B1E41] to-[#C2185B] shadow-sm -z-10"
                      />
                    )}
                    <Lock className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {isAdmin
                        ? `All Shared (${personalGalleryFiles.length})`
                        : `Shared (${personalGalleryFiles.length})`}
                    </span>
                  </button>
                  <button
                    onClick={() => setActiveTab('favorites')}
                    className={`flex-1 relative min-h-[40px] px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap z-10 ${
                      activeTab === 'favorites'
                        ? 'text-white'
                        : 'text-[#D4A5B2] hover:text-white'
                    }`}
                  >
                    {activeTab === 'favorites' && (
                      <motion.span
                        layoutId="galleryModeHighlight"
                        transition={{ type: 'spring', stiffness: 400, damping: 30 }}
                        className="absolute inset-0 rounded-lg bg-gradient-to-r from-[#8B1E41] to-[#C2185B] shadow-sm -z-10"
                      />
                    )}
                    <Heart
                      className={`w-3.5 h-3.5 shrink-0 ${
                        activeTab === 'favorites'
                          ? 'fill-white text-white'
                          : 'text-[#FF80AB]'
                      }`}
                    />
                    <span className="truncate">
                      Favorites ({favoriteGalleryFiles.length})
                    </span>
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <div>
                    <h1 className="font-display text-lg sm:text-xl font-bold text-white tracking-tight flex items-center gap-2">
                      {activeTab === 'group'
                        ? 'Group Gallery'
                        : activeTab === 'personal'
                        ? isAdmin
                          ? 'All Personal Shared Media (Admin Safety Oversight)'
                          : 'Shared With Me'
                        : 'My Favorites'}
                    </h1>
                    <p className="text-[11px] sm:text-xs text-[#D4A5B2]">
                      {selectedUploaderEmail === 'all'
                        ? activeTab === 'group'
                          ? 'Shared circle media visible to all approved members'
                          : activeTab === 'personal'
                          ? isAdmin
                            ? 'Admin safety view: inspecting all personal shared files across all members'
                            : 'Mutual personal files shared directly with you or uploaded by you'
                          : 'Media cards you hearted and saved to your Favorites'
                        : isAdmin
                        ? `Filtered by: ${getAddedNameByEmail(
                            selectedUploaderEmail
                          )} (${selectedUploaderEmail})`
                        : `Filtered by: ${getAddedNameByEmail(
                            selectedUploaderEmail
                          )}`}
                    </p>
                  </div>
                  <span className="text-xs font-mono text-[#FF80AB] tabular-nums shrink-0">
                    {displayedGalleryFiles.length} item
                    {displayedGalleryFiles.length === 1 ? '' : 's'}
                  </span>
                </div>

                {/* Search Input + 44px Touch Category Filter Buttons */}
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-[#D4A5B2] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search videos, photos, docs, or friends..."
                      className="w-full min-h-[44px] pl-10 pr-9 py-2 rounded-xl bg-[#2C0E12]/90 border border-[#8B1E41]/50 text-xs sm:text-sm text-white placeholder-[#A67584] focus:outline-none focus:border-[#C2185B]"
                    />
                    {searchQuery && (
                      <button
                        onClick={() => setSearchQuery('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-[#D4A5B2] hover:text-white cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>

                  {/* Category Filter Tabs with Sliding Pill */}
                  <div className="grid grid-cols-4 sm:flex items-center gap-1 p-1 bg-[#2C0E12]/90 border border-[#8B1E41]/40 rounded-xl">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'video', label: 'Videos' },
                        { id: 'image', label: 'Photos' },
                        { id: 'document', label: 'Docs' },
                      ] as { id: MediaTypeFilter; label: string }[]
                    ).map((typeOpt) => (
                      <button
                        key={typeOpt.id}
                        onClick={() => setMediaTypeFilter(typeOpt.id)}
                        className={`relative min-h-[38px] sm:min-h-[36px] px-2.5 sm:px-3 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap text-center z-10 ${
                          mediaTypeFilter === typeOpt.id
                            ? 'text-white font-semibold'
                            : 'text-[#D4A5B2] hover:text-white'
                        }`}
                      >
                        {mediaTypeFilter === typeOpt.id && (
                          <motion.span
                            layoutId="categoryFilterHighlight"
                            transition={{
                              type: 'spring',
                              stiffness: 400,
                              damping: 30,
                            }}
                            className="absolute inset-0 rounded-lg bg-gradient-to-r from-[#8B1E41] to-[#C2185B] shadow-sm -z-10"
                          />
                        )}
                        {typeOpt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Animated Instagram-Style 3-Column Profile Media Grid */}
              {dataLoading ? (
                <div className="grid grid-cols-3 gap-1 sm:gap-2.5">
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
                    <div
                      key={n}
                      className="aspect-square rounded-lg sm:rounded-2xl bg-[#3B1119]/45 border border-[#8B1E41]/30 animate-pulse"
                    />
                  ))}
                </div>
              ) : displayedGalleryFiles.length === 0 ? (
                <motion.div
                  key={`empty-${activeTab}-${mediaTypeFilter}-${selectedUploaderEmail}`}
                  initial={{ opacity: 0, y: 16, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{ type: 'spring', damping: 24, stiffness: 300 }}
                  className="bg-[#3B1119]/50 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl p-8 sm:p-12 text-center"
                >
                  <motion.div
                    initial={{ scale: 0.8, rotate: -8 }}
                    animate={{ scale: 1, rotate: 0 }}
                    transition={{ type: 'spring', damping: 16, stiffness: 260 }}
                    className="w-12 h-12 rounded-2xl bg-[#8B1E41]/30 border border-[#C2185B]/40 flex items-center justify-center mx-auto mb-3.5"
                  >
                    {activeTab === 'favorites' ? (
                      <Heart className="w-6 h-6 text-[#FF80AB]" />
                    ) : (
                      <Film className="w-6 h-6 text-[#FF80AB]" />
                    )}
                  </motion.div>
                  <h2 className="font-display text-base sm:text-lg font-semibold text-white mb-1">
                    {activeTab === 'favorites'
                      ? 'No favorites saved yet'
                      : 'Nothing dropped here yet'}
                  </h2>
                  <p className="text-xs text-[#D4A5B2] max-w-sm mx-auto leading-relaxed mb-5">
                    {selectedUploaderEmail !== 'all' ||
                    searchQuery ||
                    mediaTypeFilter !== 'all'
                      ? 'Tap Reset Filters below to see everything in this lounge.'
                      : activeTab === 'favorites'
                      ? 'Tap the heart icon on any video, photo, or file in the gallery to keep your favorite moments right here.'
                      : 'Be the first to drop a trip video, candid photo, or memory for the crew.'}
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-3">
                    {(selectedUploaderEmail !== 'all' ||
                      searchQuery ||
                      mediaTypeFilter !== 'all') && (
                      <button
                        onClick={() => {
                          setSelectedUploaderEmail('all');
                          setSearchQuery('');
                          setMediaTypeFilter('all');
                        }}
                        className="min-h-[44px] px-4 rounded-xl border border-[#8B1E41]/50 text-xs font-medium text-[#E2B8C6] hover:text-white cursor-pointer"
                      >
                        Reset Filters
                      </button>
                    )}
                    {activeTab === 'favorites' ? (
                      <motion.button
                        whileTap={{ scale: 0.96 }}
                        onClick={() => setActiveTab('group')}
                        className="min-h-[44px] px-5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-xs font-semibold text-white inline-flex items-center gap-2 cursor-pointer shadow-md"
                      >
                        <Film className="w-4 h-4" />
                        <span>Explore Group Gallery</span>
                      </motion.button>
                    ) : (
                      <motion.button
                        whileTap={{ scale: 0.96 }}
                        onClick={() => {
                          setUploadVisibility(
                            activeTab === 'personal' ? 'personal' : 'group'
                          );
                          setIsUploadModalOpen(true);
                        }}
                        className="min-h-[44px] px-5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-xs font-semibold text-white inline-flex items-center gap-2 cursor-pointer shadow-md"
                      >
                        <Upload className="w-4 h-4" />
                        <span>Drop a Memory</span>
                      </motion.button>
                    )}
                  </div>
                </motion.div>
              ) : (
                <motion.div
                  layout
                  key={`grid-${activeTab}-${mediaTypeFilter}-${selectedUploaderEmail}`}
                  className="grid grid-cols-3 gap-1 sm:gap-2.5"
                >
                  <AnimatePresence mode="popLayout">
                    {displayedGalleryFiles.map((file, idx) => {
                      const category = getMediaCategory(
                        file.mime_type,
                        file.title
                      );
                      const canManageFile =
                        file.uploader_email.toLowerCase() === myEmail ||
                        myEmail === ADMIN_EMAIL;

                      const isFavorited = Boolean(favoritesByFileId[file.id]);
                      const isFavoriteBusy = Boolean(
                        togglingFavoriteIds[file.id]
                      );

                      const targetFileId = file.file_id || file.drive_file_id;
                      const isCachedOffline = isFileCachedOffline(targetFileId);
                      const retryNum = thumbRetryCounts[targetFileId] || 0;
                      const hasThumbFailed = Boolean(thumbFailedIds[targetFileId]);
                      const hasVideoThumbImgFailed = Boolean(
                        videoThumbImgFailedIds[targetFileId]
                      );
                      const thumbStreamUrl = buildAuthorizedMediaUrl(file, {
                        thumb: true,
                        retry: retryNum,
                      });
                      const fullStreamUrl = buildAuthorizedMediaUrl(file, {
                        retry: retryNum,
                      });
                      // For images: use fast ?thumb=1 on first try, fall back to fullStreamUrl on retry
                      const activeImageSrc =
                        retryNum >= 1 ? fullStreamUrl : thumbStreamUrl;
                      const videoThumb =
                        videoThumbnails[targetFileId] ||
                        videoThumbnails[file.drive_file_id];
                      const uploaderAddedName = getAddedNameByEmail(
                        file.uploader_email,
                        file.uploader_name
                      );

                      const handleThumbError = () => {
                        if (retryNum < 2) {
                          const nextRetry = retryNum + 1;
                          window.setTimeout(() => {
                            setThumbRetryCounts((prev) => ({
                              ...prev,
                              [targetFileId]: nextRetry,
                            }));
                          }, nextRetry * 1000);
                        } else {
                          setThumbFailedIds((prev) => ({
                            ...prev,
                            [targetFileId]: true,
                          }));
                        }
                      };

                      return (
                        <motion.article
                          layout
                          key={`${activeTab}-${file.id}`}
                          initial={{ opacity: 0, scale: 0.92 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={{
                            opacity: 0,
                            scale: 0.88,
                            transition: { duration: 0.16 },
                          }}
                          transition={{
                            type: 'spring',
                            stiffness: 360,
                            damping: 28,
                            delay: Math.min(idx * 0.03, 0.2),
                          }}
                          onClick={() => setPreviewFile(file)}
                          className="relative aspect-square bg-[#1F080C] border border-[#8B1E41]/35 hover:border-[#FF80AB]/80 rounded-lg sm:rounded-2xl overflow-hidden cursor-pointer group select-none shadow-md"
                        >
                          {/* 1:1 Square Thumbnail Surface (Photo / Video Frame / Document) */}
                          {category === 'image' ? (
                            activeImageSrc && !hasThumbFailed ? (
                              <img
                                src={activeImageSrc}
                                alt={file.title}
                                loading="lazy"
                                referrerPolicy="no-referrer"
                                onLoad={() => {
                                  if (thumbFailedIds[targetFileId]) {
                                    setThumbFailedIds((prev) => {
                                      const next = { ...prev };
                                      delete next[targetFileId];
                                      return next;
                                    });
                                  }
                                }}
                                onError={handleThumbError}
                                className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                              />
                            ) : (
                              <div className="w-full h-full bg-gradient-to-br from-[#2C0E12] via-[#3B1119] to-[#1A0508] flex flex-col items-center justify-center p-2.5 text-center">
                                <div className="w-9 h-9 sm:w-11 sm:h-11 rounded-2xl bg-[#8B1E41]/30 border border-[#C2185B]/45 flex items-center justify-center mb-1.5">
                                  {!activeImageSrc ? (
                                    <Loader2 className="w-4 h-4 text-[#FF80AB] animate-spin" />
                                  ) : (
                                    <ImageIcon className="w-4 h-4 sm:w-5 sm:h-5 text-[#FF80AB]" />
                                  )}
                                </div>
                                <p className="text-[10px] sm:text-xs font-medium text-[#F8E2E8] line-clamp-2 leading-tight">
                                  {file.title}
                                </p>
                                {hasThumbFailed && (
                                  <span className="text-[9px] text-[#D4A5B2] mt-0.5">
                                    {driveStatus.driveConfigured
                                      ? 'Tap to open'
                                      : 'Configure storage secrets'}
                                  </span>
                                )}
                              </div>
                            )
                          ) : category === 'video' ? (
                            <>
                              {videoThumb ? (
                                <img
                                  src={videoThumb}
                                  alt={file.title}
                                  className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105 pointer-events-none"
                                />
                              ) : thumbStreamUrl && !hasVideoThumbImgFailed ? (
                                <img
                                  src={thumbStreamUrl}
                                  alt={file.title}
                                  loading="lazy"
                                  referrerPolicy="no-referrer"
                                  onError={() => {
                                    setVideoThumbImgFailedIds((prev) => ({
                                      ...prev,
                                      [targetFileId]: true,
                                    }));
                                  }}
                                  className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105 pointer-events-none"
                                />
                              ) : fullStreamUrl && !hasThumbFailed ? (
                                <video
                                  src={`${fullStreamUrl}#t=0.15`}
                                  preload="metadata"
                                  muted
                                  playsInline
                                  onLoadedData={(e) => {
                                    try {
                                      const vid = e.currentTarget;
                                      if (vid.videoWidth > 0 && vid.videoHeight > 0) {
                                        const canvas = document.createElement('canvas');
                                        const scale = Math.min(1, 480 / vid.videoWidth);
                                        canvas.width = Math.max(1, Math.round(vid.videoWidth * scale));
                                        canvas.height = Math.max(1, Math.round(vid.videoHeight * scale));
                                        const ctx = canvas.getContext('2d');
                                        if (ctx) {
                                          ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
                                          const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
                                          if (dataUrl.startsWith('data:image/jpeg')) {
                                            setVideoThumbnails((prev) =>
                                              prev[targetFileId]
                                                ? prev
                                                : { ...prev, [targetFileId]: dataUrl }
                                            );
                                          }
                                        }
                                      }
                                    } catch {}
                                  }}
                                  onError={() => {
                                    setThumbFailedIds((prev) => ({
                                      ...prev,
                                      [targetFileId]: true,
                                    }));
                                  }}
                                  className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105 pointer-events-none"
                                />
                              ) : (
                                <div className="w-full h-full bg-gradient-to-br from-[#2C0E12] via-[#3B1119] to-[#1A0508] flex flex-col items-center justify-center p-2.5 text-center">
                                  <p className="text-[10px] sm:text-xs font-medium text-[#F8E2E8] line-clamp-2 leading-tight mt-10">
                                    {file.title}
                                  </p>
                                </div>
                              )}
                              {/* Center Frosted Play Badge on Video Thumbnail */}
                              <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
                                <div className="w-9 h-9 sm:w-12 sm:h-12 rounded-full bg-black/45 backdrop-blur-sm border border-white/30 flex items-center justify-center shadow-lg group-hover:scale-110 transition-transform">
                                  <Play className="w-4 h-4 sm:w-5 sm:h-5 text-white fill-white ml-0.5" />
                                </div>
                              </div>
                            </>
                          ) : (
                            <div className="w-full h-full bg-gradient-to-br from-[#2C0E12] via-[#3B1119] to-[#1A0508] flex flex-col items-center justify-center p-2 sm:p-4 text-center">
                              <div className="w-9 h-9 sm:w-12 sm:h-12 rounded-2xl bg-[#8B1E41]/30 border border-[#C2185B]/45 flex items-center justify-center mb-1.5">
                                <FileArchive className="w-4 h-4 sm:w-6 sm:h-6 text-[#FF80AB]" />
                              </div>
                              <p className="text-[10px] sm:text-xs font-semibold text-white line-clamp-2 leading-tight">
                                {file.title}
                              </p>
                              <span className="text-[9px] sm:text-[10px] font-mono text-[#D4A5B2] mt-0.5">
                                {formatBytes(file.size_bytes)}
                              </span>
                            </div>
                          )}

                          {/* Top-Left Status Badges (Personal Lock + Offline Ready) */}
                          <div className="absolute top-1.5 left-1.5 sm:top-2.5 sm:left-2.5 z-20 flex items-center gap-1">
                            {file.visibility === 'personal' && (
                              <span
                                title="Personal shared media"
                                className="w-6 h-6 sm:w-auto sm:h-auto sm:px-2 sm:py-0.5 rounded-md sm:rounded-lg bg-black/65 backdrop-blur-md border border-[#FF80AB]/40 text-[9px] font-mono text-[#FF80AB] flex items-center justify-center gap-1"
                              >
                                <Lock className="w-3 h-3 shrink-0" />
                                <span className="hidden sm:inline">PERSONAL</span>
                              </span>
                            )}
                            {isCachedOffline && (
                              <span
                                title="Cached on this device for offline viewing"
                                className="w-6 h-6 sm:w-auto sm:h-auto sm:px-1.5 sm:py-0.5 rounded-md sm:rounded-lg bg-black/65 backdrop-blur-md border border-emerald-500/45 text-[9px] font-mono text-emerald-300 flex items-center justify-center gap-1"
                              >
                                <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                                <span className="hidden sm:inline">OFFLINE</span>
                              </span>
                            )}
                          </div>

                          {/* Top-Right Instagram-Style Media Type Indicator OR Favorite Heart */}
                          <div className="absolute top-1.5 right-1.5 sm:top-2.5 sm:right-2.5 z-20 flex items-center gap-1">
                            {category === 'video' && (
                              <span
                                title="Video"
                                className="w-6 h-6 sm:w-7 sm:h-7 rounded-lg bg-black/55 backdrop-blur-md flex items-center justify-center text-white pointer-events-none"
                              >
                                <Film className="w-3.5 h-3.5 text-[#FF80AB]" />
                              </span>
                            )}
                            <motion.button
                              whileTap={{ scale: 0.82 }}
                              type="button"
                              onClick={(e) => handleToggleFavorite(file, e)}
                              disabled={isFavoriteBusy}
                              aria-label={
                                isFavorited
                                  ? 'Remove from Favorites'
                                  : 'Save to Favorites'
                              }
                              title={
                                isFavorited
                                  ? 'Remove from Favorites'
                                  : 'Save to Favorites'
                              }
                              className={`w-7 h-7 sm:w-8 sm:h-8 rounded-lg backdrop-blur-md border flex items-center justify-center transition-colors cursor-pointer shadow-sm ${
                                isFavorited
                                  ? 'bg-[#C2185B]/90 border-[#FF80AB] text-white'
                                  : 'bg-black/55 border-white/20 text-white/90 hover:border-[#FF80AB]'
                              }`}
                            >
                              <Heart
                                className={`w-3.5 h-3.5 ${
                                  isFavorited
                                    ? 'fill-white text-white'
                                    : 'text-white'
                                }`}
                              />
                            </motion.button>
                          </div>

                          {/* Bottom Instagram-Style Overlay Strip (Title, Uploader & Desktop Quick Manage) */}
                          <div className="absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/45 to-transparent pt-6 pb-1.5 px-2 sm:pb-2.5 sm:px-3 flex items-end justify-between gap-1.5">
                            <div className="min-w-0 flex-1">
                              <p className="text-[10px] sm:text-xs font-semibold text-white truncate leading-tight">
                                {file.title}
                              </p>
                              <p className="text-[9px] sm:text-[11px] text-[#FFD0E0]/90 truncate leading-tight">
                                {uploaderAddedName}
                                <span className="hidden sm:inline">
                                  {' '}
                                  · {formatBytes(file.size_bytes)}
                                </span>
                              </p>
                            </div>

                            {canManageFile && (
                              <div
                                onClick={(e) => e.stopPropagation()}
                                className="hidden sm:flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                              >
                                <button
                                  type="button"
                                  onClick={() => openEditModal(file)}
                                  title="Edit sharing permissions"
                                  className="w-7 h-7 rounded-lg bg-black/65 hover:bg-[#8B1E41] text-white flex items-center justify-center cursor-pointer"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeletingFile(file)}
                                  title="Delete memory"
                                  className="w-7 h-7 rounded-lg bg-black/65 hover:bg-rose-600 text-rose-200 hover:text-white flex items-center justify-center cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            )}
                          </div>
                        </motion.article>
                      );
                    })}
                  </AnimatePresence>
                </motion.div>
              )}
            </div>
          </motion.section>
        )}

        {/* View 4: Friend Circle Whitelist & Pending Admin Approvals */}
        {activeTab === 'friends' && (
          <motion.section
            key="friends-tab-section"
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ type: 'spring', damping: 26, stiffness: 300 }}
            className="space-y-5 sm:space-y-6"
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <h1 className="font-display text-xl sm:text-2xl font-bold text-white tracking-tight">
                  Friend Circle ({allowedUsers.length})
                </h1>
                <p className="text-xs text-[#D4A5B2] mt-0.5">
                  {isAdmin
                    ? 'Admin Control: Approve new member requests or remove existing members.'
                    : 'Members can request new friends; Admin approves them into the vault.'}
                </p>
              </div>
              <button
                onClick={() => setIsAddFriendModalOpen(true)}
                className="min-h-[44px] px-4 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-xs font-semibold text-white inline-flex items-center gap-2 cursor-pointer shrink-0 shadow-md"
              >
                <UserPlus className="w-4 h-4" />
                <span>{isAdmin ? 'Add Friend' : 'Request Friend'}</span>
              </button>
            </div>

            {/* Pending Friend Requests Section (Admin Approve/Reject OR Member Status View) */}
            {friendRequests.length > 0 && (
              <div className="bg-[#3B1119]/75 backdrop-blur-xl border border-[#FF80AB]/50 rounded-2xl p-4 sm:p-5 space-y-3 shadow-lg">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Clock className="w-4 h-4 text-[#FF80AB]" />
                    <h2 className="font-display text-sm sm:text-base font-bold text-white">
                      Pending Admin Approvals ({friendRequests.length})
                    </h2>
                  </div>
                  <span className="text-[11px] font-mono text-[#FFD0E0]">
                    {isAdmin ? 'ACTION REQUIRED' : 'AWAITING ADMIN'}
                  </span>
                </div>

                <div className="divide-y divide-[#8B1E41]/30">
                  {friendRequests.map((reqItem) => {
                    const busy = Boolean(processingRequestIds[reqItem.id]);
                    const canCancel =
                      isAdmin || reqItem.requested_by === myEmail;
                    return (
                      <div
                        key={reqItem.id}
                        className="py-3 first:pt-1 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-white truncate">
                            {reqItem.name}{' '}
                            {isAdmin && (
                              <span className="text-xs font-mono text-[#FFD0E0]">
                                ({reqItem.email})
                              </span>
                            )}
                          </p>
                          <p className="text-xs text-[#D4A5B2] mt-0.5">
                            {reqItem.requested_by === reqItem.email ? (
                              <span className="font-medium text-[#FF80AB]">
                                Requested directly at login
                              </span>
                            ) : (
                              <>
                                Requested by{' '}
                                <span className="font-medium text-white">
                                  {isAdmin
                                    ? `${getAddedNameByEmail(
                                        reqItem.requested_by
                                      )} (${reqItem.requested_by})`
                                    : getAddedNameByEmail(reqItem.requested_by)}
                                </span>
                              </>
                            )}{' '}
                            · {formatShortDate(reqItem.created_at)}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {isAdmin ? (
                            <>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  handleAdminApproveRequest(reqItem)
                                }
                                className="min-h-[40px] px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer shadow-sm"
                              >
                                {busy ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Check className="w-3.5 h-3.5" />
                                )}
                                <span>Approve</span>
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  handleRejectOrCancelRequest(reqItem)
                                }
                                className="min-h-[40px] px-3 rounded-xl bg-rose-500/20 hover:bg-rose-600 border border-rose-500/40 text-xs font-semibold text-rose-200 hover:text-white flex items-center gap-1 cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                                <span>Decline</span>
                              </button>
                            </>
                          ) : (
                            <div className="flex items-center gap-2">
                              <span className="px-2.5 py-1 rounded-lg bg-[#2C0E12] border border-[#8B1E41]/50 text-[11px] text-[#FFD0E0]">
                                Pending Admin Approval
                              </span>
                              {canCancel && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    handleRejectOrCancelRequest(reqItem)
                                  }
                                  className="min-h-[36px] px-2.5 rounded-lg text-xs text-rose-300 hover:text-white hover:bg-rose-600/40 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Mobile Interactive Tap List Rows (<768px) */}
            <div className="md:hidden bg-[#3B1119]/65 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl divide-y divide-[#8B1E41]/25 overflow-hidden shadow-lg">
              {allowedUsers.map((member) => (
                <div
                  key={member.email}
                  className="p-3.5 flex items-center justify-between gap-3 min-h-[64px]"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-2xl bg-[#2C0E12] border border-[#C2185B]/40 flex items-center justify-center text-sm font-bold text-[#FF80AB] shrink-0">
                      {member.name.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate">
                        {member.name}
                        {member.email === ADMIN_EMAIL ? ' · Admin' : ''}
                        {member.email === myEmail ? ' (You)' : ''}
                      </p>
                      {isAdmin ? (
                        <p className="text-xs font-mono text-[#D4A5B2] truncate">
                          {member.email}
                        </p>
                      ) : (
                        <p className="text-xs text-[#D4A5B2] truncate">
                          Added by{' '}
                          {member.added_by
                            ? getAddedNameByEmail(member.added_by)
                            : 'Admin'}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => {
                        setSelectedUploaderEmail(member.email);
                        setActiveTab('group');
                      }}
                      className="min-h-[40px] px-3 rounded-xl bg-[#2C0E12] border border-[#8B1E41]/50 text-xs font-medium text-[#FFD0E0] active:bg-[#8B1E41] cursor-pointer"
                    >
                      Files
                    </button>
                    {isAdmin && member.email !== ADMIN_EMAIL && (
                      <button
                        onClick={() => setRemovingFriend(member)}
                        className="min-h-[40px] px-3 rounded-xl bg-rose-500/20 border border-rose-500/40 text-xs font-semibold text-rose-200 active:bg-rose-600 hover:text-white flex items-center gap-1.5 cursor-pointer"
                        title="Delete friend from Circle (Admin)"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete</span>
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Table (>=768px) */}
            <div className="hidden md:block bg-[#3B1119]/60 backdrop-blur-xl border border-[#8B1E41]/40 rounded-2xl overflow-hidden shadow-lg">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#8B1E41]/30 text-[11px] font-mono text-[#E2B8C6]">
                      <th className="py-3.5 px-6">Member Name</th>
                      {isAdmin && (
                        <th className="py-3.5 px-6">Whitelisted Gmail (Admin Only)</th>
                      )}
                      <th className="py-3.5 px-6">Added By</th>
                      <th className="py-3.5 px-6 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#8B1E41]/25 text-xs">
                    {allowedUsers.map((member) => (
                      <tr
                        key={member.email}
                        className="hover:bg-[#2C0E12]/50 transition-colors"
                      >
                        <td className="py-3.5 px-6 font-medium text-white">
                          {member.name}
                          {member.email === ADMIN_EMAIL ? ' · Admin' : ''}
                          {member.email === myEmail ? ' (You)' : ''}
                        </td>
                        {isAdmin && (
                          <td className="py-3.5 px-6 font-mono text-[#FFD0E0]">
                            {member.email}
                          </td>
                        )}
                        <td className="py-3.5 px-6 text-[#D4A5B2]">
                          {member.added_by
                            ? isAdmin
                              ? `${getAddedNameByEmail(member.added_by)} (${
                                  member.added_by
                                })`
                              : getAddedNameByEmail(member.added_by)
                            : 'Admin'}
                        </td>
                        <td className="py-3.5 px-6 text-right">
                          <div className="inline-flex items-center gap-2">
                            <button
                              onClick={() => {
                                setSelectedUploaderEmail(member.email);
                                setActiveTab('group');
                              }}
                              className="min-h-[36px] px-3 rounded-lg bg-[#2C0E12] hover:bg-[#8B1E41] text-xs text-[#E2B8C6] hover:text-white transition-colors cursor-pointer"
                            >
                              View Uploads
                            </button>
                            {isAdmin && member.email !== ADMIN_EMAIL && (
                              <button
                                onClick={() => setRemovingFriend(member)}
                                className="min-h-[36px] px-3 rounded-lg bg-rose-500/20 hover:bg-rose-600 border border-rose-500/40 text-xs font-semibold text-rose-200 hover:text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                                title="Delete from whitelist (Admin)"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </motion.section>
        )}

        {/* Signature Footer Line After Logging In */}
        <motion.footer
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15, duration: 0.4 }}
          className="pt-6 pb-4 text-center"
        >
          <p className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-2xl bg-[#3B1119]/55 border border-[#8B1E41]/40 text-xs font-medium text-[#E2B8C6] shadow-sm">
            <span>Made with</span>
            <motion.span
              animate={{ scale: [1, 1.24, 1] }}
              transition={{ repeat: Infinity, duration: 1.5, ease: 'easeInOut' }}
              className="inline-flex items-center"
            >
              <Heart className="w-3.5 h-3.5 text-[#FF4081] fill-[#FF4081]" />
            </motion.span>
            <span>love by</span>
            <span className="font-display font-bold text-white tracking-wide">
              Azad
            </span>
          </p>
        </motion.footer>
      </main>

      {/* FLOATING NON-BLOCKING BACKGROUND UPLOAD DRAWER (Animated with Framer Motion) */}
      <AnimatePresence>
        {uploadQueue.length > 0 && (
          <motion.aside
            initial={{ opacity: 0, y: 50, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 40, scale: 0.94 }}
            transition={{ type: 'spring', damping: 26, stiffness: 320 }}
            className="fixed bottom-20 left-3 right-3 sm:left-auto sm:right-5 sm:bottom-5 z-40 sm:w-96 bg-[#2C0E12]/95 backdrop-blur-2xl border border-[#C2185B]/60 rounded-2xl shadow-[0_20px_60px_rgba(0,0,0,0.8)] overflow-hidden"
          >
            <div className="px-4 py-2.5 bg-gradient-to-r from-[#3B1119] to-[#591527] border-b border-[#8B1E41]/50 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {activeUploadsCount > 0 ? (
                  <Loader2 className="w-4 h-4 text-[#FF80AB] animate-spin shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                )}
                <span className="font-display text-xs font-semibold text-white truncate">
                  {activeUploadsCount > 0
                    ? `Dropping ${activeUploadsCount} item${
                        activeUploadsCount > 1 ? 's' : ''
                      } into the lounge...`
                    : `All drops finished (${uploadQueue.length})`}
                </span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {activeUploadsCount === 0 && (
                  <button
                    onClick={handleClearFinishedUploads}
                    className="min-h-[36px] px-2 text-[11px] text-[#E2B8C6] hover:text-white cursor-pointer"
                  >
                    Clear
                  </button>
                )}
                <button
                  onClick={() => setIsDrawerMinimized((prev) => !prev)}
                  className="min-w-[36px] min-h-[36px] rounded-lg text-[#E2B8C6] hover:text-white flex items-center justify-center cursor-pointer"
                  title={isDrawerMinimized ? 'Expand upload drawer' : 'Minimize'}
                >
                  {isDrawerMinimized ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            <AnimatePresence initial={false}>
              {!isDrawerMinimized && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.22, ease: 'easeInOut' }}
                  className="overflow-hidden"
                >
                  <div className="p-3 space-y-2.5 max-h-48 sm:max-h-64 overflow-y-auto divide-y divide-[#8B1E41]/25">
                    {uploadQueue.map((item) => (
                      <motion.div
                        layout
                        key={item.id}
                        initial={{ opacity: 0, x: -10 }}
                        animate={{ opacity: 1, x: 0 }}
                        className="pt-2 first:pt-0 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-white truncate">
                            {item.title}
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-[11px] text-[#FF80AB] tabular-nums">
                              {item.status === 'completed'
                                ? 'Done'
                                : item.status === 'cancelled'
                                ? 'Cancelled'
                                : item.status === 'error'
                                ? 'Failed'
                                : `${item.progress}%`}
                            </span>
                            {(item.status === 'queued' ||
                              item.status === 'initializing' ||
                              item.status === 'uploading') && (
                              <button
                                onClick={() => handleCancelQueueItem(item.id)}
                                className="min-w-[28px] min-h-[28px] flex items-center justify-center text-[#D4A5B2] hover:text-rose-300 cursor-pointer"
                                title="Cancel upload"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="w-full h-1.5 bg-[#1A0609] rounded-full overflow-hidden">
                          <motion.div
                            initial={{ width: 0 }}
                            animate={{ width: `${item.progress}%` }}
                            transition={{ ease: 'easeOut', duration: 0.2 }}
                            className={`h-full ${
                              item.status === 'error'
                                ? 'bg-rose-500'
                                : item.status === 'completed'
                                ? 'bg-emerald-500'
                                : 'bg-gradient-to-r from-[#8B1E41] to-[#E91E63]'
                            }`}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[10px] font-mono text-[#D4A5B2] tabular-nums">
                          <span>
                            {formatBytes(item.uploadedBytes)} /{' '}
                            {formatBytes(item.file.size)}
                          </span>
                          <span>
                            {item.visibility === 'group' ? 'Group' : 'Personal'}
                          </span>
                        </div>
                        {item.errorMessage && (
                          <p className="text-[11px] text-rose-300">
                            {item.errorMessage}
                          </p>
                        )}
                      </motion.div>
                    ))}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.aside>
        )}
      </AnimatePresence>

      {/* FIXED MOBILE BOTTOM TAB BAR */}
      <nav
        aria-label="Mobile Navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-16 bg-[#24090E]/95 backdrop-blur-2xl border-t border-[#8B1E41]/50 grid grid-cols-5 items-center px-1"
      >
        <button
          onClick={() => setActiveTab('group')}
          className={`relative min-h-[48px] flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
            activeTab === 'group' ? 'text-[#FF80AB]' : 'text-[#D4A5B2]'
          }`}
        >
          {activeTab === 'group' && (
            <motion.span
              layoutId="mobileBottomNavDot"
              transition={{ type: 'spring', stiffness: 400, damping: 30 }}
              className="absolute top-0.5 w-6 h-1 rounded-full bg-gradient-to-r from-[#FF4081] to-[#FF80AB]"
            />
          )}
          <Film className="w-5 h-5" />
          <span className="text-[10px] font-medium tracking-tight">
            Group ({groupFiles.length})
          </span>
        </button>

        <button
          onClick={() => setActiveTab('personal')}
          className={`relative min-h-[48px] flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
            activeTab === 'personal' ? 'text-[#FF80AB]' : 'text-[#D4A5B2]'
          }`}
        >
          {activeTab === 'personal' && (
            <motion.span
              layoutId="mobileBottomNavDot"
              transition={{ type: 'spring', stiffness: 400, damping: 30 }}
              className="absolute top-0.5 w-6 h-1 rounded-full bg-gradient-to-r from-[#FF4081] to-[#FF80AB]"
            />
          )}
          <Lock className="w-5 h-5" />
          <span className="text-[10px] font-medium tracking-tight">
            Shared ({personalGalleryFiles.length})
          </span>
        </button>

        {/* Center Primary Thumb Action: Upload Button */}
        <div className="flex items-center justify-center">
          <motion.button
            whileHover={{ scale: 1.06 }}
            whileTap={{ scale: 0.9 }}
            onClick={() => {
              setStagingError(null);
              setIsUploadModalOpen(true);
            }}
            className="w-12 h-12 rounded-2xl bg-gradient-to-br from-[#8B1E41] to-[#E91E63] text-white flex flex-col items-center justify-center shadow-[0_4px_20px_rgba(233,30,99,0.5)] cursor-pointer"
            title="Drop a Memory"
          >
            <Plus className="w-6 h-6" />
          </motion.button>
        </div>

        <button
          onClick={() => setActiveTab('favorites')}
          className={`relative min-h-[48px] flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
            activeTab === 'favorites' ? 'text-[#FF80AB]' : 'text-[#D4A5B2]'
          }`}
        >
          {activeTab === 'favorites' && (
            <motion.span
              layoutId="mobileBottomNavDot"
              transition={{ type: 'spring', stiffness: 400, damping: 30 }}
              className="absolute top-0.5 w-6 h-1 rounded-full bg-gradient-to-r from-[#FF4081] to-[#FF80AB]"
            />
          )}
          <Heart
            className={`w-5 h-5 ${
              activeTab === 'favorites' ? 'fill-[#FF80AB] text-[#FF80AB]' : ''
            }`}
          />
          <span className="text-[10px] font-medium tracking-tight">
            Favorites ({favoriteGalleryFiles.length})
          </span>
        </button>

        <button
          onClick={() => setActiveTab('friends')}
          className={`relative min-h-[48px] flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
            activeTab === 'friends' ? 'text-[#FF80AB]' : 'text-[#D4A5B2]'
          }`}
        >
          {activeTab === 'friends' && (
            <motion.span
              layoutId="mobileBottomNavDot"
              transition={{ type: 'spring', stiffness: 400, damping: 30 }}
              className="absolute top-0.5 w-6 h-1 rounded-full bg-gradient-to-r from-[#FF4081] to-[#FF80AB]"
            />
          )}
          <Users className="w-5 h-5" />
          <span className="text-[10px] font-medium tracking-tight">
            Circle ({allowedUsers.length})
          </span>
          {isAdmin && friendRequests.length > 0 && (
            <span className="absolute top-1 right-3 w-4 h-4 rounded-full bg-[#E91E63] text-[9px] font-mono font-bold text-white flex items-center justify-center">
              {friendRequests.length}
            </span>
          )}
        </button>
      </nav>

      {/* MODAL 1: Animated Mobile Bottom-Sheet Upload Modal */}
      <AnimatePresence>
        {isUploadModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <motion.div
              initial={{ opacity: 0, y: 70, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 50, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              className="bg-[#3B1119] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-3xl max-w-lg w-full p-5 sm:p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto"
            >
              <div className="w-10 h-1.5 bg-[#8B1E41]/70 rounded-full mx-auto sm:hidden" />

              <div className="flex items-center justify-between border-b border-[#8B1E41]/40 pb-3">
                <div>
                  <h2 className="font-display text-lg font-bold text-white">
                    Drop a Memory
                  </h2>
                  <p className="text-xs text-[#D4A5B2]">
                    Keep scrolling while your photos &amp; videos finish in the background
                  </p>
                </div>
                <button
                  onClick={() => setIsUploadModalOpen(false)}
                  className="min-w-[40px] min-h-[40px] rounded-xl text-[#D4A5B2] hover:text-white flex items-center justify-center cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleQueueUploads} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-[#FFE4EC] mb-1.5">
                    Pick Videos, Photos, or Files
                  </label>
                  <label className="flex flex-col items-center justify-center border-2 border-dashed border-[#C2185B]/60 active:border-[#FF80AB] rounded-2xl p-4 bg-[#2C0E12]/90 cursor-pointer transition-colors text-center min-h-[104px]">
                    <Upload className="w-6 h-6 text-[#FF80AB] mb-1.5" />
                    {stagedFiles.length > 0 ? (
                      <div className="space-y-0.5">
                        <p className="text-xs sm:text-sm font-semibold text-white">
                          {stagedFiles.length} item
                          {stagedFiles.length > 1 ? 's' : ''} selected · Tap to
                          change
                        </p>
                        <p className="text-[11px] font-mono text-[#E2B8C6] tabular-nums">
                          Total:{' '}
                          {formatBytes(
                            stagedFiles.reduce((acc, f) => acc + f.size, 0)
                          )}
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <p className="text-xs sm:text-sm font-semibold text-white">
                          Choose from Camera Roll or Files
                        </p>
                        <p className="text-[11px] text-[#D4A5B2]">
                          Trip videos, candid photos, ZIPs, or PDFs
                        </p>
                      </div>
                    )}
                    <input
                      type="file"
                      multiple
                      onChange={(e) => {
                        const files = Array.from(e.target.files || []);
                        setStagedFiles(files);
                        if (files.length === 1 && !customSingleTitle) {
                          setCustomSingleTitle(
                            files[0].name.replace(/\.[^/.]+$/, '')
                          );
                        }
                      }}
                      className="hidden"
                    />
                  </label>

                  {/* 3-Column Instagram-Style Square Thumbnail Preview Grid for Selected Upload Files */}
                  {stagedFilePreviews.length > 0 && (
                    <div className="mt-3 space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] text-[#E2B8C6]">
                        <span>Selected Media Preview</span>
                        <button
                          type="button"
                          onClick={() => {
                            setStagedFiles([]);
                            setCustomSingleTitle('');
                          }}
                          className="text-[#FF80AB] hover:underline cursor-pointer"
                        >
                          Clear all
                        </button>
                      </div>
                      <div className="grid grid-cols-3 gap-2 max-h-56 overflow-y-auto pr-0.5">
                        {stagedFilePreviews.map((item, idx) => (
                          <div
                            key={`${item.file.name}-${idx}`}
                            className="relative aspect-square rounded-xl overflow-hidden bg-[#1F080C] border border-[#8B1E41]/50 group"
                          >
                            {item.category === 'image' ? (
                              <img
                                src={item.url}
                                alt={item.file.name}
                                className="w-full h-full object-cover"
                              />
                            ) : item.category === 'video' ? (
                              <>
                                <video
                                  src={`${item.url}#t=0.15`}
                                  preload="metadata"
                                  muted
                                  playsInline
                                  className="w-full h-full object-cover pointer-events-none"
                                />
                                <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                                  <div className="w-8 h-8 rounded-full bg-black/55 backdrop-blur-sm border border-white/25 flex items-center justify-center">
                                    <Play className="w-3.5 h-3.5 text-white fill-white ml-0.5" />
                                  </div>
                                </div>
                              </>
                            ) : (
                              <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center">
                                <FileArchive className="w-5 h-5 text-[#FF80AB] mb-1" />
                                <span className="text-[10px] text-white truncate w-full">
                                  {item.file.name}
                                </span>
                              </div>
                            )}

                            <span className="absolute bottom-1 left-1 px-1.5 py-0.5 rounded bg-black/65 text-[9px] font-mono text-[#FFD0E0] uppercase">
                              {item.category}
                            </span>

                            {(() => {
                              const fKey = `${item.file.name}_${item.file.size}_${item.file.lastModified}`;
                              const pct = stagedPreUploadProgress[fKey] || 0;
                              if (pct <= 0) return null;
                              return (
                                <span
                                  className={`absolute bottom-1 right-1 px-1.5 py-0.5 rounded text-[9px] font-mono font-bold ${
                                    pct >= 100
                                      ? 'bg-emerald-600/90 text-white'
                                      : 'bg-black/75 text-[#FF80AB]'
                                  }`}
                                >
                                  {pct >= 100 ? 'READY' : `${pct}%`}
                                </span>
                              );
                            })()}

                            <button
                              type="button"
                              onClick={() =>
                                setStagedFiles((prev) =>
                                  prev.filter((_, i) => i !== idx)
                                )
                              }
                              title="Remove file"
                              className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/70 hover:bg-rose-600 text-white flex items-center justify-center cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {stagedFiles.length <= 1 && (
                  <div>
                    <label className="block text-xs font-medium text-[#FFE4EC] mb-1.5">
                      Caption / Title (Optional)
                    </label>
                    <input
                      type="text"
                      maxLength={200}
                      value={customSingleTitle}
                      onChange={(e) => setCustomSingleTitle(e.target.value)}
                      placeholder="e.g. Late Night Rooftop or Goa Trip"
                      className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#2C0E12] border border-[#8B1E41]/50 text-sm text-white placeholder-[#A67584] focus:outline-none focus:border-[#C2185B]"
                    />
                  </div>
                )}

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-[#FFE4EC]">
                    Who gets to see this?
                  </label>
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setUploadVisibility('group')}
                      className={`min-h-[46px] px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer ${
                        uploadVisibility === 'group'
                          ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] border-[#FF80AB] text-white'
                          : 'bg-[#2C0E12] border-[#8B1E41]/40 text-[#D4A5B2]'
                      }`}
                    >
                      <Users className="w-4 h-4" />
                      <span>Whole Crew (Group)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setUploadVisibility('personal')}
                      className={`min-h-[46px] px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer ${
                        uploadVisibility === 'personal'
                          ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] border-[#FF80AB] text-white'
                          : 'bg-[#2C0E12] border-[#8B1E41]/40 text-[#D4A5B2]'
                      }`}
                    >
                      <Lock className="w-4 h-4" />
                      <span>Select Friends</span>
                    </button>
                  </div>
                </div>

                {uploadVisibility === 'personal' && (
                  <div className="bg-[#2C0E12] border border-[#8B1E41]/40 rounded-xl p-3 space-y-1.5 max-h-44 overflow-y-auto">
                    <p className="text-[11px] font-medium text-[#E2B8C6] pb-1">
                      Tap friends to share privately with:
                    </p>
                    {allowedUsers.map((friend) => {
                      const checked = uploadSharedEmails.includes(friend.email);
                      return (
                        <label
                          key={friend.email}
                          className="min-h-[42px] flex items-center justify-between gap-2 px-2.5 rounded-xl active:bg-[#3B1119] cursor-pointer text-xs"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                toggleUploadFriendEmail(friend.email)
                              }
                              className="w-4 h-4 rounded border-[#8B1E41] text-[#C2185B]"
                            />
                            <span className="text-white font-medium truncate">
                              {friend.name}
                            </span>
                          </div>
                          {isAdmin && (
                            <span className="font-mono text-[11px] text-[#D4A5B2] truncate max-w-[140px]">
                              {friend.email}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}

                {stagingError && (
                  <p className="text-xs text-rose-300">{stagingError}</p>
                )}

                <div className="flex items-center gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsUploadModalOpen(false)}
                    className="min-h-[48px] px-4 rounded-xl border border-[#8B1E41]/50 text-xs font-medium text-[#E2B8C6] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <motion.button
                    whileTap={{ scale: 0.97 }}
                    type="submit"
                    disabled={stagedFiles.length === 0}
                    className="flex-1 min-h-[48px] px-5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] disabled:opacity-50 text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer shadow-lg"
                  >
                    <Upload className="w-4 h-4" />
                    <span>Drop Now</span>
                  </motion.button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MODAL 2: Animated Invite / Request Friend Bottom-Sheet Modal */}
      <AnimatePresence>
        {isAddFriendModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <motion.div
              initial={{ opacity: 0, y: 70, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 50, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              className="bg-[#3B1119] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-3xl max-w-md w-full p-5 sm:p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto"
            >
              <div className="w-10 h-1.5 bg-[#8B1E41]/70 rounded-full mx-auto sm:hidden" />

              <div className="flex items-center justify-between border-b border-[#8B1E41]/40 pb-3">
                <div>
                  <h2 className="font-display text-lg font-bold text-white">
                    {isAdmin
                      ? 'Add or Approve Friend'
                      : 'Invite a Friend to the Circle'}
                  </h2>
                  <p className="text-xs text-[#D4A5B2]">
                    {isAdmin
                      ? 'Directly add a Google account or approve crew invites'
                      : 'New invites are approved by Admin before they can enter'}
                  </p>
                </div>
                <button
                  onClick={() => setIsAddFriendModalOpen(false)}
                  className="min-w-[40px] min-h-[40px] rounded-xl text-[#D4A5B2] hover:text-white flex items-center justify-center cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleAddFriendSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-[#FFE4EC] mb-1.5">
                    Friend&apos;s Name
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    value={friendNameInput}
                    onChange={(e) => setFriendNameInput(e.target.value)}
                    placeholder="e.g. Azad_18"
                    className="w-full min-h-[46px] px-3.5 rounded-xl bg-[#2C0E12] border border-[#8B1E41]/50 text-sm text-white placeholder-[#A67584] focus:outline-none focus:border-[#C2185B]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#FFE4EC] mb-1.5">
                    Friend&apos;s Google Email
                  </label>
                  <input
                    type="email"
                    required
                    maxLength={128}
                    value={friendEmailInput}
                    onChange={(e) => setFriendEmailInput(e.target.value)}
                    placeholder="friend@gmail.com"
                    className="w-full min-h-[46px] px-3.5 rounded-xl bg-[#2C0E12] border border-[#8B1E41]/50 text-sm font-mono text-white placeholder-[#A67584] focus:outline-none focus:border-[#C2185B]"
                  />
                </div>

                <div className="flex items-center gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsAddFriendModalOpen(false)}
                    className="min-h-[48px] px-4 rounded-xl border border-[#8B1E41]/50 text-xs font-medium text-[#E2B8C6] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <motion.button
                    whileTap={{ scale: 0.97 }}
                    type="submit"
                    disabled={addingFriendBusy}
                    className="flex-1 min-h-[48px] px-5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer shadow-lg"
                  >
                    {addingFriendBusy ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <UserPlus className="w-4 h-4" />
                    )}
                    <span>
                      {isAdmin ? 'Add to Crew Now' : 'Send Invite for Approval'}
                    </span>
                  </motion.button>
                </div>
              </form>

              {/* Admin Pending Friend Requests Queue inside Modal */}
              {isAdmin && friendRequests.length > 0 && (
                <div className="pt-3 border-t border-[#8B1E41]/40 space-y-2">
                  <p className="text-xs font-semibold text-[#FF80AB] flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5" />
                    <span>Pending Crew Invites ({friendRequests.length})</span>
                  </p>
                  <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                    {friendRequests.map((reqItem) => {
                      const busy = Boolean(processingRequestIds[reqItem.id]);
                      return (
                        <div
                          key={reqItem.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#2C0E12] border border-[#FF80AB]/40"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-white truncate">
                              {reqItem.name}
                            </p>
                            <p className="text-[10px] font-mono text-[#FFD0E0] truncate">
                              {reqItem.email} ·{' '}
                              {reqItem.requested_by === reqItem.email
                                ? 'requested at login'
                                : `by ${reqItem.requested_by}`}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleAdminApproveRequest(reqItem)}
                              className="min-h-[34px] px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-[11px] font-semibold text-white flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3 h-3" />
                              <span>Approve</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                handleRejectOrCancelRequest(reqItem)
                              }
                              className="min-h-[34px] px-2 rounded-lg bg-rose-500/20 text-rose-200 hover:bg-rose-600 hover:text-white text-[11px] cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Admin Quick Manage / Delete Friends List inside the Modal */}
              {isAdmin &&
                allowedUsers.some((m) => m.email !== ADMIN_EMAIL) && (
                  <div className="pt-3 border-t border-[#8B1E41]/40 space-y-2">
                    <p className="text-xs font-semibold text-[#FFE4EC]">
                      Current Crew Members (Admin Remove)
                    </p>
                    <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                      {allowedUsers
                        .filter((m) => m.email !== ADMIN_EMAIL)
                        .map((member) => (
                          <div
                            key={member.email}
                            className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#2C0E12] border border-[#8B1E41]/40"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-white truncate">
                                {member.name}
                              </p>
                              <p className="text-[11px] font-mono text-[#D4A5B2] truncate">
                                {member.email}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setIsAddFriendModalOpen(false);
                                setRemovingFriend(member);
                              }}
                              className="min-h-[36px] px-2.5 rounded-lg bg-rose-500/20 hover:bg-rose-600 border border-rose-500/40 text-xs font-semibold text-rose-200 hover:text-white flex items-center gap-1 shrink-0 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>Remove</span>
                            </button>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MODAL 3: Animated Full-Width Media Player Modal */}
      <AnimatePresence>
        {previewFile && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-end sm:items-center justify-center p-0 sm:p-6"
          >
            <motion.div
              initial={{ opacity: 0, y: 60, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 40, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              className="bg-[#2C0E12] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-2xl max-w-5xl w-full overflow-hidden shadow-2xl flex flex-col max-h-[92vh]"
            >
              <div className="px-4 sm:px-6 py-3.5 border-b border-[#8B1E41]/40 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-display text-sm sm:text-base font-bold text-white truncate">
                    {previewFile.title}
                  </h2>
                  <p className="text-[11px] text-[#D4A5B2] truncate tabular-nums">
                    {formatBytes(previewFile.size_bytes)} · Dropped by{' '}
                    {getAddedNameByEmail(
                      previewFile.uploader_email,
                      previewFile.uploader_name
                    )}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={Boolean(
                      cachingOfflineIds[previewFile.drive_file_id]
                    )}
                    onClick={() => cacheVaultItemForOffline(previewFile, true)}
                    title="Cache this memory on your device for offline viewing"
                    className={`min-h-[40px] px-3 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
                      isFileCachedOffline(previewFile.drive_file_id)
                        ? 'bg-emerald-950/60 border-emerald-500/50 text-emerald-300'
                        : 'bg-[#3B1119] border-[#8B1E41]/60 text-[#FFE4EC] hover:border-[#FF80AB]'
                    }`}
                  >
                    {cachingOfflineIds[previewFile.drive_file_id] ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#FF80AB]" />
                    ) : (
                      <CheckCircle2
                        className={`w-3.5 h-3.5 ${
                          isFileCachedOffline(previewFile.drive_file_id)
                            ? 'text-emerald-400'
                            : 'text-[#FF80AB]'
                        }`}
                      />
                    )}
                    <span className="hidden sm:inline">
                      {isFileCachedOffline(previewFile.drive_file_id)
                        ? 'Offline Ready'
                        : 'Keep Offline'}
                    </span>
                  </button>
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    type="button"
                    onClick={(e) => handleToggleFavorite(previewFile, e)}
                    className={`min-h-[40px] px-3 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
                      favoritesByFileId[previewFile.id]
                        ? 'bg-[#C2185B] border-[#FF80AB] text-white'
                        : 'bg-[#3B1119] border-[#8B1E41]/60 text-[#FFE4EC]'
                    }`}
                  >
                    <Heart
                      className={`w-4 h-4 ${
                        favoritesByFileId[previewFile.id]
                          ? 'fill-white text-white'
                          : 'text-[#FF80AB]'
                      }`}
                    />
                    <span className="hidden sm:inline">
                      {favoritesByFileId[previewFile.id]
                        ? 'Favorited'
                        : 'Favorite'}
                    </span>
                  </motion.button>
                  <a
                    href={
                      buildAuthorizedMediaUrl(previewFile, {
                        download: true,
                      }) || '#'
                    }
                    onClick={(e) => handleSmartDownload(previewFile, e)}
                    download={previewFile.title}
                    className="min-h-[40px] px-3.5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-xs font-semibold text-white flex items-center gap-1.5"
                  >
                    {downloadingIds[previewFile.id] ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {downloadingIds[previewFile.id] ? 'Saving...' : 'Save'}
                    </span>
                  </a>
                  {(previewFile.uploader_email.toLowerCase() === myEmail ||
                    isAdmin) && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          const target = previewFile;
                          setPreviewFile(null);
                          openEditModal(target);
                        }}
                        title="Edit sharing permissions"
                        className="min-w-[40px] min-h-[40px] rounded-xl bg-[#3B1119] text-[#E2B8C6] hover:text-white flex items-center justify-center cursor-pointer"
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const target = previewFile;
                          setPreviewFile(null);
                          setDeletingFile(target);
                        }}
                        title="Delete memory"
                        className="min-w-[40px] min-h-[40px] rounded-xl bg-[#3B1119] text-rose-300 hover:bg-rose-600 hover:text-white flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </>
                  )}
                  <button
                    onClick={() => setPreviewFile(null)}
                    className="min-w-[40px] min-h-[40px] rounded-xl bg-[#3B1119] text-[#E2B8C6] hover:text-white flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              <div className="flex-1 bg-black flex items-center justify-center overflow-hidden min-h-[280px] max-h-[75vh]">
                {getMediaCategory(previewFile.mime_type, previewFile.title) ===
                'video' ? (
                  <video
                    key={previewFile.file_id || previewFile.drive_file_id}
                    src={buildAuthorizedMediaUrl(previewFile) || undefined}
                    poster={
                      videoThumbnails[
                        previewFile.file_id || previewFile.drive_file_id
                      ] ||
                      videoThumbnails[previewFile.drive_file_id] ||
                      buildAuthorizedMediaUrl(previewFile, { thumb: true }) ||
                      undefined
                    }
                    controls
                    autoPlay
                    playsInline
                    preload="auto"
                    onError={(e) => {
                      const vid = e.currentTarget;
                      const retryCount = Number(
                        vid.getAttribute('data-retry-count') || '0'
                      );
                      if (retryCount >= 2) return;
                      vid.setAttribute(
                        'data-retry-count',
                        String(retryCount + 1)
                      );
                      const savedTime = vid.currentTime || 0;
                      const fallbackUrl = buildAuthorizedMediaUrl(previewFile, {
                        retry: retryCount + 1,
                      });
                      if (!fallbackUrl) return;
                      vid.src = fallbackUrl;
                      vid.load();
                      if (savedTime > 0) {
                        vid.currentTime = savedTime;
                      }
                      vid.play().catch(() => {});
                    }}
                    className="w-full h-full max-h-[72vh] object-contain"
                  />
                ) : getMediaCategory(previewFile.mime_type, previewFile.title) ===
                  'image' ? (
                  <img
                    src={buildAuthorizedMediaUrl(previewFile) || undefined}
                    alt={previewFile.title}
                    referrerPolicy="no-referrer"
                    className="w-full h-full max-h-[72vh] object-contain"
                  />
                ) : (
                  <div className="p-8 sm:p-12 text-center space-y-4">
                    <div className="w-16 h-16 rounded-2xl bg-[#3B1119] border border-[#C2185B]/50 flex items-center justify-center mx-auto">
                      <FileArchive className="w-8 h-8 text-[#FF80AB]" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-base text-white font-semibold">
                        {previewFile.title}
                      </p>
                      <p className="text-xs text-[#D4A5B2] font-mono">
                        {previewFile.mime_type} ·{' '}
                        {formatBytes(previewFile.size_bytes)}
                      </p>
                    </div>
                    <a
                      href={
                        buildAuthorizedMediaUrl(previewFile, {
                          download: true,
                        }) || '#'
                      }
                      onClick={(e) => handleSmartDownload(previewFile, e)}
                      download={previewFile.title}
                      className="min-h-[46px] inline-flex items-center gap-2 px-5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-xs font-semibold text-white"
                    >
                      {downloadingIds[previewFile.id] ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Download className="w-4 h-4" />
                      )}
                      <span>
                        {downloadingIds[previewFile.id]
                          ? 'Saving File...'
                          : 'Download File'}
                      </span>
                    </a>
                  </div>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MODAL 4: Animated Edit Sharing Permissions Bottom-Sheet Modal */}
      <AnimatePresence>
        {editingFile && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <motion.div
              initial={{ opacity: 0, y: 60, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 40, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              className="bg-[#3B1119] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-3xl max-w-md w-full p-5 sm:p-6 space-y-4 shadow-2xl"
            >
              <div className="w-10 h-1.5 bg-[#8B1E41]/70 rounded-full mx-auto sm:hidden" />

              <div className="flex items-center justify-between border-b border-[#8B1E41]/40 pb-3">
                <div>
                  <h2 className="font-display text-lg font-bold text-white">
                    Edit Memory Sharing
                  </h2>
                  <p className="text-xs text-[#D4A5B2]">
                    Update caption or who can view this drop
                  </p>
                </div>
                <button
                  onClick={() => setEditingFile(null)}
                  className="min-w-[40px] min-h-[40px] rounded-xl text-[#D4A5B2] hover:text-white flex items-center justify-center cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSaveEditSharing} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-[#FFE4EC] mb-1.5">
                    Caption / Title
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={200}
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full min-h-[46px] px-3.5 rounded-xl bg-[#2C0E12] border border-[#8B1E41]/50 text-sm text-white focus:outline-none focus:border-[#C2185B]"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setEditVisibility('group')}
                    className={`min-h-[46px] px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer ${
                      editVisibility === 'group'
                        ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] border-[#FF80AB] text-white'
                        : 'bg-[#2C0E12] border-[#8B1E41]/40 text-[#D4A5B2]'
                    }`}
                  >
                    <Users className="w-4 h-4" />
                    <span>Whole Crew</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditVisibility('personal')}
                    className={`min-h-[46px] px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer ${
                      editVisibility === 'personal'
                        ? 'bg-gradient-to-r from-[#8B1E41] to-[#C2185B] border-[#FF80AB] text-white'
                        : 'bg-[#2C0E12] border-[#8B1E41]/40 text-[#D4A5B2]'
                    }`}
                  >
                    <Lock className="w-4 h-4" />
                    <span>Select Friends</span>
                  </button>
                </div>

                {editVisibility === 'personal' && (
                  <div className="bg-[#2C0E12] border border-[#8B1E41]/40 rounded-xl p-3 space-y-1.5 max-h-40 overflow-y-auto">
                    {allowedUsers.map((friend) => {
                      const checked = editSharedEmails.includes(friend.email);
                      return (
                        <label
                          key={friend.email}
                          className="min-h-[40px] flex items-center justify-between gap-2 px-2 rounded-lg active:bg-[#3B1119] cursor-pointer text-xs"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setEditSharedEmails((prev) =>
                                  prev.includes(friend.email)
                                    ? prev.filter((e) => e !== friend.email)
                                    : [...prev, friend.email]
                                )
                              }
                              className="w-4 h-4"
                            />
                            <span className="text-white truncate">
                              {friend.name}
                            </span>
                          </div>
                          {isAdmin && (
                            <span className="font-mono text-[11px] text-[#D4A5B2] truncate max-w-[140px]">
                              {friend.email}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="flex items-center gap-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setEditingFile(null)}
                    className="min-h-[48px] px-4 rounded-xl border border-[#8B1E41]/50 text-xs font-medium text-[#E2B8C6] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <motion.button
                    whileTap={{ scale: 0.97 }}
                    type="submit"
                    disabled={editBusy}
                    className="flex-1 min-h-[48px] px-5 rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-sm font-semibold text-white flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {editBusy && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Save Changes</span>
                  </motion.button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MODAL 5: Animated Delete Confirmation Bottom Sheet */}
      <AnimatePresence>
        {deletingFile && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <motion.div
              initial={{ opacity: 0, y: 60, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 40, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              className="bg-[#3B1119] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-3xl max-w-md w-full p-5 sm:p-6 space-y-4 shadow-2xl"
            >
              <div className="w-10 h-1.5 bg-[#8B1E41]/70 rounded-full mx-auto sm:hidden" />
              <h2 className="font-display text-lg font-bold text-white">
                Delete This Memory?
              </h2>
              <p className="text-xs sm:text-sm text-[#E2B8C6] leading-relaxed">
                Permanently remove{' '}
                <span className="text-white font-semibold">
                  &ldquo;{deletingFile.title}&rdquo;
                </span>{' '}
                (dropped by{' '}
                {getAddedNameByEmail(
                  deletingFile.uploader_email,
                  deletingFile.uploader_name
                )}
                ) from the lounge?
              </p>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setDeletingFile(null)}
                  className="flex-1 min-h-[48px] px-4 rounded-xl border border-[#8B1E41]/50 text-xs font-medium text-[#E2B8C6] cursor-pointer"
                >
                  Cancel
                </button>
                <motion.button
                  whileTap={{ scale: 0.97 }}
                  type="button"
                  disabled={deleteBusy}
                  onClick={handleConfirmDeleteFile}
                  className="flex-1 min-h-[48px] px-4 rounded-xl bg-rose-600 active:bg-rose-700 text-xs font-semibold text-white flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {deleteBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Trash2 className="w-4 h-4" />
                  )}
                  <span>Delete</span>
                </motion.button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MODAL 6: Animated Admin Remove Member Confirmation Bottom Sheet */}
      <AnimatePresence>
        {removingFriend && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <motion.div
              initial={{ opacity: 0, y: 60, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 40, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              className="bg-[#3B1119] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-3xl max-w-md w-full p-5 sm:p-6 space-y-4 shadow-2xl"
            >
              <div className="w-10 h-1.5 bg-[#8B1E41]/70 rounded-full mx-auto sm:hidden" />
              <h2 className="font-display text-lg font-bold text-white">
                Remove from the Circle?
              </h2>
              <p className="text-xs sm:text-sm text-[#E2B8C6] leading-relaxed">
                Remove{' '}
                <span className="text-white font-semibold">
                  {removingFriend.name}
                </span>{' '}
                (<span className="font-mono">{removingFriend.email}</span>) from our
                Friend Circle?
              </p>
              <div className="flex items-center gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setRemovingFriend(null)}
                  className="flex-1 min-h-[48px] px-4 rounded-xl border border-[#8B1E41]/50 text-xs font-medium text-[#E2B8C6] cursor-pointer"
                >
                  Cancel
                </button>
                <motion.button
                  whileTap={{ scale: 0.97 }}
                  type="button"
                  disabled={removeFriendBusy}
                  onClick={handleConfirmRemoveFriend}
                  className="flex-1 min-h-[48px] px-4 rounded-xl bg-rose-600 active:bg-rose-700 text-xs font-semibold text-white flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {removeFriendBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Trash2 className="w-4 h-4" />
                  )}
                  <span>Remove</span>
                </motion.button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MODAL 7: iOS PWA Install Guide Modal */}
      <AnimatePresence>
        {showIosInstallModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
            onClick={() => setShowIosInstallModal(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: 60, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 40, scale: 0.96 }}
              transition={{ type: 'spring', damping: 27, stiffness: 330 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-[#3B1119] border-t sm:border border-[#C2185B]/50 rounded-t-3xl sm:rounded-3xl max-w-sm w-full p-5 sm:p-6 space-y-4 shadow-2xl"
            >
              <div className="w-10 h-1.5 bg-[#8B1E41]/70 rounded-full mx-auto sm:hidden" />
              <div className="flex items-center justify-between">
                <h2 className="font-display text-lg font-bold text-white">
                  Install MyFriendZone
                </h2>
                <button
                  onClick={() => setShowIosInstallModal(false)}
                  className="min-w-[36px] min-h-[36px] rounded-xl text-[#D4A5B2] hover:text-white flex items-center justify-center cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <ol className="text-xs sm:text-sm text-[#E2B8C6] space-y-2.5 list-decimal list-inside leading-relaxed">
                <li>
                  Tap the <strong className="text-white">Share</strong> button in
                  your Safari toolbar.
                </li>
                <li>
                  Scroll down and tap{' '}
                  <strong className="text-white">Add to Home Screen</strong>.
                </li>
                <li>
                  Tap <strong className="text-white">Add</strong> to launch
                  MyFriendZone anytime — even offline!
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIosInstallModal(false)}
                className="w-full min-h-[44px] rounded-xl bg-gradient-to-r from-[#8B1E41] to-[#C2185B] text-xs font-semibold text-white cursor-pointer"
              >
                Got It
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
