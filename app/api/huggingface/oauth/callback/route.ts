import { NextRequest, NextResponse } from 'next/server';

const APP_BASE_URL =
  process.env.HF_OAUTH_PUBLIC_BASE_URL ??
  'https://peseditor-git-fix-weaviate-vector-retrieval-bart-vercel.vercel.app';

export async function GET(request: NextRequest) {
  const baseUrl = APP_BASE_URL.replace(/\/+$/, '');
  const clientId = `${baseUrl}/.well-known/oauth-cimd`;
  const redirectUri = `${baseUrl}/api/huggingface/oauth/callback`;
  const code = request.nextUrl.searchParams.get('code');
  const state = request.nextUrl.searchParams.get('state');
  const expectedState = request.cookies.get('hf_oauth_state')?.value;
  const verifier = request.cookies.get('hf_oauth_verifier')?.value;

  const fail = (reason: string, status = 400) => {
    const response = NextResponse.json({ status: 'failed', reason }, { status });
    response.cookies.delete('hf_oauth_state');
    response.cookies.delete('hf_oauth_verifier');
    return response;
  };

  if (!code || !state || !expectedState || state !== expectedState || !verifier) {
    return fail('oauth_state_or_code_invalid');
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  const tokenResponse = await fetch('https://huggingface.co/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    cache: 'no-store',
  });
  const tokenPayload = (await tokenResponse.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  };

  if (!tokenResponse.ok || !tokenPayload.access_token) {
    return fail(
      tokenPayload.error ?? `oauth_token_exchange_http_${tokenResponse.status}`,
      502,
    );
  }

  const identityResponse = await fetch('https://huggingface.co/api/whoami-v2', {
    headers: { Authorization: `Bearer ${tokenPayload.access_token}` },
    cache: 'no-store',
  });
  const identity = (await identityResponse.json().catch(() => ({}))) as {
    name?: string;
    auth?: { accessToken?: { role?: string; displayName?: string } };
    securityRestrictions?: string[];
  };

  if (!identityResponse.ok || !identity.name) {
    return fail('oauth_identity_validation_failed', 502);
  }

  const grantedScopes = (tokenPayload.scope ?? '').split(/\s+/).filter(Boolean);
  const hasWriteScopes =
    grantedScopes.includes('manage-repos') ||
    grantedScopes.includes('write-repos');

  const response = NextResponse.redirect(
    new URL(
      `/api/huggingface/oauth/status?connected=1&writeScopes=${hasWriteScopes ? '1' : '0'}`,
      baseUrl,
    ),
  );
  const maxAge = Math.max(300, Math.min(tokenPayload.expires_in ?? 3600, 30 * 24 * 3600));
  const cookieOptions = {
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: '/api/huggingface',
    maxAge,
  };
  response.cookies.set('hf_oauth_access_token', tokenPayload.access_token, cookieOptions);
  if (tokenPayload.refresh_token) {
    response.cookies.set('hf_oauth_refresh_token', tokenPayload.refresh_token, cookieOptions);
  }
  response.cookies.delete('hf_oauth_state');
  response.cookies.delete('hf_oauth_verifier');
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-HF-User', identity.name);
  return response;
}
