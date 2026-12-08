import type { ImageModelV2 } from '@ai-sdk/provider';

const DEFAULT_SIZE = { width: 1024, height: 1024 };
const MAX_PROMPT_LENGTH = 2048;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_CLOUDFLARE_RESPONSE_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024 * 1024;
const CLOUDFLARE_MODEL = '@cf/black-forest-labs/flux-1-schnell';

function getDimensions(size: `${number}x${number}` | undefined) {
  if (!size) return DEFAULT_SIZE;

  const [rawWidth, rawHeight] = size.split('x');
  const width = Number(rawWidth);
  const height = Number(rawHeight);

  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 256 ||
    height < 256 ||
    width > 2048 ||
    height > 2048
  ) {
    throw new Error('Image dimensions must be between 256 and 2048 pixels.');
  }

  return { width, height };
}

async function readBodyWithLimit(response: Response, maxBytes: number) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('Image provider response exceeded the maximum allowed size.');
  }

  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Image provider response exceeded the maximum allowed size.');
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body;
}


function createRequestSignal(
  abortSignal: AbortSignal | undefined,
  timeoutMs: number,
) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return abortSignal
    ? AbortSignal.any([abortSignal, timeoutSignal])
    : timeoutSignal;
}

function decodeBase64(value: string) {
  if (value.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3)) {
    throw new Error('Cloudflare Workers AI returned an image that is too large.');
  }

  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function generateWithCloudflare({
  prompt,
  seed,
  abortSignal,
}: {
  prompt: string;
  seed: number | undefined;
  abortSignal: AbortSignal | undefined;
}) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;

  if (!accountId || !apiToken || !/^[a-f0-9]{32}$/i.test(accountId)) {
    return null;
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${CLOUDFLARE_MODEL}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt,
          steps: 4,
          ...(seed === undefined ? {} : { seed }),
        }),
        cache: 'no-store',
        signal: createRequestSignal(abortSignal, 20_000),
      },
    );

    if (!response.ok) {
      console.warn(
        `Cloudflare Workers AI returned HTTP ${response.status}; using the free fallback provider.`,
      );
      return null;
    }

    const responseBody = await readBodyWithLimit(
      response,
      MAX_CLOUDFLARE_RESPONSE_BYTES,
    );
    const payload = JSON.parse(new TextDecoder().decode(responseBody)) as {
      success?: boolean;
      result?: { image?: string };
    };
    const base64 = payload.result?.image;

    if (!payload.success || !base64) {
      console.warn(
        'Cloudflare Workers AI returned no image; using the free fallback provider.',
      );
      return null;
    }

    const image = decodeBase64(base64);
    if (image.byteLength === 0 || image.byteLength > MAX_IMAGE_BYTES) {
      console.warn(
        'Cloudflare Workers AI returned an invalid image size; using the free fallback provider.',
      );
      return null;
    }

    return { image, modelId: 'flux-1-schnell' };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    console.warn(
      'Cloudflare Workers AI request failed; using the free fallback provider.',
    );
    return null;
  }
}

async function generateWithPollinations({
  prompt,
  seed,
  size,
  abortSignal,
}: {
  prompt: string;
  seed: number | undefined;
  size: `${number}x${number}` | undefined;
  abortSignal: AbortSignal | undefined;
}) {
  const { width, height } = getDimensions(size);
  const url = new URL(
    `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}`,
  );
  url.searchParams.set('width', String(width));
  url.searchParams.set('height', String(height));
  url.searchParams.set('nologo', 'true');

  if (seed !== undefined) {
    url.searchParams.set('seed', String(seed));
  }

  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'image/jpeg' },
    cache: 'no-store',
    signal: createRequestSignal(abortSignal, 45_000),
  });

  if (!response.ok) {
    throw new Error(
      `Free image provider is temporarily unavailable (HTTP ${response.status}).`,
    );
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.startsWith('image/jpeg')) {
    throw new Error('Free fallback provider returned an unsupported image format.');
  }

  const image = await readBodyWithLimit(response, MAX_IMAGE_BYTES);
  if (image.byteLength === 0) {
    throw new Error('Free fallback provider returned an empty image.');
  }

  return { image, modelId: 'sana' };
}

export const pollinationsImageModel: ImageModelV2 = {
  specificationVersion: 'v2',
  provider: 'free-image-providers',
  modelId: 'cloudflare-flux-1-schnell-with-pollinations-fallback',
  maxImagesPerCall: 1,
  async doGenerate({ prompt, n, size, seed, abortSignal }) {
    if (n !== 1) {
      throw new Error('Image generation supports one image per request.');
    }

    if (!prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
      throw new Error(`Image prompts must contain 1 to ${MAX_PROMPT_LENGTH} characters.`);
    }

    const generated =
      (await generateWithCloudflare({ prompt, seed, abortSignal })) ??
      (await generateWithPollinations({ prompt, seed, size, abortSignal }));

    return {
      images: [generated.image],
      warnings: [],
      response: {
        timestamp: new Date(),
        modelId: generated.modelId,
        headers: undefined,
      },
    };
  },
};
