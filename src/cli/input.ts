import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

export interface LineReader {
	question(prompt?: string): Promise<string | null>;
	write(text: string): void;
	close(): void;
}

/**
 * Buffered line reader that preserves lines arriving before async evaluation completes.
 */
export function createLineReader(
	input: NodeJS.ReadableStream,
	output: NodeJS.WritableStream,
): LineReader {
	const rl = createInterface({ input, crlfDelay: Infinity });
	const bufferedLines: string[] = [];
	const waiters: Array<(line: string | null) => void> = [];
	let closed = false;

	rl.on("line", (line) => {
		const waiter = waiters.shift();
		if (waiter) {
			waiter(line);
		} else {
			bufferedLines.push(line);
		}
	});

	rl.on("close", () => {
		closed = true;
		while (waiters.length > 0) {
			const waiter = waiters.shift()!;
			waiter(null);
		}
	});

	return {
		question(prompt?: string): Promise<string | null> {
			if (prompt) {
				output.write(prompt);
			}
			if (bufferedLines.length > 0) {
				return Promise.resolve(bufferedLines.shift()!);
			}
			if (closed) {
				return Promise.resolve(null);
			}
			return new Promise<string | null>((resolve) => {
				waiters.push(resolve);
			});
		},
		write(text: string): void {
			output.write(text);
		},
		close(): void {
			closed = true;
			rl.close();
		},
	};
}

export interface MultilineAnswerOptions {
	delimiter?: string;
	allowEditCommand?: boolean;
	onEdit?: () => string;
	onSideQuestion?: (question: string) => Promise<string>;
}

/**
 * Read a multi-line answer until a delimiter line ('.' or 'END' by default, or custom --delimiter)
 * or EOF, preserving blank lines. Typing '/edit' on the first line delegates to external editor.
 * Typing '/ask <question>' queries the tutor side-chat without polluting the answer buffer.
 */
export async function readMultilineAnswer(
	reader: LineReader,
	opts: MultilineAnswerOptions = {},
): Promise<string> {
	const custom = opts.delimiter?.trim();
	const askHint = opts.onSideQuestion ? ", or '/ask <question>'" : "";
	const firstPrompt = custom
		? `Your answer (multi-line; type '${custom}' on its own line to submit${askHint}):\n> `
		: `Your answer (multi-line; type '.' or 'END' on its own line to submit, '/edit' for $EDITOR${askHint}):\n> `;

	const lines: string[] = [];
	let shownFirstPrompt = false;
	while (true) {
		const line = await reader.question(shownFirstPrompt ? "> " : firstPrompt);
		shownFirstPrompt = true;
		if (line === null) {
			break;
		}
		const trimmed = line.trim();
		if (lines.length === 0 && opts.allowEditCommand !== false && opts.onEdit && trimmed === "/edit") {
			return opts.onEdit();
		}
		if (opts.onSideQuestion && (trimmed === "/ask" || trimmed.startsWith("/ask "))) {
			const question = trimmed.slice(4).trim();
			if (!question) {
				reader.write("Usage: /ask <question>\n");
			} else {
				const reply = await opts.onSideQuestion(question);
				reader.write(`\n[Tutor side-chat] ${reply}\n\n`);
			}
			continue;
		}
		if (custom ? trimmed === custom : trimmed === "." || trimmed === "END") {
			break;
		}
		lines.push(line);
	}

	return lines.join("\n").trim();
}

/**
 * Split an editor command string (e.g., `code --wait` or `"/path/to editor" -w`) into binary + args.
 */
export function splitEditorCommand(editorStr: string): { bin: string; args: string[] } {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;

	for (let i = 0; i < editorStr.length; i++) {
		const ch = editorStr[i]!;
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
		} else {
			current += ch;
		}
	}
	if (current.length > 0) {
		tokens.push(current);
	}
	const bin = tokens[0] || "vi";
	return { bin, args: tokens.slice(1) };
}

export interface OpenEditorOptions {
	editor?: string;
	headerLines?: ReadonlyArray<string>;
	initialText?: string;
	commentPrefix?: string;
	filename?: string;
}

/**
 * Launch $VISUAL / $EDITOR on a temporary buffer and strip leading commentPrefix lines.
 */
export function openExternalEditor(opts: OpenEditorOptions = {}): string {
	const editorStr = opts.editor || process.env.VISUAL || process.env.EDITOR || "vi";
	const { bin, args } = splitEditorCommand(editorStr);
	const commentPrefix = opts.commentPrefix ?? "#";
	const filename = opts.filename ?? "answer.md";

	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-edit-"));
	const filePath = path.join(tmpDir, filename);

	try {
		const header = (opts.headerLines ?? []).map((line) => `${commentPrefix} ${line}`).join("\n");
		const template = header
			? `${header}\n${commentPrefix}\n${commentPrefix} Write your answer below. Lines starting with '${commentPrefix}' are ignored.\n\n${opts.initialText ?? ""}`
			: opts.initialText ?? "";
		writeFileSync(filePath, template, "utf-8");

		const res = spawnSync(bin, [...args, filePath], { stdio: "inherit" });
		if (res.error) {
			throw new Error(`Failed to launch editor '${editorStr}': ${res.error.message}`);
		}
		if (res.status !== 0) {
			throw new Error(`Editor '${editorStr}' exited with code ${res.status ?? "null"}`);
		}

		const edited = readFileSync(filePath, "utf-8");
		return edited
			.split(/\r?\n/)
			.filter((line) => !line.startsWith(commentPrefix))
			.join("\n")
			.trim();
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}
