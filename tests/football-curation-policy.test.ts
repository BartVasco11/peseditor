import assert from 'node:assert/strict';
import test from 'node:test';
import { isApprovedFootballSourceStatus } from '../lib/ingestion/curation-policy';

test('only explicitly approved football sources are eligible for retrieval', () => {
  assert.equal(isApprovedFootballSourceStatus('approved_for_ingestion'), true);
  assert.equal(isApprovedFootballSourceStatus('pending_review'), false);
  assert.equal(isApprovedFootballSourceStatus('rejected'), false);
  assert.equal(isApprovedFootballSourceStatus('excluded'), false);
  assert.equal(
    isApprovedFootballSourceStatus(
      'source_based_pages_1_to_8_only_remaining_pages_not_reviewed',
    ),
    false,
  );
  assert.equal(isApprovedFootballSourceStatus(null), false);
  assert.equal(isApprovedFootballSourceStatus(undefined), false);
});
