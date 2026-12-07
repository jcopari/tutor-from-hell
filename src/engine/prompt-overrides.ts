import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export type PromptRole =
	| "extract"
	| "cross-book"
	| "study"
	| "evaluate"
	| "probe"
	| "teach"
	| "curriculum"
	| "side"
	| "code";

export const PROMPT_ROLES: readonly PromptRole[] = [
	"extract",
	"cross-book",
	"study",
	"evaluate",
	"probe",
	"teach",
	"curriculum",
	"side",
	"code",
] as const;

export function resolvePromptsDir(overrideDir?: string): string {
	return overrideDir || process.env.TFH_PROMPTS_DIR || path.join(process.cwd(), ".tfh", "prompts");
}

export function loadPromptFragment(filename: string, promptsDir?: string): string | null {
	const dir = resolvePromptsDir(promptsDir);
	const fullPath = path.join(dir, filename);
	if (!existsSync(fullPath)) {
		return null;
	}
	const content = readFileSync(fullPath, "utf-8").trim();
	return content || null;
}

/**
 * Append user-defined shared.md and <role>.md instructions (if present) without altering JSON schema contracts.
 */
export function applyPromptOverride(
	baseSystemPrompt: string,
	role: PromptRole,
	promptsDir?: string,
): string {
	const shared = loadPromptFragment("shared.md", promptsDir);
	const specific = loadPromptFragment(`${role}.md`, promptsDir);
	const parts = [shared, specific].filter((s): s is string => Boolean(s));
	if (parts.length === 0) {
		return baseSystemPrompt;
	}
	return (
		`${baseSystemPrompt}\n\n` +
		"USER CUSTOM INSTRUCTIONS (follow while strictly preserving the required output format and JSON schema above):\n" +
		parts.join("\n\n")
	);
}

export interface PromptOverrideStatus {
	role: PromptRole;
	file: string;
	active: boolean;
	bytes: number;
}

export function listPromptOverrides(promptsDir?: string): {
	dir: string;
	shared_active: boolean;
	roles: PromptOverrideStatus[];
} {
	const dir = resolvePromptsDir(promptsDir);
	const sharedPath = path.join(dir, "shared.md");
	const sharedActive = existsSync(sharedPath) && statSync(sharedPath).size > 0;
	const roles = PROMPT_ROLES.map((role) => {
		const file = `${role}.md`;
		const fullPath = path.join(dir, file);
		if (!existsSync(fullPath)) {
			return { role, file, active: false, bytes: 0 };
		}
		const bytes = statSync(fullPath).size;
		return { role, file, active: bytes > 0, bytes };
	});
	return { dir, shared_active: sharedActive, roles };
}
