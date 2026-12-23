export type FootballRetrievalSource =
  | 'neon_fts'
  | 'qdrant_lexical'
  | 'qdrant_cohere'
  | 'qdrant_mistral'
  | 'qdrant'
  | 'qdrant_game'
  | 'pinecone'
  | 'weaviate'
  | string;

const RRF_CONSTANT = 60;

const SOURCE_WEIGHTS: Record<string, number> = {
  neon_fts: 0.25,
  qdrant_lexical: 0.45,
  qdrant_cohere: 1,
  qdrant_mistral: 1,
  qdrant: 1,
  qdrant_game: 1,
  pinecone: 1,
  weaviate: 1,
};

function sourceTierMultiplier(sourceTiers: readonly string[] | null) {
  const tiers = new Set((sourceTiers ?? []).map((tier) => tier.toLowerCase()));
  if (tiers.has('primary_reference')) return 1.2;
  if (tiers.has('secondary_reference')) return 0.9;
  return 1;
}

export function reciprocalRankContribution(
  source: FootballRetrievalSource,
  rank: number,
  sourceTiers: readonly string[] | null,
) {
  if (!Number.isInteger(rank) || rank < 1) return 0;
  const sourceWeight = SOURCE_WEIGHTS[source] ?? 1;
  return (sourceWeight * sourceTierMultiplier(sourceTiers)) / (RRF_CONSTANT + rank);
}
