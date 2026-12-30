// The fork this Pi Roam is (`@earendil-works/pi-roam/v1/janbam-fork`): `janbam/pi`, whose differences FORK.md lists.
// Upstream has no such module, so a facet that needs the fork imports it for that alone
// (`import "@earendil-works/pi-roam/v1/janbam-fork";`): on upstream its build fails and names this path, where the
// facet would otherwise run without what it needs. Which fork version it needs is its package's peer range
// (`src/plugin-sources/versions.ts`). Browser-safe: plain constants.

/**
 * The fork's version, `<upstream>.<number>`: the upstream version it is built on and our count of changes on that one.
 * Raise `number` with every PR that changes what the fork offers or merges upstream; start again at 1 when `upstream`
 * moves. `test/janbam-fork.test.ts` fails while `upstream` or `base` is behind.
 */
export const FORK = {
	name: "janbam",
	/** Upstream's version: `package.json`'s, which only a merge changes. */
	upstream: "1.12.0",
	/** Our changes on that upstream version, from 1. */
	number: 1,
	/** The upstream commit last merged, as `git describe` names it from the release before it. */
	base: "v1.12.0-54-g8af3093bee",
} as const;

/** The fork as people read it: `janbam fork 1.12.0.1, based on upstream v1.12.0-54-g8af3093bee`. */
export const FORK_LABEL = `${FORK.name} fork ${FORK.upstream}.${FORK.number}, based on upstream ${FORK.base}`;
