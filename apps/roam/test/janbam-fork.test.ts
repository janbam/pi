// The fork's version (`src/api/v1/janbam-fork.ts`): what this Pi Roam says it is, and that a merge of upstream moved it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FORK } from "../src/api/v1/janbam-fork.ts";
import { version } from "../src/install.ts";

const APP = join(import.meta.dirname, "..");

/** What git answers in the repository, or undefined where it lacks what was asked (no upstream remote, a shallow clone). */
function git(...args: string[]): string | undefined {
	try {
		return execFileSync("git", args, { cwd: APP, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
}

describe("the fork's version", () => {
	it("names package.json's upstream version: after a merge that moved it, set `upstream` and start `number` at 1", () => {
		const pkg = JSON.parse(readFileSync(join(APP, "package.json"), "utf8")) as { version: string };
		assert.equal(FORK.upstream, pkg.version);
		assert.ok(Number.isInteger(FORK.number) && FORK.number >= 1, String(FORK.number));
	});

	it("is Pi Roam's version, as build metadata of upstream's", () => {
		assert.equal(version(), `${FORK.upstream}+janbam.${FORK.number}`);
	});

	it("names the upstream commit last merged: after a merge, set `base` and raise `number`", (t) => {
		const merged = git("merge-base", "HEAD", "upstream/main");
		if (merged === undefined) return t.skip("no upstream/main to compare with");
		const commit = FORK.base.split("-g")[1]!;
		assert.ok(
			merged.startsWith(commit),
			`base ${FORK.base}, merged ${git("describe", "--tags", "--match=v*", merged)}`,
		);
	});
});
