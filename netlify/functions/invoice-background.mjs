// עיבוד חשבונית ברקע: אין מגבלת זמן קצרה, ולכן אפשר לקרוא לאט ולדייק, ואז לבדוק את עצמו.
// הזרימה: invoice.mjs שומר את התמונה ומפעיל את הפונקציה הזו, והדף שואל מדי כמה שניות אם הסתיים.
// הפונקציה הזו כוללת "-background" בשם, ולכן Netlify מפעילה אותה ברקע (עד 15 דקות).
import { getStore } from "@netlify/blobs";

const env = (k) => (typeof Netlify !== "undefined" && Netlify.env?.get?.(k)) || process.env[k];

const TOOL = {
  name: "save_invoice",
  description: "Save the line items and header details read from one invoice page.",
  input_schema: {
    type: "object",
    properties: {
      supplier: { type: ["string", "null"], description: "Supplier / seller name as printed" },
      invoice_number: { type: ["string", "null"] },
      invoice_date: { type: ["string", "null"], description: "As printed, e.g. 30/11/26" },
      document_type: { type: ["string", "null"], description: "e.g. חשבונית מס, תעודת משלוח, חשבונית מס ריכוז" },
      customer: { type: ["string", "null"] },
      rows: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ref: { type: ["string", "null"], description: "Per-row reference such as delivery note number (ת.מ / תעודת משלוח), exactly as printed" },
            qty: { type: ["number", "null"] },
            unit: { type: ["string", "null"], description: "Unit of measure as printed" },
            sku: { type: ["string", "null"], description: "Item code, as a string. Keep leading zeros, dashes and letters" },
            description: { type: ["string", "null"] },
            unit_price: { type: ["number", "null"] },
            discount_pct: { type: ["number", "null"], description: "Discount in percent, null if empty" },
            total: { type: ["number", "null"], description: "Line total as printed" },
          },
          required: ["ref", "qty", "unit", "sku", "description", "unit_price", "discount_pct", "total"],
        },
      },
      printed_totals: {
        type: ["object", "null"],
        description: "Document totals, only if printed on this page",
        properties: {
          subtotal_before_vat: { type: ["number", "null"] },
          vat: { type: ["number", "null"] },
          total: { type: ["number", "null"] },
        },
      },
      warnings: { type: "array", items: { type: "string" }, description: "Hebrew notes about anything unreadable, uncertain or inconsistent, naming the row" },
    },
    required: ["rows", "warnings"],
  },
};

const SYSTEM = `You extract line items from supplier invoices and delivery notes (mostly Hebrew, sometimes English) that were photographed or scanned. Call save_invoice exactly once.
Rules:
- Read only what is printed. Never guess or invent a value. If a cell is unreadable or empty use null, and add a warning (in Hebrew) naming the row by its item code or description.
- In Hebrew documents the first column is on the right. Map each printed column to the closest field; leave a field null if the document has no such column.
- Keep descriptions in their original language exactly as printed.
- Item codes (sku) are strings: keep leading zeros, dashes and letters.
- Numbers are plain numbers with "." as decimal separator and no thousands separator. Keep all printed decimals (for example 21.186).
- discount_pct is a percentage number, null when the discount column is empty.
- ref is the per-row reference, for example a delivery note number such as תמ9275. Copy it exactly as printed.
- One row per printed line item, in printed order. A description that wraps onto a second line is still one row.
- Do not output header rows, subtotal rows, VAT rows or notes as items. Put document totals in printed_totals only when printed on this page.
- The page may be one page of a longer document. That is fine.
- Check every row: qty x unit_price x (1 - discount/100) should equal total. If it does not, look at the image again. If it still differs, keep what is printed and add a warning.
- If the image is not an invoice or is unreadable, return rows: [] and explain in warnings.`;


const clean = (t) => String(t).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
const num = (v) => (typeof v === "number" && isFinite(v) ? v : NaN);

// בדיקת חשבון לכל שורה, והשוואת הסכום הכולל לסכום המודפס
function audit(inv) {
  const bad = [];
  (inv.rows || []).forEach((r, i) => {
    const q = num(r.qty), p = num(r.unit_price), t = num(r.total), d = num(r.discount_pct);
    if (![q, p, t].every(isFinite)) { bad.push({ i, why: "missing number" }); return; }
    const e = q * p * (1 - (isFinite(d) ? d : 0) / 100);
    if (Math.abs(e - t) > Math.max(0.05, Math.abs(t) * 0.01)) bad.push({ i, why: `qty*price=${e.toFixed(3)} but total=${t}` });
  });
  const sum = (inv.rows || []).reduce((s, r) => s + (isFinite(num(r.total)) ? r.total : 0), 0);
  const pr = inv.printed_totals?.subtotal_before_vat;
  const sumOff = isFinite(num(pr)) && Math.abs(sum - pr) > 0.05 ? { sum: +sum.toFixed(3), printed: pr } : null;
  return { bad, sumOff };
}

async function callClaude({ key, urls, models, image, mediaType, extraText, prior }) {
  const diag = [];
  let noThink = false;
  for (const url of urls) {
    for (let mi = 0; mi < models.length; mi++) {
      const model = models[mi];
      const content = [{ type: "image", source: { type: "base64", media_type: mediaType, data: image } }, { type: "text", text: extraText }];
      const body = { model, max_tokens: 16000, system: SYSTEM, tools: [TOOL], tool_choice: { type: "auto" }, messages: [{ role: "user", content }] };
      if (prior) body.messages = [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: mediaType, data: image } }, { type: "text", text: extraText + "\n\nPrevious extraction (to verify and correct):\n" + JSON.stringify(prior) }] }];
      let r;
      try { r = await fetch(url, { method: "POST", signal: AbortSignal.timeout(280000), headers: { "content-type": "application/json", "x-api-key": key, authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01" }, body: JSON.stringify(body) }); }
      catch (e) { diag.push(`${model}: ${e.message}`); break; }
      const text = await r.text();
      let data = null; try { data = JSON.parse(text); } catch { /* לא JSON */ }
      if (r.ok && data) {
        const block = (data.content || []).find((b) => b.type === "tool_use");
        if (block) return { invoice: block.input, model, usage: data.usage };
        diag.push(`${model}: no tool call`); break;
      }
      const msg = data?.error?.message || clean(text);
      diag.push(`[${model}] ${r.status}: ${msg}`);
      const modelProblem = data && (r.status === 404 || (r.status === 400 && /model/i.test(msg)));
      if (!modelProblem) break;
    }
  }
  throw new Error(diag.slice(0, 4).join(" | ") || "unknown");
}

export default async (req) => {
  let id;
  try { ({ id } = await req.json()); } catch { return; }
  if (!/^[a-f0-9-]{36}$/.test(id || "")) return;
  const store = getStore("invoice-jobs");
  const job = await store.get(`job-${id}`, { type: "json" }).catch(() => null);
  if (!job || job.status !== "queued") return; // רק מזהים שנוצרו על ידי invoice.mjs
  const save = (o) => store.setJSON(`job-${id}`, { ...o, t: Date.now() });
  try {
    await save({ status: "working", step: "reading" });
    const image = await store.get(`img-${id}`);
    if (!image) throw new Error("התמונה לא נמצאה");
    const key = env("ANTHROPIC_API_KEY");
    const base = (env("ANTHROPIC_BASE_URL") || "https://api.anthropic.com").replace(/\/$/, "");
    if (!key) throw new Error("אין גישה ל־Claude. בדוק ש־AI Features פעיל ב־Netlify.");
    const urls = /\/v1$/.test(base) ? [`${base}/messages`] : [`${base}/v1/messages`, `${base}/messages`];
    const models = [env("INVOICE_MODEL"), "claude-sonnet-5-5"].filter(Boolean);
    const ask = "חלץ את פרטי החשבונית ואת שורותיה מהתמונה, וקרא לכלי save_invoice.";

    let res = await callClaude({ key, urls, models, image, mediaType: job.mediaType || "image/jpeg", extraText: ask });
    let a = audit(res.invoice);
    const first = { count: a.bad.length, sumOff: !!a.sumOff };

    // סיבוב בדיקה: אם יש שורה שהחשבון שלה לא מסתדר או שהסכום שונה מהמודפס, קוראים שוב את התמונה ומתקנים
    if (a.bad.length || a.sumOff) {
      await save({ status: "working", step: "verifying" });
      const problems = [
        ...a.bad.map((b) => `Row ${b.i + 1} (${res.invoice.rows[b.i]?.sku || res.invoice.rows[b.i]?.description || ""}): ${b.why}`),
        a.sumOff ? `Sum of row totals ${a.sumOff.sum} differs from the printed subtotal ${a.sumOff.printed}: a row may be missing, duplicated or misread.` : null,
      ].filter(Boolean).join("\n");
      const fixAsk = "Look at the image again and check the extraction below against it, digit by digit. These problems were found:\n" + problems +
        "\nFix only what the image clearly supports (wrong digit, missing row, shifted column) and call save_invoice with the FULL corrected list of rows. If a value is truly unreadable keep it and add a Hebrew warning naming the row.";
      try {
        const res2 = await callClaude({ key, urls, models: [res.model], image, mediaType: job.mediaType || "image/jpeg", extraText: fixAsk, prior: res.invoice });
        const a2 = audit(res2.invoice);
        const score = (x) => x.bad.length + (x.sumOff ? 3 : 0);
        if (score(a2) <= score(a)) { res = res2; a = a2; }
      } catch { /* נשארים עם הקריאה הראשונה */ }
    }
    res.invoice.warnings = res.invoice.warnings || [];
    if (a.sumOff) res.invoice.warnings.push(`סכום השורות (${a.sumOff.sum}) שונה מהסכום המודפס (${a.sumOff.printed}). ייתכן ששורה חסרה או שגויה.`);
    await save({ status: "done", invoice: res.invoice, model: res.model, usage: res.usage, firstPass: first });
  } catch (e) {
    await save({ status: "error", error: String(e.message || e).slice(0, 400) });
  } finally {
    await store.delete(`img-${id}`).catch(() => {});
  }
};
