// Versions in the base (`src/plugin-sources/versions.ts`): the `@earendil-works/pi-roam` peer range a package declares
// and whether it admits the running Pi Roam, what `npm view` answered checked at its boundary, and the one update a
// source's offers make.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type NpmArtifact,
	type NpmOffer,
	npmOffers,
	npmUpdate,
	peerRangeFits,
	piRoamPeerRange,
} from "../../src/plugin-sources/versions.ts";

describe("peerRangeFits", () => {
	it("^1.12.0 admits 1.12.5, 1.13.0 and its prerelease; refuses 1.11.9 and 2.0.0", () => {
		for (const version of ["1.12.0", "1.12.5", "1.13.0", "1.13.0-rc.1"]) assert.ok(peerRangeFits("^1.12.0", version));
		for (const version of ["1.11.9", "2.0.0"]) assert.equal(peerRangeFits("^1.12.0", version), false, version);
	});
});

describe("peerRangeFits on the fork", () => {
	const fits = (range: string, versions: readonly string[]) =>
		assert.deepEqual(
			versions.filter((version) => peerRangeFits(range, version)),
			versions,
			range,
		);
	const refuses = (range: string, versions: readonly string[]) =>
		assert.deepEqual(
			versions.filter((version) => peerRangeFits(range, version)),
			[],
			range,
		);

	it("a range asking for upstream's version is judged as on upstream", () => {
		fits("^1.12.0", ["1.12.0+janbam.1", "1.13.0+janbam.1"]);
		fits("^1.10.0", ["1.12.0+janbam.1"]);
		refuses("^1.13.0", ["1.12.0+janbam.9"]);
		refuses("^1.12.0", ["2.0.0+janbam.1"]);
	});

	it("a range asking for the fork admits that version of it and later ones, also on a later upstream", () => {
		const range = "^0.0.0-janbam.1.12.0.3";
		fits(range, ["1.12.0+janbam.3", "1.12.0+janbam.10", "1.13.0+janbam.1", "2.0.0+janbam.1"]);
		refuses(range, ["1.12.0+janbam.2", "1.11.9+janbam.30"]);
	});

	it("upstream, or another fork, never fits a range asking for this one", () => {
		refuses("^0.0.0-janbam.1.12.0.1", ["1.12.0", "1.13.0", "2.0.0", "1.12.0+other.9", "1.12.0+janbam"]);
	});

	it("a range naming no fork is never judged by the fork's form, which lies below every release", () => {
		refuses("<1.12.0", ["1.12.0+janbam.1"]);
		refuses("^0.0.0-0", ["1.12.0+janbam.1"]);
	});

	it("a range may ask for either: an upstream that has it, or the fork", () => {
		const range = "^1.14.0 || ^0.0.0-janbam.1.12.0.1";
		fits(range, ["1.14.0", "1.12.0+janbam.1"]);
		refuses(range, ["1.13.0"]);
		// Each alternative by its own form: the fork's lies below every release, so `<1.12.0` must not see it.
		refuses("<1.12.0 || ^0.0.0-janbam.1.13.0.1", ["1.12.0+janbam.1"]);
	});
});

describe("piRoamPeerRange", () => {
	it("reads the declared range, none, or why it can't", () => {
		const peer = (range: unknown) => ({ peerDependencies: { "@earendil-works/pi-roam": range } });
		assert.equal(piRoamPeerRange(peer("^1.12.0")), "^1.12.0");
		assert.equal(piRoamPeerRange({ name: "x" }), undefined);
		assert.equal(piRoamPeerRange({ peerDependencies: { react: "^19" } }), undefined);
		for (const pkg of [null, "x", { peerDependencies: 3 }, peer(3), peer("not a range")]) {
			const range = piRoamPeerRange(pkg);
			assert.equal(typeof range === "object" && range.kind, "unreadable", JSON.stringify(pkg));
		}
	});
});

describe("npmOffers", () => {
	it("takes one object or a list of them, each a version of the source", () => {
		assert.deepEqual(npmOffers({ name: "polls", version: "1.2.0" }, "polls"), {
			kind: "offers",
			offers: [{ name: "polls", version: "1.2.0", peerDependencies: undefined }],
		});
		const listed = npmOffers(
			[
				{ name: "polls", version: "1.2.0", peerDependencies: { "@earendil-works/pi-roam": "^1.12.0" } },
				{ name: "polls", version: "1.3.0" },
			],
			"polls",
		);
		assert.equal(listed.kind === "offers" && listed.offers.length, 2);
	});

	it("fails on none, another package, a bad version or a malformed answer", () => {
		for (const output of [[], "1.2.0", null, { name: "other", version: "1.0.0" }, { name: "polls", version: "x" }]) {
			assert.equal(npmOffers(output, "polls").kind, "failed", JSON.stringify(output));
		}
	});
});

describe("npmUpdate", () => {
	const running: NpmArtifact = { kind: "npm", name: "polls", version: "1.2.0" };
	const offer = (version: string, range?: string): NpmOffer => ({
		name: "polls",
		version,
		peerDependencies: range === undefined ? undefined : { "@earendil-works/pi-roam": range },
	});
	const to = (version: string): NpmArtifact => ({ kind: "npm", name: "polls", version });

	it("from one object (a tag): newer is available, the same is current", () => {
		const tag = { kind: "tag", tag: "latest" } as const;
		assert.deepEqual(npmUpdate([offer("1.3.0")], running, tag, "1.12.0"), {
			kind: "available",
			to: to("1.3.0"),
			blocked: null,
		});
		assert.deepEqual(npmUpdate([offer("1.2.0")], running, tag, "1.12.0"), { kind: "current" });
	});

	it("from a list (a range): the newest fitting, a newer blocked one beside it", () => {
		const range = { kind: "range", range: "^1.2.0" } as const;
		const offers = [offer("1.2.0"), offer("1.3.0", "^1.12.0"), offer("1.4.0", "^1.13.0"), offer("2.0.0")];
		assert.deepEqual(npmUpdate(offers, running, range, "1.12.3"), {
			kind: "available",
			to: to("1.3.0"),
			blocked: { to: to("1.4.0"), needs: "^1.13.0" },
		});
	});

	it("only newer ones that don't fit: blocked with what they need", () => {
		const range = { kind: "range", range: ">=0.0.0" } as const;
		assert.deepEqual(npmUpdate([offer("1.3.0", "^2.0.0")], running, range, "1.12.0"), {
			kind: "blocked",
			to: to("1.3.0"),
			needs: "^2.0.0",
		});
	});

	it("a pinned source has no update", () => {
		assert.deepEqual(npmUpdate([offer("1.3.0")], running, { kind: "version", version: "1.2.0" }, "1.12.0"), {
			kind: "current",
		});
	});
});
