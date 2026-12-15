// שמירת מחירי יחידה אחרונים לכל ספק ומוצר, לצורך התראה על עליית מחיר (נשמר ב־Netlify Blobs).
// GET  /ai/prices            -> { prices: { "ספק|מק״ט": { p, d, n } } }
// POST /ai/prices {items:{}} -> ממזג את הפריטים ושומר
// הגנה: בקשה רק מדף של האתר עצמו, והגבלת קצב. אין סיסמה, כמו בקליטת החשבוניות.
import { getStore } from "@netlify/blobs";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default async (req) => {
  if (req.method !== "GET" && req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const from = req.headers.get("origin") || req.headers.get("referer") || "";
  try {
    if (!from || new URL(from).host !== new URL(req.url).host) return json({ error: "Forbidden" }, 403);
  } catch { return json({ error: "Forbidden" }, 403); }

  const store = getStore("prices");
  let db = (await store.get("all", { type: "json" }).catch(() => null)) || {};
  if (req.method === "GET") return json({ prices: db });

  let body;
  try { body = await req.json(); } catch { return json({ error: "בקשה לא תקינה" }, 400); }
  const items = body && typeof body.items === "object" && body.items ? body.items : null;
  if (!items) return json({ error: "חסרים נתונים" }, 400);
  const keys = Object.keys(items);
  if (keys.length > 500) return json({ error: "יותר מדי פריטים" }, 413);
  for (const k of keys) {
    const v = items[k];
    if (k.length > 200 || !v || typeof v.p !== "number" || !(v.p > 0) || v.p > 1e7) continue;
    db[k] = { p: v.p, d: String(v.d || "").slice(0, 20), n: String(v.n || "").slice(0, 120) };
  }
  if (Object.keys(db).length > 20000) return json({ error: "המאגר מלא" }, 413);
  await store.setJSON("all", db);
  return json({ ok: true, count: Object.keys(db).length });
};

export const config = {
  path: "/ai/prices",
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
