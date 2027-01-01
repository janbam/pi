# What this fork does differently

For whoever merges `earendil-works/pi` into `janbam/pi`, branch `main`. Each entry is a difference that is live now: what it has to keep doing, and what in upstream's changes could break it without a conflict. What changed and why is in the PR (`gh pr view <n> --repo janbam/pi`), not here.

A PR that adds, changes or drops a difference changes this file too, and raises the fork's version. A dropped one leaves its section and gets a line under "Retired". This lists the PRs the file doesn't know (none is right):

```sh
git log --no-merges --format=%s upstream/main..HEAD | grep -oE '\(#[0-9]+\)$' | tr -d '()' | while read -r pr; do grep -qE "$pr\b" FORK.md || echo "$pr"; done
```

## The fork's version (#98)

**Upstream's version with one more number, ours:** `1.12.0.1` is our first version on upstream 1.12.0. It lives in `apps/roam/src/api/v1/janbam-fork.ts`. npm knows only three numbers, so the same version is written three ways:

| Written | Where |
| --- | --- |
| `1.12.0.1` | in words, on the Plugins page, by `pi-roam --version` and `pi-roam status` |
| `1.12.0+janbam.1` | Pi Roam's version, as it reports it: semver compares it as upstream's 1.12.0 |
| `^0.0.0-janbam.1.12.0.1` | a plugin's peer range: this fork version or a later one, also on a later upstream |

**When it moves**

- A PR that changes what the fork offers, or merges upstream commits, raises the last number by one.
- A merge that moves upstream's version sets `upstream` to it and starts the last number again at 1. 1.13.0.1 is later than 1.12.0.9. Don't ask plugins for a version on an upstream prerelease: 1.13.0-rc.1 would count as later than 1.13.0.
- Every merge sets `base`, the exact upstream commit. `test/janbam-fork.test.ts` fails while `upstream` or `base` is behind; nothing checks that `number` was raised.

**What a plugin asks for**, as `peerDependencies["@earendil-works/pi-roam"]`:

| The plugin | Asks for | Upstream | This fork |
| --- | --- | --- | --- |
| needs nothing of the fork, ours or anyone's | `^1.12.0` | installs it | installs it, when its upstream version is high enough |
| needs the fork | `^0.0.0-janbam.1.12.0.1` | refuses it | installs it from that fork version on |
| needs what upstream has since 1.14.0 and the fork earlier | `^1.14.0 \|\| ^0.0.0-janbam.1.12.0.1` | installs it from 1.14.0 on | installs it |

A range only guards installs and updates. A plugin already installed is still loaded, marked "needs Pi Roam". So a plugin that needs the fork also starts each facet that does with `import "@earendil-works/pi-roam/v1/janbam-fork";`, which upstream can't build. The range has no upper end: whoever removes something from the fork looks at the plugins using it.

**At a merge** Keep both ways to fit in `peerRangeFits` (`apps/roam/src/plugin-sources/versions.ts`): upstream's plugins must install as on upstream, and a range that doesn't name the fork is never judged by the fork's form. A new plugin (`pi-roam plugin new`) asks for upstream's version. New code that compares or stores Pi Roam's version has to stand its `+janbam.<number>`.

## Message actions, and switching between a session's versions (#87)

**Promises**

- `MessageActions` draws a plugin's actions beside each sent message, given the whole entry. `useRevealEntry` brings a message into view without an address.
- With `setMain`, a late send to a version left behind goes back to the person's draft. The first input can start a new version before it shows.
- `setMain` carries model, location and compaction in the same server write.
- All versions of a session share one draft. One opened beside the transcript is only to read.

**Used by** `janbam.sessiontree`.

**At a merge**

- Keep the `refuseUnshown` check for sessions using `setMain` in the commit that places an input.
- New code that needs a draft's key takes it from `conversationDraft`, never from the conversation.
- A new choice kept per conversation, as the model is, goes along in `setMain`.
- `MessageFoot` is upstream's and something else: a line under any stored message, given its id and author. If upstream gives a place beside the bubble with the entry, move the plugin there and drop `MessageActions`.

**Known gaps**

- With `setMain`, a question asked on a version left since is answered there, out of sight.
- Upstream's "Cost of this session" (`SessionSpend`) counts main and the subagents, not the versions left.

## A chat model for a plugin's own call (#88)

**Promises** `TypedModels.chat` fetches any chat model the session's agents may Use, for one call. The model joins no list, and one no longer offered is refused.

**Used by** `janbam.triage`.

**At a merge** A change to how `ModelsInUse` keeps, lists or refreshes definitions has to hold for `#fetched` too.

## Reading a session from the search index (#89)

**Promises** `SessionSearch.window` answers a session's indexed messages as they were said, to those who may read the session, and wakes no worker.

**Used by** `janbam.agyembassy`.

**At a merge** It reads the stored `text` column itself. Whatever upstream does to the text before storing it, `window` has to undo (`withoutBreaks` in `plugins/search/database.ts`).

## A script's beginning in its collapsed row (#90)

**Promises** A collapsed code-mode call shows the beginning of its script on one line, colored. `Label.language` colors a card's object; a card without it stays plain.

**At a merge** Code mode's card answers an empty `description` for a script that didn't fail, so nothing repeats the title. A new place that draws a description has to draw nothing for an empty one.

## Stopping a session's cache warming (#92)

**Promises** `WarmingControl.stopIdle` on a session's worker ends the prompt cache warming of every conversation not at work: no further refresh, one in flight aborted, the worker free to sleep. Nothing remembers it, so the next response warms again, whether a person, a wake-up or another agent asked for it.

**Used by** `janbam.cache`.

**At a merge** It relies on a run's `phase` being `idle` once the conversation's run ended, and on every response starting warming anew. If upstream gives a way to stop warming per session, take that and move the plugin there.

## Moving main on the worker and revealing a step (#93, #96)

**Promises**

- `MainLine.move` switches, forks or starts fresh. A switch back to a line still stopping returns `target_running` without moving any inputs. One Durable commit changes main, carries choices, queued inputs and unheard chat, puts an optional input before the moved queue, records how the old run ends and remembers the result by request id. The server follows by report. Never mix `MainLine` and `setMain` in one session.
- `useRevealEntry` also reaches folded steps. A step opens only when the list lands. Its mark belongs to that visit and never steers another run.
- A settled question's reply (`pi.things.reply`) carries the question's first 400 characters as `question`, in its data and in the text the model reads, since it can land on a line where the question isn't. Entries from before have none. `janbam.sessiontree` puts it beside the answer.

**At a merge**

- Place work through `OpenHarness.submit` or `place`. Late sends follow only explicit `follow` moves. Work from answers to questions follows worker-owned main; subagent work stays separate.
- Keep `commitMove`, the harness's settings and the server's report handling in sync on every choice that moves. Keep the `afterTools` and restart guards on self-moving runs.
- Durable's `transferInbox` preserves submission ids, not their order: use queue order and update the conversation/request index when moving submissions. `markTaskAborted` signals on commit without waiting for a tool.
- Match new folded rows in `findRevealTarget` and open them through `RevealOpener` or `RowView`'s `expand`.

## Session descriptions and conditional renames (#94)

**Promises** Workspace.setName checks an optional was in the rename transaction. SessionDescription.set can replace only a matching automatic name. SessionSummary.description carries the text even when the name stays.

**Used by** notes.

**At a merge** Keep the Agents v1 to v2 migration and SessionSummary v2; never infer an automatic name for an old row. The Workspaces table is unchanged.

## Hand compaction responder (#94)

**Promises** HandCompaction offers a person’s request to a worker plugin before Durable makes a task. A decline keeps normal compaction. The composer reports delivery and repeats.

**Used by** seatbelt.

**At a merge** Keep the offer before Durable and the response in both the menu and slash command. AgentConversation v2 returns null for normal compaction.

## Overflow recovery after a declined compaction (#95)

**Promises** In Durable's generation, only a compaction that placed its summary uses up a request's one overflow recovery. A threshold compaction a `beforeCompact` hook declined doesn't, and isn't asked again for that request.

**Used by** seatbelt.

**At a merge** Keep `compacted` through a decline and look at its outcome in `classify`; dropping it in `prepare` would ask the hook again at every retry.

## Usage log (#99, #100)

**Promises** pi-ai's `Models` appends one record per finished chat, image or classifier request to `~/.local/share/pi-ai/usage.jsonl`, so also for compactions, prompt cache refreshes and tools' own model calls. `usageLabel`, on `createModels` and per request, names who asked; a session's requests are `pi-roam`. The label never reaches a provider. It is not `identity`, which is what providers see.

**Used by** `~/work/headroom`, which imports the file.

**At a merge**

- Classic Pi writes the same file: keep the records as they are, with the label under the key `clientId`. `requestedProvider` is ours alone.
- `provider` and `model` come from the result, `requestedProvider` from the requested model: in Roam the model provider thing's id, which alone tells two endpoints or accounts of one kind apart. A request that failed before it was sent has that id in both, and no tokens.
- A new way to call a model in `Models` has to log its result and drop `usageLabel` before the provider gets the options. A new place that makes the `Models` a session's requests go through needs the label (`AgentParts`; prompt cache refreshes have `Models` of their own and label each request in `cache-warming.ts`).
- A new test suite that makes requests needs `PI_AI_USAGE_LOG=0`; else its faux answers land in the real log.

## DeepSeek V4.1 Flash's mid-conversation system messages on OpenCode Go (#102, #103)

**Promises** `opencode-go/deepseek-v4.1-flash` keeps later system messages in the conversation instead of folding them into the leading prompt. DeepSeek reports `system_prompt_update: "in-history"` for Flash. The shipped flag is a default for this Chat Completions route, not an override of a newer catalog's explicit setting.

**At a merge** Keep `compat.supportsMidConvoSystemMessages: true` in `packages/ai/catalog/providers/opencode.ts` when the catalog is regenerated. Keep the fallback in `Shipped.merged` (`apps/roam/plugins/providers/provider-catalog.ts`) while pi.dev can replace that model with an entry that omits the flag. Do not copy other shipped settings or enable the flag for Zen's same-ID entry or Go's `-fast` entry.

## Bash tool call ordering

**Promises** The Bash tool description tells agents that calls in one message run in parallel by default. Dependent commands should be chained in one call or sent on separate steps.

**At a merge** Keep the warning in `createBashTool` (`packages/durable/src/tools/bash.ts`) while Durable defaults to parallel tool execution. If its scheduling changes, update the warning to match.

## Retired

- #86, pinned semver and Vite: upstream has the same versions since 1.12.0.
