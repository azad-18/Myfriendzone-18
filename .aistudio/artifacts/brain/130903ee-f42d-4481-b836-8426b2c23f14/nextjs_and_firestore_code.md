# MyFriendZone Vault — Telegram MTProto Backend, Client & Firestore Reference

This artifact contains the production reference architecture for **MyFriendZone Vault**, combining **Firebase Authentication + Cloud Firestore** with the **Telegram Private Channel + GramJS MTProto Storage Engine**.

---

## 1. `lib/firebase.ts`
Initializes Firebase Authentication and Cloud Firestore using environment variables with fallback support for `firebase-applet-config.json`.

```typescript
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { initializeFirestore } from 'firebase/firestore';
import appletConfig from '../firebase-applet-config.json';

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || appletConfig.apiKey,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || appletConfig.authDomain,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || appletConfig.projectId,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || appletConfig.storageBucket,
  messagingSenderId:
    process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || appletConfig.messagingSenderId,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || appletConfig.appId,
};

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

export const auth = getAuth(app);

const databaseId =
  process.env.NEXT_PUBLIC_FIREBASE_DATABASE_ID ||
  appletConfig.firestoreDatabaseId ||
  '(default)';

export const db = initializeFirestore(
  app,
  { experimentalForceLongPolling: true },
  databaseId
);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account',
});
```

---

## 2. Telegram Private Channel & GramJS MTProto API Endpoints (`server.ts`)

### Key Endpoints
- **`POST /api/telegram/upload-init`**: Creates a temporary server file (`/tmp/myfriendzone-vault/chunked_<uploadId>`) for files over `8 MB`.
- **`PUT /api/telegram/upload-chunk`**: Writes a `4 MB` binary slice at its exact byte offset (`offset = chunkIndex * chunkSize`) and validates `chunkBytes === expectedLength`.
- **`POST /api/telegram/upload-complete`**: Verifies total assembled bytes, moves the file into `/tmp/myfriendzone-vault/<fastFileId>`, returns HTTP 200 immediately so the client finishes in seconds, and triggers background **GramJS MTProto** upload (`workers: 16`, `requestSize: 512 KB`, `supportsStreaming: true`, `nosoundVideo: false`) to `-1004487494665`.
- **`GET /api/telegram/upload-status/:fileId`**: Returns the permanent Telegram `file_id` (`tgmsg_<messageId>_...`) and `message_id` once background MTProto delivery completes so the client can backfill Firestore.
- **`GET /api/drive/stream/:fileId`**:
  - Serves `206 Partial Content` slices capped at `8 MB` (`8,388,608` bytes) from local disk cache when available.
  - On cold start (when `/tmp/myfriendzone-vault/` is empty), resolves the Telegram channel message by `messageId` or caption/filename, streams a `2 MB` byte-range directly from Telegram DC5 via `client.iterDownload`, and populates the disk cache atomically via a `.part` file in the background.
- **`POST /api/telegram/delete`**: Deletes the local cached file and removes the message from the Telegram Private Channel via both Bot API `deleteMessage` and GramJS `client.deleteMessages`.

```typescript
// Cold-Start Direct MTProto Byte-Range Slicing Example (from server.ts)
async function streamTelegramMessageRangeViaMtProto(
  req: express.Request,
  res: express.Response,
  msg: any,
  totalSize: number,
  contentType: string,
  safeFileName: string,
  isDownload: boolean
): Promise<boolean> {
  const client = await getGramJsClient();
  const rangeHeader = req.headers.range;
  const COLD_STREAM_CHUNK = 2 * 1024 * 1024; // 2 MB slice for instant cold-start response

  let start = 0;
  let end = Math.min(COLD_STREAM_CHUNK - 1, totalSize - 1);

  if (rangeHeader) {
    const parts = rangeHeader.replace(/bytes=/, '').split('-');
    const parsedStart = parseInt(parts[0], 10);
    if (!Number.isNaN(parsedStart) && parsedStart >= 0 && parsedStart < totalSize) {
      start = parsedStart;
    }
    const requestedEnd = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
    const validEnd = !Number.isNaN(requestedEnd) ? Math.min(requestedEnd, totalSize - 1) : totalSize - 1;
    end = Math.min(validEnd, start + COLD_STREAM_CHUNK - 1);
  }

  const alignedStart = Math.floor(start / 524288) * 524288;
  const alignedLimit = end - alignedStart + 1;
  const chunks: Buffer[] = [];
  let collected = 0;

  for await (const chunk of client.iterDownload({
    file: msg.media,
    offset: bigInt(alignedStart),
    requestSize: 524288,
    fileSize: bigInt(totalSize),
  })) {
    const buf = Buffer.from(chunk as Uint8Array);
    chunks.push(buf);
    collected += buf.length;
    if (collected >= alignedLimit) break;
  }

  const fullAlignedBuffer = Buffer.concat(chunks);
  const sliceStart = start - alignedStart;
  const sliceLength = end - start + 1;
  const finalSlice = fullAlignedBuffer.subarray(sliceStart, sliceStart + sliceLength);

  res.status(206);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Range', `bytes ${start}-${start + finalSlice.length - 1}/${totalSize}`);
  res.setHeader('Content-Length', String(finalSlice.length));
  res.setHeader('Content-Disposition', `${isDownload ? 'attachment' : 'inline'}; filename="${safeFileName}"`);
  res.end(finalSlice);
  return true;
}
```

---

## 3. `firestore.rules`
Hardened Firestore Security Rules enforcing Admin approval (`azad.01813k@gmail.com`), private circle whitelisting, and synchronized metadata access.

```javascript
rules_version = '2';

service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }

    function incoming() { return request.resource.data; }
    function existing() { return resource.data; }

    function isSignedIn() {
      return request.auth != null
        && request.auth.token.email != null
        && request.auth.token.email_verified == true;
    }

    function userEmail() {
      return request.auth.token.email.lower();
    }

    function isBootstrapOwner() {
      return isSignedIn() && userEmail() == 'azad.01813k@gmail.com';
    }

    function isWhitelisted() {
      return isSignedIn() && (
        isBootstrapOwner() ||
        exists(/databases/$(database)/documents/allowed_users/$(userEmail()))
      );
    }

    // 1. Approved Whitelist (Admin-only writes & deletes)
    match /allowed_users/{emailId} {
      allow get: if isSignedIn() && (emailId == userEmail() || isWhitelisted());
      allow list: if isWhitelisted();
      allow create, update: if isSignedIn() && isBootstrapOwner();
      allow delete: if isSignedIn() && isBootstrapOwner() && emailId != 'azad.01813k@gmail.com';
    }

    // 2. Pending Friend Requests (Members submit -> Admin approves/rejects)
    match /friend_requests/{emailId} {
      allow get, list: if isWhitelisted();
      allow create: if isSignedIn()
        && incoming().email == emailId
        && incoming().requested_by == userEmail()
        && incoming().created_at == request.time
        && isWhitelisted();
      allow update: if false;
      allow delete: if isSignedIn()
        && (isBootstrapOwner() || existing().requested_by == userEmail())
        && isWhitelisted();
    }

    // 3. Media Files (Admin sees all media for safety; members see only group + mutual personal)
    match /media_files/{fileId} {
      allow get, list: if isSignedIn() && (
        isBootstrapOwner() ||
        existing().visibility == 'group' ||
        existing().uploader_email == userEmail() ||
        (existing().visibility == 'personal' && userEmail() in existing().shared_with)
      ) && isWhitelisted();

      allow create: if isSignedIn()
        && incoming().uploader_email == userEmail()
        && incoming().created_at == request.time
        && isWhitelisted();

      allow update, delete: if isSignedIn()
        && (existing().uploader_email == userEmail() || isBootstrapOwner())
        && isWhitelisted();
    }

    // 4. Favorites
    match /favorites/{favoriteId} {
      allow get, list, delete: if isSignedIn()
        && existing().user_email == userEmail()
        && isWhitelisted();
      allow create: if isSignedIn()
        && incoming().user_uid == request.auth.uid
        && incoming().user_email == userEmail()
        && incoming().created_at == request.time
        && exists(/databases/$(database)/documents/media_files/$(incoming().file_id))
        && isWhitelisted();
      allow update: if false;
    }
  }
}
```
