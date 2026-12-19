# MyFriendZone — Private Circle Media Vault

**MyFriendZone** is an invite-only darkroom media vault (`#2C0E12` / `#240A0E` deep maroon & dark pink aesthetic) built for sharing original-quality videos, photos, and documents with an approved circle of friends.

It pairs **Firebase Authentication & Cloud Firestore** for zero-trust access control with a **Telegram Private Channel + GramJS MTProto Storage Engine** that supports large files with optimistic playback, authenticated media streaming, and HTTP `206 Partial Content` byte-range streaming.

---

## Key Features

- **Zero-Trust Google Whitelist & Admin Governance**:
  - Only verified Google accounts (`email_verified == true`) in `/allowed_users` can enter the vault.
  - Regular members can submit friend invites to `/friend_requests`; only the Crew Curator / Admin can approve or remove members.
  - Member email addresses are hidden from non-admin members (`Private circle member`) for privacy.
- **Group & Mutual Personal Sharing**:
  - **Group Drop**: Visible to all whitelisted circle members.
  - **Personal Share**: Visible strictly to the uploader, the selected recipient(s), and the Admin for platform safety oversight.
- **Authenticated Backend Proxy & Scoped Media URLs**:
  - All `/api/telegram/*` and `/api/drive/*` routes verify the caller's Firebase ID token (`Authorization: Bearer <idToken>`) and check whitelist/document permissions server-side.
  - Media streaming uses short-lived, per-file HMAC-signed URLs minted only after verifying Firestore/whitelist access, eliminating anonymous streaming and message enumeration.
  - Telegram credentials stay strictly on the server via environment variables and are never exposed to the browser.
- **High-Speed Telegram Storage & Resilient Thumbnails**:
  - **Instant Optimistic UI (`0ms`)**: Dropped files immediately appear via a local `Blob` URL and IndexedDB cache while uploading in the background drawer.
  - **Smart Client Image Compression**: Large photos are compressed client-side into high-quality WebP before uploading.
  - **Parallel Chunked Uploads (`> 8 MB`)**: Slices large videos/files into `8 MB` chunks (`PUT /api/telegram/upload-chunk`) with byte-length validation and automatic retry.
  - **Deduplicated Thumbnail & Range Streaming**: Server-side deduplication, GramJS concurrency control, magic-byte MIME detection, and Telegram video thumbnail extraction keep gallery thumbnails fast and reliable.
- **Synchronized Deletion**:
  - Deleting a media item verifies uploader/admin ownership, removes the Firestore document, deletes the local cache file, and removes the corresponding message from the Telegram Private Channel.

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, Framer Motion, Lucide Icons, Vite
- **Authentication & Database**: Firebase Authentication (Google Sign-In) & Cloud Firestore
- **Storage Backend**: Node.js / Express (`server.ts`), Telegram Bot API, GramJS MTProto (`telegram` package)
- **PWA Support**: Installable Web App Manifest (`manifest.webmanifest`) + Service Worker (`sw.js`)

---

## Environment Variables

Copy `.env.example` to `.env` (or configure secrets in your hosting environment). Never commit live tokens or keys to version control.

```bash
# Firebase Configuration (optional override over firebase-applet-config.json)
VITE_FIREBASE_API_KEY="YOUR_FIREBASE_API_KEY"
VITE_FIREBASE_AUTH_DOMAIN="YOUR_PROJECT.firebaseapp.com"
VITE_FIREBASE_PROJECT_ID="YOUR_PROJECT_ID"
VITE_FIREBASE_STORAGE_BUCKET="YOUR_PROJECT.firebasestorage.app"
VITE_FIREBASE_MESSAGING_SENDER_ID="YOUR_MESSAGING_SENDER_ID"
VITE_FIREBASE_APP_ID="YOUR_APP_ID"
VITE_FIREBASE_DATABASE_ID="(default)"

# Telegram Private Channel Storage Engine (Server-Side Only)
TELEGRAM_BOT_TOKEN="YOUR_TELEGRAM_BOT_TOKEN"
TELEGRAM_CHAT_ID="YOUR_TELEGRAM_PRIVATE_CHANNEL_CHAT_ID"
TELEGRAM_API_ID="YOUR_TELEGRAM_API_ID"
TELEGRAM_API_HASH="YOUR_TELEGRAM_API_HASH"

# Optional HMAC signing secret for short-lived scoped media stream URLs
MEDIA_SIGNING_SECRET="YOUR_RANDOM_64_HEX_SECRET"
```

---

## Development & Production Scripts

```bash
# Install dependencies
npm install

# Start full-stack Express + Vite development server on port 3000
npm run dev

# Type-check codebase
npm run lint

# Build production client bundle to dist/
npm run build

# Start production server on port 3000
npm start
```

---

## API Overview (`server.ts`)

All endpoints require a valid Firebase Auth ID token (`Authorization: Bearer <idToken>`) unless using a short-lived signed media URL (`?sig=...`) for streaming.

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/telegram/status` | `GET` | Returns boolean storage configuration status (no secrets) |
| `/api/telegram/authorize-media` | `POST` | Verifies Firestore/whitelist access and mints short-lived per-file signed stream URLs |
| `/api/telegram/upload` | `PUT` | Direct binary upload for files `<= 8 MB` |
| `/api/telegram/upload-chunk` | `PUT` | Writes an `8 MB` positional chunk with offset, size, and ownership checks |
| `/api/telegram/upload-complete` | `POST` | Finalizes chunked upload and delivers to the Telegram Private Channel |
| `/api/telegram/upload-status/:fileId` | `GET` | Resolves permanent Telegram `file_id` and `message_id` after background delivery |
| `/api/telegram/channel-feed` | `GET` | Lists authorized group media items with signed stream tokens |
| `/api/drive/stream/:fileId` | `GET` | Streams authorized media (`200` / `206 Partial Content`) or `?thumb=1` video/photo thumbnails |
| `/api/telegram/delete` | `POST` | Verifies owner/admin authorization and deletes media from cache and Telegram |
