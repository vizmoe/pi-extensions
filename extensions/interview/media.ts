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

export function resolveLocalImageToDataUri(
	src: string,
	cwd: string,
): { dataUri?: string; error?: string } {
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
export async function resolveRequestMedia(
	request: InterviewRequest,
	cwd: string,
): Promise<InterviewRequest> {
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

/**
 * Render any `InterviewMediaBlock` into zero-bold, zero-overflow TUI lines (Terminal-first).
 */
export function renderMediaBlockToTuiLines(
	block: InterviewMediaBlock,
	theme: Theme,
	innerWidth: number,
): string[] {
	const lines: string[] = [];
	const titleLabel = block.title ? `${block.title} [${block.kind}]` : `[${block.kind}]`;
	lines.push(theme.fg("dim", truncateAscii(titleLabel, innerWidth)));

	const bodyWidth = Math.max(12, innerWidth - 4);
	const prefix = `  ${theme.fg("borderMuted", "│")} `;

	switch (block.kind) {
		case "markdown": {
			const rawLines = block.content.split(/\r?\n/).slice(0, 8);
			for (const raw of rawLines) {
				const trimmed = raw.trim();
				if (trimmed.startsWith("#")) {
					const heading = trimmed.replace(/^#+\s*/, "");
					lines.push(`${prefix}${theme.fg("accent", truncateAscii(heading, bodyWidth))}`);
				} else if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
					lines.push(`${prefix}${theme.fg("muted", truncateAscii(`· ${trimmed.slice(2)}`, bodyWidth))}`);
				} else if (trimmed.startsWith("> ")) {
					lines.push(`${prefix}${theme.fg("dim", truncateAscii(trimmed, bodyWidth))}`);
				} else {
					lines.push(`${prefix}${theme.fg("text", truncateAscii(raw, bodyWidth))}`);
				}
			}
			break;
		}

		case "code": {
			const rawLines = block.content.split(/\r?\n/).slice(0, 8);
			for (const raw of rawLines) {
				lines.push(`${prefix}${theme.fg("muted", truncateAscii(raw, bodyWidth))}`);
			}
			break;
		}

		case "diff": {
			const rawLines = block.content.split(/\r?\n/).slice(0, 10);
			for (const raw of rawLines) {
				const clipped = truncateAscii(raw, bodyWidth);
				if (raw.startsWith("+++") || raw.startsWith("---")) {
					lines.push(`${prefix}${theme.fg("dim", clipped)}`);
				} else if (raw.startsWith("@@")) {
					lines.push(`${prefix}${theme.fg("accent", clipped)}`);
				} else if (raw.startsWith("+")) {
					lines.push(`${prefix}${theme.fg("success", clipped)}`);
				} else if (raw.startsWith("-")) {
					lines.push(`${prefix}${theme.fg("error", clipped)}`);
				} else {
					lines.push(`${prefix}${theme.fg("muted", clipped)}`);
				}
			}
			break;
		}

		case "table": {
			const colCount = Math.max(1, block.headers.length);
			const sepOverhead = (colCount - 1) * 3;
			const usable = Math.max(colCount * 4, bodyWidth - sepOverhead);
			const natural = block.headers.map((h, ci) => {
				let maxW = visibleWidth(h);
				for (const r of block.rows) {
					maxW = Math.max(maxW, visibleWidth(r[ci] ?? ""));
				}
				return Math.max(4, maxW);
			});
			const totalNat = natural.reduce((a, b) => a + b, 0);
			const widths =
				totalNat <= usable
					? natural
					: natural.map((w) => Math.max(4, Math.floor((w / totalNat) * usable)));

			const formatRow = (cells: readonly string[], tone: "accent" | "text") =>
				cells
					.slice(0, colCount)
					.map((c, idx) => theme.fg(tone, padPlain(c ?? "", widths[idx] ?? 4)))
					.join(theme.fg("borderMuted", " │ "));

			lines.push(`${prefix}${formatRow(block.headers, "accent")}`);
			lines.push(
				`${prefix}${theme.fg(
					"borderMuted",
					widths.map((w) => "─".repeat(w)).join("─┼─"),
				)}`,
			);
			for (const row of block.rows.slice(0, 6)) {
				lines.push(`${prefix}${formatRow(row, "text")}`);
			}
			break;
		}

		case "mermaid": {
			const diagramLines = block.asciiLines && block.asciiLines.length > 0 ? block.asciiLines : block.content.split(/\r?\n/);
			for (const dl of diagramLines.slice(0, 10)) {
				lines.push(`${prefix}${theme.fg("muted", truncateAscii(dl, bodyWidth))}`);
			}
			break;
		}

		case "chart": {
			const primary = block.series[0];
			if (primary) {
				const maxVal = Math.max(1, ...primary.values.map((v) => Math.abs(v)));
				const labelWidth = Math.min(
					16,
					Math.max(4, ...block.labels.map((l) => visibleWidth(l))),
				);
				const barWidth = Math.max(6, Math.min(20, bodyWidth - labelWidth - 14));
				const unit = block.unit ? ` ${block.unit}` : "";
				for (let i = 0; i < Math.min(block.labels.length, primary.values.length, 6); i++) {
					const val = primary.values[i] ?? 0;
					const pct = Math.max(0, Math.min(100, (Math.abs(val) / maxVal) * 100));
					const lbl = theme.fg("muted", padPlain(block.labels[i] ?? "", labelWidth));
					const bar = renderBar(theme, pct, barWidth, "accent");
					const valStr = theme.fg("text", `${val}${unit}`);
					lines.push(`${prefix}${lbl} ${bar} ${valStr}`);
				}
			}
			break;
		}

		case "image": {
			const desc = block.alt ?? (block.src.startsWith("data:") ? "inline image" : basename(block.src));
			if (block.error) {
				lines.push(`${prefix}${paintTone(theme, "amber", truncateAscii(`image unavailable: ${block.error}`, bodyWidth))}`);
			} else {
				lines.push(
					`${prefix}${theme.fg("accent", ICONS.folder)}${iconGap(ICONS.folder)}${theme.fg("muted", truncateAscii(`${desc} (open Glimpse/Web to view)`, bodyWidth - 4))}`,
				);
			}
			break;
		}

		case "html": {
			const plainSnippet = block.content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
			const summary = plainSnippet ? `${plainSnippet} (sandboxed HTML -- view in Glimpse/Web)` : "Sandboxed HTML block -- view in Glimpse/Web";
			lines.push(`${prefix}${theme.fg("muted", truncateAscii(summary, bodyWidth))}`);
			break;
		}
	}

	if (block.caption) {
		lines.push(`  ${theme.fg("dim", truncateAscii(block.caption, Math.max(8, innerWidth - 2)))}`);
	}
	return lines;
}
