/**
 * Next.js Edge API Route: /api/drive/stream/[fileId]
 * Streams large videos/photos from Google Drive API v3 (alt=media),
 * forwarding HTTP Range headers for instant video scrubbing and supporting ?download=true.
 */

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
    const errText = await tokenResponse.text();
    throw new Error(`Token refresh failed: ${errText}`);
  }

  const data = (await tokenResponse.json()) as { access_token: string };
  return data.access_token;
}

export async function GET(
  req: Request,
  context: { params: Promise<{ fileId: string }> }
): Promise<Response> {
  try {
    const { fileId } = await context.params;
    if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
      return new Response('Invalid fileId', { status: 400 });
    }

    const url = new URL(req.url);
    const isDownload = url.searchParams.get('download') === 'true';
    const customName = url.searchParams.get('name') || `vault-${fileId}`;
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
      const errText = await driveResponse.text();
      return new Response(`Drive stream error: ${errText}`, {
        status: driveResponse.status,
      });
    }

    const responseHeaders = new Headers();
    const passthroughHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'last-modified',
    ];

    for (const headerName of passthroughHeaders) {
      const value = driveResponse.headers.get(headerName);
      if (value) {
        responseHeaders.set(headerName, value);
      }
    }

    if (!responseHeaders.has('accept-ranges')) {
      responseHeaders.set('accept-ranges', 'bytes');
    }

    const safeFileName = customName.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (isDownload) {
      responseHeaders.set(
        'Content-Disposition',
        `attachment; filename="${safeFileName}"`
      );
    } else {
      responseHeaders.set(
        'Content-Disposition',
        `inline; filename="${safeFileName}"`
      );
    }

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
