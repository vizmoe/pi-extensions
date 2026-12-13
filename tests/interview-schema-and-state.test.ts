import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	INTERVIEW_TOOL_DESCRIPTION,
	INTERVIEW_TOOL_PROMPT_GUIDELINES,
	INTERVIEW_TOOL_PROMPT_SNIPPET,
} from "../extensions/interview/index.ts";
import {
	buildAnswersFromDrafts,
	createEmptyDraft,
	formatInterviewResultForModel,
	type InterviewOutcome,
	isQuestionAnswered,
	MAX_ATTACHMENT_BYTES,
	MAX_TOTAL_ATTACHMENT_BYTES,
	normalizeInterviewRequest,
	outcomeToStructuredContent,
	prepareInterviewArguments,
	validateDraftForSubmit,
} from "../extensions/interview/schema.ts";
import {
	computeTotalAttachmentBytes,
	countAnsweredQuestions,
	createInitialModel,
	hydrateDraftSnapshot,
	reduceInterview,
	serializeDraftSnapshot,
	submitTabIndex,
} from "../extensions/interview/state.ts";

describe("pi-interview schema normalization, validation, and three-action formatting", () => {
	it("normalizes type aliases, bare string options, string recommended, and duplicate IDs via prepareArguments", () => {
		const prepared = prepareInterviewArguments({
			title: "Cache Strategy",
			questions: [
				{
					id: "cache",
					type: "single_select",
					header: "Cache",
					prompt: "Choose caching backend",
					options: ["Memory", "Redis"],
					recommended: "Redis",
				},
				{
					id: "cache",
					type: "multi_select",
					question: "Choose layers",
					options: [{ label: "HTTP", value: "http", description: "Edge cache" }, "DB"],
					recommended: ["HTTP"],
				},
				{
					id: "dry_run",
					type: "boolean",
					question: "Run dry-run first?",
					defaultValue: true,
				},
				{
					id: "empty_single",
					type: "single",
					question: "Fallback to text when options omitted",
				},
			],
		});

		assert.equal(prepared.questions.length, 4);
		assert.equal(prepared.questions[0]!.type, "single");
		assert.equal(prepared.questions[0]!.label, "Cache");
		assert.deepEqual(prepared.questions[0]!.recommended, ["Redis"]);
		assert.equal(prepared.questions[1]!.id, "cache_2");
		assert.equal(prepared.questions[1]!.type, "multi");
		assert.equal(prepared.questions[2]!.type, "confirm");
		assert.equal(prepared.questions[2]!.defaultConfirm, true);
		assert.equal(prepared.questions[3]!.type, "text");

		const req = normalizeInterviewRequest(prepared);
		assert.equal(req.questions[0]!.type, "single");
		if (req.questions[0]!.type === "single") {
			assert.equal(req.questions[0]!.recommended, "Redis");
		}
		if (req.questions[1]!.type === "multi") {
			assert.deepEqual(req.questions[1]!.recommended, ["http"]);
		}
	});

	it("deduplicates (Recommended) suffixes, synthetic Other options, and multiSelect aliases; validates embedded Tool Use Example", () => {
		const prepared = prepareInterviewArguments({
			title: "Auth Design",
			questions: [
				{
					id: "auth",
					type: "choice",
					question: "Which auth mechanism?",
					options: [
						{ label: "OAuth 2.0 (Recommended)", value: "oauth" },
						{ label: "API Key", value: "api_key" },
						{ label: "Other (please specify)", value: "other" },
					],
				},
				{
					id: "scopes",
					type: "choice",
					multiSelect: true,
					question: "Which scopes?",
					options: ["Read（推荐）", "Write", "其他"],
				},
				{
					id: "strict_no_custom",
					type: "single",
					allowCustom: false,
					question: "Keep explicit Other when allowCustom is false",
					options: [
						{ label: "A", value: "a" },
						{ label: "B", value: "b" },
						{ label: "Other", value: "other" },
					],
				},
			],
		});

		assert.equal(prepared.questions[0]!.type, "single");
		assert.deepEqual(
			prepared.questions[0]!.options?.map((o) => o.label),
			["OAuth 2.0", "API Key"],
		);
		assert.deepEqual(prepared.questions[0]!.recommended, ["oauth"]);

		assert.equal(prepared.questions[1]!.type, "multi");
		assert.deepEqual(
			prepared.questions[1]!.options?.map((o) => o.label),
			["Read", "Write"],
		);
		assert.deepEqual(prepared.questions[1]!.recommended, ["Read"]);

		// When allowCustom is explicitly false, authored "Other" is preserved
		assert.equal(prepared.questions[2]!.options?.length, 3);

		// Embedded Tool Use Example in INTERVIEW_TOOL_DESCRIPTION must parse & normalize cleanly
		const exMatch = INTERVIEW_TOOL_DESCRIPTION.match(/Example:\s*(\{[\s\S]+\})$/);
		assert.ok(exMatch?.[1], "Expected canonical JSON Example at end of INTERVIEW_TOOL_DESCRIPTION");
		const parsedExample = JSON.parse(exMatch[1]) as unknown;
		const normalizedExample = normalizeInterviewRequest(prepareInterviewArguments(parsedExample));
		assert.equal(normalizedExample.questions.length, 2);
		assert.equal(normalizedExample.questions[0]!.type, "single");
		assert.equal(normalizedExample.questions[0]!.media?.[0]?.kind, "table");
		assert.equal(normalizedExample.questions[1]!.type, "confirm");

		// Prompt hygiene invariants: no double prefix, no host-plumbing noise in tool description, positive routing present
		assert.equal(INTERVIEW_TOOL_PROMPT_SNIPPET.toLowerCase().startsWith("interview"), false);
		assert.equal(/\b(glimpse|webview|loopback)\b/i.test(INTERVIEW_TOOL_DESCRIPTION), false);
		assert.ok(
			INTERVIEW_TOOL_PROMPT_GUIDELINES.some((g) => /instead of writing numbered/i.test(g)),
			"Expected Positive Tool Routing guideline diverting plain-text option lists to interview",
		);
	});

	it("validates required fields, multi min/max bounds, and formats accept/decline/cancel with structuredContent", () => {
		const req = normalizeInterviewRequest({
			title: "Release Plan",
			questions: [
				{
					id: "target",
					type: "single",
					label: "Target",
					question: "Where to release?",
					options: [
						{ label: "Staging", value: "stg" },
						{ label: "Production", value: "prod" },
					],
				},
				{
					id: "checks",
					type: "multi",
					label: "Checks",
					question: "Pick checks",
					options: [
						{ label: "Unit", value: "unit" },
						{ label: "E2E", value: "e2e" },
						{ label: "Canary", value: "canary" },
					],
					minSelections: 2,
					maxSelections: 2,
				},
				{
					id: "tag",
					type: "text",
					label: "Tag",
					question: "Release tag",
					required: true,
				},
				{
					id: "notify",
					type: "confirm",
					label: "Notify",
					question: "Post changelog?",
					confirmLabel: "Post",
					cancelLabel: "Skip",
				},
			],
		});

		let model = createInitialModel(req);
		const initialErrors = validateDraftForSubmit(req, model.drafts);
		assert.deepEqual(Object.keys(initialErrors).sort(), ["checks", "notify", "tag", "target"]);

		// Answer via custom text for single, checked + custom for multi (total=2 meets min=2 & max=2), text, confirm
		model = reduceInterview(model, { type: "set_custom_text", questionId: "target", text: "Canary cluster" });
		model = reduceInterview(model, { type: "toggle_multi", questionId: "checks", value: "unit" });
		model = reduceInterview(model, { type: "set_custom_text", questionId: "checks", text: "Smoke check" });
		model = reduceInterview(model, { type: "set_text", questionId: "tag", value: "v2.4.0" });
		model = reduceInterview(model, { type: "set_confirm", questionId: "notify", confirmed: true });
		model = reduceInterview(model, { type: "set_question_note", questionId: "notify", note: "Only #releases" });
		model = reduceInterview(model, { type: "set_global_note", note: "Keep rollback script ready" });

		assert.deepEqual(validateDraftForSubmit(req, model.drafts), {});
		const answers = buildAnswersFromDrafts(req, model.drafts);

		const acceptOutcome: InterviewOutcome = {
			action: "accept",
			surface: "tui",
			answers,
			globalNote: model.globalNote,
			elapsedMs: 1_234,
		};
		const text = formatInterviewResultForModel(req, acceptOutcome);
		assert.match(text, /Interview accepted via tui: Release Plan/);
		assert.match(text, /target \(Target\): Custom: Canary cluster/);
		assert.match(text, /checks \(Checks\): Unit \+ Custom: Smoke check/);
		assert.match(text, /tag \(Tag\): v2\.4\.0/);
		assert.match(text, /notify \(Notify\): Post \(true\)/);
		assert.match(text, /user note: Only #releases/);
		assert.match(text, /global note: Keep rollback script ready/);

		const structured = outcomeToStructuredContent(acceptOutcome) as Record<string, unknown>;
		assert.equal(structured.action, "accept");
		assert.equal(structured.surface, "tui");
		assert.equal(structured.globalNote, "Keep rollback script ready");

		const declineText = formatInterviewResultForModel(req, {
			action: "decline",
			surface: "glimpse",
			reason: "Check CHANGELOG.md first",
			elapsedMs: 500,
		});
		assert.match(declineText, /User declined/);
		assert.match(declineText, /Check CHANGELOG\.md first/);

		const cancelText = formatInterviewResultForModel(req, {
			action: "cancel",
			surface: "tui",
			reason: "Cancelled with Esc",
			elapsedMs: 200,
		});
		assert.match(cancelText, /was cancelled via tui/);
	});
});

describe("pi-interview pure MVU reducer and draft snapshots", () => {
	it("preserves drafts across collapse and Glimpse window close, jumps to first invalid tab on submit, and round-trips snapshots", () => {
		const req = normalizeInterviewRequest({
			title: "Arch Choice",
			questions: [
				{
					id: "db",
					type: "single",
					label: "DB",
					question: "Database?",
					options: [
						{ label: "SQLite", value: "sqlite" },
						{ label: "Postgres", value: "pg" },
					],
					recommended: ["pg"],
				},
				{
					id: "features",
					type: "multi",
					label: "Features",
					question: "Pick up to 2",
					options: [
						{ label: "FTS", value: "fts" },
						{ label: "JSONB", value: "jsonb" },
						{ label: "Vector", value: "vec" },
					],
					maxSelections: 2,
				},
			],
		});

		let m = createInitialModel(req, { glimpseAvailable: true });
		// Cursor focuses recommended option ("pg" at index 1) without prematurely marking answered
		assert.equal(m.cursorByTab[0], 1);
		assert.equal(countAnsweredQuestions(m), 0);

		// Submit too early -> stays unsettled, jumps to tab 0, populates validationErrors
		m = reduceInterview(m, { type: "focus_tab", tabIndex: submitTabIndex(req) });
		m = reduceInterview(m, { type: "submit", surface: "tui" });
		assert.equal(m.settled, undefined);
		assert.equal(m.activeTab, 0);
		assert.ok(m.validationErrors.db);
		assert.ok(m.validationErrors.features);

		// Pick Q1 with advance -> moves to Q2
		m = reduceInterview(m, { type: "select_single", questionId: "db", value: "sqlite", advance: true });
		assert.equal(m.activeTab, 1);
		assert.equal(m.validationErrors.db, undefined);

		// Toggle 3 multi items with maxSelections=2 -> 3rd is rejected with statusNote
		m = reduceInterview(m, { type: "toggle_multi", questionId: "features", value: "fts" });
		m = reduceInterview(m, { type: "toggle_multi", questionId: "features", value: "jsonb" });
		m = reduceInterview(m, { type: "toggle_multi", questionId: "features", value: "vec" });
		assert.deepEqual(m.drafts.features!.multiSelected, ["fts", "jsonb"]);
		assert.match(m.statusNote ?? "", /At most 2/);

		// Glimpse opens and closes -> drafts intact, NOT settled/cancelled!
		m = reduceInterview(m, { type: "glimpse_status", state: "open" });
		assert.equal(m.glimpseState, "open");
		m = reduceInterview(m, { type: "glimpse_status", state: "closed" });
		assert.equal(m.glimpseState, "closed");
		assert.equal(m.settled, undefined);
		assert.equal(m.drafts.db!.singleSelected, "sqlite");
		assert.deepEqual(m.drafts.features!.multiSelected, ["fts", "jsonb"]);

		// Snapshot serialization & hydration round-trip
		const snap = serializeDraftSnapshot(m);
		const fresh = createInitialModel(req, { glimpseAvailable: true });
		const hydrated = hydrateDraftSnapshot(fresh, snap);
		assert.equal(hydrated.drafts.db!.singleSelected, "sqlite");
		assert.deepEqual(hydrated.drafts.features!.multiSelected, ["fts", "jsonb"]);

		// Submit now succeeds cleanly
		const settled = reduceInterview(hydrated, { type: "submit", surface: "tui" });
		assert.deepEqual(settled.settled, { action: "accept", surface: "tui" });
	});

	it("enforces single-select mutual exclusivity across TUI select_single, external patches, and buildAnswersFromDrafts", () => {
		const req = normalizeInterviewRequest({
			title: "Single Exclusivity",
			questions: [
				{
					id: "db",
					type: "single",
					label: "DB",
					question: "Database?",
					options: [
						{ label: "SQLite", value: "sqlite" },
						{ label: "Postgres", value: "pg" },
					],
					allowCustom: true,
				},
			],
		});
		const q = req.questions[0]!;

		// 1. TUI path: type custom Other text, then switch to fixed option -> clears customText & customEnabled
		let m = createInitialModel(req);
		m = reduceInterview(m, { type: "set_custom_text", questionId: "db", text: "DuckDB custom", enable: true });
		assert.equal(m.drafts.db?.customEnabled, true);
		assert.equal(m.drafts.db?.customText, "DuckDB custom");
		assert.equal(m.drafts.db?.singleSelected, null);

		m = reduceInterview(m, { type: "select_single", questionId: "db", value: "sqlite" });
		assert.equal(m.drafts.db?.singleSelected, "sqlite");
		assert.equal(m.drafts.db?.customEnabled, false);
		assert.equal(m.drafts.db?.customText, "");

		const tuiAnswers = buildAnswersFromDrafts(req, m.drafts);
		assert.deepEqual(tuiAnswers.db, {
			type: "single",
			selected: "sqlite",
			selectedLabels: ["SQLite"],
		});

		// 2. External patch path: active custom text -> external patch selects fixed option (with or without stale customText)
		m = reduceInterview(m, { type: "set_custom_text", questionId: "db", text: "ClickHouse", enable: true });
		m = reduceInterview(m, {
			type: "apply_external_draft",
			drafts: { db: { singleSelected: "pg", customText: "ClickHouse", customEnabled: false } },
		});
		assert.equal(m.drafts.db?.singleSelected, "pg");
		assert.equal(m.drafts.db?.customEnabled, false);
		assert.equal(m.drafts.db?.customText, "");
		assert.deepEqual(buildAnswersFromDrafts(req, m.drafts).db, {
			type: "single",
			selected: "pg",
			selectedLabels: ["Postgres"],
		});

		// Patch with customEnabled: false clears customText even without fixed selection
		m = reduceInterview(m, { type: "set_custom_text", questionId: "db", text: "Temp", enable: true });
		m = reduceInterview(m, {
			type: "apply_external_draft",
			drafts: { db: { singleSelected: null, customEnabled: false } },
		});
		assert.equal(m.drafts.db?.customEnabled, false);
		assert.equal(m.drafts.db?.customText, "");

		// 3. Direct schema guards: stale customText with fixed selection or disabled customEnabled is ignored
		const staleFixedDraft = {
			...createEmptyDraft(q),
			singleSelected: "pg",
			customEnabled: true,
			customText: "stale custom",
		};
		const fixedAnswer = buildAnswersFromDrafts(req, { db: staleFixedDraft }).db;
		assert.deepEqual(fixedAnswer, {
			type: "single",
			selected: "pg",
			selectedLabels: ["Postgres"],
		});

		const disabledCustomDraft = {
			...createEmptyDraft(q),
			singleSelected: null,
			customEnabled: false,
			customText: "stale disabled",
		};
		assert.equal(isQuestionAnswered(q, disabledCustomDraft), false);
		assert.ok(validateDraftForSubmit(req, { db: disabledCustomDraft }).db);
		assert.deepEqual(buildAnswersFromDrafts(req, { db: disabledCustomDraft }).db, {
			type: "single",
			selected: null,
		});
	});

	it("enforces MAX_TOTAL_ATTACHMENT_BYTES across questions and tracks pure per-question revisions", () => {
		assert.equal(MAX_TOTAL_ATTACHMENT_BYTES, 24 * 1024 * 1024);
		assert.equal(MAX_ATTACHMENT_BYTES, 2 * 1024 * 1024);

		const req = normalizeInterviewRequest({
			title: "Budget & Revisions",
			questions: [
				{ id: "q1", type: "text", label: "Q1", question: "One?" },
				{ id: "q2", type: "text", label: "Q2", question: "Two?" },
				{ id: "q3", type: "text", label: "Q3", question: "Three?" },
				{ id: "q4", type: "text", label: "Q4", question: "Four?" },
			],
		});

		const twoMiBB64 = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x33).toString("base64");
		const tinyB64 = Buffer.alloc(64, 0x44).toString("base64");
		const makeAtt = (id: string, dataBase64: string, bytes: number) => ({
			id,
			name: `${id}.png`,
			mimeType: "image/png" as const,
			dataBase64,
			bytes,
		});

		let m = createInitialModel(req);
		assert.deepEqual(m.questionRevisions, {});

		// Fill q1, q2, q3 with 4 x 2 MiB each = exactly 24 MiB
		for (const qid of ["q1", "q2", "q3"]) {
			for (let i = 1; i <= 4; i++) {
				m = reduceInterview(m, {
					type: "add_attachment",
					questionId: qid,
					attachment: makeAtt(`${qid}-${i}`, twoMiBB64, MAX_ATTACHMENT_BYTES),
					clientId: "tab-1",
				});
			}
		}
		assert.equal(computeTotalAttachmentBytes(m.drafts), MAX_TOTAL_ATTACHMENT_BYTES);
		assert.equal(m.questionRevisions?.q1?.clientId, "tab-1");
		assert.equal(m.questionRevisions?.q4, undefined);

		// Adding one more attachment to q4 exceeds 24 MiB budget -> rejected with statusNote
		const overBudget = reduceInterview(m, {
			type: "add_attachment",
			questionId: "q4",
			attachment: makeAtt("q4-1", tinyB64, 64),
			clientId: "tab-2",
		});
		assert.equal(overBudget.drafts.q4?.attachments.length, 0);
		assert.match(overBudget.statusNote ?? "", /budget exceeded/i);
		assert.equal(overBudget.questionRevisions?.q4, undefined);

		// External patch attempting to add attachment to q4 while budget is full also drops overflow & warns
		const extOver = reduceInterview(m, {
			type: "apply_external_draft",
			drafts: { q4: { attachments: [makeAtt("q4-ext", tinyB64, 64)] } },
			clientId: "tab-2",
		});
		assert.equal(extOver.drafts.q4?.attachments.length, 0);
		assert.match(extOver.statusNote ?? "", /budget exceeded/i);

		// Removing one 2 MiB attachment frees budget, allowing q4 attachment to succeed
		m = reduceInterview(m, {
			type: "remove_attachment",
			questionId: "q1",
			attachmentId: "q1-1",
			clientId: "tab-1",
		});
		assert.equal(computeTotalAttachmentBytes(m.drafts), 22 * 1024 * 1024);

		m = reduceInterview(m, {
			type: "add_attachment",
			questionId: "q4",
			attachment: makeAtt("q4-1", tinyB64, 64),
			clientId: "tab-2",
		});
		assert.equal(m.drafts.q4?.attachments.length, 1);
		assert.equal(m.questionRevisions?.q4?.clientId, "tab-2");

		// No-op external patch must NOT overwrite questionRevisions
		const q4RevBefore = m.questionRevisions?.q4;
		m = reduceInterview(m, {
			type: "apply_external_draft",
			drafts: { q4: { textValue: "" } },
			clientId: "tab-3",
		});
		assert.deepEqual(m.questionRevisions?.q4, q4RevBefore);
	});
});
