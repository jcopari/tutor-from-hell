import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
	createLineReader,
	openExternalEditor,
	readMultilineAnswer,
	splitEditorCommand,
} from "../src/cli/input.ts";

test("createLineReader buffers pre-written lines across async pauses and signals EOF with null", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	let written = "";
	output.on("data", (chunk) => {
		written += String(chunk);
	});

	const reader = createLineReader(input, output);
	input.write("first line\nsecond line\nthird line\n");
	input.end();

	assert.equal(await reader.question("P1: "), "first line");
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.equal(await reader.question("P2: "), "second line");
	assert.equal(await reader.question(), "third line");
	assert.equal(await reader.question(), null);
	assert.equal(written, "P1: P2: ");
	reader.close();
});

test("readMultilineAnswer preserves blank lines, supports default and custom delimiters, EOF, and /edit", async () => {
	// Default '.' delimiter leaving subsequent lines intact for rating prompt
	{
		const input = new PassThrough();
		const output = new PassThrough();
		const reader = createLineReader(input, output);
		input.write("First paragraph\n\nSecond paragraph\n.\n3\n");
		input.end();

		const answer = await readMultilineAnswer(reader);
		assert.equal(answer, "First paragraph\n\nSecond paragraph");
		assert.equal(await reader.question("Rating: "), "3");
		reader.close();
	}

	// Default 'END' delimiter
	{
		const input = new PassThrough();
		const output = new PassThrough();
		const reader = createLineReader(input, output);
		input.write("Line A\nLine B\nEND\n");
		input.end();

		const answer = await readMultilineAnswer(reader);
		assert.equal(answer, "Line A\nLine B");
		reader.close();
	}

	// Custom delimiter ignores '.'
	{
		const input = new PassThrough();
		const output = new PassThrough();
		const reader = createLineReader(input, output);
		input.write("Intro.\n.\nConclusion\n---\n");
		input.end();

		const answer = await readMultilineAnswer(reader, { delimiter: "---" });
		assert.equal(answer, "Intro.\n.\nConclusion");
		reader.close();
	}

	// Clean EOF without delimiter
	{
		const input = new PassThrough();
		const output = new PassThrough();
		const reader = createLineReader(input, output);
		input.write("EOF line 1\nEOF line 2");
		input.end();

		const answer = await readMultilineAnswer(reader);
		assert.equal(answer, "EOF line 1\nEOF line 2");
		reader.close();
	}

	// '/edit' triggers onEdit callback
	{
		const input = new PassThrough();
		const output = new PassThrough();
		const reader = createLineReader(input, output);
		input.write("/edit\n");
		input.end();

		let called = false;
		const answer = await readMultilineAnswer(reader, {
			onEdit: () => {
				called = true;
				return "Edited response";
			},
		});
		assert.equal(called, true);
		assert.equal(answer, "Edited response");
		reader.close();
	}

	// '/ask <question>' invokes side-chat without polluting answer buffer
	{
		const input = new PassThrough();
		const output = new PassThrough();
		let written = "";
		output.on("data", (chunk) => {
			written += String(chunk);
		});
		const reader = createLineReader(input, output);
		input.write(
			"/ask Wait what does ASID stand for?\n" +
				"Part one of answer\n" +
				"/ask\n" +
				"/ask Does context switch flush non-global TLB?\n" +
				"Part two of answer\n.\n",
		);
		input.end();

		const asked: string[] = [];
		const answer = await readMultilineAnswer(reader, {
			onSideQuestion: async (q) => {
				asked.push(q);
				return `Side reply to: ${q}`;
			},
		});
		assert.deepEqual(asked, [
			"Wait what does ASID stand for?",
			"Does context switch flush non-global TLB?",
		]);
		assert.equal(answer, "Part one of answer\nPart two of answer");
		assert.match(written, /\[Tutor side-chat\] Side reply to: Wait what does ASID stand for\?/);
		assert.match(written, /Usage: \/ask <question>/);
		reader.close();
	}
});

test("splitEditorCommand splits binary, flags, and quoted arguments", () => {
	assert.deepEqual(splitEditorCommand("vim"), { bin: "vim", args: [] });
	assert.deepEqual(splitEditorCommand("code --wait"), { bin: "code", args: ["--wait"] });
	assert.deepEqual(splitEditorCommand('"/opt/my editor/bin" -w --new-window'), {
		bin: "/opt/my editor/bin",
		args: ["-w", "--new-window"],
	});
});

test("openExternalEditor strips # comment headers, cleans up temp files, and surfaces non-zero exit", () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-editor-test-"));
	const okScript = path.join(tmpDir, "ok-editor.mjs");
	const capturedPathFile = path.join(tmpDir, "captured-path.txt");
	const failScript = path.join(tmpDir, "fail-editor.mjs");

	writeFileSync(
		okScript,
		`import { readFileSync, writeFileSync } from "node:fs";
const target = process.argv[2];
writeFileSync(${JSON.stringify(capturedPathFile)}, target, "utf-8");
const existing = readFileSync(target, "utf-8");
writeFileSync(target, existing + "\\nLine one from editor\\n\\nLine two from editor\\n# ignored comment\\n", "utf-8");
`,
		"utf-8",
	);
	writeFileSync(failScript, `process.exit(2);\n`, "utf-8");

	try {
		const text = openExternalEditor({
			editor: `"${process.execPath}" "${okScript}"`,
			headerLines: ["Topic: Trap Table", "Explain boot initialization."],
		});
		assert.equal(text, "Line one from editor\n\nLine two from editor");
		const capturedTempFile = readFileSync(capturedPathFile, "utf-8").trim();
		assert.equal(existsSync(capturedTempFile), false);

		assert.throws(
			() =>
				openExternalEditor({
					editor: `"${process.execPath}" "${failScript}"`,
					headerLines: ["Topic: Fail"],
				}),
			/exited with code 2/,
		);

		// Custom commentPrefix: "//" preserves C preprocessor directives (#include) while stripping "//" lines
		const cOkScript = path.join(tmpDir, "c-editor.mjs");
		writeFileSync(
			cOkScript,
			`import { readFileSync, writeFileSync } from "node:fs";
const target = process.argv[2];
const existing = readFileSync(target, "utf-8");
writeFileSync(target, existing + "#include <stdio.h>\\n// user comment ignored\\nint add(int a, int b) { return a + b; }\\n", "utf-8");
`,
			"utf-8",
		);
		const cCode = openExternalEditor({
			editor: `"${process.execPath}" "${cOkScript}"`,
			headerLines: ["Write add(a, b)"],
			commentPrefix: "//",
			filename: "solution.c",
		});
		assert.match(cCode, /^#include <stdio\.h>/m);
		assert.match(cCode, /int add\(int a, int b\)/);
		assert.equal(cCode.includes("user comment ignored"), false);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
