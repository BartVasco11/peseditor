import type {
  LanguageModelV2,
  LanguageModelV2CallOptions,
  LanguageModelV2StreamPart,
} from '@ai-sdk/provider';

const MODEL_ID = 'Qwen/Qwen3-4B-Instruct-2507';
const SPACE_HOST =
  process.env.HF_ZERO_GPU_SPACE_HOST ??
  'bartvasco-peseditor-zerogpu-inference.hf.space';
const MAX_OUTPUT_TOKENS = 512;
const DEFAULT_OUTPUT_TOKENS = 512;

const PES_ATTRIBUTE_LABELS = [
  'Attack',
  'Defence',
  'Header Accuracy',
  'Dribble Accuracy',
  'Short Pass Accuracy',
  'Short Pass Speed',
  'Long Pass Accuracy',
  'Long Pass Speed',
  'Shot Accuracy',
  'Free Kick Accuracy (Place Kicking)',
  'Swerve',
  'Ball Control',
  'Goal Keeping Skills',
  'Response (Responsiveness)',
  'Explosive Power',
  'Dribble Speed',
  'Top Speed',
  'Body Balance',
  'Stamina',
  'Kicking Power',
  'Jump',
  'Tenacity',
  'Teamwork',
  'Form',
  'Weak Foot Accuracy',
  'Weak Foot Frequency',
] as const;

function normalizePesTableNumbering(text: string, userMessage: string): string {
  if (!/\b(recrie|recriar|recriação|tabela_1)\b/i.test(userMessage)) {
    return text;
  }

  let matchedAttributes = 0;
  const normalized = text.split('\n').map((line) => {
    const trimmed = line.trimStart();
    const withoutNumber = trimmed.replace(/^\d+\.\s*/, '');
    const index = PES_ATTRIBUTE_LABELS.findIndex((label) =>
      withoutNumber.toLocaleLowerCase('pt-BR').startsWith(
        `${label.toLocaleLowerCase('pt-BR')}:`,
      ),
    );

    if (index < 0) return line;
    matchedAttributes += 1;
    return `${index + 1}. ${withoutNumber}`;
  });

  return matchedAttributes >= 20 ? normalized.join('\n') : text;
}

type ConversationEntry = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

type GenerationResult = {
  text: string;
  eventId: string;
  requestBody: {
    data: [string, string, number];
  };
};

function extractText(
  content: LanguageModelV2CallOptions['prompt'][number]['content'],
): string {
  if (typeof content === 'string') return content;

  const chunks: string[] = [];
  for (const part of content) {
    if (part.type === 'text' || part.type === 'reasoning') {
      chunks.push(part.text);
      continue;
    }

    if (part.type === 'file') {
      throw new Error(
        'O modelo ZeroGPU atual aceita somente texto; anexos de imagem/arquivo não são suportados.',
      );
    }

    if (part.type === 'tool-result') {
      const output = part.output;
      const value =
        output.type === 'text' || output.type === 'error-text'
          ? output.value
          : output.type === 'json' || output.type === 'error-json'
            ? JSON.stringify(output.value)
            : output.value
                .map((item) => (item.type === 'text' ? item.text : '[mídia]'))
                .join('\n');
      chunks.push(`Resultado da ferramenta (${part.toolName}): ${value}`);
    }
  }

  return chunks.join('\n').trim();
}

function prepareConversation(options: LanguageModelV2CallOptions) {
  const conversation: ConversationEntry[] = [];

  for (const message of options.prompt) {
    const content = extractText(message.content);
    if (!content) continue;

    if (message.role === 'tool') {
      conversation.push({
        role: 'user',
        content: `Resultado da ferramenta:\n${content}`,
      });
      continue;
    }

    conversation.push({
      role: message.role,
      content,
    });
  }

  const lastMessage = conversation.at(-1);
  if (!lastMessage || lastMessage.role !== 'user') {
    throw new Error('A solicitação ao ZeroGPU precisa terminar com uma mensagem do usuário.');
  }

  const history = conversation.slice(0, -1);
  return { message: lastMessage.content, history };
}

function parseGradioResult(sse: string): string {
  for (const block of sse.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const event = lines
      .find((line) => line.startsWith('event:'))
      ?.slice(6)
      .trim();
    const data = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');

    if (!data) continue;
    if (event === 'error') {
      const detail =
        data === 'null'
          ? 'sem detalhes; a cota diária de GPU ou o limite diário de chamadas pode ter sido atingido.'
          : data.slice(0, 500);
      throw new Error(`Hugging Face Gradio falhou: ${detail}`);
    }
    if (event !== 'complete') continue;

    const parsed = JSON.parse(data) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
      return parsed[0];
    }
    if (typeof parsed === 'string') return parsed;
    throw new Error('A inferência terminou sem uma saída textual reconhecível.');
  }

  throw new Error('A resposta do Gradio terminou sem evento complete.');
}

async function assertZeroGpuQuota(token: string): Promise<void> {
  try {
    const response = await fetch(
      'https://huggingface.co/api/spaces/zero-gpu/quota',
      {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      },
    );
    // Fine-grained tokens without billing-read permission cannot inspect quota.
    if (!response.ok) return;
    const quota = (await response.json()) as {
      remaining?: number;
      current?: number;
      resets_at?: string | null;
      resetsAt?: string | null;
    };
    const remaining = quota.remaining ?? quota.current;
    if (typeof remaining === 'number' && remaining <= 0) {
      const resetAt = quota.resets_at ?? quota.resetsAt;
      const reset = resetAt ? ` A cota será renovada em ${resetAt}.` : '';
      throw new Error(`A cota diária gratuita do Hugging Face ZeroGPU foi esgotada.${reset}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('A cota diária gratuita do Hugging Face ZeroGPU')
    ) {
      throw error;
    }
    // A quota lookup is advisory; a temporary API failure must not block inference.
  }
}

async function generate(
  options: LanguageModelV2CallOptions,
): Promise<GenerationResult> {
  const token = process.env.HF_TOKEN ?? process.env.HUGGING_FACE_TOKEN;
  if (!token) {
    throw new Error('HF_TOKEN não está configurado no servidor de produção.');
  }

  await assertZeroGpuQuota(token);
  const { message, history } = prepareConversation(options);
  const requestedTokens = options.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS;
  const maxNewTokens = Math.max(
    32,
    Math.min(Math.floor(requestedTokens), MAX_OUTPUT_TOKENS),
  );
  const requestBody = {
    data: [
      message,
      JSON.stringify([
        ...history.filter((item) => item.role === 'system').slice(0, 1),
        ...history.filter((item) => item.role !== 'system').slice(-11),
      ]),
      maxNewTokens,
    ] as [
      string,
      string,
      number,
    ],
  };
  const baseUrl = `https://${SPACE_HOST}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const submitResponse = await fetch(
    `${baseUrl}/gradio_api/call/predict`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      cache: 'no-store',
      signal: options.abortSignal ?? AbortSignal.timeout(35_000),
    },
  );

  const submitBody = (await submitResponse.json().catch(() => ({}))) as {
    event_id?: string;
    error?: string;
  };
  if (!submitResponse.ok || !submitBody.event_id) {
    throw new Error(
      `Falha ao iniciar inferência ZeroGPU (HTTP ${submitResponse.status}): ${submitBody.error ?? 'event_id ausente'}`,
    );
  }

  const resultResponse = await fetch(
    `${baseUrl}/gradio_api/call/predict/${encodeURIComponent(submitBody.event_id)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      },
      cache: 'no-store',
      signal: options.abortSignal ?? AbortSignal.timeout(52_000),
    },
  );

  if (!resultResponse.ok) {
    const detail = await resultResponse.text().catch(() => '');
    throw new Error(
      `Falha ao obter resultado ZeroGPU (HTTP ${resultResponse.status}): ${detail.slice(0, 500)}`,
    );
  }

  const rawText = parseGradioResult(await resultResponse.text()).trim();
  if (!rawText) throw new Error('O modelo ZeroGPU retornou uma resposta vazia.');
  const text = normalizePesTableNumbering(rawText, message);

  return {
    text,
    eventId: submitBody.event_id,
    requestBody,
  };
}

const unknownUsage = {
  inputTokens: undefined,
  outputTokens: undefined,
  totalTokens: undefined,
};

export const zeroGpuLanguageModel: LanguageModelV2 = {
  specificationVersion: 'v2',
  provider: 'huggingface-zerogpu',
  modelId: MODEL_ID,
  supportedUrls: {},

  async doGenerate(options) {
    const result = await generate(options);
    return {
      content: [{ type: 'text', text: result.text }],
      finishReason: 'stop',
      usage: unknownUsage,
      warnings: [],
      request: { body: result.requestBody },
      response: {
        id: result.eventId,
        timestamp: new Date(),
        modelId: MODEL_ID,
      },
    };
  },

  async doStream(options) {
    const stream = new ReadableStream<LanguageModelV2StreamPart>({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });

        void generate(options)
          .then((result) => {
            const timestamp = new Date();
            const textId = 'zerogpu-response';
            controller.enqueue({
              type: 'response-metadata',
              id: result.eventId,
              timestamp,
              modelId: MODEL_ID,
            });
            controller.enqueue({ type: 'text-start', id: textId });
            controller.enqueue({
              type: 'text-delta',
              id: textId,
              delta: result.text,
            });
            controller.enqueue({ type: 'text-end', id: textId });
            controller.enqueue({
              type: 'finish',
              finishReason: 'stop',
              usage: unknownUsage,
            });
            controller.close();
          })
          .catch((error: unknown) => {
            controller.enqueue({ type: 'error', error });
            controller.close();
          });
      },
    });

    return { stream };
  },
};
