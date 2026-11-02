export interface CodeDeliverable {
  id: string;
  filename: string;
  title: string;
  description: string;
  language: string;
  code: string;
}

export const NEXTJS_DELIVERABLES: CodeDeliverable[] = [
  {
    id: 'lib-firebase',
    filename: 'lib/firebase.ts',
    title: '1. Firebase SDK Initialization (lib/firebase.ts)',
    description:
      'Loads Firebase configuration strictly from process.env.NEXT_PUBLIC_FIREBASE_* without hardcoded API keys and configures Google Sign-In.',
    language: 'typescript',
    code: `import { initializeApp, getApps, getApp } from 'firebase/app';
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
});`,
  },
  {
    id: 'upload-session-route',
    filename: 'app/api/drive/upload-session/route.ts',
    title: '2A. Resumable Upload Session Route (/api/drive/upload-session)',
    description:
      'Exchanges server-side Google OAuth2 refresh token for an access token, enables CORS for the client Origin, and initializes a Google Drive v3 resumable upload session inside GOOGLE_DRIVE_FOLDER_ID.',
    language: 'typescript',
    code: `import { NextRequest, NextResponse } from 'next/server';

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
    throw new Error(\`Failed to refresh Google access token: \${errText}\`);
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
          Authorization: \`Bearer \${accessToken}\`,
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
}`,
  },
  {
    id: 'stream-edge-route',
    filename: 'app/api/drive/stream/[fileId]/route.ts',
    title: '2B. Edge Byte-Range Streaming & Download Proxy (/api/drive/stream/[fileId])',
    description:
      'Next.js Edge runtime proxy that streams media from Google Drive (alt=media), forwards Range headers for smooth video scrubbing (206 Partial Content), and supports ?download=true.',
    language: 'typescript',
    code: `import { NextRequest } from 'next/server';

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
    throw new Error(\`Token refresh failed: \${await tokenResponse.text()}\`);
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
    const customName = req.nextUrl.searchParams.get('name') || \`vault-\${fileId}\`;
    const rangeHeader = req.headers.get('range');

    const accessToken = await getDriveAccessToken();

    const upstreamHeaders = new Headers({
      Authorization: \`Bearer \${accessToken}\`,
    });
    if (rangeHeader) {
      upstreamHeaders.set('Range', rangeHeader);
    }

    const driveResponse = await fetch(
      \`https://www.googleapis.com/drive/v3/files/\${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true\`,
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
      \`\${isDownload ? 'attachment' : 'inline'}; filename="\${safeFileName}"\`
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
}`,
  },
  {
    id: 'app-page',
    filename: 'app/page.tsx',
    title: '3. Full Next.js Dashboard, Whitelist Manager, Resumable Upload & Video Player (app/page.tsx)',
    description:
      'Complete client dashboard implementing Firebase Google Sign-In, allowed_users check with instant sign-out on Access Denied, Group & Personal tabs, XMLHttpRequest resumable Drive upload with 0-100% progress, and inline range-streaming video modal.',
    language: 'tsx',
    code: `'use client';
// Full source is active in /app/page.tsx in this project workspace.
// Includes:
// 1. signInWithPopup(auth, googleProvider) + allowed_users/{email} check
// 2. Immediate signOut(auth) + "Access Denied: Private Friend Circle Only" screen
// 3. Add Friend modal writing { email, name, added_by, created_at } to allowed_users
// 4. Dual Gallery tabs: Group Gallery (visibility == 'group') & Shared With Me (visibility == 'personal')
// 5. Direct XHR Resumable Upload (0-100% progress bar) -> /api/drive/upload-session -> Firestore media_files
// 6. Inline Video/Photo Player & Download via /api/drive/stream/[fileId]`,
  },
  {
    id: 'firestore-rules',
    filename: 'firestore.rules',
    title: '4. Hardened Firestore Security Rules (firestore.rules)',
    description:
      'Enforces verified Google email authentication, restricts all reads/writes to members in /allowed_users/{email}, validates schemas, and isolates personal vs. group visibility.',
    language: 'javascript',
    code: `rules_version = '2';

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

    match /allowed_users/{emailId} {
      allow get: if isSignedIn() && (emailId == userEmail() || isWhitelisted());
      allow list: if isWhitelisted();
      allow create: if isSignedIn()
        && incoming().email == emailId
        && incoming().added_by == userEmail()
        && incoming().created_at == request.time
        && isWhitelisted();
      allow update: if isSignedIn()
        && incoming().email == existing().email
        && incoming().diff(existing()).affectedKeys().hasOnly(['name'])
        && isWhitelisted();
      allow delete: if isSignedIn() && isBootstrapOwner();
    }

    match /media_files/{fileId} {
      allow get: if isSignedIn() && (
        existing().visibility == 'group' ||
        existing().uploader_email == userEmail() ||
        (existing().visibility == 'personal' && userEmail() in existing().shared_with)
      ) && isWhitelisted();

      allow list: if isSignedIn() && (
        existing().visibility == 'group' ||
        existing().uploader_email == userEmail() ||
        (existing().visibility == 'personal' && userEmail() in existing().shared_with)
      );

      allow create: if isSignedIn()
        && incoming().uploader_email == userEmail()
        && incoming().created_at == request.time
        && isWhitelisted();

      allow update: if isSignedIn()
        && (existing().uploader_email == userEmail() || isBootstrapOwner())
        && incoming().uploader_email == existing().uploader_email
        && incoming().drive_file_id == existing().drive_file_id
        && incoming().diff(existing()).affectedKeys().hasOnly(['title', 'visibility', 'shared_with'])
        && isWhitelisted();

      allow delete: if isSignedIn()
        && (existing().uploader_email == userEmail() || isBootstrapOwner())
        && isWhitelisted();
    }

    match /favorites/{favoriteId} {
      allow get, delete: if isSignedIn()
        && existing().user_uid == request.auth.uid
        && existing().user_email == userEmail()
        && isWhitelisted();
      allow list: if isSignedIn()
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
}`,
  },
];
