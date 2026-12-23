export type ChatContextBudgetInput = {
  baseSystemPrompt: string;
  canonicalPlayerContext: string;
  footballContext: string;
  modelMessages: unknown[];
  historyMessageCount: number;
  historyMessagesDropped?: number;
  historyBudgetLimit?: number;
  currentMessageChars: number;
  ragChunkCount: number;
};

export const MAX_ESTIMATED_INPUT_TOKENS = 6800;

export function trimModelMessagesToEstimatedBudget<
  T extends { role: string },
>(input: {
  baseSystemPrompt: string;
  canonicalPlayerContext: string;
  footballContext: string;
  modelMessages: T[];
  maxEstimatedInputTokens?: number;
}) {
  const maxTokens = input.maxEstimatedInputTokens ?? MAX_ESTIMATED_INPUT_TOKENS;
  let modelMessages = input.modelMessages;
  const estimate = (messages: T[]) =>
    Math.ceil(
      (input.baseSystemPrompt.length +
        input.canonicalPlayerContext.length +
        input.footballContext.length +
        JSON.stringify(messages).length) /
        3,
    );

  while (modelMessages.length > 1 && estimate(modelMessages) > maxTokens) {
    const nextUserIndex = modelMessages.findIndex(
      (message, index) => index > 0 && message.role === 'user',
    );
    if (nextUserIndex < 0) break;
    modelMessages = modelMessages.slice(nextUserIndex);
  }

  return {
    modelMessages,
    droppedMessageCount: input.modelMessages.length - modelMessages.length,
    estimatedInputTokens: estimate(modelMessages),
    maxEstimatedInputTokens: maxTokens,
  };
}

export function measureChatContextBudget(input: ChatContextBudgetInput) {
  const modelMessagesSerializedChars = JSON.stringify(
    input.modelMessages,
  ).length;
  const totalCharacters =
    input.baseSystemPrompt.length +
    input.canonicalPlayerContext.length +
    input.footballContext.length +
    modelMessagesSerializedChars;
  return {
    historyMessageCount: input.historyMessageCount,
    historyMessagesDropped: input.historyMessagesDropped ?? 0,
    historyBudgetLimit: input.historyBudgetLimit ?? null,
    modelMessageCount: input.modelMessages.length,
    currentMessageChars: input.currentMessageChars,
    baseSystemPromptChars: input.baseSystemPrompt.length,
    canonicalContextChars: input.canonicalPlayerContext.length,
    footballContextChars: input.footballContext.length,
    ragChunkCount: input.ragChunkCount,
    modelMessagesSerializedChars,
    totalCharacters,
    // Conservative diagnostic only; not a provider tokenizer count.
    estimatedInputTokens: Math.ceil(totalCharacters / 3),
    historyBudgetExceeded:
      input.historyBudgetLimit !== undefined &&
      Math.ceil(totalCharacters / 3) > input.historyBudgetLimit,
  };
}
