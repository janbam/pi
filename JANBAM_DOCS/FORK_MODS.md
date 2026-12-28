# Fork Modifications

Deliberate behavioral divergences of this fork (`janbam/pi-mono`) from upstream. Each entry records what changed, why, and where the change lives.

## Local pi-ai usage log

The fork appends one accounting record per final Models chat, image generation and classifier result to `~/.local/share/pi-ai/usage.jsonl` by default in Node and Bun. Set `PI_AI_USAGE_LOG=0` to opt out, including for synthetic workloads. The upstream tracing adapter remains optional. The observer excludes intermediate deferred results, prompts, content, headers, costs and error text. A failed append warns once and leaves inference intact.

Each record has a local UUID, message timestamp and observation time in Unix milliseconds, requested provider and model, available response model and ID, stop reason and normalized token components. Image and classifier records omit `usage` when the service reports no token counts. An optional `clientId` label attributes the record to the calling application: `createModels({ clientId })` sets the instance default, Pi's runtime uses `pi`, and a request's `clientId` option overrides either, so extensions calling `ctx.modelRegistry.completeSimple(...)`, `classify(...)` or `generateImages(...)` can label their own requests. The label never reaches providers; malformed labels are omitted. Requests internal to a provider bypass this observer.

The shared observer and `logModelUsage` in `packages/ai/src/telemetry.ts` also run at physical dispatch in `packages/coding-agent/src/core/model-runtime.ts`. Virtual routing forwards that result once. Coverage lives in `packages/ai/test/telemetry.test.ts` and `packages/coding-agent/test/model-runtime-cloudflare-compat.test.ts`.

## Extensions can persist session-global state outside the conversation tree

Upstream behavior: `CustomEntry` persists branch-local extension data in the conversation tree. Upstream's `SessionManager.inMemory(..., entries)` can restore a complete externally stored session; it is a loading mechanism, not another state record.

Fork behavior: extensions can read and write durable JSON values through `pi.getSessionState(key)` and `pi.setSessionState(key, value)`. Keys share one open last-write-wins namespace with no ownership restrictions. State records are append-only session metadata outside the conversation tree, transcript, compaction input, and model context, so `/tree` never rolls them back.

Record roles:

- `SessionHeader`: one `type: "session"` record with `id`, `version`, and `cwd`; owns session identity.
- `SessionStateEntry`: `type: "session"` plus `sessionState`, without `id`/`parentId`; owns fork-global extension values. Loaders must distinguish it from the header by shape, not by `type` alone.
- `CustomEntry`: `type: "custom"` with `id`/`parentId`; owns branch-local extension data and follows tree navigation.

Lifecycle semantics:

- Resume, reload, switch, and import replay state in physical file order.
- New sessions start empty.
- Forks, clones, and branch JSONL exports inherit one effective snapshot per key. Outgoing `session_shutdown` writes remain source-only because derivation occurs before shutdown.
- Validation or persistence failure leaves the last durable value unchanged; non-finite numbers are rejected recursively.
- State uses a `type: "session"` metadata envelope so older version 3 readers skip it instead of misclassifying it as a tree entry. Temporary flat `session_state` records are normalized on load.

Implementation:

- Storage, replay, compatibility normalization, derivation, and public data types: `packages/coding-agent/src/core/session-manager.ts`, `src/core/session-export.ts`
- Runtime lifecycle ordering: `packages/coding-agent/src/core/agent-session-runtime.ts`
- Extension API and bindings: `packages/coding-agent/src/core/extensions/`, `src/core/agent-session.ts`, `src/index.ts`
- Tests: `packages/coding-agent/test/session-manager/session-state.test.ts`, `test/extensions-runner.test.ts`, `test/suite/agent-session-runtime.test.ts`
- Docs and example: `packages/coding-agent/docs/extensions.md`, `docs/session-format.md`, `docs/sessions.md`, `examples/extensions/session-state.ts`

## OpenCode Go model costs use official prices scaled by usage allowance

Upstream behavior: opencode-go model costs are models.dev's nominal per-million-token prices.

Fork behavior: the generator fetches [OpenCode's public Go model list](https://opencode.ai/inference/go/v1/models), which replaced the tables in the [Go docs](https://opencode.ai/docs/console/go/). It matches rows to models.dev by exact endpoint ID and scales the base text rates by `60 / go.monthly_usage.go`. The allowance is for standard Go, not Go Plus or Go Teams. A $60 allowance keeps the nominal price, a $30 allowance doubles it, and a $15 allowance quadruples it. An explicit `null` monthly usage record denotes an unlimited promotion and scales prices to zero.

The override applies date-only multipliers active on the UTC generation date to the base text rates. It ignores context tier overrides and peak multipliers based on UTC hours or days of the week. Unknown multiplier conditions fail strict generation. Cache-write pricing follows the Console's base pricing row: a scalar rate or the `5m` rate, then `30m`, then the first rate other than `12h`.

Scope and guards:

- Only the `opencode-go` provider; `opencode` (Zen) keeps models.dev costs.
- A registered model absent from the official list keeps its models.dev cost and emits a warning.
- Strict generation fails if the endpoint is unreachable or returns invalid pricing. Non-strict generation falls back to models.dev costs.
- The generator fetches pricing only when models.dev lists opencode-go models.

Implementation:

- JSON parser and usage-scaling cost helper: `packages/ai/catalog/sources/opencode-go.ts`
- Source loading and provider finalization: `packages/ai/catalog/sources/index.ts`, `packages/ai/catalog/providers/opencode-go.ts`
- Tests: `packages/ai/test/opencode-go-pricing.test.ts` (parser units, cost scaling, strict generator integration with mocked fetches)

Merge note: v1.3.0 moves OpenCode endpoints to `/inference` and `/inference/go`. The fork retains upstream's API selection, including Gemini's Google API and MiniMax's Anthropic API, while applying Go pricing only to costs. The GLM Chat Completions override still emits z-ai thinking fields without `clear_thinking`.

Merge note: v1.6.0 splits model generation into source loading and provider definitions. The Go finalizer replaces the full `cost` object so a matched model cannot retain unscaled context tiers. This controls the bundled catalog. A newer pi.dev runtime overlay can still replace the bundled Go entries with nominal prices, including when loaded from the local catalog cache.

## /tree: Enter navigates directly, tab opens the summary menu

Upstream behavior: confirming a navigation target in `/tree` always prompts "Summarize branch?" (No summary / Summarize / Summarize with custom prompt) unless the `branchSummary.skipPrompt` setting suppresses it.

Fork behavior:

- `enter` on a tree entry navigates there immediately, no prompt, no summary.
- `tab` navigates and opens the summary menu. Escape in the menu returns to the tree with the previous selection; the custom-prompt retry loop is unchanged.

`tab` was chosen over a modified-Enter chord because it is delivered by every terminal as a plain byte (`\t`) with no Kitty-protocol requirement.

Implementation:

- New keybinding `app.tree.confirmSummaryMenu`, default `tab`: `packages/coding-agent/src/core/keybindings.ts`
- `TreeList.onSelect(entryId, showSummaryMenu)`: `packages/coding-agent/src/modes/interactive/components/tree-selector.ts` (plain confirm passes `false`, the summary-menu binding passes `true`)
- Menu gating in the tree navigation callback: `packages/coding-agent/src/modes/interactive/interactive-mode.ts` (`showTreeSelector`)
- Regression tests: `packages/coding-agent/test/tree-selector.test.ts`
- User docs: `packages/coding-agent/docs/keybindings.md`, `docs/sessions.md`, `docs/settings.md`

Consequence: the `branchSummary.skipPrompt` setting has no consumer anymore and is marked obsolete in the settings docs.

## Extension shortcuts can be dispatched from the `/tree` selector

Upstream behavior: extension shortcuts registered with `pi.registerShortcut()` are wired only into the default editor (`defaultEditor.onExtensionShortcut`), so they never fire while a picker such as `/tree` owns the input. Extensions also have no way to read which tree node is selected.

Fork behavior: `pi.registerShortcut(key, { contexts: ["editor", "tree"], handler })`. `contexts` defaults to `["editor"]`, so existing extensions are unaffected. A `tree` shortcut receives keys the tree selector's own keybindings declined, before they would become type-to-search input. Pi closes the selector, runs the handler with the selected entry (`entryId`, `entryType`, `role`, `text`) while the session is still on the branch the user was looking at, and then applies the handler's returned `{ navigateTo?, editorText?, reopenTree? }`.

The pre-navigation ordering is the point of the feature: an extension can read the later turns of the current thread (via `ctx.sessionManager`) before navigation truncates the active branch, then ask pi to branch at the selected entry with rewritten prompt text.

Guards: only one tree handler runs at a time, and a navigation whose dispatch-time leaf no longer matches the current leaf is dropped instead of truncating a branch the user extended meanwhile.

Merge note: v1.10.0 treats a user or custom message as a navigation target whose resulting leaf is its parent, even when that message is already the current leaf. Extension shortcuts use the same rule so rewriting the current prompt removes the original from the active branch.

Implementation:

- Types (`ExtensionShortcutContext`, `ExtensionShortcutTreeSelection`, `ExtensionShortcutInvocation`, `ExtensionShortcutResult`, `ExtensionShortcutHandler`) and the `registerShortcut` signature: `packages/coding-agent/src/core/extensions/types.ts`, exported via `src/core/extensions/index.ts` and `src/index.ts`
- `contexts` default: `packages/coding-agent/src/core/extensions/loader.ts`
- Selector hook `TreeSelectorComponent.onExtensionShortcut`: `packages/coding-agent/src/modes/interactive/components/tree-selector.ts`
- Dispatch, result application, and the extracted `performTreeNavigation` shared with the normal confirm path: `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
- Tests: `packages/coding-agent/test/tree-selector.test.ts`, `test/interactive-mode-tree-shortcut.test.ts`, `test/extensions-runner.test.ts`
- Docs and example: `packages/coding-agent/docs/extensions.md`, `packages/coding-agent/examples/extensions/tree-shortcut.ts`

Note: shortcut keys are still validated against built-in *editor* keybindings, so keys reserved there (`ctrl+c`, `ctrl+g`, ...) are rejected even for tree-only shortcuts.

## Extensions can make model-aware one-off requests

Upstream behavior: extensions can make one-off requests through `ctx.modelRegistry.complete()`, but that API accepts provider-specific options. An extension holding a Pi thinking level must translate it into each provider's wire format and separately account for models that cannot honor the requested level.

Fork behavior: `ctx.modelRegistry.completeSimple()` accepts provider-neutral options, including the complete Pi thinking vocabulary (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). The Models boundary clamps the requested level against model metadata before the provider adapter encodes it. Omitted reasoning means `off`; an always-thinking model receives its lowest supported level instead.

The same normalization applies to the public Pi compatibility API and Models implementation, so the TUI, CLI, and extensions share one policy boundary. Raw API-specific requests remain unchanged for callers that deliberately own provider payload semantics.

Merge note: v0.99.1 adds mixed chat, image, and classifier catalogs. Chat validation runs before fork reasoning normalization. Virtual one-off requests route first, then normalize against the physical model's metadata.

Merge note: v1.0.0 moves the harness tests into `packages/durable`. Its compaction tests assert that the session thinking level reaches summary requests, so the fixture model in `packages/durable/test/harness-compaction.test.ts` declares `reasoning: true`; the faux default (`reasoning: false`) is clamped to `off` by the fork.

Merge note: v1.3.0 moves Kimi Coding to Chat Completions. The fork still clamps omitted and explicit `off` reasoning to supported metadata before encoding: K3 sends its lowest effort, while Highspeed keeps thinking enabled without an effort field. `packages/ai/test/models-simple-reasoning.test.ts` covers both payloads.

Merge note: v1.4.0 adds model-request telemetry. Telemetry retains the requested thinking level; provider dispatch still receives the fork's model-normalized level.

Implementation:

- Model-aware options and shared normalization: `packages/ai/src/types.ts`, `packages/ai/src/models.ts`
- Compatibility entry point: `packages/ai/src/compat.ts`
- Extension runtime and facade: `packages/coding-agent/src/core/model-runtime.ts`, `packages/coding-agent/src/core/model-registry.ts`
- Extension docs: `packages/coding-agent/docs/extensions.md`
- Regression coverage: `packages/ai/test/models-simple-reasoning.test.ts`, `packages/ai/test/openai-completions-tool-choice.test.ts`, `packages/ai/test/zai-coding-plan-models.test.ts`, `packages/coding-agent/test/model-runtime-auth-options.test.ts`

## Thinking keybindings rebound; backward cycling added

Upstream behavior: `app.thinking.cycle` is `shift+tab`, `app.thinking.toggle` is `ctrl+t`, and thinking level cycling is forward-only.

Fork behavior: `app.thinking.toggle` is `ctrl+h`, `app.thinking.cycle` is `ctrl+t`, and the new `app.thinking.cycleBackward` (default `ctrl+alt+t`) steps down the available level list. `AgentSession.cycleThinkingLevel(direction?)` and RPC `cycle_thinking_level` / `RpcClient.cycleThinkingLevel(direction?)` accept an optional direction; omitted direction cycles forward.

`ctrl+alt+t` was chosen over `ctrl+shift+t` because the legacy encoding (ESC prefix + control byte) distinguishes Ctrl+Alt+T from plain Ctrl+T in every terminal, while Ctrl+Shift+T is indistinguishable from Ctrl+T without the Kitty keyboard protocol (see the reverted keybinding experiment below for a related failure).

Implementation:

- Defaults and action id: `packages/coding-agent/src/core/keybindings.ts`
- Direction-aware cycling: `packages/coding-agent/src/core/agent-session.ts`
- Interactive dispatch, startup hints, help overlay: `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
- Extension conflict allowlist: `packages/coding-agent/src/core/extensions/runner.ts`
- RPC command and client: `packages/coding-agent/src/modes/rpc/rpc-types.ts`, `rpc-client.ts`, `rpc-mode.ts`
- Tests: `packages/coding-agent/test/keybindings.test.ts`, `test/suite/agent-session-model-extension.test.ts`, `test/rpc-prompt-response-semantics.test.ts`, `test/rpc.test.ts`
- Docs: `packages/coding-agent/docs/keybindings.md`, `docs/quickstart.md`, `docs/rpc.md`, `README.md`, `CHANGELOG.md`

## Prompt-cache warming: fork policy on upstream's `CacheWarmer`

Upstream behavior: `cacheWarming` defaults to `idle` since v1.5.1. `CacheWarmer` replays the last captured request with a one-token cap at 90% of the TTL, only while the $0.05 expected-savings floor holds, for at most 60 min (running) or 30 min (idle), and only for requests captured in the current process. Failed refreshes are rescheduled silently; the miss cost uses the 5-minute write rate even for 1-hour entries.

Fork behavior:

- `cacheWarming` defaults to `off`.
- `-kw` / `--keep-cache-warm` and `/warm [on|off]` set a process-only override (never persisted, survives `/resume` and `/new`). Effective mode `on` = warm while running and idle without the savings floor; economics are still computed for `/session`, and `cache_warming_decision` extensions can still stop it. Bare `/warm` reports the state.
- One age cap for both phases: `cacheWarmingMaxAgeMinutes` (default 60, `/settings` number field), counted from the last real request.
- Refresh 10 s before expiry, scheduled from the dispatch time of the last real request or refresh; the late-timer guard keeps half the margin (5 s).
- Every `anthropic-messages` model refreshes with `max_tokens: 0` (documented pre-warm, no output billed), including proxies: only models with a declared `promptCache` are warmed, and a proxy rejecting the pre-warm fails the refresh visibly. The adapter sends `maxTokens: 0` requests non-streaming without server-side fallbacks and reads the JSON `BetaMessage`. Other APIs keep the one-token replay.
- A refresh counts only with `usage.cacheRead > 0`; a refresh without a read, or a failed refresh, stops warming with `status.failed`.
- Miss cost for `long` retention prices the rewrite at the 1-hour rate (`cacheWrite1h`).
- Indicator above the editor while the effective mode is not `off`: held-warm time since the last real request, refresh count, maintenance cost, stop reason; warning border on failure. 1 s ticker.
- Resume: after `bindExtensions` (session resume, `/fork`) and when idle warming is enabled (immediately while idle, at settlement when enabled mid-run), `CacheWarmer.restore()` rebuilds the transcript's last request (projection before the last assistant message, `context` hooks, `convertToLlm`, agent request options) and derives the lease from the last assistant timestamp and later `cache_warm` entries. No custom markers. Compaction, branch summaries, and context edits after that request, a model change, or an expired entry prevent the restore.

Merge note: fork request options carry the unresolved Pi thinking level (`ModelsSimpleStreamOptions`, see model-aware requests above), so `CacheWarmer`'s helpers accept that type and `isReplayable` judges the clamped level. The constructor takes a policy getter (`{ mode, maxAgeMs }`) instead of upstream's mode getter, plus an optional request-rebuild function.

Virtual-model selections are not warmed or restored. Upstream's current-context policy rejects their routed physical requests; transcript restore also skips them so a replay cannot route to a different model.

Merge note: v1.4.0 centralizes provider attribution in the client identity. Live and restored warm requests both use the shared request-options builder so the fork's replay path retains upstream's identity policy.

Merge note: v1.6.0 adds provider continuation, including Anthropic message threads. Warming replays the full prefix with continuation disabled and leaves live thread state alone. The shared policy in `packages/ai/src/cache-warming.ts`, which the bundled apps use, checks replay safety against the model-normalized reasoning level (v1.12.0 removed the p2 app and the fork's changes to it). The CLI retains the fork policy and zero-token Anthropic pre-warm.

Implementation:

- Policy, scheduling, restore: `packages/coding-agent/src/core/cache-warmer.ts`
- Override holder, policy getter, request rebuild: `packages/coding-agent/src/core/sdk.ts`, `src/core/agent-session-services.ts`, `src/main.ts`; `-kw`: `src/cli/args.ts`
- Session API (`setCacheWarmingOverride`, `cacheWarmingMode`, restore triggers): `packages/coding-agent/src/core/agent-session.ts`
- Settings: `packages/coding-agent/src/core/settings-manager.ts`, `src/core/settings-defaults.ts`, `src/core/settings-schema.ts`, `src/modes/interactive/components/settings-selector.ts`
- `/warm`, `/session`, indicator: `packages/coding-agent/src/modes/interactive/interactive-mode.ts`, `components/cache-warming-indicator.ts`, `chat-viewport.ts`, `src/core/slash-commands.ts`
- `max_tokens: 0` pre-warm: `packages/ai/src/api/anthropic-messages.ts`
- Tests: `packages/coding-agent/test/cache-warmer.test.ts`, `test/sdk-stream-options.test.ts`, `test/settings-manager.test.ts`, `test/args.test.ts`, `packages/ai/test/anthropic-cache-prewarm.test.ts`
- Docs: `packages/coding-agent/docs/settings.md`, `docs/usage.md`, `README.md`

## Escape pauses the run at the next turn boundary

Upstream behavior: Escape while streaming aborts the stream and running tools immediately.

Fork behavior: `app.turn.pause` (default `escape`) arms a pause. The run finishes its current tool batch, persists the tool results, and holds before the next LLM request. Pressing Escape again before the hold lands cancels it. While held, the editor border is bright red; typing a message continues the run with that message, and `app.turn.resume` (default `escape`) continues without injecting anything. Messages typed while the pause drains are parked and sent serially after it lands. The flush is scheduled after the `agent_settled` dispatch (a `prompt()` issued inside it is deferred and could not be awaited or caught); messages stay parked while another run owns the session, and a failed send re-parks the rest. A triggered extension turn (`sendCustomMessage` with `triggerTurn`) supersedes a held pause like a new prompt. `app.interrupt` (defaults `ctrl+escape`, `ctrl+\`) keeps the old hard-abort behavior and discards a held pause with a persisted "Operation aborted" marker. A text-only final turn or a tool batch whose results all set `terminate: true` ends normally instead of holding, because resuming would issue a request the run was never going to make. A held run keeps its per-run system prompt (`before_agent_start` result) for the resume; discarding the hold (new prompt, abort, `abortPausedTurn`, tree navigation) clears it. Aborting an active, non-paused run keeps those prompt options until settlement, including when an extension calls `ctx.abort()` from `turn_end` after a successful non-terminating tool result. The loop's next-turn refresh must not persist removal patches for that run's structured prompt sections while the abort drains.

Implementation:

- Pause state, `requestPause()`, `resumePaused()`, `abortPausedTurn()`: `packages/coding-agent/src/core/agent-session.ts`. The hold is a `finishTurn` hook returning `{ action: "end" }`, installed after upstream's boundary hooks so extension `turn_end` drafts still persist. A held run skips post-run recovery and `agent_before_settle`; resume runs the staged post-run pass, one `continue()`, then the shared settle loop (`_settleAgentRun`).
- Keybindings: `packages/coding-agent/src/core/keybindings.ts`; `ctrl+escape` key matching: `packages/tui/src/keys.ts`
- Interactive dispatch, parked messages, red border: `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
- Tests: `packages/coding-agent/test/suite/agent-session-pause.test.ts`, `test/interactive-mode-pause-flush.test.ts`

Merge note: v0.87.0 removed `shouldStopAfterTurn`, which the pause originally used; it now chains on `finishTurn`.

## RPC pause and in-place tree navigation

Fork-owned `pause`, `resume`, `abort_paused` and `navigate_tree` expose the interactive controls to pi-hub and pi-gui through RPC and `RpcClient`. `AgentSession` publishes `pause_state_change` on transitions and `get_state` reports both flags. Resume acknowledges startup and keeps shutdown pending through settlement. Navigation returns the active leaf and optional editor text or summary. `abort` also interrupts a running branch summary.

Implementation and proof in `packages/coding-agent/`: `src/core/agent-session.ts`, `src/modes/rpc/`, `docs/rpc-commands.md`, `docs/json.md` and `test/rpc-prompt-response-semantics.test.ts`.

## Fork system prompt

Upstream behavior: the default prompt starts with the pi-harness introduction, includes a pi documentation routing section, and says "Be concise in your responses". An empty `--system-prompt ""` falls back to the default prompt.

Fork behavior: the preamble is "You are the top senior software engineer and system architecture designer.", the conciseness rule is stricter (high-signal, no preambles or hedging, ask about ambiguities), and the pi documentation section is omitted. An explicit empty custom prompt is a valid empty base prompt; only `undefined` selects the default. `--append-system-prompt ""` likewise disables appended prompts, replacing `APPEND_SYSTEM.md` discovery. Appended prompts (`--append-system-prompt`, `APPEND_SYSTEM.md`) are inserted verbatim after the preceding section with a blank line in between; upstream wraps them in `<addendum>` tags. They remain the `addendum` section for transcript diffs. `packages/coding-agent/src/core/system-prompt.ts` (`buildSystemPromptSections`).

Since v1.6.0, OpenAI Codex follows upstream's leading developer item format and omits top-level `instructions` for every request. A missing or explicitly empty system prompt still sends no placeholder or developer item. `packages/ai/src/api/openai-codex-responses.ts` (`buildRequestBody`), test `packages/ai/test/openai-codex-stream.test.ts`.

`-nd` / `--no-cwd` omits the `<cwd>` system prompt section for the process, including an extension-supplied replacement for that section. It does not change the working directory used for tools, resource discovery, or sessions. The SDK can select the same behavior with `createAgentSession({ noCwd: true })`.

Merge note: v1.10.0 adds the selected model as a separate `<model>` section. It can still appear with an explicitly empty base prompt and `--no-cwd`. Terminal resume commands carry `--no-cwd` or `-nd` forward as typed.

Implementation: `packages/coding-agent/src/core/system-prompt.ts` (`buildSystemPromptSections`, `buildRules`), `src/core/resource-loader.ts`, `src/cli/args.ts`.

Tests adjusted for the fork prompt: `packages/coding-agent/test/system-prompt.test.ts`, `test/system-prompt-updates.test.ts`, `test/suite/agent-session-boundaries.test.ts` (replacement text sized to cross the compaction threshold without the docs section), and `packages/evals/test/harness.test.ts` (docs-stripping variant tests skipped because the section does not exist). Consequence: upstream's docs eval runner (`packages/evals`, both `with_docs` and `without_docs` variants) does not work in the fork.

## Triggered-run prompt inheritance retired in v1.2.0

This divergence is retired. Previously, triggered custom-message runs skipped `before_agent_start`, and the fork recovered extension prompt sections from the transcript to avoid removing them during next-turn refresh. It also prepared the full prompt before the triggered run's first request ([#48](https://github.com/janbam/pi-mono/issues/48)).

Upstream v1.2.0 now sends user and triggered custom-message runs through the same `_startRun` and `_prepareRun` lifecycle, invokes `before_agent_start` for both, and prepares the first request. The fork adopts this behavior and removes the transcript-section recovery path.

**Breaking change:** Every run starts from fresh base prompt options. Prior extension sections are no longer automatically inherited by triggered runs. Extensions must set `event.systemPromptOptions.sections.<name>` in `before_agent_start` for each triggered run where the section should remain. Omitting it, including by skipping `event.messageType === "custom"`, removes it. Identical hook output still produces no prompt delta, so cache stability is preserved without transcript inheritance.

The pause divergence remains: a resumed held run retains its original per-run prompt and does not dispatch a new `before_agent_start`; a new user or triggered run supersedes the hold and performs fresh setup.

Implementation and proof: `packages/coding-agent/src/core/agent-session.ts`, `test/system-prompt-updates.test.ts`, `test/suite/agent-session-pause.test.ts`. Migration guidance: `packages/coding-agent/docs/extensions.md` and `CHANGELOG.md` under Unreleased Breaking Changes.

## Direct registered-tool execution

Fork behavior: `AgentSession.executeTool()` for SDK hosts, `pi.executeTool()` for extensions, and RPC commands `get_all_tools` / `execute_tool` run a registered tool by name without starting an agent turn or appending a tool-result message. Argument preparation, schema validation, `tool_call` blocking, `tool_result` mutation, and lifecycle events behave as for model-requested calls.

Merge note: v0.99.1 introduces nested `ctx.executeTool()` with its own `ExecuteToolOptions`. The fork's direct-call type is now `DirectExecuteToolOptions`; extensions importing the previous name for `pi.executeTool()` must update their import. Direct execution shares upstream's `runToolCall` policy and supports nested calls without adding transcript entries. Trusted direct callers can execute inactive or hidden registered tools; exposure controls model and codemode discovery, not the direct API.

Implementation: `packages/coding-agent/src/core/agent-session.ts`, `src/core/extensions/types.ts`, `src/modes/rpc/`. Tests: `test/suite/agent-session-execute-tool.test.ts`, `test/rpc-direct-tool-execution.test.ts`.

## Smaller fork additions

- Status messages retain their own text across theme redraws. Upstream v0.99.1 rebuilds every status from one shared latest-message field, which rewrites older transcript statuses. The fork snapshots each message and replaces only immediately consecutive status rows. `packages/coding-agent/src/modes/interactive/interactive-mode.ts` (`showStatus`), tested in `test/interactive-tui.test.ts`.
- Retired in v1.12.0: the Copilot restriction for Claude Opus 5.5 (`off` and `minimal` unavailable). Upstream's `packages/ai/catalog/providers/github-copilot.ts` now yields the same levels without our entry in `THINKING_LEVEL_OVERRIDES`. `packages/ai/test/github-copilot-anthropic.test.ts` still covers it.
- GLM-5.3 and GLM-5.3 Flash use always-on thinking on hosts with effort levels. `packages/ai/catalog/families/glm.ts` offers low, high and max, also on hosts whose upstream catalog entry lists no levels (Cloudflare AI Gateway, Vercel AI Gateway, NVIDIA). Until v1.12.0 Cloudflare had low, medium and high; it now documents low, high and max and turns `medium` into max. The fork's own effort flag for Z.AI is gone, because upstream derives it from the levels models.dev lists. Together uses upstream v1.10.0's on/off toggle because its API does not accept effort levels. `packages/ai/test/zai-coding-plan-models.test.ts` covers the supported levels, and `test/openai-completions-tool-choice.test.ts` covers payloads.
- `--log-api-requests <file>` writes every outgoing provider request (URL, method, redacted headers, body, status, duration) as JSONL by wrapping global `fetch`, plus every outgoing WebSocket message (`method: "WS"`, e.g. OpenAI Codex's default `auto` transport) by wrapping global `WebSocket`. Amazon Bedrock's node:http transport is not covered. `packages/coding-agent/src/core/api-request-logging.ts`, test `test/api-request-logging.test.ts`.
- The Node-only WebSocket logger uses explicit Undici types because upstream v1.4.0's IndexedDB source loads DOM globals into the aggregate typecheck. Runtime socket construction and sends are unchanged.
- `/export <file>.md` exports the visible conversation as Markdown with thinking omitted and tools rendered like interactive mode, including upstream v1.2.0's extension renderer resolvers for unregistered tools. `packages/coding-agent/src/core/session-export.ts` (`exportSessionToMarkdown`), `AgentSession.exportToMarkdown()`, test `test/export-markdown.test.ts`.
- Interactive mode prints a turn-usage line (uncached input, output, cache read, cache write, cost) after every foreground run. It counts tool-reported usage and usage recorded through upstream's `pi.appendUsage()` during that run. Compaction and cache warming have separate accounting. `interactive-mode.ts` (`showTurnUsage`), test `test/interactive-mode-turn-usage.test.ts`.
- Transcript rendering orders entries chronologically, so the latest `[compaction]` box sits after the kept tail on resume and rebuild instead of being hoisted to the top (upstream renders `buildContextEntries()` in model-context order, which prepends the compaction). All render paths (initial render, chat rebuild, both live compaction handlers) go through `renderTranscript()`, which orders entries with `buildTranscriptEntries()`, in `interactive-mode.ts`; model context is unchanged. Upstream v1.11.0 adds an "[earlier messages compacted]" box above the kept messages after a live compaction only, since its reopened sessions start with the summary. Ours don't, so the fork shows the box on resume and rebuild too. Test `test/interactive-mode-compaction.test.ts`.
- Shift+Enter under tmux: `matchesKey`/`parseKey` treat legacy `\x1b\r` and `\n` as shift+enter regardless of Kitty protocol state (upstream only does so while Kitty is active and otherwise reads `\x1b\r` as alt+enter and `\n` as enter). `packages/tui/src/keys.ts`.
- `packages/pless`: a Markdown pager CLI on the pi-tui renderer. It must carry the lockstep workspace version and exact matching `@earendil-works/*` dependency versions, or npm installs a nested published copy. Since v1.12.0 `./test.sh` runs a fixed list of suites, so pless is listed in `scripts/test-all.mjs` and `scripts/test-suite.sh`.
- The v1.4.0 Cloudflare test dependency overrides are retired in v1.6.0. Upstream's lockfile now uses Zod `4.6.6` and Undici `7.30.1` on the affected paths. Workerd and Bun's real-worker lifetime tests require a host with AVX.
- Durable adopts upstream v1.10.0's 120-second test and hook timeouts. The fork retains 180 seconds for its slowest 20,000-task retention and ownership cases on hosts with slower SQLite commits. `packages/durable/test/harness-scheduler-retention.test.ts`, `test/harness-ownership.test.ts`.
- Native extension ESM and CJS imports resolve shared Pi packages to the host copy while resolving extension-owned dependencies locally. This preserves package identity even when a nested Pi copy is installed. `packages/coding-agent/src/core/extensions/loader.ts`, `test/extension-native-host-aliases.test.ts`.
- OpenAI Codex WebSocket session caching handles concurrent cold connects and in-flight evictions without leaking sockets or timers: a racing connect that resolves after another socket already owns the `(sessionId, accountId)` slot stays ephemeral and closes on release instead of overwriting the cached entry, `release()` closes and skips idle-timer scheduling if the entry is no longer in `websocketSessionCache`, and idle timers call `.unref?.()`. `packages/ai/src/api/openai-codex-responses.ts` (`acquireWebSocket`, `createCachedWebSocketRelease`, `scheduleSessionWebSocketExpiry`), `packages/ai/test/openai-codex-stream.test.ts`.
- `ExtensionRunner.emitContext()` preserves mid-conversation `role: "system"` deltas in place across `context` handlers that trim, prepend, or splice the visible conversation while keeping surviving message references in order (upstream [earendil-works/pi#13295](https://github.com/earendil-works/pi/issues/13295)). Upstream collapses every system message into one leading `getCurrentSystemMessage()` head whenever `returned` differs from `visible`, which rewrites `instruction_0` after later prompt updates (e.g. `AGENTS.md` edits under a window-trimming `context` extension like `pi-agent-comms`) and causes GPT-6.2+ to drop all earlier reasoning items as `prefix_mismatch`. The fork folds only system messages at or before the first surviving conversation message into the leading head, re-anchors later system messages relative to surviving references, and falls back to folding all system messages into the head when no references survive monotonically (e.g. cloned or reordered lists). `packages/coding-agent/src/core/extensions/runner.ts` (`restoreSystemMessages`), `packages/coding-agent/test/suite/regressions/9789-context-handler-system-messages.test.ts`.
- `compaction.compactSmallSessions` (default `false`, toggle "Compact small sessions" in `/settings`) allows compaction when the conversation fits within `keepRecentTokens`. With the setting on, the newest valid cut point determines what stays raw. System messages still count toward total context usage and stay outside the recent conversation budget. Applies to manual and automatic compaction. `packages/coding-agent/src/core/compaction/compaction.ts` (`findProjectedCutPoint`), `settings-manager.ts`, `settings-selector.ts`, test `test/compaction.test.ts`.
- TUI wrapping drops the extra blank row created when ANSI-styled trailing spaces overflow. `wrapSingleLine()` carries the style into the next row only when another token arrives. Explicit blank lines still render. `packages/tui/src/utils.ts`, `packages/tui/test/wrap-ansi.test.ts` ([#81](https://github.com/janbam/pi-mono/issues/81)).
- `/abort` slash command hard-aborts the running operation exactly like `app.interrupt` (streaming turn and tools, running `!` bash command, or a held pause), without needing a terminal that reports `ctrl+escape`. Both entry points share `abortCurrentOperation()`. `packages/coding-agent/src/modes/interactive/interactive-mode.ts` (handled beside `/quit`, before any queueing), `src/core/slash-commands.ts`, `docs/slash-commands.md`.

## Fullscreen mouse-wheel scrolling has a configurable step

Upstream behavior: `fullscreenWheelScrollLines` accepts a number from 1 to 100 or `"auto"`. The default `"auto"` accelerates wheel events outside local macOS terminals. Alt-wheel multiplies the current step by five.

Fork behavior: `fullscreenWheelScrollLines` controls the normal wheel step and defaults to 1. `/settings` accepts a free-form number instead of a preset list; persisted values are rounded down and clamped to at least 1. Alt-wheel always moves one line for precision. Changes apply immediately to an active fullscreen renderer and also when switching into fullscreen mode.

Merge note: upstream's `WheelScrollAccelerator` remains available to renderer callers, including `"auto"`. Fork settings retain the numeric policy with no upper cap; invalid persisted values, including `"auto"`, resolve to 1.

Implementation:

- Settings persistence, defaults, published schema, and `/settings` input: `packages/coding-agent/src/core/settings-manager.ts`, `src/core/settings-defaults.ts`, `src/core/settings-schema.ts`, `src/modes/interactive/components/settings-selector.ts`, `src/modes/interactive/interactive-mode.ts`
- Fullscreen renderer behavior and wiring: `packages/tui/src/tui-alt-screen.ts`, `packages/coding-agent/src/modes/interactive/tui-renderer.ts`
- Tests: `packages/tui/test/tui-alt-screen.test.ts`, `packages/coding-agent/test/settings-manager.test.ts`, `test/settings-selector.test.ts`, `test/interactive-tui.test.ts`
- User documentation: `packages/coding-agent/docs/settings.md`

## Known upstream integration limitation (since v0.99.1, still present in v1.4.0)

Radius browser sign-in can stall when a failed code exchange is followed immediately by another login. The one-shot shared OAuth callback server sends a keep-alive response, then closes. A pooled client can reuse that closed loopback socket and fail with `UND_ERR_SOCKET`, leaving the new callback waiter pending. The `packages/ai/test/radius-oauth.test.ts` test "exchanges the browser callback code before showing the sign-in page" (failed exchange, then a second login) reproduces this deterministically on Node 24.13.0 and fails `./test.sh`. Keeping upstream's callback-server behavior unchanged was an explicit integration decision. `packages/ai/src/auth/oauth/callback-server.ts`, `packages/ai/src/auth/oauth/radius.ts`.

## Keybinding experiments that were reverted

An attempt to move the follow-up queueing keybinding (`app.message.followUp`) from `alt+enter` to the four-modifier chord `ctrl+alt+super+a` (emitted by a keyd remap of physical `Alt+Enter`) was reverted: the chord never reliably reached pi. Tested both without tmux and with Kitty-protocol passthrough enabled, so tmux is ruled out as the cause — the loss is in keyd's emitted events or the terminal's encoding of the chord, unresolved. `app.message.followUp` remains at the upstream default `alt+enter` and the keyd remap is unused.
