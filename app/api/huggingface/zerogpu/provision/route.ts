import { NextRequest, NextResponse } from 'next/server';
import { uploadFiles, whoAmI } from '@huggingface/hub';
import { auth } from '@/app/(auth)/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const SPACE_NAME = 'peseditor-zerogpu-inference';
const MODEL_ID = 'Qwen/Qwen3-4B-Instruct-2507';

const readme = `---
title: PESEditor ZeroGPU Inference
emoji: ⚽
colorFrom: blue
colorTo: indigo
sdk: gradio
sdk_version: 5.50.0
python_version: "3.12"
app_file: app.py
pinned: false
---

# PESEditor — ZeroGPU inference

Private Gradio Space for PESEditor, using the free Hugging Face ZeroGPU hardware tier when the account is eligible.

- Model: ${MODEL_ID}
- API: Gradio endpoint /predict
- Intended use: low-volume PESEditor inference tests
- No paid hardware is requested by this repository.
`;

const requirements = `gradio>=5.0.0,<6.0.0
spaces>=0.40.0
transformers>=4.51.0,<5.0.0
accelerate>=1.10.0
`;

const appPy = `import json
import torch
import gradio as gr
import spaces
from transformers import AutoModelForCausalLM, AutoTokenizer

MODEL_ID = "${MODEL_ID}"
MAX_INPUT_TOKENS = 4096
MAX_OUTPUT_TOKENS = 256

tokenizer = AutoTokenizer.from_pretrained(MODEL_ID)
model = AutoModelForCausalLM.from_pretrained(
    MODEL_ID,
    torch_dtype=torch.bfloat16,
    device_map="cuda",
)
model.eval()

@spaces.GPU(duration=60)
def predict(message: str, history_json: str, max_new_tokens: int = 128) -> str:
    if not message or not message.strip():
        raise gr.Error("A non-empty message is required.")

    try:
        history = json.loads(history_json or "[]")
    except json.JSONDecodeError as exc:
        raise gr.Error("history_json must be a valid JSON array.") from exc

    if not isinstance(history, list):
        raise gr.Error("history_json must be a JSON array.")

    messages = []
    for item in history[-12:]:
        if not isinstance(item, dict) or item.get("role") not in ("system", "user", "assistant"):
            continue
        content = item.get("content", "")
        if isinstance(content, str) and content.strip():
            messages.append({"role": item["role"], "content": content})

    messages.append({"role": "user", "content": message.strip()})
    inputs = tokenizer.apply_chat_template(
        messages,
        add_generation_prompt=True,
        return_tensors="pt",
        return_dict=True,
    )
    input_ids = inputs["input_ids"].to(model.device)
    attention_mask = inputs["attention_mask"].to(model.device)

    if input_ids.shape[1] > MAX_INPUT_TOKENS:
        raise gr.Error("Input exceeds the 4096-token context limit.")

    requested = max(32, min(int(max_new_tokens), MAX_OUTPUT_TOKENS))
    available = MAX_INPUT_TOKENS - input_ids.shape[1]
    output_limit = min(requested, available)
    if output_limit <= 0:
        raise gr.Error("No context remains for generation.")

    with torch.inference_mode():
        output = model.generate(
            input_ids=input_ids,
            attention_mask=attention_mask,
            max_new_tokens=output_limit,
            do_sample=False,
            pad_token_id=tokenizer.eos_token_id,
        )

    generated = output[0, input_ids.shape[1]:]
    return tokenizer.decode(generated, skip_special_tokens=True).strip()

with gr.Blocks(title="PESEditor ZeroGPU Inference") as demo:
    gr.Markdown("# PESEditor ZeroGPU Inference")
    message = gr.Textbox(label="Message")
    history_json = gr.Textbox(label="History JSON", value="[]")
    max_new_tokens = gr.Slider(label="Maximum output tokens", minimum=32, maximum=256, step=1, value=96)
    output = gr.Textbox(label="Generated response")
    run = gr.Button("Generate")
    run.click(
        fn=predict,
        inputs=[message, history_json, max_new_tokens],
        outputs=output,
        api_name="predict",
    )

demo.queue(max_size=8).launch()
`;

function safeError(error: unknown, token: string) {
  const message = error instanceof Error ? error.message : 'unknown_hugging_face_error';
  return message.split(token).join('[redacted]').slice(0, 1200);
}

export async function POST(_request: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ status: 'blocked', reason: 'peseditor_auth_required' }, { status: 401 });
  }

  const token = process.env.HF_TOKEN ?? process.env.HUGGING_FACE_TOKEN;
  if (!token) {
    return NextResponse.json({ status: 'blocked', reason: 'HF_TOKEN_not_configured' }, { status: 412 });
  }

  try {
    const user = await whoAmI({ accessToken: token });
    const username = user.name;
    const repoId = `${username}/${SPACE_NAME}`;
    const apiUrl = `https://huggingface.co/api/spaces/${repoId}`;

    const existing = await fetch(apiUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });

    let created = false;
    if (existing.status === 404) {
      const createResponse = await fetch('https://huggingface.co/api/repos/create', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          name: SPACE_NAME,
          organization: username,
          visibility: 'private',
          type: 'space',
          sdk: 'gradio',
          hardware: 'zero-a10g',
        }),
        cache: 'no-store',
      });
      if (!createResponse.ok) {
        const detail = await createResponse.text().catch(() => '');
        throw new Error(`space_create_http_${createResponse.status}:${detail.slice(0, 700)}`);
      }
      created = true;
    } else if (!existing.ok) {
      const detail = await existing.text().catch(() => '');
      throw new Error(`space_lookup_http_${existing.status}: ${detail.slice(0, 300)}`);
    } else {
      const metadata = await existing.json() as { id?: string; private?: boolean; author?: string; runtime?: { hardware?: string } };
      if (metadata.id?.toLowerCase() !== repoId.toLowerCase() || metadata.author?.toLowerCase() !== username.toLowerCase()) {
        return NextResponse.json({ status: 'blocked', reason: 'existing_space_identity_mismatch' }, { status: 409 });
      }
      if (metadata.private !== true) {
        return NextResponse.json({ status: 'blocked', reason: 'existing_space_is_not_private; refusing_to_change_visibility_automatically', repoId }, { status: 409 });
      }
      const runtimeResponse = await fetch(`https://huggingface.co/api/spaces/${repoId}/runtime`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      if (!runtimeResponse.ok) {
        const detail = await runtimeResponse.text().catch(() => '');
        throw new Error(`space_runtime_http_${runtimeResponse.status}:${detail.slice(0, 500)}`);
      }
      const spaceRuntime = await runtimeResponse.json() as {
        hardware?: string | { current?: string; requested?: string };
      };
      const activeHardware =
        typeof spaceRuntime.hardware === 'string'
          ? spaceRuntime.hardware
          : spaceRuntime.hardware?.current ?? spaceRuntime.hardware?.requested;
      if (activeHardware !== 'zero-a10g') {
        const hardwareResponse = await fetch(`https://huggingface.co/api/spaces/${repoId}/hardware`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ hardware: 'zero-a10g' }),
          cache: 'no-store',
        });
        if (!hardwareResponse.ok) {
          const detail = await hardwareResponse.text().catch(() => '');
          throw new Error(`space_hardware_http_${hardwareResponse.status}:${detail.slice(0, 700)}`);
        }
      }
    }

    await uploadFiles({
      repo: { type: 'space', name: repoId },
      accessToken: token,
      commitTitle: created ? 'Create PESEditor ZeroGPU inference app' : 'Update PESEditor ZeroGPU inference app',
      files: [
        { path: 'README.md', content: new Blob([readme], { type: 'text/markdown' }) },
        { path: 'requirements.txt', content: new Blob([requirements], { type: 'text/plain' }) },
        { path: 'app.py', content: new Blob([appPy], { type: 'text/x-python' }) },
      ],
    });

    const spaceHost = `${username.toLowerCase()}-${SPACE_NAME}.hf.space`;
    return NextResponse.json({
      status: created ? 'created' : 'updated',
      repoId,
      visibility: 'private',
      hardwareRequested: 'zero-a10g',
      modelId: MODEL_ID,
      spaceUrl: `https://huggingface.co/spaces/${repoId}`,
      inferenceBaseUrl: `https://${spaceHost}`,
      billingRequired: false,
      note: 'ZeroGPU provisioning is free for eligible personal accounts. No paid hardware was requested.',
    });
  } catch (error) {
    return NextResponse.json({
      status: 'failed',
      error: safeError(error, token),
      hint: 'If Hugging Face rejects zero-a10g, the account may not meet the free ZeroGPU hosting eligibility requirements. No paid hardware fallback is attempted.',
    }, { status: 502 });
  }
}
