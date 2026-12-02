/**
 * A one-page letter as a PDF, written by hand: no library, no browser. Plain on purpose: black text on white,
 * one hairline above the small print, nothing else. The same input always gives the same bytes (no date, no id
 * inside the file), so the hash of the file that was approved is the hash of the file that would be posted.
 *
 * The typeface is Helvetica, one of the faces every PDF reader carries. The printed list uses Fraunces and Inter:
 * using them here means carrying the font files in the image, which is a decision for the owner (DECISIONS.md).
 */

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 71; // 25 mm
const BODY = { size: 11, leading: 15 };
const SMALL = { size: 8.5, leading: 11 };
const ADDRESS_TOP = PAGE.height - 130;
const GAP_AFTER_ADDRESS = 40;
const FOOT_BOTTOM = 60;

/** Helvetica's widths for the printable ASCII characters, in thousandths of the type size (from its published metrics). */
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, // space ! " # $ % & ' ( ) * + , - . /
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, // 0-9 : ; < = > ?
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, // @ A-O
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, // P-Z [ \ ] ^ _
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, // ` a-o
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, // p-z { | } ~
];
/** Anything else is measured as a wide character, so a line is never longer than it is taken to be. */
const OTHER_WIDTH = 722;

/** Characters outside Latin-1 that the PDF's encoding (WinAnsi) still has. */
const EXTRA: Record<string, number> = { "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "–": 0x96, "—": 0x97, "…": 0x85, "€": 0x80 };

function encode(text: string): { bytes: number[]; bad: string[] } {
  const bytes: number[] = [];
  const bad: string[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (ch === "\t") bytes.push(0x20);
    else if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) bytes.push(code);
    else if (EXTRA[ch] !== undefined) bytes.push(EXTRA[ch] as number);
    else { bad.push(ch); bytes.push(0x3f); }
  }
  return { bytes, bad };
}

const widthOf = (bytes: number[], size: number): number => bytes.reduce((sum, b) => sum + (b >= 0x20 && b <= 0x7e ? (WIDTHS[b - 0x20] as number) : OTHER_WIDTH), 0) * size / 1000;

/** Break one line of text into lines no wider than `width`. A single word wider than the line is left whole. */
function wrap(text: string, size: number, width: number): string[] {
  const words = text.split(/ +/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && widthOf(encode(next).bytes, size) > width) { lines.push(line); line = word; } else line = next;
  }
  lines.push(line);
  return lines;
}

/** Paragraphs are separated by a blank line; a single line break inside one is kept. An empty string is a blank line. */
function layout(text: string, size: number, width: number): string[] {
  const out: string[] = [];
  for (const [i, paragraph] of text.replace(/\r\n/g, "\n").trim().split(/\n[ \t]*\n+/).entries()) {
    if (i > 0) out.push("");
    for (const line of paragraph.split("\n")) out.push(...wrap(line.trim(), size, width));
  }
  return out;
}

const escape = (bytes: number[]): string => bytes.map((b) => (b === 0x28 || b === 0x29 || b === 0x5c ? `\\${String.fromCharCode(b)}` : String.fromCharCode(b))).join("");

export interface LetterPage {
  /** Who it is posted to: the name, then each line of the address. */
  recipient: string[];
  body: string;
  /** The small print at the foot of the page. */
  footer: string;
}

export interface RenderedLetter {
  pdf: Buffer;
  /** false: the letter is too long for one page. The PDF is still made, cut off at the foot, for looking at only. */
  fits: boolean;
  /** Characters that cannot be printed, if any (each shown once). They appear as "?" in the PDF. */
  unprintable: string[];
}

export function renderLetterPdf(page: LetterPage): RenderedLetter {
  const width = PAGE.width - 2 * MARGIN;
  const bad = new Set<string>();
  const ops: string[] = ["0 g"];
  const put = (line: string, x: number, y: number, size: number) => {
    if (!line) return;
    const enc = encode(line);
    for (const ch of enc.bad) bad.add(ch);
    ops.push(`BT /F1 ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escape(enc.bytes)}) Tj ET`);
  };

  // The small print, from the foot of the page upwards, with one hairline above it.
  const foot = layout(page.footer, SMALL.size, width);
  const footTop = FOOT_BOTTOM + foot.length * SMALL.leading;
  foot.forEach((line, i) => put(line, MARGIN, footTop - (i + 1) * SMALL.leading + 3, SMALL.size));
  ops.push(`0.6 G 0.5 w ${MARGIN.toFixed(2)} ${(footTop + 8).toFixed(2)} m ${(PAGE.width - MARGIN).toFixed(2)} ${(footTop + 8).toFixed(2)} l S`);

  let y = ADDRESS_TOP;
  for (const line of page.recipient.flatMap((l) => wrap(l.trim(), BODY.size, width / 2))) { put(line, MARGIN, y, BODY.size); y -= BODY.leading; }
  y -= GAP_AFTER_ADDRESS;
  let fits = true;
  for (const line of layout(page.body, BODY.size, width)) {
    if (y < footTop + 8 + BODY.leading) { fits = false; break; }
    put(line, MARGIN, y, BODY.size);
    y -= BODY.leading;
  }

  const stream = ops.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
  ];
  let file = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(file, "latin1"));
    file += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(file, "latin1");
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { pdf: Buffer.from(file, "latin1"), fits, unprintable: [...bad] };
}
