import { NextRequest, NextResponse } from 'next/server';

export async function GET(request: NextRequest) {
  const token = request.cookies.get('hf_oauth_access_token')?.value;
  const scopes = (request.cookies.get('hf_oauth_scopes')?.value ?? '').split(/\\s+/).filter(Boolean);
  if (!token) {
    return NextResponse.json({ connected: false }, { status: 401 });
  }
  const response = await fetch('https://huggingface.co/api/whoami-v2', {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  const payload = (await response.json().catch(() => ({}))) as {
    name?: string;
    orgs?: Array<{ name?: string; roleInOrg?: string }>;
  };
  if (!response.ok) {
    return NextResponse.json({ connected: false, httpStatus: response.status }, { status: 401 });
  }
  return NextResponse.json({
    connected: true,
    username: payload.name,
    hfTokenConfigured: Boolean(process.env.HF_TOKEN ?? process.env.HUGGING_FACE_TOKEN),
    organizations: payload.orgs ?? [],
    scopes,
    hasRepositoryWrite: scopes.includes('write-repos') || scopes.includes('manage-repos'),
    hasRepositoryManagement: scopes.includes('manage-repos'),
  });
}
