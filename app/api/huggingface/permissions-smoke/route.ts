import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { createRepo, deleteRepo, whoAmI } from '@huggingface/hub';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type HubPayload = Record<string, any>;

async function identity(accessToken: string): Promise<string> {
  const user = await whoAmI({ accessToken });
  return user.name;
}

async function hubRequest(token: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('Accept', 'application/json');
  headers.set('User-Agent', 'PESEditor-Hub-Permissions-Smoke/1.0');
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return fetch(`https://huggingface.co${path}`, { ...init, headers, cache: 'no-store' });
}

async function payloadOf(response: Response): Promise<HubPayload> {
  return (await response.json().catch(() => ({}))) as HubPayload;
}

function failStep(name: string, status: number, body: unknown) {
  return { name, status: 'failed', httpStatus: status, detail: body };
}

async function collectionSmoke(createToken: string, readToken: string, writeToken: string, deleteToken: string, namespace: string) {
  const suffix = randomUUID().slice(0, 8);
  const title = `PESEditor permission smoke ${suffix}`;
  let slug = '';
  const steps: Record<string, unknown> = {};
  try {
    const created = await hubRequest(createToken, '/api/collections', {
      method: 'POST',
      body: JSON.stringify({ namespace, title, description: 'Temporary PESEditor permission validation.', private: true }),
    });
    const createdBody = await payloadOf(created);
    if (!created.ok) return { status: 'failed', steps: { create: failStep('create', created.status, createdBody) } };
    slug = String(createdBody.slug ?? createdBody.collection?.slug ?? createdBody.collection?.id ?? '');
    if (!slug) return { status: 'failed', steps: { create: { status: 'failed', reason: 'collection_slug_missing', response: createdBody } } };
    const slugPart = slug.includes('/') ? slug.split('/').pop() as string : slug;
    const path = `/api/collections/${encodeURIComponent(namespace)}/${encodeURIComponent(slugPart)}`;

    const read1 = await hubRequest(readToken, path);
    const read1Body = await payloadOf(read1);
    steps.create = { status: 'passed', slug };
    steps.read = read1.ok ? { status: 'passed' } : failStep('read', read1.status, read1Body);
    if (!read1.ok) throw new Error(`collection_read_http_${read1.status}`);

    const updatedTitle = `${title} updated`;
    const update = await hubRequest(writeToken, path, {
      method: 'PATCH',
      body: JSON.stringify({ title: updatedTitle, description: 'Updated by PESEditor permission validation.' }),
    });
    const updateBody = await payloadOf(update);
    steps.update = update.ok ? { status: 'passed' } : failStep('update', update.status, updateBody);
    if (!update.ok) throw new Error(`collection_update_http_${update.status}`);

    const read2 = await hubRequest(readToken, path);
    const read2Body = await payloadOf(read2);
    const readText = JSON.stringify(read2Body);
    steps.readUpdated = read2.ok && readText.includes(updatedTitle)
      ? { status: 'passed' }
      : failStep('readUpdated', read2.status, read2Body);
    if (!read2.ok || !readText.includes(updatedTitle)) throw new Error('collection_updated_value_mismatch');

    const deleted = await hubRequest(deleteToken, path, { method: 'DELETE' });
    const deletedBody = await payloadOf(deleted);
    steps.delete = deleted.ok ? { status: 'passed' } : failStep('delete', deleted.status, deletedBody);
    if (!deleted.ok) throw new Error(`collection_delete_http_${deleted.status}`);

    const verify = await hubRequest(readToken, path);
    steps.verifyDeleted = verify.status === 404
      ? { status: 'passed' }
      : { status: 'failed', httpStatus: verify.status };
    if (verify.status !== 404) throw new Error(`collection_still_exists_http_${verify.status}`);
    return { status: 'passed', slug, steps };
  } catch (error) {
    if (slug) {
      const slugPart = slug.includes('/') ? slug.split('/').pop() as string : slug;
      await hubRequest(deleteToken, `/api/collections/${encodeURIComponent(namespace)}/${encodeURIComponent(slugPart)}`, { method: 'DELETE' }).catch(() => undefined);
    }
    return { status: 'failed', slug: slug || undefined, error: error instanceof Error ? error.message : 'collection_smoke_failed', steps };
  }
}

async function webhookSmoke(createToken: string, readToken: string, writeToken: string, deleteToken: string, namespace: string) {
  const suffix = randomUUID().slice(0, 8);
  const originalUrl = `https://example.com/peseditor-hf-smoke/${suffix}`;
  const updatedUrl = `https://example.org/peseditor-hf-smoke/${suffix}`;
  const watched = [{ type: 'model', name: 'gpt2' }];
  const steps: Record<string, unknown> = {};
  let webhookId = '';
  try {
    const created = await hubRequest(createToken, '/api/settings/webhooks', {
      method: 'POST',
      body: JSON.stringify({ watched, domains: ['repo'], url: originalUrl }),
    });
    const createdBody = await payloadOf(created);
    if (!created.ok) return { status: 'failed', steps: { create: failStep('create', created.status, createdBody) } };
    webhookId = String(createdBody.id ?? createdBody.webhook?.id ?? '');
    if (!webhookId) return { status: 'failed', steps: { create: { status: 'failed', reason: 'webhook_id_missing', response: createdBody } } };
    const path = `/api/settings/webhooks/${encodeURIComponent(webhookId)}`;
    steps.create = { status: 'passed', webhookId };

    const read1 = await hubRequest(readToken, path);
    const read1Body = await payloadOf(read1);
    steps.read = read1.ok ? { status: 'passed' } : failStep('read', read1.status, read1Body);
    if (!read1.ok) throw new Error(`webhook_read_http_${read1.status}`);

    const update = await hubRequest(writeToken, path, {
      method: 'POST',
      body: JSON.stringify({ watched, domains: ['repo', 'discussion'], url: updatedUrl }),
    });
    const updateBody = await payloadOf(update);
    steps.update = update.ok ? { status: 'passed' } : failStep('update', update.status, updateBody);
    if (!update.ok) throw new Error(`webhook_update_http_${update.status}`);

    const read2 = await hubRequest(readToken, path);
    const read2Body = await payloadOf(read2);
    const read2Text = JSON.stringify(read2Body);
    steps.readUpdated = read2.ok && read2Text.includes(updatedUrl)
      ? { status: 'passed' }
      : failStep('readUpdated', read2.status, read2Body);
    if (!read2.ok || !read2Text.includes(updatedUrl)) throw new Error('webhook_updated_value_mismatch');

    const deleted = await hubRequest(deleteToken, path, { method: 'DELETE' });
    const deletedBody = await payloadOf(deleted);
    steps.delete = deleted.ok ? { status: 'passed' } : failStep('delete', deleted.status, deletedBody);
    if (!deleted.ok) throw new Error(`webhook_delete_http_${deleted.status}`);

    const verify = await hubRequest(readToken, path);
    steps.verifyDeleted = verify.status === 404
      ? { status: 'passed' }
      : { status: 'failed', httpStatus: verify.status };
    if (verify.status !== 404) throw new Error(`webhook_still_exists_http_${verify.status}`);
    return { status: 'passed', webhookId, steps };
  } catch (error) {
    if (webhookId) {
      await hubRequest(deleteToken, `/api/settings/webhooks/${encodeURIComponent(webhookId)}`, { method: 'DELETE' }).catch(() => undefined);
    }
    return { status: 'failed', webhookId: webhookId || undefined, error: error instanceof Error ? error.message : 'webhook_smoke_failed', steps };
  }
}

async function discussionSmoke(createToken: string, readToken: string, deleteToken: string, namespace: string) {
  const suffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const repoName = `pes-permission-smoke-${suffix}`;
  const repoId = `${namespace}/${repoName}`;
  let repoCreated = false;
  let discussionNum = '';
  const steps: Record<string, unknown> = {};
  try {
    await createRepo({ repo: { type: 'model', name: repoId }, accessToken: createToken, private: true });
    repoCreated = true;
    steps.createRepo = { status: 'passed', repoId };

    const basePath = `/api/models/${encodeURIComponent(namespace)}/${encodeURIComponent(repoName)}/discussions`;
    const created = await hubRequest(createToken, basePath, {
      method: 'POST',
      body: JSON.stringify({
        title: `PESEditor permission smoke ${suffix}`,
        description: 'Temporary discussion used to validate the write-discussions permission.',
        pullRequest: false,
      }),
    });
    const createdBody = await payloadOf(created);
    if (!created.ok) {
      steps.createDiscussion = failStep('createDiscussion', created.status, createdBody);
      throw new Error(`discussion_create_http_${created.status}`);
    }
    discussionNum = String(createdBody.num ?? createdBody.discussion?.num ?? createdBody.id ?? '');
    if (!discussionNum) throw new Error('discussion_number_missing');
    steps.createDiscussion = { status: 'passed', discussionNum };

    const discussionPath = `${basePath}/${encodeURIComponent(discussionNum)}`;
    const read = await hubRequest(readToken, discussionPath);
    const readBody = await payloadOf(read);
    steps.readDiscussion = read.ok ? { status: 'passed' } : failStep('readDiscussion', read.status, readBody);
    if (!read.ok) throw new Error(`discussion_read_http_${read.status}`);

    const deleted = await hubRequest(deleteToken, discussionPath, { method: 'DELETE' });
    const deletedBody = await payloadOf(deleted);
    steps.deleteDiscussion = deleted.ok ? { status: 'passed' } : failStep('deleteDiscussion', deleted.status, deletedBody);
    if (!deleted.ok) throw new Error(`discussion_delete_http_${deleted.status}`);

    const verify = await hubRequest(readToken, discussionPath);
    // The Hub may return 410 Gone for a deleted discussion instead of 404.
    // Both responses confirm that the discussion is no longer retrievable.
    const discussionGone = verify.status === 404 || verify.status === 410;
    steps.verifyDeleted = discussionGone
      ? { status: 'passed', httpStatus: verify.status, meaning: verify.status === 410 ? 'gone' : 'not_found' }
      : { status: 'failed', httpStatus: verify.status };
    if (!discussionGone) throw new Error(`discussion_still_exists_http_${verify.status}`);
    return { status: 'passed', repoId, discussionNum, steps };
  } catch (error) {
    return { status: 'failed', repoId, discussionNum: discussionNum || undefined, error: error instanceof Error ? error.message : 'discussion_smoke_failed', steps };
  } finally {
    if (repoCreated) {
      try {
        await deleteRepo({ repo: repoId, accessToken: deleteToken });
        steps.deleteTemporaryRepo = { status: 'passed' };
      } catch (error) {
        steps.deleteTemporaryRepo = { status: 'failed', error: error instanceof Error ? error.message : 'repo_cleanup_failed' };
      }
    }
  }
}

async function permissionCheck(token: string, path: string, method: string, permission: string) {
  try {
    const response = await hubRequest(token, path, { method });
    const body = await payloadOf(response);
    const explicitDeny = body.access === false || body.allowed === false || body.authorized === false;
    return {
      status: response.ok && !explicitDeny ? 'granted' : response.status === 403 || explicitDeny ? 'denied' : 'error',
      httpStatus: response.status,
      detail: body,
      permission,
    };
  } catch (error) {
    return { status: 'error', permission, error: error instanceof Error ? error.message : 'permission_check_failed' };
  }
}

async function runSuite(createToken: string, readToken: string, writeToken: string, deleteToken: string, namespace: string) {
  const [collections, webhooks, discussions] = await Promise.all([
    collectionSmoke(createToken, readToken, writeToken, deleteToken, namespace),
    webhookSmoke(createToken, readToken, writeToken, deleteToken, namespace),
    discussionSmoke(createToken, readToken, deleteToken, namespace),
  ]);

  const [jobsRead, jobsWrite, endpointsRead, endpointsWrite, endpointsInfer] = await Promise.all([
    permissionCheck(readToken, `/api/jobs/${encodeURIComponent(namespace)}/auth-check/read`, 'POST', 'jobs.read'),
    permissionCheck(writeToken, `/api/jobs/${encodeURIComponent(namespace)}/auth-check/write`, 'POST', 'jobs.write'),
    permissionCheck(readToken, `/api/inference-endpoints/${encodeURIComponent(namespace)}/auth-check/read`, 'POST', 'endpoints.read'),
    permissionCheck(writeToken, `/api/inference-endpoints/${encodeURIComponent(namespace)}/auth-check/write`, 'POST', 'endpoints.write'),
    permissionCheck(writeToken, `/api/inference-endpoints/${encodeURIComponent(namespace)}/auth-check/infer`, 'POST', 'endpoints.infer'),
  ]);

  const permissions = { jobs: { read: jobsRead, write: jobsWrite }, endpoints: { read: endpointsRead, write: endpointsWrite, infer: endpointsInfer } };
  const allPassed = [collections, webhooks, discussions].every((item) => item.status === 'passed')
    && [jobsRead, jobsWrite, endpointsRead, endpointsWrite, endpointsInfer].every((item) => item.status === 'granted');
  return { status: allPassed ? 'passed' : 'partial', namespace, resources: { collections, webhooks, discussions, permissions } };
}

export async function POST(request: NextRequest) {
  const oauthToken = request.cookies.get('hf_oauth_access_token')?.value;
  const patToken = process.env.HF_TOKEN ?? process.env.HUGGING_FACE_TOKEN;
  const payload = (await request.json().catch(() => ({}))) as { mode?: string };
  const mode = payload.mode ?? 'oauth';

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
      const result = await runSuite(oauthToken, oauthToken, oauthToken, oauthToken, username);
      return NextResponse.json({ mode, username, result });
    }
    if (mode === 'token' && patToken) {
      const username = await identity(patToken);
      const result = await runSuite(patToken, patToken, patToken, patToken, username);
      return NextResponse.json({ mode, username, result });
    }
    if (mode === 'combined' && oauthToken && patToken) {
      const [oauthUser, patUser] = await Promise.all([identity(oauthToken), identity(patToken)]);
      if (!oauthUser || oauthUser !== patUser) {
        return NextResponse.json({ status: 'blocked', reason: 'oauth_and_hf_token_must_belong_to_same_hugging_face_user', oauthUser, tokenUser: patUser }, { status: 409 });
      }
      const result = await runSuite(oauthToken, oauthToken, patToken, patToken, oauthUser);
      return NextResponse.json({
        mode,
        username: oauthUser,
        identityMatches: true,
        sequence: 'OAuth creates and reads; HF_TOKEN updates and deletes; both credentials are checked for Jobs and Inference Endpoints permissions.',
        result,
      });
    }
  } catch (error) {
    return NextResponse.json({ status: 'failed', mode, error: error instanceof Error ? error.message : 'unknown_hub_error' }, { status: 502 });
  }
  return NextResponse.json({ status: 'failed', reason: 'credentials_unavailable' }, { status: 412 });
}
