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

const permissionModes = [
  { id: 'oauth', title: 'Permissões via OAuth', description: 'Valida coleções, webhooks e discussões com operações temporárias; consulta permissões de Jobs e Inference Endpoints sem provisionar recursos pagos.' },
  { id: 'token', title: 'Permissões via HF_TOKEN', description: 'Repete a validação usando exclusivamente o token configurado no ambiente Preview.' },
  { id: 'combined', title: 'Permissões combinadas', description: 'OAuth cria e lê; HF_TOKEN atualiza e exclui. As duas credenciais precisam pertencer à mesma conta.' },
] as const;

export default function HuggingFaceIntegrationsPage() {
  const [identity, setIdentity] = useState<Result | null>(null);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [permissionResults, setPermissionResults] = useState<Record<string, Result>>({});
  const [loading, setLoading] = useState<string | null>(null);
  const [permissionLoading, setPermissionLoading] = useState<string | null>(null);
  const [zeroGpuProvision, setZeroGpuProvision] = useState<Result | null>(null);
  const [zeroGpuStatus, setZeroGpuStatus] = useState<Result | null>(null);
  const [zeroGpuSmoke, setZeroGpuSmoke] = useState<Result | null>(null);
  const [zeroGpuLoading, setZeroGpuLoading] = useState<string | null>(null);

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

  async function runPermissions(mode: string) {
    setPermissionLoading(mode);
    try {
      const response = await fetch('/api/huggingface/permissions-smoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const data = (await response.json()) as Result;
      setPermissionResults((previous) => ({ ...previous, [mode]: data }));
    } catch (error) {
      setPermissionResults((previous) => ({
        ...previous,
        [mode]: { status: 'failed', error: error instanceof Error ? error.message : 'request_failed' },
      }));
    } finally {
      setPermissionLoading(null);
    }
  }

  async function runZeroGpu(action: 'provision' | 'status' | 'smoke') {
    setZeroGpuLoading(action);
    const endpoint = '/api/huggingface/zerogpu';
    try {
      const response = action === 'provision'
        ? await fetch(`${endpoint}/provision`, { method: 'POST' })
        : await fetch(endpoint, { method: action === 'smoke' ? 'POST' : 'GET' });
      const data = (await response.json()) as Result;
      if (action === 'provision') setZeroGpuProvision(data);
      if (action === 'status') setZeroGpuStatus(data);
      if (action === 'smoke') setZeroGpuSmoke(data);
    } catch (error) {
      const failure: Result = {
        status: 'failed',
        error: error instanceof Error ? error.message : 'zerogpu_request_failed',
      };
      if (action === 'provision') setZeroGpuProvision(failure);
      if (action === 'status') setZeroGpuStatus(failure);
      if (action === 'smoke') setZeroGpuSmoke(failure);
    } finally {
      setZeroGpuLoading(null);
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

      <section className="flex flex-col gap-4">
        <h2 className="text-lg font-semibold">Validação de permissões por recurso</h2>
        <p className="text-sm text-muted-foreground">
          Esta etapa verifica coleções, Inference Endpoints, Jobs, webhooks e discussões. Coleções, webhooks e discussões usam recursos temporários com limpeza ao final. Para endpoints e jobs, são usados apenas os endpoints de autorização (auth-check); nenhum endpoint de inferência ou job computacional é criado.
        </p>
        {permissionModes.map((mode) => (
          <article className="rounded-xl border p-5" key={mode.id}>
            <h3 className="font-semibold">{mode.title}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{mode.description}</p>
            <button
              className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              disabled={permissionLoading !== null || loading !== null}
              onClick={() => void runPermissions(mode.id)}
            >
              {permissionLoading === mode.id ? 'Validando…' : 'Executar validação'}
            </button>
            {permissionResults[mode.id] && (
              <pre className="mt-4 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(permissionResults[mode.id], null, 2)}</pre>
            )}
          </article>
        ))}
      </section>

      <section className="rounded-xl border p-5">
        <h2 className="text-lg font-semibold">Inferência gratuita — Hugging Face Spaces ZeroGPU</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Esta integração cria um Space privado na sua conta pessoal, usando o hardware ZeroGPU gratuito quando a conta for elegível. Não solicita hardware pago nem cria Inference Endpoints dedicados. A execução de inferência consome a cota diária gratuita de GPU da Hugging Face.
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          Modelo de teste: Qwen3-4B-Instruct-2507. A hospedagem ZeroGPU gratuita depende dos requisitos de elegibilidade da conta pessoal, incluindo e-mail verificado e conta com mais de 30 dias.
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            disabled={zeroGpuLoading !== null}
            onClick={() => void runZeroGpu('provision')}
          >
            {zeroGpuLoading === 'provision' ? 'Provisionando…' : 'Provisionar Space privado'}
          </button>
          <button
            className="rounded-md border px-4 py-2 text-sm disabled:opacity-50"
            disabled={zeroGpuLoading !== null}
            onClick={() => void runZeroGpu('status')}
          >
            {zeroGpuLoading === 'status' ? 'Consultando…' : 'Verificar runtime'}
          </button>
          <button
            className="rounded-md border px-4 py-2 text-sm disabled:opacity-50"
            disabled={zeroGpuLoading !== null || zeroGpuStatus?.status !== 'running'}
            onClick={() => void runZeroGpu('smoke')}
          >
            {zeroGpuLoading === 'smoke' ? 'Executando inferência…' : 'Executar inferência real'}
          </button>
        </div>
        {zeroGpuProvision && (
          <div className="mt-4">
            <h3 className="text-sm font-semibold">Provisionamento</h3>
            <pre className="mt-2 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(zeroGpuProvision, null, 2)}</pre>
          </div>
        )}
        {zeroGpuStatus && (
          <div className="mt-4">
            <h3 className="text-sm font-semibold">Estado do Space</h3>
            <pre className="mt-2 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(zeroGpuStatus, null, 2)}</pre>
          </div>
        )}
        {zeroGpuSmoke && (
          <div className="mt-4">
            <h3 className="text-sm font-semibold">Teste de inferência</h3>
            <pre className="mt-2 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(zeroGpuSmoke, null, 2)}</pre>
          </div>
        )}
      </section>

      <p className="text-xs text-muted-foreground">
        O teste HF_TOKEN fica indisponível até que HF_TOKEN seja configurado no ambiente Preview da branch. O teste combinado exige ambos os métodos autenticando a mesma conta Hugging Face.
      </p>
    </main>
  );
}
