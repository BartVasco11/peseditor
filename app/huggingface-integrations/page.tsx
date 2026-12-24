'use client';

import { useEffect, useState } from 'react';

type Result = {
  connected?: boolean;
  username?: string;
  organizations?: Array<{ name?: string; roleInOrg?: string }>;
  status?: string;
  reason?: string;
  mode?: string;
  result?: Record<string, unknown>;
  error?: string;
  identityMatches?: boolean;
  sequence?: string;
};

const modes = [
  { id: 'oauth', title: 'Teste OAuth isolado', description: 'Cria, lê, atualiza e exclui um repositório usando somente o OAuth próprio do PESEditor.' },
  { id: 'token', title: 'Teste HF_TOKEN isolado', description: 'Executa o CRUD usando somente o token fino configurado no Vercel.' },
  { id: 'combined', title: 'Teste combinado', description: 'OAuth cria e lê; HF_TOKEN grava, atualiza e exclui. As duas identidades precisam corresponder.' },
] as const;

export default function HuggingFaceIntegrationsPage() {
  const [identity, setIdentity] = useState<Result | null>(null);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [loading, setLoading] = useState<string | null>(null);

  async function refreshStatus() {
    const response = await fetch('/api/huggingface/oauth/status', { cache: 'no-store' });
    const data = (await response.json()) as Result;
    setIdentity(data);
  }

  useEffect(() => {
    void refreshStatus();
  }, []);

  async function run(mode: string) {
    setLoading(mode);
    try {
      const response = await fetch('/api/huggingface/crud-smoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const data = (await response.json()) as Result;
      setResults((previous) => ({ ...previous, [mode]: data }));
    } catch (error) {
      setResults((previous) => ({
        ...previous,
        [mode]: { status: 'failed', error: error instanceof Error ? error.message : 'request_failed' },
      }));
    } finally {
      setLoading(null);
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-10">
      <header className="flex flex-col gap-2">
        <p className="text-sm font-medium text-muted-foreground">PESEditor · Integrações</p>
        <h1 className="text-3xl font-semibold">Hugging Face Hub — autorização e CRUD</h1>
        <p className="text-sm text-muted-foreground">
          Os testes criam repositórios privados temporários, verificam leitura e atualização e excluem os repositórios ao final.
        </p>
      </header>

      <section className="rounded-xl border p-5">
        <h2 className="text-lg font-semibold">OAuth próprio (PKCE + CIMD)</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Escopos solicitados: leitura, escrita e gerenciamento de repositórios, coleções, endpoints, jobs, webhooks e discussões.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <a className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground" href="/api/huggingface/oauth/start">
            Conectar Hugging Face
          </a>
          <a className="rounded-md border px-4 py-2 text-sm" href="https://huggingface.co/settings/tokens/new?preset=full-access&displayName=PES-CRUD-Agent&orgs=PESEditor" target="_blank" rel="noreferrer">Criar HF_TOKEN com preset full-access</a>
          <button className="rounded-md border px-4 py-2 text-sm" onClick={() => void refreshStatus()}>
            Atualizar status
          </button>
        </div>
        <pre className="mt-4 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(identity, null, 2)}</pre>
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-lg font-semibold">Testes de permissões efetivas</h2>
        {modes.map((mode) => (
          <article className="rounded-xl border p-5" key={mode.id}>
            <h3 className="font-semibold">{mode.title}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{mode.description}</p>
            <button
              className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              disabled={loading !== null}
              onClick={() => void run(mode.id)}
            >
              {loading === mode.id ? 'Executando…' : 'Executar CRUD'}
            </button>
            {results[mode.id] && (
              <pre className="mt-4 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(results[mode.id], null, 2)}</pre>
            )}
          </article>
        ))}
      </section>

      <p className="text-xs text-muted-foreground">
        O teste HF_TOKEN fica indisponível até que HF_TOKEN seja configurado no ambiente Preview da branch. O teste combinado exige ambos os métodos autenticando a mesma conta Hugging Face.
      </p>
    </main>
  );
}
