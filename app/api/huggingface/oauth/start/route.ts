import { createHash, randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';

const APP_BASE_URL =
  process.env.HF_OAUTH_PUBLIC_BASE_URL ??
  'https://peseditor-git-fix-weaviate-vector-retrieval-bart-vercel.vercel.app';

const REQUESTED_SCOPES = [
  'openid',
  'profile',
  'email',
  'read-billing',
  'read-memberships',
  'read-repos',
  'gated-repos',
  'request-gated-repos',
  'contribute-repos',
  'write-repos',
  'manage-repos',
  'read-collections',
  'write-collections',
  'inference-api',
  'read-endpoints',
  'write-endpoints',
  'jobs',
  'webhooks',
  'write-discussions',
];

export async function GET() {
  const baseUrl = APP_BASE_URL.replace(/\/+$/, '');
  const clientId = `${baseUrl}/.well-known/oauth-cimd`;
  const redirectUri = `${baseUrl}/api/huggingface/oauth/callback`;
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const authorizationUrl = new URL('https://huggingface.co/oauth/authorize');
  authorizationUrl.searchParams.set('client_id', clientId);
  authorizationUrl.searchParams.set('redirect_uri', redirectUri);
  authorizationUrl.searchParams.set('response_type', 'code');
  authorizationUrl.searchParams.set('scope', REQUESTED_SCOPES.join(' '));
  authorizationUrl.searchParams.set('state', state);
  authorizationUrl.searchParams.set('code_challenge', challenge);
  authorizationUrl.searchParams.set('code_challenge_method', 'S256');

  const response = NextResponse.redirect(authorizationUrl);
  const cookieOptions = {
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: '/api/huggingface/oauth',
    maxAge: 600,
  };
  response.cookies.set('hf_oauth_state', state, cookieOptions);
  response.cookies.set('hf_oauth_verifier', verifier, cookieOptions);
  return response;
}
