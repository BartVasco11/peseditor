import { z } from 'zod';

const allowedContentTypes = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
  'application/zip',
  'application/octet-stream',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] as const;

const allowedCorpora = [
  'football_players',
  'football_staff',
  'football_clubs',
  'football_national_teams',
  'football_organizations',
  'football_competitions',
  'football_general',
  'football_games',
] as const;

const baseAssetSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  contentType: z.enum(allowedContentTypes),
  sizeBytes: z.number().int().positive().max(5 * 1024 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  sourceProvider: z.string().trim().min(1).max(120),
  sourceKind: z.string().trim().min(1).max(120),
  assetType: z.enum([
    'ranking_image',
    'document_scan',
    'face',
    'badge',
    'kit',
    'game_dump',
    'database_dump',
    'backup',
    'other',
  ]),
  sourceUrl: z.string().url().optional(),
  sourcePageUrl: z.string().url().optional(),
  corpus: z.enum(allowedCorpora).optional(),
  title: z.string().trim().max(300).optional(),
  language: z.string().trim().max(16).optional(),
  width: z.number().int().positive().max(50000).optional(),
  height: z.number().int().positive().max(50000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const VisualAssetUploadRequestSchema = baseAssetSchema;

export const VisualAssetCompleteRequestSchema = baseAssetSchema.extend({
  objectKey: z.string().trim().min(1).max(1024),
  documentSourceProvider: z.string().trim().max(120).optional(),
  ocrText: z.string().max(2_000_000).optional(),
  ocrCandidateCount: z.number().int().min(0).max(10000).optional(),
  ocrCandidates: z
    .array(z.record(z.string(), z.unknown()))
    .max(2000)
    .optional(),
  nameValidationStatus: z.string().trim().max(100).optional(),
  positionCodeValidationStatus: z.string().trim().max(100).optional(),
  nationalityCodeValidationStatus: z.string().trim().max(100).optional(),
  curation: z.record(z.string(), z.unknown()).optional(),
});

export type VisualAssetUploadRequest = z.infer<
  typeof VisualAssetUploadRequestSchema
>;
export type VisualAssetCompleteRequest = z.infer<
  typeof VisualAssetCompleteRequestSchema
>;
