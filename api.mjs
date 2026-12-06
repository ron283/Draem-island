import { getStore } from "@netlify/blobs";

const DEFAULT_SETTINGS = [
  { id: "restaurant", name: "מסעדה", fields: [["base", "מסעדה"], ["transfer1", "העברה 1"], ["transfer2", "העברה 2"]], suppliers: 10 },
  { id: "foodtruck", name: "פודטראק", fields: [["base", "פודטראק"], ["transfer1", "העברה 1"]], suppliers: 5 },
  { id: "farm", name: "משק", fields: [["base", "משק"]], suppliers: 2 },
  { id: "operations", name: "תפעול", fields: [["base", "תפעול"]], suppliers: 2 },
  { id: "spa", name: "ספא", fields: [["base", "ספא"]], suppliers: 0 }
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function loadSettings(store) {
  const saved = await store.get("settings", { type: "json" });
  return Array.isArray(saved) ? saved : DEFAULT_SETTINGS;
}

async function loadReports(store) {
  const { blobs } = await store.list({ prefix: "reports/" });
  const items = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return items
    .filter(Boolean)
    .sort((a, b) =>
      a.report_date === b.report_date
        ? b.created_at - a.created_at
        : a.report_date < b.report_date ? 1 : -1
    );
}

export default async (req) => {
  try {
    // סיסמה (אופציונלי): מגדירים משתנה סביבה APP_PASSWORD ב-Netlify
    const password = process.env.APP_PASSWORD;
    if (password && req.headers.get("x-app-password") !== password) {
      return json({ error: "נדרשת סיסמה" }, 401);
    }

    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api/, "").replace(/\/$/, "");
    const store = getStore({ name: "dream-island", consistency: "strong" });

    if (req.method === "GET" && path === "/data") {
      return json({ settings: await loadSettings(store), reports: await loadReports(store) });
    }

    if (req.method === "GET" && path === "/reports") {
      return json({ reports: await loadReports(store) });
    }

    if (req.method === "POST" && path === "/reports") {
      let body = {};
      try { body = await req.json(); } catch { body = {}; }

      if (!body.date || !body.data) {
        return json({ error: "חסר תאריך או נתוני דוח" }, 400);
      }

      let id = body.id;
      if (id && !/^[a-f0-9]{8,64}$/.test(id)) {
        return json({ error: "מזהה דוח לא תקין" }, 400);
      }
      if (!id) id = crypto.randomUUID().replace(/-/g, "");

      const key = "reports/" + id;
      const existing = await store.get(key, { type: "json" });

      await store.setJSON(key, {
        id,
        report_date: body.date,
        data: body.data,
        created_at: existing?.created_at || Date.now()
      });

      return json({ ok: true, id });
    }

    if (req.method === "DELETE" && path === "/reports") {
      const id = url.searchParams.get("id");
      if (!id || !/^[a-f0-9]{8,64}$/.test(id)) return json({ error: "חסר מזהה דוח" }, 400);
      await store.delete("reports/" + id);
      return json({ ok: true });
    }

    if (req.method === "POST" && path === "/settings") {
      let body;
      try { body = await req.json(); } catch { body = null; }
      if (!Array.isArray(body)) return json({ error: "הגדרות לא תקינות" }, 400);
      await store.setJSON("settings", body);
      return json({ ok: true });
    }

    return json({ error: "לא נמצא" }, 404);
  } catch (error) {
    return json({ error: "שגיאת מערכת: " + error.message }, 500);
  }
};

export const config = { path: "/api/*" };
