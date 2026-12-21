import 'server-only';

import { createClient } from 'redis';

import { normalizeAttributeKey } from './canonical-attribute-cap';

const WEAVIATE_CLASS = 'FootballKnowledgeIndex';
const CACHE_KEY = 'pes:canonical:benchmarks:v3';
const LOCK_KEY = 'pes:canonical:benchmarks:refresh-lock:v3';
const CACHE_TTL_SECONDS = 24 * 60 * 60;
const MEMORY_TTL_MS = 5 * 60 * 1000;
const EXPECTED_PLAYER_COUNT = 7939;
const EXPECTED_STAFF_COUNT = 70;
const STAFF_ATTRIBUTE_KEYS = [
  'ambition', 'build_up', 'charisma', 'fidelity', 'pressing', 'attacking',
  'defending', 'conviction', 'discipline', 'flank_play', 'motivation',
  'possession', 'resilience', 'center_play', 'receptivity', 'versatility',
  'adaptability', 'long_passing', 'short_passing', 'counter_attack',
  'man_management', 'youth_development', 'tactical_knowledge',
  'capacity_assessment', 'potential_assessment', 'training_players_field',
] as const;

export type CanonicalProfile = {
  id: string;
  displayName: string;
  nationality: string;
  attributes: Record<string, unknown>;
  sourceSha256: string | null;
};

type CanonicalBenchmarkSnapshot = {
  schemaVersion: 1;
  generatedAt: string;
  source?: string;
  weaviateComparedAt?: string;
  weaviateDivergenceCount?: number | null;
  players: CanonicalProfile[];
  staff: CanonicalProfile[];
};

export type CanonicalEntityType = 'player' | 'staff';

export type CanonicalResolution =
  | {
      status: 'matched';
      method: 'explicit_id' | 'exact_name_nationality' | 'unique_name';
      profile: CanonicalProfile;
    }
  | { status: 'not_found' }
  | { status: 'ambiguous' }
  | { status: 'nationality_mismatch' }
  | { status: 'explicit_id_not_found' }
  | { status: 'identity_mismatch' };

type RedisClient = ReturnType<typeof createClient>;

type CanonicalMemoryIndex = {
  playersById: Map<string, CanonicalProfile>;
  playersByName: Map<string, CanonicalProfile[]>;
  staffById: Map<string, CanonicalProfile>;
  staffByName: Map<string, CanonicalProfile[]>;
};

let redisClient: RedisClient | null = null;
let memorySnapshot: CanonicalBenchmarkSnapshot | null = null;
let memoryIndex: CanonicalMemoryIndex | null = null;
let memorySnapshotAt = 0;
let refreshPromise: Promise<CanonicalBenchmarkSnapshot> | null = null;

const nationalityAliases: Record<string, string> = {
  arg: 'argentina',
  argentina: 'argentina',
  aus: 'australia',
  australia: 'australia',
  aut: 'austria',
  austria: 'austria',
  bel: 'belgium',
  belgium: 'belgium',
  bra: 'brazil',
  brazil: 'brazil',
  brasil: 'brazil',
  cmr: 'cameroon',
  cameroon: 'cameroon',
  can: 'canada',
  canada: 'canada',
  chi: 'chile',
  chile: 'chile',
  col: 'colombia',
  colombia: 'colombia',
  cro: 'croatia',
  croatia: 'croatia',
  cze: 'czechrepublic',
  czechia: 'czechrepublic',
  czechrepublic: 'czechrepublic',
  den: 'denmark',
  denmark: 'denmark',
  ecu: 'ecuador',
  ecuador: 'ecuador',
  eng: 'england',
  england: 'england',
  inglaterra: 'england',
  esp: 'spain',
  spain: 'spain',
  espana: 'spain',
  espanha: 'spain',
  fra: 'france',
  france: 'france',
  franca: 'france',
  ger: 'germany',
  germany: 'germany',
  deutschland: 'germany',
  alemanha: 'germany',
  gha: 'ghana',
  ghana: 'ghana',
  gre: 'greece',
  greece: 'greece',
  hun: 'hungary',
  hungary: 'hungary',
  ita: 'italy',
  italy: 'italy',
  italia: 'italy',
  jpn: 'japan',
  japan: 'japan',
  japao: 'japan',
  mex: 'mexico',
  mexico: 'mexico',
  ned: 'netherlands',
  netherlands: 'netherlands',
  holland: 'netherlands',
  holanda: 'netherlands',
  nor: 'norway',
  norway: 'norway',
  pol: 'poland',
  poland: 'poland',
  por: 'portugal',
  portugal: 'portugal',
  rus: 'russia',
  russia: 'russia',
  sco: 'scotland',
  scotland: 'scotland',
  escocia: 'scotland',
  sen: 'senegal',
  senegal: 'senegal',
  srb: 'serbia',
  serbia: 'serbia',
  swe: 'sweden',
  sweden: 'sweden',
  suecia: 'sweden',
  sui: 'switzerland',
  switzerland: 'switzerland',
  suica: 'switzerland',
  uru: 'uruguay',
  uruguay: 'uruguay',
  uruguai: 'uruguay',
  usa: 'unitedstates',
  unitedstates: 'unitedstates',
  unitedstatesofamerica: 'unitedstates',
  wal: 'wales',
  wales: 'wales',
};

export function normalizeCanonicalName(value: string) {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function normalizeCanonicalNationality(value: string) {
  const raw = value.trim().toLocaleLowerCase();
  const nonLatinAliases: Record<string, string> = {
    'бразилия': 'brazil',
    'бразильская': 'brazil',
    'argentina': 'argentina',
    'brasil': 'brazil',
  };
  const direct = nonLatinAliases[raw];
  if (direct) return direct;
  const normalized = normalizeCanonicalName(value);
  return nationalityAliases[normalized] ?? normalized;
}

async function getRedisClient() {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error('canonical_benchmark_redis_not_configured');

  if (!redisClient) {
    const client = createClient({ url });
    client.on('error', () => undefined);
    await client.connect();
    redisClient = client;
  }

  return redisClient;
}

function parseAttributes(value: unknown, recordId: string) {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('canonical_benchmark_invalid_attributes:' + recordId);
  }

  return parsed as Record<string, unknown>;
}

function toProfile(
  properties: Record<string, unknown>,
  recordId: string,
): CanonicalProfile {
  const displayName = String(properties.displayName ?? '').trim();
  const nationality = String(properties.nationality ?? '').trim();

  if (!displayName) {
    throw new Error('canonical_benchmark_missing_name:' + recordId);
  }

  return {
    id: recordId,
    displayName,
    nationality,
    attributes: parseAttributes(properties.attributesJson, recordId),
    sourceSha256:
      typeof properties.sourceSha256 === 'string'
        ? properties.sourceSha256
        : null,
  };
}

function addToNameIndex(
  index: Map<string, CanonicalProfile[]>,
  profile: CanonicalProfile,
) {
  const key = normalizeCanonicalName(profile.displayName);
  const current = index.get(key) ?? [];
  current.push(profile);
  index.set(key, current);
}

function buildMemoryIndex(
  snapshot: CanonicalBenchmarkSnapshot,
): CanonicalMemoryIndex {
  const index: CanonicalMemoryIndex = {
    playersById: new Map(),
    playersByName: new Map(),
    staffById: new Map(),
    staffByName: new Map(),
  };

  for (const profile of snapshot.players) {
    index.playersById.set(profile.id, profile);
    addToNameIndex(index.playersByName, profile);
  }

  for (const profile of snapshot.staff) {
    index.staffById.set(profile.id, profile);
    addToNameIndex(index.staffByName, profile);
  }

  return index;
}

async function fetchWeaviateSnapshot(): Promise<CanonicalBenchmarkSnapshot> {
  const baseUrl = process.env.WEAVIATE_URL;
  const apiKey = process.env.WEAVIATE_API_KEY;

  if (!baseUrl || !apiKey) {
    throw new Error('canonical_benchmark_weaviate_not_configured');
  }

  const players: CanonicalProfile[] = [];
  const staff: CanonicalProfile[] = [];
  let after: string | undefined;

  for (let page = 0; page < 20; page += 1) {
    const url = new URL('/v1/objects', baseUrl);
    url.searchParams.set('class', WEAVIATE_CLASS);
    url.searchParams.set('limit', '1000');
    if (after) url.searchParams.set('after', after);

    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + apiKey },
      cache: 'no-store',
    });

    if (!response.ok) {
      throw new Error('canonical_benchmark_weaviate_http_' + response.status);
    }

    const payload = (await response.json()) as {
      objects?: Array<{
        id?: string;
        properties?: Record<string, unknown>;
      }>;
    };
    const objects = payload.objects ?? [];

    for (const object of objects) {
      const properties = object.properties ?? {};
      const recordType = properties.recordType;

      if (recordType === 'player_reference') {
        const id = String(properties.sourcePlayerId ?? '').trim();
        if (!id) throw new Error('canonical_player_reference_missing_id');
        players.push(toProfile(properties, id));
      }

      if (recordType === 'staff_reference') {
        const recordId = String(properties.recordId ?? '').trim();
        const id = recordId.replace(/^staff:/, '');
        if (!id) throw new Error('canonical_staff_reference_missing_id');
        staff.push(toProfile(properties, id));
      }
    }

    if (objects.length < 1000) break;
    after = objects[objects.length - 1]?.id;
    if (!after) break;
  }

  if (players.length !== EXPECTED_PLAYER_COUNT) {
    throw new Error(
      'canonical_player_count_mismatch:' +
        players.length +
        ':' +
        EXPECTED_PLAYER_COUNT,
    );
  }

  if (staff.length !== EXPECTED_STAFF_COUNT) {
    throw new Error(
      'canonical_staff_count_mismatch:' +
        staff.length +
        ':' +
        EXPECTED_STAFF_COUNT,
    );
  }

  const playerIds = new Set(players.map((profile) => profile.id));
  const staffIds = new Set(staff.map((profile) => profile.id));

  if (playerIds.size !== players.length) {
    throw new Error('canonical_player_reference_duplicate_ids');
  }
  if (staffIds.size !== staff.length) {
    throw new Error('canonical_staff_reference_duplicate_ids');
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    players,
    staff,
  };
}


function toNumericAttributes(value: Record<string, unknown>, exclude: Set<string> = new Set()) {
  const attributes: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (exclude.has(key.toLowerCase())) continue;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      attributes[key] = raw;
      continue;
    }
    if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
      attributes[key] = Number(raw);
    }
  }
  return attributes;
}

function extractCanonicalStaffAttributes(row: Record<string, unknown>) {
  const attributes: Record<string, number> = {};
  for (const key of STAFF_ATTRIBUTE_KEYS) {
    const raw = row[key];
    if (raw === null || raw === undefined || String(raw).trim() === '') continue;
    const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (Number.isFinite(value)) attributes[key] = value;
  }
  return attributes;
}

function extractCanonicalPlayerAttributes(rawData: unknown) {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    throw new Error('canonical_player_raw_data_invalid');
  }
  const raw = rawData as Record<string, unknown>;
  const aliases: Record<string, string[]> = {
    Attack: ['Attack'],
    Defence: ['Defence', 'Defense'],
    'Header Accuracy': ['Header Accuracy'],
    'Dribble Accuracy': ['Dribble Accuracy', 'Dribble accuracy'],
    'Short Pass Accuracy': ['Short Pass Accuracy', 'Short pass accuracy'],
    'Short Pass Speed': ['Short Pass Speed', 'Short pass speed'],
    'Long Pass Accuracy': ['Long Pass Accuracy', 'Long pass accuracy'],
    'Long Pass Speed': ['Long Pass Speed', 'Long pass speed'],
    'Shot Accuracy': ['Shot Accuracy', 'Shot accuracy'],
    'Free Kick Accuracy': ['Free Kick Accuracy', 'Free kick accuracy', 'Free Kick Accuracy (Place Kicking)'],
    Swerve: ['Swerve'],
    'Ball Control': ['Ball Control', 'Ball control'],
    'Goal Keeping Skills': ['Goal Keeping Skills', 'Keeper skills', 'Goalkeeping skills'],
    Response: ['Response', 'Responsiveness', 'Response (Responsiveness)'],
    'Explosive Power': ['Explosive Power', 'Explosive power'],
    'Dribble Speed': ['Dribble Speed', 'Dribble speed'],
    'Top Speed': ['Top Speed', 'Top speed'],
    'Body Balance': ['Body Balance', 'Body balance'],
    Stamina: ['Stamina'],
    'Kicking Power': ['Kicking Power', 'Shot power', 'Kicking power'],
    Jump: ['Jump'],
    Tenacity: ['Tenacity', 'Mentality'],
    Teamwork: ['Teamwork'],
    Form: ['Form'],
    'Weak Foot Accuracy': ['Weak Foot Accuracy', 'Weak foot accuracy'],
    'Weak Foot Frequency': ['Weak Foot Frequency', 'Weak foot frequency'],
  };
  const result: Record<string, number> = {};
  for (const [canonicalKey, candidates] of Object.entries(aliases)) {
    const key = candidates.find((candidate) => raw[candidate] !== undefined && raw[candidate] !== null);
    if (!key) continue;
    const rawValue = raw[key];
    const value = typeof rawValue === 'number' ? rawValue : Number(String(rawValue).trim());
    if (Number.isFinite(value)) result[canonicalKey] = value;
  }
  return result;
}

async function fetchSupabaseRows(table: string, select: string, order: string) {
  const baseUrl = process.env.SUPABASE_URL;
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!baseUrl || !publishableKey) {
    throw new Error('canonical_supabase_read_credentials_not_configured');
  }
  const rows: Array<Record<string, unknown>> = [];
  const pageSize = 1000;
  for (let start = 0; start < 100_000; start += pageSize) {
    const url = new URL('/rest/v1/' + table, baseUrl);
    url.searchParams.set('select', select);
    url.searchParams.set('order', order);
    const response = await fetch(url, {
      headers: {
        apikey: publishableKey,
        Range: String(start) + '-' + String(start + pageSize - 1),
        'Range-Unit': 'items',
        Prefer: 'count=exact',
      },
      cache: 'no-store',
    });
    if (!response.ok) {
      throw new Error('canonical_supabase_' + table + '_http_' + response.status);
    }
    const page = (await response.json()) as Array<Record<string, unknown>>;
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

export async function fetchSupabaseSnapshot(): Promise<CanonicalBenchmarkSnapshot> {
  const [playerRows, staffRows] = await Promise.all([
    fetchSupabaseRows('players', 'player_id,name,nationality,age,raw_data', 'player_id.asc'),
    fetchSupabaseRows('staff', '*', 'id.asc'),
  ]);

  const players: CanonicalProfile[] = playerRows.map((row) => {
    const id = String(row.player_id ?? '').trim();
    const displayName = String(row.name ?? '').trim();
    if (!id || !displayName) throw new Error('canonical_supabase_player_identity_invalid');
    return {
      id,
      displayName,
      nationality: String(row.nationality ?? '').trim(),
      attributes: extractCanonicalPlayerAttributes(row.raw_data),
      sourceSha256: null,
    };
  });

  const staff: CanonicalProfile[] = staffRows.map((row) => {
    const id = String(row.id ?? '').trim();
    const displayName = String(row.name ?? '').trim();
    if (!id || !displayName) throw new Error('canonical_supabase_staff_identity_invalid');
    return {
      id,
      displayName,
      nationality: String(row.nationality ?? '').trim(),
      attributes: extractCanonicalStaffAttributes(row),
      sourceSha256: null,
    };
  });

  if (players.length !== EXPECTED_PLAYER_COUNT) {
    throw new Error('canonical_player_count_mismatch:' + players.length + ':' + EXPECTED_PLAYER_COUNT);
  }
  if (staff.length !== EXPECTED_STAFF_COUNT) {
    throw new Error('canonical_staff_count_mismatch:' + staff.length + ':' + EXPECTED_STAFF_COUNT);
  }
  if (new Set(players.map((profile) => profile.id)).size !== players.length) {
    throw new Error('canonical_player_reference_duplicate_ids');
  }
  if (new Set(staff.map((profile) => profile.id)).size !== staff.length) {
    throw new Error('canonical_staff_reference_duplicate_ids');
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    players,
    staff,
  };
}

function parseSnapshot(raw: string): CanonicalBenchmarkSnapshot {
  const snapshot = JSON.parse(raw) as CanonicalBenchmarkSnapshot;

  if (
    snapshot.schemaVersion !== 1 ||
    !Array.isArray(snapshot.players) ||
    !Array.isArray(snapshot.staff) ||
    snapshot.players.length !== EXPECTED_PLAYER_COUNT ||
    snapshot.staff.length !== EXPECTED_STAFF_COUNT
  ) {
    throw new Error('canonical_benchmark_cache_invalid');
  }

  return snapshot;
}

function attributeFingerprint(attributes: Record<string, unknown>) {
  return JSON.stringify(
    Object.entries(attributes)
      .map(([key, raw]) => {
        const numeric =
          typeof raw === 'number'
            ? raw
            : typeof raw === 'string' && raw.trim() !== ''
              ? Number(raw)
              : Number.NaN;
        return [
          normalizeAttributeKey(key),
          Number.isFinite(numeric) ? numeric : String(raw),
        ] as const;
      })
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function compareProfileGroups(
  mirror: CanonicalProfile[],
  primary: CanonicalProfile[],
) {
  const mirrorById = new Map(mirror.map((profile) => [profile.id, profile]));
  const primaryById = new Map(primary.map((profile) => [profile.id, profile]));
  const ids = new Set([...mirrorById.keys(), ...primaryById.keys()]);
  let divergences = 0;

  for (const id of ids) {
    const mirrorProfile = mirrorById.get(id);
    const primaryProfile = primaryById.get(id);
    if (!mirrorProfile || !primaryProfile) {
      divergences += 1;
      continue;
    }

    if (
      normalizeCanonicalName(mirrorProfile.displayName) !==
        normalizeCanonicalName(primaryProfile.displayName) ||
      normalizeCanonicalNationality(mirrorProfile.nationality) !==
        normalizeCanonicalNationality(primaryProfile.nationality) ||
      attributeFingerprint(mirrorProfile.attributes) !==
        attributeFingerprint(primaryProfile.attributes)
    ) {
      divergences += 1;
    }
  }

  return divergences;
}

export function compareCanonicalSnapshots(
  weaviateMirror: CanonicalBenchmarkSnapshot,
  supabasePrimary: CanonicalBenchmarkSnapshot,
) {
  const playerDivergences = compareProfileGroups(
    weaviateMirror.players,
    supabasePrimary.players,
  );
  const staffDivergences = compareProfileGroups(
    weaviateMirror.staff,
    supabasePrimary.staff,
  );

  return {
    playerDivergences,
    staffDivergences,
    divergenceCount: playerDivergences + staffDivergences,
  };
}

export async function refreshCanonicalBenchmarkCache() {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const redis = await getRedisClient();
    const lock = await redis.set(LOCK_KEY, '1', {
      NX: true,
      EX: 300,
    });

    if (lock !== 'OK') {
      const cached = await redis.get(CACHE_KEY);
      if (cached) return parseSnapshot(cached);
      throw new Error('canonical_benchmark_refresh_in_progress');
    }

    try {
      // Supabase remains the source of truth. Weaviate is used as the fast
      // mirror only after its complete snapshot is checked against Supabase.
      const supabaseSnapshot = await fetchSupabaseSnapshot();
      const comparedAt = new Date().toISOString();
      let snapshot: CanonicalBenchmarkSnapshot = {
        ...supabaseSnapshot,
        source: 'supabase_primary_weaviate_unavailable',
        weaviateComparedAt: comparedAt,
        weaviateDivergenceCount: null,
      };

      try {
        const weaviateSnapshot = await fetchWeaviateSnapshot();
        const comparison = compareCanonicalSnapshots(
          weaviateSnapshot,
          supabaseSnapshot,
        );

        snapshot =
          comparison.divergenceCount === 0
            ? {
                ...weaviateSnapshot,
                source: 'weaviate_mirror_verified_against_supabase',
                weaviateComparedAt: comparedAt,
                weaviateDivergenceCount: 0,
              }
            : {
                ...supabaseSnapshot,
                source: 'supabase_primary_after_weaviate_divergence',
                weaviateComparedAt: comparedAt,
                weaviateDivergenceCount: comparison.divergenceCount,
              };
      } catch {
        // A failed/stale mirror never blocks ingestion; use Supabase's
        // read-only canonical snapshot for this refresh.
      }

      await redis.set(CACHE_KEY, JSON.stringify(snapshot), {
        EX: CACHE_TTL_SECONDS,
      });
      memorySnapshot = snapshot;
      memoryIndex = buildMemoryIndex(snapshot);
      memorySnapshotAt = Date.now();
      return snapshot;
    } finally {
      await redis.del(LOCK_KEY);
    }
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

async function getSnapshot() {
  if (
    memorySnapshot &&
    Date.now() - memorySnapshotAt < MEMORY_TTL_MS
  ) {
    return memorySnapshot;
  }

  const redis = await getRedisClient();
  const cached = await redis.get(CACHE_KEY);

  if (cached) {
    const snapshot = parseSnapshot(cached);
    memorySnapshot = snapshot;
    memoryIndex = buildMemoryIndex(snapshot);
    memorySnapshotAt = Date.now();
    return snapshot;
  }

  return refreshCanonicalBenchmarkCache();
}

export async function resolveCanonicalBenchmark(input: {
  entityType: CanonicalEntityType;
  displayName: string;
  nationality?: string;
  explicitId?: string;
}): Promise<CanonicalResolution> {
  const snapshot = await getSnapshot();
  const index = memoryIndex ?? buildMemoryIndex(snapshot);
  const profilesById =
    input.entityType === 'player' ? index.playersById : index.staffById;
  const profilesByName =
    input.entityType === 'player' ? index.playersByName : index.staffByName;
  const normalizedName = normalizeCanonicalName(input.displayName);
  const normalizedNationality = input.nationality
    ? normalizeCanonicalNationality(input.nationality)
    : '';

  if (input.explicitId) {
    const profile = profilesById.get(String(input.explicitId));

    if (!profile) return { status: 'explicit_id_not_found' };

    if (
      normalizedName &&
      normalizeCanonicalName(profile.displayName) !== normalizedName
    ) {
      return { status: 'identity_mismatch' };
    }

    if (
      normalizedNationality &&
      normalizeCanonicalNationality(profile.nationality) !==
        normalizedNationality
    ) {
      return { status: 'nationality_mismatch' };
    }

    return { status: 'matched', method: 'explicit_id', profile };
  }

  const nameMatches = profilesByName.get(normalizedName) ?? [];

  if (nameMatches.length === 0) return { status: 'not_found' };

  if (!normalizedNationality) {
    return nameMatches.length === 1
      ? {
          status: 'matched',
          method: 'unique_name',
          profile: nameMatches[0],
        }
      : { status: 'ambiguous' };
  }

  const nationalityMatches = nameMatches.filter(
    (profile) =>
      normalizeCanonicalNationality(profile.nationality) ===
      normalizedNationality,
  );

  if (nationalityMatches.length === 1) {
    return {
      status: 'matched',
      method: 'exact_name_nationality',
      profile: nationalityMatches[0],
    };
  }

  if (nationalityMatches.length > 1) return { status: 'ambiguous' };
  return { status: 'nationality_mismatch' };
}

export async function getCanonicalBenchmarkCacheStatus() {
  const snapshot = await getSnapshot();
  return {
    generatedAt: snapshot.generatedAt,
    playerProfiles: snapshot.players.length,
    staffProfiles: snapshot.staff.length,
  };
}
