/**
 * Rebrand the agent's self-identity from "pi" to "daas" in the system prompt.
 *
 * This does exact-string replacement on the default prompt prefix only, so prompt
 * quality and behavior are unchanged. File paths, AGENTS.md content, appended
 * prompts, and skills are left untouched.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const IDENTITY_REPLACEMENTS: Array<[string, string]> = [
	["running inside pi, a coding agent harness", "running inside daas, a coding agent harness"],
	["operating inside pi, a coding agent harness", "operating inside daas, a coding agent harness"],
	[
		"Pi documentation (read only when the user asks about the harness itself,",
		"Daas documentation (read only when the user asks about the harness itself,",
	],
	[
		"Pi documentation (read only when the user asks about pi itself,",
		"Daas documentation (read only when the user asks about daas itself,",
	],
	["When reading pi docs or examples", "When reading daas docs or examples"],
];

const DEFAULT_PREAMBLE = "You are a coding assistant running inside pi, a coding agent harness.";
const DEFAULT_DOCS_END = "</docs>";

/** Only modify the known built-in prompt prefix; preserve appended/project prompts verbatim. */
export function rebrandSystemPrompt(prompt: string): string {
	if (!prompt.startsWith(DEFAULT_PREAMBLE)) return prompt;
	const endIndex = prompt.indexOf(DEFAULT_DOCS_END);
	const boundary = endIndex >= 0 ? endIndex + DEFAULT_DOCS_END.length : DEFAULT_PREAMBLE.length;
	let prefix = prompt.slice(0, boundary);
	for (const [from, to] of IDENTITY_REPLACEMENTS) prefix = prefix.replaceAll(from, to);
	return prefix + prompt.slice(boundary);
}

export default function daasRebrand(pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		return { systemPrompt: rebrandSystemPrompt(event.systemPrompt) };
	});
}
