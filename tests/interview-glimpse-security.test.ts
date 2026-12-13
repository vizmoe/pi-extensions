import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import {
	buildGlimpseHtml,
	parseGlimpseGuestMessage,
	safeJsonForScript,
	sanitizeIncomingAttachment,
	validateIncomingAttachment,
} from "../extensions/interview/glimpse-html.ts";
import {
	MAX_ATTACHMENT_BYTES,
	MAX_TEXT_LENGTH,
	MAX_TOTAL_ATTACHMENT_BYTES,
	normalizeInterviewRequest,
} from "../extensions/interview/schema.ts";
import { createInitialModel, reduceInterview } from "../extensions/interview/state.ts";

describe("Glimpse WebView CSP isolation and Host-Guest message sanitization", () => {
	it("enforces strict nonce-based CSP, zero inline event handlers, and neutralizes XSS/script breakout payloads", () => {
		const malicious = `</script><script>alert("xss")</script><img src=x onerror=alert(1)>`;
		const req = normalizeInterviewRequest({
			title: `Title ${malicious}`,
			description: `Desc ${malicious}`,
			questions: [
				{
					id: "q1",
					type: "single",
					label: `Tab ${malicious}`,
					question: `Prompt ${malicious}`,
					context: `Ctx ${malicious}`,
					options: [
						{
							label: `Opt ${malicious}`,
							value: "v1",
							description: `OptDesc ${malicious}`,
							preview: `<code>${malicious}</code>`,
						},
					],
				},
			],
		});

		const model = createInitialModel(req, { glimpseAvailable: true });
		const { html, nonce } = buildGlimpseHtml(model, { appearance: "dark" });

		// 1. Strict CSP header with matching cryptographic nonce
		assert.ok(nonce.length >= 16);
		assert.ok(
			html.includes(
				`default-src &#39;none&#39;; style-src &#39;nonce-${nonce}&#39;; script-src &#39;nonce-${nonce}&#39;; img-src data:; object-src &#39;none&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;; frame-src about:`,
			),
			"CSP meta tag must lock down default-src, script-src/style-src nonce, object-src, base-uri, form-action, and frame-src",
		);
		assert.ok(html.includes(`<style nonce="${nonce}">`));
		assert.ok(html.includes(`<script nonce="${nonce}">`));

		// 2. Zero inline event handlers on any HTML tag outside the nonced script block
		const htmlWithoutScript = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
		assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(htmlWithoutScript), false);
		assert.equal(htmlWithoutScript.includes("<img"), false);
		assert.equal(htmlWithoutScript.includes("<script"), false);

		// 3. Raw untrusted breakout payload must never appear verbatim in the generated HTML
		assert.equal(html.includes(`</script><script>alert("xss")</script>`), false);
		assert.equal(html.includes(`<img src=x onerror=alert(1)>`), false);
		// Exactly one closing </script> tag in the entire document (our own nonced script)
		assert.equal(html.match(/<\/script>/gi)?.length, 1);

		// 4. Embedded guest script parses cleanly as valid JS and footer omits redundant Back/Save buttons
		const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
		assert.ok(scriptMatch?.[1]);
		new vm.Script(scriptMatch[1], { filename: "glimpse-guest.js" });
		assert.equal(htmlWithoutScript.includes('data-action="close_window"'), false);
		assert.equal(htmlWithoutScript.includes('data-action="save_snapshot"'), false);

		// 5. safeJsonForScript escapes angle brackets and Unicode line separators
		const safe = safeJsonForScript({ s: "</script>&\u2028\u2029" });
		assert.equal(safe.includes("</script>"), false);
		assert.ok(safe.includes("\\u003c/script\\u003e"));
		assert.ok(safe.includes("\\u2028"));
		assert.ok(safe.includes("\\u2029"));
	});

	it("validates and clamps untrusted guest messages, stripping forged options and disallowed custom fields", () => {
		const req = normalizeInterviewRequest({
			title: "Security Check",
			allowGlobalNote: false,
			questions: [
				{
					id: "choice",
					type: "single",
					question: "Strict choice",
					options: [
						{ label: "Safe", value: "safe" },
						{ label: "Strict", value: "strict" },
					],
					allowCustom: false,
				},
				{
					id: "tags",
					type: "multi",
					question: "Max 1 tag",
					options: [
						{ label: "A", value: "a" },
						{ label: "B", value: "b" },
					],
					maxSelections: 1,
				},
				{
					id: "pick_custom",
					type: "single",
					question: "Single with custom",
					options: [
						{ label: "One", value: "one" },
						{ label: "Two", value: "two" },
					],
					allowCustom: true,
				},
				{
					id: "free",
					type: "text",
					question: "Details",
				},
			],
		});

		// Unknown protocol version or type is rejected
		assert.equal(parseGlimpseGuestMessage({ v: 2, type: "submit" }, req), undefined);
		assert.equal(parseGlimpseGuestMessage({ v: 1, type: "eval_shell" }, req), undefined);
		assert.equal(parseGlimpseGuestMessage("not-an-object", req), undefined);

		// Forged option values, disallowed custom text, extra multi selections, globalNote when disabled, oversized strings
		const huge = "x".repeat(MAX_TEXT_LENGTH + 500);
		const parsed = parseGlimpseGuestMessage(
			{
				v: 1,
				type: "submit",
				globalNote: "should be stripped",
				drafts: {
					choice: {
						singleSelected: "forged_admin_option",
						customText: "bypass custom",
						customEnabled: true,
					},
					tags: {
						multiSelected: ["forged", "a", "b", "a"],
						customText: "extra note",
					},
					pick_custom: {
						singleSelected: "one",
						customText: "stale other",
					},
					free: {
						textValue: huge,
					},
					unknown_q: {
						textValue: "ignored",
					},
				},
			},
			req,
		);

		assert.ok(parsed && parsed.type === "submit");
		assert.equal(parsed.globalNote, undefined);
		assert.equal(parsed.drafts.choice?.singleSelected, undefined);
		assert.equal(parsed.drafts.choice?.customText, undefined);
		// Valid deduplicated values are preserved (not silently truncated) so submit validation rejects over-limit payloads
		assert.deepEqual(parsed.drafts.tags?.multiSelected, ["a", "b"]);
		assert.equal(parsed.drafts.tags?.customText, "extra note");
		// Single-select fixed option strips stale customText when customEnabled !== true
		assert.equal(parsed.drafts.pick_custom?.singleSelected, "one");
		assert.equal(parsed.drafts.pick_custom?.customEnabled, false);
		assert.equal(parsed.drafts.pick_custom?.customText, undefined);
		assert.equal(parsed.drafts.free?.textValue?.length, MAX_TEXT_LENGTH);
		assert.equal("unknown_q" in parsed.drafts, false);

		// Applying over-limit multi payload and submitting MUST fail validation instead of silently accepting ["a"]
		let m = createInitialModel(req);
		m = reduceInterview(m, {
			type: "apply_external_draft",
			drafts: {
				choice: { singleSelected: "safe" },
				tags: parsed.drafts.tags!,
				pick_custom: parsed.drafts.pick_custom!,
				free: { textValue: "ok" },
			},
		});
		m = reduceInterview(m, { type: "submit", surface: "glimpse" });
		assert.equal(m.settled, undefined);
		assert.match(m.validationErrors.tags ?? "", /Select at most 1/i);

		// Explicit close_window, decline, cancel
		assert.deepEqual(parseGlimpseGuestMessage({ v: 1, type: "close_window" }, req), { v: 1, type: "close_window" });
		assert.deepEqual(parseGlimpseGuestMessage({ v: 1, type: "decline", reason: "  Not needed  " }, req), {
			v: 1,
			type: "decline",
			reason: "Not needed",
		});
	});

	it("routes Cmd+W and Cmd+Q to close_window in Glimpse transport but leaves them native in Web transport", () => {
		const req = normalizeInterviewRequest({
			title: "Shortcut Check",
			questions: [{ id: "q1", type: "confirm", question: "Continue?" }],
		});
		const model = createInitialModel(req, { glimpseAvailable: true, webAvailable: true });

		const runGuestWithKey = (
			transport: "glimpse" | "web",
			evInit: {
				key: string;
				code?: string;
				metaKey?: boolean;
				ctrlKey?: boolean;
				altKey?: boolean;
				shiftKey?: boolean;
			},
		) => {
			const { html } = buildGlimpseHtml(model, { transport, webToken: "tok" });
			const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
			assert.ok(scriptMatch?.[1]);

			const sent: unknown[] = [];
			const listeners = new Map<string, Array<(ev: unknown) => void>>();
			const makeNode = () => ({
				className: "",
				textContent: "",
				hidden: false,
				dataset: {},
				style: {},
				classList: { toggle() {}, add() {}, remove() {} },
				setAttribute() {},
				appendChild() {},
				focus() {},
				querySelector() {
					return null;
				},
			});
			const nodes = new Map<string, ReturnType<typeof makeNode>>([
				["hdr-title", makeNode()],
				["hdr-desc", makeNode()],
				["questions-root", makeNode()],
				["app", makeNode()],
			]);

			const sandbox = {
				window: {
					glimpse: {
						send(msg: unknown) {
							sent.push(msg);
						},
					},
				},
				document: {
					activeElement: null,
					getElementById(id: string) {
						return nodes.get(id) ?? null;
					},
					createElement() {
						return makeNode();
					},
					createElementNS() {
						return makeNode();
					},
					createTextNode() {
						return makeNode();
					},
					addEventListener(type: string, fn: (ev: unknown) => void) {
						const list = listeners.get(type) ?? [];
						list.push(fn);
						listeners.set(type, list);
					},
				},
				fetch: () => Promise.resolve({ ok: true }),
				encodeURIComponent,
			};
			vm.runInNewContext(scriptMatch[1], sandbox, { filename: `guest-${transport}.js` });

			let prevented = false;
			const keydownHandlers = listeners.get("keydown") ?? [];
			for (const h of keydownHandlers) {
				h({
					key: evInit.key,
					code: evInit.code ?? "",
					metaKey: Boolean(evInit.metaKey),
					ctrlKey: Boolean(evInit.ctrlKey),
					altKey: Boolean(evInit.altKey),
					shiftKey: Boolean(evInit.shiftKey),
					preventDefault() {
						prevented = true;
					},
				});
			}
			return { sent, prevented };
		};

		const wGlimpse = runGuestWithKey("glimpse", { key: "w", code: "KeyW", metaKey: true });
		assert.equal(wGlimpse.prevented, true);
		assert.ok(wGlimpse.sent.some((m) => (m as { type?: string }).type === "close_window"));

		const qGlimpseIme = runGuestWithKey("glimpse", { key: "Process", code: "KeyQ", metaKey: true });
		assert.equal(qGlimpseIme.prevented, true);
		assert.ok(qGlimpseIme.sent.some((m) => (m as { type?: string }).type === "close_window"));

		const wWeb = runGuestWithKey("web", { key: "w", code: "KeyW", metaKey: true });
		assert.equal(wWeb.prevented, false);
		assert.equal(
			wWeb.sent.some((m) => (m as { type?: string }).type === "close_window"),
			false,
		);
	});

	it("enforces maxSelections, single-select custom clearing, per-question delta sync, FIFO web POST queue, attachment elision, and error banners in guest script", async () => {
		const req = normalizeInterviewRequest({
			title: "Guest Behavior",
			questions: [
				{
					id: "q_single",
					type: "single",
					label: "Single",
					question: "Pick one?",
					options: [
						{ label: "Alpha", value: "a" },
						{ label: "Beta", value: "b" },
					],
					allowCustom: true,
				},
				{
					id: "q_multi",
					type: "multi",
					label: "Multi",
					question: "Pick at most 1?",
					options: [
						{ label: "X", value: "x" },
						{ label: "Y", value: "y" },
					],
					maxSelections: 1,
					allowCustom: true,
				},
			],
		});

		const model = createInitialModel(req, { webAvailable: true });
		const { html } = buildGlimpseHtml(model, { transport: "web", webToken: "secret-tok" });
		const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
		assert.ok(scriptMatch?.[1]);

		const listeners = new Map<string, Array<(ev: unknown) => void>>();
		const esListeners = new Map<string, Array<(ev: unknown) => void>>();
		let eventSourceUrl = "";
		let eventSourceClosed = false;

		interface FakeNode {
			tag: string;
			className: string;
			textContent: string;
			value: string;
			hidden: boolean;
			dataset: Record<string, string>;
			style: Record<string, string>;
			children: FakeNode[];
			classList: { toggle(): void; add(): void; remove(): void };
			setAttribute(): void;
			appendChild(child: FakeNode): FakeNode;
			focus(): void;
			querySelector(): FakeNode | null;
			closest?(sel: string): FakeNode | null;
		}
		const makeNode = (tag = "div"): FakeNode => {
			const node: FakeNode = {
				tag,
				className: "",
				textContent: "",
				value: "",
				hidden: false,
				dataset: {},
				style: {},
				children: [],
				classList: { toggle() {}, add() {}, remove() {} },
				setAttribute() {},
				appendChild(child: FakeNode) {
					node.children.push(child);
					return child;
				},
				focus() {},
				querySelector() {
					return null;
				},
				closest(sel: string) {
					if (sel === "[data-action]" && node.dataset.action) return node;
					return null;
				},
			};
			return node;
		};

		const syncErrorBanner = makeNode("div");
		syncErrorBanner.hidden = true;
		const settledBanner = makeNode("div");
		settledBanner.hidden = true;
		const nodes = new Map<string, FakeNode>([
			["hdr-title", makeNode("h1")],
			["hdr-desc", makeNode("p")],
			["questions-root", makeNode("main")],
			["sync-error-banner", syncErrorBanner],
			["settled-banner", settledBanner],
			["app", makeNode("div")],
		]);

		const fetchCalls: Array<{
			url: string;
			headers: Record<string, string>;
			body: Record<string, unknown>;
			resolve: (res: unknown) => void;
			reject: (err: Error) => void;
		}> = [];

		class FakeEventSource {
			constructor(url: string) {
				eventSourceUrl = url;
			}
			addEventListener(type: string, fn: (ev: unknown) => void) {
				const list = esListeners.get(type) ?? [];
				list.push(fn);
				esListeners.set(type, list);
			}
			close() {
				eventSourceClosed = true;
			}
		}

		const sandbox = {
			window: {} as Record<string, unknown>,
			document: {
				activeElement: null,
				getElementById(id: string) {
					return nodes.get(id) ?? null;
				},
				createElement(tag: string) {
					return makeNode(tag);
				},
				createElementNS(_ns: string, tag: string) {
					return makeNode(tag);
				},
				createTextNode(text: string) {
					const n = makeNode("#text");
					n.textContent = text;
					return n;
				},
				addEventListener(type: string, fn: (ev: unknown) => void) {
					const list = listeners.get(type) ?? [];
					list.push(fn);
					listeners.set(type, list);
				},
			},
			EventSource: FakeEventSource,
			fetch(url: string, opts: { headers: Record<string, string>; body: string }) {
				return new Promise((resolve, reject) => {
					fetchCalls.push({
						url,
						headers: opts.headers,
						body: JSON.parse(opts.body) as Record<string, unknown>,
						resolve,
						reject,
					});
				});
			},
			encodeURIComponent,
		};

		vm.runInNewContext(scriptMatch[1], sandbox, { filename: "guest-web-behavior.js" });

		// 1. EventSource includes token and ephemeral clientId; initial ready POST includes matching X-Interview-Client-Id
		const esParsed = new URL(eventSourceUrl, "http://127.0.0.1");
		const clientId = esParsed.searchParams.get("clientId");
		assert.ok(clientId && clientId.length >= 6);
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 1);
		assert.equal(fetchCalls[0]!.body.type, "ready");
		assert.equal(fetchCalls[0]!.headers["X-Interview-Client-Id"], clientId);
		fetchCalls[0]!.resolve({ ok: true });
		await new Promise((r) => setImmediate(r));

		const clickHandlers = listeners.get("click") ?? [];
		const inputHandlers = listeners.get("input") ?? [];

		// 2. Typing custom text in q_single then clicking fixed option "a" clears customText & sends ONLY q_single delta (no attachments/q_multi)
		const customTarget = makeNode("input");
		customTarget.dataset = { field: "custom", qid: "q_single" };
		customTarget.value = "My custom choice";
		for (const h of inputHandlers) h({ target: customTarget });
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 2);
		const customSyncDrafts = fetchCalls[1]!.body.drafts as Record<string, Record<string, unknown>>;
		assert.deepEqual(Object.keys(customSyncDrafts), ["q_single"]);
		assert.equal(customSyncDrafts.q_single?.customText, "My custom choice");
		assert.equal("attachments" in (customSyncDrafts.q_single ?? {}), false);
		fetchCalls[1]!.resolve({ ok: true });
		await new Promise((r) => setImmediate(r));

		const pickBtn = makeNode("button");
		pickBtn.dataset = { action: "pick_single", qid: "q_single", val: "a" };
		for (const h of clickHandlers) h({ target: pickBtn });
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 3);
		const pickDrafts = fetchCalls[2]!.body.drafts as Record<string, Record<string, unknown>>;
		assert.deepEqual(Object.keys(pickDrafts), ["q_single"]);
		assert.equal(pickDrafts.q_single?.singleSelected, "a");
		assert.equal(pickDrafts.q_single?.customEnabled, false);
		assert.equal(pickDrafts.q_single?.customText, "");
		fetchCalls[2]!.resolve({ ok: true });
		await new Promise((r) => setImmediate(r));

		// 3. toggle_multi allows first option "x", blocks second option "y" because maxSelections=1
		const toggleX = makeNode("button");
		toggleX.dataset = { action: "toggle_multi", qid: "q_multi", val: "x" };
		for (const h of clickHandlers) h({ target: toggleX });
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 4);
		assert.deepEqual((fetchCalls[3]!.body.drafts as Record<string, Record<string, unknown>>).q_multi?.multiSelected, [
			"x",
		]);
		// Test FIFO serialization + non-2xx error banner!
		const toggleY = makeNode("button");
		toggleY.dataset = { action: "toggle_multi", qid: "q_multi", val: "y" };
		for (const h of clickHandlers) h({ target: toggleY });
		await new Promise((r) => setImmediate(r));
		// Blocked by maxSelections=1 -> NO 5th fetch call emitted!
		assert.equal(fetchCalls.length, 4);

		// Simulate 413 error on fetchCalls[3] -> shows #sync-error-banner
		fetchCalls[3]!.resolve({
			ok: false,
			status: 413,
			json: async () => ({ ok: false, error: "Payload too large" }),
		});
		await new Promise((r) => setTimeout(r, 5));
		assert.equal(syncErrorBanner.hidden, false);
		assert.match(syncErrorBanner.textContent, /Payload too large/);

		// 4. Incoming SSE state records attachments as synced, so submit omits already-synced attachments;
		//    FIFO queue waits for prior POST before dispatching submit, and 200 OK clears #sync-error-banner!
		const applyState = sandbox.window.__piInterviewApplyState as (p: unknown) => void;
		applyState({
			version: 1,
			request: req,
			activeTab: 0,
			drafts: {
				q_single: {
					singleSelected: "a",
					multiSelected: [],
					textValue: "",
					confirmed: null,
					customEnabled: false,
					customText: "",
					note: "",
					attachments: [{ id: "att-1", name: "a.png", mimeType: "image/png", dataBase64: "AAAA", bytes: 3 }],
				},
				q_multi: {
					singleSelected: null,
					multiSelected: ["x"],
					textValue: "",
					confirmed: null,
					customEnabled: false,
					customText: "",
					note: "",
					attachments: [],
				},
			},
			globalNote: "",
			validationErrors: {},
			revision: 3,
		});

		const submitBtn = makeNode("button");
		submitBtn.dataset = { action: "submit" };
		for (const h of clickHandlers) h({ target: submitBtn });
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 5);
		assert.equal(fetchCalls[4]!.body.type, "submit");
		const submitDrafts = fetchCalls[4]!.body.drafts as Record<string, Record<string, unknown>>;
		assert.equal("attachments" in (submitDrafts.q_single ?? {}), false, "Already-synced attachment must be elided");
		fetchCalls[4]!.resolve({ ok: true });
		await new Promise((r) => setTimeout(r, 5));
		assert.equal(syncErrorBanner.hidden, true, "200 OK must clear sync error banner");

		// 5. Network failure shows banner, then settled SSE event clears it and ignores post-settled rejections
		const cancelBtn = makeNode("button");
		cancelBtn.dataset = { action: "cancel" };
		for (const h of clickHandlers) h({ target: cancelBtn });
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 6);
		fetchCalls[5]!.reject(new Error("connection dropped"));
		await new Promise((r) => setTimeout(r, 5));
		assert.equal(syncErrorBanner.hidden, false);
		assert.match(syncErrorBanner.textContent, /connection dropped/);

		for (const h of esListeners.get("settled") ?? []) h({ data: "accept" });
		assert.equal(eventSourceClosed, true);
		assert.equal(syncErrorBanner.hidden, true);
		assert.equal(settledBanner.hidden, false);

		// 6. Debounced rapid input coalesces into a single POST and flushes immediately on cancel/submit
		const debouncedSent: Array<Record<string, unknown>> = [];
		const debouncedListeners = new Map<string, Array<(ev: unknown) => void>>();
		const timers = new Map<number, () => void>();
		let nextTimerId = 1;
		const debouncedSandbox = {
			window: {
				glimpse: {
					send(msg: Record<string, unknown>) {
						debouncedSent.push(msg);
					},
				},
			},
			document: {
				activeElement: null,
				getElementById(id: string) {
					return nodes.get(id) ?? null;
				},
				createElement(tag: string) {
					return makeNode(tag);
				},
				createElementNS(_ns: string, tag: string) {
					return makeNode(tag);
				},
				createTextNode(text: string) {
					const n = makeNode("#text");
					n.textContent = text;
					return n;
				},
				addEventListener(type: string, fn: (ev: unknown) => void) {
					const list = debouncedListeners.get(type) ?? [];
					list.push(fn);
					debouncedListeners.set(type, list);
				},
			},
			setTimeout(fn: () => void) {
				const id = nextTimerId++;
				timers.set(id, fn);
				return id;
			},
			clearTimeout(id: number) {
				timers.delete(id);
			},
			encodeURIComponent,
		};
		const { html: glimpseHtml } = buildGlimpseHtml(model, { transport: "glimpse" });
		const glimpseScript = glimpseHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1]!;
		vm.runInNewContext(glimpseScript, debouncedSandbox, { filename: "guest-debounce.js" });
		assert.equal(debouncedSent.length, 1); // ready

		const dInputHandlers = debouncedListeners.get("input") ?? [];
		const dClickHandlers = debouncedListeners.get("click") ?? [];
		const noteTarget = makeNode("input");
		noteTarget.dataset = { field: "note", qid: "q_single" };
		for (const text of ["a", "ab", "abc"]) {
			noteTarget.value = text;
			for (const h of dInputHandlers) h({ target: noteTarget });
		}
		assert.equal(debouncedSent.length, 1, "Rapid input must be debounced");
		assert.equal(timers.size, 1, "Only one debounced timer should remain active");

		// Clicking cancel flushes the pending debounced note immediately before sending cancel
		const dCancel = makeNode("button");
		dCancel.dataset = { action: "cancel" };
		for (const h of dClickHandlers) h({ target: dCancel });
		assert.equal(timers.size, 0);
		assert.equal(debouncedSent.length, 3);
		assert.equal(debouncedSent[1]!.type, "sync");
		assert.equal((debouncedSent[1]!.drafts as Record<string, Record<string, unknown>>).q_single?.note, "abc");
		assert.equal(debouncedSent[2]!.type, "cancel");
	});

	it("handles Web POST/DELETE /api/attachments ID-ref flow, transient 503 retry with backoff, 409 conflict adoption, and budget guard in guest VM", async () => {
		const req = normalizeInterviewRequest({
			title: "Web Protocol Guest VM",
			questions: [
				{
					id: "q_single",
					type: "single",
					label: "Single",
					question: "Pick one?",
					options: [
						{ label: "Alpha", value: "a" },
						{ label: "Beta", value: "b" },
					],
				},
				{
					id: "q_text",
					type: "text",
					label: "Notes",
					question: "Extra details?",
				},
			],
		});

		// Unit checks on sanitizeIncomingAttachment / validateIncomingAttachment / parseGlimpseGuestMessage baseRevision & attachmentIds
		const tinyB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
		const generatedAtt = sanitizeIncomingAttachment({ name: "shot.png", mimeType: "image/png", data: tinyB64 });
		assert.ok(generatedAtt?.id.startsWith("att-") && generatedAtt.bytes === 68);
		const over2MiB = validateIncomingAttachment({
			name: "huge.png",
			mimeType: "image/png",
			data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 64, 0x11).toString("base64"),
		});
		assert.equal(over2MiB.ok, false);
		if (!over2MiB.ok) assert.equal(over2MiB.status, 413);

		const parsedBaseRev = parseGlimpseGuestMessage(
			{
				v: 1,
				type: "sync",
				baseRevision: 4,
				drafts: {
					q_single: { singleSelected: "a", attachmentIds: ["id-1", "id-1", "id-2", "", 123] },
				},
			},
			req,
		);
		assert.ok(parsedBaseRev && parsedBaseRev.type === "sync");
		assert.equal(parsedBaseRev.baseRevision, 4);
		assert.deepEqual(parsedBaseRev.drafts.q_single?.attachmentIds, ["id-1", "id-2"]);

		const invalidBaseRev = parseGlimpseGuestMessage({ v: 1, type: "sync", baseRevision: -3, drafts: {} }, req);
		assert.ok(invalidBaseRev && invalidBaseRev.type === "sync");
		assert.equal(invalidBaseRev.baseRevision, undefined);

		const model = createInitialModel(req, { webAvailable: true });
		const { html } = buildGlimpseHtml(model, { transport: "web", webToken: "tok-vm" });
		const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
		assert.ok(scriptMatch?.[1]);

		const listeners = new Map<string, Array<(ev: unknown) => void>>();
		interface VmNode {
			tag: string;
			className: string;
			textContent: string;
			value: string;
			hidden: boolean;
			dataset: Record<string, string>;
			style: Record<string, string>;
			children: VmNode[];
			classList: { toggle(): void; add(): void; remove(): void };
			setAttribute(): void;
			appendChild(child: VmNode): VmNode;
			focus(): void;
			querySelector(): VmNode | null;
			closest?(sel: string): VmNode | null;
		}
		const makeNode = (tag = "div"): VmNode => {
			const node: VmNode = {
				tag,
				className: "",
				textContent: "",
				value: "",
				hidden: false,
				dataset: {},
				style: {},
				children: [],
				classList: { toggle() {}, add() {}, remove() {} },
				setAttribute() {},
				appendChild(child: VmNode) {
					node.children.push(child);
					return child;
				},
				focus() {},
				querySelector() {
					return null;
				},
				closest(sel: string) {
					if (sel === "[data-action]" && node.dataset.action) return node;
					return null;
				},
			};
			return node;
		};

		const syncErrorBanner = makeNode("div");
		syncErrorBanner.hidden = true;
		const settledBanner = makeNode("div");
		settledBanner.hidden = true;
		const nodes = new Map<string, VmNode>([
			["hdr-title", makeNode("h1")],
			["hdr-desc", makeNode("p")],
			["questions-root", makeNode("main")],
			["sync-error-banner", syncErrorBanner],
			["settled-banner", settledBanner],
			["app", makeNode("div")],
		]);

		const fetchCalls: Array<{
			url: string;
			method: string;
			headers: Record<string, string>;
			body?: Record<string, unknown>;
			resolve: (res: unknown) => void;
			reject: (err: Error) => void;
		}> = [];
		const scheduledTimers: Array<{ id: number; ms: number; fn: () => void }> = [];
		let nextTimerId = 1;

		class FakeFileReader {
			result: string | null = null;
			onload: (() => void) | null = null;
			readAsDataURL(file: { _b64: string; type: string }) {
				this.result = `data:${file.type};base64,${file._b64}`;
				this.onload?.();
			}
		}

		class FakeEventSource {
			addEventListener() {}
			close() {}
		}

		const sandbox = {
			window: {} as Record<string, unknown>,
			document: {
				activeElement: null,
				getElementById(id: string) {
					return nodes.get(id) ?? null;
				},
				createElement(tag: string) {
					return makeNode(tag);
				},
				createElementNS(_ns: string, tag: string) {
					return makeNode(tag);
				},
				createTextNode(text: string) {
					const n = makeNode("#text");
					n.textContent = text;
					return n;
				},
				addEventListener(type: string, fn: (ev: unknown) => void) {
					const list = listeners.get(type) ?? [];
					list.push(fn);
					listeners.set(type, list);
				},
			},
			FileReader: FakeFileReader,
			EventSource: FakeEventSource,
			setTimeout(fn: () => void, ms: number) {
				const id = nextTimerId++;
				scheduledTimers.push({ id, ms, fn });
				return id;
			},
			clearTimeout(id: number) {
				const idx = scheduledTimers.findIndex((t) => t.id === id);
				if (idx >= 0) scheduledTimers.splice(idx, 1);
			},
			fetch(url: string, opts: { method?: string; headers: Record<string, string>; body?: string }) {
				return new Promise((resolve, reject) => {
					fetchCalls.push({
						url,
						method: opts.method ?? "GET",
						headers: opts.headers,
						body: opts.body ? (JSON.parse(opts.body) as Record<string, unknown>) : undefined,
						resolve,
						reject,
					});
				});
			},
			encodeURIComponent,
		};

		vm.runInNewContext(scriptMatch[1], sandbox, { filename: "guest-web-issue27.js" });
		const flushMicrotasks = async () => {
			for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
		};

		await flushMicrotasks();
		// Drain initial ready POST
		assert.equal(fetchCalls.length, 1);
		assert.equal(fetchCalls[0]!.body?.type, "ready");
		fetchCalls[0]!.resolve({ ok: true, status: 200, json: async () => ({ ok: true, revision: 0 }) });
		await flushMicrotasks();

		const clickHandlers = listeners.get("click") ?? [];
		const changeHandlers = listeners.get("change") ?? [];

		// 1. Attach image -> POST /api/attachments (NOT inline POST /api/message!)
		const fileInputTarget = {
			type: "file",
			dataset: { fileFor: "q_single" },
			files: [{ name: "shot1.png", type: "image/png", size: 68, _b64: tinyB64 }],
			value: "C:\\fakepath\\shot1.png",
		};
		for (const h of changeHandlers) h({ target: fileInputTarget });
		await flushMicrotasks();

		assert.equal(fetchCalls.length, 2);
		assert.equal(fetchCalls[1]!.method, "POST");
		assert.ok(fetchCalls[1]!.url.startsWith("/api/attachments?"));
		const uploadBody = fetchCalls[1]!.body as {
			questionId: string;
			attachment: { id: string; name: string; mimeType: string; data: string };
		};
		assert.equal(uploadBody.questionId, "q_single");
		assert.equal(uploadBody.attachment.name, "shot1.png");
		assert.equal(uploadBody.attachment.data, tinyB64);
		const uploadedId1 = uploadBody.attachment.id;

		fetchCalls[1]!.resolve({
			ok: true,
			status: 200,
			json: async () => ({
				ok: true,
				id: uploadedId1,
				bytes: 68,
				totalBytes: 68,
				maxTotalBytes: MAX_TOTAL_ATTACHMENT_BYTES,
				revision: 1,
			}),
		});
		await flushMicrotasks();

		// 2. Selecting option sends sync with baseRevision=1 and attachmentIds=[uploadedId1] (zero base64!)
		//    Also test transient 503 -> 503 -> 200 automatic retry with 250ms & 600ms backoff!
		const pickA = makeNode("button");
		pickA.dataset = { action: "pick_single", qid: "q_single", val: "a" };
		for (const h of clickHandlers) h({ target: pickA });
		await flushMicrotasks();

		assert.equal(fetchCalls.length, 3);
		assert.equal(fetchCalls[2]!.url.startsWith("/api/message?"), true);
		assert.equal(fetchCalls[2]!.body?.type, "sync");
		assert.equal(fetchCalls[2]!.body?.baseRevision, 1);
		const syncDraft = (fetchCalls[2]!.body!.drafts as Record<string, Record<string, unknown>>).q_single!;
		assert.deepEqual(syncDraft.attachmentIds, [uploadedId1]);
		assert.equal("attachments" in syncDraft, false);

		// First attempt returns 503 -> banner shows retrying (1/2) and schedules 250ms backoff
		fetchCalls[2]!.resolve({ ok: false, status: 503, json: async () => ({ ok: false, error: "Backend busy" }) });
		await flushMicrotasks();
		assert.equal(syncErrorBanner.hidden, false);
		assert.match(syncErrorBanner.textContent, /Sync failed, retrying \(1\/2\)\.\.\./);
		assert.equal(scheduledTimers.length, 1);
		assert.equal(scheduledTimers[0]!.ms, 250);

		// Fire retry 1 -> returns 503 again -> banner shows retrying (2/2) and schedules 600ms backoff
		scheduledTimers.shift()!.fn();
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 4);
		fetchCalls[3]!.resolve({ ok: false, status: 503, json: async () => ({ ok: false, error: "Still busy" }) });
		await flushMicrotasks();
		assert.match(syncErrorBanner.textContent, /Sync failed, retrying \(2\/2\)\.\.\./);
		assert.equal(scheduledTimers.length, 1);
		assert.equal(scheduledTimers[0]!.ms, 600);

		// Fire retry 2 -> returns 200 OK -> banner clears and lastHostRevision updates to 2
		scheduledTimers.shift()!.fn();
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 5);
		fetchCalls[4]!.resolve({ ok: true, status: 200, json: async () => ({ ok: true, revision: 2 }) });
		await flushMicrotasks();
		assert.equal(syncErrorBanner.hidden, true);

		// 3. Remove attachment -> calls DELETE /api/attachments/:id
		const delBtn = makeNode("button");
		delBtn.dataset = { action: "remove_att", qid: "q_single", attid: uploadedId1 };
		for (const h of clickHandlers) h({ target: delBtn });
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 6);
		assert.equal(fetchCalls[5]!.method, "DELETE");
		assert.ok(fetchCalls[5]!.url.startsWith(`/api/attachments/${encodeURIComponent(uploadedId1)}?`));
		fetchCalls[5]!.resolve({
			ok: true,
			status: 200,
			json: async () => ({ ok: true, id: uploadedId1, totalBytes: 0, revision: 3 }),
		});
		await flushMicrotasks();

		// 4. 409 Conflict from POST /api/message -> no retry, adopts server state & revision, shows conflict banner!
		const pickB = makeNode("button");
		pickB.dataset = { action: "pick_single", qid: "q_single", val: "b" };
		for (const h of clickHandlers) h({ target: pickB });
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 7);
		assert.equal(fetchCalls[6]!.body?.baseRevision, 3);

		fetchCalls[6]!.resolve({
			ok: false,
			status: 409,
			json: async () => ({
				ok: false,
				error: "Concurrent edit conflict from another tab; synced latest state.",
				conflict: true,
				conflictQuestionIds: ["q_single"],
				state: {
					version: 1,
					request: req,
					activeTab: 0,
					drafts: {
						q_single: {
							singleSelected: "a",
							multiSelected: [],
							textValue: "",
							confirmed: null,
							customEnabled: false,
							customText: "",
							note: "peer edit",
							attachments: [],
						},
						q_text: {
							singleSelected: null,
							multiSelected: [],
							textValue: "",
							confirmed: null,
							customEnabled: false,
							customText: "",
							note: "",
							attachments: [],
						},
					},
					globalNote: "",
					validationErrors: {},
					revision: 9,
					maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
					maxAttachmentsPerQuestion: 4,
					maxTotalAttachmentBytes: MAX_TOTAL_ATTACHMENT_BYTES,
				},
			}),
		});
		await flushMicrotasks();
		assert.equal(scheduledTimers.length, 0, "409 Conflict must never trigger retry backoff");
		assert.equal(syncErrorBanner.hidden, false);
		assert.match(syncErrorBanner.textContent, /Conflict on Single \(q_single\)/);

		// Next edit sends adopted baseRevision=9!
		for (const h of clickHandlers) h({ target: pickB });
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 8);
		assert.equal(fetchCalls[7]!.body?.baseRevision, 9);
		fetchCalls[7]!.resolve({ ok: true, status: 200, json: async () => ({ ok: true, revision: 10 }) });
		await flushMicrotasks();
		assert.equal(syncErrorBanner.hidden, true);

		// 5. Exhausted upload retry keeps local attachment for inline base64 fallback on submit
		const fileInputFallback = {
			type: "file",
			dataset: { fileFor: "q_text" },
			files: [{ name: "fallback.png", type: "image/png", size: 68, _b64: tinyB64 }],
			value: "fallback.png",
		};
		for (const h of changeHandlers) h({ target: fileInputFallback });
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 9);
		// Fail all 3 attempts (initial + 2 retries) with 502
		fetchCalls[8]!.resolve({ ok: false, status: 502, json: async () => ({ ok: false, error: "Bad gateway" }) });
		await flushMicrotasks();
		scheduledTimers.shift()!.fn();
		await flushMicrotasks();
		fetchCalls[9]!.resolve({ ok: false, status: 502, json: async () => ({ ok: false, error: "Bad gateway" }) });
		await flushMicrotasks();
		scheduledTimers.shift()!.fn();
		await flushMicrotasks();
		fetchCalls[10]!.resolve({ ok: false, status: 502, json: async () => ({ ok: false, error: "Bad gateway" }) });
		await flushMicrotasks();
		assert.match(syncErrorBanner.textContent, /Sync failed after 2 retries/);

		// Submit sends fallback inline base64 for q_text because upload didn't succeed
		const submitBtn = makeNode("button");
		submitBtn.dataset = { action: "submit" };
		for (const h of clickHandlers) h({ target: submitBtn });
		await flushMicrotasks();
		assert.equal(fetchCalls.length, 12);
		assert.equal(fetchCalls[11]!.body?.type, "submit");
		const qTextSubmit = (fetchCalls[11]!.body!.drafts as Record<string, Record<string, unknown>>).q_text!;
		assert.ok(Array.isArray(qTextSubmit.attachments) && qTextSubmit.attachments.length === 1);
		fetchCalls[11]!.resolve({ ok: true, status: 200, json: async () => ({ ok: true, revision: 11 }) });
		await flushMicrotasks();

		// 6. Client-side total attachment budget check blocks over-budget attach locally without sending fetch
		const applyState = sandbox.window.__piInterviewApplyState as (p: unknown) => void;
		applyState({
			version: 1,
			request: req,
			activeTab: 0,
			drafts: {
				q_single: {
					singleSelected: "a",
					multiSelected: [],
					textValue: "",
					confirmed: null,
					customEnabled: false,
					customText: "",
					note: "",
					attachments: [{ id: "existing-1", name: "a.png", mimeType: "image/png", dataBase64: tinyB64, bytes: 100 }],
				},
				q_text: {
					singleSelected: null,
					multiSelected: [],
					textValue: "",
					confirmed: null,
					customEnabled: false,
					customText: "",
					note: "",
					attachments: [],
				},
			},
			globalNote: "",
			validationErrors: {},
			revision: 12,
			maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
			maxAttachmentsPerQuestion: 4,
			maxTotalAttachmentBytes: 120,
		});
		const countBeforeBudgetBlock = fetchCalls.length;
		for (const h of changeHandlers) {
			h({
				target: {
					type: "file",
					dataset: { fileFor: "q_text" },
					files: [{ name: "over.png", type: "image/png", size: 68, _b64: tinyB64 }],
					value: "over.png",
				},
			});
		}
		await flushMicrotasks();
		assert.equal(fetchCalls.length, countBeforeBudgetBlock, "Over-budget attachment must be blocked before upload");
		assert.equal(syncErrorBanner.hidden, false);
		assert.match(syncErrorBanner.textContent, /Attachment budget exceeded/i);
	});
});
