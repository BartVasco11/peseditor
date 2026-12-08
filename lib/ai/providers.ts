import { customProvider } from 'ai';
import { gateway } from '@ai-sdk/gateway';
import {
  artifactModel,
  chatModel,
  reasoningModel,
  titleModel,
} from './models.test';
import { isTestEnvironment } from '../constants';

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
        'chat-model': gateway.languageModel('openai/gpt-oss-120b'),
        'chat-model-reasoning': gateway.languageModel('openai/gpt-oss-120b'),
        'title-model': gateway.languageModel('openai/gpt-oss-120b'),
        'artifact-model': gateway.languageModel('openai/gpt-oss-120b'),
      },
      imageModels: {
        'small-model': gateway.imageModel('spacexai/grok-imagine-image'),
      },
    });
