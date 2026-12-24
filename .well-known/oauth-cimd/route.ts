import { NextResponse } from 'next/server';

const APP_BASE_URL =
  process.env.HF_OAUTH_PUBLIC_BASE_URL ??
  'https://peseditor-git-fix-weaviate-vector-retrieval-bart-vercel.vercel.app';

export async function GET() {
  const baseUrl = APP_BASE_URL.replace(/\/+$/, '');
  return NextResponse.json({
    client_id: `${baseUrl}/.well-known/oauth-cimd`,
    client_name: 'PESEditor Hub CRUD',
    client_uri: baseUrl,
    redirect_uris: [`${baseUrl}/api/huggingface/oauth/callback`],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
  });
}
