# What this fork does differently

For whoever merges `earendil-works/pi` into `janbam/pi:roam`. Each entry is a difference that is live now: what it has to keep doing, and what in upstream's changes could break it without a conflict. What changed and why is in the PR (`gh pr view <n> --repo janbam/pi`), not here.

A PR that adds, changes or drops a difference changes this file too. A dropped one leaves its section and gets a line under "Retired". This lists the PRs the file doesn't know (none is right):

```sh
git log --no-merges --format=%s upstream/main..HEAD | grep -oE '\(#[0-9]+\)$' | tr -d '()' | while read -r pr; do grep -qE "$pr\b" FORK.md || echo "$pr"; done
```

## Message actions, and switching between a session's versions (#87)

**Promises**

- `MessageActions` draws a plugin's actions beside each sent message, given the whole entry. `useRevealEntry` brings a message into view without an address.
- No input starts a run on a version of the session nobody is shown: a person's goes back to their draft, everything else follows main.
- Moving main takes the model, the location and the compaction along, in the same write.
- All versions of a session share one draft. One opened beside the transcript is only to read.

**Used by** `janbam.sessiontree`.

**At a merge**

- New code that places an input in a conversation (`.admit(`, `.submit(`) follows main or asks `refuseUnshown`, inside the commit that places it.
- New code that needs a draft's key takes it from `conversationDraft`, never from the conversation.
- A new choice kept per conversation, as the model is, goes along in `setMain`.
- `MessageFoot` is upstream's and something else: a line under any stored message, given its id and author. If upstream gives a place beside the bubble with the entry, move the plugin there and drop `MessageActions`.

**Known gaps**

- A question asked on a version left since is answered there, out of sight.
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

## Retired

- #86, pinned semver and Vite: upstream has the same versions since 1.12.0.
