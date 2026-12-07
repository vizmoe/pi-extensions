import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import {
	buildGlimpseHtml,
	parseGlimpseGuestMessage,
	safeJsonForScript,
} from "../extensions/interview/glimpse-html.ts";
import { MAX_TEXT_LENGTH, normalizeInterviewRequest } from "../extensions/interview/schema.ts";
import { createInitialModel } from "../extensions/interview/state.ts";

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
		assert.deepEqual(parsed.drafts.tags?.multiSelected, ["a"]);
		assert.equal(parsed.drafts.tags?.customText, "extra note");
		assert.equal(parsed.drafts.free?.textValue?.length, MAX_TEXT_LENGTH);
		assert.equal("unknown_q" in parsed.drafts, false);

		// Explicit close_window, decline, cancel
		assert.deepEqual(parseGlimpseGuestMessage({ v: 1, type: "close_window" }, req), { v: 1, type: "close_window" });
		assert.deepEqual(parseGlimpseGuestMessage({ v: 1, type: "decline", reason: "  Not needed  " }, req), {
			v: 1,
			type: "decline",
			reason: "Not needed",
		});
	});
});
