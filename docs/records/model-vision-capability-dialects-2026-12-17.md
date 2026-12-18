# Model vision capability: reading every server's dialect in the model-list payload

> **Status: fixed** — `packages/core/src/llm/model-discovery.ts` (`detectVisionSupport`).
> Date: 2026-12-17 · Branch: `fix/model-vision-capability-dialects`

## 1. Symptom

A local OpenAI-compatible server (`omlx`, `http://127.0.0.1:8080/v1`) lists its model as:

```json
{"id":"qwen4-35b-a3b-uncensored","object":"model","created":1797514018,
 "owned_by":"omlx","model_type":"vlm","max_model_len":1048576}
```

After discovery the model was recorded as **text-only**: `contextWindow` was read from
`max_model_len` (1048576), but `model_type` was ignored, so
`LLMRouter.refreshProviderLiveModels` built `inputTypes: ['text']` and images were never
sent to a model that answers "红色" when handed a red PNG. The only way to use it was a
hand-written `customModels` entry with `capabilities: ['chat','vision']` +
`inputTypes: ['text','image']`.

## 2. Root cause (R3 — structure inferred from payload)

`normalizeModelEntry` recognised a fixed list of field names for "can this model take an
image": `architecture.input_modalities`, `input_modalities`, `architecture.modality`,
`capabilities[]`, `capabilities.vision`, `vision: true`. That list is OpenRouter's dialect
plus a generic flag shape. Local inference servers do not follow it — because **OpenAI's
`/v1/models` has no capability field at all**: the spec carries only `id / object /
created / owned_by`. Every server that wants to advertise image input invents its own
name, and a client that reads only one dialect silently downgrades the rest.

## 3. What the industry actually does (survey, 2026-12-17)

| Server | How it says "I accept images" | Markus before |
|---|---|---|
| OpenAI | nowhere — the spec has no capability field | — |
| OpenRouter | `architecture.input_modalities: ["text","image"]`; also the arrow string `architecture.modality: "text+image->text"` | list ✅ / string ❌ |
| Ollama | `/api/show` → `capabilities: ["completion","vision","tools","thinking"]` | ✅ dedicated probe (`LLMRouter.probeOllamaModel`) |
| LM Studio | `/api/v0/models` → `type: "vlm"` (vs `"llm"`, `"embeddings"`); `/api/v1/models` → `capabilities: { vision: true }`; 0.3.16 added a `capabilities` array to `GET /models` | `type` ❌ / `capabilities.vision` ✅ |
| llama.cpp `llama-server` | `/props` → `modalities: { vision: true }` (an object of flags, not a list) | ❌ |
| llama-swap | `/v1/models` → `capabilities: { vision: true, function_calling: true }` (aggregates the upstream's answer) | ✅ (flags read) |
| vLLM | nothing — only `max_model_len`; image input is not reported anywhere in `/v1/models` | — |
| HuggingFace model cards | `pipeline_tag: "image-text-to-text"` | ❌ |
| omlx (observed) | `model_type: "vlm"` | ❌ |
| Curated catalogs (LiteLLM map, models.dev) | `supports_vision` looked up by model id | ✅ for known ids (`model-catalog.ts`), nothing for local ids |

Take-aways:

1. **Modality is declared through a per-server dialect** of three families: a modality
   *list*, a capability *object/array of flags*, or a model *kind* token
   (`type` / `model_type` / `pipeline_tag`). There is no standard to prefer.
2. **Discovery is a hint, not a source of truth.** The authoritative declaration is the
   model entry the user owns (`customModels.capabilities` / `inputTypes`), which is what
   the vision gate (`router.ts` → `entry.inputTypes?.includes('image') ||
   entry.capabilities?.includes('vision')`) and capability routing read. A parser gap can
   therefore only *under*-promote a local model, never corrupt an existing one.
3. Probing the endpoint (send a 1×1 image, watch for 400) is the only exact method, and it
   is not worth it: it spends a paid request per model on every cloud provider, and a
   false negative on the probe would silently disable vision for a working model.

## 4. Design

`detectVisionSupport(entry)` — one helper in `model-discovery.ts`, called by
`normalizeModelEntry` — reads vision support positively (a declared dialect) from:

- **modality lists** — `architecture.input_modalities`, `input_modalities`,
  `input_types`, `architecture.modality`, `modalities`, plus the arrow *string* form
  `architecture.modality: "text+image->text"` split into tokens;
- **capability flags** — `capabilities[]`, `capabilities.vision`, top-level `vision: true`,
  `supports_vision: true`, `image_input: true`, and the llama.cpp object form
  `modalities: { vision: true }`;
- **kind tokens** — `model_type`, `modelType`, `type`, `kind`, `task`, `pipeline_tag`,
  `model_class` whose normalised value is one of `vlm`, `vision`, `vision-language`,
  `multimodal`, `multi-modal`, `image-text-to-text`, `image-to-text`, `image-text`.

Deliberately **not** done:

- No inference from the model id. `qwen2.5-vl` in an id is a hint, not a declaration;
  promoting on it would make the id the capability record, which is the same R3 mistake
  in the other direction.
- No new default: an entry that declares nothing (vLLM only reports `max_model_len`,
  LM Studio says `type: "llm"`) leaves `vision` undefined, and the caller keeps treating
  the model as text-only, exactly as before.
- Ollama's path is unchanged — it already reads `/api/show` `capabilities` and adds
  `vision` to the catalog entry it builds (`router.ts`).

## 5. Tests

`packages/core/test/llm-model-discovery.test.ts` (through the exported
`parseModelListPayload` seam; written first and observed red):

| Case | Expectation |
|---|---|
| omlx real payload (`model_type: "vlm"` + `max_model_len`) | `vision === true`, `contextWindow === 1048576` |
| LM Studio `type: "vlm"` | `vision === true` |
| llama.cpp `modalities: { vision: true, audio: false }` | `vision === true` |
| HF `pipeline_tag: "image-text-to-text"` | `vision === true` |
| OpenRouter `architecture.modality: "text+image->text"` | `vision === true` |
| `type: "llm"` / bare `{ id, object: "model" }` | `vision === undefined` (no invention) |

## 6. Boundary

- Out of scope: probing a live endpoint for a true/false capability answer.
- Out of scope: widening the `id` extraction for LM Studio's `/api/v1/models` (`key`
  instead of `id`) — separate discovery gap, separate change.
- The user-declared `customModels` entry stays authoritative and is never overwritten by
  a discovery hint.
