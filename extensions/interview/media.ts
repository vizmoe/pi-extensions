import { readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { ICONS, iconGap, paintTone, renderBar } from "../shared/icons.ts";
import {
	type AllowedImageMime,
	type InterviewMediaBlock,
	type InterviewRequest,
	MAX_LOCAL_IMAGE_BYTES,
} from "./schema.ts";

interface LovelyMermaidLike {
	render(source: string): { plain?: string[] };
}

let cachedMermaidLoader: Promise<LovelyMermaidLike | undefined> | undefined;

async function loadLovelyMermaid(): Promise<LovelyMermaidLike | undefined> {
	if (!cachedMermaidLoader) {
		cachedMermaidLoader = (async () => {
			try {
				const name = "lovely-mermaid";
				const mod = (await import(name)) as Partial<LovelyMermaidLike>;
				return typeof mod?.render === "function" ? (mod as LovelyMermaidLike) : undefined;
			} catch {
				return undefined;
			}
		})();
	}
	return cachedMermaidLoader;
}

const EXT_TO_MIME: Readonly<Record<string, AllowedImageMime>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

const DATA_IMAGE_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,[A-Za-z0-9+/=]+$/;

function detectMimeByMagicBytes(buf: Buffer): AllowedImageMime | undefined {
	if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return "image/png";
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "image/jpeg";
	}
	if (buf.length >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8") {
		return "image/gif";
	}
	if (
		buf.length >= 12 &&
		buf.subarray(0, 4).toString("ascii") === "RIFF" &&
		buf.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return undefined;
}

export function resolveLocalImageToDataUri(src: string, cwd: string): { dataUri?: string; error?: string } {
	const trimmed = src.trim();
	if (DATA_IMAGE_RE.test(trimmed)) {
		if (trimmed.length > Math.ceil((MAX_LOCAL_IMAGE_BYTES * 4) / 3) + 64) {
			return { error: "Inline image exceeds 5 MiB limit." };
		}
		return { dataUri: trimmed };
	}

	if (/^https?:\/\//i.test(trimmed)) {
		return { error: "External HTTP image URLs are blocked by offline CSP; use a local file path or data: URI." };
	}

	const fullPath = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
	const extMime = EXT_TO_MIME[extname(fullPath).toLowerCase()];
	if (!extMime) {
		return { error: `Unsupported image extension for '${basename(fullPath)}' (expected png/jpg/webp/gif).` };
	}

	try {
		const st = statSync(fullPath);
		if (!st.isFile()) return { error: `Not a regular file: ${basename(fullPath)}` };
		if (st.size <= 0 || st.size > MAX_LOCAL_IMAGE_BYTES) {
			return { error: `Image size out of bounds (${Math.round(st.size / 1024)} KB, max 5 MiB).` };
		}
		const buf = readFileSync(fullPath);
		const magicMime = detectMimeByMagicBytes(buf);
		if (!magicMime) {
			return { error: `File '${basename(fullPath)}' does not have a valid image header.` };
		}
		return { dataUri: `data:${magicMime};base64,${buf.toString("base64")}` };
	} catch (err) {
		return { error: `Cannot read image '${basename(fullPath)}': ${err instanceof Error ? err.message : String(err)}` };
	}
}

/**
 * Resolve local image paths into bounded base64 data URIs and pre-render Mermaid ASCII lines
 * via Pi's bundled `lovely-mermaid` (when available), returning an immutable enriched request.
 */
export async function resolveRequestMedia(request: InterviewRequest, cwd: string): Promise<InterviewRequest> {
	const hasAnyMedia = request.questions.some((q) => q.media && q.media.length > 0);
	if (!hasAnyMedia) return request;

	const needsMermaid = request.questions.some((q) => q.media?.some((m) => m.kind === "mermaid"));
	const mermaidLib = needsMermaid ? await loadLovelyMermaid() : undefined;

	const questions = request.questions.map((q) => {
		if (!q.media || q.media.length === 0) return q;
		const resolvedMedia: InterviewMediaBlock[] = q.media.map((block) => {
			if (block.kind === "image") {
				const res = resolveLocalImageToDataUri(block.src, cwd);
				return {
					...block,
					...(res.dataUri ? { resolvedDataUri: res.dataUri } : {}),
					...(res.error ? { error: res.error } : {}),
				};
			}
			if (block.kind === "mermaid") {
				let asciiLines: string[] | undefined;
				if (mermaidLib) {
					try {
						const rendered = mermaidLib.render(block.content);
						if (Array.isArray(rendered?.plain) && rendered.plain.length > 0) {
							asciiLines = rendered.plain;
						}
					} catch {
						// Fallback gracefully to raw Mermaid source
					}
				}
				return {
					...block,
					...(asciiLines ? { asciiLines } : {}),
				};
			}
			return block;
		});
		return { ...q, media: resolvedMedia };
	});

	return { ...request, questions };
}

function truncateAscii(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(text) <= maxCols) return text;
	if (maxCols <= 3) return ".".repeat(maxCols);
	return `${sliceByColumn(text, 0, maxCols - 3, true)}...`;
}

function padPlain(text: string, cols: number): string {
	const clipped = truncateAscii(text, cols);
	const w = visibleWidth(clipped);
	return w < cols ? `${clipped}${" ".repeat(cols - w)}` : clipped;
}

function stripHtmlTagsLinear(raw: string): string {
	let out = "";
	let inTag = false;
	for (const ch of raw) {
		if (ch === "<") {
			inTag = true;
			out += " ";
		} else if (ch === ">") {
			inTag = false;
		} else if (!inTag) {
			out += ch;
		}
	}
	return out.replace(/\s+/g, " ").trim();
}

function renderMarkdownMediaLines(content: string, theme: Theme, prefix: string, bodyWidth: number): string[] {
	const lines: string[] = [];
	for (const raw of content.split(/\r?\n/).slice(0, 8)) {
		const trimmed = raw.trim();
		if (trimmed.startsWith("#")) {
			const heading = trimmed.replace(/^#+\s*/, "");
			lines.push(`${prefix}${theme.fg("accent", truncateAscii(heading, bodyWidth))}`);
		} else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
			const bullet = `· ${trimmed.slice(2)}`;
			lines.push(`${prefix}${theme.fg("muted", truncateAscii(bullet, bodyWidth))}`);
		} else if (trimmed.startsWith("> ")) {
			lines.push(`${prefix}${theme.fg("dim", truncateAscii(trimmed, bodyWidth))}`);
		} else {
			lines.push(`${prefix}${theme.fg("text", truncateAscii(raw, bodyWidth))}`);
		}
	}
	return lines;
}

function renderDiffMediaLines(content: string, theme: Theme, prefix: string, bodyWidth: number): string[] {
	const lines: string[] = [];
	for (const raw of content.split(/\r?\n/).slice(0, 10)) {
		const clipped = truncateAscii(raw, bodyWidth);
		let tone: "dim" | "accent" | "success" | "error" | "muted" = "muted";
		if (raw.startsWith("+++") || raw.startsWith("---")) tone = "dim";
		else if (raw.startsWith("@@")) tone = "accent";
		else if (raw.startsWith("+")) tone = "success";
		else if (raw.startsWith("-")) tone = "error";
		lines.push(`${prefix}${theme.fg(tone, clipped)}`);
	}
	return lines;
}

function renderTableMediaLines(
	block: Extract<InterviewMediaBlock, { kind: "table" }>,
	theme: Theme,
	prefix: string,
	bodyWidth: number,
): string[] {
	const colCount = Math.max(1, block.headers.length);
	const usable = Math.max(colCount * 4, bodyWidth - (colCount - 1) * 3);
	const natural = block.headers.map((h, ci) => {
		let maxW = visibleWidth(h);
		for (const r of block.rows) {
			maxW = Math.max(maxW, visibleWidth(r[ci] ?? ""));
		}
		return Math.max(4, maxW);
	});
	const totalNat = natural.reduce((a, b) => a + b, 0);
	const widths = totalNat <= usable ? natural : natural.map((w) => Math.max(4, Math.floor((w / totalNat) * usable)));

	const formatRow = (cells: readonly string[], tone: "accent" | "text") =>
		cells
			.slice(0, colCount)
			.map((c, idx) => theme.fg(tone, padPlain(c ?? "", widths[idx] ?? 4)))
			.join(theme.fg("borderMuted", " │ "));

	const divider = theme.fg("borderMuted", widths.map((w) => "─".repeat(w)).join("─┼─"));
	const lines: string[] = [`${prefix}${formatRow(block.headers, "accent")}`, `${prefix}${divider}`];
	for (const row of block.rows.slice(0, 6)) {
		lines.push(`${prefix}${formatRow(row, "text")}`);
	}
	return lines;
}

function renderChartMediaLines(
	block: Extract<InterviewMediaBlock, { kind: "chart" }>,
	theme: Theme,
	prefix: string,
	bodyWidth: number,
): string[] {
	const primary = block.series[0];
	if (!primary) return [];
	const lines: string[] = [];
	const maxVal = Math.max(1, ...primary.values.map((v) => Math.abs(v)));
	const labelWidth = Math.min(16, Math.max(4, ...block.labels.map((l) => visibleWidth(l))));
	const barWidth = Math.max(6, Math.min(20, bodyWidth - labelWidth - 14));
	const unit = block.unit ? ` ${block.unit}` : "";
	const count = Math.min(block.labels.length, primary.values.length, 6);
	for (let i = 0; i < count; i++) {
		const val = primary.values[i] ?? 0;
		const pct = Math.max(0, Math.min(100, (Math.abs(val) / maxVal) * 100));
		const lbl = theme.fg("muted", padPlain(block.labels[i] ?? "", labelWidth));
		const bar = renderBar(theme, pct, barWidth, "accent");
		const valStr = theme.fg("text", `${val}${unit}`);
		lines.push(`${prefix}${lbl} ${bar} ${valStr}`);
	}
	return lines;
}

function renderImageMediaLines(
	block: Extract<InterviewMediaBlock, { kind: "image" }>,
	theme: Theme,
	prefix: string,
	bodyWidth: number,
): string[] {
	if (block.error) {
		const errText = truncateAscii(`image unavailable: ${block.error}`, bodyWidth);
		return [`${prefix}${paintTone(theme, "amber", errText)}`];
	}
	const desc = block.alt ?? (block.src.startsWith("data:") ? "inline image" : basename(block.src));
	const label = truncateAscii(`${desc} (open Glimpse/Web to view)`, bodyWidth - 4);
	return [`${prefix}${theme.fg("accent", ICONS.folder)}${iconGap(ICONS.folder)}${theme.fg("muted", label)}`];
}

function renderMediaBodyLines(block: InterviewMediaBlock, theme: Theme, prefix: string, bodyWidth: number): string[] {
	switch (block.kind) {
		case "markdown":
			return renderMarkdownMediaLines(block.content, theme, prefix, bodyWidth);
		case "code":
			return block.content
				.split(/\r?\n/)
				.slice(0, 8)
				.map((raw) => `${prefix}${theme.fg("muted", truncateAscii(raw, bodyWidth))}`);
		case "diff":
			return renderDiffMediaLines(block.content, theme, prefix, bodyWidth);
		case "table":
			return renderTableMediaLines(block, theme, prefix, bodyWidth);
		case "mermaid": {
			const diagramLines =
				block.asciiLines && block.asciiLines.length > 0 ? block.asciiLines : block.content.split(/\r?\n/);
			return diagramLines.slice(0, 10).map((dl) => `${prefix}${theme.fg("muted", truncateAscii(dl, bodyWidth))}`);
		}
		case "chart":
			return renderChartMediaLines(block, theme, prefix, bodyWidth);
		case "image":
			return renderImageMediaLines(block, theme, prefix, bodyWidth);
		case "html": {
			const plainSnippet = stripHtmlTagsLinear(block.content);
			const summary = plainSnippet
				? `${plainSnippet} (sandboxed HTML -- view in Glimpse/Web)`
				: "Sandboxed HTML block -- view in Glimpse/Web";
			return [`${prefix}${theme.fg("muted", truncateAscii(summary, bodyWidth))}`];
		}
	}
}

/**
 * Render any `InterviewMediaBlock` into zero-bold, zero-overflow TUI lines (Terminal-first).
 */
export function renderMediaBlockToTuiLines(block: InterviewMediaBlock, theme: Theme, innerWidth: number): string[] {
	const titleLabel = block.title ? `${block.title} [${block.kind}]` : `[${block.kind}]`;
	const bodyWidth = Math.max(12, innerWidth - 4);
	const prefix = `  ${theme.fg("borderMuted", "│")} `;
	const lines: string[] = [
		theme.fg("dim", truncateAscii(titleLabel, innerWidth)),
		...renderMediaBodyLines(block, theme, prefix, bodyWidth),
	];

	if (block.caption) {
		lines.push(`  ${theme.fg("dim", truncateAscii(block.caption, Math.max(8, innerWidth - 2)))}`);
	}
	return lines;
}
