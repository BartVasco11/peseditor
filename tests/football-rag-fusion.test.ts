import assert from 'node:assert/strict';
import test from 'node:test';

import { reciprocalRankContribution } from '../lib/ai/football-rag-fusion';

test('semantic Mistral retrieval outranks a weak first-place Neon lexical match', () => {
  const semantic = reciprocalRankContribution('qdrant_mistral', 5, [
    'secondary_reference',
  ]);
  const neon = reciprocalRankContribution('neon_fts', 1, ['primary_reference']);

  assert.ok(semantic > neon);
});

test('semantic Mistral retrieval outranks a first-place Qdrant lexical match', () => {
  const semantic = reciprocalRankContribution('qdrant_mistral', 10, [
    'secondary_reference',
  ]);
  const lexical = reciprocalRankContribution('qdrant_lexical', 1, [
    'primary_reference',
  ]);

  assert.ok(semantic > lexical);
});

test('lexical providers remain active with reduced contribution', () => {
  const neon = reciprocalRankContribution('neon_fts', 1, null);
  const qdrantLexical = reciprocalRankContribution('qdrant_lexical', 1, null);
  const semantic = reciprocalRankContribution('qdrant_mistral', 1, null);

  assert.ok(neon > 0);
  assert.ok(qdrantLexical > neon);
  assert.ok(semantic > qdrantLexical);
});

test('source tier priority is preserved within the same retrieval source', () => {
  const primary = reciprocalRankContribution('qdrant_mistral', 1, [
    'primary_reference',
  ]);
  const secondary = reciprocalRankContribution('qdrant_mistral', 1, [
    'secondary_reference',
  ]);

  assert.ok(primary > secondary);
});

test('invalid ranks do not contribute to reciprocal-rank fusion', () => {
  assert.equal(reciprocalRankContribution('qdrant_mistral', 0, null), 0);
  assert.equal(reciprocalRankContribution('qdrant_mistral', -1, null), 0);
  assert.equal(reciprocalRankContribution('qdrant_mistral', 1.5, null), 0);
});
