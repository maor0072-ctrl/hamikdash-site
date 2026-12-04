// נר לאחד נר למאה (04.12.2026): צירוף שם לספר הכללי, 30 יום, הארכה, הסרה ורשימה ציבורית.
// CounterDO אמיתי על node:sqlite בזיכרון, ונתיבי ה-Worker מול ספר מדומה. מריצים: node worker/_test_ner.mjs
import { DatabaseSync } from "node:sqlite";
import { CounterDO } from "./tehillim-counter-do.js";
import worker from "./tehillim.js";

let fails = 0;
function check(name, cond, extra) {
  console.log((cond ? "  PASS  " : "  FAIL  ") + name + (extra ? "   " + extra : ""));
  if (!cond) fails++;
}
const DAY = 86400000;
let NOW = Date.parse("2026-12-04T12:00:00+02:00");
Date.now = () => NOW;

const db = new DatabaseSync(":memory:");
const sql = { exec: (q, ...a) => { const st = db.prepare(q); const isSel = /^\s*SELECT/i.test(q);
  const rows = isSel ? st.all(...a) : (st.run(...a), []); return { toArray: () => rows }; } };
const counterDo = new CounterDO({ storage: { sql } }, {});

const books = {
  book1: { ok: true, exists: true, status: "open", closedBy: "", kind: "private", patientName: "שמואל", motherName: "רחל", gender: "m", intent: "refua", intentOther: "" },
  book2: { ok: true, exists: true, status: "open", closedBy: "", kind: "private", patientName: "אסתר", motherName: "מלכה", gender: "f", intent: "refua", intentOther: "" },
};
const stub = (fn) => ({ fetch: async (u, init) => {
  const op = new URL(u).pathname.slice(1);
  const body = init && init.body ? JSON.parse(init.body) : {};
  return new Response(JSON.stringify(await fn(op, body)));
} });
const env = {
  TEHILLIM_TOKEN_SECRET: "test-secret",
  BOOK: { idFromName: (n) => n, get: (id) => stub((op, body) => {
    if (op === "counts") return books[id] || { ok: true, exists: false };
    if (op === "shut") { books[id].status = "closed"; books[id].closedBy = "owner"; return { ok: true }; }
    if (op === "state") return Object.assign({ units: [] }, books[id]);
    if (op === "roster") return { ok: true, readers: [] };
    return { ok: true };
  }) },
  COUNTER: { idFromName: (n) => n, get: () => ({ fetch: (u, init) => counterDo.fetch(new Request(u, init)) }) },
};

// טוקן ניהול אמיתי דרך יצירת ספר אינה זמינה כאן - מחשבים אותו כמו השרת.
async function man(id) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.TEHILLIM_TOKEN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(id + ":m")));
  return id + "." + Buffer.from(sig).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 22);
}
const H = "https://t.hamikdash.co.il";
async function call(path, body) {
  const init = body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {};
  const r = await worker.fetch(new Request(H + path, init), env, {});
  return { status: r.status, d: await r.json() };
}

const t1 = await man("book1");
let r = await call("/api/manage/" + t1 + "/state");
check("מסך הניהול: לא מצורף בהתחלה", r.d.ok && r.d.ner === null, JSON.stringify(r.d.ner));

r = await call("/api/manage/" + t1 + "/ner", { action: "add" });
check("צירוף מחזיר joined ותוקף של 30 יום", r.d.ok && r.d.joined && r.d.until === NOW + 30 * DAY);
check("התווית נשמרת מוכנה", r.d.label === "לרפואת שמואל בן רחל", r.d.label);

r = await call("/api/manage/" + t1 + "/ner", { action: "add" });
check("צירוף כפול אינו מאריך", r.d.until === NOW + 30 * DAY);

r = await call("/api/manage/" + (await man("book2")) + "/ner", { action: "add" });
r = await call("/api/ner");
check("הרשימה הציבורית מחזירה את שני השמות", r.d.ok && r.d.n === 2 && r.d.names.includes("לרפואת אסתר בת מלכה"), JSON.stringify(r.d));

NOW += 10 * DAY;
r = await call("/api/manage/" + t1 + "/ner", { action: "extend" });
check("הארכה מוסיפה 30 יום על סוף התוקף", r.d.until === NOW - 10 * DAY + 60 * DAY);

r = await call("/api/manage/" + t1 + "/state");
check("מסך הניהול מציג את התוקף", r.d.ner && r.d.ner.until === NOW + 50 * DAY);

NOW += 25 * DAY; // book2 פג (35 יום), book1 בתוקף
r = await call("/api/ner");
check("שם שפג תוקפו יורד מהרשימה", r.d.n === 1 && r.d.names[0] === "לרפואת שמואל בן רחל", JSON.stringify(r.d.names));

r = await call("/api/manage/" + t1 + "/ner", { action: "remove" });
r = await call("/api/ner");
check("הסרה מוציאה מהרשימה", r.d.n === 0);

r = await call("/api/manage/" + t1 + "/ner", { action: "add" });
r = await call("/api/manage/" + t1 + "/close", { reason: "filled" });
r = await call("/api/ner");
check("ספר שנסגר יוצא מהרשימה", r.d.n === 0);
r = await call("/api/manage/" + t1 + "/ner", { action: "add" });
check("אי אפשר לצרף ספר סגור", r.status === 409);

r = await call("/api/manage/book2.badsignature000000000/ner", { action: "add" });
check("בלי טוקן ניהול תקין - נדחה", r.status === 403);
r = await call("/api/manage/" + (await man("klali")) + "/ner", { action: "add" });
check("הספר הכללי אינו מצטרף לעצמו", r.status === 403);
r = await call("/api/manage/" + (await man("book2")) + "/ner", { action: "bogus" });
check("פעולה לא מוכרת - 400", r.status === 400);

console.log(fails ? "\n" + fails + " נכשלו" : "\nהכל עבר");
process.exit(fails ? 1 : 0);
