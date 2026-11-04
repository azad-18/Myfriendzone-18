# MyFriendZone — Private Circle Media Vault

**MyFriendZone** is an invite-only, luxury darkroom media vault (`#2C0E12` / `#240A0E` deep maroon & dark pink aesthetic) built for sharing original-quality videos, photos, and documents with an approved circle of friends.

It pairs **Firebase Authentication & Cloud Firestore** for zero-trust access control with a **High-Speed Telegram Private Channel + GramJS MTProto Storage Engine** that supports files up to **2 GB** with zero-wait optimistic playback and HTTP `206 Partial Content` byte-range streaming.

---

## Key Features

- **Zero-Trust Google Whitelist & Admin Governance**:
  - Only verified Google accounts in `/allowed_users` can enter the vault.
  - Regular members can submit friend invites to `/friend_requests`; only the Crew Curator / Admin (`azad.01813k@gmail.com`) can approve or remove members.
  - Member email addresses are hidden from non-admin members (`Private circle member`) for privacy.
- **Group & Mutual Personal Sharing**:
  - **Group Drop**: Visible to all whitelisted circle members.
  - **Personal Share**: Visible strictly to the uploader, the selected recipient(s), and the Admin for platform safety oversight.
- **High-Speed Unlimited Telegram Storage Engine (Up to 2 GB)**:
  - **Instant Optimistic UI (`0ms`)**: Dropped files immediately play in the gallery via a local `Blob` URL and IndexedDB cache while uploading in the floating drawer.
  - **Smart Client Image Compression**: Photos over `2 MB` are compressed client-side into high-quality WebP (`0.85` quality) before uploading so photos finish in ~1 second.
  - **4x Parallel Chunked Uploads (`> 8 MB`)**: Bypasses Google Cloud Run's `32 MB` HTTP request body limit by slicing large videos/files into `4 MB` chunks uploaded 4x in parallel (`PUT /api/telegram/upload-chunk`) with byte-count verification and automatic retry.
  - **16-Worker GramJS MTProto Delivery**: Large files (`> 20 MB` up to `2 GB`) are uploaded to the Telegram Private Channel (`-1004487494665`) via GramJS MTProto (`supportsStreaming: true`, `nosoundVideo: false`) with automatic Firestore `message_id` backfilling.
- **Unbreakable Live Video Streaming & Smart Downloads**:
  - **Capped `206 Partial Content` Streaming**: Video byte-range responses are capped at `8 MB` per chunk so open-ended `Range: bytes=0-` requests never trigger Cloud Run's `32 MB` response limit.
  - **Cold-Start Self-Healing & Direct MTProto Slicing**: If a live container restarts or `/tmp/` is cleared, the server resolves the Telegram channel message (by `message_id` or caption/filename), immediately streams `2 MB` byte-ranges directly from Telegram DC5 (`client.iterDownload`), and atomically populates the local disk cache via a `.part` file in the background.
  - **Chunked Parallel "Save" (`> 20 MB`)**: Clicking **Save** on large videos or APKs downloads 4x parallel `8 MB` byte-range slices and assembles them client-side into a single file download.
- **Synchronized Deletion**:
  - Deleting a media item removes the Firestore document, deletes the local cache file, and deletes the corresponding message from the Telegram Private Channel (`deleteMessage` + `client.deleteMessages`).

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Tailwind CSS v4, Framer Motion, Lucide Icons, Vite
- **Authentication & Database**: Firebase Authentication (Google Sign-In) & Cloud Firestore
- **Storage Backend**: Node.js / Express (`server.ts`), Telegram Bot API (`<= 20 MB`), GramJS MTProto (`telegram` package, `> 20 MB` up to `2 GB`)
- **PWA Support**: Installable Web App Manifest (`manifest.json`) + Network-First Service Worker (`sw.js` v3)

---

## Environment Variables

Copy `.env.example` to `.env` (or configure in your deployment environment):

```bash
# Firebase Configuration
NEXT_PUBLIC_FIREBASE_API_KEY="YOUR_FIREBASE_API_KEY"
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN="YOUR_PROJECT.firebaseapp.com"
NEXT_PUBLIC_FIREBASE_PROJECT_ID="YOUR_PROJECT_ID"
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET="YOUR_PROJECT.firebasestorage.app"
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID="YOUR_MESSAGING_SENDER_ID"
NEXT_PUBLIC_FIREBASE_APP_ID="YOUR_APP_ID"
NEXT_PUBLIC_FIREBASE_DATABASE_ID="(default)"

# Telegram Private Channel Storage Engine (Bot API + GramJS MTProto)
TELEGRAM_BOT_TOKEN="9261614433:AAG54MUZy5DsVV5IgrFGKuriBuAyKbUiduU"
TELEGRAM_CHAT_ID="-1004487494665"
TELEGRAM_API_ID="35979336"
TELEGRAM_API_HASH="0560c70ca187ac68c595d1ca531e833a"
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

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/api/telegram/upload` | `POST` | Direct binary upload for files `<= 8 MB` to Telegram Private Channel |
| `/api/telegram/upload-init` | `POST` | Initializes a chunked upload session for files `> 8 MB` |
| `/api/telegram/upload-chunk` | `PUT` | Writes a `4 MB` chunk at `chunkIndex * chunkSize` with byte-length validation |
| `/api/telegram/upload-complete` | `POST` | Finalizes chunked upload, returns fast file ID, and starts background MTProto upload |
| `/api/telegram/upload-status/:fileId` | `GET` | Resolves permanent Telegram `file_id` and `message_id` after background MTProto delivery |
| `/api/drive/stream/:fileId` | `GET` | Streams media with `206 Partial Content` (`<= 8 MB` chunks) from disk cache or cold-start MTProto |
| `/api/telegram/delete` | `POST` | Deletes media from local cache and Telegram Private Channel (`-1004487494665`) |

---

*Made with ❤️ love by Azad*
