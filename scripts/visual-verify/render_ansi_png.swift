import AppKit
import CoreGraphics
import CoreText
import Foundation

// ---------------------------------------------------------------------------
// Mode 1: Cell-Grid -> 2x Retina PNG (macOS CoreText)
// Mode 2: `--diff <baseline.png> <current.png> <diff_out.png>` -> JSON metrics
// ---------------------------------------------------------------------------

struct CellData: Decodable {
    let ch: String
    let fg: [Int]?
    let bg: [Int]?
    let bold: Bool?
    let dim: Bool?
    let italic: Bool?
    let underline: Bool?
}

struct StripSection: Decodable {
    let label: String
    let rows: [[CellData]]
}

struct RenderRequest: Decodable {
    let outputPath: String
    let title: String?
    let subtitle: String?
    let fontName: String?
    let fontSize: Double?
    let scale: Double?
    let bgColor: [Int]?
    let defaultFg: [Int]?
    let rows: [[CellData]]?
    let sections: [StripSection]?
}

struct DiffMetrics: Encodable {
    let changedPixels: Int
    let totalPixels: Int
    let diffPercent: Double
    let sizeChanged: Bool
    let baselineSize: [Int]
    let currentSize: [Int]
    let diffImageWritten: Bool
}

func makeCGColor(_ rgb: [Int], alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat(max(0, min(255, rgb[0]))) / 255.0
    let g = CGFloat(max(0, min(255, rgb[1]))) / 255.0
    let b = CGFloat(max(0, min(255, rgb[2]))) / 255.0
    return CGColor(colorSpace: CGColorSpaceCreateDeviceRGB(), components: [r, g, b, alpha])!
}

func isPuaGlyph(_ s: String) -> Bool {
    guard let scalar = s.unicodeScalars.first else { return false }
    let v = scalar.value
    return (v >= 0xE000 && v <= 0xF8FF) || (v >= 0xF0000 && v <= 0xFFFFD)
}

/// Resolve either a PostScript name ("Sarasa-Mono-SC-Nerd-Font-Regular") or a macOS
/// font family display name ("Sarasa Mono SC Nerd Font", as stored by Rex defaults).
func resolveFont(_ name: String, size: CGFloat, traits: CTFontSymbolicTraits = []) -> CTFont {
    if let nsFont = NSFont(name: name, size: size) {
        let base = nsFont as CTFont
        if !traits.isEmpty, let styled = CTFontCreateCopyWithSymbolicTraits(base, size, nil, traits, traits) {
            return styled
        }
        return base
    }
    let attrs: [CFString: Any] = [
        kCTFontFamilyNameAttribute: name as CFString
    ]
    let desc = CTFontDescriptorCreateWithAttributes(attrs as CFDictionary)
    let matched = CTFontCreateWithFontDescriptor(desc, size, nil)
    if !traits.isEmpty, let styled = CTFontCreateCopyWithSymbolicTraits(matched, size, nil, traits, traits) {
        return styled
    }
    return matched
}

func measureCell(_ font: CTFont) -> (width: CGFloat, height: CGFloat, ascent: CGFloat, descent: CGFloat) {
    let attr: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(rawValue: kCTFontAttributeName as String): font
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: "M", attributes: attr))
    let adv = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
    let ascent = CTFontGetAscent(font)
    let descent = CTFontGetDescent(font)
    let leading = CTFontGetLeading(font)
    let lineHeight = ceil((ascent + descent + leading) * 1.28)
    return (adv, lineHeight, ascent, descent)
}

func drawTextLine(_ ctx: CGContext, text: String, x: CGFloat, baselineY: CGFloat, font: CTFont, color: CGColor) {
    let attrs: [CFString: Any] = [
        kCTFontAttributeName: font,
        kCTForegroundColorAttributeName: color
    ]
    let astr = CFAttributedStringCreate(kCFAllocatorDefault, text as CFString, attrs as CFDictionary)!
    let line = CTLineCreateWithAttributedString(astr)
    ctx.textPosition = CGPoint(x: x, y: baselineY)
    CTLineDraw(line, ctx)
}

func drawCellGrid(
    _ ctx: CGContext,
    rows: [[CellData]],
    originX: CGFloat,
    topY: CGFloat,
    cellW: CGFloat,
    cellH: CGFloat,
    ascent: CGFloat,
    descent: CGFloat,
    regularFont: CTFont,
    boldFont: CTFont,
    italicFont: CTFont,
    defaultFgRGB: [Int],
    baseBgRGB: [Int]
) {
    let verticalPad = floor((cellH - (ascent + descent)) / 2.0)

    // Pass 1: cell backgrounds
    for (rIdx, row) in rows.enumerated() {
        let rowBottomY = topY - CGFloat(rIdx + 1) * cellH
        for (cIdx, cell) in row.enumerated() {
            if let bg = cell.bg, bg != baseBgRGB {
                ctx.setFillColor(makeCGColor(bg))
                ctx.fill(CGRect(x: originX + CGFloat(cIdx) * cellW, y: rowBottomY, width: ceil(cellW) + 0.5, height: ceil(cellH) + 0.5))
            }
        }
    }

    // Pass 2: per-cell glyphs matching terminal grid alignment
    for (rIdx, row) in rows.enumerated() {
        let rowBottomY = topY - CGFloat(rIdx + 1) * cellH
        let baselineY = rowBottomY + verticalPad + descent

        for (cIdx, cell) in row.enumerated() {
            let ch = cell.ch
            if ch.isEmpty || ch == " " {
                continue
            }

            let rgb = cell.fg ?? defaultFgRGB
            let alpha: CGFloat = (cell.dim == true) ? 0.62 : 1.0
            let fgColor = makeCGColor(rgb, alpha: alpha)
            let font: CTFont
            if cell.bold == true {
                font = boldFont
            } else if cell.italic == true {
                font = italicFont
            } else {
                font = regularFont
            }

            let cellX = originX + CGFloat(cIdx) * cellW
            let pua = isPuaGlyph(ch)
            let nextIsSpace = (cIdx + 1 < row.count) && (row[cIdx + 1].ch == " " || row[cIdx + 1].ch.isEmpty)

            ctx.saveGState()
            if pua && !nextIsSpace {
                ctx.clip(to: CGRect(x: cellX, y: rowBottomY, width: cellW, height: cellH))
            }

            drawTextLine(ctx, text: ch, x: cellX, baselineY: baselineY, font: font, color: fgColor)

            if cell.underline == true {
                ctx.setFillColor(fgColor)
                ctx.fill(CGRect(x: cellX, y: baselineY - 2.0, width: cellW, height: 1.0))
            }
            ctx.restoreGState()
        }
    }
}

func renderPng(from reqPath: String) throws {
    let reqUrl = URL(fileURLWithPath: reqPath)
    let data = try Data(contentsOf: reqUrl)
    let req = try JSONDecoder().decode(RenderRequest.self, from: data)

    let fontName = req.fontName ?? "Sarasa Mono SC Nerd Font"
    let fontSize = CGFloat(req.fontSize ?? 13.0)
    let scale = CGFloat(req.scale ?? 2.0)
    let bgRGB = req.bgColor ?? [20, 17, 16]
    let fgRGB = req.defaultFg ?? [226, 226, 228]

    let regularFont = resolveFont(fontName, size: fontSize)
    let boldFont = resolveFont(fontName, size: fontSize, traits: .boldTrait)
    let italicFont = resolveFont(fontName, size: fontSize, traits: .italicTrait)
    let uiTitleFont = resolveFont(fontName, size: 12.0, traits: .boldTrait)
    let uiMetaFont = resolveFont(fontName, size: 11.0)

    let metrics = measureCell(regularFont)
    let cellW = metrics.width
    let cellH = metrics.height

    let padX: CGFloat = 16
    let padBottom: CGFloat = 14
    let padTop: CGFloat = 12
    let hasHeader = (req.title != nil)
    let headerH: CGFloat = hasHeader ? 34 : 0

    let sections: [StripSection]
    if let s = req.sections, !s.isEmpty {
        sections = s
    } else if let r = req.rows {
        sections = [StripSection(label: "", rows: r)]
    } else {
        sections = []
    }

    let maxCols = sections.flatMap { $0.rows }.map { $0.count }.max() ?? 80
    let sectionLabelH: CGFloat = 20
    let sectionGap: CGFloat = 10

    var contentH: CGFloat = 0
    for (idx, sec) in sections.enumerated() {
        if !sec.label.isEmpty { contentH += sectionLabelH }
        contentH += CGFloat(sec.rows.count) * cellH
        if idx + 1 < sections.count { contentH += sectionGap }
    }

    let logicalW = ceil(padX * 2 + CGFloat(maxCols) * cellW)
    let logicalH = ceil(headerH + padTop + contentH + padBottom)

    let pixelW = Int(logicalW * scale)
    let pixelH = Int(logicalH * scale)

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: pixelW,
        height: pixelH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        fputs("Failed to create CGContext\n", stderr)
        exit(1)
    }

    ctx.scaleBy(x: scale, y: scale)
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.setAllowsFontSmoothing(true)
    ctx.setShouldSmoothFonts(true)
    ctx.setAllowsFontSubpixelPositioning(true)
    ctx.setShouldSubpixelPositionFonts(true)

    // Base background
    ctx.setFillColor(makeCGColor(bgRGB))
    ctx.fill(CGRect(x: 0, y: 0, width: logicalW, height: logicalH))

    // Subtle header bar
    if hasHeader {
        let headerBottomY = logicalH - headerH
        ctx.setFillColor(makeCGColor([28, 25, 24]))
        ctx.fill(CGRect(x: 0, y: headerBottomY, width: logicalW, height: headerH))
        ctx.setFillColor(makeCGColor([56, 50, 48]))
        ctx.fill(CGRect(x: 0, y: headerBottomY, width: logicalW, height: 1))

        let dotY = headerBottomY + headerH / 2.0
        let dotColors = [[236, 106, 94], [244, 191, 79], [97, 197, 84]]
        for (i, dc) in dotColors.enumerated() {
            ctx.setFillColor(makeCGColor(dc))
            ctx.fillEllipse(in: CGRect(x: padX + CGFloat(i) * 16, y: dotY - 4.5, width: 9, height: 9))
        }

        let titleX = padX + 58
        var titleEndX = titleX
        if let title = req.title {
            let tAttrs: [CFString: Any] = [kCTFontAttributeName: uiTitleFont]
            let tLine = CTLineCreateWithAttributedString(CFAttributedStringCreate(kCFAllocatorDefault, title as CFString, tAttrs as CFDictionary)!)
            titleEndX = titleX + CGFloat(CTLineGetTypographicBounds(tLine, nil, nil, nil))
            drawTextLine(ctx, text: title, x: titleX, baselineY: headerBottomY + 12, font: uiTitleFont, color: makeCGColor([232, 232, 236]))
        }
        if let subtitle = req.subtitle {
            let subAttrs: [CFString: Any] = [kCTFontAttributeName: uiMetaFont]
            let subLine = CTLineCreateWithAttributedString(CFAttributedStringCreate(kCFAllocatorDefault, subtitle as CFString, subAttrs as CFDictionary)!)
            let subW = CGFloat(CTLineGetTypographicBounds(subLine, nil, nil, nil))
            let subX = logicalW - padX - subW
            if subX >= titleEndX + 18 {
                drawTextLine(ctx, text: subtitle, x: subX, baselineY: headerBottomY + 12, font: uiMetaFont, color: makeCGColor([142, 144, 154]))
            }
        }
    }

    // Draw sections top to bottom
    var cursorTopY = logicalH - headerH - padTop
    for (idx, sec) in sections.enumerated() {
        if !sec.label.isEmpty {
            drawTextLine(ctx, text: sec.label, x: padX, baselineY: cursorTopY - 13, font: uiMetaFont, color: makeCGColor([154, 158, 172]))
            cursorTopY -= sectionLabelH
        }
        drawCellGrid(
            ctx,
            rows: sec.rows,
            originX: padX,
            topY: cursorTopY,
            cellW: cellW,
            cellH: cellH,
            ascent: metrics.ascent,
            descent: metrics.descent,
            regularFont: regularFont,
            boldFont: boldFont,
            italicFont: italicFont,
            defaultFgRGB: fgRGB,
            baseBgRGB: bgRGB
        )
        cursorTopY -= CGFloat(sec.rows.count) * cellH
        if idx + 1 < sections.count {
            let sepY = cursorTopY - sectionGap / 2.0
            ctx.setFillColor(makeCGColor([44, 40, 39]))
            ctx.fill(CGRect(x: padX, y: sepY, width: logicalW - padX * 2, height: 1))
            cursorTopY -= sectionGap
        }
    }

    // Subtle 1px outer border
    ctx.setStrokeColor(makeCGColor([56, 50, 48]))
    ctx.setLineWidth(1.0)
    ctx.stroke(CGRect(x: 0.5, y: 0.5, width: logicalW - 1, height: logicalH - 1))

    guard let image = ctx.makeImage() else {
        fputs("Failed to make CGImage\n", stderr)
        exit(1)
    }

    let rep = NSBitmapImageRep(cgImage: image)
    rep.size = NSSize(width: logicalW, height: logicalH)
    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        fputs("Failed to encode PNG\n", stderr)
        exit(1)
    }

    let outUrl = URL(fileURLWithPath: req.outputPath)
    try FileManager.default.createDirectory(at: outUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
    try pngData.write(to: outUrl)
}

func loadRGBA(_ path: String) -> (width: Int, height: Int, bytes: [UInt8])? {
    guard let nsImage = NSImage(contentsOfFile: path),
          let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return nil
    }
    let w = cgImage.width
    let h = cgImage.height
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: &buf,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return nil
    }
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))
    return (w, h, buf)
}

func runPixelDiff(basePath: String, currPath: String, diffOutPath: String) throws {
    guard let base = loadRGBA(basePath), let curr = loadRGBA(currPath) else {
        fputs("Failed to load PNG inputs for diff\n", stderr)
        exit(2)
    }

    let outW = max(base.width, curr.width)
    let outH = max(base.height, curr.height)
    let totalPixels = outW * outH
    var diffBuf = [UInt8](repeating: 0, count: totalPixels * 4)
    var changedPixels = 0
    let threshold = 6 // Ignore imperceptible 1-bit font smoothing jitter

    for y in 0..<outH {
        for x in 0..<outW {
            let outIdx = (y * outW + x) * 4
            let inBase = (x < base.width && y < base.height)
            let inCurr = (x < curr.width && y < curr.height)

            if inBase && inCurr {
                let bIdx = (y * base.width + x) * 4
                let cIdx = (y * curr.width + x) * 4
                let dr = abs(Int(base.bytes[bIdx]) - Int(curr.bytes[cIdx]))
                let dg = abs(Int(base.bytes[bIdx + 1]) - Int(curr.bytes[cIdx + 1]))
                let db = abs(Int(base.bytes[bIdx + 2]) - Int(curr.bytes[cIdx + 2]))
                let da = abs(Int(base.bytes[bIdx + 3]) - Int(curr.bytes[cIdx + 3]))
                if max(max(dr, dg), max(db, da)) > threshold {
                    changedPixels += 1
                    // Bright rose-magenta highlight on changed pixels
                    diffBuf[outIdx] = 255
                    diffBuf[outIdx + 1] = 64
                    diffBuf[outIdx + 2] = 148
                    diffBuf[outIdx + 3] = 255
                } else {
                    // Dimmed grayscale context so unchanged layout stays legible behind highlights
                    let lum = (Int(curr.bytes[cIdx]) * 30 + Int(curr.bytes[cIdx + 1]) * 59 + Int(curr.bytes[cIdx + 2]) * 11) / 100
                    let dim = UInt8(min(255, max(12, lum / 3 + 10)))
                    diffBuf[outIdx] = dim
                    diffBuf[outIdx + 1] = dim
                    diffBuf[outIdx + 2] = dim
                    diffBuf[outIdx + 3] = 255
                }
            } else {
                changedPixels += 1
                // Amber highlight for size-delta border pixels
                diffBuf[outIdx] = 245
                diffBuf[outIdx + 1] = 176
                diffBuf[outIdx + 2] = 65
                diffBuf[outIdx + 3] = 255
            }
        }
    }

    var diffWritten = false
    if changedPixels > 0 {
        let cs = CGColorSpaceCreateDeviceRGB()
        let ok = diffBuf.withUnsafeMutableBytes { ptr -> Bool in
            guard let ctx = CGContext(
                data: ptr.baseAddress,
                width: outW,
                height: outH,
                bitsPerComponent: 8,
                bytesPerRow: outW * 4,
                space: cs,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ), let cgImg = ctx.makeImage() else {
                return false
            }
            let rep = NSBitmapImageRep(cgImage: cgImg)
            rep.size = NSSize(width: CGFloat(outW) / 2.0, height: CGFloat(outH) / 2.0)
            guard let pngData = rep.representation(using: .png, properties: [:]) else {
                return false
            }
            let outUrl = URL(fileURLWithPath: diffOutPath)
            do {
                try FileManager.default.createDirectory(at: outUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
                try pngData.write(to: outUrl)
                return true
            } catch {
                return false
            }
        }
        diffWritten = ok
    }

    let pct = totalPixels > 0 ? (Double(changedPixels) / Double(totalPixels)) * 100.0 : 0.0
    let metrics = DiffMetrics(
        changedPixels: changedPixels,
        totalPixels: totalPixels,
        diffPercent: (pct * 1000.0).rounded() / 1000.0,
        sizeChanged: base.width != curr.width || base.height != curr.height,
        baselineSize: [base.width, base.height],
        currentSize: [curr.width, curr.height],
        diffImageWritten: diffWritten
    )
    let json = try JSONEncoder().encode(metrics)
    print(String(data: json, encoding: .utf8)!)
}

func main() throws {
    let args = CommandLine.arguments
    if args.count == 5 && args[1] == "--diff" {
        try runPixelDiff(basePath: args[2], currPath: args[3], diffOutPath: args[4])
        return
    }
    if args.count == 2 {
        try renderPng(from: args[1])
        return
    }
    fputs("Usage:\n  render_ansi_png <request.json>\n  render_ansi_png --diff <base.png> <curr.png> <diff.png>\n", stderr)
    exit(1)
}

try main()
