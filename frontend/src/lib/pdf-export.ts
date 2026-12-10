import { withNoAutoLink } from "./no-auto-link";
// บันทึกเอกสาร HTML (ชุดเดียวกับที่ใช้พิมพ์) เป็นไฟล์ PDF โดยตรง (ผู้ใช้ 2026-09-25)
// วาดหน้าเอกสารใน iframe ที่ซ่อนไว้เป็นรูป (html2canvas-pro) แล้ววางลง PDF ทีละหน้า A4 (jspdf) - ภาษาไทยจึงออกเหมือน
// ที่เบราว์เซอร์แสดงทุกอย่าง (สระ/วรรณยุกต์ไม่เพี้ยน)
// ใต้รูปซ้อนตัวหนังสือที่มองไม่เห็น (ฟอนต์ Sarabun, public/fonts) ตรงตำแหน่งเดิม ให้เลือก/คัดลอก/ค้นหาข้อความได้
// เหมือนไฟล์สแกนที่ผ่าน OCR (ผู้ใช้ 2026-12-10) - โหลดฟอนต์ไม่ได้ก็ยังได้ PDF แบบรูปอย่างเดียว
// ตัดหน้าตรงขอบล่างของแถว/หัวข้อ ไม่ให้แถวขาดครึ่ง และขึ้นหน้าใหม่ทุก section.slip (ใบส่งงานหลายใบในไฟล์เดียว)
// library ทั้งสองโหลดเฉพาะตอนกดบันทึก PDF (dynamic import) ไม่เพิ่มขนาดหน้าเว็บปกติ

const PX_PER_MM = 96 / 25.4;
// ความละเอียดรูป 3 เท่า (~290 dpi) เก็บเป็น PNG (ไม่เสียคุณภาพ ขอบตัวหนังสือไม่มีจุดเลอะแบบ JPEG) - ผู้ใช้ขอให้ชัดขึ้น 2026-12-10
// วัดรายงานส่งงาน 13 หน้า: เดิม (2 เท่า JPEG 0.92) 6.6 MB 2 วินาที, แบบนี้ 6.9 MB 12 วินาที, 3 เท่า JPEG 0.95 = 12.7 MB
// (หน้าเอกสารพื้นขาวตัวหนังสือดำ PNG บีบได้ดีกว่า JPEG คุณภาพสูง แลกกับเวลาสร้างไฟล์นานขึ้น)
const SCALE = 3;
// เพดานขนาดรูปต่อการวาด 1 ครั้ง (px ของรูป): Firefox ยาวได้ไม่เกิน 32,767 ต่อด้าน, Safari บน iPhone/iPad พื้นที่ราว 16.7 ล้าน px
// เกินแล้วเบราว์เซอร์ไม่ error แต่ได้รูปว่าง (พบ 2026-09-27: รายงานยาวได้ PDF หน้าขาวทุกหน้า) -> วาดทีละช่วง ช่วงละหลายหน้า
const MAX_CANVAS_SIDE = 16_000;
const MAX_CANVAS_AREA = 16_000_000;
const BREAK_AFTER = "tr, h1, h2, p, .head, .info, .sign, .tail";
// .tail = กลุ่มที่ห้ามตัดกลาง (ท้ายใบส่งงาน: หมายเหตุ + ช่องลงชื่อ) - จุดตัดข้างในไม่นับ ตัดได้แค่หลังทั้งกลุ่ม
const KEEP_TOGETHER = ".tail";

export interface PdfPageSetup {
  orientation: "portrait" | "landscape";
  marginMm: number;
}

function loadInIframe(html: string, widthPx: number): Promise<HTMLIFrameElement> {
  return new Promise((resolve) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.cssText = `position:fixed;left:-10000px;top:0;width:${widthPx}px;height:1200px;border:0`;
    iframe.onload = () => resolve(iframe);
    iframe.srcdoc = withNoAutoLink(html);
    document.body.appendChild(iframe);
  });
}

// จุดตัดหน้า: ขอบบนของหน้าถัดไป (px ของเอกสาร) - forced = ต้องขึ้นหน้าใหม่ตรงนี้
// tables = ตารางที่มีหัวตาราง (thead) - หน้าที่เริ่มกลางตารางจะวาดหัวตารางซ้ำไว้บนสุดเหมือนตอนพิมพ์
interface Layout {
  soft: number[];
  forced: number[];
  tables: Array<{ top: number; bottom: number; headTop: number; headBottom: number }>;
}

function layoutOf(doc: Document): Layout {
  const top = doc.body.getBoundingClientRect().top;
  const soft = [...doc.querySelectorAll(BREAK_AFTER)]
    .filter((el) => !el.parentElement?.closest(KEEP_TOGETHER))
    .map((el) => el.getBoundingClientRect().bottom - top);
  // ขอบบนของกลุ่มที่ห้ามตัดกลาง = ตัดก่อนเริ่มกลุ่มได้ (ถ้าทั้งกลุ่มไม่พอในหน้านี้ จะขึ้นหน้าใหม่ทั้งกลุ่ม)
  soft.push(...[...doc.querySelectorAll(KEEP_TOGETHER)].map((el) => el.getBoundingClientRect().top - top));
  // section.page = เอกสารบัญชี (ใบกำกับ / ใบวางบิล) หลายใบในไฟล์เดียว ขึ้นหน้าใหม่ทุกใบเหมือน section.slip ของใบส่งงาน
  const forced = [...doc.querySelectorAll("section.slip, section.page")].slice(1).map((el) => el.getBoundingClientRect().top - top);
  const tables = [...doc.querySelectorAll("table")].flatMap((table) => {
    const head = table.querySelector("thead");
    if (!head) return [];
    const t = table.getBoundingClientRect();
    const h = head.getBoundingClientRect();
    return [{ top: t.top - top, bottom: t.bottom - top, headTop: h.top - top, headBottom: h.bottom - top }];
  });
  return { soft: soft.sort((a, b) => a - b), forced: forced.sort((a, b) => a - b), tables };
}

// ข้อความหนึ่งบรรทัด (px ของเอกสาร, ขอบบนนับจาก body เหมือน layoutOf) สำหรับชั้นตัวหนังสือล่องหน
interface TextRun {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  fontPx: number;
}

// เก็บข้อความทุกบรรทัดตามลำดับในเอกสาร: text node ที่อยู่บรรทัดเดียวใช้ทั้งก้อน, ที่ขึ้นหลายบรรทัดตัดเป็นคำ (Intl.Segmenter ตัดคำไทยได้)
// แล้วรวมคำที่อยู่บรรทัดเดียวกันเป็นก้อนเดียว - ข้ามข้อความที่หมุน (ลายน้ำ "ยกเลิก") เพราะวางแนวนอนแล้วไม่ตรงรูป
function textRunsOf(doc: Document): TextRun[] {
  const top = doc.body.getBoundingClientRect().top;
  const view = doc.defaultView!;
  const runs: TextRun[] = [];
  const range = doc.createRange();
  const segmenter = new Intl.Segmenter("th", { granularity: "word" });
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const raw = node.textContent ?? "";
    const el = node.parentElement;
    if (!raw.trim() || !el || el.closest("script, style")) continue;
    const style = view.getComputedStyle(el);
    if (style.visibility === "hidden") continue;
    if ([...ancestors(el)].some((a) => view.getComputedStyle(a).transform !== "none")) continue;
    const fontPx = parseFloat(style.fontSize) || 12;
    const push = (text: string, r: { left: number; top: number; right: number; bottom: number }) => {
      const clean = text.replace(/\s+/g, " ").trim();
      if (clean && r.right > r.left) {
        runs.push({
          text: clean,
          left: r.left,
          top: r.top - top,
          width: r.right - r.left,
          height: r.bottom - r.top,
          fontPx,
        });
      }
    };
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    if (rects.length === 0) continue;
    if (rects.length === 1) {
      push(raw, rects[0]);
      continue;
    }
    let line: {
      text: string;
      left: number;
      top: number;
      right: number;
      bottom: number;
    } | null = null;
    for (const { segment, index } of segmenter.segment(raw)) {
      range.setStart(node, index);
      range.setEnd(node, index + segment.length);
      const r = range.getBoundingClientRect();
      if (!segment.trim() || r.width === 0) {
        if (line) line.text += " ";
        continue;
      }
      if (line && Math.abs(r.top - line.top) < fontPx / 2) {
        line.text += segment;
        line.left = Math.min(line.left, r.left);
        line.right = Math.max(line.right, r.right);
        line.bottom = Math.max(line.bottom, r.bottom);
      } else {
        if (line) push(line.text, line);
        line = {
          text: segment,
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
        };
      }
    }
    if (line) push(line.text, line);
  }
  return runs;
}

function* ancestors(el: Element): Generator<Element> {
  for (let a: Element | null = el; a && a.tagName !== "BODY"; a = a.parentElement) yield a;
}

// ฟอนต์ไทยสำหรับชั้นตัวหนังสือล่องหน - โหลดครั้งเดียวต่อหน้าเว็บ (ราว 90 KB), โหลดไม่ได้ = null (ได้ PDF แบบรูปอย่างเดียว)
let thaiFont: Promise<string | null> | null = null;
function loadThaiFont(): Promise<string | null> {
  thaiFont ??= fetch("/fonts/Sarabun-Regular.ttf")
    .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(String(res.status)))))
    .then((buf) => {
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    })
    .catch(() => {
      thaiFont = null; // ลองใหม่ครั้งหน้า
      return null;
    });
  return thaiFont;
}

// สร้างไฟล์ PDF เป็น Blob (ไม่ดาวน์โหลดเอง) - ใช้ตอนต้องใส่ PDF ลงในชุดไฟล์ เช่น ชุดส่งบัญชีรายเดือน (ผู้ใช้ 2026-10-06)
export async function htmlToPdfBlob(html: string, setup: PdfPageSetup): Promise<Blob> {
  const [{ jsPDF }, { default: html2canvas }, fontBase64] = await Promise.all([import("jspdf"), import("html2canvas-pro"), loadThaiFont()]);
  const pageW = setup.orientation === "portrait" ? 210 : 297;
  const pageH = setup.orientation === "portrait" ? 297 : 210;
  const contentWmm = pageW - setup.marginMm * 2;
  const contentHpx = (pageH - setup.marginMm * 2) * PX_PER_MM;

  const iframe = await loadInIframe(html, Math.round(contentWmm * PX_PER_MM));
  try {
    const doc = iframe.contentDocument!;
    await Promise.race([doc.fonts.ready, new Promise((resolve) => setTimeout(resolve, 3000))]);
    iframe.style.height = `${doc.documentElement.scrollHeight}px`;
    const totalH = Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight);
    // ความกว้างหน้ากระดาษคือความกว้างที่จัดหน้าไว้ ไม่ใช้ scrollWidth: ลายน้ำ "ยกเลิก" ที่หมุนล้นขอบทำให้ scrollWidth โตกว่าหน้า
    // แล้วรูปที่วาดไม่ตรงกับที่จัดไว้ ได้ PDF ที่ขอบขวาขาด (พบ 2026-11-09 ในชุดส่งบัญชี)
    const docW = Math.round(contentWmm * PX_PER_MM);
    const { soft, forced, tables } = layoutOf(doc);
    // ชั้นตัวหนังสือเป็นของเสริม: พังตรงไหน (เช่นเบราว์เซอร์เก่าไม่มี Intl.Segmenter) ก็ยังได้ PDF แบบรูป
    let runs: TextRun[] = [];
    try {
      if (fontBase64) runs = textRunsOf(doc);
    } catch {
      runs = [];
    }

    // 1) วางหน้าก่อน (px ของเอกสาร): ตัดตรงขอบล่างของแถว/หัวข้อ, หน้าที่เริ่มกลางตาราง (หลังหัวตาราง) วาดหัวตารางซ้ำไว้บนสุด
    //    จึงเหลือที่ให้เนื้อหาน้อยลงเท่าความสูงหัวตาราง
    const pages: Array<{ start: number; end: number; table?: Layout["tables"][number] }> = [];
    let start = 0;
    while (start < totalH - 1) {
      const table = pages.length === 0 ? undefined : tables.find((t) => start >= t.headBottom - 1 && start < t.bottom - 1);
      const headH = table ? table.headBottom - table.headTop : 0;
      const limit = start + contentHpx - headH;
      const forcedHere = forced.find((y) => y > start + 1 && y <= limit);
      const softHere = soft.filter((y) => y > start + 1 && y <= limit).pop();
      const end = forcedHere ?? (limit >= totalH ? totalH : (softHere ?? limit));
      pages.push({ start, end, table });
      start = end;
    }

    // 2) วาดเป็นช่วง ช่วงละหลายหน้าเท่าที่ไม่เกินเพดานรูป แล้วตัดเป็นหน้า - หัวตารางวาดแยกครั้งเดียวต่อตาราง
    const render = async (y: number, height: number) => {
      const canvas = await html2canvas(doc.body, {
        scale: SCALE,
        backgroundColor: "#ffffff",
        logging: false,
        x: 0,
        y,
        width: docW,
        windowWidth: docW,
        height: Math.max(1, Math.ceil(height)),
      });
      if (!canvas.width || !canvas.height) throw new Error("วาดหน้าเอกสารไม่สำเร็จ");
      return canvas;
    };
    const maxChunk = Math.floor(Math.min(MAX_CANVAS_SIDE, MAX_CANVAS_AREA / (docW * SCALE)) / SCALE);
    const heads = new Map<Layout["tables"][number], HTMLCanvasElement>();
    const pdf = new jsPDF({ orientation: setup.orientation, unit: "mm", format: "a4", compress: true });
    if (fontBase64) {
      pdf.addFileToVFS("Sarabun-Regular.ttf", fontBase64);
      pdf.addFont("Sarabun-Regular.ttf", "Sarabun", "normal");
      pdf.setFont("Sarabun", "normal");
    }
    // วางข้อความล่องหนให้ตรงกับรูป: y = ระยะจากบนสุดของรูปหน้านั้น (px ของเอกสาร), ยืดความกว้างให้เท่าข้อความจริงในรูป
    const placeText = (run: TextRun, y: number) => {
      try {
        pdf.setFontSize(run.fontPx * 0.75); // px ของเอกสาร (1/96 นิ้ว) -> pt
        const natural = pdf.getTextWidth(run.text);
        if (!(natural > 0)) return;
        // เส้นฐานที่ราว 80% ของความสูงกล่องข้อความ ตรงกับเส้นฐานของตัวหนังสือในรูป
        pdf.text(run.text, setup.marginMm + run.left / PX_PER_MM, setup.marginMm + (y + run.height * 0.8) / PX_PER_MM, {
          renderingMode: "invisible",
          baseline: "alphabetic",
          horizontalScale: run.width / PX_PER_MM / natural,
        });
      } catch {
        // ข้ามบรรทัดนี้ ไม่ให้ทั้งไฟล์พัง
      }
    };
    let chunk: { canvas: HTMLCanvasElement; top: number; bottom: number } | null = null;
    for (const [n, page] of pages.entries()) {
      if (!chunk || page.end > chunk.bottom + 0.5) {
        let bottom = page.end;
        for (const next of pages.slice(n + 1)) {
          if (next.end - page.start > maxChunk) break;
          bottom = next.end;
        }
        chunk = { canvas: await render(page.start, bottom - page.start), top: page.start, bottom };
      }
      const table = page.table;
      const headH = table ? table.headBottom - table.headTop : 0;
      let head = table ? heads.get(table) : undefined;
      if (table && !head) {
        head = await render(table.headTop, headH);
        heads.set(table, head);
      }

      const slice = document.createElement("canvas");
      slice.width = chunk.canvas.width;
      slice.height = Math.ceil((headH + page.end - page.start) * SCALE);
      const ctx = slice.getContext("2d")!;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, slice.width, slice.height);
      if (head) ctx.drawImage(head, 0, 0);
      const dy = Math.floor(headH * SCALE);
      const sy = Math.floor((page.start - chunk.top) * SCALE);
      const sh = Math.min(chunk.canvas.height - sy, slice.height - dy);
      ctx.drawImage(chunk.canvas, 0, sy, chunk.canvas.width, sh, 0, dy, chunk.canvas.width, sh);
      // รูปใหญ่เกินที่เบราว์เซอร์รับได้ได้ "data:," - โยน error ให้หน้าเว็บบอกให้ใช้ปุ่มพิมพ์แทน ไม่บันทึกไฟล์หน้าว่าง
      const image = slice.toDataURL("image/png");
      if (!image.startsWith("data:image/")) throw new Error("สร้างรูปหน้าเอกสารไม่สำเร็จ");
      if (n > 0) pdf.addPage();
      pdf.addImage(image, "PNG", setup.marginMm, setup.marginMm, contentWmm, slice.height / SCALE / PX_PER_MM, undefined, "FAST");
      // ข้อความของหน้านี้: หัวตารางที่วาดซ้ำไว้บนสุด แล้วข้อความที่กึ่งกลางบรรทัดอยู่ในช่วงของหน้า
      for (const run of runs) {
        const mid = run.top + run.height / 2;
        if (table && mid >= table.headTop && mid < table.headBottom) placeText(run, run.top - table.headTop);
        if (mid >= page.start && mid < page.end) placeText(run, headH + run.top - page.start);
      }
    }
    return pdf.output("blob");
  } finally {
    iframe.remove();
  }
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function downloadHtmlAsPdf(html: string, fileName: string, setup: PdfPageSetup): Promise<void> {
  downloadBlob(await htmlToPdfBlob(html, setup), fileName);
}
