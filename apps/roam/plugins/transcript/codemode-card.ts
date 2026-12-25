// Code mode's card's words (target §18, "Tool cards"): "Ran <script…>" (or "Ran a script" without readable code), its
// failure description, summary and input.

import { callFailed, shownOutput } from "./cards.ts";
import type { CardCall, Label, StepCode, ToolCall, ToolCard } from "./contract.web.ts";
import { messages } from "./messages.ts";

/** Code mode's card's words, description and input. */
export const codemodeWords: Pick<ToolCard, "describe" | "running" | "summary" | "description" | "input"> = {
	describe: (call) => scriptLabel(call, "ranScriptCode", "ranScript"),
	// Only failures carry a second line in the steps view; non-failures return "" (not undefined) so CallItem never
	// falls back to input's first line (such as a leading `// @options:` pragma while streaming) and duplicates nothing.
	description: (call) => (callFailed(call.status) ? scriptError(call) : ""),
	running: (call) => scriptLabel(call, "runningScriptCode", "runningScript"),
	summary: (count, place) => ({ message: messages.message("ranScripts", count, place), count }),
	input: (call) => {
		const code = scriptOf(call);
		return code === undefined ? null : { code, language: "javascript" };
	},
};

/** Codemode's optional first-line pragma (`packages/codemode/src/source.ts`), skipped in the collapsed preview. */
const OPTIONS_PREFIX = "// @options:";

/** Most characters of collapsed script source taken for one-line display (well past a wide desktop row's ~110 chars). */
const PREVIEW_CHARS = 240;

/** Most non-empty lines taken for the preview, staying within one `useCodeColors` block (64 lines) for instant paint. */
const PREVIEW_LINES = 16;

/**
 * Beginning of `code` for the collapsed one-line label: skips a leading `// @options:` line and blank lines, trims each
 * line's indentation, and bounds both characters and lines so large scripts cost nothing extra. Keeps newlines between
 * lines so Shiki tokenizes `//` comments per line before `CallWords` flattens them onto one line.
 */
export function scriptPreview(code: string): string | undefined {
	const lines: string[] = [];
	let total = 0;
	let at = 0;
	let first = true;
	// Scan line by line without splitting the full source, stopping as soon as the preview budget is full.
	while (at < code.length && lines.length < PREVIEW_LINES && total < PREVIEW_CHARS) {
		const end = code.indexOf("\n", at);
		const next = end === -1 ? code.length : end;
		const start = firstNonSpace(code, at, next);
		at = next + 1;
		// Check line 0 before dropping blanks so a misplaced `@options:` on a later line isn't silently treated as pragma.
		if (first) {
			first = false;
			if (start < next && code.startsWith(OPTIONS_PREFIX, start)) continue;
		}
		if (start === next) continue;
		const sep = lines.length === 0 ? 0 : 1;
		const room = PREVIEW_CHARS - total - sep;
		if (room <= 0) break;
		// Slice only the bounded window of a long line so a minified megabyte line allocates almost nothing.
		const piece = sliceSafe(code, start, Math.min(next, start + room)).trimEnd();
		if (piece === "") break;
		lines.push(piece);
		total += sep + piece.length;
	}
	return lines.length === 0 ? undefined : lines.join("\n");
}

/**
 * A script's output: what it gave back (`shownOutput`: a failed script without output, such as one a restart cut, by
 * its error's words) without code mode's header; none when nothing is left.
 */
export function scriptOutput(call: ToolCall): StepCode | null {
	const text = shownOutput(call).replace(HEADER, "").trimEnd();
	return text === "" ? null : { code: text };
}

/**
 * The header Durable's code mode puts first in a script's result, for the model (`formatResult`): how it ended and its
 * wall time, which the step's status and the run's line already say. The header is a text of its own, so it goes with
 * the one newline `toolCallOf` joins the next text with (and no more: the script's own leading blank lines stay); alone,
 * its end trimmed (`shownOutput`), it goes whole.
 */
const HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:(?:\n\n?|$)/;

/** Where code mode's account of a failure starts in a failed script's result (`formatResult`), after its output. */
const SCRIPT_ERROR = "\nScript error:\n";

/** Why a script failed: the first line of code mode's error ("Error: boom", "Script timed out: …"), if it has one. */
function scriptError(call: ToolCall): string | undefined {
	const at = call.output.lastIndexOf(SCRIPT_ERROR);
	if (at === -1) return undefined;
	return call.output
		.slice(at + SCRIPT_ERROR.length)
		.split("\n")
		.find((line) => line.trim() !== "")
		?.trim();
}

/**
 * A script call's label: `withCode` placing its JavaScript preview, or `withoutCode` when no readable code is present
 * yet (cut arguments, empty source, or only a leading `// @options:` pragma while streaming).
 */
function scriptLabel(
	call: CardCall,
	withCode: "ranScriptCode" | "runningScriptCode",
	withoutCode: "ranScript" | "runningScript",
): Label {
	const code = scriptOf(call);
	const preview = code === undefined ? undefined : scriptPreview(code);
	return preview === undefined
		? { kind: "script", verb: messages.message(withoutCode) }
		: { kind: "script", verb: messages.message(withCode, preview), object: preview, language: "javascript" };
}

/** The script a call runs: its `code` argument (the model's: a trust boundary), if it is text. */
function scriptOf(call: CardCall): string | undefined {
	if (call.args.kind !== "object") return undefined;
	const { code } = call.args.value;
	return typeof code === "string" ? code : undefined;
}

/** Index of the first non-whitespace character in `text[from..to)`, or `to` when the slice is all whitespace. */
function firstNonSpace(text: string, from: number, to: number): number {
	let at = from;
	while (at < to) {
		const ch = text.charCodeAt(at);
		if (ch > 32 && ch !== 0xa0 && ch !== 0xfeff) break;
		at++;
	}
	return at;
}

/** `text.slice(start, end)` without leaving a dangling high surrogate at `end` when `end` truncates the string. */
function sliceSafe(text: string, start: number, end: number): string {
	if (end <= start) return "";
	if (end < text.length) {
		const last = text.charCodeAt(end - 1);
		if (last >= 0xd800 && last <= 0xdbff) return text.slice(start, end - 1);
	}
	return text.slice(start, end);
}
