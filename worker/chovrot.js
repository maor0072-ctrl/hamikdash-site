// בס"ד
// hamikdash-chovrot - חוברות מתנה להורדה (סשן השיווק, טופיק 21668, 04.12.2026).
// הטופס בדפי /chovrot/<חוברת>/ שולח לכאן (ראוט hamikdash.co.il/api/chovrot), וכל
// מוריד נכתב כשורה בגיליון "לידים - חוברות מתנה" דרך ה-proxy של Composio.
// ההסכמה לדיוור נפרדת מההורדה ונשמרת עם הנוסח שהוצג, כדי שיהיה תיעוד לפי חוק הספאם.
// אין כאן שליחה החוצה למוריד - רק כתיבה לגיליון והחזרת קישור הקובץ.

const SHEET_ID = "1VD2-UNV3FOElXu3dU7-T2MgV7YzBAPeA-tzYSEnks-w";
const COMPOSIO_USER = "maor0072@gmail.com";
const SHEETS_ACCOUNT = "ca_vYAFkkVO1drE";

// רק חוברות שרשומות כאן ניתנות להורדה דרך הטופס.
const BOOKLETS = {
  chanuka: "/chovrot/files/shmona-nerot-shmona-milim.pdf",
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function clean(s, max) {
  return String(s == null ? "" : s).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

async function appendRow(env, row) {
  const res = await fetch("https://backend.composio.dev/api/v3/tools/execute/proxy", {
    method: "POST",
    headers: { "x-api-key": env.COMPOSIO_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      user_id: COMPOSIO_USER,
      connected_account_id: SHEETS_ACCOUNT,
      endpoint: "https://sheets.googleapis.com/v4/spreadsheets/" + SHEET_ID +
        "/values/A1:H1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",
      method: "POST",
      body: { values: [row] },
    }),
  });
  // 200 של ה-proxy אינו הצלחה; הסטטוס של גוגל יושב בפנים.
  if (!res.ok) { console.log("proxy failed", res.status); return false; }
  const out = await res.json().catch(() => null);
  const ok = out && out.status >= 200 && out.status < 300;
  if (!ok) console.log("sheets rejected", JSON.stringify(out).slice(0, 400));
  return ok;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);
    let data = {};
    try {
      const ct = request.headers.get("Content-Type") || "";
      if (ct.includes("application/json")) data = await request.json();
      else data = Object.fromEntries((await request.formData()).entries());
    } catch (e) {
      return json({ ok: false, error: "bad body" }, 400);
    }
    const booklet = clean(data.booklet, 30);
    const file = BOOKLETS[booklet];
    if (!file) return json({ ok: false, error: "booklet" }, 400);
    if (data.website) return json({ ok: true, file }); // מלכודת בוטים: שדה נסתר שאדם לא ממלא
    const name = clean(data.name, 80);
    const phone = clean(data.phone, 30);
    const mail = clean(data.mail, 120);
    const digits = phone.replace(/\D/g, "");
    if (name.length < 2) return json({ ok: false, error: "name" }, 400);
    if (digits.length < 9 || digits.length > 13) return json({ ok: false, error: "phone" }, 400);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return json({ ok: false, error: "mail" }, 400);
    const consent = data.consent === "yes" || data.consent === true || data.consent === "on";
    const when = new Date().toLocaleString("he-IL", { timeZone: "Asia/Jerusalem" });
    const ok = await appendRow(env, [
      when, name, phone, mail, consent ? "כן" : "לא",
      consent ? clean(data.consent_text, 300) : "",
      booklet, clean(data.src || "direct", 40),
    ]);
    // גם אם הכתיבה לגיליון נכשלה, מי שמילא מקבל את החוברת - התקלה שלנו אינה שלו.
    return json({ ok, file }, 200);
  },
};
