"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type { PDFPageProxy } from "pdfjs-dist";
import SignatureCanvas from "react-signature-canvas";
import {
  PDFDocument,
  StandardFonts,
  degrees,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";

/* -------------------------------------------------------------------------- */
/*  Constants & types                                                         */
/* -------------------------------------------------------------------------- */

// Canvas resolution multiplier (sharpness only; on-screen size is CSS-driven).
const RENDER_SCALE = 2;

// Font sizes are stored in PDF points and scaled with the page width,
// so text stays proportional to the page at any screen size.
const DEFAULT_FONT_SIZE = 16;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 96;

// Smallest signature width (fraction of page width) when resizing.
const MIN_SIGNATURE_WIDTH = 0.06;

// Page zoom in percent. 100% = the original page width (max-w-3xl, or the viewport if narrower).
const ZOOM_MIN = 50;
const ZOOM_MAX = 800;
const ZOOM_STEP = 10;

// Text metrics shared by the on-screen editor and the PDF export so they line up.
const TEXT_FONT_STACK = 'Helvetica, Arial, "Liberation Sans", sans-serif';
const TEXT_PAD_EM = 0.2; // horizontal padding inside a text box, in em
const LINE_HEIGHT = 1.25; // line height, in em
const BASELINE_EM = 0.97; // distance from top of a line box to its baseline, in em (Helvetica)

// Text styling. The three families map to the PDF standard fonts used when exporting.
type FontFamily = "sans" | "serif" | "mono";

const FONT_STACKS: Record<FontFamily, string> = {
  sans: TEXT_FONT_STACK,
  serif: '"Times New Roman", Times, "Liberation Serif", serif',
  mono: '"Courier New", Courier, "Liberation Mono", monospace',
};

// Where the baseline sits inside a line box (in em), per family, so exported text lines up
// with what the editor shows.
const BASELINE_BY_FAMILY: Record<FontFamily, number> = {
  sans: BASELINE_EM,
  serif: 0.96,
  mono: 0.89,
};

// [regular, bold, italic, bold italic]
const STANDARD_FONT_NAMES: Record<FontFamily, [StandardFonts, StandardFonts, StandardFonts, StandardFonts]> = {
  sans: [
    StandardFonts.Helvetica,
    StandardFonts.HelveticaBold,
    StandardFonts.HelveticaOblique,
    StandardFonts.HelveticaBoldOblique,
  ],
  serif: [
    StandardFonts.TimesRoman,
    StandardFonts.TimesRomanBold,
    StandardFonts.TimesRomanItalic,
    StandardFonts.TimesRomanBoldItalic,
  ],
  mono: [
    StandardFonts.Courier,
    StandardFonts.CourierBold,
    StandardFonts.CourierOblique,
    StandardFonts.CourierBoldOblique,
  ],
};

function standardFontName(family: FontFamily, bold: boolean, italic: boolean): StandardFonts {
  const [regular, boldName, italicName, boldItalicName] = STANDARD_FONT_NAMES[family];
  return bold ? (italic ? boldItalicName : boldName) : italic ? italicName : regular;
}

// Quick-pick ink colours in the formatting bar (a custom colour picker sits beside them).
const TEXT_COLORS = [
  { name: "Black", value: "#000000" },
  { name: "Dark Gray", value: "#374151" },
  { name: "Blue", value: "#1d4ed8" },
  { name: "Red", value: "#dc2626" },
  { name: "Green", value: "#15803d" },
];

const SIGNATURE_WIDTH = 0.28; // signature width as a fraction of page width

// New blank pages are US Letter, in PDF points.
const BLANK_PAGE_SIZE: [number, number] = [612, 792];

// "Compress & Download PDF": pages are re-rendered at this scale and saved as JPEGs.
const COMPRESS_SCALE = 1.35;
const COMPRESS_QUALITY = 0.72;

// "Scan to PDF": photos are cleaned up, then saved as JPEGs at this quality. Very large photos
// are scaled down to this longest side first.
const SCAN_QUALITY = 0.85;
const SCAN_MAX_SIDE = 2200;

// Placed images: default width (fraction of page width) and the longest side kept when a
// picture is converted to PNG, so a huge photo doesn't bloat the PDF.
const DEFAULT_IMAGE_WIDTH = 0.35;
const IMAGE_MAX_SIDE = 1600;

// Whiteout rectangles: default and minimum size as fractions of the page.
const DEFAULT_WHITEOUT_W = 0.3;
const DEFAULT_WHITEOUT_H = 0.04;
const MIN_WHITEOUT_W = 0.02;
const MIN_WHITEOUT_H = 0.01;

type Mode = "none" | "text" | "whiteout" | "comment" | "signature";

interface TextItem {
  id: number;
  page: number; // zero-based page index
  x: number; // 0–1, fraction of page width (left edge of the box)
  y: number; // 0–1, fraction of page height (top edge of the box)
  text: string;
  fontSize: number; // PDF points, clamped to MIN_FONT_SIZE–MAX_FONT_SIZE
  color: string; // "#rrggbb"
  fontFamily: FontFamily;
  bold: boolean;
  italic: boolean;
  fresh: boolean; // true only for a box that was just placed (auto-focus on mount)
}

interface SignatureItem {
  id: number;
  page: number;
  x: number; // 0–1, left edge
  y: number; // 0–1, top edge
  w: number; // width as fraction of page width
  ratio: number; // (height as fraction of page height) / (width as fraction of page width)
  dataUrl: string; // PNG
}

// A solid white rectangle used to cover existing page content. Stored in the page's own
// orientation, like text boxes and signatures.
interface WhiteoutItem {
  id: number;
  page: number;
  x: number; // 0–1, fraction of page width (left edge)
  y: number; // 0–1, fraction of page height (top edge)
  w: number; // fraction of page width
  h: number; // fraction of page height
}

// A sticky-note comment. (x, y) is the pin's centre, as fractions of the page in its own
// orientation. Comments are never drawn onto the page itself.
interface CommentItem {
  id: number;
  page: number;
  x: number;
  y: number;
  text: string;
}

// A picture placed on a page. It has exactly the same shape as a signature (a PNG, positioned
// and sized as fractions of the page in its own orientation), so it reuses SignatureBox.
type ImageItem = SignatureItem;

interface PendingSignature {
  dataUrl: string;
  aspect: number; // image height / image width
}

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), max);

/* Text boxes and signatures are stored in the page's own orientation (the "base" frame,
   i.e. before the viewer's extra rotation). When the view is rotated clockwise by `rot`
   degrees, these helpers convert between that base frame and what is shown on screen.
   All values are fractions (0–1) of the page. */

// Base-frame point -> displayed point.
function toDisplay(x: number, y: number, rot: number) {
  switch (rot) {
    case 90:
      return { x: 1 - y, y: x };
    case 180:
      return { x: 1 - x, y: 1 - y };
    case 270:
      return { x: y, y: 1 - x };
    default:
      return { x, y };
  }
}

// Displayed point -> base-frame point.
function toBase(X: number, Y: number, rot: number) {
  switch (rot) {
    case 90:
      return { x: Y, y: 1 - X };
    case 180:
      return { x: 1 - X, y: 1 - Y };
    case 270:
      return { x: 1 - Y, y: X };
    default:
      return { x: X, y: Y };
  }
}

// Displayed movement -> base-frame movement.
function toBaseDelta(dX: number, dY: number, rot: number): [number, number] {
  switch (rot) {
    case 90:
      return [dY, -dX];
    case 180:
      return [-dX, -dY];
    case 270:
      return [-dY, dX];
    default:
      return [dX, dY];
  }
}

// On screen, which way the box's bottom-right corner points once the view is rotated.
function outwardSigns(rot: number): [number, number] {
  switch (rot) {
    case 90:
      return [-1, 1];
    case 180:
      return [-1, -1];
    case 270:
      return [1, -1];
    default:
      return [1, 1];
  }
}

// Drops text boxes that were left empty, keeping `keepId`.
// Returns the same array when nothing changes to avoid needless re-renders.
function pruneEmpty(list: TextItem[], keepId: number | null) {
  const next = list.filter((i) => i.text.trim() !== "" || i.id === keepId);
  return next.length === list.length ? list : next;
}

// "#rrggbb" (or "#rgb") -> 0–1 channel values; anything unreadable falls back to black.
function hexToRgb(hex: string): { r: number; g: number; b: number } {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return { r: 0, g: 0, b: 0 };
  return {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255,
  };
}

// 8.4 MB, 312 KB, ...
function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

// crypto.randomUUID() only exists in secure contexts, so fall back for plain-HTTP LAN dev.
function createUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Crops transparent margins off the signature canvas. Done by hand because
// react-signature-canvas's getTrimmedCanvas() breaks under some bundlers.
function trimSignature(source: HTMLCanvasElement): PendingSignature | null {
  const ctx = source.getContext("2d");
  if (!ctx) return null;
  const { width, height } = source;
  const data = ctx.getImageData(0, 0, width, height).data;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;

  const pad = Math.round(Math.max(width, height) * 0.01);
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(width - 1, maxX + pad);
  maxY = Math.min(height - 1, maxY + pad);
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;

  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  out.getContext("2d")?.drawImage(source, minX, minY, w, h, 0, 0, w, h);
  return { dataUrl: out.toDataURL("image/png"), aspect: h / w };
}

/* -------------------------------------------------------------------------- */
/*  Native PDF form fields (AcroForm widgets)                                 */
/* -------------------------------------------------------------------------- */

// A fillable text box or checkbox found in the PDF. Positions are stored as fractions of the
// page in its own orientation ("base" frame), like text boxes, signatures and whiteouts.
interface FormFieldItem {
  key: string;
  page: number; // zero-based page index
  name: string; // fully qualified field name (shared by every widget of the same field)
  kind: "text" | "checkbox";
  x: number; // 0–1, fraction of page width (left edge)
  y: number; // 0–1, fraction of page height (top edge)
  w: number; // fraction of page width
  h: number; // fraction of page height
  fontSize: number; // PDF points, for text fields
  multiLine: boolean;
  maxLen: number; // 0 = no limit
  align: "left" | "center" | "right";
  initial: string | boolean; // value stored in the PDF when it was opened
}

// Values the user has entered, keyed by field name. Only edited fields appear here.
type FormValues = Record<string, string | boolean>;

// The parts of pdf.js's widget annotation data that we read.
interface RawWidget {
  id?: string;
  subtype?: string;
  fieldType?: string;
  fieldName?: string;
  rect?: number[];
  fieldValue?: unknown;
  readOnly?: boolean;
  hidden?: boolean;
  checkBox?: boolean;
  radioButton?: boolean;
  pushButton?: boolean;
  multiLine?: boolean;
  maxLen?: number | null;
  textAlignment?: number | null;
  defaultAppearanceData?: { fontSize?: number } | null;
}

// Reads a page's text-input (Tx) and checkbox (Btn) widgets with pdf.js and converts their
// rectangles into the page's own frame (top-left origin, fractions of the page).
async function readFormFields(page: PDFPageProxy, pageIndex: number): Promise<FormFieldItem[]> {
  try {
    const raw = (await page.getAnnotations()) as unknown as RawWidget[];
    const base = page.getViewport({ scale: 1, rotation: page.rotate });
    const out: FormFieldItem[] = [];

    raw.forEach((a, i) => {
      if (a.subtype !== "Widget" || !a.fieldName || !a.rect || a.readOnly || a.hidden) return;

      const isText = a.fieldType === "Tx";
      const isCheckbox =
        a.fieldType === "Btn" && a.checkBox === true && !a.radioButton && !a.pushButton;
      if (!isText && !isCheckbox) return;

      // PDF user space (bottom-left origin) -> viewport space (top-left origin, rotation applied).
      const [vx1, vy1] = base.convertToViewportPoint(a.rect[0], a.rect[1]);
      const [vx2, vy2] = base.convertToViewportPoint(a.rect[2], a.rect[3]);
      const left = Math.min(vx1, vx2);
      const top = Math.min(vy1, vy2);
      const wPts = Math.abs(vx2 - vx1);
      const hPts = Math.abs(vy2 - vy1);
      if (wPts < 2 || hPts < 2) return;

      const value = a.fieldValue;
      let initial: string | boolean;
      if (isCheckbox) {
        initial = Array.isArray(value)
          ? value.length > 0 && value[0] !== "Off"
          : typeof value === "string"
            ? value !== "" && value !== "Off"
            : Boolean(value);
      } else {
        initial = typeof value === "string" ? value : Array.isArray(value) ? value.join("\n") : "";
      }

      const multiLine = a.multiLine === true;
      const declared = a.defaultAppearanceData?.fontSize ?? 0;
      const fontSize =
        declared > 0
          ? Math.min(declared, hPts * 0.85)
          : multiLine
            ? 10
            : clamp(hPts * 0.7, 6, 12);

      out.push({
        key: `${pageIndex}:${a.id ?? i}`,
        page: pageIndex,
        name: a.fieldName,
        kind: isCheckbox ? "checkbox" : "text",
        x: left / base.width,
        y: top / base.height,
        w: wPts / base.width,
        h: hPts / base.height,
        fontSize,
        multiLine,
        maxLen: a.maxLen && a.maxLen > 0 ? a.maxLen : 0,
        align: a.textAlignment === 1 ? "center" : a.textAlignment === 2 ? "right" : "left",
        initial,
      });
    });

    return out;
  } catch (err) {
    console.error(`Couldn't read form fields on page ${pageIndex + 1}`, err);
    return [];
  }
}

/* -------------------------------------------------------------------------- */
/*  In-PDF text search                                                        */
/* -------------------------------------------------------------------------- */

// A rectangle in the page's own frame (top-left origin, fractions of the page).
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// One search hit: the rectangles covering the matched text (several if it spans text runs).
interface SearchMatch {
  page: number; // zero-based page index
  rects: Rect[];
}

interface SearchHighlight {
  id: number; // index into the matches list
  rects: Rect[];
  active: boolean;
}

const NO_HIGHLIGHTS: SearchHighlight[] = [];

// One piece of text from page.getTextContent(), with its place in the page's joined text.
interface TextRun {
  start: number;
  end: number;
  x: number; // PDF user space
  y: number; // baseline, PDF user space
  w: number;
  h: number;
}

interface PageTextIndex {
  lower: string; // the page's text, lower-cased for case-insensitive search
  runs: TextRun[];
}

async function buildTextIndex(page: PDFPageProxy): Promise<PageTextIndex> {
  const content = await page.getTextContent();
  let text = "";
  const runs: TextRun[] = [];

  for (const raw of content.items as unknown[]) {
    const item = raw as {
      str?: unknown;
      transform?: number[];
      width?: number;
      height?: number;
      hasEOL?: boolean;
    };
    if (typeof item.str !== "string" || !item.transform) continue;
    const start = text.length;
    text += item.str;
    runs.push({
      start,
      end: text.length,
      x: item.transform[4],
      y: item.transform[5],
      w: item.width ?? 0,
      h: item.height ?? Math.abs(item.transform[3]),
    });
    if (item.hasEOL) text += " ";
  }

  const lower = text.toLowerCase();
  // Keep offsets aligned with `runs`: if lower-casing changed the length, search case-sensitively.
  return { lower: lower.length === text.length ? lower : text, runs };
}

// Finds every occurrence of `needle` (already lower-cased) and turns it into page-frame rectangles.
function findMatches(
  page: PDFPageProxy,
  pageIndex: number,
  index: PageTextIndex,
  needle: string,
): SearchMatch[] {
  const out: SearchMatch[] = [];
  const base = page.getViewport({ scale: 1, rotation: page.rotate });
  let from = 0;

  while (out.length < 500) {
    const at = index.lower.indexOf(needle, from);
    if (at === -1) break;
    const end = at + needle.length;

    const rects: Rect[] = [];
    for (const run of index.runs) {
      if (run.end <= at) continue;
      if (run.start >= end) break;
      const len = run.end - run.start;
      if (len <= 0) continue;

      // Share of this run that is part of the match (assumes even character widths).
      const s = Math.max(at, run.start) - run.start;
      const e = Math.min(end, run.end) - run.start;
      const x0 = run.x + run.w * (s / len);
      const x1 = run.x + run.w * (e / len);
      const y0 = run.y - run.h * 0.2; // a little below the baseline
      const y1 = run.y + run.h * 0.9; // up to about the cap height

      const [ax, ay] = base.convertToViewportPoint(x0, y0);
      const [bx, by] = base.convertToViewportPoint(x1, y1);
      rects.push({
        x: Math.min(ax, bx) / base.width,
        y: Math.min(ay, by) / base.height,
        w: Math.abs(bx - ax) / base.width,
        h: Math.abs(by - ay) / base.height,
      });
    }

    if (rects.length > 0) out.push({ page: pageIndex, rects });
    from = end > at ? end : at + 1;
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/*  PDF export (pdf-lib)                                                      */
/* -------------------------------------------------------------------------- */

// Helvetica can only encode WinAnsi characters; swap anything else for "?"
// so a stray emoji can't abort the whole export.
function toWinAnsi(text: string, font: PDFFont) {
  return Array.from(text.replace(/\r/g, "").replace(/\u00a0/g, " ").replace(/\t/g, "    "))
    .map((ch) => {
      if (ch === "\n") return ch;
      try {
        font.encodeText(ch);
        return ch;
      } catch {
        return "?";
      }
    })
    .join("");
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const limit = Math.max(maxWidth, size);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph === "") {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= limit) {
        line = candidate;
        continue;
      }
      if (line) {
        out.push(line);
        line = "";
      }
      if (font.widthOfTextAtSize(word, size) <= limit) {
        line = word;
        continue;
      }
      for (const ch of Array.from(word)) {
        const next = line + ch;
        if (line && font.widthOfTextAtSize(next, size) > limit) {
          out.push(line);
          line = ch;
        } else {
          line = next;
        }
      }
    }
    out.push(line);
  }
  return out;
}

// Converts positions measured from the top-left of the *displayed* page (what the
// user sees, rotation applied) into PDF user space (bottom-left origin, unrotated).
function pageGeometry(page: PDFPage) {
  const box = page.getCropBox();
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  const { width: w, height: h } = box;
  const swap = rotation === 90 || rotation === 270;

  const toUser = (u: number, v: number) => {
    switch (rotation) {
      case 90:
        return { x: box.x + v, y: box.y + u };
      case 180:
        return { x: box.x + (w - u), y: box.y + v };
      case 270:
        return { x: box.x + (w - v), y: box.y + (h - u) };
      default:
        return { x: box.x + u, y: box.y + (h - v) };
    }
  };

  return { dispW: swap ? h : w, dispH: swap ? w : h, rotation, toUser };
}

interface BuildArgs {
  bytes: Uint8Array;
  texts: TextItem[];
  signatures: SignatureItem[];
  whiteouts: WhiteoutItem[];
  // Sticky notes. Never stamped on pages; summarised on 'Document Comments' pages, and only
  // in the certified export (Finish & Download).
  comments?: CommentItem[];
  // Pictures placed with Add Image; drawn above whiteouts and below text and signatures.
  placedImages?: ImageItem[];
  // Values the user typed into / toggled on native PDF form fields (edited fields only).
  formValues: FormValues;
  // Clockwise degrees (0/90/180/270) the user rotated the view; added to every page.
  extraRotation: number;
  // When omitted, only the text and signatures are stamped (no audit page).
  certificate?: {
    signerName: string;
    documentId: string;
    completedAt: Date;
  };
}

async function buildSignedPdf({
  bytes,
  texts,
  signatures,
  whiteouts,
  comments = [],
  placedImages = [],
  formValues,
  extraRotation,
  certificate,
}: BuildArgs): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const pages = pdfDoc.getPages();

  // Write the user's entries back into the PDF's native form fields (text boxes and checkboxes).
  // Any problem here is contained so the rest of the export (text, signatures, ...) still works.
  let updateAppearances = true;
  if (Object.keys(formValues).length > 0) {
    try {
      const form = pdfDoc.getForm();
      for (const [name, value] of Object.entries(formValues)) {
        try {
          if (typeof value === "boolean") {
            const checkbox = form.getCheckBox(name);
            if (value) checkbox.check();
            else checkbox.uncheck();
          } else {
            const field = form.getTextField(name);
            const max = field.getMaxLength();
            let text = toWinAnsi(value, font);
            if (max !== undefined) text = text.slice(0, max);
            field.setText(text === "" ? undefined : text);
          }
        } catch (err) {
          // Field missing, read-only or not the type we expected: skip just this one.
          console.warn(`Skipped form field "${name}"`, err);
        }
      }
      // Regenerate the look of edited fields now, so a failure is caught here rather than at save.
      try {
        form.updateFieldAppearances(font);
      } catch (err) {
        console.warn("Couldn't update form field appearances", err);
        updateAppearances = false;
      }
    } catch (err) {
      console.warn("This PDF has no usable form", err);
      updateAppearances = false;
    }
  }

  // Whiteouts go first so the text and signatures drawn below sit on top of them.
  for (const box of whiteouts) {
    const page = pages[box.page];
    if (!page) continue;

    const geo = pageGeometry(page);
    // Two opposite corners of the rectangle as shown (top-left origin), mapped into PDF space.
    const a = geo.toUser(box.x * geo.dispW, box.y * geo.dispH);
    const b = geo.toUser((box.x + box.w) * geo.dispW, (box.y + box.h) * geo.dispH);
    page.drawRectangle({
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(b.x - a.x),
      height: Math.abs(b.y - a.y),
      color: rgb(1, 1, 1),
      borderWidth: 0,
    });
  }

  // Placed pictures (already converted to PNG), above the whiteouts and below text/signatures.
  const imageCache = new Map<string, PDFImage>();
  for (const pic of placedImages) {
    const page = pages[pic.page];
    if (!page) continue;

    let image = imageCache.get(pic.dataUrl);
    if (!image) {
      image = await pdfDoc.embedPng(pic.dataUrl);
      imageCache.set(pic.dataUrl, image);
    }

    const geo = pageGeometry(page);
    const width = pic.w * geo.dispW;
    const height = pic.w * pic.ratio * geo.dispH;
    // drawImage anchors at the image's bottom-left corner.
    const p = geo.toUser(pic.x * geo.dispW, pic.y * geo.dispH + height);
    page.drawImage(image, {
      x: p.x,
      y: p.y,
      width,
      height,
      rotate: degrees(geo.rotation),
    });
  }

  // Each text box uses the standard font that matches its family / bold / italic settings.
  const standardFonts = new Map<StandardFonts, PDFFont>([
    [StandardFonts.Helvetica, font],
    [StandardFonts.HelveticaBold, fontBold],
  ]);
  const fontForText = async (item: TextItem) => {
    const name = standardFontName(item.fontFamily, item.bold, item.italic);
    let f = standardFonts.get(name);
    if (!f) {
      f = await pdfDoc.embedFont(name);
      standardFonts.set(name, f);
    }
    return f;
  };

  // Typed text only: no borders, handles or backgrounds are ever drawn.
  for (const item of texts) {
    const page = pages[item.page];
    if (!page || item.text.trim() === "") continue;

    const textFont = await fontForText(item);
    const ink = hexToRgb(item.color);
    const baseline = BASELINE_BY_FAMILY[item.fontFamily];

    const geo = pageGeometry(page);
    const size = item.fontSize;
    const pad = TEXT_PAD_EM * size;
    const maxWidth = (1 - item.x) * geo.dispW - 2 * pad;
    const lines = wrapText(
      toWinAnsi(item.text.replace(/\s+$/, ""), textFont),
      textFont,
      size,
      maxWidth,
    );

    lines.forEach((line, i) => {
      if (!line.trim()) return;
      const p = geo.toUser(
        item.x * geo.dispW + pad,
        item.y * geo.dispH + (baseline + LINE_HEIGHT * i) * size,
      );
      page.drawText(line, {
        x: p.x,
        y: p.y,
        size,
        font: textFont,
        color: rgb(ink.r, ink.g, ink.b),
        rotate: degrees(geo.rotation),
      });
    });
  }

  const images = new Map<string, PDFImage>();
  for (const sig of signatures) {
    const page = pages[sig.page];
    if (!page) continue;

    let image = images.get(sig.dataUrl);
    if (!image) {
      image = await pdfDoc.embedPng(sig.dataUrl);
      images.set(sig.dataUrl, image);
    }

    const geo = pageGeometry(page);
    const width = sig.w * geo.dispW;
    const height = sig.w * sig.ratio * geo.dispH;
    // drawImage anchors at the image's bottom-left corner.
    const p = geo.toUser(sig.x * geo.dispW, sig.y * geo.dispH + height);
    page.drawImage(image, {
      x: p.x,
      y: p.y,
      width,
      height,
      rotate: degrees(geo.rotation),
    });
  }

  // Text and signatures above were placed with each page's own rotation (pageGeometry),
  // matching how they are stored. Rotating the page afterwards turns the page and everything
  // stamped on it together, exactly as the on-screen view shows. The certificate page added
  // below is created after this, so it is never rotated.
  if (extraRotation % 360 !== 0) {
    for (const page of pages) {
      page.setRotation(degrees((page.getRotation().angle + extraRotation) % 360));
    }
  }

  // "Save PDF" stops here: stamped pages only, no audit page.
  if (!certificate) return pdfDoc.save({ updateFieldAppearances: updateAppearances });
  const { signerName, documentId, completedAt } = certificate;

  /* ------------------------------ Document Comments ------------------------------ */
  // A clean summary of the sticky notes, added only when notes with text exist. It comes
  // before the Certificate so the certificate stays the last page.
  const notes = comments
    .filter((c) => c.text.trim() !== "")
    .sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x);

  if (notes.length > 0) {
    const NOTE_W = 612;
    const NOTE_H = 792;
    const NOTE_MARGIN = 64;
    const noteInk = rgb(0.09, 0.1, 0.13);
    const noteMuted = rgb(0.42, 0.45, 0.5);

    let notesPage = pdfDoc.addPage([NOTE_W, NOTE_H]);
    notesPage.drawText("Document Comments", {
      x: NOTE_MARGIN,
      y: NOTE_H - 112,
      size: 28,
      font: fontBold,
      color: noteInk,
    });
    notesPage.drawLine({
      start: { x: NOTE_MARGIN, y: NOTE_H - 132 },
      end: { x: NOTE_MARGIN + 56, y: NOTE_H - 132 },
      thickness: 3,
      color: rgb(0.15, 0.39, 0.92),
    });
    let ny = NOTE_H - 172;

    const newNotesPage = () => {
      notesPage = pdfDoc.addPage([NOTE_W, NOTE_H]);
      ny = NOTE_H - NOTE_MARGIN - 12;
    };

    notes.forEach((note, i) => {
      const lines = wrapText(toWinAnsi(note.text.trim(), font), font, 12, NOTE_W - 2 * NOTE_MARGIN);
      // Keep a note's heading together with at least its first line of text.
      if (ny - 34 < NOTE_MARGIN) newNotesPage();

      notesPage.drawText(`${i + 1}.  Page ${note.page + 1}`, {
        x: NOTE_MARGIN,
        y: ny,
        size: 10,
        font: fontBold,
        color: noteMuted,
      });
      ny -= 18;

      for (const line of lines) {
        if (ny < NOTE_MARGIN) newNotesPage();
        if (line.trim()) {
          notesPage.drawText(line, { x: NOTE_MARGIN, y: ny, size: 12, font, color: noteInk });
        }
        ny -= 16;
      }
      ny -= 14;
    });
  }

  /* ------------------------ Certificate of Completion ----------------------- */
  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN = 64;
  const cert = pdfDoc.addPage([PAGE_W, PAGE_H]);
  const ink = rgb(0.09, 0.1, 0.13);
  const muted = rgb(0.42, 0.45, 0.5);

  cert.drawText("Certificate of Completion", {
    x: MARGIN,
    y: PAGE_H - 112,
    size: 28,
    font: fontBold,
    color: ink,
  });
  cert.drawLine({
    start: { x: MARGIN, y: PAGE_H - 132 },
    end: { x: MARGIN + 56, y: PAGE_H - 132 },
    thickness: 3,
    color: rgb(0.15, 0.39, 0.92),
  });
  cert.drawText("Audit record for the signed document", {
    x: MARGIN,
    y: PAGE_H - 158,
    size: 12,
    font,
    color: muted,
  });

  const rows: [string, string][] = [
    ["Document ID", documentId],
    ["Signer name", toWinAnsi(signerName, font).replace(/\n/g, " ")],
    ["Completed (UTC)", completedAt.toISOString()],
  ];

  let y = PAGE_H - 222;
  for (const [label, value] of rows) {
    cert.drawText(label, { x: MARGIN, y, size: 10, font: fontBold, color: muted });
    y -= 20;
    for (const line of wrapText(value, font, 14, PAGE_W - 2 * MARGIN)) {
      cert.drawText(line, { x: MARGIN, y, size: 14, font, color: ink });
      y -= 20;
    }
    y -= 14;
    cert.drawLine({
      start: { x: MARGIN, y: y + 6 },
      end: { x: PAGE_W - MARGIN, y: y + 6 },
      thickness: 0.5,
      color: rgb(0.88, 0.89, 0.91),
    });
    y -= 22;
  }

  cert.drawText("Generated automatically when this document was finalized.", {
    x: MARGIN,
    y: MARGIN,
    size: 9,
    font,
    color: muted,
  });

  return pdfDoc.save({ updateFieldAppearances: updateAppearances });
}

/* -------------------------------------------------------------------------- */
/*  Images: Add Image and Export As                                           */
/* -------------------------------------------------------------------------- */

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("The image couldn't be loaded"));
    img.src = src;
  });
}

// Decodes a PNG/JPEG/WebP file and re-encodes it as a PNG data URL through a canvas, which is
// the one format the PDF export embeds. Very large pictures are scaled down first.
async function prepareImage(file: File): Promise<PendingSignature> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) throw new Error("The image has no size");

    const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(nw, nh));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(nw * scale));
    canvas.height = Math.max(1, Math.round(nh * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas isn't available");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    return { dataUrl: canvas.toDataURL("image/png"), aspect: canvas.height / canvas.width };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Greedy word wrap using the canvas's own text measurement.
function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const limit = Math.max(maxWidth, 1);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph === "") {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= limit) {
        line = candidate;
        continue;
      }
      if (line) {
        out.push(line);
        line = "";
      }
      if (ctx.measureText(word).width <= limit) {
        line = word;
        continue;
      }
      for (const ch of Array.from(word)) {
        const next = line + ch;
        if (line && ctx.measureText(next).width > limit) {
          out.push(line);
          line = ch;
        } else {
          line = next;
        }
      }
    }
    out.push(line);
  }
  return out;
}

interface PageImageArgs {
  page: PDFPageProxy;
  extraRotation: number;
  texts: TextItem[]; // only this page's items
  signatures: SignatureItem[];
  whiteouts: WhiteoutItem[];
  placedImages: ImageItem[];
  formFields: FormFieldItem[];
  formValues: FormValues;
}

// Draws one page, as displayed (at RENDER_SCALE and the viewer's rotation), onto an offscreen
// canvas together with its whiteouts, pictures, form entries, text and signatures.
async function renderPageImage({
  page,
  extraRotation,
  texts,
  signatures,
  whiteouts,
  placedImages,
  formFields,
  formValues,
}: PageImageArgs): Promise<HTMLCanvasElement> {
  const S = RENDER_SCALE;
  const viewport = page.getViewport({ scale: S, rotation: (page.rotate + extraRotation) % 360 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas isn't available");

  // White first, so a JPEG never gets a black background.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;

  // Items live in the page's own orientation; these are that frame's size in pixels.
  const baseView = page.getViewport({ scale: 1, rotation: page.rotate });
  const bw = baseView.width * S;
  const bh = baseView.height * S;
  const angle = (extraRotation * Math.PI) / 180;

  // Runs `draw` in a frame whose origin is the item's top-left corner, turned with the page,
  // exactly like the on-screen overlays.
  const placeAt = (x: number, y: number, draw: () => void) => {
    const d = toDisplay(x, y, extraRotation);
    ctx.save();
    ctx.translate(d.x * canvas.width, d.y * canvas.height);
    ctx.rotate(angle);
    draw();
    ctx.restore();
  };

  for (const box of whiteouts) {
    placeAt(box.x, box.y, () => {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, box.w * bw, box.h * bh);
    });
  }

  for (const pic of placedImages) {
    const img = await loadImage(pic.dataUrl);
    placeAt(pic.x, pic.y, () => ctx.drawImage(img, 0, 0, pic.w * bw, pic.w * pic.ratio * bh));
  }

  // Form entries (the page canvas doesn't paint form widgets itself).
  for (const field of formFields) {
    const value = formValues[field.name] ?? field.initial;
    const fw = field.w * bw;
    const fh = field.h * bh;
    placeAt(field.x, field.y, () => {
      if (field.kind === "checkbox") {
        if (value !== true) return;
        ctx.strokeStyle = "#111827";
        ctx.lineWidth = Math.max(1.5, Math.min(fw, fh) * 0.12);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(fw * 0.2, fh * 0.55);
        ctx.lineTo(fw * 0.42, fh * 0.76);
        ctx.lineTo(fw * 0.8, fh * 0.26);
        ctx.stroke();
        return;
      }

      const text = typeof value === "string" ? value : "";
      if (!text) return;
      const size = field.fontSize * S;
      const padX = TEXT_PAD_EM * size;
      ctx.fillStyle = "#000000";
      ctx.font = `${size}px ${TEXT_FONT_STACK}`;
      ctx.textBaseline = "alphabetic";
      ctx.textAlign = field.align;
      const ax = field.align === "center" ? fw / 2 : field.align === "right" ? fw - padX : padX;

      if (field.multiLine) {
        wrapCanvasText(ctx, text, fw - 2 * padX).forEach((line, i) => {
          ctx.fillText(line, ax, (BASELINE_EM + LINE_HEIGHT * i) * size);
        });
      } else {
        ctx.fillText(text, ax, fh / 2 + size * 0.35);
      }
    });
  }

  for (const item of texts) {
    const size = item.fontSize * S;
    const pad = TEXT_PAD_EM * size;
    const baseline = BASELINE_BY_FAMILY[item.fontFamily];
    placeAt(item.x, item.y, () => {
      ctx.fillStyle = item.color;
      ctx.font = `${item.italic ? "italic " : ""}${item.bold ? "bold " : ""}${size}px ${FONT_STACKS[item.fontFamily]}`;
      ctx.textBaseline = "alphabetic";
      ctx.textAlign = "left";
      const lines = wrapCanvasText(ctx, item.text.replace(/\s+$/, ""), (1 - item.x) * bw - 2 * pad);
      lines.forEach((line, i) => {
        if (line.trim()) ctx.fillText(line, pad, (baseline + LINE_HEIGHT * i) * size);
      });
    });
  }

  for (const sig of signatures) {
    const img = await loadImage(sig.dataUrl);
    placeAt(sig.x, sig.y, () => ctx.drawImage(img, 0, 0, sig.w * bw, sig.w * sig.ratio * bh));
  }

  return canvas;
}

/* -------------------------------------------------------------------------- */
/*  Scan to PDF                                                               */
/* -------------------------------------------------------------------------- */

const isImageFile = (f: File) =>
  /^image\//i.test(f.type) || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(f.name);

// Makes a photo of a page look like a scan: each colour channel is stretched so the paper
// becomes white and the ink dark, then a touch of contrast is added.
function enhanceDocument(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const image = ctx.getImageData(0, 0, w, h);
  const d = image.data;
  const pixels = w * h;

  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < d.length; i += 4) {
    hist[0][d[i]]++;
    hist[1][d[i + 1]]++;
    hist[2][d[i + 2]]++;
  }

  const percentile = (h256: Uint32Array, p: number) => {
    const target = pixels * p;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += h256[v];
      if (acc >= target) return v;
    }
    return 255;
  };

  const luts = hist.map((hc) => {
    let black = percentile(hc, 0.01); // darkest ink
    let white = percentile(hc, 0.85); // the paper
    // A nearly blank or very flat photo: don't over-stretch it.
    if (white - black < 50) {
      black = 0;
      white = 255;
    }
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      let x = ((v - black) / (white - black)) * 255; // paper -> white, ink -> black
      x = ((x / 255 - 0.5) * 1.12 + 0.5) * 255; // a little extra contrast
      if (x > 238) x = 255; // push near-white to clean white
      lut[v] = x;
    }
    return lut;
  });

  for (let i = 0; i < d.length; i += 4) {
    d[i] = luts[0][d[i]];
    d[i + 1] = luts[1][d[i + 1]];
    d[i + 2] = luts[2][d[i + 2]];
  }
  ctx.putImageData(image, 0, 0);
}

// Decodes a photo, cleans it up and re-encodes it as a JPEG data URL.
async function prepareScan(file: File): Promise<{ dataUrl: string; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) throw new Error("The photo has no size");

    const scale = Math.min(1, SCAN_MAX_SIDE / Math.max(nw, nh));
    const width = Math.max(1, Math.round(nw * scale));
    const height = Math.max(1, Math.round(nh * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Canvas isn't available");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    enhanceDocument(ctx, width, height);

    return { dataUrl: canvas.toDataURL("image/jpeg", SCAN_QUALITY), width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Adds one page per photo: US Letter (landscape if the photo is wider than tall), with the
// scan centred and scaled to fit.
async function appendScansToDoc(doc: PDFDocument, files: File[]) {
  for (const file of files) {
    const scan = await prepareScan(file);
    const jpeg = await doc.embedJpg(scan.dataUrl);

    const [letterW, letterH] = BLANK_PAGE_SIZE;
    const [pw, ph] = scan.width > scan.height ? [letterH, letterW] : [letterW, letterH];
    const page = doc.addPage([pw, ph]);

    const fit = Math.min(pw / scan.width, ph / scan.height);
    const w = scan.width * fit;
    const h = scan.height * fit;
    page.drawImage(jpeg, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
  }
}

/* -------------------------------------------------------------------------- */
/*  Icons                                                                     */
/* -------------------------------------------------------------------------- */

function DocumentIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M9 13h6M9 17h4" />
    </svg>
  );
}

function GripIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" />
      <circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
      <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
    </svg>
  );
}

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

function TextIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 7V5h14v2M12 5v14M9 19h6" />
    </svg>
  );
}

function PenIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 21c2.5-.5 4-1.5 5-3l9.5-9.5a2.1 2.1 0 0 0-3-3L5 15c-1.5 1-2.5 2.5-2 6z" />
      <path d="M12.5 7.5l3 3M14 21h7" />
    </svg>
  );
}

function MinusIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
      <path d="M5 12h14" />
    </svg>
  );
}

function PlusIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function FitIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
    </svg>
  );
}

function EraserIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </svg>
  );
}

function SidebarIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M9 3v18" />
    </svg>
  );
}

function SearchIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function ChevronUpIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 15 6-6 6 6" />
    </svg>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function ImageIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </svg>
  );
}

function ShareIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" />
      <path d="m16 6-4-4-4 4" />
      <path d="M12 2v14" />
    </svg>
  );
}

function TrashIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

function CameraIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z" />
      <circle cx="12" cy="13" r="3" />
    </svg>
  );
}

function MailIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-10 6L2 7" />
    </svg>
  );
}

function PrinterIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 9V2h12v7" />
      <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
      <rect x="6" y="14" width="12" height="8" />
    </svg>
  );
}

function RotateCcwIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/*  Shared drag behaviour + controls for overlay boxes                        */
/* -------------------------------------------------------------------------- */

interface DragOptions {
  wrapRef: RefObject<HTMLDivElement | null>;
  x: number;
  y: number;
  maxX: number;
  maxY: number;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  onSelect: () => void;
  onMove: (x: number, y: number) => void;
}

// Pointer-event drag (mouse, pen and touch) driven from a dedicated grip button.
function useBoxDrag({ wrapRef, x, y, maxX, maxY, rotation, onSelect, onMove }: DragOptions) {
  const dragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    rotation: number;
  } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    const layer = wrapRef.current?.parentElement;
    if (!layer) return;
    // Stops the browser from starting a native drag-and-drop or text selection
    // (the "not-allowed" cursor) and keeps the text box's caret/focus intact.
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = layer.getBoundingClientRect();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: x,
      originY: y,
      width: rect.width,
      height: rect.height,
      rotation,
    };
    onSelect();
  };

  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d) return;
    // Screen movement (as a fraction of the displayed page) -> the page's own frame.
    const [dx, dy] = toBaseDelta(
      (e.clientX - d.startX) / d.width,
      (e.clientY - d.startY) / d.height,
      d.rotation,
    );
    onMove(
      clamp(d.originX + dx, 0, Math.max(0, maxX)),
      clamp(d.originY + dy, 0, Math.max(0, maxY)),
    );
  };

  const end = (e: PointerEvent<HTMLElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onLostPointerCapture = () => {
    dragRef.current = null;
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture,
  };
}

interface ResizeOptions {
  wrapRef: RefObject<HTMLDivElement | null>;
  value: number; // current font size (pt) or signature width (page fraction)
  min: number;
  max: number;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  onSelect: () => void;
  onResize: (value: number) => void;
}

// Corner-drag resize. The value scales with how far the pointer travels along the
// box's diagonal, so the corner handle follows the pointer closely.
function useBoxResize({ wrapRef, value, min, max, rotation, onSelect, onResize }: ResizeOptions) {
  const resizeRef = useRef<{
    startX: number;
    startY: number;
    startValue: number;
    boxW: number;
    boxH: number;
    sx: number;
    sy: number;
  } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    e.preventDefault();
    e.stopPropagation(); // keep the box's own drag handling from starting
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = wrap.getBoundingClientRect();
    const [sx, sy] = outwardSigns(rotation);
    resizeRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startValue: value,
      boxW: rect.width,
      boxH: rect.height,
      sx,
      sy,
    };
    onSelect();
  };

  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    e.stopPropagation();
    const dx = e.clientX - r.startX;
    const dy = e.clientY - r.startY;
    // Floor the diagonal so very small boxes don't resize wildly.
    const diagSq = Math.max(r.boxW * r.boxW + r.boxH * r.boxH, 80 * 80);
    const scale = 1 + (r.sx * dx * r.boxW + r.sy * dy * r.boxH) / diagSq;
    onResize(clamp(r.startValue * scale, min, Math.max(min, max)));
  };

  const end = (e: PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    resizeRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onLostPointerCapture = () => {
    resizeRef.current = null;
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture,
  };
}

interface RectResizeOptions {
  wrapRef: RefObject<HTMLDivElement | null>;
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  onSelect: () => void;
  onResize: (w: number, h: number) => void;
}

// Corner-drag resize with independent width and height. The box's top-left corner stays put;
// dragging the bottom-right handle moves that corner. Movement is converted into the page's
// own frame, so it also works while the view is rotated.
function useRectResize({ wrapRef, x, y, w, h, rotation, onSelect, onResize }: RectResizeOptions) {
  const resizeRef = useRef<{
    startX: number;
    startY: number;
    startW: number;
    startH: number;
    layerW: number;
    layerH: number;
    rotation: number;
  } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    const layer = wrapRef.current?.parentElement;
    if (!layer) return;
    e.preventDefault();
    e.stopPropagation(); // keep the box's own drag handling from starting
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = layer.getBoundingClientRect();
    resizeRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startW: w,
      startH: h,
      layerW: rect.width,
      layerH: rect.height,
      rotation,
    };
    onSelect();
  };

  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    e.stopPropagation();
    const [dw, dh] = toBaseDelta(
      (e.clientX - r.startX) / r.layerW,
      (e.clientY - r.startY) / r.layerH,
      r.rotation,
    );
    onResize(
      clamp(r.startW + dw, MIN_WHITEOUT_W, Math.max(MIN_WHITEOUT_W, 1 - x)),
      clamp(r.startH + dh, MIN_WHITEOUT_H, Math.max(MIN_WHITEOUT_H, 1 - y)),
    );
  };

  const end = (e: PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    resizeRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const onLostPointerCapture = () => {
    resizeRef.current = null;
  };

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture,
  };
}

function ResizeHandle({
  active,
  resize,
  label,
}: {
  active: boolean;
  resize: ReturnType<typeof useBoxResize>;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-label={`Resize ${label}`}
      {...resize}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      style={{ touchAction: "none" }}
      className={`absolute bottom-0 right-0 flex h-6 w-6 translate-x-1/2 translate-y-1/2 cursor-nwse-resize touch-none select-none items-center justify-center [-webkit-user-drag:none] ${
        active ? "visible" : "invisible group-hover:visible"
      }`}
    >
      <span className="pointer-events-none h-3 w-3 rounded-full border-2 border-white bg-blue-600 shadow" />
    </button>
  );
}

function BoxControls({
  active,
  onDelete,
  label,
}: {
  active: boolean;
  onDelete: () => void;
  label: string;
}) {
  return (
    <div
      className={`absolute bottom-full left-0 flex select-none overflow-hidden rounded-t-md bg-blue-600 text-white shadow ${
        active ? "visible" : "invisible group-hover:visible"
      }`}
    >
      <button
        type="button"
        aria-label={`Delete ${label}`}
        onPointerDown={(e) => e.stopPropagation()} onClick={onDelete}
        className="flex h-8 w-8 items-center justify-center hover:bg-red-600"
      >
        <CloseIcon className="h-4 w-4" />
      </button>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Text box overlay                                                          */
/* -------------------------------------------------------------------------- */

interface TextBoxProps {
  item: TextItem;
  pageWidth: number; // displayed page width in PDF points, used to scale the font
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  widthFactor: number; // base page width / displayed page width
  active: boolean;
  onSelect: (id: number) => void;
  onChange: (id: number, text: string) => void;
  onMove: (id: number, x: number, y: number) => void;
  onResize: (id: number, fontSize: number) => void;
  onDelete: (id: number) => void;
}

function TextBox({
  item,
  pageWidth,
  rotation,
  widthFactor,
  active,
  onSelect,
  onChange,
  onMove,
  onResize,
  onDelete,
}: TextBoxProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(Boolean(item.fresh));
  // Where the box's top-left corner (stored in the page's own frame) appears on screen.
  const pos = toDisplay(item.x, item.y, rotation);

  const drag = useBoxDrag({
    wrapRef,
    x: item.x,
    y: item.y,
    maxX: 0.95,
    maxY: 0.97,
    rotation,
    onSelect: () => onSelect(item.id),
    onMove: (x, y) => onMove(item.id, x, y),
  });

  const resize = useBoxResize({
    wrapRef,
    value: item.fontSize,
    min: MIN_FONT_SIZE,
    max: MAX_FONT_SIZE,
    rotation,
    onSelect: () => onSelect(item.id),
    onResize: (fontSize) => onResize(item.id, fontSize),
  });

  // The editable element is uncontrolled so the caret never jumps while typing.
  // Runs once on mount only.
  useEffect(() => {
    const el = editRef.current;
    if (!el) return;
    el.textContent = item.text;
    if (item.fresh) el.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Exit typing mode automatically when another box or the page is selected.
  useEffect(() => {
    if (!active && editing) {
      setEditing(false);
    }
  }, [active, editing]);

  const startEditing = () => {
    onSelect(item.id);
    setEditing(true);
    requestAnimationFrame(() => {
      const el = editRef.current;
      if (!el) return;
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault();
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
  };

  return (
    <div
      ref={wrapRef}
      {...(editing ? {} : drag)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        startEditing();
      }}
      style={{
        left: `${pos.x * 100}%`,
        top: `${pos.y * 100}%`,
        maxWidth: `${(1 - item.x) * widthFactor * 100}%`,
        touchAction: "none",
        // Turns the box with the page, pivoting on its top-left corner.
        transform: rotation ? `rotate(${rotation}deg)` : undefined,
        transformOrigin: "0 0",
      }}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      title={editing ? undefined : "Drag to move • Double-click to edit"}
      className={`group absolute touch-none rounded-sm p-1 ${
        editing ? "cursor-text" : "cursor-grab active:cursor-grabbing"
      } ${active ? "z-10 ring-1 ring-blue-500" : "hover:z-10 hover:ring-1 hover:ring-blue-400"}`}
    >
      <BoxControls active={active} onDelete={() => onDelete(item.id)} label="text" />

      <div
        ref={editRef}
        contentEditable={editing}
        suppressContentEditableWarning
        spellCheck={false}
        role="textbox"
        aria-label="Text"
        aria-multiline="true"
        onPointerDown={(e) => {
          if (editing) e.stopPropagation();
        }}
        onFocus={() => onSelect(item.id)}
        onBlur={() => setEditing(false)}
        onInput={(e) => onChange(item.id, e.currentTarget.innerText)}
        onPaste={handlePaste}
        draggable={false}
        onDragStart={(e) => e.preventDefault()}
        className={`min-h-[1.2em] min-w-[2ch] whitespace-pre-wrap break-words outline-none ${
          editing ? "select-text" : "pointer-events-none select-none"
        }`}
        style={{
          fontFamily: FONT_STACKS[item.fontFamily],
          fontWeight: item.bold ? 700 : 400,
          fontStyle: item.italic ? "italic" : "normal",
          color: item.color,
          fontSize: `${(item.fontSize / pageWidth) * 100}cqw`,
          lineHeight: LINE_HEIGHT,
          paddingInline: `${TEXT_PAD_EM}em`,
        }}
      />

      <ResizeHandle active={active} resize={resize} label="text" />
    </div>
  );
}


/* -------------------------------------------------------------------------- */
/*  Signature box overlay                                                     */
/* -------------------------------------------------------------------------- */

interface SignatureBoxProps {
  label?: string; // "signature" (default) or "image"
  item: SignatureItem;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  widthFactor: number; // base page width / displayed page width
  active: boolean;
  onSelect: (id: number) => void;
  onMove: (id: number, x: number, y: number) => void;
  onResize: (id: number, w: number) => void;
  onDelete: (id: number) => void;
}

function SignatureBox({
  label = "signature",
  item,
  rotation,
  widthFactor,
  active,
  onSelect,
  onMove,
  onResize,
  onDelete,
}: SignatureBoxProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  // Where the box's top-left corner (stored in the page's own frame) appears on screen.
  const pos = toDisplay(item.x, item.y, rotation);

  const drag = useBoxDrag({
    wrapRef,
    x: item.x,
    y: item.y,
    maxX: 1 - item.w,
    maxY: 1 - item.w * item.ratio,
    rotation,
    onSelect: () => onSelect(item.id),
    onMove: (x, y) => onMove(item.id, x, y),
  });

  const resize = useBoxResize({
    wrapRef,
    value: item.w,
    rotation,
    min: MIN_SIGNATURE_WIDTH,
    // Keep the signature inside the page, to the right of and below its top-left corner.
    max: Math.min(1 - item.x, (1 - item.y) / item.ratio),
    onSelect: () => onSelect(item.id),
    onResize: (w) => onResize(item.id, w),
  });

  return (
    <div
      ref={wrapRef}
      {...drag}
      style={{
        left: `${pos.x * 100}%`,
        top: `${pos.y * 100}%`,
        width: `${item.w * widthFactor * 100}%`,
        touchAction: "none",
        // Turns the signature with the page, pivoting on its top-left corner.
        transform: rotation ? `rotate(${rotation}deg)` : undefined,
        transformOrigin: "0 0",
      }}
      className={`group absolute cursor-grab touch-none rounded-sm active:cursor-grabbing ${
        active ? "z-10 ring-1 ring-blue-500" : "hover:z-10 hover:ring-1 hover:ring-blue-400"
      }`}
      
    >
      <BoxControls active={active} onDelete={() => onDelete(item.id)} label={label} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={item.dataUrl}
        alt={label}
        draggable={false}
        className="pointer-events-none block h-auto w-full select-none"
      />
      <ResizeHandle active={active} resize={resize} label={label} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Whiteout box overlay                                                      */
/* -------------------------------------------------------------------------- */

interface WhiteoutBoxProps {
  passThrough?: boolean;
  item: WhiteoutItem;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  widthFactor: number; // base page width / displayed page width
  heightFactor: number; // base page height / displayed page height
  active: boolean;
  onSelect: (id: number) => void;
  onMove: (id: number, x: number, y: number) => void;
  onResize: (id: number, w: number, h: number) => void;
  onDelete: (id: number) => void;
}

function WhiteoutBox({
  passThrough = false,
  item,
  rotation,
  widthFactor,
  heightFactor,
  active,
  onSelect,
  onMove,
  onResize,
  onDelete,
}: WhiteoutBoxProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  // Where the box's top-left corner (stored in the page's own frame) appears on screen.
  const pos = toDisplay(item.x, item.y, rotation);

  const drag = useBoxDrag({
    wrapRef,
    x: item.x,
    y: item.y,
    maxX: 1 - item.w,
    maxY: 1 - item.h,
    rotation,
    onSelect: () => onSelect(item.id),
    onMove: (x, y) => onMove(item.id, x, y),
  });

  const resize = useRectResize({
    wrapRef,
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
    rotation,
    onSelect: () => onSelect(item.id),
    onResize: (w, h) => onResize(item.id, w, h),
  });

  return (
    <div
      ref={wrapRef}
      {...drag}
      style={{
        pointerEvents: passThrough ? "none" : undefined,
        left: `${pos.x * 100}%`,
        top: `${pos.y * 100}%`,
        width: `${item.w * widthFactor * 100}%`,
        height: `${item.h * heightFactor * 100}%`,
        touchAction: "none",
        // Turns the box with the page, pivoting on its top-left corner.
        transform: rotation ? `rotate(${rotation}deg)` : undefined,
        transformOrigin: "0 0",
      }}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      // Solid white fill; the dashed outline only shows while selected or hovered.
      className={`group absolute cursor-grab touch-none bg-white active:cursor-grabbing ${
        active
          ? "outline-dashed outline-1 outline-blue-500"
          : "hover:outline-dashed hover:outline-1 hover:outline-blue-400"
      }`}
    >
      <BoxControls active={active} onDelete={() => onDelete(item.id)} label="whiteout" />
      <ResizeHandle active={active} resize={resize} label="whiteout" />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Native form field overlay                                                 */
/* -------------------------------------------------------------------------- */

interface FormFieldOverlayProps {
  field: FormFieldItem;
  value: string | boolean;
  passThrough: boolean; // true while placing text/whiteouts/signatures, so clicks reach the page
  pageWidth: number; // displayed page width in PDF points, used to scale the font
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  widthFactor: number; // base page width / displayed page width
  heightFactor: number; // base page height / displayed page height
  onChange: (name: string, value: string | boolean) => void;
  onFocus: () => void;
}

// A transparent input sitting exactly over a field of the PDF. It scales with zoom (percent
// sizes and cqw font units) and turns with the page, like the other overlays.
function FormFieldOverlay({
  field,
  value,
  passThrough,
  pageWidth,
  rotation,
  widthFactor,
  heightFactor,
  onChange,
  onFocus,
}: FormFieldOverlayProps) {
  const pos = toDisplay(field.x, field.y, rotation);
  const boxStyle: CSSProperties = {
    pointerEvents: passThrough ? "none" : undefined,
    left: `${pos.x * 100}%`,
    top: `${pos.y * 100}%`,
    width: `${field.w * widthFactor * 100}%`,
    height: `${field.h * heightFactor * 100}%`,
    transform: rotation ? `rotate(${rotation}deg)` : undefined,
    transformOrigin: "0 0",
  };

  if (field.kind === "checkbox") {
    const checked = value === true;
    return (
      <div
        style={boxStyle}
        className="absolute hover:bg-blue-500/10 focus-within:bg-blue-500/10"
      >
        <input
          type="checkbox"
          aria-label={field.name}
          checked={checked}
          onChange={(e) => onChange(field.name, e.target.checked)}
          onFocus={onFocus}
          className="absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none bg-transparent outline-none"
        />
        {checked && (
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full p-[12%] text-neutral-900"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={3}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M5 12.5l4.5 4.5L19 7" />
          </svg>
        )}
      </div>
    );
  }

  const textStyle: CSSProperties = {
    ...boxStyle,
    fontFamily: TEXT_FONT_STACK,
    fontSize: `${(field.fontSize / pageWidth) * 100}cqw`,
    lineHeight: field.multiLine ? LINE_HEIGHT : undefined,
    paddingInline: `${TEXT_PAD_EM}em`,
    textAlign: field.align,
  };
  const textClass =
    "absolute m-0 border-0 bg-transparent text-black outline-none hover:bg-blue-500/10 focus:bg-blue-500/10 focus:ring-1 focus:ring-blue-500";
  const text = typeof value === "string" ? value : "";

  // Multi-line fields get a textarea; everything else is a plain text input.
  return field.multiLine ? (
    <textarea
      aria-label={field.name}
      value={text}
      maxLength={field.maxLen || undefined}
      spellCheck={false}
      onChange={(e) => onChange(field.name, e.target.value)}
      onFocus={onFocus}
      style={textStyle}
      className={`${textClass} resize-none`}
    />
  ) : (
    <input
      type="text"
      aria-label={field.name}
      value={text}
      maxLength={field.maxLen || undefined}
      spellCheck={false}
      onChange={(e) => onChange(field.name, e.target.value)}
      onFocus={onFocus}
      style={textStyle}
      className={textClass}
    />
  );
}

/* -------------------------------------------------------------------------- */
/*  Sticky-note comment pin                                                   */
/* -------------------------------------------------------------------------- */

interface CommentPinProps {
  item: CommentItem;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  active: boolean; // selected = its note card is open
  onSelect: (id: number) => void;
  onChange: (id: number, text: string) => void;
  onMove: (id: number, x: number, y: number) => void;
  onDelete: (id: number) => void;
  onClose: () => void;
}

// A small yellow 💬 pin. Drag it to move it; click it to open or close its note card.
function CommentPin({
  item,
  rotation,
  active,
  onSelect,
  onChange,
  onMove,
  onDelete,
  onClose,
}: CommentPinProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const downRef = useRef<{ x: number; y: number } | null>(null);
  // The pin stays upright; only its position follows the page's rotation.
  const pos = toDisplay(item.x, item.y, rotation);

  const drag = useBoxDrag({
    wrapRef,
    x: item.x,
    y: item.y,
    maxX: 1,
    maxY: 1,
    rotation,
    onSelect: () => {}, // opening is decided on click, so dragging doesn't pop the card open
    onMove: (x, y) => onMove(item.id, x, y),
  });

  const toggle = () => (active ? onClose() : onSelect(item.id));
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  // Put the card on whichever side has room.
  const cardX = pos.x > 0.6 ? "right-0" : "left-0";
  const cardY = pos.y > 0.7 ? "bottom-full mb-2" : "top-full mt-2";

  return (
    <div
      ref={wrapRef}
      {...drag}
      onPointerDown={(e) => {
        downRef.current = { x: e.clientX, y: e.clientY };
        drag.onPointerDown(e);
      }}
      onClick={(e) => {
        e.stopPropagation();
        const d = downRef.current;
        // A click that travelled more than a few pixels was a drag, not a tap.
        if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return;
        toggle();
      }}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          toggle();
        }
      }}
      role="button"
      tabIndex={0}
      aria-label="Comment"
      aria-expanded={active}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      style={{
        left: `${pos.x * 100}%`,
        top: `${pos.y * 100}%`,
        transform: "translate(-50%, -50%)",
        touchAction: "none",
      }}
      className={`absolute cursor-grab touch-none select-none active:cursor-grabbing ${
        active ? "z-30" : "z-20"
      }`}
    >
      <span
        className={`flex h-8 w-8 items-center justify-center rounded-full bg-yellow-300 text-base shadow ${
          active ? "ring-2 ring-blue-500" : "ring-1 ring-yellow-500"
        }`}
      >
        <span aria-hidden="true">💬</span>
      </span>

      {active && (
        <div
          role="dialog"
          aria-label="Comment"
          onPointerDown={stop}
          onPointerMove={stop}
          onPointerUp={stop}
          onClick={stop}
          onDoubleClick={stop}
          className={`absolute z-30 w-56 cursor-default rounded-xl bg-white p-3 text-left shadow-lg ring-1 ring-neutral-200 ${cardX} ${cardY}`}
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-neutral-500">
              Comment
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Delete comment"
                title="Delete comment"
                onClick={() => onDelete(item.id)}
                className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-red-50 hover:text-red-600"
              >
                <TrashIcon className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Close comment"
                title="Close"
                onClick={onClose}
                className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
          </div>
          <textarea
            value={item.text}
            onChange={(e) => onChange(item.id, e.target.value)}
            autoFocus={item.text === ""}
            rows={3}
            placeholder="Add a comment…"
            className="w-full resize-none rounded-lg border border-neutral-300 bg-white p-2 text-sm text-neutral-900 placeholder:text-neutral-400 focus-visible:border-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/30"
          />
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Sidebar thumbnail                                                         */
/* -------------------------------------------------------------------------- */

const THUMB_WIDTH = 112; // CSS pixels

interface PageThumbnailProps {
  page: PDFPageProxy;
  pageNumber: number;
  rotation: number; // the viewer's extra rotation (clockwise degrees)
  active: boolean;
  onClick: () => void;
}

// A small, clickable preview of a page. It only renders once it scrolls into view.
function PageThumbnail({ page, pageNumber, rotation, active, onClick }: PageThumbnailProps) {
  const rootRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  const displayRotation = (page.rotate + rotation) % 360;
  const view = useMemo(
    () => page.getViewport({ scale: 1, rotation: displayRotation }),
    [page, displayRotation],
  );

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Twice the display size keeps the thumbnail sharp on high-density screens.
    const viewport = page.getViewport({
      scale: (THUMB_WIDTH * 2) / view.width,
      rotation: displayRotation,
    });
    const buffer = document.createElement("canvas");
    buffer.width = viewport.width;
    buffer.height = viewport.height;
    const context = buffer.getContext("2d");
    if (!context) return;

    const task = page.render({ canvas: buffer, canvasContext: context, viewport });
    task.promise
      .then(() => {
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        canvas.getContext("2d")?.drawImage(buffer, 0, 0);
      })
      .catch((err: unknown) => {
        if ((err as { name?: string })?.name !== "RenderingCancelledException") {
          console.error(`Failed to render thumbnail ${pageNumber}`, err);
        }
      });

    return () => task.cancel();
  }, [visible, page, pageNumber, view.width, displayRotation]);

  return (
    <button
      ref={rootRef}
      type="button"
      data-page={pageNumber}
      onClick={onClick}
      aria-label={`Go to page ${pageNumber}`}
      aria-current={active ? "page" : undefined}
      className="flex w-full flex-col items-center gap-1 rounded-lg p-1.5 hover:bg-neutral-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
    >
      <span
        className={`block overflow-hidden rounded bg-white shadow-sm ${
          active ? "ring-2 ring-blue-600" : "ring-1 ring-neutral-300"
        }`}
        style={{ width: THUMB_WIDTH }}
      >
        <canvas
          ref={canvasRef}
          className="block h-auto w-full"
          style={{ aspectRatio: `${view.width} / ${view.height}` }}
        />
      </span>
      <span className={`text-xs ${active ? "font-semibold text-blue-700" : "text-neutral-600"}`}>
        {pageNumber}
      </span>
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/*  Page (canvas + overlay layer)                                             */
/* -------------------------------------------------------------------------- */

interface PageViewProps {
  page: PDFPageProxy;
  pageNumber: number;
  texts: TextItem[];
  signatures: SignatureItem[];
  whiteouts: WhiteoutItem[];
  images: ImageItem[];
  formFields: FormFieldItem[];
  formValues: FormValues;
  highlights: SearchHighlight[];
  comments: CommentItem[];
  selectedId: number | null;
  mode: Mode;
  extraRotation: number; // clockwise degrees added to the page's own rotation
  quality: number; // render-resolution multiplier that grows with zoom
  onPlace: (pageIndex: number, fx: number, fy: number, pageAspect: number) => void;
  onDeselect: () => void;
  onSelect: (id: number) => void;
  onChangeText: (id: number, text: string) => void;
  onMoveText: (id: number, x: number, y: number) => void;
  onResizeText: (id: number, fontSize: number) => void;
  onDeleteText: (id: number) => void;
  onMoveSignature: (id: number, x: number, y: number) => void;
  onResizeSignature: (id: number, w: number) => void;
  onDeleteSignature: (id: number) => void;
  onMoveWhiteout: (id: number, x: number, y: number) => void;
  onResizeWhiteout: (id: number, w: number, h: number) => void;
  onDeleteWhiteout: (id: number) => void;
  onMoveImage: (id: number, x: number, y: number) => void;
  onResizeImage: (id: number, w: number) => void;
  onDeleteImage: (id: number) => void;
  onChangeForm: (name: string, value: string | boolean) => void;
  onChangeComment: (id: number, text: string) => void;
  onMoveComment: (id: number, x: number, y: number) => void;
  onDeleteComment: (id: number) => void;
}

function PageView({
  page,
  pageNumber,
  texts,
  signatures,
  whiteouts,
  images,
  formFields,
  formValues,
  highlights,
  comments,
  selectedId,
  mode,
  extraRotation,
  quality,
  onPlace,
  onDeselect,
  onSelect,
  onChangeText,
  onMoveText,
  onResizeText,
  onDeleteText,
  onMoveSignature,
  onResizeSignature,
  onDeleteSignature,
  onMoveWhiteout,
  onResizeWhiteout,
  onDeleteWhiteout,
  onMoveImage,
  onResizeImage,
  onDeleteImage,
  onChangeForm,
  onChangeComment,
  onMoveComment,
  onDeleteComment,
}: PageViewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Displayed rotation = the page's own rotation plus the viewer's extra rotation.
  const displayRotation = (page.rotate + extraRotation) % 360;
  const view = useMemo(
    () => page.getViewport({ scale: 1, rotation: displayRotation }),
    [page, displayRotation],
  );
  const pageWidth = view.width; // displayed page width in PDF points

  // Boxes are stored in the page's own orientation ("base"). These describe that frame.
  const baseView = useMemo(() => page.getViewport({ scale: 1, rotation: page.rotate }), [page]);
  const baseAspect = baseView.height / baseView.width; // base page height / width
  const widthFactor = extraRotation % 180 === 0 ? 1 : 1 / baseAspect; // base width / displayed width
  const heightFactor = extraRotation % 180 === 0 ? 1 : baseAspect; // base height / displayed height

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const viewport = page.getViewport({
      scale: RENDER_SCALE * quality,
      rotation: displayRotation, // (page.rotate + extraRotation) % 360
    });

    // Render off-screen, then copy in one step so zooming or rotating never flashes a blank page.
    const buffer = document.createElement("canvas");
    buffer.width = viewport.width;
    buffer.height = viewport.height;
    const context = buffer.getContext("2d");
    if (!context) return;

    const task = page.render({ canvas: buffer, canvasContext: context, viewport });
    task.promise
      .then(() => {
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        canvas.getContext("2d")?.drawImage(buffer, 0, 0);
      })
      .catch((err: unknown) => {
        if ((err as { name?: string })?.name !== "RenderingCancelledException") {
          console.error(`Failed to render page ${pageNumber}`, err);
        }
      });

    return () => task.cancel();
  }, [page, pageNumber, quality, displayRotation]);

  // Works for mouse clicks and touch taps (a scroll gesture never fires "click").
  const handleLayerClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return; // ignore clicks that land on a box
    if (mode === "none") {
      onDeselect();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    // Click point on screen -> the page's own frame, which is how boxes are stored.
    const base = toBase(
      clamp((e.clientX - rect.left) / rect.width, 0, 1),
      clamp((e.clientY - rect.top) / rect.height, 0, 1),
      extraRotation,
    );
    onPlace(pageNumber - 1, base.x, base.y, baseAspect);
  };

  return (
    <div
      className="relative w-full overflow-visible bg-white shadow-md ring-1 ring-neutral-200"
      style={{ containerType: "inline-size" } as CSSProperties}
    >
      <canvas
        ref={canvasRef}
        aria-label={`Page ${pageNumber}`}
        className="block h-auto w-full"
        style={{ aspectRatio: `${view.width} / ${view.height}` }}
      />
      <div
        onClick={handleLayerClick}
        className={`absolute inset-0 ${mode !== "none" ? "cursor-crosshair" : ""}`}
      >
        {/* Search matches: a soft highlight over the page; clicks pass straight through. */}
        {highlights.map((hit) =>
          hit.rects.map((r, j) => {
            const a = toDisplay(r.x, r.y, extraRotation);
            const b = toDisplay(r.x + r.w, r.y + r.h, extraRotation);
            return (
              <div
                key={`${hit.id}-${j}`}
                aria-hidden="true"
                className={`pointer-events-none absolute rounded-sm mix-blend-multiply ${
                  hit.active ? "bg-orange-400/50 ring-1 ring-orange-500" : "bg-yellow-300/40"
                }`}
                style={{
                  left: `${Math.min(a.x, b.x) * 100}%`,
                  top: `${Math.min(a.y, b.y) * 100}%`,
                  width: `${Math.abs(b.x - a.x) * 100}%`,
                  height: `${Math.abs(b.y - a.y) * 100}%`,
                }}
              />
            );
          }),
        )}
        {/* Native form fields next: every other overlay sits on top of them. */}
        {formFields.map((field) => (
          <FormFieldOverlay
            key={field.key}
            field={field}
            value={formValues[field.name] ?? field.initial}
            passThrough={mode !== "none"}
            pageWidth={pageWidth}
            rotation={extraRotation}
            widthFactor={widthFactor}
            heightFactor={heightFactor}
            onChange={onChangeForm}
            onFocus={onDeselect}
          />
        ))}
        {/* Whiteouts next: signatures and text boxes drawn after them sit on top. */}
        {whiteouts.map((item) => (
          <WhiteoutBox passThrough={mode === "text" || mode === "signature" || mode === "comment"}
            key={item.id}
            item={item}
            rotation={extraRotation}
            widthFactor={widthFactor}
            heightFactor={heightFactor}
            active={item.id === selectedId}
            onSelect={onSelect}
            onMove={onMoveWhiteout}
            onResize={onResizeWhiteout}
            onDelete={onDeleteWhiteout}
          />
        ))}
        {/* Placed pictures: above whiteouts, below signatures and text. */}
        {images.map((item) => (
          <SignatureBox
            key={item.id}
            label="image"
            item={item}
            rotation={extraRotation}
            widthFactor={widthFactor}
            active={item.id === selectedId}
            onSelect={onSelect}
            onMove={onMoveImage}
            onResize={onResizeImage}
            onDelete={onDeleteImage}
          />
        ))}
        {signatures.map((item) => (
          <SignatureBox
            key={item.id}
            item={item}
            rotation={extraRotation}
            widthFactor={widthFactor}
            active={item.id === selectedId}
            onSelect={onSelect}
            onMove={onMoveSignature}
            onResize={onResizeSignature}
            onDelete={onDeleteSignature}
          />
        ))}
        {texts.map((item) => (
          <TextBox
            key={item.id}
            item={item}
            pageWidth={pageWidth}
            rotation={extraRotation}
            widthFactor={widthFactor}
            active={item.id === selectedId}
            onSelect={onSelect}
            onChange={onChangeText}
            onMove={onMoveText}
            onResize={onResizeText}
            onDelete={onDeleteText}
          />
        ))}
        {/* Comment pins sit above everything else (and are never part of the exported page). */}
        {comments.map((item) => (
          <CommentPin
            key={item.id}
            item={item}
            rotation={extraRotation}
            active={item.id === selectedId}
            onSelect={onSelect}
            onChange={onChangeComment}
            onMove={onMoveComment}
            onDelete={onDeleteComment}
            onClose={onDeselect}
          />
        ))}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Modals                                                                    */
/* -------------------------------------------------------------------------- */

const INPUT_CLASS =
  "h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base text-neutral-900 placeholder:text-neutral-400 focus-visible:border-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/30";
const SECONDARY_BTN =
  "inline-flex h-10 items-center rounded-lg border border-neutral-300 bg-white px-4 text-sm font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600";
const PRIMARY_BTN =
  "inline-flex h-10 items-center rounded-lg bg-blue-600 px-5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:cursor-wait disabled:bg-blue-400";

// Icon buttons inside the zoom group, and the standalone rotate button.
const ZOOM_BTN =
  "flex h-7 w-7 items-center justify-center rounded-md text-neutral-700 transition-colors hover:bg-white hover:text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent";
const TOOL_ICON_BTN =
  "inline-flex h-8 w-8 items-center justify-center rounded-lg border border-neutral-300 bg-white text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600";

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      // pointerdown (not click) so a stroke that ends over the backdrop never closes the dialog
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-neutral-900/40 p-4"
    >
      <div className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-6 shadow-xl">
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-neutral-900">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800"
          >
            <CloseIcon className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function SignatureModal({
  initialName,
  onClose,
  onConfirm,
}: {
  initialName: string;
  onClose: () => void;
  onConfirm: (name: string, signature: PendingSignature) => void;
}) {
  const sigRef = useRef<SignatureCanvas>(null);
  const [name, setName] = useState(initialName);
  const [hasInk, setHasInk] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Match the canvas's pixel size to its CSS size so strokes land under the finger.
  // Runs once when the modal mounts.
  useEffect(() => {
    const canvas = sigRef.current?.getCanvas();
    if (!canvas) return;
    const ratio = Math.max(window.devicePixelRatio || 1, 1);
    canvas.width = canvas.offsetWidth * ratio;
    canvas.height = canvas.offsetHeight * ratio;
    canvas.getContext("2d")?.scale(ratio, ratio);
    sigRef.current?.clear();
  }, []);

  const clear = () => {
    sigRef.current?.clear();
    setHasInk(false);
  };

  const handleSubmit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError("Enter the signer's name.");
      return;
    }
    const canvas = sigRef.current?.getCanvas();
    if (!canvas || sigRef.current?.isEmpty()) {
      setFormError("Draw your signature in the box.");
      return;
    }
    const result = trimSignature(canvas);
    if (!result) {
      setFormError("Draw your signature in the box.");
      return;
    }
    onConfirm(trimmedName, result);
  };

  return (
    <Modal title="Add signature" onClose={onClose}>
      <form onSubmit={handleSubmit} noValidate>
        <label htmlFor="signer-name" className="mb-1.5 block text-sm font-medium text-neutral-700">
          Signer name
        </label>
        <input
          id="signer-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="name"
          placeholder="Full name"
          className={INPUT_CLASS}
        />

        <div className="mb-1.5 mt-5 flex items-center justify-between">
          <span className="text-sm font-medium text-neutral-700">Signature</span>
          <button
            type="button"
            onClick={clear}
            className="text-sm font-medium text-blue-600 hover:text-blue-700"
          >
            Clear
          </button>
        </div>
        <div
          className="relative h-48 w-full rounded-lg border border-neutral-300 bg-white"
          style={{ touchAction: "none" }}
        >
          {!hasInk && (
            <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-neutral-400">
              Draw your signature here
            </span>
          )}
          <SignatureCanvas
            ref={sigRef}
            penColor="#111827"
            clearOnResize={false}
            onBegin={() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); setHasInk(true); }}
            canvasProps={{
              className: "absolute inset-0 h-full w-full cursor-crosshair touch-none",
              style: { touchAction: "none" },
            }}
          />
        </div>

        {formError && (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {formError}
          </p>
        )}

        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className={SECONDARY_BTN}>
            Cancel
          </button>
          <button type="submit" className={PRIMARY_BTN}>
            Place signature
          </button>
        </div>
      </form>
    </Modal>
  );
}

function FinishModal({
  initialName,
  busy,
  onClose,
  onConfirm,
}: {
  initialName: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (name: string) => void;
}) {
  const [name, setName] = useState(initialName);
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError("Enter the signer's name.");
      return;
    }
    onConfirm(trimmed);
  };

  return (
    <Modal title="Finish & Download" onClose={onClose}>
      <form onSubmit={handleSubmit} noValidate>
        <p className="mb-4 text-sm text-neutral-500">
          Your text and signatures will be added to the PDF, followed by a Certificate of Completion page.
        </p>
        <label htmlFor="finish-name" className="mb-1.5 block text-sm font-medium text-neutral-700">
          Signer name
        </label>
        <input
          id="finish-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="name"
          placeholder="Full name"
          className={INPUT_CLASS}
        />
        {formError && (
          <p role="alert" className="mt-3 text-sm text-red-600">
            {formError}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" onClick={onClose} className={SECONDARY_BTN}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className={PRIMARY_BTN}>
            {busy ? "Preparing…" : "Download PDF"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */
/*  Main component                                                            */
/* -------------------------------------------------------------------------- */

export default function PdfViewer() {
  const [pages, setPages] = useState<PDFPageProxy[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [docKey, setDocKey] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // __PASSWORD_PDF_SUPPORT__
  const [passwordPrompt, setPasswordPrompt] = useState<{
    name: string;
    bytes: Uint8Array;
    incorrect: boolean;
  } | null>(null);
  const [passwordInput, setPasswordInput] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [texts, setTexts] = useState<TextItem[]>([]);
  const [signatures, setSignatures] = useState<SignatureItem[]>([]);
  const [whiteouts, setWhiteouts] = useState<WhiteoutItem[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [images, setImages] = useState<ImageItem[]>([]);
  const [formFields, setFormFields] = useState<FormFieldItem[]>([]);
  const [formValues, setFormValues] = useState<FormValues>({});
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>("none");

  const [zoom, setZoom] = useState(100); // percent
  const [zoomDraft, setZoomDraft] = useState<string | null>(null); // text while typing a zoom value
  const [extraRotation, setExtraRotation] = useState(0); // clockwise degrees added to every page

  const [signerName, setSignerName] = useState("");
  const [pendingSignature, setPendingSignature] = useState<PendingSignature | null>(null);
  const [signatureOpen, setSignatureOpen] = useState(false);
  const [finishOpen, setFinishOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false); // the "Export As" dropdown
  const [notice, setNotice] = useState<string | null>(null); // brief confirmation banner
  const [addingPage, setAddingPage] = useState(false); // while "+ Page" is working

  const [sidebarOpen, setSidebarOpen] = useState(false); // page thumbnail sidebar
  const [currentPage, setCurrentPage] = useState(1); // 1-based, follows the scroll position
  const [pageDraft, setPageDraft] = useState<string | null>(null); // text while typing a page number
  const [headerH, setHeaderH] = useState(0); // height of the sticky header, in px

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [activeMatch, setActiveMatch] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const scanInputRef = useRef<HTMLInputElement>(null); // Scan to PDF (new document)
  const scanAppendInputRef = useRef<HTMLInputElement>(null); // + Scan Page (add to open PDF)
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  // Remembers where the reader was, so zooming/rotating keeps the same spot in view.
  const anchorRef = useRef<{ top: number; left: number; until: number } | null>(null);
  const loadIdRef = useRef(0);
  const nextIdRef = useRef(1); // simple counter: shared by text boxes and signatures
  // Untouched copy of the uploaded file, used by pdf-lib when exporting.
  const originalBytesRef = useRef<Uint8Array | null>(null);

  const headerRef = useRef<HTMLElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]); // one wrapper per page, for scrolling
  const textIndexRef = useRef<Map<number, PageTextIndex>>(new Map()); // cached text per page
  const headerHRef = useRef(0);
  const rotationRef = useRef(0);
  const noticeTimerRef = useRef(0);

  // Invalidate any in-flight load (and stop the banner timer) when unmounting.
  useEffect(() => {
    return () => {
      loadIdRef.current += 1;
      window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  /* ----------------------------- File loading ----------------------------- */

  const openPicker = () => inputRef.current?.click();

  
  // __CAPACITOR_PDF_BRIDGE__
  useEffect(() => {
    const loadFromNative = async () => {
      try {
        const cap = (window as unknown as {
          Capacitor?: { Plugins?: { PdfIntent?: { getPendingPdf?: () => Promise<{ name?: string; base64?: string }> } } };
        }).Capacitor;
        const res = await cap?.Plugins?.PdfIntent?.getPendingPdf?.();
        if (res?.base64) {
          const bin = atob(res.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          void openPdf(res.name || "document.pdf", async () => bytes);
        }
      } catch (err) {
        console.error("Native PDF load failed:", err);
      }
    };
    void loadFromNative();
    const onNativePdf = () => { void loadFromNative(); };
    window.addEventListener("capacitor-pdf-ready", onNativePdf);
    return () => window.removeEventListener("capacitor-pdf-ready", onNativePdf);
  }, []);

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = ""; // allow re-selecting the same file later
    if (!file) return;

    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      setError("Please choose a PDF file.");
      return;
    }

    void openPdf(file.name, async () => new Uint8Array(await file.arrayBuffer()));
  }

  useEffect(() => {
    const lq = (window as unknown as {
      launchQueue?: { setConsumer: (cb: (params: { files?: Array<{ getFile: () => Promise<File> }> }) => void) => void };
    }).launchQueue;
    if (!lq) return;
    lq.setConsumer(async (params) => {
      const handle = params.files?.[0];
      if (!handle) return;
      const file = await handle.getFile();
      void openPdf(file.name, async () => new Uint8Array(await file.arrayBuffer()));
    });
  }, []);

  // New Blank PDF: a single US Letter page, opened exactly like an uploaded file.
  const createBlankPdf = () => {
    void openPdf("Untitled.pdf", async () => {
      const doc = await PDFDocument.create();
      doc.addPage(BLANK_PAGE_SIZE);
      return doc.save();
    });
  };

  // The one path every PDF goes through, whether it was uploaded or created blank.
  async function openPdf(name: string, getBytes: () => Promise<Uint8Array>, password?: string) {
    const loadId = ++loadIdRef.current;
    setLoading(true);
    setError(null);
    let cachedOriginal: Uint8Array | null = null;

    try {
      // Imported on demand so pdfjs-dist never runs during server rendering.
      const pdfjs = await import("pdfjs-dist");

      // Worker URL is built from the installed version so the two never drift apart.
      pdfjs.GlobalWorkerOptions.workerSrc = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${pdfjs.version}/build/pdf.worker.min.mjs`;

      const original = await getBytes();
      cachedOriginal = original;
      // pdf.js transfers the buffer it is given to its worker (leaving it empty),
      // so hand it a copy and keep `original` intact for pdf-lib.
      const doc = await pdfjs.getDocument({
        data: original.slice(),
        ...(password !== undefined ? { password } : {}),
      }).promise;
      const loadedPages = await Promise.all(
        Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)),
      );

      // Detect fillable text boxes and checkboxes (widget annotations) on every page.
      const fields = (await Promise.all(loadedPages.map((p, i) => readFormFields(p, i)))).flat();

      if (loadId !== loadIdRef.current) return; // a newer upload superseded this one

      let usableBytes = original;
      if (password !== undefined) {
        // Rasterize decrypted pages into a clean unencrypted PDF so signing & saving works seamlessly.
        const unlockedDoc = await PDFDocument.create();
        for (const p of loadedPages) {
          const vp = p.getViewport({ scale: 2, rotation: p.rotate });
          const c = document.createElement("canvas");
          c.width = vp.width;
          c.height = vp.height;
          const ctx = c.getContext("2d");
          if (ctx) {
            await p.render({ canvas: c, canvasContext: ctx, viewport: vp }).promise;
            const jpgBytes = await fetch(c.toDataURL("image/jpeg", 0.92)).then((r) => r.arrayBuffer());
            const img = await unlockedDoc.embedJpg(jpgBytes);
            const baseVp = p.getViewport({ scale: 1, rotation: p.rotate });
            const newPage = unlockedDoc.addPage([baseVp.width, baseVp.height]);
            newPage.drawImage(img, { x: 0, y: 0, width: baseVp.width, height: baseVp.height });
          }
        }
        usableBytes = await unlockedDoc.save();
      }

      setPasswordPrompt(null);
      setPasswordInput("");
      setShowPassword(false);
      originalBytesRef.current = usableBytes;
      setPages(loadedPages);
      setFileName(name);
      setDocKey(loadId);
      setTexts([]);
      setSignatures([]);
      setWhiteouts([]);
      setComments([]);
      setImages([]);
      setFormFields(fields);
      setFormValues({});
      setPendingSignature(null);
      setSelectedId(null);
      setMode("none");
      setExtraRotation(0);
      setCurrentPage(1);
      textIndexRef.current = new Map();
    } catch (err) {
      if (loadId !== loadIdRef.current) return;
      if ((err as { name?: string })?.name === "PasswordException" && cachedOriginal) {
        setLoading(false);
        setPasswordPrompt({
          name,
          bytes: cachedOriginal,
          incorrect: (err as { code?: number })?.code === 2,
        });
        return;
      }
      console.error(err);
      setError("Couldn't open that PDF. It may be corrupted or password-protected.");
    } finally {
      if (loadId === loadIdRef.current) setLoading(false);
    }
  }

  /* ---------------------------- Box handlers ---------------------------- */

  const selectItem = useCallback((id: number) => {
    setSelectedId(id);
    setTexts((prev) => pruneEmpty(prev, id));
  }, []);

  const deselect = useCallback(() => {
    setSelectedId(null);
    setTexts((prev) => pruneEmpty(prev, null));
  }, []);

  const placeItem = useCallback(
    (page: number, fx: number, fy: number, pageAspect: number) => {
      const id = nextIdRef.current++;

      if (mode === "text") {
        const x = clamp(fx, 0, 0.95);
        const y = clamp(fy, 0, 0.97);
        setTexts((prev) => [
          ...pruneEmpty(prev, id),
          {
            id,
            page,
            x,
            y,
            text: "",
            fontSize: DEFAULT_FONT_SIZE,
            color: "#000000",
            fontFamily: "sans",
            bold: false,
            italic: false,
            fresh: true,
          },
        ]);
        setSelectedId(id);
        setMode("none"); // one box per activation; click Add Text again for another
        return;
      }

      if (mode === "comment") {
        // The pin is centred on the click/tap point; its note card opens straight away.
        setComments((prev) => [...prev, { id, page, x: clamp(fx, 0, 1), y: clamp(fy, 0, 1), text: "" }]);
        setTexts((prev) => pruneEmpty(prev, null));
        setSelectedId(id);
        setMode("none"); // one pin per activation; click Comment again for another
        return;
      }

      if (mode === "whiteout") {
        const w = DEFAULT_WHITEOUT_W;
        const h = DEFAULT_WHITEOUT_H;
        // Centre the rectangle on the click/tap point, keeping it inside the page.
        const x = clamp(fx - w / 2, 0, Math.max(0, 1 - w));
        const y = clamp(fy - h / 2, 0, Math.max(0, 1 - h));
        setWhiteouts((prev) => [...prev, { id, page, x, y, w, h }]);
        setTexts((prev) => pruneEmpty(prev, null));
        setSelectedId(id);
        setMode("none"); // one rectangle per activation; click Whiteout again for another
        return;
      }

      if (mode === "signature" && pendingSignature) {
        const w = SIGNATURE_WIDTH;
        const ratio = pendingSignature.aspect / pageAspect;
        const h = w * ratio;
        // Centre the signature on the click/tap point, keeping it inside the page.
        const x = clamp(fx - w / 2, 0, Math.max(0, 1 - w));
        const y = clamp(fy - h / 2, 0, Math.max(0, 1 - h));
        setSignatures((prev) => [...prev, { id, page, x, y, w, ratio, dataUrl: pendingSignature.dataUrl }]);
        setTexts((prev) => pruneEmpty(prev, null));
        setSelectedId(id);
        setPendingSignature(null);
        setMode("none");
      }
    },
    [mode, pendingSignature],
  );

  const changeText = useCallback((id: number, text: string) => {
    setTexts((prev) => prev.map((i) => (i.id === id ? { ...i, text, fresh: false } : i)));
  }, []);

  const moveText = useCallback((id: number, x: number, y: number) => {
    setTexts((prev) => prev.map((i) => (i.id === id ? { ...i, x, y } : i)));
  }, []);

  const resizeText = useCallback((id: number, fontSize: number) => {
    const next = clamp(fontSize, MIN_FONT_SIZE, MAX_FONT_SIZE);
    setTexts((prev) => prev.map((i) => (i.id === id ? { ...i, fontSize: next } : i)));
  }, []);

  // Font family, bold, italic and colour for a text box (the formatting bar uses this).
  const updateTextStyle = useCallback(
    (
      id: number,
      patch: Partial<Pick<TextItem, "color" | "fontFamily" | "bold" | "italic">>,
    ) => {
      setTexts((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));
    },
    [],
  );

  const deleteText = useCallback((id: number) => {
    setTexts((prev) => prev.filter((i) => i.id !== id));
    setSelectedId((cur) => (cur === id ? null : cur));
  }, []);

  const moveSignature = useCallback((id: number, x: number, y: number) => {
    setSignatures((prev) => prev.map((i) => (i.id === id ? { ...i, x, y } : i)));
  }, []);

  const resizeSignature = useCallback((id: number, w: number) => {
    setSignatures((prev) => prev.map((i) => (i.id === id ? { ...i, w } : i)));
  }, []);

  const deleteSignature = useCallback((id: number) => {
    setSignatures((prev) => prev.filter((i) => i.id !== id));
    setSelectedId((cur) => (cur === id ? null : cur));
  }, []);

  const moveWhiteout = useCallback((id: number, x: number, y: number) => {
    setWhiteouts((prev) => prev.map((i) => (i.id === id ? { ...i, x, y } : i)));
  }, []);

  const resizeWhiteout = useCallback((id: number, w: number, h: number) => {
    setWhiteouts((prev) => prev.map((i) => (i.id === id ? { ...i, w, h } : i)));
  }, []);

  const deleteWhiteout = useCallback((id: number) => {
    setWhiteouts((prev) => prev.filter((i) => i.id !== id));
    setSelectedId((cur) => (cur === id ? null : cur));
  }, []);

  const changeComment = useCallback((id: number, text: string) => {
    setComments((prev) => prev.map((i) => (i.id === id ? { ...i, text } : i)));
  }, []);

  const moveComment = useCallback((id: number, x: number, y: number) => {
    setComments((prev) => prev.map((i) => (i.id === id ? { ...i, x, y } : i)));
  }, []);

  const deleteComment = useCallback((id: number) => {
    setComments((prev) => prev.filter((i) => i.id !== id));
    setSelectedId((cur) => (cur === id ? null : cur));
  }, []);

  const moveImage = useCallback((id: number, x: number, y: number) => {
    setImages((prev) => prev.map((i) => (i.id === id ? { ...i, x, y } : i)));
  }, []);

  const resizeImage = useCallback((id: number, w: number) => {
    setImages((prev) => prev.map((i) => (i.id === id ? { ...i, w } : i)));
  }, []);

  const deleteImage = useCallback((id: number) => {
    setImages((prev) => prev.filter((i) => i.id !== id));
    setSelectedId((cur) => (cur === id ? null : cur));
  }, []);

  const changeForm = useCallback((name: string, value: string | boolean) => {
    setFormValues((prev) => ({ ...prev, [name]: value }));
  }, []);

  /* ------------------------------ Toolbar actions ------------------------------ */

  const toggleAddText = () => {
    if (mode !== "text") {
      deselect();
      setPendingSignature(null);
      setMode("text");
    } else {
      setMode("none");
    }
  };

  const toggleWhiteout = () => {
    if (mode !== "whiteout") {
      deselect();
      setPendingSignature(null);
      setMode("whiteout");
    } else {
      setMode("none");
    }
  };

  const toggleComment = () => {
    if (mode !== "comment") {
      deselect();
      setPendingSignature(null);
      setMode("comment");
    } else {
      setMode("none");
    }
  };

  const openSignatureModal = () => {
    setMode("none");
    deselect();
    setSignatureOpen(true);
  };

  const closeSignatureModal = useCallback(() => setSignatureOpen(false), []);
  const closeFinishModal = useCallback(() => setFinishOpen(false), []);

  const confirmSignature = (name: string, signature: PendingSignature) => {
    setSignerName(name);
    setPendingSignature(signature);
    setSignatureOpen(false);
    setMode("signature");
  };

  /* ------------------------------ Zoom & rotate ------------------------------ */

  // Remember the current scroll position (as a fraction of the content) for the next ~0.4s,
  // while the page sizes animate. The ResizeObserver below applies it as the sizes change.
  const anchorScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    anchorRef.current = {
      top: el.scrollTop / Math.max(1, el.scrollHeight),
      left: el.scrollLeft / Math.max(1, el.scrollWidth),
      until: performance.now() + 400,
    };
  };

  const applyZoom = (value: number) => {
    const next = clamp(Math.round(value), ZOOM_MIN, ZOOM_MAX);
    if (next === zoom) return;
    anchorScroll();
    setZoom(next);
  };

  const zoomOut = () => applyZoom(Math.ceil(zoom / ZOOM_STEP) * ZOOM_STEP - ZOOM_STEP);
  const zoomIn = () => applyZoom(Math.floor(zoom / ZOOM_STEP) * ZOOM_STEP + ZOOM_STEP);

  // 100% already fits the full page width inside the viewport (capped at the original max-w-3xl).
  const fitToPage = () => {
    anchorScroll();
    if (anchorRef.current) anchorRef.current.left = 0;
    setZoom(typeof window !== "undefined" && window.innerWidth < 640 ? 70 : 100);
  };

  const commitZoomDraft = () => {
    if (zoomDraft === null) return;
    const n = parseInt(zoomDraft.replace(/[^\d]/g, ""), 10);
    if (Number.isFinite(n)) applyZoom(n);
    setZoomDraft(null);
  };

  // Each click turns the view 90° counter-clockwise: 0 → 270 → 180 → 90 → 0.
  const rotateCcw = () => {
    anchorScroll();
    setExtraRotation((r) => (r + 270) % 360);
  };

  /* ------------------------------ Images ------------------------------ */

  const openImagePicker = () => {
    setMode("none");
    deselect();
    imageInputRef.current?.click();
  };

  // Add Image: converts the chosen picture to PNG and drops it in the middle of whatever part of
  // the current page is on screen.
  async function handleImageFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = ""; // allow choosing the same file again
    if (!file) return;

    if (!/^image\/(png|jpe?g|webp)$/i.test(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name)) {
      setError("Please choose a PNG, JPG or WebP image.");
      return;
    }

    const pageIndex = clamp(currentPage - 1, 0, Math.max(0, pages.length - 1));
    const page = pages[pageIndex];
    if (!page) return;

    setError(null);
    try {
      const prepared = await prepareImage(file);
      const baseView = page.getViewport({ scale: 1, rotation: page.rotate });
      const pageAspect = baseView.height / baseView.width;

      // Vertical centre of the visible part of that page (the page's centre if it isn't on screen).
      let cy = 0.5;
      const scroller = scrollRef.current;
      const pageEl = pageRefs.current[pageIndex];
      if (scroller && pageEl) {
        const sr = scroller.getBoundingClientRect();
        const pr = pageEl.getBoundingClientRect();
        const top = Math.max(pr.top, sr.top + headerHRef.current);
        const bottom = Math.min(pr.bottom, sr.bottom);
        if (bottom > top) cy = clamp(((top + bottom) / 2 - pr.top) / pr.height, 0, 1);
      }
      const centre = toBase(0.5, cy, extraRotation);

      const ratio = prepared.aspect / pageAspect;
      const w = Math.min(DEFAULT_IMAGE_WIDTH, 0.8 / ratio); // keep tall pictures inside the page
      const h = w * ratio;
      const x = clamp(centre.x - w / 2, 0, Math.max(0, 1 - w));
      const y = clamp(centre.y - h / 2, 0, Math.max(0, 1 - h));

      const id = nextIdRef.current++;
      setImages((prev) => [...prev, { id, page: pageIndex, x, y, w, ratio, dataUrl: prepared.dataUrl }]);
      setTexts((prev) => pruneEmpty(prev, null));
      setSelectedId(id);
    } catch (err) {
      console.error(err);
      setError("Couldn't open that image. Try a different PNG, JPG or WebP file.");
    }
  }

  // Export As: renders the current page (with every edit) to a canvas and downloads it.
  async function exportPageImage(format: "jpeg" | "png") {
    const pageIndex = clamp(currentPage - 1, 0, Math.max(0, pages.length - 1));
    const page = pages[pageIndex];
    if (!page) return;

    setExporting(true);
    setError(null);
    try {
      const canvas = await renderPageImage({
        page,
        extraRotation,
        texts: texts.filter((t) => t.page === pageIndex && t.text.trim() !== ""),
        signatures: signatures.filter((t) => t.page === pageIndex),
        whiteouts: whiteouts.filter((t) => t.page === pageIndex),
        placedImages: images.filter((t) => t.page === pageIndex),
        formFields: formFields.filter((t) => t.page === pageIndex),
        formValues,
      });

      const mime = format === "jpeg" ? "image/jpeg" : "image/png";
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, mime, format === "jpeg" ? 0.92 : undefined),
      );
      if (!blob) throw new Error("The image couldn't be encoded");

      const base = (fileName ?? "document").replace(/\.pdf$/i, "");
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${base}-page-${pageIndex + 1}.${format === "jpeg" ? "jpg" : "png"}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      console.error(err);
      setError("Couldn't export that page as an image. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  const handleExportImage = (format: "jpeg" | "png") => {
    setExportMenuOpen(false);
    setMode("none");
    deselect();
    void exportPageImage(format);
  };

  /* ------------------------------ Scan to PDF ------------------------------ */

  const openScanPicker = () => scanInputRef.current?.click();
  const openScanAppendPicker = () => {
    setMode("none");
    deselect();
    scanAppendInputRef.current?.click();
  };

  // Scan to PDF: one page per photo, opened exactly like an uploaded file.
  async function handleScanNew(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const chosen = Array.from(input.files ?? []);
    input.value = ""; // allow choosing the same photo again
    if (chosen.length === 0) return;

    const files = chosen.filter(isImageFile);
    if (files.length === 0) {
      setError("Please choose one or more photos.");
      return;
    }

    setError(null);
    setLoading(true);
    let bytes: Uint8Array;
    try {
      const doc = await PDFDocument.create();
      await appendScansToDoc(doc, files);
      bytes = await doc.save();
    } catch (err) {
      console.error(err);
      setError("Couldn't turn those photos into a PDF. Try JPG or PNG photos.");
      setLoading(false);
      return;
    }
    await openPdf("Scanned-Document.pdf", async () => bytes);
  }

  // + Scan Page: scans the chosen photo(s) onto new pages at the end of the open PDF. Overlays
  // are stored by page number, so everything already placed stays where it is.
  async function handleScanAppend(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const chosen = Array.from(input.files ?? []);
    input.value = "";
    if (chosen.length === 0) return;

    const files = chosen.filter(isImageFile);
    if (files.length === 0) {
      setError("Please choose one or more photos.");
      return;
    }

    const bytes = originalBytesRef.current;
    if (!bytes || addingPage || loading) return;

    setAddingPage(true);
    setError(null);
    try {
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
      const firstNew = doc.getPageCount() + 1;
      await appendScansToDoc(doc, files);
      const updated = await doc.save({ updateFieldAppearances: false });

      const pdfjs = await import("pdfjs-dist");
      const loaded = await pdfjs.getDocument({ data: updated.slice() }).promise;
      const loadedPages = await Promise.all(
        Array.from({ length: loaded.numPages }, (_, i) => loaded.getPage(i + 1)),
      );
      const fields = (await Promise.all(loadedPages.map((p, i) => readFormFields(p, i)))).flat();

      originalBytesRef.current = updated;
      setPages(loadedPages);
      setFormFields(fields);
      textIndexRef.current = new Map();

      window.setTimeout(() => scrollToPage(firstNew), 150);
    } catch (err) {
      console.error(err);
      setError("Couldn't add that scan. Try a JPG or PNG photo.");
    } finally {
      setAddingPage(false);
    }
  }

  /* ------------------------------ Gmail ------------------------------ */

  // Downloads the stamped PDF (as Save PDF builds it) under the original name.
  async function downloadForGmail(base: string) {
    const bytes = originalBytesRef.current;
    if (!bytes) return;

    setExporting(true);
    setError(null);
    try {
      const out = await buildSignedPdf({
        bytes,
        texts: texts.filter((t) => t.text.trim() !== ""),
        signatures,
        whiteouts,
        placedImages: images,
        formValues,
        extraRotation,
      });

      const blob = new Blob([out as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${base}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      showNotice(`Saved ${base}.pdf to your Downloads. Drag it into the Gmail window to attach it.`);
    } catch (err) {
      console.error(err);
      setError("Couldn't prepare the PDF for Gmail. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  // Gmail can't be handed a file from a web page, so: save the PDF, open a fresh compose window,
  // and let the user drag the file in.
  const handleGmail = () => {
    setMode("none");
    deselect();
    const base = (fileName ?? "document").replace(/\.pdf$/i, "");
    // Opened first, straight from the click, so pop-up blockers allow it.
    window.open(
      `https://mail.google.com/mail/?view=cm&fs=1&su=${encodeURIComponent(base)}`,
      "_blank",
      "noopener,noreferrer",
    );
    void downloadForGmail(base);
  };

  /* ------------------------ Pages, compression & notices ------------------------ */

  // Shows a short confirmation banner in the header, then hides it again.
  const showNotice = (message: string) => {
    window.clearTimeout(noticeTimerRef.current);
    setNotice(message);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 8_000);
  };

  // + Page: appends a blank US Letter page to the open PDF and reloads the page list. Overlays
  // (text, images, whiteouts, signatures, comments, form entries) are stored by page number, so
  // they stay exactly where they are.
  async function appendBlankPage() {
    const bytes = originalBytesRef.current;
    if (!bytes || addingPage || loading) return;

    setAddingPage(true);
    setError(null);
    try {
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
      doc.addPage(BLANK_PAGE_SIZE);
      const updated = await doc.save({ updateFieldAppearances: false });

      const pdfjs = await import("pdfjs-dist");
      const loaded = await pdfjs.getDocument({ data: updated.slice() }).promise;
      const loadedPages = await Promise.all(
        Array.from({ length: loaded.numPages }, (_, i) => loaded.getPage(i + 1)),
      );
      const fields = (await Promise.all(loadedPages.map((p, i) => readFormFields(p, i)))).flat();

      originalBytesRef.current = updated;
      setPages(loadedPages);
      setFormFields(fields);
      textIndexRef.current = new Map();

      // Bring the new page into view once it has been laid out.
      const last = loadedPages.length;
      window.setTimeout(() => scrollToPage(last), 150);
    } catch (err) {
      console.error(err);
      setError("Couldn't add a blank page. Please try again.");
    } finally {
      setAddingPage(false);
    }
  }

  const handleAddPage = () => {
    setMode("none");
    deselect();
    void appendBlankPage();
  };

  // Compress & Download PDF: stamps every edit (as Save PDF does, no Certificate page), turns each
  // page into a JPEG and rebuilds a smaller PDF from those images.
  async function compressPdf() {
    const bytes = originalBytesRef.current;
    if (!bytes) return;

    setExporting(true);
    setError(null);
    try {
      const stamped = await buildSignedPdf({
        bytes,
        texts: texts.filter((t) => t.text.trim() !== ""),
        signatures,
        whiteouts,
        placedImages: images,
        formValues,
        extraRotation,
      });

      const pdfjs = await import("pdfjs-dist");
      const source = await pdfjs.getDocument({ data: stamped.slice() }).promise;
      const compressed = await PDFDocument.create();

      for (let n = 1; n <= source.numPages; n++) {
        const page = await source.getPage(n);
        const size = page.getViewport({ scale: 1 }); // page size in PDF points
        const viewport = page.getViewport({ scale: COMPRESS_SCALE });

        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas isn't available");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvas,
          canvasContext: ctx,
          viewport,
          annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS, // include filled-in form fields
        }).promise;

        const jpeg = await compressed.embedJpg(canvas.toDataURL("image/jpeg", COMPRESS_QUALITY));
        const out = compressed.addPage([size.width, size.height]);
        out.drawImage(jpeg, { x: 0, y: 0, width: size.width, height: size.height });

        // Free the pixels before the next page.
        canvas.width = 0;
        canvas.height = 0;
        page.cleanup();
      }

      const result = await compressed.save({ useObjectStreams: true });

      const blob = new Blob([result as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const base = (fileName ?? "document").replace(/\.pdf$/i, "");
      const link = document.createElement("a");
      link.href = url;
      link.download = `${base}-compressed.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      const note = result.length >= stamped.length ? " (not smaller — this file was already compact)" : "";
      showNotice(`Compressed PDF: ${formatBytes(stamped.length)} → ${formatBytes(result.length)}${note}`);
    } catch (err) {
      console.error(err);
      setError("Couldn't compress the PDF. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  const handleCompress = () => {
    setExportMenuOpen(false);
    setMode("none");
    deselect();
    void compressPdf();
  };

  /* ------------------------------ Finish & download ------------------------------ */

  // `name` = signer name for Finish & Download (adds the Certificate page);
  // `null` = plain Save PDF (no signer name, no Certificate page).
  async function exportPdf(name: string | null) {
    const bytes = originalBytesRef.current;
    if (!bytes) return;

    setExporting(true);
    setError(null);
    try {
      const out = await buildSignedPdf({
        bytes,
        texts: texts.filter((t) => t.text.trim() !== ""),
        signatures,
        whiteouts,
        comments,
        placedImages: images,
        formValues,
        extraRotation,
        certificate:
          name === null
            ? undefined
            : { signerName: name, documentId: createUuid(), completedAt: new Date() },
      });

      const blob = new Blob([out as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const base = (fileName ?? "document").replace(/\.pdf$/i, "");
      const link = document.createElement("a");
      link.href = url;
      link.download = `${base}-${name === null ? "edited" : "signed"}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      if (name !== null) setSignerName(name);
      setFinishOpen(false);
    } catch (err) {
      console.error(err);
      setFinishOpen(false);
      setError("Couldn't create the signed PDF. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  // Save PDF: download right away, no signer-name modal, no Certificate page.
  const handleSave = () => {
    setMode("none");
    deselect();
    void exportPdf(null);
  };

  // Print: builds the same stamped PDF as Save PDF (text, signatures, rotation; no Certificate
  // page), loads it into a hidden iframe and opens the native print dialog.
  async function printPdf() {
    const bytes = originalBytesRef.current;
    if (!bytes) return;

    setExporting(true);
    setError(null);
    try {
      const out = await buildSignedPdf({
        bytes,
        texts: texts.filter((t) => t.text.trim() !== ""),
        signatures,
        whiteouts,
        placedImages: images,
        formValues,
        extraRotation,
      });

      const blob = new Blob([out as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);

      // Last resort when the browser can't print from an iframe (e.g. some mobile browsers).
      const openInTab = () => {
        const w = window.open(url, "_blank");
        if (!w) {
          setError("Couldn't open the print dialog. Use Save PDF, then print the downloaded file.");
        }
      };

      if (/Android/i.test(navigator.userAgent) && typeof navigator.share === "function") {
        const printFile = new File([out as BlobPart], `${(fileName ?? "document").replace(/\.pdf$/i, "")}.pdf`, { type: "application/pdf" });
        if (typeof navigator.canShare !== "function" || navigator.canShare({ files: [printFile] })) {
          try {
            await navigator.share({ files: [printFile], title: printFile.name });
            URL.revokeObjectURL(url);
            return;
          } catch (err) {
            if ((err as { name?: string })?.name === "AbortError") {
              URL.revokeObjectURL(url);
              return;
            }
          }
        }
      }

      const iframe = document.createElement("iframe");
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;
      // Off-screen but still laid out; display:none can make some browsers print a blank page.
      iframe.style.cssText =
        "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;";

      let loaded = false;
      let fallbackTimer = 0;
      const cleanup = () => {
        window.clearTimeout(fallbackTimer);
        iframe.remove();
        URL.revokeObjectURL(url);
      };

      iframe.onload = () => {
        if (loaded) return;
        loaded = true;
        window.clearTimeout(fallbackTimer);
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } catch (err) {
          console.error(err);
          openInTab();
        }
        // Keep the blob alive while the print preview is open.
        window.setTimeout(cleanup, 120_000);
      };

      // If the iframe never finishes loading the PDF, fall back to opening it in a new tab.
      fallbackTimer = window.setTimeout(() => {
        if (loaded) return;
        loaded = true;
        openInTab();
        window.setTimeout(cleanup, 120_000);
      }, 5_000);

      iframe.src = url;
      document.body.appendChild(iframe);
    } catch (err) {
      console.error(err);
      setError("Couldn't prepare the PDF for printing. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  const handlePrint = () => {
    setMode("none");
    deselect();
    void printPdf();
  };

  // Share: builds the same clean PDF as Save PDF and opens the system share sheet with it.
  // Where file sharing isn't supported (most desktop browsers) it downloads the PDF instead.
  async function sharePdf() {
    const bytes = originalBytesRef.current;
    if (!bytes) return;

    setExporting(true);
    setError(null);
    try {
      const out = await buildSignedPdf({
        bytes,
        texts: texts.filter((t) => t.text.trim() !== ""),
        signatures,
        whiteouts,
        placedImages: images,
        formValues,
        extraRotation,
      });

      const filename = `${(fileName ?? "document").replace(/\.pdf$/i, "")}-edited.pdf`;
      const file = new File([out as BlobPart], filename, { type: "application/pdf" });

      const canShareFile =
        typeof navigator.share === "function" &&
        (typeof navigator.canShare !== "function" || navigator.canShare({ files: [file] }));

      if (canShareFile) {
        try {
          await navigator.share({ files: [file], title: filename });
          return;
        } catch (err) {
          // Closing the share sheet is not an error; anything else falls back to a download.
          if ((err as { name?: string })?.name === "AbortError") return;
          console.warn("Sharing failed, downloading instead", err);
        }
      }

      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      console.error(err);
      setError("Couldn't prepare the PDF for sharing. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  const handleShare = () => {
    setMode("none");
    deselect();
    void sharePdf();
  };

  // Ask for a signer name only if one hasn't been entered yet.
  const handleFinish = () => {
    setMode("none");
    deselect();
    if (signerName.trim()) {
      void exportPdf(signerName.trim());
    } else {
      setFinishOpen(true);
    }
  };

  /* -------------------------------- Render -------------------------------- */

  const hasDoc = pages.length > 0;

  // Higher zoom re-renders pages at a higher resolution (in steps) so they stay sharp.
  const quality = zoom <= 100 ? 1 : zoom <= 150 ? 1.25 : zoom <= 250 ? 1.5 : 2.0;

  // While zoom/rotation animates, keep the reader's place in the scrolling area.
  useEffect(() => {
    const main = mainRef.current;
    const scroller = scrollRef.current;
    if (!main || !scroller) return;
    const observer = new ResizeObserver(() => {
      const a = anchorRef.current;
      if (!a || performance.now() > a.until) return;
      scroller.scrollTop = a.top * scroller.scrollHeight;
      scroller.scrollLeft = a.left * scroller.scrollWidth;
    });
    observer.observe(main);
    return () => observer.disconnect();
  }, [hasDoc]);

  /* ----------------------- Page navigation & search ----------------------- */

  // Keep the header's height handy: the thumbnail sidebar sits right underneath it.
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const update = () => {
      const h = Math.round(header.getBoundingClientRect().height);
      headerHRef.current = h;
      setHeaderH(h);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, [hasDoc]);

  useEffect(() => {
    rotationRef.current = extraRotation;
  });

  // Smoothly scroll so a page's top edge sits just under the header.
  const scrollToPage = useCallback((n: number) => {
    const scroller = scrollRef.current;
    const el = pageRefs.current[n - 1];
    if (!scroller || !el) return;
    setCurrentPage(n);
    const top =
      el.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop -
      headerHRef.current -
      8;
    scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, []);

  const commitPageDraft = () => {
    if (pageDraft === null) return;
    const n = parseInt(pageDraft.replace(/[^\d]/g, ""), 10);
    if (Number.isFinite(n) && pages.length > 0) scrollToPage(clamp(n, 1, pages.length));
    setPageDraft(null);
  };

  // "Page X of N" follows the scroll: the page showing the most below the header is current.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !hasDoc) return;
    let frame = 0;

    const update = () => {
      frame = 0;
      const sr = scroller.getBoundingClientRect();
      const top = sr.top + headerHRef.current;
      let best = 1;
      let bestOverlap = -Infinity;
      pageRefs.current.forEach((el, i) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        const overlap = Math.min(r.bottom, sr.bottom) - Math.max(r.top, top);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          best = i + 1;
        }
      });
      setCurrentPage((prev) => (prev === best ? prev : best));
    };

    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    scroller.addEventListener("scroll", onScroll, { passive: true });
    update();
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [hasDoc, pages]);

  // Keep the current page's thumbnail visible inside the sidebar (without moving the page area).
  useEffect(() => {
    const aside = sidebarRef.current;
    if (!aside || !sidebarOpen) return;
    const el = aside.querySelector<HTMLElement>(`[data-page="${currentPage}"]`);
    if (!el) return;
    if (el.offsetTop < aside.scrollTop) {
      aside.scrollTop = Math.max(0, el.offsetTop - 8);
    } else if (el.offsetTop + el.offsetHeight > aside.scrollTop + aside.clientHeight) {
      aside.scrollTop = el.offsetTop + el.offsetHeight - aside.clientHeight + 8;
    }
  }, [currentPage, sidebarOpen]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const closeSearch = useCallback(() => setSearchOpen(false), []);

  // Ctrl+F / Cmd+F opens the in-PDF search instead of the browser's find bar.
  useEffect(() => {
    if (!hasDoc) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasDoc, openSearch]);

  // Search every page's text (getTextContent) a moment after typing stops.
  useEffect(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!searchOpen || needle === "" || pages.length === 0) {
      setSearching(false);
      setMatches((prev) => (prev.length ? [] : prev));
      setActiveMatch(0);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      const found: SearchMatch[] = [];
      for (let i = 0; i < pages.length; i++) {
        let index = textIndexRef.current.get(i);
        if (!index) {
          try {
            index = await buildTextIndex(pages[i]);
          } catch (err) {
            console.error(`Couldn't read text on page ${i + 1}`, err);
            continue;
          }
          textIndexRef.current.set(i, index);
        }
        if (cancelled) return;
        found.push(...findMatches(pages[i], i, index, needle));
      }
      if (cancelled) return;
      setMatches(found);
      setActiveMatch(0);
      setSearching(false);
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, searchOpen, pages]);

  const goToMatch = (delta: number) => {
    if (matches.length === 0) return;
    setActiveMatch((i) => (i + delta + matches.length) % matches.length);
  };

  // Scroll the active match into the middle of the visible area.
  useEffect(() => {
    if (!searchOpen) return;
    const match = matches[activeMatch];
    const scroller = scrollRef.current;
    const pageEl = match ? pageRefs.current[match.page] : null;
    const r = match?.rects[0];
    if (!match || !scroller || !pageEl || !r) return;

    const rot = rotationRef.current;
    const a = toDisplay(r.x, r.y, rot);
    const b = toDisplay(r.x + r.w, r.y + r.h, rot);
    const pr = pageEl.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    const y = pr.top - sr.top + scroller.scrollTop + ((a.y + b.y) / 2) * pr.height;
    const x = pr.left - sr.left + scroller.scrollLeft + ((a.x + b.x) / 2) * pr.width;
    const visibleH = sr.height - headerHRef.current;

    const target: ScrollToOptions = {
      top: Math.max(0, y - headerHRef.current - visibleH / 2),
      behavior: "smooth",
    };
    if (scroller.scrollWidth > scroller.clientWidth + 1) {
      target.left = Math.max(0, x - sr.width / 2);
    }
    scroller.scrollTo(target);
  }, [matches, activeMatch, searchOpen]);

  // Matches grouped by page, with the active one flagged, for the page overlays.
  const highlightsByPage = useMemo(() => {
    const map = new Map<number, SearchHighlight[]>();
    matches.forEach((m, idx) => {
      const list = map.get(m.page) ?? [];
      list.push({ id: idx, rects: m.rects, active: idx === activeMatch });
      map.set(m.page, list);
    });
    return map;
  }, [matches, activeMatch]);

  const searchStatus = searching
    ? "Searching…"
    : searchQuery.trim() === ""
      ? ""
      : matches.length === 0
        ? "No matches"
        : `Match ${activeMatch + 1} of ${matches.length}`;

  // The text box that is currently selected, if any: it gets the formatting bar in the header.
  const selectedText = texts.find((t) => t.id === selectedId) ?? null;

  
  // __PINCH_ZOOM_HANDLER__
  const liveZoomRef = useRef(zoom);
  liveZoomRef.current = zoom;
  const pendingPinchCommitRef = useRef<{ scrollLeft: number; scrollTop: number } | null>(null);

  useLayoutEffect(() => {
    const commit = pendingPinchCommitRef.current;
    if (!commit) return;
    pendingPinchCommitRef.current = null;
    const content = mainRef.current;
    const el = scrollRef.current;
    if (content) {
      content.style.transform = "";
      content.style.transformOrigin = "";
      content.style.willChange = "";
    }
    if (el) {
      el.scrollLeft = commit.scrollLeft;
      el.scrollTop = commit.scrollTop;
    }
  }, [zoom]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasDoc) return;
    let startDist = 0;
    let startZoom = 100;
    let liveExactZoom = 100;
    let midX = 0;
    let midY = 0;
    let startScrollLeft = 0;
    let startScrollTop = 0;
    let rafId = 0;

    const getContent = () => mainRef.current;
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        startDist = dist(e.touches);
        startZoom = liveZoomRef.current;
        liveExactZoom = startZoom;
        const rect = el.getBoundingClientRect();
        midX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
        midY = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;
        startScrollLeft = el.scrollLeft;
        startScrollTop = el.scrollTop;
        const content = getContent();
        if (content) content.style.willChange = "transform";
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && startDist > 0) {
        e.preventDefault();
        const rawRatio = dist(e.touches) / startDist;
        const dampedRatio = 1 + (rawRatio - 1) * 0.65;
        liveExactZoom = clamp(startZoom * dampedRatio, ZOOM_MIN, ZOOM_MAX);
        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            const content = getContent();
            if (content && startZoom > 0) {
              const liveScale = liveExactZoom / startZoom;
              const originX = startScrollLeft + midX;
              const originY = startScrollTop + midY;
              content.style.transformOrigin = `${originX}px ${originY}px`;
              content.style.transform = `scale(${liveScale.toFixed(4)})`;
            }
          });
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (startDist > 0 && e.touches.length < 2) {
        startDist = 0;
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        const finalZoom = Math.round(liveExactZoom);
        const appliedRatio = finalZoom / startZoom;
        const content = getContent();
        if (finalZoom !== liveZoomRef.current) {
          pendingPinchCommitRef.current = {
            scrollLeft: Math.max(0, (startScrollLeft + midX) * appliedRatio - midX),
            scrollTop: Math.max(0, (startScrollTop + midY) * appliedRatio - midY),
          };
          setZoom(finalZoom);
        } else if (content) {
          content.style.transform = "";
          content.style.transformOrigin = "";
          content.style.willChange = "";
        }
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [hasDoc]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDown = (e: Event) => {
      if (!exportMenuRef.current?.contains(e.target as Node)) setExportMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExportMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [exportMenuOpen]);

  return (
    <div
      ref={scrollRef}
      className="h-screen overflow-auto overscroll-contain bg-neutral-100"
      style={{ height: "calc(100dvh - env(safe-area-inset-bottom, 0px))", overscrollBehaviorY: "contain" }}
    >
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={handleFileChange}
        className="hidden"
      />
      <input
        ref={imageInputRef}
        type="file"
        accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
        onChange={handleImageFile}
        className="hidden"
      />
      {/* Scan to PDF: opens the rear camera on phones; on desktop it picks photos. */}
      <input
        ref={scanInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        onChange={handleScanNew}
        className="hidden"
      />
      <input
        ref={scanAppendInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        onChange={handleScanAppend}
        className="hidden"
      />

      {passwordPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!passwordPrompt || !passwordInput) return;
              const { name, bytes } = passwordPrompt;
              void openPdf(name, async () => bytes, passwordInput);
            }}
            className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl"
          >
            <h2 className="text-lg font-semibold text-neutral-900">Password Required</h2>
            <p className="mt-1 text-xs text-neutral-500 truncate">{passwordPrompt.name}</p>
            <p className="mt-2 text-sm text-neutral-600">
              This PDF is password protected. Enter the password to unlock and view it.
            </p>
            <div className="relative mt-4">
              <input
                type={showPassword ? "text" : "password"}
                autoFocus
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder="Enter PDF password"
                className="h-11 w-full rounded-lg border border-neutral-300 pl-3 pr-11 text-sm text-neutral-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-neutral-500 hover:text-neutral-800"
              >
                {showPassword ? (
                  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                    <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                  </svg>
                ) : (
                  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
            {passwordPrompt.incorrect && (
              <p role="alert" className="mt-2 text-xs font-medium text-red-600">
                Incorrect password. Please try again.
              </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPasswordPrompt(null);
                  setPasswordInput("");
      setShowPassword(false);
                }}
                className="inline-flex h-10 items-center rounded-lg border border-neutral-300 bg-white px-4 text-sm font-medium text-neutral-700 hover:bg-neutral-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!passwordInput}
                className="inline-flex h-10 items-center rounded-lg bg-blue-600 px-5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                Unlock PDF
              </button>
            </div>
          </form>
        </div>
      )}

      {!hasDoc ? (
        /* ------------------------------ Upload screen ----------------------------- */
        <div className="flex min-h-[80vh] items-center justify-center px-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-10 text-center shadow-md">
            <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-full bg-blue-50 text-blue-600">
              <DocumentIcon className="h-8 w-8" />
            </div>
            <h1 className="text-xl font-semibold text-neutral-900">Open a PDF</h1>
            <p className="mt-2 text-sm text-neutral-500">
              Upload a document to view it, add text and sign it.
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={openPicker}
                disabled={loading}
                className="inline-flex h-12 items-center justify-center rounded-lg bg-blue-600 px-8 text-base font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:cursor-wait disabled:bg-blue-400"
              >
                {loading ? "Loading…" : "Choose PDF"}
              </button>
              <button
                type="button"
                onClick={createBlankPdf}
                disabled={loading}
                className="inline-flex h-12 items-center justify-center rounded-lg border border-neutral-300 bg-white px-6 text-base font-semibold text-neutral-800 shadow-sm transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60"
              >
                New Blank PDF
              </button>
              <button
                type="button"
                onClick={openScanPicker}
                disabled={loading}
                className="inline-flex h-12 items-center justify-center gap-2 rounded-lg border border-neutral-300 bg-white px-6 text-base font-semibold text-neutral-800 shadow-sm transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:cursor-wait disabled:opacity-60"
              >
                <CameraIcon className="h-5 w-5" />
                Scan to PDF
              </button>
            </div>
            {error && (
              <p role="alert" className="mt-4 text-sm text-red-600">
                {error}
              </p>
            )}
          </div>
        </div>
      ) : (
        /* -------------------------------- Editor --------------------------------- */
        <>
          <header ref={headerRef} style={{ paddingTop: "env(safe-area-inset-top, 0px)" }} className="sticky left-0 top-0 z-20 border-b border-neutral-200 bg-white shadow-sm">
            <div className="mx-auto flex max-w-full flex-wrap items-center justify-center gap-1.5 px-3 py-1.5">
              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                aria-pressed={sidebarOpen}
                aria-label="Toggle page thumbnails"
                title="Page thumbnails"
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  sidebarOpen
                    ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                }`}
              >
                <SidebarIcon className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={openPicker}
                disabled={loading || exporting}
                className="hidden sm:inline-flex h-8 items-center rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-wait disabled:opacity-60"
              >
                {loading ? "Loading…" : "Choose PDF"}
              </button>

              <button
                type="button"
                onClick={toggleAddText}
                aria-pressed={mode === "text"}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  mode === "text"
                    ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                }`}
              >
                <TextIcon className="h-4 w-4" />
                Add Text
              </button>

              <button
                type="button"
                onClick={toggleWhiteout}
                aria-pressed={mode === "whiteout"}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  mode === "whiteout"
                    ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                }`}
              >
                <EraserIcon className="h-4 w-4" />
                Whiteout
              </button>

              <button
                type="button"
                onClick={openSignatureModal}
                aria-pressed={mode === "signature"}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  mode === "signature"
                    ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                }`}
              >
                <PenIcon className="h-4 w-4" />
                <span className="sm:hidden">Sign</span><span className="hidden sm:inline">Add Signature</span>
              </button>

              <button
                type="button"
                onClick={openImagePicker}
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                <ImageIcon className="h-4 w-4" />
                Add Image
              </button>

              <button
                type="button"
                onClick={toggleComment}
                aria-pressed={mode === "comment"}
                className={`hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  mode === "comment"
                    ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                }`}
              >
                <span aria-hidden="true">💬</span>
                Comment
              </button>

              <div
                role="group"
                aria-label="Zoom"
                className="inline-flex items-center rounded-lg border border-neutral-300 bg-neutral-50 p-0.5"
              >
                <button
                  type="button"
                  onClick={zoomOut}
                  disabled={zoom <= ZOOM_MIN}
                  aria-label="Zoom out"
                  className={ZOOM_BTN}
                >
                  <MinusIcon className="h-4 w-4" />
                </button>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="Zoom percentage"
                  value={zoomDraft ?? `${zoom}%`}
                  onFocus={(e) => {
                    const el = e.currentTarget;
                    setZoomDraft(String(zoom));
                    requestAnimationFrame(() => el.select());
                  }}
                  onChange={(e) => setZoomDraft(e.target.value)}
                  onBlur={commitZoomDraft}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  className="h-7 w-12 rounded-md bg-transparent text-center text-xs font-medium text-neutral-800 outline-none focus:bg-white focus:ring-2 focus:ring-blue-600"
                />
                <button
                  type="button"
                  onClick={zoomIn}
                  disabled={zoom >= ZOOM_MAX}
                  aria-label="Zoom in"
                  className={ZOOM_BTN}
                >
                  <PlusIcon className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={fitToPage}
                  aria-label="Fit to page"
                  title="Fit to page"
                  className={ZOOM_BTN}
                >
                  <FitIcon className="h-4 w-4" />
                </button>
              </div>

              <button
                type="button"
                onClick={rotateCcw}
                aria-label="Rotate counter-clockwise"
                title="Rotate counter-clockwise"
                className={"hidden sm:inline-flex h-8 w-8 items-center justify-center rounded-lg border border-neutral-300 bg-white text-neutral-800 transition-colors hover:bg-neutral-50"}
              >
                <RotateCcwIcon className="h-4 w-4" />
              </button>

              <div
                role="group"
                aria-label="Page navigation"
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-neutral-300 bg-neutral-50 px-2 text-xs text-neutral-600"
              >
                <span>Page</span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="Page number"
                  value={pageDraft ?? String(currentPage)}
                  onFocus={(e) => {
                    const el = e.currentTarget;
                    setPageDraft(String(currentPage));
                    requestAnimationFrame(() => el.select());
                  }}
                  onChange={(e) => setPageDraft(e.target.value)}
                  onBlur={commitPageDraft}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                  }}
                  className="h-7 w-8 rounded-md bg-white text-center text-xs font-medium text-neutral-800 outline-none ring-1 ring-neutral-300 focus:ring-2 focus:ring-blue-600"
                />
                <span>of {pages.length}</span>
              </div>

              <button
                type="button"
                onClick={handleAddPage}
                disabled={loading || exporting || addingPage}
                title="Add a blank page at the end"
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-wait disabled:opacity-60"
              >
                <PlusIcon className="h-4 w-4" />
                Add Page
              </button>

              <button
                type="button"
                onClick={() => (searchOpen ? closeSearch() : openSearch())}
                aria-pressed={searchOpen}
                aria-label="Search in document"
                title="Search (Ctrl+F)"
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  searchOpen
                    ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                }`}
              >
                <SearchIcon className="h-4 w-4" />
              </button>

              <div className="flex flex-wrap items-center justify-center gap-1 sm:gap-3">
                {fileName && (
                  <span
                    className="hidden max-w-[12rem] truncate text-xs text-neutral-500 lg:block"
                    title={fileName}
                  >
                    {fileName}
                  </span>
                )}
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={exporting || loading}
                  className="inline-flex h-8 items-center rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-wait disabled:opacity-60"
                >
                  Save PDF
                </button>
                <button
                  type="button"
                  onClick={handlePrint}
                  disabled={exporting || loading}
                  aria-label="Print"
                  className="inline-flex h-8 items-center rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 gap-1.5 disabled:cursor-wait disabled:opacity-60"
                >
                  <PrinterIcon className="h-4 w-4" />
                  Print
                </button>
                <button
                  type="button"
                  onClick={handleShare}
                  disabled={exporting || loading}
                  aria-label="Share"
                  className="inline-flex h-8 items-center rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 gap-1.5 disabled:cursor-wait disabled:opacity-60"
                >
                  <ShareIcon className="h-4 w-4" />
                  Share
                </button>
                <div className="relative sm:hidden">
                <button
                  type="button"
                  onClick={() => setMobileMoreOpen((v) => !v)}
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 hover:bg-neutral-50"
                >
                  More ▾
                </button>
                {mobileMoreOpen && (
                  <>
                  <div className="fixed inset-0 z-30" onClick={() => setMobileMoreOpen(false)} />
                  <div className="absolute right-0 top-full z-40 mt-1 w-56 overflow-hidden rounded-lg border border-neutral-200 bg-white py-1 shadow-xl">
                    <button type="button" onClick={() => { setMobileMoreOpen(false); handleFinish(); }} className="block w-full px-3 py-2 text-left text-xs font-semibold text-blue-600 hover:bg-neutral-50">Finish &amp; Download</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); openPicker(); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Choose PDF</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); openImagePicker(); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Add Image</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); toggleComment(); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Comment</button>
                    <div className="flex items-center justify-between border-b border-neutral-100 px-3 py-2 text-xs font-medium text-neutral-700"><span>Rotate Page</span><button type="button" onClick={rotateCcw} className="rounded border border-neutral-300 px-2.5 py-0.5 font-semibold text-neutral-800 hover:bg-neutral-50">↺ Rotate</button></div>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); handleAddPage(); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">+ Add Blank Page</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); searchOpen ? closeSearch() : openSearch(); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Search Text</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); handleCompress(); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Compress PDF</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); handleExportImage("jpeg"); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Export Page as JPEG</button>
                    <button type="button" onClick={() => { setMobileMoreOpen(false); handleExportImage("png"); }} className="block w-full px-3 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50">Export Page as PNG</button>
                  </div>
                </>
                )}
              </div>
                <div ref={exportMenuRef} className="relative hidden sm:block">
                  <button
                    type="button"
                    onClick={() => setExportMenuOpen((v) => !v)}
                    disabled={exporting || loading}
                    aria-haspopup="menu"
                    aria-expanded={exportMenuOpen}
                    className="inline-flex h-8 items-center rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 gap-1.5 disabled:cursor-wait disabled:opacity-60"
                  >
                    Export As
                    <ChevronDownIcon className="h-4 w-4" />
                  </button>
                  {exportMenuOpen && (
                    <div
                      role="menu"
                      aria-label="Export current page"
                      className="absolute right-0 top-full z-30 mt-1 w-64 overflow-hidden rounded-lg border border-neutral-200 bg-white py-1 shadow-lg"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => handleExportImage("jpeg")}
                        className="block w-full px-2.5 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50 focus-visible:bg-neutral-50 focus-visible:outline-none"
                      >
                        Export Current Page as JPEG
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => handleExportImage("png")}
                        className="block w-full px-2.5 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50 focus-visible:bg-neutral-50 focus-visible:outline-none"
                      >
                        Export Current Page as PNG
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={handleCompress}
                        className="block w-full px-2.5 py-2 text-left text-xs text-neutral-800 hover:bg-neutral-50 focus-visible:bg-neutral-50 focus-visible:outline-none"
                      >
                        Compress & Download PDF
                      </button>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleFinish} disabled={exporting || loading} className="hidden sm:inline-flex h-8 items-center rounded-lg bg-blue-600 px-3 text-xs font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:cursor-wait disabled:bg-blue-400"
                >
                  {exporting ? "Preparing…" : "Finish & Download"}
                </button>
              </div>
            </div>

            {selectedText && (
              <div
                role="toolbar"
                aria-label="Text formatting"
                className="flex flex-wrap items-center justify-center gap-1.5 border-t border-neutral-200 px-3 py-1.5"
              >
                <select
                  aria-label="Font family"
                  title="Font family"
                  value={selectedText.fontFamily}
                  onChange={(e) =>
                    updateTextStyle(selectedText.id, { fontFamily: e.target.value as FontFamily })
                  }
                  className="h-8 rounded-lg border border-neutral-300 bg-white px-2 text-xs font-medium text-neutral-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                >
                  <option value="sans">Sans</option>
                  <option value="serif">Serif</option>
                  <option value="mono">Mono</option>
                </select>

                <button
                  type="button"
                  onClick={() => updateTextStyle(selectedText.id, { bold: !selectedText.bold })}
                  aria-pressed={selectedText.bold}
                  aria-label="Bold"
                  title="Bold"
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    selectedText.bold
                      ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                      : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                  }`}
                >
                  <span className="font-bold">B</span>
                </button>
                <button
                  type="button"
                  onClick={() => updateTextStyle(selectedText.id, { italic: !selectedText.italic })}
                  aria-pressed={selectedText.italic}
                  aria-label="Italic"
                  title="Italic"
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    selectedText.italic
                      ? "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
                      : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
                  }`}
                >
                  <span className="font-serif italic">I</span>
                </button>

                <div
                  role="group"
                  aria-label="Font size"
                  className="inline-flex items-center rounded-lg border border-neutral-300 bg-neutral-50 p-0.5"
                >
                  <button
                    type="button"
                    onClick={() => resizeText(selectedText.id, Math.round(selectedText.fontSize) - 1)}
                    disabled={selectedText.fontSize <= MIN_FONT_SIZE}
                    aria-label="Decrease font size"
                    className={ZOOM_BTN}
                  >
                    <MinusIcon className="h-4 w-4" />
                  </button>
                  <span
                    className="min-w-[3.25rem] text-center text-xs font-medium tabular-nums text-neutral-800"
                    aria-live="polite"
                  >
                    {Math.round(selectedText.fontSize)} pt
                  </span>
                  <button
                    type="button"
                    onClick={() => resizeText(selectedText.id, Math.round(selectedText.fontSize) + 1)}
                    disabled={selectedText.fontSize >= MAX_FONT_SIZE}
                    aria-label="Increase font size"
                    className={ZOOM_BTN}
                  >
                    <PlusIcon className="h-4 w-4" />
                  </button>
                </div>

                <div role="group" aria-label="Text color" className="inline-flex items-center gap-1.5">
                  {TEXT_COLORS.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      onClick={() => updateTextStyle(selectedText.id, { color: c.value })}
                      aria-label={`${c.name} ${c.value}`}
                      title={`${c.name} ${c.value}`}
                      aria-pressed={selectedText.color.toLowerCase() === c.value}
                      className={`h-6 w-6 rounded-full border border-neutral-300 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                        selectedText.color.toLowerCase() === c.value
                          ? "ring-2 ring-blue-600 ring-offset-1"
                          : "hover:scale-110"
                      }`}
                      style={{ backgroundColor: c.value }}
                    />
                  ))}
                  <input
                    type="color"
                    aria-label="Custom text color"
                    title="Custom color"
                    value={selectedText.color}
                    onChange={(e) => updateTextStyle(selectedText.id, { color: e.target.value })}
                    className="h-8 w-8 cursor-pointer rounded-lg border border-neutral-300 bg-white p-0.5"
                  />
                </div>
              </div>
            )}

            {searchOpen && (
              <div className="border-t border-neutral-200">
                <div className="mx-auto flex max-w-3xl items-center gap-1.5 px-2.5 py-2">
                  <input
                    ref={searchInputRef}
                    type="text"
                    aria-label="Find in document"
                    placeholder="Find in document"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        goToMatch(e.shiftKey ? -1 : 1);
                      } else if (e.key === "Escape") {
                        closeSearch();
                      }
                    }}
                    className="h-7 min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-3 text-xs text-neutral-900 placeholder:text-neutral-400 focus-visible:border-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/30"
                  />
                  <span className="min-w-[6.5rem] whitespace-nowrap text-right text-xs text-neutral-500" aria-live="polite">
                    {searchStatus}
                  </span>
                  <div className="inline-flex items-center rounded-lg border border-neutral-300 bg-neutral-50 p-0.5">
                    <button
                      type="button"
                      onClick={() => goToMatch(-1)}
                      disabled={matches.length === 0}
                      aria-label="Previous match"
                      title="Previous match (Shift+Enter)"
                      className={ZOOM_BTN}
                    >
                      <ChevronUpIcon className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => goToMatch(1)}
                      disabled={matches.length === 0}
                      aria-label="Next match"
                      title="Next match (Enter)"
                      className={ZOOM_BTN}
                    >
                      <ChevronDownIcon className="h-4 w-4" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={closeSearch}
                    aria-label="Close search"
                    title="Close search"
                    className={ZOOM_BTN}
                  >
                    <CloseIcon className="h-4 w-4" />
                  </button>
                </div>
              </div>
            )}

            {mode === "text" && (
              <div className="bg-blue-50 px-2.5 py-2 text-center text-xs text-blue-800">
                Click or tap anywhere on a page to place text.
              </div>
            )}
            {mode === "whiteout" && (
              <div className="bg-blue-50 px-2.5 py-2 text-center text-xs text-blue-800">
                Click or tap a page to place a whiteout box over content you want to cover.
              </div>
            )}
            {mode === "comment" && (
              <div className="bg-blue-50 px-2.5 py-2 text-center text-xs text-blue-800">
                Click or tap a page to drop a comment pin.
              </div>
            )}
            {mode === "signature" && (
              <div className="bg-blue-50 px-2.5 py-2 text-center text-xs text-blue-800">
                Click or tap a page to place your signature.
              </div>
            )}
            {error && (
              <div role="alert" className="bg-red-50 px-2.5 py-2 text-center text-xs text-red-700">
                {error}
              </div>
            )}
            {notice && (
              <div role="status" className="bg-green-50 px-2.5 py-2 text-center text-xs text-green-800">
                {notice}
              </div>
            )}
          </header>

          <div className="flex">
            {sidebarOpen && (
              <>
                <div aria-hidden="true" onClick={() => setSidebarOpen(false)} className="fixed inset-0 z-20 bg-black/20 sm:hidden" />
                <aside
                ref={sidebarRef}
                aria-label="Page thumbnails"
                className="sticky left-0 z-30 sm:z-10 w-40 shrink-0 self-start overflow-y-auto overscroll-contain border-r border-neutral-200 bg-white px-2 py-3"
                style={{ top: headerH, height: `calc(100dvh - ${headerH}px)` }}
              >
                <div className="mb-3 flex flex-col gap-1.5">
                  <button
                    type="button"
                    onClick={openScanAppendPicker}
                    disabled={loading || exporting || addingPage}
                    title="Scan a photo and add it as a new page at the end"
                    className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-neutral-300 bg-white px-2.5 text-xs font-medium text-neutral-800 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-wait disabled:opacity-60"
                  >
                    <CameraIcon className="h-4 w-4" />
                    + Scan Page
                  </button>
                </div>
                <div className="flex flex-col gap-3">
                  {pages.map((page, i) => (
                    <PageThumbnail
                      key={`${docKey}-${i}`}
                      page={page}
                      pageNumber={i + 1}
                      rotation={extraRotation}
                      active={currentPage === i + 1}
                      onClick={() => { if (window.innerWidth < 640) { setSidebarOpen(false); requestAnimationFrame(() => scrollToPage(i + 1)); } else { scrollToPage(i + 1); } }}
                    />
                  ))}
                </div>
              </aside>
            </>
            )}
          <main ref={mainRef} className="flex min-w-0 flex-1 flex-col gap-3 px-1.5 py-3 sm:gap-4 sm:px-4 sm:py-6">
            {pages.map((page, i) => (
              // 100% = min(viewport, 46rem) — the same width max-w-3xl + px-4 gave before.
              <div
                key={`${docKey}-${i}`}
                ref={(el) => {
                  pageRefs.current[i] = el;
                }}
                className="mx-auto w-[calc(145%*var(--z))] sm:w-[calc(min(100%,46rem)*var(--z))]"
                style={{ "--z": zoom / 100 } as CSSProperties}
              >
              <PageView
                page={page}
                pageNumber={i + 1}
                texts={texts.filter((it) => it.page === i)}
                signatures={signatures.filter((it) => it.page === i)}
                whiteouts={whiteouts.filter((it) => it.page === i)}
                images={images.filter((it) => it.page === i)}
                formFields={formFields.filter((it) => it.page === i)}
                formValues={formValues}
                highlights={highlightsByPage.get(i) ?? NO_HIGHLIGHTS}
                comments={comments.filter((it) => it.page === i)}
                selectedId={selectedId}
                mode={mode}
                extraRotation={extraRotation}
                quality={quality}
                onPlace={placeItem}
                onDeselect={deselect}
                onSelect={selectItem}
                onChangeText={changeText}
                onMoveText={moveText}
                onResizeText={resizeText}
                onDeleteText={deleteText}
                onMoveSignature={moveSignature}
                onResizeSignature={resizeSignature}
                onDeleteSignature={deleteSignature}
                onMoveWhiteout={moveWhiteout}
                onResizeWhiteout={resizeWhiteout}
                onDeleteWhiteout={deleteWhiteout}
                onMoveImage={moveImage}
                onResizeImage={resizeImage}
                onDeleteImage={deleteImage}
                onChangeForm={changeForm}
                onChangeComment={changeComment}
                onMoveComment={moveComment}
                onDeleteComment={deleteComment}
              />
              </div>
            ))}
          </main>
          </div>
        </>
      )}

      {signatureOpen && (
        <SignatureModal
          initialName={signerName}
          onClose={closeSignatureModal}
          onConfirm={confirmSignature}
        />
      )}
      {finishOpen && (
        <FinishModal
          initialName={signerName}
          busy={exporting}
          onClose={closeFinishModal}
          onConfirm={(name) => void exportPdf(name)}
        />
      )}
    </div>
  );
}
 