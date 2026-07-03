import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type BuildSystemPromptOptions,
	buildSystemPrompt,
	loadProjectContextFiles,
	loadSystemPromptFiles,
	type SystemPromptToolMetadata,
} from "@oh-my-pi/pi-coding-agent/system-prompt";
import { cleanupTempHome } from "./helpers/temp-home-cleanup";

const READ_TOOL = new Map<string, SystemPromptToolMetadata>([
	[
		"read",
		{
			label: "Read",
			description: "Reads files from disk.",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			readsSkillUris: true,
		},
	],
]);

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe("SYSTEM.md prompt assembly", () => {
	let tempDir = "";
	let tempHomeDir = "";
	let originalHome: string | undefined;
	let projectDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-system-prompt-"));
		tempHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-system-home-"));
		originalHome = process.env.HOME;
		process.env.HOME = tempHomeDir;
		projectDir = path.join(tempDir, "project");
	});

	afterEach(cleanupTempHome(() => ({ tempDir, tempHomeDir, originalHome })));

	/** Writes `files` under the project dir. */
	function writeProject(files: Record<string, string>): void {
		for (const file in files) {
			fs.mkdirSync(path.dirname(path.join(projectDir, file)), { recursive: true });
			fs.writeFileSync(path.join(projectDir, file), files[file]);
		}
	}

	async function prompt(options: Partial<BuildSystemPromptOptions> = {}) {
		const cwd = options.cwd ?? projectDir;
		const { systemPrompt } = await buildSystemPrompt({
			cwd,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		return { blocks: systemPrompt, text: systemPrompt.join("\n\n") };
	}

	it("keeps per-request date/cwd out of the system prompt footer (#7404)", async () => {
		// Any byte that changes per request at the tail invalidates the tool-schema prefix cache.
		const cwd = path.join(os.homedir(), "project");
		const { text } = await prompt({ cwd, activeRepoContext: null });
		expect(text).not.toContain(cwd.replace(/\\/g, "/"));
		expect(text).not.toContain("Today");
		expect(text).not.toContain("current working directory");
	});

	it("renders SYSTEM.md exactly once when it is used as the custom base prompt", async () => {
		const system = "You are the project SYSTEM prompt.";
		writeProject({ ".omp/SYSTEM.md": system });
		const skill = {
			name: "focused-work",
			description: "Focused work instructions",
			filePath: "skills/focused-work/SKILL.md",
			baseDir: "skills/focused-work",
			source: "test",
		};

		const { text } = await prompt({ customPrompt: system, skills: [skill], toolNames: ["read"], tools: READ_TOOL });
		expect(occurrences(text, system)).toBe(1);
		expect(text).toContain('<skill name="focused-work">');
	});

	it("does not resolve already-loaded prompt text as a path", async () => {
		const readable = path.join(projectDir, "README.md");
		writeProject({ "README.md": "File content that must not replace the prompt." });

		const { text } = await prompt({
			resolvedCustomPrompt: readable,
			resolvedAppendSystemPrompt: readable,
			toolNames: ["read"],
			tools: READ_TOOL,
		});
		expect(text).toContain(readable);
		expect(text).not.toContain("File content that must not replace the prompt.");
	});

	it("suppresses discovered SYSTEM.md while preserving the project footer", async () => {
		const append = "Extra append instructions";
		writeProject({ ".omp/SYSTEM.md": "Discovered project SYSTEM prompt" });

		const { blocks, text } = await prompt({
			resolvedCustomPrompt: "CLI custom prompt",
			resolvedAppendSystemPrompt: append,
			toolNames: ["read"],
			tools: READ_TOOL,
			includeWorkspaceTree: true,
			workspaceTree: {
				rootPath: projectDir,
				rendered: ".\n  - nested/",
				truncated: false,
				totalLines: 2,
				agentsMdFiles: ["nested/AGENTS.md"],
			},
		});
		expect(blocks).toHaveLength(2);
		expect(text).toContain("CLI custom prompt");
		expect(text).toContain("<workspace-tree>");
		expect(text).toContain("<dir-context>");
		// <workstation> is rendered only by the project/environment footer.
		expect(text).toContain("<workstation>");
		expect(occurrences(text, append)).toBe(1);
		expect(text).not.toContain("Discovered project SYSTEM prompt");
	});

	it("renders active child repo context in the main system prompt", async () => {
		writeProject({ "active-project/.git/HEAD": "ref: refs/heads/main\n" });
		expect((await prompt()).text).toContain("`active-project/`");
	});

	it("prefers project SYSTEM.md over user SYSTEM.md", async () => {
		fs.mkdirSync(path.join(tempHomeDir, ".omp", "agent"), { recursive: true });
		fs.writeFileSync(path.join(tempHomeDir, ".omp", "agent", "SYSTEM.md"), "User SYSTEM prompt");
		writeProject({ ".omp/SYSTEM.md": "Project SYSTEM prompt" });

		expect(await loadSystemPromptFiles({ cwd: projectDir })).toBe("Project SYSTEM prompt");
	});

	it("drops identical explicit context entries even when file names differ, keeping the closest copy", async () => {
		const farPath = path.join(tempDir, "far", "AGENTS.md");
		const nearPath = path.join(tempDir, "near", "CLAUDE.md");
		const render = async (far: string, near: string) =>
			(
				await prompt({
					cwd: tempDir,
					customPrompt: "Base prompt",
					contextFiles: [
						{ path: farPath, content: far, depth: 2 },
						{ path: nearPath, content: near, depth: 0 },
					],
				})
			).text;

		const shared = await render("Shared context instructions", "Shared context instructions");
		expect(occurrences(shared, "Shared context instructions")).toBe(1);
		expect(shared).not.toContain(`<file path="${farPath}">`);
		expect(shared).toContain(`<file path="${nearPath}">`);

		const distinct = await render("Root context instructions", "Near context instructions");
		expect(distinct).toContain("Root context instructions");
		expect(distinct).toContain("Near context instructions");
	});

	it("drops identical discovered context entries and keeps the closest copy", async () => {
		writeProject({
			"AGENTS.md": "Shared context instructions",
			"packages/app/AGENTS.md": "Shared context instructions",
		});

		const contextFiles = await loadProjectContextFiles({ cwd: path.join(projectDir, "packages", "app") });
		expect(contextFiles.filter(file => file.path.startsWith(projectDir)).map(file => file.path)).toEqual([
			path.join(projectDir, "packages", "app", "AGENTS.md"),
		]);
	});

	it("drops always-apply rule content already present through expanded context imports", async () => {
		const instructionPath = path.join(projectDir, ".github", "instructions", "shared.instructions.md");
		const shared = "Shared imported guidance";
		writeProject({
			"AGENTS.md": "Use @.github/instructions/shared.instructions.md\n",
			".github/instructions/shared.instructions.md": `---\napplyTo: '**'\n---\n\n${shared}\n`,
		});

		const { text } = await prompt({
			customPrompt: "Base prompt",
			contextFiles: await loadProjectContextFiles({ cwd: projectDir }),
			alwaysApplyRules: [{ name: "shared", path: instructionPath, content: shared }],
		});
		expect(occurrences(text, shared)).toBe(1);
	});
	it("strips YAML frontmatter and renders metadata on context file tags", async () => {
		const projectDir = path.join(tempDir, "project");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.writeFileSync(
			path.join(projectDir, "AGENTS.md"),
			"---\ntype: ModuleOverview\ntags: [workspace, routing]\nstatus: active\nmilestone: investor-demo\nvalidation: not-applicable\ndecision_level: autonomous\n---\n# Project Instructions\n",
		);

		const contextFiles = await loadProjectContextFiles({ cwd: projectDir });
		const projectContext = contextFiles.find(file => file.path === path.join(projectDir, "AGENTS.md"));

		expect(projectContext?.content).toBe("# Project Instructions\n");
		expect(projectContext?.frontmatter?.type).toBe("ModuleOverview");
		expect(projectContext?.frontmatter?.tags).toEqual(["workspace", "routing"]);

		const { systemPrompt } = await buildSystemPrompt({
			cwd: projectDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");

		expect(promptText).toContain(
			`<file path="${path.join(projectDir, "AGENTS.md")}" type="ModuleOverview" tags="workspace,routing" status="active" milestone="investor-demo" validation="not-applicable" decision_level="autonomous">`,
		);
		expect(promptText).toContain("# Project Instructions");
		expect(promptText).not.toContain("type: ModuleOverview");
	});

	it("renders resource attribute when frontmatter.resource is set", async () => {
		const projectDir = path.join(tempDir, "res-proj");
		fs.mkdirSync(projectDir, { recursive: true });
		const contextFiles = [
			{
				path: path.join(projectDir, "AGENTS.md"),
				content: "# Rules",
				depth: 0,
				frontmatter: { type: "ModuleOverview", resource: "file://robot_runtime/" },
			},
		];
		const { systemPrompt } = await buildSystemPrompt({
			cwd: projectDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");
		expect(promptText).toContain('resource="file://robot_runtime/"');
	});

	it("keeps directory index and prunes only sibling OKF concept files", async () => {
		const contextFiles = [
			{ path: path.join(tempDir, "product_doc", "index.md"), content: "Product index", depth: 0 },
			{
				path: path.join(tempDir, "product_doc", "concept.md"),
				content: "Product concept",
				depth: 0,
				frontmatter: { type: "SystemDesign" },
			},
			{ path: path.join(tempDir, "product_doc", "CLAUDE.md"), content: "Claude rules", depth: 0 },
			{ path: path.join(tempDir, "product_doc", "AGENTS.md"), content: "Product rules", depth: 0 },
			{ path: path.join(tempDir, "AGENTS.md"), content: "Root rules", depth: 1 },
		];

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");

		expect(promptText).toContain("Product index");
		expect(promptText).toContain("Product rules");
		expect(promptText).toContain("Claude rules");
		expect(promptText).toContain("Root rules");
		expect(promptText).not.toContain("Product concept");
	});

	it("discovers OKF gateway indexes without loading sibling concept bodies", async () => {
		const projectDir = path.join(tempDir, "project");
		const pd = path.join(projectDir, "product_doc");
		const alg = path.join(pd, "algorithms");
		fs.mkdirSync(alg, { recursive: true });

		fs.writeFileSync(
			path.join(projectDir, "AGENTS.md"),
			"---\ntype: ModuleOverview\ntags: [workspace, routing]\n---\n# Root Rules\n",
		);
		fs.writeFileSync(
			path.join(pd, "index.md"),
			"---\ntype: ModuleOverview\ntags: [docs, product]\n---\n# Product Index\n",
		);
		fs.writeFileSync(
			path.join(pd, "AGENTS.md"),
			"---\ntype: ModuleOverview\ntags: [docs, product]\n---\n# Product Rules\n",
		);
		fs.writeFileSync(
			path.join(pd, "concept.md"),
			"---\ntype: SystemDesign\ntags: [architecture, product]\n---\n# Product Concept\nSHOULD_NOT_LOAD_CONCEPT_BODY\n",
		);
		fs.writeFileSync(
			path.join(alg, "index.md"),
			"---\ntype: ModuleOverview\ntags: [algorithms, index]\n---\n# Algorithm Index\n",
		);
		fs.writeFileSync(
			path.join(alg, "detail.md"),
			"---\ntype: Reference\ntags: [algorithms, benchmark]\n---\n# Algorithm Detail\nSHOULD_NOT_LOAD_DETAIL_BODY\n",
		);

		const algorithmsDir = path.join(projectDir, "product_doc", "algorithms");
		const contextFiles = await loadProjectContextFiles({ cwd: algorithmsDir });
		const { systemPrompt } = await buildSystemPrompt({
			cwd: algorithmsDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");

		expect(promptText).toContain("# Root Rules");
		expect(promptText).toContain("# Product Index");
		expect(promptText).toContain("# Algorithm Index");
		expect(promptText).not.toContain("SHOULD_NOT_LOAD_CONCEPT_BODY");
		expect(promptText).not.toContain("SHOULD_NOT_LOAD_DETAIL_BODY");
	});

	it("does not render invalid OKF status validation or decision metadata", async () => {
		const contextFiles = [
			{
				path: path.join(tempDir, "AGENTS.md"),
				content: "Project rules",
				depth: 0,
				frontmatter: {
					type: "ModuleOverview",
					status: "bogus",
					validation: "hardware<bad",
					decision_level: "needs-root",
					tags: ["docs", "okf"],
				},
			},
		];

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");

		expect(promptText).not.toContain("bogus");
		expect(promptText).not.toContain("hardware<bad");
		expect(promptText).not.toContain("needs-root");
	});

	it("renders OKF navigation protocol only when OKF metadata exists", async () => {
		const contextFiles = [
			{
				path: path.join(tempDir, "product_doc", "index.md"),
				content: "Product index",
				depth: 0,
				frontmatter: { type: "ModuleOverview", tags: ["docs", "okf"] },
			},
		];

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");

		expect(promptText).toContain("<okf-wiki-protocol>");
		expect(promptText).toContain("OKF context is an indexable knowledge wiki");
		expect(promptText).toContain("open-question");
		expect(promptText).toContain("semble_search");
		expect(promptText).toContain("cite the concept file path");
		// Second fixture: no valid OKF type → no protocol
		const noOkfFiles = [
			{
				path: path.join(tempDir, "AGENTS.md"),
				content: "No OKF here",
				depth: 0,
			},
		];
		const { systemPrompt: noPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: noOkfFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		expect(noPrompt.join("\n\n")).not.toContain("<okf-wiki-protocol>");

		// Custom prompt mode: protocol appears exactly once
		const { systemPrompt: customPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			customPrompt: "Base prompt",
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const customText = customPrompt.join("\n\n");
		const matches = customText.match(/<okf-wiki-protocol>/g) ?? [];
		expect(matches).toHaveLength(1);
	});

	it("orders context files so frozen-v1 concepts survive truncation over deprecated ones", async () => {
		const projectDir = path.join(tempDir, "order-proj");
		fs.mkdirSync(projectDir, { recursive: true });
		const contextFiles = [
			{
				path: path.join(projectDir, "dep.md"),
				content: "DEP_BODY",
				depth: 0,
				frontmatter: { type: "Reference", status: "deprecated" },
			},
			{
				path: path.join(projectDir, "frz.md"),
				content: "FRZ_BODY",
				depth: 0,
				frontmatter: { type: "FreezeDecision", status: "frozen-v1" },
			},
			{
				path: path.join(projectDir, "act.md"),
				content: "ACT_BODY",
				depth: 0,
				frontmatter: { type: "SystemDesign", status: "active" },
			},
			{
				path: path.join(projectDir, "opn.md"),
				content: "OPN_BODY",
				depth: 0,
				frontmatter: { type: "ArchitectureConcept", status: "open-question" },
			},
		];
		const { systemPrompt } = await buildSystemPrompt({
			cwd: projectDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");
		const depIdx = promptText.indexOf("DEP_BODY");
		const opnIdx = promptText.indexOf("OPN_BODY");
		const actIdx = promptText.indexOf("ACT_BODY");
		const frzIdx = promptText.indexOf("FRZ_BODY");
		expect(depIdx).toBeLessThan(opnIdx);
		expect(opnIdx).toBeLessThan(actIdx);
		expect(actIdx).toBeLessThan(frzIdx);
	});

	it("injects backlinks into the OKF protocol block when loaded concepts cross-link", async () => {
		const projectDir = path.join(tempDir, "bl-proj");
		fs.mkdirSync(projectDir, { recursive: true });
		const aPath = path.join(projectDir, "a.md");
		const bPath = path.join(projectDir, "b.md");
		const contextFiles = [
			{
				path: aPath,
				content: "See [b](./b.md) for details.\n# A",
				depth: 0,
				frontmatter: { type: "SystemDesign", title: "A Concept", tags: ["x", "y"], status: "active" },
			},
			{
				path: bPath,
				content: "# B",
				depth: 0,
				frontmatter: { type: "Reference", title: "B Concept", tags: ["x", "z"], status: "active" },
			},
		];
		const { systemPrompt } = await buildSystemPrompt({
			cwd: projectDir,
			contextFiles,
			skills: [],
			rules: [],
			toolNames: [],
		});
		const promptText = systemPrompt.join("\n\n");
		expect(promptText).toContain("Cited by");
		expect(promptText).toContain("A Concept");
	});
});
