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
  rollingSummaryChars?: number;
};

// Preview calibration (2026-12-23): 4 paired budget/usage samples gave
// 3.46–3.80 serialized characters per provider input token. 3.35 is conservative.
export const CHAT_CONTEXT_CHARACTERS_PER_TOKEN = 3.35;
export const MAX_ESTIMATED_INPUT_TOKENS = 6000;
export const MAX_ROLLING_SUMMARY_CHARS = 1600;

function messageText(message: { content?: unknown }) {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const candidate = part as { type?: string; text?: string };
      return candidate.type === 'text' && typeof candidate.text === 'string'
        ? candidate.text
        : '';
    })
    .filter(Boolean)
    .join('\n');
}

function sentenceScore(sentence: string, role: string) {
  let score = role === 'user' ? 5 : 1;
  if (/\d/.test(sentence)) score += 4;
  if (
    /\b(?:PES|PES 2013|Tabela_1|ID|Attack|Defence|Header|Dribble|Pass|Speed|Position|Height|Weight|kg|cm|CF|SS|AMF|DMF|GK|RAG|Preview|Supabase|Qdrant|Mistral|Upstash|Backblaze)\b/i.test(
      sentence,
    )
  )
    score += 3;
  if (
    /\b(?:decid|combin|defin|preserv|manter|corrig|aprov|confirm|priorit|implementar|deploy|commit|branch|regress|resultado|valor|atributo|jogador|player|agreed|decided|keep|preserve|fixed|deployed)\w*/i.test(
      sentence,
    )
  )
    score += 3;
  if (sentence.length >= 45) score += 1;
  if (/^(?:oi|olá|ola|obrigad[oa]|thanks|hello|hi)\b/i.test(sentence))
    score -= 8;
  return score;
}

/** Deterministic extractive summary; no LLM call and no history mutation. */
export function buildRollingConversationSummary<
  T extends { role: string; content?: unknown },
>(messages: T[], maxChars = MAX_ROLLING_SUMMARY_CHARS) {
  const historicalMessages = messages.slice(
    0,
    Math.max(0, messages.length - 2),
  );
  const candidates: Array<{
    messageIndex: number;
    sentenceIndex: number;
    role: string;
    text: string;
    score: number;
  }> = [];

  historicalMessages.forEach((message, messageIndex) => {
    const text = messageText(message).replace(/\s+/g, ' ').trim();
    if (!text) return;
    const sentences = text
      .split(/(?<=[.!?])\s+|\n+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.length >= 18);
    const selected = sentences
      .map((sentence, sentenceIndex) => ({
        messageIndex,
        sentenceIndex,
        role: message.role,
        text: sentence.slice(0, 360),
        score: sentenceScore(sentence, message.role),
      }))
      .sort((left, right) => right.score - left.score)
      .slice(0, message.role === 'user' ? 3 : 2);
    candidates.push(...selected);
  });

  const unique = new Set<string>();
  const selected = [...candidates]
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.messageIndex - left.messageIndex ||
        left.sentenceIndex - right.sentenceIndex,
    )
    .filter((candidate) => {
      const key = candidate.text.toLocaleLowerCase();
      if (unique.has(key)) return false;
      unique.add(key);
      return true;
    });

  const header =
    'Contexto histórico resumido (referência de continuidade; pode ser incompleto):';
  const kept: typeof selected = [];
  let usedChars = header.length + 1;
  for (const candidate of selected) {
    const line = `- ${candidate.role === 'user' ? 'Usuário' : 'Assistente'}: ${candidate.text}`;
    if (usedChars + line.length + 1 > maxChars) continue;
    kept.push(candidate);
    usedChars += line.length + 1;
  }
  kept.sort(
    (left, right) =>
      left.messageIndex - right.messageIndex ||
      left.sentenceIndex - right.sentenceIndex,
  );
  if (kept.length === 0) return '';
  return [
    header,
    ...kept.map(
      (item) =>
        `- ${item.role === 'user' ? 'Usuário' : 'Assistente'}: ${item.text}`,
    ),
  ].join('\n');
}

export function trimModelMessagesToEstimatedBudget<
  T extends { role: string; content?: unknown },
>(input: {
  baseSystemPrompt: string;
  canonicalPlayerContext: string;
  footballContext: string;
  modelMessages: T[];
  maxEstimatedInputTokens?: number;
}) {
  const maxTokens = input.maxEstimatedInputTokens ?? MAX_ESTIMATED_INPUT_TOKENS;
  const originalMessages = input.modelMessages;
  let modelMessages = originalMessages;
  let rollingSummary = '';
  const summaryMessage = () =>
    rollingSummary
      ? ({
          role: 'user',
          content: `Contexto anterior para continuidade, não é uma nova solicitação:\n${rollingSummary}`,
        } as T)
      : null;
  const estimate = (messages: T[]) => {
    const summary = summaryMessage();
    const serializedMessages = summary ? [summary, ...messages] : messages;
    const totalCharacters =
      input.baseSystemPrompt.length +
      input.canonicalPlayerContext.length +
      input.footballContext.length +
      JSON.stringify(serializedMessages).length;
    return Math.ceil(totalCharacters / CHAT_CONTEXT_CHARACTERS_PER_TOKEN);
  };

  if (estimate(modelMessages) > maxTokens) {
    for (const summaryLimit of [1600, 1200, 800, 400, 200, 0]) {
      rollingSummary = buildRollingConversationSummary(
        originalMessages,
        summaryLimit,
      );
      modelMessages = originalMessages;
      while (modelMessages.length > 1 && estimate(modelMessages) > maxTokens) {
        const nextUserIndex = modelMessages.findIndex(
          (message, index) => index > 0 && message.role === 'user',
        );
        if (nextUserIndex < 0) break;
        modelMessages = modelMessages.slice(nextUserIndex);
      }
      if (estimate(modelMessages) <= maxTokens || summaryLimit === 0) break;
    }
  }
  return {
    modelMessages,
    rollingSummary,
    droppedMessageCount: originalMessages.length - modelMessages.length,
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
  const estimatedInputTokens = Math.ceil(
    totalCharacters / CHAT_CONTEXT_CHARACTERS_PER_TOKEN,
  );
  return {
    historyMessageCount: input.historyMessageCount,
    historyMessagesDropped: input.historyMessagesDropped ?? 0,
    historyBudgetLimit: input.historyBudgetLimit ?? null,
    modelMessageCount: input.modelMessages.length,
    currentMessageChars: input.currentMessageChars,
    baseSystemPromptChars: input.baseSystemPrompt.length,
    canonicalContextChars: input.canonicalPlayerContext.length,
    footballContextChars: input.footballContext.length,
    rollingSummaryChars: input.rollingSummaryChars ?? 0,
    ragChunkCount: input.ragChunkCount,
    modelMessagesSerializedChars,
    totalCharacters,
    estimatedInputTokens,
    historyBudgetExceeded:
      input.historyBudgetLimit !== undefined &&
      estimatedInputTokens > input.historyBudgetLimit,
  };
}
