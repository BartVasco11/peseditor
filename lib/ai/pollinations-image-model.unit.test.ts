import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { pollinationsImageModel } from './pollinations-image-model';

type MockContext = {
  timeoutDurations: number[];
  timeoutControllers: AbortController[];
  setFetch: (handler: typeof fetch) => void;
};

const originalFetch = globalThis.fetch;
const originalTimeoutDescriptor = Object.getOwnPropertyDescriptor(
  AbortSignal,
  'timeout',
);
const originalCloudflareAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const originalCloudflareApiToken = process.env.CLOUDFLARE_API_TOKEN;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function waitForAbort(signal: AbortSignal | null | undefined) {
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) {
      reject(
        new Error('Expected the provider request to receive an abort signal.'),
      );
      return;
    }

    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

function mockTimeoutSignals(): MockContext {
  const timeoutDurations: number[] = [];
  const timeoutControllers: AbortController[] = [];

  Object.defineProperty(AbortSignal, 'timeout', {
    configurable: true,
    value: (milliseconds: number) => {
      timeoutDurations.push(milliseconds);
      const controller = new AbortController();
      timeoutControllers.push(controller);
      return controller.signal;
    },
  });

  return {
    timeoutDurations,
    timeoutControllers,
    setFetch: (handler) => {
      globalThis.fetch = handler;
    },
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;

  if (originalTimeoutDescriptor) {
    Object.defineProperty(AbortSignal, 'timeout', originalTimeoutDescriptor);
  }

  if (originalCloudflareAccountId === undefined) {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  } else {
    process.env.CLOUDFLARE_ACCOUNT_ID = originalCloudflareAccountId;
  }

  if (originalCloudflareApiToken === undefined) {
    delete process.env.CLOUDFLARE_API_TOKEN;
  } else {
    process.env.CLOUDFLARE_API_TOKEN = originalCloudflareApiToken;
  }
});

test('falls back to Pollinations when the Cloudflare request times out', async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'a'.repeat(32);
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';

  const context = mockTimeoutSignals();
  const cloudflareStarted = createDeferred<void>();
  let fetchCalls = 0;

  context.setFetch((async (_input, init) => {
    fetchCalls += 1;

    if (fetchCalls === 1) {
      cloudflareStarted.resolve();
      return waitForAbort(init?.signal);
    }

    return new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'image/jpeg' },
    });
  }) as typeof fetch);

  const generation = pollinationsImageModel.doGenerate({
    prompt: 'test image',
    n: 1,
    size: undefined,
    aspectRatio: undefined,
    seed: undefined,
    providerOptions: {},
  });

  await cloudflareStarted.promise;
  context.timeoutControllers[0].abort(
    new DOMException('The operation timed out', 'TimeoutError'),
  );

  const result = await generation;

  assert.equal(fetchCalls, 2);
  assert.deepEqual(context.timeoutDurations, [20_000, 45_000]);
  assert.equal(result.response.modelId, 'sana');
  assert.deepEqual(Array.from(result.images[0] as Uint8Array), [1, 2, 3]);
});

test('rejects when the Pollinations fallback request times out', async () => {
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;

  const context = mockTimeoutSignals();
  const pollinationsStarted = createDeferred<void>();

  context.setFetch((async (_input, init) => {
    pollinationsStarted.resolve();
    return waitForAbort(init?.signal);
  }) as typeof fetch);

  const generation = pollinationsImageModel.doGenerate({
    prompt: 'test image',
    n: 1,
    size: undefined,
    aspectRatio: undefined,
    seed: undefined,
    providerOptions: {},
  });

  await pollinationsStarted.promise;
  context.timeoutControllers[0].abort(
    new DOMException('The operation timed out', 'TimeoutError'),
  );

  await assert.rejects(async () => await generation, /timed out/i);
  assert.deepEqual(context.timeoutDurations, [45_000]);
});

test('does not invoke Pollinations when the caller aborts the Cloudflare request', async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'a'.repeat(32);
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';

  const context = mockTimeoutSignals();
  const cloudflareStarted = createDeferred<void>();
  const callerController = new AbortController();
  let fetchCalls = 0;

  context.setFetch((async (_input, init) => {
    fetchCalls += 1;
    cloudflareStarted.resolve();
    return waitForAbort(init?.signal);
  }) as typeof fetch);

  const generation = pollinationsImageModel.doGenerate({
    prompt: 'test image',
    n: 1,
    size: undefined,
    aspectRatio: undefined,
    seed: undefined,
    providerOptions: {},
    abortSignal: callerController.signal,
  });

  await cloudflareStarted.promise;
  callerController.abort(new DOMException('Request cancelled', 'AbortError'));

  await assert.rejects(async () => await generation, /cancelled/i);
  assert.equal(fetchCalls, 1);
  assert.deepEqual(context.timeoutDurations, [20_000]);
});
