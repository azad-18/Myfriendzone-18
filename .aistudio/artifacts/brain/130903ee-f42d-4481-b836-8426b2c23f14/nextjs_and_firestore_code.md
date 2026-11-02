# MyFriendZone Vault — Next.js App Router & Firestore Security Rules Source Code

This artifact contains the complete production reference files for **MyFriendZone Vault** (extracted from the main website UI so the live application remains strictly a private media vault).

---

## 1. `lib/firebase.ts`
Loads Firebase keys strictly via `process.env.NEXT_PUBLIC_FIREBASE_*` without hardcoding any API keys.

```typescript
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

export const auth = getAuth(app);
export const db = getFirestore(
  app,
  process.env.NEXT_PUBLIC_FIREBASE_DATABASE_ID || '(default)'
);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
  prompt: 'select_account',
});
```

---

## 2A. `app/api/drive/upload-session/route.ts`
Exchanges server-side Google OAuth2 credentials (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`) for an access token, enables CORS for the request origin, and initializes a Google Drive API v3 Resumable Upload Session (`uploadType=resumable`) inside `GOOGLE_DRIVE_FOLDER_ID`.

```typescript
import { NextRequest, NextResponse } from 'next/server';

async function getDriveAccessToken(): Promise<string> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Missing server-side Google OAuth2 environment variables.');
  }

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  if (!tokenResponse.ok) {
    const errText = await tokenResponse.text();
    throw new Error(`Failed to refresh Google access token: ${errText}`);
  }

  const data = (await tokenResponse.json()) as { access_token: string };
  return data.access_token;
}

export async function POST(req: NextRequest) {
  try {
    const origin = req.headers.get('origin') || '*';
    const { fileName, mimeType, sizeBytes } = await req.json();
    const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;

    if (!folderId) {
      return NextResponse.json(
        { error: 'GOOGLE_DRIVE_FOLDER_ID is not configured on the server.' },
        { status: 500 }
      );
    }

    const accessToken = await getDriveAccessToken();

    const driveRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mimeType || 'application/octet-stream',
          ...(sizeBytes ? { 'X-Upload-Content-Length': String(sizeBytes) } : {}),
          Origin: origin,
        },
        body: JSON.stringify({
          name: fileName,
          parents: [folderId],
        }),
      }
    );

    if (!driveRes.ok) {
      const details = await driveRes.text();
      return NextResponse.json(
        { error: 'Failed to initialize Drive resumable session', details },
        { status: driveRes.status }
      );
    }

    const uploadUrl = driveRes.headers.get('location');
    if (!uploadUrl) {
      return NextResponse.json(
        { error: 'Drive did not return a resumable session Location URI' },
        { status: 502 }
      );
    }

    return NextResponse.json(
      { uploadUrl },
      {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      }
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
```

---

## 2B. `app/api/drive/stream/[fileId]/route.ts`
Next.js Edge Runtime proxy route (`export const runtime = 'edge'`) that streams large videos and photos from Google Drive (`alt=media`), forwards HTTP `Range` headers (`206 Partial Content`) for smooth video scrubbing, and supports `?download=true`.

```typescript
import { NextRequest } from 'next/server';

export const runtime = 'edge';

async function getDriveAccessToken(): Promise<string> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Missing server-side Google OAuth2 environment variables.');
  }

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  if (!tokenResponse.ok) {
    throw new Error(`Token refresh failed: ${await tokenResponse.text()}`);
  }

  const data = (await tokenResponse.json()) as { access_token: string };
  return data.access_token;
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ fileId: string }> }
) {
  try {
    const { fileId } = await context.params;
    const isDownload = req.nextUrl.searchParams.get('download') === 'true';
    const customName = req.nextUrl.searchParams.get('name') || `vault-${fileId}`;
    const rangeHeader = req.headers.get('range');

    const accessToken = await getDriveAccessToken();

    const upstreamHeaders = new Headers({
      Authorization: `Bearer ${accessToken}`,
    });
    if (rangeHeader) {
      upstreamHeaders.set('Range', rangeHeader);
    }

    const driveResponse = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
      {
        method: 'GET',
        headers: upstreamHeaders,
      }
    );

    if (!driveResponse.ok && driveResponse.status !== 206) {
      return new Response(await driveResponse.text(), {
        status: driveResponse.status,
      });
    }

    const responseHeaders = new Headers();
    for (const h of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'last-modified',
    ]) {
      const val = driveResponse.headers.get(h);
      if (val) responseHeaders.set(h, val);
    }

    if (!responseHeaders.has('accept-ranges')) {
      responseHeaders.set('accept-ranges', 'bytes');
    }

    const safeFileName = customName.replace(/[^a-zA-Z0-9._-]/g, '_');
    responseHeaders.set(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${safeFileName}"`
    );

    return new Response(driveResponse.body, {
      status: driveResponse.status,
      headers: responseHeaders,
    });
  } catch (error) {
    return new Response(
      error instanceof Error ? error.message : 'Streaming proxy error',
      { status: 500 }
    );
  }
}
```

---

## 3. `firestore.rules`
Hardened Firestore Security Rules enforcing:
- **Admin Approval for Whitelist (`/allowed_users/{emailId}` & `/friend_requests/{emailId}`)**: Only Admin (`azad.01813k@gmail.com`) can write directly to `allowed_users` or delete members; other members submit invites to `friend_requests` for Admin approval.
- **Admin Platform Safety Oversight (`/media_files/{fileId}`)**: Admin can inspect, edit, or delete all group and personal shared media across the vault to prevent sensitive file sharing, while regular members can only see `group` files and their own mutual `personal` files (`uploader_email == userEmail()` or `userEmail() in shared_with`).
- **Personal Favorites (`/favorites/{favoriteId}`)**: Users can save and manage their own favorite media items.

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
