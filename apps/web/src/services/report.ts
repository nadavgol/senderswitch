/** The runbook as a PDF, rendered from the same Markdown the web view shows. */
import { A4, MARGIN, PdfDoc } from "./pdf.ts";

export function markdownToPdf(markdown: string, title: string): Buffer {
  const doc = new PdfDoc();
  doc.footer = (page, pages) => [{ text: `${title}  -  page ${page} of ${pages}  -  SenderSwitch` }];
  const plain = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
  for (const raw of markdown.split("\n")) {
    const line = raw.trimEnd();
    if (!line) {
      doc.y -= 4;
      continue;
    }
    if (line.startsWith("# ")) doc.para(plain(line.slice(2)), { size: 17, bold: true, gap: 8 });
    else if (line.startsWith("## ")) {
      doc.ensure(60);
      doc.y -= 8;
      doc.rect(MARGIN, doc.y + 12, A4.w - 2 * MARGIN, 0.6, [0.82, 0.84, 0.87]);
      doc.para(plain(line.slice(3)), { size: 12.5, bold: true, gap: 4 });
    } else if (line.startsWith("### ")) doc.para(plain(line.slice(4)), { size: 10.5, bold: true, gap: 2 });
    else if (/^(-|\d+\.) /.test(line)) doc.para(plain(line), { x: MARGIN + 10, size: 9.5, gap: 2 });
    else doc.para(plain(line), { size: 9.5 });
  }
  return doc.render(title);
}
