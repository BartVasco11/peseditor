export const APPROVED_FOOTBALL_SOURCE_STATUS = 'approved_for_ingestion';

export function isApprovedFootballSourceStatus(
  status: string | null | undefined,
): boolean {
  return status === APPROVED_FOOTBALL_SOURCE_STATUS;
}
