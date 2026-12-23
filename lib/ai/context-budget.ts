export type ChatContextBudgetInput = {
  baseSystemPrompt: string;
  canonicalPlayerContext: string;
  footballContext: string;
  modelMessages: unknown[];
  historyMessageCount: number;
  currentMessageChars: number;
  ragChunkCount: number;
};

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
  };
}
