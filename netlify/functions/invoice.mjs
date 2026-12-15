// קליטת חשבוניות בעזרת Claude. מקבל תמונה של דף חשבונית ומחזיר את שורות החשבונית מסודרות.
// הגנה: הגבלת קצב בקוד (ראה config בסוף), בדיקה שהבקשה מגיעה מהאתר עצמו, וסיסמה אם הוגדרה
// (משתנה סביבה INVOICE_PASSWORD, או APP_PASSWORD / PASSWORD / SITE_PASSWORD). בלי משתנה כזה אין סיסמה.
// את המפתח והכתובת של Claude מזריקה Netlify (AI Gateway), ואם הגדרת בעצמך ANTHROPIC_API_KEY, הוא ישמש במקום.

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

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // הבקשה חייבת להגיע מדף של האתר עצמו (דפדפן שולח Origin או Referer)
  const from = req.headers.get("origin") || req.headers.get("referer") || "";
  try {
    if (!from || new URL(from).host !== new URL(req.url).host) return json({ error: "Forbidden" }, 403);
  } catch { return json({ error: "Forbidden" }, 403); }

  // סיסמה: רק אם הוגדרה
  const pw = env("INVOICE_PASSWORD") || env("APP_PASSWORD") || env("PASSWORD") || env("SITE_PASSWORD");
  if (pw && req.headers.get("x-app-password") !== pw) return json({ error: "סיסמה שגויה" }, 401);

  let body;
  try { body = await req.json(); } catch { return json({ error: "בקשה לא תקינה" }, 400); }
  const { image, mediaType = "image/jpeg" } = body || {};
  if (!image || typeof image !== "string") return json({ error: "לא נשלחה תמונה" }, 400);
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mediaType)) return json({ error: "סוג תמונה לא נתמך" }, 400);
  if (image.length > 5_000_000) return json({ error: "התמונה גדולה מדי" }, 413);

  const key = env("ANTHROPIC_API_KEY");
  const base = (env("ANTHROPIC_BASE_URL") || "https://api.anthropic.com").replace(/\/$/, "");
  if (!key) return json({ error: "אין גישה ל־Claude. בדוק ש־AI Features פעיל ב־Netlify ושבוצעה לפחות פריסה אחת." }, 500);

  const models = [env("INVOICE_MODEL"), "claude-sonnet-5-5", "claude-sonnet-4-5-20250929"].filter(Boolean);
  // כתובות אפשריות: רוב השערים מצפים ל־/v1/messages. אם הכתובת כבר מסתיימת ב־/v1, לא מוסיפים אותו פעמיים.
  const urls = /\/v1$/.test(base) ? [`${base}/messages`] : [`${base}/v1/messages`, `${base}/messages`];
  const diag = [];
  const where = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return "?"; } };
  const clean = (t) => String(t).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  for (const url of urls) {
    for (const model of models) {
      let r;
      try {
        r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": key, authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({
            model,
            max_tokens: 8000,
            system: SYSTEM,
            tools: [TOOL],
            // המודל החדש לא תומך בכפיית כלי (tool/any), לכן auto. ההוראה בפרומפט מחייבת לקרוא לכלי
            tool_choice: { type: "auto" },
            messages: [{
              role: "user",
              content: [
                { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
                { type: "text", text: "חלץ את פרטי החשבונית ואת שורותיה מהתמונה, וקרא לכלי save_invoice." },
              ],
            }],
          }),
        });
      } catch (e) { diag.push(`${where(url)} ${model}: ${e.message}`); break; }
      const text = await r.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* לא JSON */ }
      if (r.ok && data) {
        const block = (data.content || []).find((b) => b.type === "tool_use");
        if (!block) { const t = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join(" ").slice(0, 160); return json({ error: "המודל לא החזיר נתונים מובנים" + (t ? ": " + t : "") }, 502); }
        return json({ invoice: block.input, model, usage: data.usage });
      }
      const msg = data?.error?.message || clean(text);
      diag.push(`${where(url)} [${model}] ${r.status}${data ? "" : " (לא JSON)"}: ${msg}`);
      // אם זו לא שגיאת JSON של המודל (למשל דף 404), אין טעם לנסות מודל אחר באותה כתובת
      const modelProblem = data && (r.status === 404 || (r.status === 400 && /model/i.test(msg)));
      if (!modelProblem) break;
    }
  }
  return json({ error: "הקריאה ל־Claude נכשלה. " + diag.slice(0, 4).join(" | ") }, 502);
};

export const config = {
  path: "/ai/invoice",
  // עד 12 בקשות בדקה לכל כתובת IP. מגביל נזק אם מישהו מוצא את הכתובת.
  rateLimit: { windowLimit: 12, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
