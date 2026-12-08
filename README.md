<a href="https://chat.vercel.ai/">
  <img alt="Next.js 14 and App Router-ready AI chatbot." src="app/(chat)/opengraph-image.png">
  <h1 align="center">Chat SDK</h1>
</a>

<p align="center">
    Chat SDK is a free, open-source template built with Next.js and the AI SDK that helps you quickly build powerful chatbot applications.
</p>

<p align="center">
  <a href="https://chat-sdk.dev"><strong>Read Docs</strong></a> ·
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#model-providers"><strong>Model Providers</strong></a> ·
  <a href="#deploy-your-own"><strong>Deploy Your Own</strong></a> ·
  <a href="#running-locally"><strong>Running locally</strong></a>
</p>
<br/>

## Features

- [Next.js](https://nextjs.org) App Router
  - Advanced routing for seamless navigation and performance
  - React Server Components (RSCs) and Server Actions for server-side rendering and increased performance
- [AI SDK](https://sdk.vercel.ai/docs)
  - Unified API for generating text, structured objects, and tool calls with LLMs
  - Hooks for building dynamic chat and generative user interfaces
  - Groq for text generation; Cloudflare Workers AI with a Pollinations free fallback for image generation
- [shadcn/ui](https://ui.shadcn.com)
  - Styling with [Tailwind CSS](https://tailwindcss.com)
  - Component primitives from [Radix UI](https://radix-ui.com) for accessibility and flexibility
- Data Persistence
  - [Neon Serverless Postgres](https://vercel.com/marketplace/neon) for saving chat history and user data
  - [Vercel Blob](https://vercel.com/storage/blob) for efficient file storage
- [Auth.js](https://authjs.dev)
  - Simple and secure authentication

## Model Providers

This project uses the Groq OpenAI-compatible API (`openai/gpt-oss-120b`) for text and free image providers for image artifacts. When `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` are configured, image generation uses Cloudflare Workers AI FLUX.1 Schnell, which includes 10,000 free Neurons per day. If those optional credentials are absent or the free quota is unavailable, the app falls back to Pollinations Classic, a keyless but rate-limited public endpoint. Neither path requires Vercel AI Gateway or a paid provider plan. Image prompts are sent to the selected provider; do not include passwords, confidential material, or personal data in image prompts.

## Deploy Your Own

To deploy this application to Vercel:

Connect this repository to Vercel and configure the required application environment variables, including `GROQ_API_KEY`, Auth.js, database, and storage settings. Image generation does not require a paid AI provider key. Cloudflare credentials are optional; without them, the app uses the Pollinations fallback.

## Running locally

Configure the variables [defined in `.env.example`](.env.example). Set `GROQ_API_KEY` along with the required Auth.js, database, and storage settings. Pollinations fallback requires no additional key or billing configuration. To use the higher daily free quota from Cloudflare Workers AI, optionally configure `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`.

> Note: You should not commit your `.env` file or it will expose secrets that will allow others to control access to your various AI and authentication provider accounts.

1. Install Vercel CLI: `npm i -g vercel`
2. Link local instance with Vercel and GitHub accounts (creates `.vercel` directory): `vercel link`
3. Download your environment variables: `vercel env pull`

```bash
pnpm install
pnpm dev
```

Your app template should now be running on [localhost:3000](http://localhost:3000).
