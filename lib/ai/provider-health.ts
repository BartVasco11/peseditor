export class VectorProviderHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | null,
  ) {
    super(`Vector provider request failed with HTTP ${status}`);
    this.name = 'VectorProviderHttpError';
  }
}

export function parseRetryAfterMs(
  value: string | null,
  now = Date.now(),
): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const retryAt = Number.isFinite(seconds)
    ? now + seconds * 1000
    : Date.parse(value);
  if (!Number.isFinite(retryAt)) return null;
  return Math.min(15 * 60 * 1000, Math.max(1000, retryAt - now));
}

export function getProviderCooldownMs(
  status: number | null,
  retryAfterMs: number | null = null,
) {
  if (status === 402) return 6 * 60 * 60 * 1000;
  if (status === 429) return Math.max(60_000, retryAfterMs ?? 5 * 60 * 1000);
  if (status === 401 || status === 403) return 30 * 60 * 1000;
  if (status !== null && status >= 500) return 60_000;
  return 30_000;
}

export class ProviderCooldownRegistry {
  private readonly cooldownUntil = new Map<string, number>();

  canCall(provider: string, now = Date.now()) {
    const until = this.cooldownUntil.get(provider);
    if (!until) return true;
    if (until <= now) {
      this.cooldownUntil.delete(provider);
      return true;
    }
    return false;
  }

  recordFailure(
    provider: string,
    status: number | null,
    retryAfterMs: number | null = null,
    now = Date.now(),
  ) {
    const cooldownMs = getProviderCooldownMs(status, retryAfterMs);
    this.cooldownUntil.set(provider, now + cooldownMs);
    return cooldownMs;
  }
}
