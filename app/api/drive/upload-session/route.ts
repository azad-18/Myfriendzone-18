/**
 * Next.js App Router API Route: /api/drive/upload-session
 * Initializes a Google Drive API v3 Resumable Upload Session (uploadType=resumable)
 * inside process.env.GOOGLE_DRIVE_FOLDER_ID with CORS enabled for the request Origin.
 */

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

export async function POST(req: Request): Promise<Response> {
  try {
    const origin = req.headers.get('origin') || '*';
    const body = (await req.json()) as {
      fileName?: string;
      mimeType?: string;
      sizeBytes?: number;
    };

    const fileName = (body.fileName || 'vault-media-file').slice(0, 200);
    const mimeType = body.mimeType || 'application/octet-stream';
    const sizeBytes = Number(body.sizeBytes || 0);
    const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;

    if (!folderId) {
      return Response.json(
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
          'X-Upload-Content-Type': mimeType,
          ...(sizeBytes > 0 ? { 'X-Upload-Content-Length': String(sizeBytes) } : {}),
          Origin: origin,
        },
        body: JSON.stringify({
          name: fileName,
          parents: [folderId],
        }),
      }
    );

    if (!driveRes.ok) {
      const errorDetails = await driveRes.text();
      return Response.json(
        { error: 'Failed to initialize Drive resumable session', details: errorDetails },
        { status: driveRes.status }
      );
    }

    const uploadUrl = driveRes.headers.get('location');
    if (!uploadUrl) {
      return Response.json(
        { error: 'Google Drive did not return a resumable session Location header.' },
        { status: 502 }
      );
    }

    return Response.json(
      { uploadUrl, mode: 'google_drive' },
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
    return Response.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
