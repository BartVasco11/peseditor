import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getProviderCooldownMs,
  parseRetryAfterMs,
  ProviderCooldownRegistry,
  VectorProviderHttpError,
} from '../lib/ai/provider-health';

test('classifies provider cooldowns by HTTP status', () => {
  assert.equal(getProviderCooldownMs(402), 6 * 60 * 60 * 1000);
  assert.equal(getProviderCooldownMs(429), 5 * 60 * 1000);
  assert.equal(getProviderCooldownMs(429, 120_000), 120_000);
  assert.equal(getProviderCooldownMs(401), 30 * 60 * 1000);
  assert.equal(getProviderCooldownMs(403), 30 * 60 * 1000);
  assert.equal(getProviderCooldownMs(503), 60_000);
  assert.equal(getProviderCooldownMs(null), 30_000);
});

test('parses Retry-After seconds and HTTP dates with a bounded maximum', () => {
  const now = 1_000_000;
  assert.equal(parseRetryAfterMs('120', now), 120_000);
  assert.equal(
    parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now),
    90_000,
  );
  assert.equal(parseRetryAfterMs('3600', now), 15 * 60 * 1000);
  assert.equal(parseRetryAfterMs(null, now), null);
});

test('cooldown registry blocks only the failed provider and expires correctly', () => {
  const registry = new ProviderCooldownRegistry();
  const now = 10_000;
  assert.equal(registry.canCall('jina', now), true);
  const cooldown = registry.recordFailure('jina', 402, null, now);
  assert.equal(cooldown, 6 * 60 * 60 * 1000);
  assert.equal(registry.canCall('jina', now + cooldown - 1), false);
  assert.equal(registry.canCall('jina', now + cooldown), true);
  assert.equal(registry.canCall('cohere', now), true);
});

test('provider HTTP errors expose status without response-body details', () => {
  const error = new VectorProviderHttpError(402, null);
  assert.equal(error.status, 402);
  assert.equal(error.message, 'Vector provider request failed with HTTP 402');
});
