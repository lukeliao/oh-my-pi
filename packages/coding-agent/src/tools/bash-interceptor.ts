/** Bash intent interceptor: blocks shell patterns (`grep`, `cat`, …) that a dedicated tool should handle. */
import * as os from "node:os";
import * as path from "node:path";
import {
	extractFlatShellCommandSegments,
	lexShellCommand,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize";
import type { Settings } from "../config/settings";
import {
	type BashInterceptorRule,
	cfgBashInterceptorEnabled,
	cfgBashInterceptorExtraPatterns,
	cfgBashInterceptorPatterns,
	DEFAULT_BASH_INTERCEPTOR_RULES,
} from "../exec/settings";
import { checkPathForbidden } from "../permission/forbid-read";

export interface InterceptionResult {
	/** If true, the bash command should be blocked */
	block: boolean;
	/** Error message to return instead of executing */
	message?: string;
	/** Suggested tool to use instead */
	suggestedTool?: string;
	/** Stable policy identity for the block; BashTool uses it to escalate on repeat blocks. */
	policyKey?: string;
}

function interceptionCandidates(command: string): string[] {
	const candidates = [command.trim()];
	for (const segment of extractFlatShellCommandSegments(command)) {
		// A stage reading piped stdin cannot be replaced by any dedicated tool.
		if (segment.pipedStdin) continue;
		candidates.push(segment.text);
		const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
		if (withoutAssignments) candidates.push(withoutAssignments);
	}
	return candidates;
}

/**
 * Peel known one-shot wrapper prefixes from a command segment. Returns the
 * inner command, or the original if no wrapper matched. Quote-aware enough for
 * `bash -c 'cargo build'`; not a shell parser — the interceptor is a
 * best-effort nudge, not a hard gate (see docblock on {@link checkBashInterception}).
 */
function stripKnownWrappers(command: string): string {
	let rest = command.trim();
	let changed = true;
	while (changed) {
		changed = false;
		// env [flags] VAR=val... cmd — parse flags and VAR= pairs, then the rest is the command
		const envRe = /^env\s+((?:-[A-Za-z](?:\s+\S+)?\s+)*)((?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)(.*)$/;
		const envHit = envRe.exec(rest);
		if (envHit?.[3].trim()) {
			rest = envHit[3].trim();
			changed = true;
			continue;
		}
		// time / sudo / nohup prefixes
		const simple = /^(time|sudo|nohup)\s+/.exec(rest);
		if (simple) {
			rest = rest.slice(simple[0].length);
			changed = true;
			continue;
		}
		// bash -c '...' / sh -c '...' — unwrap single/double-quoted payload
		const shc = /^(?:bash|sh|zsh|dash)\s+-c\s+(['"])(.*)\1/.exec(rest);
		if (shc) {
			rest = shc[2];
			changed = true;
		}
	}
	return rest;
}

/**
 * Build a block result for a matched rule: deterministic-policy wording plus a
 * stable `policyKey` (explicit or derived from the suggested tool) that
 * `BashTool` uses to escalate when the same policy blocks repeated variants.
 */
function blockedResult(rule: BashInterceptorRule, originalCommand: string): InterceptionResult {
	const policyKey = rule.policyKey ?? `bash:shadowed:${rule.tool}`;
	return {
		block: true,
		message: `Blocked: ${rule.message}\n\nDeterministic policy (${policyKey}): retrying this command, or any bash variant of it, will be blocked again.\n\nOriginal command: ${originalCommand}`,
		suggestedTool: rule.tool,
		policyKey,
	};
}

/**
 * Build a block result for a matched rule: deterministic-policy wording plus a
 * stable `policyKey` (explicit or derived from the suggested tool) that
 * `BashTool` uses to escalate when the same policy blocks repeated variants.
 */
function blockedResult(rule: BashInterceptorRule, originalCommand: string): InterceptionResult {
	const policyKey = rule.policyKey ?? `bash:shadowed:${rule.tool}`;
	return {
		block: true,
		message: `Blocked: ${rule.message}\n\nDeterministic policy (${policyKey}): retrying this command, or any bash variant of it, will be blocked again.\n\nOriginal command: ${originalCommand}`,
		suggestedTool: rule.tool,
		policyKey,
	};
}

/**
 * Check if a bash command should be intercepted.
 *
 * BEST-EFFORT NUDGE, NOT A HARD GATE:
 * Shell syntax is not fully parseable by regex — exotic wrappers (e.g.
 * `$(eval ...)`, arbitrary shell functions) are not covered. The interceptor
 * handles the common agent wrapper patterns (`env X=1 cmd`, `time cmd`,
 * `sudo`, `nohup`, `bash -c '...'`) via best-effort prefix peeling; anything
 * beyond that is deliberately not chased. The final acceptance requirement
 * (manifest.txt + ci-build.sh from clean tree, see AGENTS.md) is a soft rule
 * today: no tool in the harness automatically runs CI or rejects artifacts
 * without a manifest — it is the acceptance bar agents are instructed to
 * meet, not an enforced gate.
 *
 * Matching strategy:
 * 1. Whole-command match (anchored).
 * 2. Segment scan: split on `;`, `&&`, `|` and test each segment, so
 *    `cd repo; cargo build` and `cmd | tee log` are caught — but ONLY for
 *    refusal rules (`tool: "bash"`). Nudge rules see the whole command alone.
 * 3. Wrapper-stripped re-match: peel known one-shot prefixes (`env X=1`,
 *    `time`, `sudo`, `nohup`, `bash -c '...'`) and re-test the inner command.
 *
 * @param command The bash command to check
 * @param availableTools Set of tool names that are available
 * @returns InterceptionResult indicating if the command should be blocked
 */
export function checkBashInterception(
	command: string,
	availableTools: string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
	originalCommand = command,
): InterceptionResult {
	const candidates = interceptionCandidates(command);
	// Measured 2026-10-26: 148 of 172 blocks fired on ONE segment of a compound
	// command, so the whole line died and the other steps were wasted; only 14 of
	// 172 were a standalone command. A "use the dedicated tool" rule is a nudge, so
	// it now fires only when the command IS that command. Rules that refuse work
	// outright (`tool: "bash"`, e.g. build discipline) keep scanning every segment,
	// because there the whole line must not run.
	// Judge the compound-ness on the ORIGINAL command: BashTool hoists a leading
	// `cd <dir> &&` into `cwd` and re-checks the stripped remainder, which is a
	// single segment — measuring the stripped form would re-block exactly the
	// `cd dir && cat file` shape this rule exists to let through.
	const isCompound = extractFlatShellCommandSegments(originalCommand).length > 1;

	for (const rule of rules) {
		if (!availableTools.includes(rule.tool)) continue;
		let regex: RegExp;
		try {
			regex = new RegExp(rule.pattern, rule.flags ?? "");
		} catch {
			continue;
		}
		const scope = rule.tool === "bash" || !isCompound ? candidates : [];
		for (const candidate of scope) {
			// A configured global or sticky regex carries state across calls.
			regex.lastIndex = 0;
			if (regex.test(candidate)) {
				return blockedResult(rule, originalCommand);
			}
		}

		// Wrapper-stripped re-match: peel known one-shot prefixes and re-test
		// the inner command, catching the most common agent wrapper patterns.
		for (const candidate of scope) {
			const inner = stripKnownWrappers(candidate);
			if (inner && inner !== candidate) {
				regex.lastIndex = 0;
				if (regex.test(inner)) {
					return blockedResult(rule, originalCommand);
				}
			}
		}
	}
	return { block: false };
}

/**
 * The interceptor result for a shell command, or undefined when it may run. Checks both the raw
 * command and `command` (after a leading `cd … &&`); lines made purely of session tool commands
 * pass, and `name` (a bash service) drops rules redirecting to `bash`. Extra patterns are checked
 * before the built-in defaults; the first matching rule wins.
 */
export function bashInterception(
	settings: Settings,
	rawCommand: string,
	command: string,
	name: string | undefined,
	toolNames: string[],
	toolCommands: ReadonlySet<string>,
): InterceptionResult | undefined {
	if (!cfgBashInterceptorEnabled.get(settings)) return undefined;
	const rules = [
		...cfgBashInterceptorExtraPatterns.get(settings),
		...cfgBashInterceptorPatterns.get(settings),
	].filter(rule => !name || rule.tool !== "bash");
	for (const commandToCheck of rawCommand === command ? [command] : [rawCommand, command]) {
		// Only a line made purely of tool commands runs no program; a compound line
		// that merely starts with one still carries shell work and must face the rules.
		if (isToolCommandLine(commandToCheck, toolCommands)) continue;
		const interception = checkBashInterception(commandToCheck, toolNames, rules, rawCommand);
		if (interception.block) return interception;
	}
	return undefined;
}

/** Operators that may join the commands of a line made only of tool commands. */
const TOOL_COMMAND_LINE_OPERATORS: Record<string, true> = {
	"": true,
	";": true,
	"&&": true,
	"||": true,
	"|": true,
	"|&": true,
};

/**
 * Whether every simple command of `command` invokes one of `names`, joined only by `;`, `&&`, `||`,
 * `|` and newlines, with no redirection, expansion or substitution, grouping, comment, backgrounding
 * or assignment prefix. Anything this scan cannot vouch for is not such a line.
 */
export function isToolCommandLine(command: string, names: ReadonlySet<string>): boolean {
	if (names.size === 0) return false;
	let commandStart = true;
	let commands = 0;
	for (const token of lexShellCommand(command)) {
		if (token.kind === "separator") {
			if (!Object.hasOwn(TOOL_COMMAND_LINE_OPERATORS, token.raw.replace(/[ \t\n]/gu, ""))) return false;
			if (/[\n;&|]/u.test(token.raw)) commandStart = true;
			continue;
		}
		if (/[<>`$\r]/u.test(token.raw) || token.raw.startsWith("#")) return false;
		if (commandStart) {
			if (!names.has(token.value)) return false;
			commands++;
			commandStart = false;
		}
	}
	return commands > 0;
}

/** Read-style commands whose first argument is a file path (map to the `read` tool). */
const FORBID_READ_BASH_COMMANDS = new Set(["cat", "head", "tail", "less", "more"]);

/**
 * Conservative `sandbox.forbidRead` gate for bash. Only blocks a read-style
 * command (`cat`/`head`/`tail`/`less`/`more`) whose FIRST argument is a
 * literal path that resolves under a denied entry — e.g. `cat ~/.ssh/id_rsa`.
 * This is deliberately narrow: any token needing shell evaluation (quotes,
 * `$VAR`, globs, command substitution, redirection, …) is SKIPPED rather than
 * guessed at, because bash is not soundly parseable in the general case. It is
 * a mitigation, not a hard gate — eval/browser/MCP/extension reads stay out of
 * scope. No-op unless `sandbox.forbidRead` is configured.
 */
export async function checkForbidReadBash(command: string, entries: string[] | undefined): Promise<InterceptionResult> {
	const raw = entries ?? [];
	if (raw.length === 0) return { block: false };

	for (const candidate of interceptionCandidates(command)) {
		const inner = stripKnownWrappers(candidate);
		const match = /^([A-Za-z][A-Za-z0-9_]*)[ \t]+(\S+)(?:[ \t]|$)/.exec(inner);
		if (!match) continue;
		const cmd = match[1]!;
		if (!FORBID_READ_BASH_COMMANDS.has(cmd)) continue;
		let token = match[2]!;
		// Conservative: skip anything that needs shell evaluation or could be a flag.
		if (token.startsWith("-")) continue;
		if (/[*?[\]{}"'$()`<>\\;|&]/.test(token)) continue;
		if (token === "~") token = os.homedir();
		else if (token.startsWith("~/")) token = path.join(os.homedir(), token.slice(2));
		if (!path.isAbsolute(token)) continue;
		const forbidden = await checkPathForbidden(raw, token);
		if (forbidden) {
			return { block: true, message: forbidden, suggestedTool: "read" };
		}
	}
	return { block: false };
