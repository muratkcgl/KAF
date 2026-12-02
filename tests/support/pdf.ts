/** PDF'ten metin çıkarır (pdf.js). Rapor PDF'indeki rakamları ekrandakilerle karşılaştırmak için. */
export async function pdfText(data: Buffer): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(data), useSystemFonts: false }).promise;
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const c = await page.getTextContent();
    out.push(c.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : "") : "")).join("\n"));
  }
  await doc.cleanup();
  return out.join("\n");
}

/** Türkçe biçimli sayılar (1.234,56 / %5,25 / 12,345678). */
export function numbersIn(text: string): string[] {
  return text.match(/-?\d{1,3}(?:\.\d{3})*,\d{2,6}/g) ?? [];
}
