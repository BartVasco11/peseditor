import { gateway } from '@ai-sdk/gateway';
import { customProvider } from 'ai';
import { createXai } from '@ai-sdk/xai';
import {
  artifactModel,
  chatModel,
  reasoningModel,
  titleModel,
} from './models.test';
import { isTestEnvironment } from '../constants';

const groqCompatibleProvider = createXai({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: 'https://api.groq.com/openai/v1',
});

export const myProvider = isTestEnvironment
  ? customProvider({
      languageModels: {
        'chat-model': chatModel,
        'chat-model-reasoning': reasoningModel,
        'title-model': titleModel,
        'artifact-model': artifactModel,
      },
    })
  : customProvider({
      languageModels: {
        'chat-model': groqCompatibleProvider('openai/gpt-oss-120b'),
        'chat-model-reasoning': groqCompatibleProvider('openai/gpt-oss-120b'),
        'title-model': groqCompatibleProvider('openai/gpt-oss-120b'),
        'artifact-model': groqCompatibleProvider('openai/gpt-oss-120b'),
      },
      imageModels: {
        'small-model': gateway.imageModel('spacexai/grok-imagine-image'),
      },
    });
