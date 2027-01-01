---
id: ADR-0007-EN
title: ADR-0007 Module-level I/O abstraction contract (InputEnvelope / OutputIntent / OutputSink)
lang: en
type: adr
status: active
updated: 2027-01-01
tags: [adr, io, multimodal, contract, headroom]
summary: Defines the architectural decision for module-level InputEnvelope, OutputIntent and OutputSink, maps them to 044 multimodal ChatMessage, 046 files.store@1 FileRef and 043 Markdown inline outbound, and sets the incremental evolution path from 0.2; decision only, no implementation.
related: [ADR-0007, ADR-0006-EN, CONV-NAMING-EN, CONV-BOUNDARIES-EN, ROOST-PLAN-001-EN]
translationOf: ADR-0007
---

# ADR-0007 Module-level I/O abstraction contract (InputEnvelope / OutputIntent / OutputSink)

This English document mirrors the Chinese main record [ADR-0007](./0007-io-abstraction.md); on any difference the Chinese text prevails. It follows the platform-neutral input/output extensibility and evolution-headroom principles of the [Roost Product Plan](../plan/product-plan-v1.6.en.md), the runtime constraints of [ADR-0001](./0001-monorepo-and-kernel-contract.en.md), the media reference foundation of [ADR-0006](./0006-filestore.en.md), and the naming and boundary conventions [CONV-NAMING](../conventions/naming.en.md) and [CONV-BOUNDARIES](../conventions/boundaries.en.md).

## Context

Roost 0.1 validates the kernel chain through a chat loop: adapters normalize platform messages and emit a unified `Message` on `message.received`, the agent calls `ai.chat@1`, and the origin adapter sends a text reply directly. The plan repositions Roost as a modular, multi-platform, multimodal agent runtime: inputs must eventually cover voice, images, files, sensor readings and platform events, while outputs must cover text, speech, images, actions, devices and webhooks. Extending `Message.segments` indiscriminately or pulling platform protocols into the kernel would couple the model-request layer to the module-bus layer, weaken cross-tenant origin isolation and permit uncontrolled degradation.

Three parallel workstreams are already in place: the inbound attachment visibility path (044, extending `ChatMessage` content parts at the model-request layer), the `files.store@1` content-addressed file foundation (046, opaque `FileRef`), and QQ face Markdown inline outbound (043, instantiating structured output through a text/Markdown sink). This decision consolidates those three layers into a module-level I/O abstraction and reserves its contract boundaries for later evolution; it implements no code.

## Decision

### 1. Layered roles

1. **Module communication layer (this ADR)**: `InputEnvelope` is the platform-neutral envelope for inbound module events; `OutputIntent` is a structured delivery request; `OutputSink` is a delivery implementation with declared capabilities and receipts. Together they express origin, modality, content references, trust level, delivery intent and outcome only — never platform wire protocols or model-provider formats.
2. **Model-request layer (044)**: multimodal `ChatMessage` content parts are serialized for model providers (for example text parts and image data URLs) and are mapped by the agent from an `InputEnvelope` when building a request. The two layers evolve independently: provider format changes do not affect the module bus, and one `InputEnvelope` may also be consumed by non-model modules (tools, automation, rules).
3. **Storage reference layer (046)**: a `FileRef` from `files.store@1` is the sole carrier of media bytes across both layers. Large binaries, raw signed URLs and filesystem paths are forbidden inside envelopes and intents.
4. **Events and naming**: new event names follow `<domain>.<past-tense-verb>` — `input.received` (carrying an `InputEnvelope`) and the output receipt event `output.delivered` (carrying a `DeliveryReceipt`). Service contracts are introduced incrementally as real consumers appear under `<domain>.<name>@<major>`; this decision does not freeze `io@1`.

### 2. InputEnvelope

Field definitions for the unified inbound event (camelCase fields; `timestamp` is an epoch-millisecond integer):

| Field | Shape | Constraints and purpose |
|---|---|---|
| `modality` | Open set: `"text" \| "audio" \| "image" \| "file" \| "sensor" \| "event" \| (string & {})` | Same source as `@roost/sdk` `MessageModality` / `MESSAGE_MODALITIES`; unknown values must not crash and are explicitly degraded or rejected. |
| `inputKind` | Open set: `"text" \| "asr-transcript" \| "ocr-text" \| "command" \| "sensor-reading" \| "platform-event" \| (string & {})` | Same source as `MessageInputKind`; finer classification inside a modality, keeping derived markers for recognized/transcribed text. |
| `source` | `{ platform, botAccount, channel: { id, type }, sender: { id, role? }, device? }` | Structured identity and origin; `botAccount` maps to 0.1 `Message.botId`. Filter by `platform + botAccount (+ channel/member)` (R-008); never concatenate raw strings as security keys (R-006). |
| `timestamp` | `number` (epoch ms) | Inbound event time, matching 0.1 `Message.timestamp`. |
| `correlation` | `{ scopeId, threadId?, messageId? }` | `scopeId` is the structured session scope from `session@1`; `threadId` is the platform thread; `messageId` is the platform message identifier. Used for reply routing, deduplication and receipt correlation. |
| `trustLevel` | `"trusted" \| "privileged" \| "untrusted" \| "derived"` | Source trust classification: `trusted` for verified authorized sources, `privileged` for owner/admin actions, `untrusted` for ordinary external input, `derived` for attachment text extraction, OCR or ASR output. Defaults to `untrusted` when verification fails (fail-closed). |
| `content` | Ordered array of content parts (below) | Text segments, attachment `FileRef` references, structured readings and platform event payloads; no embedded binaries. |
| `providerData?` | Opaque `ProviderData` map | Consistent with `sdk/src/modality.ts` for adapter-private hints; core and generic modules must ignore unknown entries. |

`content` uses an open discriminated union: `{ type: "text", text }`, `{ type: "file", ref: FileRef, kind?: FileKind, filename?, contentType?, caption? }`, `{ type: "reading", metric, value, unit? }`, `{ type: "event", name, payload }` and extensible `{ type: string, [key: string]: unknown }`. One envelope can carry multiple parts in order; every `FileRef` must match the `fil_` + 32 lowercase hex form and the `files.store@1` permission rules (R-010).

**Relationship to `Message`**: the current `Message{ id, platform, botId, channel, sender, segments, timestamp }` is the `modality: "text"`, `inputKind: "text"` subset: `id` → `correlation.messageId`, `platform`/`botId`/`channel`/`sender` → `source`, `segments` → `content`, `timestamp` → `timestamp`. The reserved `{ type: "image", url?, file? }` segment in `Message.segments` normalizes to a `FileRef` reference when adopting the new envelope, without rewriting the 0.1 structure. `input.received` coexists with `message.received` during the transition (section 6).

### 3. OutputIntent and OutputSink

`OutputIntent` expresses what to deliver, where to deliver it and under which capability conditions:

| Field | Shape | Constraints and purpose |
|---|---|---|
| `id` | `string` | Unique intent identifier for receipt correlation and idempotency. |
| `kind` | Open set: `"text" \| "speech" \| "image" \| "action" \| "device" \| "webhook" \| (string & {})` | Output modality; unknown values must not be silently dropped and yield `unsupported`. |
| `payload` | Structured, discriminated by `kind` | `text` is plain text or Markdown; `image`/`audio`/`file` must reference media by `FileRef` (with optional alt text); `action`/`device`/`webhook` carry schema-validated structured data. Mixing `FileRef` with inline binaries is forbidden. |
| `target` | `{ platform, botAccount, channel, threadId?, replyToMessageId? }` | Derived by default from inbound `source` and `correlation`; reply to the origin entry only (R-008). Non-origin targets require explicit policy authorization and an audit record. |
| `requirements` | `{ modalities?, markdown?, mediaUpload?, maxTextLen?, ... }` | Delivery preconditions resolved against sink `capabilities`. |
| `policy` | `{ allowDegradation: boolean, fallbackKinds?: OutputIntentKind[] }` | Declares whether degradation is allowed and the permitted fallback targets; defaults to `allowDegradation: false` (fail-closed). |

`OutputSink` is the delivery abstraction implemented by output modules: `{ id, kind, capabilities, deliver(intent, ctx): Promise<DeliveryReceipt> }`. Sinks declare `capabilities` truthfully per platform (compatible with `AdapterCapabilities` fields `markdown`/`buttons`/`recall`/`edit`/`mediaUpload`/`maxTextLen`/`rateLimit`, extensible with `modalities`, `devices` and `webhooks`). Missing capabilities, unauthorized targets or unauthorized degradation are rejected explicitly; platform support is never guessed.

`DeliveryReceipt` / `deliveryStatus`: `{ intentId, sinkId, status: "delivered" \| "degraded" \| "unsupported" \| "denied" \| "failed", deliveredAt?, externalId?, degradedFrom?, reason? }`, returned via Promise or the `output.delivered` event. `reason` carries only redacted classification codes and never leaks signed URLs, secrets, message bodies or raw platform errors (R-009). Waiting and cancellation are bounded; cancellation or `dispose` aborts in-flight delivery without ever reporting a false `delivered`.

**Failure and degradation chains** fall into two explicitly distinct categories:

- **Declared degradation**: when `policy.allowDegradation: true` and `fallbackKinds` matches, attempt secondary sinks or formats in declared order (for example `speech` → `text`, `image` → text placeholder). The receipt must record `degraded` and `degradedFrom` with an observable reason; degradation must never masquerade as `delivered`.
- **Forbidden degradation**: with `allowDegradation: false`, `unsupported`/`denied`/`failed` terminates delivery using normal failure semantics; automatic retry in another format or content-stripping resend is forbidden. 043 face outbound belongs to this category (section 4).

### 4. Mapping to existing workstreams

| Existing workstream | Layer | Mapping to the module-level I/O contract |
|---|---|---|
| 044 multimodal model visibility (`ChatMessage` content parts) | Model-request layer | The agent maps `InputEnvelope.content` text parts to model text parts and resolves `FileRef` or inbound bytes into provider image/file parts at the boundary. Extracted attachment text and OCR/ASR output carry `trustLevel: "derived"` and are wrapped as untrusted data blocks isolated from system prompts. Session history records text placeholders only, never binaries. `sdk/src/modality.ts` reservations and `MessageModality`/`MessageInputKind` are the existing type anchors for this ADR's enums. |
| 046 `files.store@1` `FileRef` | Storage-reference layer | `InputEnvelope.content` `file` parts and media `OutputIntent.payload` references uniformly use the opaque `FileRef` (R-010). The attachment-fetch layer validates URL/magic bytes/quota, calls `put` and then passes the reference; output sinks resolve bytes via authorized `get`. Assets pinned by `usage` survive `sweep` for the turn's lifetime. |
| 043 QQ face Markdown inline outbound | Sink instance | The first real `OutputSink` instance: `kind: "text"` with a Markdown payload, code-deterministically producing one `msg_type=2` message inlining `![face #20px #20px](trusted HTTPS direct link)` through the origin adapter's text/Markdown send path. `requirements.markdown: true` aligns with `adapter@1` `capabilities.markdown`. It is neither `kind: "image"` nor backed by local assets or image-host uploads; a direct-link send failure yields `deliveryStatus: "failed"` with no automatic degradation (PM-0005). |

This separation lets 044 evolve provider wire formats independently of the module bus, keeps 046 unaware of events and delivery, and lets 043 prove that the existing text/Markdown path can already carry a structured `OutputIntent` before any full sink registry exists.

### 5. Boundaries, trust and threat model

- **Origin isolation (R-008)**: `InputEnvelope.source` and `OutputIntent.target` must be structurally validated on `platform + botAccount (+ channel/member)`. Consumers of `input.received` must not bypass origin filtering to broadcast to a fixed adapter; replies default to the origin entry.
- **Identity encoding (R-006)**: `scopeId`, `messageId`, `threadId` and `source` fields follow structured encoding in `keys.ts`; raw string concatenation as permission keys is forbidden. Unsupported modalities and reserved fields are rejected explicitly, never silently accepted.
- **Trust and prompt injection**: `trustLevel` can only decrease; attachment text, OCR/ASR results and platform event payloads are `untrusted`/`derived` and must be wrapped as untrusted data blocks when entering a model request. `privileged` is granted only to verified identities.
- **Redaction and bounded async (R-009)**: receipts, logs and errors are redacted; delivery waits, degraded retries and cancellation are bounded, and `dispose` reversibly clears listeners and in-flight handles. Failed turns never enter history.
- **Media permissions (R-010)**: `FileRef` resolution obeys scope/owner/kind and quarantine state; read-time hash mismatch triggers quarantine rather than passing corrupt bytes as valid input or output.

### 6. Evolution path

1. **0.1 (current baseline)**: keep `message.received`, `Message`, `session@1`, `adapter@1` and `ai.chat@1` unchanged. `sdk/src/modality.ts` provides type-level reservations; 044 lands multimodal parts at the model-request layer, 046 provides the `FileRef` foundation, and 043 validates the text/Markdown sink instance with inline faces.
2. **0.2 (incremental adoption)**: adapters and inbound pipelines emit `input.received` (with `InputEnvelope`) alongside `message.received`; existing consumers keep the old event while new consumers migrate by capability. `agent-command` first produces `OutputIntent` internally, with `kind: "text"` handed directly to the origin adapter's text/Markdown send path and reusing existing receipt semantics. No sink registry or breaking service-contract changes are introduced.
3. **0.3 and later (driven by real modules)**: as TTS, image generation, device and webhook modules mature, introduce capability declarations such as `tts@1` and independent sink modules, enabling declared degradation chains via `capabilities` and `policy`. Media `OutputIntent` travels by `FileRef`. Freezing an `io@1` contract and scheduling the retirement of `message.received` are evaluated only after cross-module consumers exist.

### 7. Explicit non-goals

- This decision implements no TypeScript types for `InputEnvelope`/`OutputIntent`/`OutputSink`, no SDK `io.ts`, no adapter changes, no sink modules and no mock examples.
- It does not modify the existing `Message`, `session@1`, `adapter@1`, `ai.chat@1` or `files.store@1` contracts.
- It does not prescribe platform-specific payloads, provider wire formats or media download/transcoding implementations, and it does not generalize 043's direct-link face policy into automatic degradation.

## Alternatives and rejection rationale

1. **Extend `Message.segments` unconditionally with every modality, origin and trust field**: rejected — breaks 0.1 backward compatibility, forces the kernel and all adapters to understand audio/sensor/event payloads, and cannot express output capability negotiation or receipts. Separate `InputEnvelope` and `OutputIntent` avoid this.
2. **Use 044's `ChatMessage` multimodal content parts as the module bus contract**: rejected — provider wire formats (such as `image_url` data URLs) change independently, and the model-request layer cannot express `correlation`, `trustLevel`, `target` or non-model consumers. Keeping the layers decoupled allows mapping on demand.
3. **Carry download URLs or base64 bytes in envelopes and intents**: rejected — signed URLs expire and pull SSRF/download policy into the bus, while base64 causes duplication and history leakage. Use `files.store@1` `FileRef` throughout (same rationale as ADR-0006).
4. **Keep a single `send(message)` with implicit in-adapter degradation**: rejected — missing capability negotiation and target validation cause cross-platform misrouting (R-008), and implicit degradation was rejected by real-device postmortems PM-0004/PM-0005. `capabilities` + `policy` + `deliveryStatus` make semantics explicit.
5. **Freeze `io@1` and implement a full sink set in 0.1/0.2**: rejected — violates "reserve contract headroom without pre-building implementations". 044/046/043 already validate all three layers; finalizing the contract once real consumers exist is safer.
6. **Free-form strings for origin/trust and raw concatenation for keys**: rejected — invites `platform:id` namespace confusion and privilege escalation (R-006). Use structured `source`, closed `trustLevel` and `keys.ts` encoding.
7. **Require synchronous receipt waiting across all sinks**: rejected — conflicts with bounded async and cancellation (R-009). Promise/event receipts with explicit wait bounds are used instead.

## Open questions

1. The coexistence window for `input.received` and `message.received`, dual-emit deduplication keys and the version retiring the legacy event must be set against the observed consumer list during the 0.2 adapter work.
2. Whether finer `trustLevel` granularity and authorized-origin rules (for example mapping group roles to `privileged`) merge with `session@1` permission policy awaits a dedicated authorization design.
3. Whether `DeliveryReceipt` is persisted/replayed in the audit ledger and reconciled with passive-reply quotas awaits concrete sink modules.
4. Schema registration, permission model and outbound allowlists for `action`/`device`/`webhook` payloads are deferred to corresponding output ADRs.
5. Backpressure and time limits for streaming audio or sensor readings in `InputEnvelope` depend on native bridge capabilities still to be measured.

## Consequences

- Documentation adds this ADR and cross-references from plan §2.2, refreshing `docs/index.json`; code, dependencies, version numbers and `rules/` are untouched.
- Implementation can proceed incrementally across SDK types, adapter inbound normalization, internal `agent-command` intent production and independent sink modules without mutual blocking; every landing change still obeys R-006–R-010 and existing quality gates.
