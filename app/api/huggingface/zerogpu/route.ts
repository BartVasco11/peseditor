import { NextResponse } from 'next/server';
import { whoAmI } from '@huggingface/hub';
import { auth } from '@/app/(auth)/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const SPACE_NAME = 'peseditor-zerogpu-inference';
const MODEL_ID = 'Qwen/Qwen3-4B-Instruct-2507';
const SMOKE_PROMPT = 'Responda exatamente com PESEDITOR_ZERO_GPU_OK, sem pontuação ou explicações.';

type ZeroGpuQuota = {
  available: boolean;
  base?: number;
  remaining?: number;
  resetsAt?: string | null;
  overquotaUsed?: number | null;
  httpStatus?: number;
  fields?: string[];
  runsCount?: number;
  runsType?: string;
};

async function getZeroGpuQuota(token: string): Promise<ZeroGpuQuota> {
  try {
    const response = await fetch('https://huggingface.co/api/spaces/zero-gpu/quota', {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { available: false, httpStatus: response.status };
    const quota = await response.json() as Record<string, unknown>;
    const rawRemaining =
      quota.remaining ??
      quota.current ??
      quota.remaining_seconds ??
      quota.remainingSeconds ??
      quota.quota_remaining;
    const remaining =
      typeof rawRemaining === 'number'
        ? rawRemaining
        : typeof rawRemaining === 'string' && rawRemaining.trim() !== ''
          ? Number(rawRemaining)
          : undefined;
    const rawBase = quota.base ?? quota.base_seconds ?? quota.baseSeconds;
    const base =
      typeof rawBase === 'number'
        ? rawBase
        : typeof rawBase === 'string' && rawBase.trim() !== ''
          ? Number(rawBase)
          : undefined;
    return {
      available: typeof remaining === 'number' && Number.isFinite(remaining),
      base: typeof base === 'number' && Number.isFinite(base) ? base : undefined,
      remaining: typeof remaining === 'number' && Number.isFinite(remaining) ? remaining : undefined,
      resetsAt: (quota.resets_at ?? quota.resetsAt ?? null) as string | null,
      overquotaUsed: (quota.overquota_used ?? quota.overquotaUsed ?? null) as number | null,
      fields: Object.keys(quota),
      runsCount: Array.isArray(quota.runs) ? quota.runs.length : typeof quota.runs === 'number' ? quota.runs : undefined,
      runsType: Array.isArray(quota.runs) ? 'array' : typeof quota.runs,
    };
  } catch {
    return { available: false };
  }
}

async function getContext() {
  const session = await auth();
  if (!session?.user) {
    return { response: NextResponse.json({ status: 'blocked', reason: 'peseditor_auth_required' }, { status: 401 }) };
  }

  const token = process.env.HF_TOKEN ?? process.env.HUGGING_FACE_TOKEN;
  if (!token) {
    return { response: NextResponse.json({ status: 'blocked', reason: 'HF_TOKEN_not_configured' }, { status: 412 }) };
  }

  const user = await whoAmI({ accessToken: token });
  const repoId = `${user.name}/${SPACE_NAME}`;
  const spaceHost = `${user.name.toLowerCase()}-${SPACE_NAME}.hf.space`;
  const metadataResponse = await fetch(`https://huggingface.co/api/spaces/${repoId}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });

  if (!metadataResponse.ok) {
    return {
      response: NextResponse.json({
        status: metadataResponse.status === 404 ? 'not_provisioned' : 'error',
        repoId,
        httpStatus: metadataResponse.status,
      }, { status: metadataResponse.status === 404 ? 404 : 502 }),
    };
  }

  const metadata = await metadataResponse.json() as {
    id?: string;
    private?: boolean;
    author?: string;
  };

  if (metadata.id?.toLowerCase() !== repoId.toLowerCase()
      || metadata.author?.toLowerCase() !== user.name.toLowerCase()
      || metadata.private !== true) {
    return {
      response: NextResponse.json({ status: 'blocked', reason: 'space_identity_or_visibility_mismatch' }, { status: 409 }),
    };
  }

  const runtimeResponse = await fetch(`https://huggingface.co/api/spaces/${repoId}/runtime`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!runtimeResponse.ok) {
    return {
      response: NextResponse.json({
        status: 'runtime_unavailable',
        repoId,
        httpStatus: runtimeResponse.status,
      }, { status: 502 }),
    };
  }
  const runtime = await runtimeResponse.json() as {
    stage?: string;
    hardware?: string;
    requestedHardware?: string;
  };

  const quota = await getZeroGpuQuota(token);
  return { token, userName: user.name, repoId, spaceHost, runtime, quota };
}

export async function GET() {
  try {
    const context = await getContext();
    if ('response' in context) return context.response;

    return NextResponse.json({
      status: context.runtime.stage === 'RUNNING' ? 'running' : 'building',
      repoId: context.repoId,
      spaceUrl: `https://huggingface.co/spaces/${context.repoId}`,
      runtime: context.runtime,
      modelId: MODEL_ID,
      hardware: context.runtime.hardware ?? context.runtime.requestedHardware ?? 'zero-a10g',
      quota: context.quota,
    });
  } catch (error) {
    return NextResponse.json({
      status: 'failed',
      error: error instanceof Error ? error.message : 'space_status_failed',
    }, { status: 502 });
  }
}

function parseCompletedOutput(sse: string): string {
  const blocks = sse.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    if (!data) continue;
    if (event === 'error') {
      const detail =
        data === 'null'
          ? 'sem detalhes; verifique a cota GPU diária e o limite diário de chamadas ZeroGPU.'
          : data.slice(0, 500);
      throw new Error(`gradio_generation_error:${detail}`);
    }
    if (event === 'complete') {
      const parsed = JSON.parse(data) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === 'string') return parsed[0];
      if (typeof parsed === 'string') return parsed;
      throw new Error('gradio_completed_without_text_output');
    }
  }
  throw new Error('gradio_stream_missing_complete_event');
}

export async function POST() {
  const startedAt = Date.now();
  try {
    const context = await getContext();
    if ('response' in context) return context.response;

    if (context.runtime.stage !== 'RUNNING') {
      return NextResponse.json({
        status: 'not_ready',
        repoId: context.repoId,
        runtime: context.runtime,
        message: 'Aguarde o Space concluir o build e atingir RUNNING antes de executar a inferência.',
      }, { status: 409 });
    }
    if (context.quota.available && (context.quota.remaining ?? 0) <= 0) {
      return NextResponse.json({
        status: 'quota_exhausted',
        repoId: context.repoId,
        quota: context.quota,
        message: 'A cota gratuita ZeroGPU está esgotada. O serviço pode voltar a funcionar quando a cota for renovada.',
      }, { status: 429 });
    }

    const baseUrl = `https://${context.spaceHost}`;
    const headers = {
      Authorization: `Bearer ${context.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    const submit = await fetch(`${baseUrl}/gradio_api/call/predict`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ data: [SMOKE_PROMPT, '[]', 48] }),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });

    const submitBody = await submit.json().catch(() => ({})) as { event_id?: string; error?: string };
    if (!submit.ok || !submitBody.event_id) {
      throw new Error(`gradio_submit_http_${submit.status}:${submitBody.error ?? 'event_id_missing'}`);
    }

    const resultResponse = await fetch(
      `${baseUrl}/gradio_api/call/predict/${encodeURIComponent(submitBody.event_id)}`,
      {
        headers: { Authorization: `Bearer ${context.token}`, Accept: 'text/event-stream' },
        cache: 'no-store',
        signal: AbortSignal.timeout(55_000),
      },
    );

    if (!resultResponse.ok) {
      const detail = await resultResponse.text().catch(() => '');
      throw new Error(`gradio_result_http_${resultResponse.status}:${detail.slice(0, 500)}`);
    }

    const sse = await resultResponse.text();
    const output = parseCompletedOutput(sse);
    const responseMs = Date.now() - startedAt;
    if (!output.trim()) throw new Error('model_returned_empty_output');

    return NextResponse.json({
      status: 'passed',
      repoId: context.repoId,
      modelId: MODEL_ID,
      inference: 'real_zero_gpu_generation',
      output: output.trim().slice(0, 2000),
      markerMatched: output.includes('PESEDITOR_ZERO_GPU_OK'),
      responseMs,
      runtime: context.runtime,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'zerogpu_inference_failed';
    return NextResponse.json({
      status: 'failed',
      error: message.slice(0, 1200),
      responseMs: Date.now() - startedAt,
    }, { status: 502 });
  }
}
