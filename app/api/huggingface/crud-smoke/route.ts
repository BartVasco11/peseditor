import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { createRepo, deleteRepo, uploadFiles, whoAmI } from '@huggingface/hub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function identity(accessToken: string): Promise<string> {
  const user = await whoAmI({ accessToken });
  return user.name;
}

async function deleteSmokeRepo(accessToken: string, repoId: string) {
  await deleteRepo({ repo: repoId, accessToken });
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
  let repoCreated = false;

  const read = async () => {
    const response = await fetch(
      `https://huggingface.co/${repoId}/resolve/main/README.md?download=true`,
      {
        headers: {
          Authorization: `Bearer ${readToken}`,
          'User-Agent': 'PESEditor-Hub-CRUD-Smoke/2.0',
        },
        cache: 'no-store',
      },
    );
    if (!response.ok) throw new Error(`file_read_http_${response.status}`);
    return response.text();
  };

  const upload = async (content: string, commitTitle: string) => {
    await uploadFiles({
      repo: repoId,
      accessToken: writeToken,
      commitTitle,
      files: [
        {
          path: 'README.md',
          content: new Blob([content], { type: 'text/markdown' }),
        },
      ],
    });
  };

  try {
    await createRepo({
      repo: { type: 'model', name: repoId },
      accessToken: createToken,
      private: true,
    });
    repoCreated = true;

    const v1 = `# PESEditor CRUD smoke\n\nmode=${label}\nrevision=1\n`;
    const v2 = `# PESEditor CRUD smoke\n\nmode=${label}\nrevision=2\n`;

    await upload(v1, 'PESEditor CRUD smoke: create README');
    const readV1 = await read();
    if (!readV1.includes('revision=1')) throw new Error('read_after_create_mismatch');

    await upload(v2, 'PESEditor CRUD smoke: update README');
    const readV2 = await read();
    if (!readV2.includes('revision=2')) throw new Error('read_after_update_mismatch');

    await deleteSmokeRepo(deleteToken, repoId);
    repoCreated = false;

    const afterDelete = await fetch(
      `https://huggingface.co/api/models/${repoId}`,
      {
        headers: {
          Authorization: `Bearer ${readToken}`,
          'User-Agent': 'PESEditor-Hub-CRUD-Smoke/2.0',
        },
        cache: 'no-store',
      },
    );
    if (afterDelete.status !== 404) {
      throw new Error(`repo_still_exists_after_delete_http_${afterDelete.status}`);
    }

    return {
      status: 'passed',
      repoId,
      createRepo: true,
      createFile: true,
      readFile: true,
      updateFile: true,
      readUpdatedFile: true,
      deleteRepo: true,
      verifyDeleted: true,
    };
  } catch (error) {
    if (repoCreated) {
      try {
        await deleteSmokeRepo(deleteToken, repoId);
      } catch (cleanupError) {
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : 'unknown_cleanup_error';
        throw new Error(`${error instanceof Error ? error.message : 'unknown_hub_error'};cleanup_failed:${cleanupMessage};repoId=${repoId}`);
      }
    }
    throw error;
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
      const username = await identity(oauthToken);
      const result = await runCrud(oauthToken, oauthToken, oauthToken, oauthToken, username, 'oauth');
      return NextResponse.json({ mode, username, result });
    }
    if (mode === 'token' && patToken) {
      const username = await identity(patToken);
      const result = await runCrud(patToken, patToken, patToken, patToken, username, 'token');
      return NextResponse.json({ mode, username, result });
    }
    if (mode === 'combined' && oauthToken && patToken) {
      const [oauthUser, patUser] = await Promise.all([identity(oauthToken), identity(patToken)]);
      if (!oauthUser || oauthUser !== patUser) {
        return NextResponse.json(
          { status: 'blocked', reason: 'oauth_and_hf_token_must_belong_to_same_hugging_face_user', oauthUser, tokenUser: patUser },
          { status: 409 },
        );
      }
      const result = await runCrud(oauthToken, patToken, oauthToken, patToken, oauthUser, 'combined');
      return NextResponse.json({
        mode,
        username: oauthUser,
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
