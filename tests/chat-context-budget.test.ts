import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRollingConversationSummary,
  CHAT_CONTEXT_CHARACTERS_PER_TOKEN,
  measureChatContextBudget,
  trimModelMessagesToEstimatedBudget,
} from '../lib/ai/context-budget';

test('measures chat context without exposing message contents', () => {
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
    Math.ceil(metrics.totalCharacters / CHAT_CONTEXT_CHARACTERS_PER_TOKEN),
  );
  assert.equal(JSON.stringify(metrics).includes('private prompt text'), false);
});

test('summarizes older turns with named players, values and decisions', () => {
  const messages = [
    {
      role: 'user',
      content:
        'A ficha de Zico no auge deve manter Attack 91 e Short Pass Accuracy 94.',
    },
    {
      role: 'assistant',
      content:
        'A proposta foi preservar os valores históricos e não banalizar atributos acima de 85.',
    },
    {
      role: 'user',
      content:
        'Para Zico, a posição principal é AMF e as secundárias são SS e LWF.',
    },
    {
      role: 'assistant',
      content: 'Resumo da posição: AMF principal, SS e LWF como alternativas.',
    },
    { role: 'user', content: 'O que definimos para Zico?' },
  ];
  const summary = buildRollingConversationSummary(messages);
  assert.match(summary, /Zico/);
  assert.match(summary, /Attack 91/);
  assert.match(summary, /Short Pass Accuracy 94/);
  assert.match(summary, /AMF/);
  assert.doesNotMatch(summary, /O que definimos/);
});

test('trims old turns, carries a summary and preserves the current user message', () => {
  const messages = [
    {
      role: 'user',
      content: `A decisão histórica é preservar Attack 91 para Zico. ${'a'.repeat(500)}`,
    },
    {
      role: 'assistant',
      content: `Zico teve Attack 91 no auge. ${'b'.repeat(500)}`,
    },
    {
      role: 'user',
      content: `Short Pass Accuracy 94 foi confirmada para Zico. ${'c'.repeat(500)}`,
    },
    {
      role: 'assistant',
      content: `A posição principal permanece AMF. ${'d'.repeat(500)}`,
    },
    { role: 'user', content: 'current prompt' },
  ];
  const result = trimModelMessagesToEstimatedBudget({
    baseSystemPrompt: 's'.repeat(600),
    canonicalPlayerContext: '',
    footballContext: '',
    modelMessages: messages,
    maxEstimatedInputTokens: 600,
  });
  assert.ok(result.droppedMessageCount >= 2);
  assert.ok(result.rollingSummary.includes('Zico'));
  assert.equal(result.modelMessages.at(-1)?.content, 'current prompt');
  assert.ok(result.estimatedInputTokens <= 600);
});
