import assert from 'node:assert/strict';
import test from 'node:test';
import {
  measureChatContextBudget,
  trimModelMessagesToEstimatedBudget,
} from '../lib/ai/context-budget';

test('measures chat context components without exposing message contents', () => {
  const metrics = measureChatContextBudget({
    baseSystemPrompt: 'system',
    canonicalPlayerContext: 'canonical',
    footballContext: 'rag',
    modelMessages: [{ role: 'user', content: 'private prompt text' }],
    historyMessageCount: 2,
    currentMessageChars: 18,
    ragChunkCount: 1,
  });
  assert.equal(metrics.historyMessageCount, 2);
  assert.equal(metrics.modelMessageCount, 1);
  assert.equal(metrics.currentMessageChars, 18);
  assert.equal(metrics.baseSystemPromptChars, 6);
  assert.equal(metrics.canonicalContextChars, 9);
  assert.equal(metrics.footballContextChars, 3);
  assert.equal(metrics.ragChunkCount, 1);
  assert.equal(
    metrics.totalCharacters,
    6 +
      9 +
      3 +
      JSON.stringify([{ role: 'user', content: 'private prompt text' }]).length,
  );
  assert.equal(
    metrics.estimatedInputTokens,
    Math.ceil(metrics.totalCharacters / 3),
  );
  assert.equal(JSON.stringify(metrics).includes('private prompt text'), false);
});

test('trims only oldest complete turns and preserves the current user message', () => {
  const messages = [
    { role: 'user', content: 'a'.repeat(600) },
    { role: 'assistant', content: 'b'.repeat(600) },
    { role: 'user', content: 'c'.repeat(600) },
    { role: 'assistant', content: 'd'.repeat(600) },
    { role: 'user', content: 'current prompt' },
  ];
  const result = trimModelMessagesToEstimatedBudget({
    baseSystemPrompt: 's'.repeat(600),
    canonicalPlayerContext: '',
    footballContext: '',
    modelMessages: messages,
    maxEstimatedInputTokens: 900,
  });
  assert.equal(result.droppedMessageCount, 2);
  assert.equal(result.modelMessages.length, 3);
  assert.equal(result.modelMessages.at(-1)?.content, 'current prompt');
  assert.ok(result.estimatedInputTokens <= 900);
});
