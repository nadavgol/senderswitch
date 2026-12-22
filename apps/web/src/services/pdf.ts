/**
 * A small multi-page PDF writer (Helvetica, text, rectangles, lines). Enough for the client report without a
 * PDF dependency or headless browser. Characters outside Latin-1 are replaced so the standard fonts can show them.
 */

export type Rgb = [number, number, number];
type Op = { kind: "text"; x: number; y: number; size: number; bold: boolean; color: Rgb; text: string } | { kind: "rect"; x: number; y: number; w: number; h: number; color: Rgb };

export const A4 = { w: 595, h: 842 };
export const MARGIN = 48;

export function hexToRgb(hex: string | null | undefined, fallback: Rgb = [0.11, 0.3, 0.85]): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return fallback;
  const n = parseInt(m[1]!, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export class PdfDoc {
  private pages: Op[][] = [[]];
  /** Current baseline y on the current page (top-down layout helper). */
  y = A4.h - MARGIN;
  footer: ((page: number, pages: number) => { text: string; size?: number }[]) | null = null;

  private get ops() {
    return this.pages[this.pages.length - 1]!;
  }
  get pageCount() {
    return this.pages.length;
  }
  /** Every text run, in order (tests use this to check content and redaction). */
  allText(): string {
    return this.pages
      .flat()
      .filter((o) => o.kind === "text")
      .map((o) => (o as { text: string }).text)
      .join("\n");
  }

  newPage() {
    this.pages.push([]);
    this.y = A4.h - MARGIN;
  }
  /** Starts a new page if fewer than `h` points remain above the bottom margin. */
  ensure(h: number) {
    if (this.y - h < MARGIN + 24) this.newPage();
  }
  text(x: number, y: number, text: string, opts: { size?: number; bold?: boolean; color?: Rgb } = {}) {
    this.ops.push({ kind: "text", x, y, size: opts.size ?? 10, bold: !!opts.bold, color: opts.color ?? [0.08, 0.09, 0.1], text });
  }
  rect(x: number, y: number, w: number, h: number, color: Rgb) {
    this.ops.push({ kind: "rect", x, y, w, h, color });
  }
  static measure(text: string, size: number, bold = false) {
    return text.length * size * (bold ? 0.56 : 0.52);
  }
  static wrap(text: string, maxWidth: number, size: number, bold = false): string[] {
    const lines: string[] = [];
    for (const para of text.split("\n")) {
      let line = "";
      for (const word of para.split(/\s+/)) {
        if (!word) continue;
        let w = word;
        // Hard-break very long words (URLs, JSON paths).
        while (PdfDoc.measure(w, size, bold) > maxWidth) {
          const n = Math.max(1, Math.floor(maxWidth / (size * (bold ? 0.56 : 0.52))));
          if (line) {
            lines.push(line);
            line = "";
          }
          lines.push(w.slice(0, n));
          w = w.slice(n);
        }
        const next = line ? `${line} ${w}` : w;
        if (PdfDoc.measure(next, size, bold) > maxWidth && line) {
          lines.push(line);
          line = w;
        } else line = next;
      }
      lines.push(line);
    }
    return lines;
  }
  /** Flowing paragraph at the cursor; breaks pages as needed. */
  para(text: string, opts: { x?: number; width?: number; size?: number; bold?: boolean; color?: Rgb; gap?: number } = {}) {
    const size = opts.size ?? 10;
    const x = opts.x ?? MARGIN;
    const width = opts.width ?? A4.w - MARGIN - x;
    const lead = size * 1.35;
    for (const line of PdfDoc.wrap(text, width, size, opts.bold)) {
      this.ensure(lead);
      this.text(x, this.y, line, { size, bold: opts.bold, color: opts.color });
      this.y -= lead;
    }
    this.y -= opts.gap ?? 4;
  }

  render(title: string): Buffer {
    const esc = (s: string) =>
      s
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[–—]/g, "-")
        .replace(/…/g, "...")
        .replace(/→/g, "->")
        .replace(/[•·]/g, "-")
        .normalize("NFKD")
        .replace(/[^\x20-\x7e\xa0-\xff]/g, "?")
        .replace(/[\\()]/g, (c) => `\\${c}`);
    const f = (n: number) => (Math.round(n * 100) / 100).toString();
    const total = this.pages.length;
    const objects: string[] = [];
    const add = (s: string) => objects.push(s) && objects.length;
    add("<< /Type /Catalog /Pages 2 0 R >>");
    add("PAGES");
    const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const kids: number[] = [];
    this.pages.forEach((page, i) => {
      const ops = [...page];
      (this.footer?.(i + 1, total) ?? []).forEach((ft, j) => ops.push({ kind: "text", x: MARGIN, y: 30 - j * 10, size: ft.size ?? 7.5, bold: false, color: [0.45, 0.47, 0.5], text: ft.text }));
      const content = ops
        .map((o) =>
          o.kind === "rect"
            ? `${o.color.map(f).join(" ")} rg ${f(o.x)} ${f(o.y)} ${f(o.w)} ${f(o.h)} re f`
            : `BT /${o.bold ? "F2" : "F1"} ${f(o.size)} Tf ${o.color.map(f).join(" ")} rg ${f(o.x)} ${f(o.y)} Td (${esc(o.text)}) Tj ET`,
        )
        .join("\n");
      const c = add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
      kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.w} ${A4.h}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`));
    });
    objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
    const info = add(`<< /Title (${esc(title)}) /Producer (SenderSwitch) >>`);
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets: number[] = [];
    objects.forEach((o, i) => {
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}
