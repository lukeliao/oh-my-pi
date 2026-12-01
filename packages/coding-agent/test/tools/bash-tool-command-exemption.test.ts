/**
 * Tool commands must not exempt the rest of a compound line from the bash
 * interceptor. Upstream skips a line whose *first* word is a session tool
 * command; that lets `semble_tree … && <denied command>` bypass refusal rules
 * (build discipline, deny lists). Only a line made purely of tool commands
 * runs no program and may skip the interceptor.
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { resolveToolTier } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";

const TOOL_COMMAND = "semble_tree";
const DENIED = "mydeploy";

function makeTool(extra: Record<string, unknown> = {}): BashTool {
	const toolCommands: ToolCommandState = {
		tools: new Map(),
		mountedNames: new Set([TOOL_COMMAND]),
		builtInNames: new Set(),
		isActive: () => false,
	};
	const session = {
		cwd: ".",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		enableLsp: false,
		settings: Settings.isolated({
			"bash.enabled": true,
			"bashInterceptor.enabled": true,
			"bashInterceptor.extraPatterns": [
				{
					pattern: `^\\s*${DENIED}\\b`,
					tool: "bash",
					message: `${DENIED} goes through the release skill, not bash`,
					policyKey: "release",
				},
			],
			...extra,
		}),
		toolCommands,
		isToolActive: (name: string) => name === "bash",
	} as unknown as ToolSession;
	return new BashTool(session);
}

type Decision = { tier?: string; policy?: string; reason?: string };

function decisionOf(tool: BashTool, command: string): Decision {
	// The interceptor only blocks for tools the session actually has; `bash` is
	// the running tool here, exactly as in a live session.
	const ctx = { toolNames: ["bash"] } as unknown as Parameters<BashTool["approval"]>[1];
	const decision = tool.approval({ command }, ctx) as Decision | string;
	return typeof decision === "string" ? { tier: decision } : decision;
}

describe("bash tool-command interception exemption", () => {
	it("blocks the denied command on its own", () => {
		const decision = decisionOf(makeTool(), `${DENIED} run`);
		expect(decision.policy).toBe("deny");
		expect(decision.reason).toContain("release skill");
	});

	it("lets a line made only of tool commands reach the tool", () => {
		const decision = decisionOf(makeTool(), `${TOOL_COMMAND} path=. max_depth=1`);
		expect(decision.policy).not.toBe("deny");
		expect(decision.reason ?? "").not.toContain("release skill");
	});

	it("intercepts a compound line that carries a denied command", () => {
		const decision = decisionOf(makeTool(), `${TOOL_COMMAND} path=. && ${DENIED} run`);
		expect(decision.policy).toBe("deny");
		expect(decision.reason).toContain("release skill");
	});
});

describe("WS2 rules vs pure tool-command lines", () => {
	it("lets a pure tool-command line read when no rule applies", () => {
		expect(decisionOf(makeTool(), `${TOOL_COMMAND} path=.`).tier).toBe("read");
	});

	it("keeps an explicit WS2 deny ahead of the pure-line read", () => {
		const tool = makeTool({
			"permission.rules": [{ match: `Bash(${TOOL_COMMAND}:*)`, action: "deny" }],
		});
		expect(decisionOf(tool, `${TOOL_COMMAND} path=.`).policy).toBe("deny");
	});

	it("keeps an explicit WS2 ask ahead of the pure-line read", () => {
		const tool = makeTool({
			"permission.rules": [{ match: `Bash(${TOOL_COMMAND}:*)`, action: "ask" }],
		});
		expect(decisionOf(tool, `${TOOL_COMMAND} path=.`).policy).toBe("prompt");
	});
});

describe("tier resolution for pure tool-command lines", () => {
	it("reports read to resolveToolTier, which always asks with prompts:false", () => {
		// approval.ts resolves tiers through getToolDecision(..., { prompts: false }); the
		// no-rules fast path must still classify a pure tool-command line as read, or the
		// line would need an exec approval before dispatching its own tools.
		expect(resolveToolTier(makeTool(), { command: `${TOOL_COMMAND} path=.` })).toBe("read");
	});
});
