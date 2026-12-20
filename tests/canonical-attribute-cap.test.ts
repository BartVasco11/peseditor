import assert from 'node:assert/strict';
import test from 'node:test';

import {
  capAttributesToCanonical,
  capAttributesToCanonicalPartial,
  CanonicalAttributeCapError,
} from '../lib/ingestion/canonical-attribute-cap';

test('caps every alternative numeric attribute at the canonical peak', () => {
  const result = capAttributesToCanonical(
    {
      Attack: 95,
      Defence: 74,
      'Weak Foot Accuracy': 8,
      'Weak Foot Frequency': 7,
    },
    {
      Attack: 90,
      Defence: 80,
      'Weak Foot Accuracy': 6,
      'Weak Foot Frequency': 7,
    },
  );

  assert.deepEqual(result.attributes, {
    Attack: 90,
    Defence: 74,
    'Weak Foot Accuracy': 6,
    'Weak Foot Frequency': 7,
  });
  assert.deepEqual(
    result.events.map((event) => ({
      attribute: event.attribute,
      alternativeValue: event.alternativeValue,
      canonicalValue: event.canonicalValue,
      persistedValue: event.persistedValue,
    })),
    [
      {
        attribute: 'Attack',
        alternativeValue: 95,
        canonicalValue: 90,
        persistedValue: 90,
      },
      {
        attribute: 'Weak Foot Accuracy',
        alternativeValue: 8,
        canonicalValue: 6,
        persistedValue: 6,
      },
    ],
  );
});

test('matches PES attribute labels despite case, spaces and separators', () => {
  const result = capAttributesToCanonical(
    {
      short_pass_accuracy: 99,
      weakFootAccuracy: 8,
    },
    {
      'Short Pass Accuracy': 92,
      'Weak Foot Accuracy': 5,
    },
  );

  assert.deepEqual(result.attributes, {
    short_pass_accuracy: 92,
    weakFootAccuracy: 5,
  });
});

test('matches Tabela_1 parenthetical attribute aliases', () => {
  const result = capAttributesToCanonical(
    {
      'Free Kick Accuracy (Place Kicking)': 96,
      'Response (Responsiveness)': 88,
    },
    {
      'Free Kick Accuracy': 91,
      Response: 85,
    },
  );

  assert.deepEqual(result.attributes, {
    'Free Kick Accuracy (Place Kicking)': 91,
    'Response (Responsiveness)': 85,
  });
});

test('maps goalkeeper, responsiveness and shot-power aliases to PES attributes', () => {
  const result = capAttributesToCanonical(
    { 'Keeper skills': 95, Responsiveness: 92, 'Shot power': 90 },
    { 'Goal Keeping Skills': 88, Response: 90, 'Kicking Power': 85 },
  );
  assert.deepEqual(result.attributes, {
    'Keeper skills': 88,
    Responsiveness: 90,
    'Shot power': 85,
  });
});

test('caps numeric strings and preserves non-numeric staff metadata', () => {
  const result = capAttributesToCanonical(
    {
      tacticalKnowledge: '98',
      coachingStyle: 'Possession',
      preferredFormation: '4-3-3',
    },
    {
      tactical_knowledge: 91,
      coaching_style: 'Counter attack',
      preferred_formation: '4-4-2',
    },
  );

  assert.deepEqual(result.attributes, {
    tacticalKnowledge: 91,
    coachingStyle: 'Possession',
    preferredFormation: '4-3-3',
  });
});

test('fails closed when an alternative numeric attribute has no canonical counterpart', () => {
  assert.throws(
    () =>
      capAttributesToCanonical(
        { Attack: 90, UnmappedAttribute: 80 },
        { Attack: 85 },
      ),
    (error: unknown) =>
      error instanceof CanonicalAttributeCapError &&
      error.code === 'canonical_attribute_missing',
  );
});

test('fails closed when the canonical counterpart is null', () => {
  assert.throws(
    () =>
      capAttributesToCanonical(
        { tacticalKnowledge: 90 },
        { tactical_knowledge: null },
      ),
    (error: unknown) =>
      error instanceof CanonicalAttributeCapError &&
      error.code === 'canonical_attribute_not_numeric',
  );
});

test('persists safe attributes while quarantining unmapped numeric attributes', () => {
  const result = capAttributesToCanonicalPartial(
    {
      Attack: 92,
      Defence: 78,
      UnknownAttribute: 88,
      coachingStyle: 'Possession',
    },
    {
      Attack: 90,
      Defence: 80,
    },
  );

  assert.deepEqual(result.attributes, {
    Attack: 90,
    Defence: 78,
    coachingStyle: 'Possession',
  });
  assert.deepEqual(result.unresolvedAttributes, {
    UnknownAttribute: 88,
  });
  assert.deepEqual(result.unresolvedReasons, {
    UnknownAttribute: 'canonical_attribute_missing',
  });
  assert.equal(result.events.length, 1);
});

test('quarantines numeric values when canonical counterparts are unavailable', () => {
  const result = capAttributesToCanonicalPartial(
    { tacticalKnowledge: 91, ageRange: '34–36' },
    { tactical_knowledge: null },
  );

  assert.deepEqual(result.attributes, { ageRange: '34–36' });
  assert.deepEqual(result.unresolvedAttributes, { tacticalKnowledge: 91 });
  assert.deepEqual(result.unresolvedReasons, {
    tacticalKnowledge: 'canonical_attribute_not_numeric',
  });
});

test('quarantines numeric values when canonical keys are ambiguous', () => {
  const result = capAttributesToCanonicalPartial(
    { Attack: 90 },
    { Attack: 88, 'attack (legacy)': 87 },
  );

  assert.deepEqual(result.attributes, {});
  assert.deepEqual(result.unresolvedAttributes, { Attack: 90 });
  assert.deepEqual(result.unresolvedReasons, {
    Attack: 'canonical_attribute_key_ambiguous',
  });
});
