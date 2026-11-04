# MyFriendZone Vault — Production Architecture & Live Hardening Blueprint

A private, invite-only friend-circle media vault styled in a **Luxury Maroon & Dark Pink** aesthetic (`#2C0E12`, `#240A0E`, `#3B1119`, `#C2185B`, `#FF80AB`), powered by **Firebase Authentication + Cloud Firestore** for zero-trust access control and a **High-Speed Telegram Private Channel + GramJS MTProto Storage Engine** for unlimited file & video storage up to 2 GB.

---

## 1. Core Architectural Pillars

### A. Zero-Wait Optimistic UI & Smart Client Compression
- **Instant Local Playback (`0ms`)**: Dropped photos, videos, and documents immediately render in the gallery via `URL.createObjectURL(file)` and IndexedDB local caching while uploading in the floating status drawer.
- **Smart WebP Image Compression**: Photos over `2 MB` are compressed client-side into high-quality WebP (`0.85` quality, up to `2560px`) before upload so high-resolution camera shots finish in ~1 second.
- **Automatic Poster Extraction**: Videos automatically generate an HTML5 `<canvas>` JPEG thumbnail poster stored directly on the Firestore `media_files` document for instant gallery grid rendering.

### B. Cloud Run 32 MB Proxy Bypass & Dual-Engine Telegram Storage
Google Cloud Run enforces a strict `32 MB` HTTP request/response payload limit. **MyFriendZone Vault** bypasses this limit in both directions:
1. **Small Files (`<= 8 MB`)**: Uploaded in a single raw binary `POST /api/telegram/upload` request and forwarded to the Telegram Private Channel (`-1004487494665`) via the Telegram Bot API (`sendPhoto`, `sendVideo`, `sendDocument`).
2. **Large Videos & Files (`> 8 MB` up to `2 GB`)**:
   - **4x Parallel `4 MB` Chunked Ingestion**: The browser slices the file into `4 MB` chunks and uploads 4 chunks concurrently (`PUT /api/telegram/upload-chunk`) with strict byte-length verification (`expectedLength === chunkBytes`) and automatic exponential backoff retry.
   - **Instant Completion & Background MTProto Delivery**: `POST /api/telegram/upload-complete` verifies the assembled byte size on disk (`/tmp/myfriendzone-vault/`), immediately returns a fast file token (`tgfast_...`) so the user's upload completes in seconds, and asynchronously delivers the full file to Telegram DC5 using **GramJS MTProto** (`workers: 16`, `requestSize: 512 KB`, `supportsStreaming: true`, `nosoundVideo: false`).
   - **Automatic Firestore `message_id` Backfill**: Once background MTProto delivery finishes, the client automatically polls `GET /api/telegram/upload-status/:fileId` and updates the Firestore document with the permanent `tgmsg_<messageId>_...` ID and `message_id`.

### C. Cold-Start Self-Healing & Zero-OOM Video Streaming
- **8 MB Capped `206 Partial Content` Responses**: Open-ended browser video requests (`Range: bytes=0-`) are capped to `8 MB` slices (`8,388,608` bytes) so responses never hit Cloud Run's 32 MB response ceiling.
- **Direct MTProto Range Slicing on Cold Starts**: If a Cloud Run container restarts or scales from zero (wiping `/tmp/myfriendzone-vault/`), `GET /api/drive/stream/:fileId` resolves the Telegram channel message (by `messageId` or by scanning recent channel captions/filenames), immediately streams a `2 MB` byte-range directly from Telegram DC5 via `client.iterDownload` in ~300ms, and kicks off a deduplicated background job (`ensureBackgroundDiskCache`) that writes to a `.part` file and atomically renames it when 100% complete.
- **Chunked Parallel "Save" Downloads (`> 20 MB`)**: Clicking **Save** on large videos or APKs fetches the file in 4x parallel `8 MB` HTTP `206 Partial Content` slices and assembles the `Blob` client-side.

---

## 2. System Flow Diagram

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         MyFriendZone Client (Browser)                        │
│  • Optimistic Blob URL + IndexedDB Cache                                     │
│  • Smart WebP Compression (>2 MB photos) + Video Poster Frame Extraction     │
└───────────────┬──────────────────────────────────────────────┬───────────────┘
                │                                              │
     Uploads > 8 MB (4x 4MB Parallel PUT)           Video Scrubbing & Save (>20 MB)
                ▼                                              ▼
┌───────────────────────────────────────────┐  ┌───────────────────────────────┐
│   PUT /api/telegram/upload-chunk          │  │ GET /api/drive/stream/:fileId │
│   POST /api/telegram/upload-complete      │  │ • 206 Partial Content (<=8MB) │
│   GET /api/telegram/upload-status/:fileId │  │ • Local Disk Cache Fast-Path  │
└───────────────┬───────────────────────────┘  └───────────────┬───────────────┘
                │                                              │
                │ Background 16-Worker MTProto                 │ Cold-Start 2MB Slice
                ▼                                              ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│             Telegram Private Channel (-1004487494665 / DC5 MTProto)          │
│  • Unlimited 2 GB File Storage  • Bot API (<20 MB) + GramJS MTProto (>20 MB) │
│  • Synchronized Delete (`deleteMessage` + `client.deleteMessages`)           │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Security & Role-Based Access Control (`firestore.rules`)

- **Admin (`azad.01813k@gmail.com`)**:
  - Full read/write access to `/allowed_users/{emailId}` and `/friend_requests/{emailId}`.
  - Full platform safety oversight across `/media_files/{fileId}` (can view and moderate all group and personal shared files).
  - Full visibility into member Gmail addresses in the Circle drawer.
- **Whitelisted Friends**:
  - Must sign in with a verified Google account present in `/allowed_users/{emailId}`.
  - Can view and upload `group` media, plus `personal` media where they are the `uploader_email` or listed in `shared_with`.
  - Can submit friend invites to `/friend_requests/{emailId}` for Admin approval.
  - Member Gmail addresses are masked for privacy (`Private circle member`).
