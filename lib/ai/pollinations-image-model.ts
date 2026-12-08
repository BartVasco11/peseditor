import type { ImageModelV2 } from '@ai-sdk/provider';

const DEFAULT_SIZE = { width: 1024, height: 1024 };
const MAX_PROMPT_LENGTH = 2048;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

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

export const pollinationsImageModel: ImageModelV2 = {
  specificationVersion: 'v2',
  provider: 'pollinations',
  modelId: 'sana',
  maxImagesPerCall: 1,
  async doGenerate({ prompt, n, size, seed, abortSignal }) {
    if (n !== 1) {
      throw new Error('Pollinations image generation supports one image per request.');
    }

    if (!prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
      throw new Error(`Image prompts must contain 1 to ${MAX_PROMPT_LENGTH} characters.`);
    }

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
      headers: { Accept: 'image/*' },
      cache: 'no-store',
      signal: abortSignal,
    });

    if (!response.ok) {
      throw new Error(`Free image provider returned HTTP ${response.status}.`);
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.startsWith('image/')) {
      throw new Error('Free image provider returned an invalid response type.');
    }

    const image = new Uint8Array(await response.arrayBuffer());
    if (image.byteLength === 0 || image.byteLength > MAX_IMAGE_BYTES) {
      throw new Error('Free image provider returned an invalid image size.');
    }

    return {
      images: [image],
      warnings: [],
      response: {
        timestamp: new Date(),
        modelId: 'sana',
        headers: Object.fromEntries(response.headers.entries()),
      },
    };
  },
};
