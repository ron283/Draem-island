// קליטת חשבוניות: נקודת הכניסה של הדף. שומרת את התמונה, מפעילה עיבוד ברקע (invoice-background.mjs),
// ועונה על בדיקות מצב (GET ?id=...). כך קריאה איטית ומדויקת לא נחתכת בגלל מגבלת זמן.
// הגנה: הגבלת קצב, בדיקה שהבקשה מגיעה מהאתר עצמו, וסיסמה אם הוגדרה (INVOICE_PASSWORD / APP_PASSWORD / PASSWORD / SITE_PASSWORD).
import { getStore } from "@netlify/blobs";

const env = (k) => (typeof Netlify !== "undefined" && Netlify.env?.get?.(k)) || process.env[k];
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default async (req) => {
  if (req.method !== "POST" && req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const from = req.headers.get("origin") || req.headers.get("referer") || "";
  try {
    if (!from || new URL(from).host !== new URL(req.url).host) return json({ error: "Forbidden" }, 403);
  } catch { return json({ error: "Forbidden" }, 403); }

  const pw = env("INVOICE_PASSWORD") || env("APP_PASSWORD") || env("PASSWORD") || env("SITE_PASSWORD");
  if (pw && req.headers.get("x-app-password") !== pw) return json({ error: "סיסמה שגויה" }, 401);

  const store = getStore("invoice-jobs");

  if (req.method === "GET") {
    const id = new URL(req.url).searchParams.get("id") || "";
    if (!/^[a-f0-9-]{36}$/.test(id)) return json({ error: "מזהה לא תקין" }, 400);
    const job = await store.get(`job-${id}`, { type: "json" }).catch(() => null);
    if (!job) return json({ status: "missing" }, 404);
    // עבודה שנתקעה יותר מ־12 דקות נחשבת כושלת
    if ((job.status === "queued" || job.status === "working") && Date.now() - (job.t || 0) > 12 * 60 * 1000) return json({ status: "error", error: "העיבוד נתקע. נסה שוב." });
    return json(job);
  }

  let body;
  try { body = await req.json(); } catch { return json({ error: "בקשה לא תקינה" }, 400); }
  const { image, mediaType = "image/jpeg" } = body || {};
  if (!image || typeof image !== "string") return json({ error: "לא נשלחה תמונה" }, 400);
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mediaType)) return json({ error: "סוג תמונה לא נתמך" }, 400);
  if (image.length > 5_000_000) return json({ error: "התמונה גדולה מדי" }, 413);

  const id = crypto.randomUUID();
  await store.set(`img-${id}`, image);
  await store.setJSON(`job-${id}`, { status: "queued", mediaType, t: Date.now() });
  let r;
  try {
    r = await fetch(new URL("/.netlify/functions/invoice-background", req.url), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }),
    });
  } catch (e) { return json({ error: "הפעלת העיבוד נכשלה: " + e.message }, 502); }
  if (r.status !== 202 && !r.ok) {
    await store.delete(`img-${id}`).catch(() => {});
    return json({ error: `הפעלת העיבוד ברקע נכשלה (${r.status}). ודא שהקובץ invoice-background.mjs נמצא ב־netlify/functions.` }, 502);
  }
  return json({ id });
};

export const config = {
  path: "/ai/invoice",
  // בדיקות מצב כל כמה שניות, לכן המגבלה גבוהה יחסית
  rateLimit: { windowLimit: 90, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
