import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type HubIdentity = { name?: string };

async function hubRequest(
  token: string,
  url: string,
  init: RequestInit = {},
) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('User-Agent', 'PESEditor-Hub-CRUD-Smoke/1.0');
  return fetch(url, { ...init, headers, cache: 'no-store' });
}

async function identity(token: string): Promise<HubIdentity> {
  const response = await hubRequest(token, 'https://huggingface.co/api/whoami-v2');
  if (!response.ok) throw new Error(`whoami_http_${response.status}`);
  return (await response.json()) as HubIdentity;
}

async function runCrud(
  createToken: string,
  writeToken: string,
  readToken: string,
  deleteToken: string,
  namespace: string,
  label: string,
) {
  const repoName = `pes-crud-${label}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const repoId = `${namespace}/${repoName}`;
  const createResponse = await hubRequest(
    createToken,
    'https://huggingface.co/api/repos/create',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'model',
        name: repoName,
        organization: namespace,
        private: true,
      }),
    },
  );
  if (!createResponse.ok) {
    const detail = (await createResponse.text()).slice(0, 500);
    throw new Error(`repo_create_http_${createResponse.status}:${detail}`);
  }

  const uploadUrl = `https://huggingface.co/api/models/${repoId}/upload/main/README.md`;
  const v1 = `# PESEditor CRUD smoke\\n\\nmode=${label}\\nrevision=1\\n`;
  const v2 = `# PESEditor CRUD smoke\\n\\nmode=${label}\\nrevision=2\\n`;
  const upload = async (token: string, content: string) =>
    hubRequest(token, uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: content,
    });
  const read = async (token: string) => {
    const response = await hubRequest(
      token,
      `https://huggingface.co/${repoId}/resolve/main/README.md?download=true`,
    );
    if (!response.ok) throw new Error(`file_read_http_${response.status}`);
    return response.text();
  };

  let createFilePassed = false;
  let readFilePassed = false;
  let updateFilePassed = false;
  let readUpdatedFilePassed = false;
  const createFile = await upload(writeToken, v1);
  if (!createFile.ok) {
    const detail = (await createFile.text()).slice(0, 400);
    await deleteSmokeRepo(deleteToken, repoName, namespace, repoId);
    throw new Error(`file_create_http_${createFile.status}:${detail}`);
  }
  createFilePassed = true;

  try {
    const readV1 = await read(readToken);
    if (!readV1.includes('revision=1')) throw new Error('read_after_create_mismatch');
    readFilePassed = true;

    const updateFile = await upload(writeToken, v2);
    if (!updateFile.ok) {
      throw new Error(`file_update_http_${updateFile.status}:${(await updateFile.text()).slice(0, 400)}`);
    }
    updateFilePassed = true;

    const readV2 = await read(readToken);
    if (!readV2.includes('revision=2')) throw new Error('read_after_update_mismatch');
    readUpdatedFilePassed = true;
  } catch (error) {
    await deleteSmokeRepo(deleteToken, repoName, namespace, repoId);
    throw error;
  }

  await deleteSmokeRepo(deleteToken, repoName, namespace, repoId);
  return {
    status: 'passed',
    repoId,
    createRepo: true,
    createFile: createFilePassed,
    readFile: readFilePassed,
    updateFile: updateFilePassed,
    readUpdatedFile: readUpdatedFilePassed,
    deleteRepo: true,
  };
}

async function deleteSmokeRepo(
  token: string,
  repoName: string,
  namespace: string,
  repoId: string,
) {
  const deletion = await hubRequest(
    token,
    'https://huggingface.co/api/repos/delete',
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'model',
        name: repoName,
        organization: namespace,
      }),
    },
  );
  if (!deletion.ok) {
    throw new Error(
      `repo_delete_http_${deletion.status}:${(await deletion.text()).slice(0, 400)};repoId=${repoId}`,
    );
  }
}

export async function POST(request: NextRequest) {
  const oauthToken = request.cookies.get('hf_oauth_access_token')?.value;
  const patToken = process.env.HF_TOKEN ?? process.env.HUGGING_FACE_TOKEN;
  const payload = (await request.json().catch(() => ({}))) as { mode?: string };
  const mode = payload.mode ?? 'combined';

  if (!['oauth', 'token', 'combined'].includes(mode)) {
    return NextResponse.json({ error: 'mode_must_be_oauth_token_or_combined' }, { status: 400 });
  }
  if ((mode === 'oauth' || mode === 'combined') && !oauthToken) {
    return NextResponse.json({ status: 'blocked', reason: 'oauth_not_connected', next: '/api/huggingface/oauth/start' }, { status: 412 });
  }
  if ((mode === 'token' || mode === 'combined') && !patToken) {
    return NextResponse.json({ status: 'blocked', reason: 'HF_TOKEN_not_configured_in_vercel' }, { status: 412 });
  }

  try {
    if (mode === 'oauth' && oauthToken) {
      const user = await identity(oauthToken);
      const result = await runCrud(oauthToken, oauthToken, oauthToken, oauthToken, user.name ?? '', 'oauth');
      return NextResponse.json({ mode, username: user.name, result });
    }
    if (mode === 'token' && patToken) {
      const user = await identity(patToken);
      const result = await runCrud(patToken, patToken, patToken, patToken, user.name ?? '', 'token');
      return NextResponse.json({ mode, username: user.name, result });
    }
    if (mode === 'combined' && oauthToken && patToken) {
      const [oauthUser, patUser] = await Promise.all([identity(oauthToken), identity(patToken)]);
      if (!oauthUser.name || oauthUser.name !== patUser.name) {
        return NextResponse.json(
          { status: 'blocked', reason: 'oauth_and_hf_token_must_belong_to_same_hugging_face_user', oauthUser: oauthUser.name, tokenUser: patUser.name },
          { status: 409 },
        );
      }
      const result = await runCrud(oauthToken, patToken, oauthToken, patToken, oauthUser.name, 'combined');
      return NextResponse.json({
        mode,
        username: oauthUser.name,
        identityMatches: true,
        sequence: 'OAuth creates repository; HF_TOKEN writes file; OAuth reads; HF_TOKEN updates; OAuth reads update; HF_TOKEN deletes repository.',
        result,
      });
    }
  } catch (error) {
    return NextResponse.json(
      { status: 'failed', mode, error: error instanceof Error ? error.message : 'unknown_hub_error' },
      { status: 502 },
    );
  }
  return NextResponse.json({ status: 'failed', reason: 'credentials_unavailable' }, { status: 412 });
}
