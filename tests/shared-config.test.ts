import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadBtwConfig } from "../extensions/btw/config.ts";
import { loadInterviewConfig } from "../extensions/interview/config.ts";
import {
	getHostConfigDirName,
	getPiRuntimeVersion,
	loadHostExtensionSettings,
	resolvePiAgentDir,
} from "../extensions/shared/config.ts";
import { loadStatuslineConfig } from "../extensions/statusline/config.ts";

describe("shared host config adapter", () => {
	it("resolves PI_CODING_AGENT_DIR dynamically with tilde expansion and host fallback", () => {
		const prev = process.env.PI_CODING_AGENT_DIR;
		try {
			assert.equal(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "/tmp/custom-pi-agent" }), "/tmp/custom-pi-agent");
			assert.equal(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "~/custom-pi" }), join(homedir(), "custom-pi"));
			assert.equal(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "   " }), join(homedir(), getHostConfigDirName(), "agent"));

			process.env.PI_CODING_AGENT_DIR = "/tmp/live-pi-agent-dir";
			assert.equal(resolvePiAgentDir(), "/tmp/live-pi-agent-dir");
			assert.match(getPiRuntimeVersion(), /^\d+\.\d+\.\d+/);
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
		}
	});

	it("layers global, standalone, and trusted-only project settings across all three extensions", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-shared-cfg-"));
		try {
			const agentDir = join(root, "agent");
			const projectDir = join(root, "project");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(projectDir, getHostConfigDirName()), { recursive: true });

			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					statusline: { layout: "balanced", maxLines: 2 },
					btw: { defaultLayout: "full", debateDefaultRounds: 3 },
					interview: { web: "auto", webPort: 8400 },
				}),
			);
			writeFileSync(join(agentDir, "pi-btw.json"), JSON.stringify({ debateDefaultRounds: 4 }));
			writeFileSync(join(agentDir, "pi-interview.json"), JSON.stringify({ webPort: 8450 }));
			writeFileSync(
				join(projectDir, getHostConfigDirName(), "settings.json"),
				JSON.stringify({
					statusline: { layout: "compact", enabled: false },
					btw: { enabled: false, debateDefaultRounds: 5 },
					interview: { enabled: false, webPort: 8500 },
				}),
			);

			// Untrusted project: project settings MUST be ignored (fail-closed)
			const untrusted = loadHostExtensionSettings({
				section: "btw",
				cwd: projectDir,
				projectTrusted: false,
				agentDir,
				standaloneFile: "pi-btw.json",
			});
			assert.equal(untrusted.projectSection, undefined);
			assert.equal(untrusted.sources.length, 2);

			const slUntrusted = loadStatuslineConfig(projectDir, false, agentDir);
			assert.equal(slUntrusted.enabled, true);
			assert.equal(slUntrusted.layout, "balanced");

			const btwUntrusted = loadBtwConfig(projectDir, false, agentDir);
			assert.equal(btwUntrusted.enabled, true);
			assert.equal(btwUntrusted.defaultLayout, "full");
			assert.equal(btwUntrusted.debateDefaultRounds, 4);

			const intUntrusted = loadInterviewConfig(projectDir, false, agentDir, {});
			assert.equal(intUntrusted.enabled, true);
			assert.equal(intUntrusted.web, "auto");
			assert.equal(intUntrusted.webPort, 8450);

			// Trusted project: project overrides win cleanly
			const trusted = loadHostExtensionSettings({
				section: "btw",
				cwd: projectDir,
				projectTrusted: true,
				agentDir,
				standaloneFile: "pi-btw.json",
			});
			assert.equal(trusted.sources.length, 3);
			assert.equal(loadStatuslineConfig(projectDir, true, agentDir).enabled, false);
			assert.equal(loadStatuslineConfig(projectDir, true, agentDir).layout, "compact");
			assert.equal(loadBtwConfig(projectDir, true, agentDir).enabled, false);
			assert.equal(loadBtwConfig(projectDir, true, agentDir).debateDefaultRounds, 5);
			assert.equal(loadInterviewConfig(projectDir, true, agentDir, {}).enabled, false);
			assert.equal(loadInterviewConfig(projectDir, true, agentDir, {}).webPort, 8500);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
