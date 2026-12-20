export type AttributeValue = number | string | boolean | null;

export type AttributeCapEvent = {
  attribute: string;
  alternativeValue: number;
  canonicalValue: number;
  persistedValue: number;
};

export type AttributeCapResult = {
  attributes: Record<string, AttributeValue>;
  events: AttributeCapEvent[];
};

export class CanonicalAttributeCapError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'canonical_attribute_missing'
      | 'canonical_attribute_not_numeric'
      | 'alternative_attribute_invalid',
    readonly attribute?: string,
  ) {
    super(message);
    this.name = 'CanonicalAttributeCapError';
  }
}

export function normalizeAttributeKey(value: string) {
  const normalized = value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/\([^)]*\)/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const aliases: Record<string, string> = {
    keeperskills: 'goalkeepingskills',
    goalkeepingskills: 'goalkeepingskills',
    responsiveness: 'response',
    response: 'response',
    shotpower: 'kickingpower',
    kickingpower: 'kickingpower',
  };
  return aliases[normalized] ?? normalized;
}

function numericValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Enforces the historical-peak ceiling for an alternative version.
 * Every numeric alternative value must have a numeric counterpart in the
 * canonical profile. Missing/null canonical values fail closed.
 */
export function capAttributesToCanonical(
  alternative: Record<string, unknown>,
  canonical: Record<string, unknown>,
): AttributeCapResult {
  const canonicalByKey = new Map<
    string,
    { originalKey: string; value: unknown }
  >();

  for (const [key, value] of Object.entries(canonical)) {
    const normalized = normalizeAttributeKey(key);
    if (!normalized) continue;
    if (canonicalByKey.has(normalized)) {
      throw new CanonicalAttributeCapError(
        `Canonical profile contains duplicate normalized attribute key: ${key}.`,
        'canonical_attribute_missing',
        key,
      );
    }
    canonicalByKey.set(normalized, { originalKey: key, value });
  }

  const attributes: Record<string, AttributeValue> = {};
  const events: AttributeCapEvent[] = [];

  for (const [key, originalValue] of Object.entries(alternative)) {
    const alternativeValue = numericValue(originalValue);

    if (alternativeValue === null) {
      if (
        originalValue === null ||
        typeof originalValue === 'string' ||
        typeof originalValue === 'boolean'
      ) {
        attributes[key] = originalValue as AttributeValue;
        continue;
      }

      throw new CanonicalAttributeCapError(
        `Alternative attribute has an unsupported value: ${key}.`,
        'alternative_attribute_invalid',
        key,
      );
    }

    const canonicalEntry = canonicalByKey.get(normalizeAttributeKey(key));
    if (!canonicalEntry) {
      throw new CanonicalAttributeCapError(
        `Canonical profile has no matching attribute for ${key}.`,
        'canonical_attribute_missing',
        key,
      );
    }

    const canonicalValue = numericValue(canonicalEntry.value);
    if (canonicalValue === null) {
      throw new CanonicalAttributeCapError(
        `Canonical attribute ${canonicalEntry.originalKey} is missing or non-numeric.`,
        'canonical_attribute_not_numeric',
        key,
      );
    }

    const persistedValue = Math.min(alternativeValue, canonicalValue);
    attributes[key] = persistedValue;

    if (persistedValue < alternativeValue) {
      events.push({
        attribute: key,
        alternativeValue,
        canonicalValue,
        persistedValue,
      });
    }
  }

  return { attributes, events };
}

export type PartialAttributeCapResult = {
  attributes: Record<string, AttributeValue>;
  events: AttributeCapEvent[];
  unresolvedAttributes: Record<string, AttributeValue>;
  unresolvedReasons: Record<string, string>;
};

/**
 * Persists a version even when individual canonical attributes are unavailable.
 * Unsafe numeric values are kept only in raw provenance/quarantine metadata,
 * never in attributes_json. Safe mapped values are capped at the canonical peak.
 */
export function capAttributesToCanonicalPartial(
  alternative: Record<string, unknown>,
  canonical: Record<string, unknown>,
): PartialAttributeCapResult {
  const canonicalByKey = new Map<
    string,
    { originalKey: string; value: unknown }
  >();
  const duplicateKeys = new Set<string>();

  for (const [key, value] of Object.entries(canonical)) {
    const normalized = normalizeAttributeKey(key);
    if (!normalized) continue;
    if (canonicalByKey.has(normalized)) {
      duplicateKeys.add(normalized);
      continue;
    }
    canonicalByKey.set(normalized, { originalKey: key, value });
  }

  const attributes: Record<string, AttributeValue> = {};
  const unresolvedAttributes: Record<string, AttributeValue> = {};
  const unresolvedReasons: Record<string, string> = {};
  const events: AttributeCapEvent[] = [];

  for (const [key, originalValue] of Object.entries(alternative)) {
    const alternativeValue = numericValue(originalValue);

    if (alternativeValue === null) {
      if (
        originalValue === null ||
        typeof originalValue === 'string' ||
        typeof originalValue === 'boolean'
      ) {
        attributes[key] = originalValue as AttributeValue;
      } else {
        unresolvedReasons[key] = 'alternative_attribute_invalid';
      }
      continue;
    }

    const normalized = normalizeAttributeKey(key);
    if (duplicateKeys.has(normalized)) {
      unresolvedAttributes[key] = alternativeValue;
      unresolvedReasons[key] = 'canonical_attribute_key_ambiguous';
      continue;
    }

    const canonicalEntry = canonicalByKey.get(normalized);
    if (!canonicalEntry) {
      unresolvedAttributes[key] = alternativeValue;
      unresolvedReasons[key] = 'canonical_attribute_missing';
      continue;
    }

    const canonicalValue = numericValue(canonicalEntry.value);
    if (canonicalValue === null) {
      unresolvedAttributes[key] = alternativeValue;
      unresolvedReasons[key] = 'canonical_attribute_not_numeric';
      continue;
    }

    const persistedValue = Math.min(alternativeValue, canonicalValue);
    attributes[key] = persistedValue;

    if (persistedValue < alternativeValue) {
      events.push({
        attribute: key,
        alternativeValue,
        canonicalValue,
        persistedValue,
      });
    }
  }

  return { attributes, events, unresolvedAttributes, unresolvedReasons };
}
