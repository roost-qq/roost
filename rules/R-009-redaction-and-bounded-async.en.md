<!-- SPDX-License-Identifier: MPL-2.0 -->

# R-009 Secret-redaction surfaces and cancellable/bounded async

## Identifier

R-009

## Source

Postmortem `PM-0002` (review #23 incomplete redaction, delayed cancellation, `extra`/baseUrl boundaries; #25 unbounded `reader.cancel()` after `[DONE]`; #24 error logs leaking bodies, failed turns); convention `docs/conventions/boundaries.en.md`.

## Rule

1. **Enumerated redaction surfaces**: the secret set must cover the primary key and all auth header values (`authorization`/`proxy-authorization`/`x-api-key`/`api-key`/`cookie`, plus custom headers whose names contain `token`/`secret`/`key`/`auth`); the single redaction gate must cover top-level error messages, nested `cause` chains, `statusText`, response body summaries, stream `error` objects, `onDelta` callback exceptions, config/request validation errors, agent error logs and error replies; never log full user bodies or raw provider-echoed payloads; errors/logs/returns never contain keys or auth header values.
2. **Reserved fields and boundary inputs**: extension parameters must not override reserved fields (provider `extra` must reject `model`/`messages`/`stream`/`temperature`/`max_tokens`); URLs/config must reject any query/fragment marker (including empty `?`/`#`); truncation respects Unicode boundaries without dangling surrogates; malformed inputs yield readable errors.
3. **Prompt cancellation**: streaming checks the abort signal at each event/callback boundary (remaining events in the same chunk are not processed or accumulated after abort, rejecting with readable `aborted`); retry backoff/waits race caller `AbortSignal` and module `dispose()` and end immediately without further attempts; listeners and timers are cleaned after timeout/abort.
4. **Bounded cleanup**: `reader.cancel()` and similar cleanup must use a short timeout or non-blocking best-effort cancel with errors swallowed, so requests, unloads and `dispose()` never hang forever; error paths behave like normal paths.
5. **Failed turns**: turns whose model call or delivery fails must not pollute the next context (commit only after successful delivery or roll back equivalently) and record delivery status.

## Gate / Test

Code review plus fault-injection/pathological-stream tests (never-resolving cancel/sleep, abort mid-chunk, redaction across cause chains/custom headers/statusText, `extra` reserved fields, baseUrl boundaries); fault fixtures landed in 022; first regression suite in 021; failed-turn history exclusion and redacted/code-point-bounded error summaries/log bodies landed in 024.

## Effective version

0.1.0 (effective immediately; fixes in 021/022/024).

## Status

active

## References

`docs/conventions/boundaries.en.md`, `docs/postmortems/0002-first-review-p1-postmortem.en.md`, `packages/ai-provider-openai-compatible/README.md`.
