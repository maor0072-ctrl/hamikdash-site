// תהילים ישראל - ה-Worker של מודול חלוקת ספר התהילים באתר המקדש.
//
// הדפוס מועתק במכוון מ-worker/shema.js ו-worker/neshama.js: ES module אחד
// כנקודת כניסה, ניתוב לפי url.pathname, CORS מול רשימת מקורות סגורה, טוקנים
// חתומים HMAC-SHA256 דרך crypto.subtle, ו-502 בשגיאה במקום אישור שקרי.
//
// מה שונה כאן: המצב אינו ב-KV אלא בשני Durable Objects.
//   BookDO    - אחד לכל ספר, מחזיק את 171 היחידות (ראה tehillim-book-do.js)
//   CounterDO - אחד לכל המערכת, מחזיק את המונה הגלובלי
// ה-KV נשאר לאינדקס הספרים בלבד, שאינו נתון תחרות.

export { BookDO } from "./tehillim-book-do.js";
export { CounterDO } from "./tehillim-counter-do.js";

import { UNITS } from "./tehillim-units.js";
import { handlePersonal } from "./tehillim-personal.js";
import { inQuietWindow } from "./tehillim-quiet.js";
import { offlineBase } from "./tehillim-offline.js";
import {
  selectItems,
  renderCatalog,
  cleanGroupUrl,
  pickGroup,
  isIdle,
  pickGeneral,
  pickSuggest,
  labelFor,
  chapterStats,
} from "./tehillim-catalog.js";

const ALLOWED = [
  "https://hamikdash.co.il",
  "https://www.hamikdash.co.il",
  "https://t.hamikdash.co.il",
  "http://127.0.0.1:8903",
];

const SITE = "https://hamikdash.co.il";
const SHORT = "https://t.hamikdash.co.il";
const FROM_ADDR = "info@hamikdash.co.il";
const FROM_NAME = "אורות האמונה - אתר המקדש";

// בסיס המונה (קריאה מחוץ לאתר, ועוד 2 ספרים על כל שבת שיצאה) - ראו tehillim-offline.js.

const DEFAULT_BUDGET_MS = 60 * 60 * 1000; // שעה. קבוע בפרוסה 1 (הכרעה א4).
const UNIT_COUNT = UNITS.length;

// הקריאה הכללית - הייעוד הרוחני כפי שנקבע בהכרעות.
const KLALI_ID = "klali";
const KLALI_META = {
  kind: "klali",
  patientName: "",
  motherName: "",
  gender: "",
  intent: "klali",
  openerName: "אורות האמונה - בני משה",
  budgetMs: DEFAULT_BUDGET_MS,
  title: "להצלחת תורמי העמותה, חברי פרויקט שמע ישראל, והפועלים למען עם ישראל בכל מקום",
};

// ===== סגירת ספר על ידי הפותח (הכרעות ט5, ט6) =====
// הסיבות שהפותח בוחר. נשמרות לפותח בלבד; לקוראים יוצאת רק ההודעה הניטרלית.
const CLOSE_REASONS = ["filled", "deceased", "stop", "other"];

// מספר הפרקים (מתוך 150) שנקראו, מתוך units של snapshot.
function chaptersReadOf(units) {
  let states = "";
  for (const u of units || []) states += u.s === "read" ? "r" : u.s === "taken" ? "t" : "f";
  return chapterStats(states).read;
}

// ההודעה לקוראים שנכנסים לספר סגור. בלי סיבה, בלי "נפטר" - מכבדת וניטרלית.
function closedMessage(n) {
  const read = n === 1 ? "נקרא בו פרק אחד" : "נקראו בו " + n + " פרקים";
  return "הספר נסגר לבקשת מי שפתח אותו. " + read + ". תודה לכל מי שקרא והתפלל.";
}

// ===== עזרי תשובה =====

function cors(origin) {
  const ok = origin && ALLOWED.indexOf(origin) !== -1;
  return {
    "Access-Control-Allow-Origin": ok ? origin : SITE,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function json(data, status, origin, extra) {
  const h = Object.assign(
    { "content-type": "application/json; charset=utf-8" },
    cors(origin),
    extra || {}
  );
  return new Response(JSON.stringify(data), { status: status || 200, headers: h });
}

// בשגיאה מחזירים 502 ולא אישור שקרי. אדם שראה "נשמר" חייב שזה יהיה נכון.
function fail(msg, origin, status) {
  return json({ ok: false, error: msg }, status || 502, origin);
}

// ===== טוקנים חתומים =====

function b64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

// הקישור חייב להיות קצר: זה מה שנשלח לקבוצת וואטסאפ, וטוקן בן מאה תווים
// נראה כמו ספאם ונשבר בשורה. לכן:
//
//   ציבורי  t.hamikdash.co.il/<bookId>          - המזהה עצמו הוא ההרשאה.
//           bookId הוא תשעה בתים אקראיים (72 ביט) ואינו ניתן לניחוש, ולכן
//           חתימה עליו אינה מוסיפה שום הגנה - רק אורך.
//   ניהול   t.hamikdash.co.il/m/<bookId>.<sig>  - חתום, כי הרשאת הניהול
//           חייבת לא להיות נגזרת מהקישור הציבורי שמופץ לכולם.

const SIG_LEN = 22; // 132 ביט מתוך ה-HMAC. מספיק בהרבה, וקצר.
const ID_RE = /^[A-Za-z0-9_-]{4,24}$/;

async function manageSig(bookId, secret) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(bookId + ":m"));
  return b64url(new Uint8Array(sig)).slice(0, SIG_LEN);
}

async function publicToken(bookId) {
  return bookId;
}

async function manageToken(bookId, secret) {
  return bookId + "." + (await manageSig(bookId, secret));
}

// ===== ניהול הספרים שפתחתי (יעקב, 15.12.2026) =====
// אנשים לא מוצאים את המייל עם קישור הניהול. מי שמוסר את הטלפון ואת המייל
// שמסר בפתיחת הספר מקבל את כל הספרים שפתח, ואת טוקן הבעלים לשמירה במכשיר.
function normPhone(v) {
  return String(v || "").replace(/[^0-9]/g, "").replace(/^972/, "0");
}
function normEmail(v) {
  return String(v || "").trim().toLowerCase().slice(0, 80);
}
async function openerKeys(phone, email, secret) {
  const ph = normPhone(phone);
  const em = normEmail(email);
  if (!/^0\d{8,9}$/.test(ph) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return null;
  return {
    okey: (await manageSig("op:" + ph, secret)).slice(0, 20),
    ekey: (await manageSig("oe:" + em, secret)).slice(0, 20),
  };
}
async function ownerToken(k, secret) {
  return k.okey + "." + k.ekey + "." + (await manageSig("own:" + k.okey + "." + k.ekey, secret));
}
async function ownerFromToken(t, secret) {
  const parts = String(t || "").split(".");
  if (parts.length !== 3) return null;
  const want = await manageSig("own:" + parts[0] + "." + parts[1], secret);
  if (!sameSig(parts[2], want)) return null;
  return { okey: parts[0], ekey: parts[1] };
}
async function openerIndexAdd(env, bookId, phone, email, at) {
  const k = await openerKeys(phone, email, env.TEHILLIM_TOKEN_SECRET);
  if (!k) return false;
  await doCall(counter(env), "opener-add", { okey: k.okey, ekey: k.ekey, bookId: bookId, at: at });
  return true;
}

// השוואה בזמן קבוע. השוואת מחרוזות רגילה מדליפה כמה תווים התאימו.
function sameSig(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ===== קלט =====

const NAME_RE = /^[֐-׿\s'"`\-]{2,40}$/;

// תבנית "X בן/בת Y" - אותו אימות כפול שכבר עובד בטפסים הקיימים של האתר.
function cleanName(v) {
  const s = String(v == null ? "" : v).trim().replace(/\s+/g, " ");
  return NAME_RE.test(s) ? s : null;
}

function cleanFree(v, max) {
  return String(v == null ? "" : v)
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max || 120);
}

function cleanIdxs(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) {
    const n = Number(x);
    if (!Number.isInteger(n) || n < 0 || n >= UNIT_COUNT) return null;
    if (out.indexOf(n) === -1) out.push(n);
  }
  // הכרעה 3: אין תקרה על כמה פרקים מסמנים, גם ספר שלם
  if (!out.length || out.length > UNIT_COUNT) return null;
  return out;
}

function newId() {
  const b = new Uint8Array(9);
  crypto.getRandomValues(b);
  return b64url(b);
}

// ===== גישה ל-Durable Objects =====

function book(env, bookId) {
  return env.BOOK.get(env.BOOK.idFromName(bookId));
}

function counter(env) {
  return env.COUNTER.get(env.COUNTER.idFromName("global"));
}

// תקרה לדיווחי תהילים אישי: עד 600 יחידות בשעה לכל כתובת IP, בזיכרון המופע.
// קריאה יומית מלאה היא לכל היותר 171 יחידות, כך שגם משפחה עם כמה מכשירים
// על אותה רשת לא נחסמת; מי שמנסה לנפח את המונה נעצר. לא הגנה מושלמת (כל
// מופע סופר לבד) - מטרתה לחסום הצפה מסקריפט, לא לאמת קריאה.
const PREAD_WINDOW_MS = 60 * 60 * 1000;
const PREAD_MAX = 600;
const preadByIp = new Map();
export function personalReadAllowed(ip, n, now) {
  const key = ip || "?";
  let e = preadByIp.get(key);
  if (!e || now - e.start > PREAD_WINDOW_MS) e = { start: now, used: 0 };
  if (e.used + n > PREAD_MAX) return false;
  e.used += n;
  preadByIp.set(key, e);
  if (preadByIp.size > 5000) {
    for (const [k, v] of preadByIp) if (now - v.start > PREAD_WINDOW_MS) preadByIp.delete(k);
  }
  return true;
}

async function doCall(stub, op, body) {
  const r = await stub.fetch("https://do/" + op, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}

// תיבת הסימון בטופס שולחת true או false. מקבלים גם "1" ו-"true" ולא שום דבר אחר.
// ברירת המחדל היא כן לפרסם - הכרעת יעקב, ג1 ב-11.10.2026: קטלוג שאינו ברירת מחדל
// נשאר ריק ואינו מביא אף אחד. מי שאינו רוצה מסיר את הסימון, או מכבה במסך הניהול.
const CATALOG_DEFAULT_ON = true;

function wantsListing(v) {
  if (v === undefined || v === null || v === "") return CATALOG_DEFAULT_ON;
  return v === true || v === 1 || v === "1" || v === "true";
}

// ===== קבוצת הוואטסאפ הכללית =====

// הקובץ יושב ב-GitHub Pages ונערך ביד. כשל בשליפה או קובץ שבור = אין קבוצה,
// ולא שגיאה: הכפתורים פשוט אינם מוצגים.
async function currentGroup() {
  try {
    const r = await fetch(SITE + "/tehillim/groups.json", { cf: { cacheTtl: 60, cacheEverything: true } });
    if (!r.ok) return null;
    return pickGroup(await r.json());
  } catch (e) {
    return null;
  }
}

// ===== הקטלוג הציבורי =====

// שולף חי מכל ספר רשום (במקביל) ובונה את הרשימה. הקריאה הכללית נכנסת תמיד,
// בלי תלות ברישום: היא הספר הציבורי של העמותה עצמה.
async function catalogItems(env) {
  // הקריאה הכללית נוצרת בעצלתיים, בפעם הראשונה שמישהו לוחץ עליה. בלי השורה
  // הזאת קטלוג שנפתח לפני כן היה מציג אותה חסרה. reopen אידמפוטנטי: ספר
  // פתוח לא משתנה, וספר שנסגר נפתח מחדש כפי שהיה קורה בכל מקרה.
  try {
    await doCall(book(env, KLALI_ID), "reopen", { meta: KLALI_META });
  } catch (e) {
    /* תידלג בבנייה */
  }
  const reg = await doCall(counter(env), "catalog-list", { limit: 60 });
  const ids = reg && reg.ok ? reg.books.map((b) => b.id) : [];
  const all = [KLALI_ID].concat(ids.filter((id) => id !== KLALI_ID));
  const rows = await bookRows(env, all);
  const now = Date.now();
  const sticky = await generalSticky(env, rows, now);
  return selectItems(rows, now, sticky);
}

// קריאה כפולה עוברת לספר אחר. הסדר: ספרים פתוחים בקטלוג, הקרוב לסיום קודם (שם
// כל פרק מקרב סגירה), ואחריהם הקריאה הכללית, שנפתחת מחדש תמיד. ספר שנגמר בזכות
// ההעברה נפתח לסבב נוסף בדיוק כמו בסימון רגיל. מחזיר [{i, to, label}].
async function placeOverflow(env, fromId, idxs, readerKey, readerName) {
  const reg = await doCall(counter(env), "catalog-list", { limit: 60 });
  const ids = (reg && reg.ok ? reg.books.map((x) => x.id) : []).filter((id) => id !== KLALI_ID && id !== fromId);
  const rows = (await bookRows(env, ids)).filter((x) => x && x.exists && x.status === "open");
  const readOf = (x) => (x.states || "").split("r").length - 1;
  rows.sort((a, b) => readOf(b) - readOf(a));
  const order = rows.map((x) => ({ id: x.id, label: overflowLabel(x) }));
  if (fromId !== KLALI_ID) order.push({ id: KLALI_ID, label: "לקריאה הכללית" });

  let left = idxs.slice();
  const placed = [];
  for (const dest of order) {
    if (!left.length) break;
    const stub = book(env, dest.id);
    let r;
    try {
      if (dest.id === KLALI_ID) await doCall(stub, "reopen", { meta: KLALI_META });
      r = await doCall(stub, "read", { readerKey: readerKey, idxs: left, readerName: readerName });
    } catch (e) {
      continue;
    }
    if (!r || !r.ok || !r.read || !r.read.length) continue;
    for (const i of r.read) placed.push({ i: i, to: dest.id, label: dest.label });
    left = left.filter((i) => r.read.indexOf(i) === -1);
    if (r.closed) {
      try {
        await doCall(counter(env), "book-done", {});
      } catch (e) {
        /* לא קריטי */
      }
      try {
        await doCall(stub, "reopen", { meta: dest.id === KLALI_ID ? KLALI_META : {} });
      } catch (e) {
        /* ייפתח בקריאה הבאה */
      }
    }
  }
  return placed;
}

// "<פרק>:<חלק>" מהתהילים האישי -> אינדקסים של יחידות. "119:0" הוא קי"ט כולו = 22 החלקים.
function personalUnitIdxs(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const k of list.slice(0, 200)) {
    const m = /^(\d{1,3}):(\d{1,2})$/.exec(String(k));
    if (!m) continue;
    const ch = Number(m[1]), part = Number(m[2]);
    for (const u of UNITS) {
      if (u.ch !== ch) continue;
      if (part && u.part !== part) continue;
      if (out.indexOf(u.i) === -1) out.push(u.i);
    }
  }
  return out;
}

// קריאה יומית: קודם לספר הכללי, ומה שכבר נקרא שם - לספרים הפתוחים בקטלוג (placeOverflow).
async function placePersonal(env, idxs) {
  const stub = book(env, KLALI_ID);
  await doCall(stub, "reopen", { meta: KLALI_META });
  const r = await doCall(stub, "read", { readerKey: "personal-daily", idxs: idxs, readerName: "תהילים יומי" });
  let placed = r && r.ok && r.read ? r.read.length : 0;
  if (r && r.ok && r.closed) {
    try {
      await doCall(counter(env), "book-done", {});
    } catch (e) {
      /* לא קריטי */
    }
    await doCall(stub, "reopen", { meta: KLALI_META });
  }
  const already = r && r.ok && r.already ? r.already : [];
  if (already.length) {
    const more = await placeOverflow(env, KLALI_ID, already, "personal-daily", "תהילים יומי");
    placed += more.length;
  }
  return placed;
}

// התווית כבר בצורת יעד („לספר של..."), כדי שהמסך יחבר אותה למשפט בלי ניחוש דקדוקי.
function overflowLabel(x) {
  if (x.kind === "klali") return "לקריאה הכללית";
  if (x.patientName) return "לספר של " + x.patientName + (x.gender === "f" ? " בת " : " בן ") + x.motherName;
  if (x.title) return "לספר " + x.title;
  return "לספר פתוח אחר";
}

// counts חי מכל ספר, במקביל. ספר אחד שנכשל לא מפיל את הרשימה.
async function bookRows(env, ids) {
  return Promise.all(
    ids.map(async (id) => {
      try {
        const r = await doCall(book(env, id), "counts", {});
        r.id = id;
        return r;
      } catch (e) {
        return null;
      }
    })
  );
}

// הספרים שכבר הפכו לכלליים, ורישום של מי שהתגלה עכשיו כרדום (הכרעה ה5).
// כשל במונה אינו מפיל: נשארים עם הזיהוי החי בלבד.
async function generalSticky(env, rows, now) {
  let sticky = {};
  try {
    const g = await doCall(counter(env), "gen-list", {});
    if (g && g.ok) sticky = g.general || {};
  } catch (e) {
    return sticky;
  }
  const fresh = rows.filter((r) => r && !sticky[r.id] && isIdle(r, now)).map((r) => r.id);
  if (fresh.length) {
    try {
      await doCall(counter(env), "gen-mark", { ids: fresh });
      for (const id of fresh) sticky[id] = now;
    } catch (e) {
      /* יירשם בפעם הבאה */
    }
  }
  return sticky;
}

// ===== דואר =====

async function sendMail(env, to, subject, html) {
  if (!env.BREVO_API_KEY || !to) return false;
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": env.BREVO_API_KEY,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sender: { email: FROM_ADDR, name: FROM_NAME },
        to: [{ email: to }],
        subject: subject,
        htmlContent: html,
      }),
    });
    return r.ok;
  } catch (e) {
    return false;
  }
}

// ===== נקודות הקצה =====

async function createBook(request, env, origin) {
  let b;
  try {
    b = await request.json();
  } catch (e) {
    return json({ ok: false, error: "bad_json" }, 400, origin);
  }

  if (cleanFree(b.website, 20)) return json({ ok: true, id: "ok" }, 200, origin); // מלכודת ספאם

  const patientName = cleanName(b.patientName);
  const motherName = cleanName(b.motherName);
  const gender = b.gender === "f" ? "f" : b.gender === "m" ? "m" : null;
  if (!patientName || !motherName || !gender) {
    return json({ ok: false, error: "bad_name" }, 400, origin);
  }

  const openerName = cleanFree(b.openerName, 40);
  const openerPhone = cleanFree(b.openerPhone, 20);
  const openerEmail = cleanFree(b.openerEmail, 80).toLowerCase();
  if (!openerName || !/^0\d{1,2}-?\d{7}$/.test(openerPhone.replace(/[\s()]/g, ""))) {
    return json({ ok: false, error: "bad_opener" }, 400, origin);
  }
  // המייל חובה: זה ערוץ השחזור היחיד לקישור הניהול, כל עוד אין לנו SMS.
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(openerEmail)) {
    return json({ ok: false, error: "bad_email" }, 400, origin);
  }

  // קבוצת וואטסאפ של הספר, אם המארגן פתח אחת. ריק זה תקין; משהו שאינו
  // כתובת הצטרפות של וואטסאפ נדחה במקום להישמר ולהפוך לקישור בדף.
  const groupRaw = cleanFree(b.groupUrl, 200);
  const groupUrl = cleanGroupUrl(groupRaw);
  if (groupRaw && !groupUrl) return json({ ok: false, error: "bad_group" }, 400, origin);

  const secret = env.TEHILLIM_TOKEN_SECRET;
  if (!secret) return fail("no_secret", origin);

  const id = newId();
  const meta = {
    patientName: patientName,
    motherName: motherName,
    gender: gender,
    intent: cleanFree(b.intent, 30) || "refua",
    intentOther: cleanFree(b.intentOther, 60),
    targetDate: cleanFree(b.targetDate, 20),
    openerName: openerName,
    openerPhone: openerPhone,
    openerEmail: openerEmail,
    openerRelation: cleanFree(b.openerRelation, 40),
    groupUrl: groupUrl,
    budgetMs: DEFAULT_BUDGET_MS,
  };

  const res = await doCall(book(env, id), "create", { meta: meta, unitCount: UNIT_COUNT });
  if (!res || !res.ok) return fail("create_failed", origin);

  const pub = await publicToken(id);
  const man = await manageToken(id, secret);

  try {
    await doCall(counter(env), "book", {});
  } catch (e) {
    /* המונה אינו קריטי לפתיחת ספר */
  }
  try {
    await openerIndexAdd(env, id, openerPhone, openerEmail, Date.now());
  } catch (e) {
    /* האינדקס משלים את קישור הניהול שבמייל, ואינו מכשיל פתיחה */
  }

  // רישום בקטלוג הציבורי רק בהסכמה מפורשת של הפותח. כשל ברישום אינו
  // מכשיל את פתיחת הספר: הפותח יכול להפעיל אותו אחר כך ממסך הניהול.
  if (wantsListing(b.listed)) {
    try {
      await doCall(counter(env), "catalog-set", { bookId: id, listed: 1 });
    } catch (e) {
      /* ייווצר דרך מסך הניהול */
    }
  }

  const publicUrl = SHORT + "/" + pub;
  const manageUrl = SHORT + "/m/" + man;
  const forWhom = patientName + (gender === "f" ? " בת " : " בן ") + motherName;

  // הקישורים נשלחים כטקסט ולא כ-<a>, בכוונה.
  // ברבו עוטפת כל <a href> במעקב קליקים ומחליפה את הכתובת במפלצת באורך
  // מאתיים תווים על הדומיין sendibt2.com. מי שמעתיק קישור כזה מהמייל
  // ושולח אותו לקבוצת וואטסאפ - שולח משהו שנראה כמו הונאה, בלי שום קשר
  // נראה לאתר המקדש. טקסט רגיל אינו נעטף.
  const box =
    "display:block;direction:ltr;text-align:left;font-family:monospace;font-size:15px;" +
    "background:#faf7f1;border:1px solid #e3d9c8;border-radius:8px;padding:12px 14px;" +
    "margin:6px 0 4px;word-break:break-all";

  await sendMail(
    env,
    openerEmail,
    "ספר התהילים ל" + forWhom + " נפתח",
    "<div dir='rtl' style='font-family:Arial,sans-serif;font-size:16px;line-height:1.8'>" +
      "<p>שלום " + openerName + ",</p>" +
      "<p>ספר התהילים ל<strong>" + forWhom + "</strong> נפתח.</p>" +

      "<p><strong>הקישור להפצה</strong> - זה מה ששולחים לקבוצות. " +
      "<u>סמנו את השורה והעתיקו אותה</u>:</p>" +
      "<span style='" + box + "'>" + publicUrl + "</span>" +

      "<p style='margin-top:22px'><strong>הקישור לניהול</strong> - שמרו אותו לעצמכם. " +
      "דרכו רואים מי לקח מה, מאריכים את תאריך היעד, ומחלקים את הפרקים שנשארו:</p>" +
      "<span style='" + box + "'>" + manageUrl + "</span>" +

      "<p style='margin-top:22px;font-size:14px;color:#4a453e'>שתי הכתובות כתובות כאן כטקסט " +
      "ולא ככפתור, כדי שמה שתעתיקו יהיה בדיוק הכתובת של אתר המקדש ולא כתובת מעקב ארוכה.</p>" +

      "<p>שיהיה בשעה טובה,<br>אתר המקדש</p></div>"
  );

  return json({ ok: true, id: id, publicUrl: publicUrl, manageUrl: manageUrl }, 200, origin);
}

async function resolve(token, env, role) {
  const secret = env.TEHILLIM_TOKEN_SECRET;
  if (!secret || !token) return null;

  if (role === "m") {
    const dot = token.indexOf(".");
    if (dot < 1) return null;
    const id = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    if (!ID_RE.test(id)) return null;
    if (!sameSig(sig, await manageSig(id, secret))) return null;
    return { b: id, r: "m" };
  }

  // בנתיב הציבורי לא מתקבל טוקן ניהול, גם לא בטעות
  if (token.indexOf(".") !== -1) return null;
  if (!ID_RE.test(token)) return null;
  return { b: token, r: "p" };
}

async function handleApi(request, url, env, origin) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]

  // תהילים אישי (22.11.2026). כל הנתיבים POST והמזהה בגוף בלבד - ראה tehillim-personal.js.
  // פרקים שנקראו בתהילים האישי נזקפים למונה הגלובלי (הוראת הרב, 22.11.2026):
  // "כל פרק תהילים אישי שקוראים כל הקוראים, בכל זמן, תזקוף אותו גם לפרקי תהילים של
  // תהילים ישראל". גוף {n}: מספר שלם 1-200 של יחידות שנקראו - אותה יחידה כמו בספרים
  // (פרק, וכל אחד מ-22 חלקי קי"ט). הדף שולח בצרורות ושומר מה כבר דווח, ובשרת יש תקרה
  // לכל כתובת IP במופע (personalReadAllowed). אין כאן מזהה רשימה ואין שמות.
  if (parts[1] === "personal" && parts[2] === "read" && parts.length === 3) {
    const noStore = { "Cache-Control": "no-store" };
    if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, origin, noStore);
    let b = null;
    try {
      const t = await request.text();
      if (t.length > 4096) return json({ ok: false, error: "too_large" }, 413, origin, noStore);
      b = JSON.parse(t || "{}");
    } catch (e) {
      return json({ ok: false, error: "bad_json" }, 400, origin, noStore);
    }
    const n = b && typeof b === "object" ? b.n : undefined;
    if (!Number.isInteger(n) || n < 1 || n > 200) return json({ ok: false, error: "bad_request" }, 400, origin, noStore);
    if (!personalReadAllowed(request.headers.get("CF-Connecting-IP") || "", n, Date.now())) {
      return json({ ok: false, error: "rate_limited" }, 429, origin, noStore);
    }
    const s = await doCall(counter(env), "bump", { n: n });
    if (!s || !s.ok) return fail("counter_error", origin);
    // הוראת יעקב 04.12.2026: "כל תהילים יומי שמישהו קורא צריך להחשיב את הקריאה שלו
    // לתהילים הכללי. שום פרק לא הולך לאיבוד." הפרקים עצמם (u: ["<פרק>:<חלק>"]) נזקפים
    // לספר הכללי, ופרק שכבר נקרא שם עובר לספר פתוח שבו הוא עוד חסר. המונה כבר עודכן למעלה.
    let placed = 0;
    const idxs = personalUnitIdxs(b.u);
    if (idxs.length) {
      try {
        placed = await placePersonal(env, idxs);
      } catch (e) {
        /* המונה נספר; הזקיפה לספרים אינה קריטית */
      }
    }
    return json({ ok: true, counted: n, placed: placed }, 200, origin, noStore);
  }

  if (parts[1] === "personal") {
    const action = parts.length === 3 ? parts[2] : "";
    return handlePersonal(request, action, env, (data, status) =>
      json(data, status, origin, { "Cache-Control": "no-store" })
    );
  }

  // רשימת הנמענים למייל החודשי (הכרעה 10). לסקריפט השליחה המקומי בלבד:
  // הוא חותם "mail-list:<דקה>" באותו סוד, כך שהסוד עצמו אינו עובר ברשת,
  // וחתימה שדלפה פגה תוך חמש דקות.
  if (parts[1] === "mail-list") {
    const ts = Number(url.searchParams.get("ts") || 0);
    const now = Math.floor(Date.now() / 60000);
    const sig = url.searchParams.get("s") || "";
    if (!ts || Math.abs(now - ts) > 5) return json({ ok: false, error: "forbidden" }, 403, origin);
    if (sig !== (await manageSig("mail-list:" + ts, env.TEHILLIM_TOKEN_SECRET))) {
      return json({ ok: false, error: "forbidden" }, 403, origin);
    }
    const list = await doCall(counter(env), "mail-list", {});
    const out = [];
    for (const p of list.people || []) {
      out.push({ first: p.first, email: p.email, unsub: SHORT + "/api/unsub?k=" + encodeURIComponent(p.email) + "." + (await manageSig("unsub:" + p.email, env.TEHILLIM_TOKEN_SECRET)) });
    }
    return json({ ok: true, people: out }, 200, origin);
  }

  // הסרה מהמייל החודשי. GET מציג כפתור ואינו מוחק, כי סורקי קישורים בתיבות
  // הדואר פותחים כל קישור במייל, והסרה ב-GET הייתה מוחקת נמענים שלא ביקשו.
  // POST מוחק - גם מהכפתור וגם מ-List-Unsubscribe-Post של ג'ימייל (RFC 8058).
  if (parts[1] === "unsub") {
    // פרמטר אחד בלי "&": המייל נקרא כטקסט, ו-&amp; שובר את הקישור לשניים בתצוגה.
    // החתימה היא base64url ואין בה נקודה, ולכן הנקודה האחרונה מפרידה.
    const k = String(url.searchParams.get("k") || "");
    const dot = k.lastIndexOf(".");
    const email = (dot > 0 ? k.slice(0, dot) : "").toLowerCase().slice(0, 80);
    const sig = dot > 0 ? k.slice(dot + 1) : "";
    const page = (msg, form) =>
      new Response(
        "<!DOCTYPE html><html lang='he' dir='rtl'><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
          "<title>הסרה מרשימת התפוצה - תהילים ישראל</title><body dir='rtl' style='font-family:Arial,sans-serif;font-size:18px;padding:30px;line-height:1.8;text-align:right'>" +
          "<p>" + msg + "</p>" + (form || "") + "<p><a href='" + SITE + "/tehillim.html'>לתהילים ישראל</a></p></body></html>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
      );
    if (!email || sig !== (await manageSig("unsub:" + email, env.TEHILLIM_TOKEN_SECRET))) {
      return page("הקישור אינו תקין. אפשר להשיב למייל במילה „הסרה” ונסיר אתכם ביד.");
    }
    if (request.method === "POST") {
      await doCall(counter(env), "person-unsub", { email: email });
      return page("הוסרתם מרשימת התפוצה של תהילים ישראל. לא יישלח אליכם עוד המייל החודשי.");
    }
    return page(
      "להסיר את הכתובת מהמייל החודשי של תהילים ישראל?",
      "<form method='post'><button type='submit' style='font-size:18px;padding:10px 24px'>כן, להסיר</button></form>"
    );
  }

  // הרשמה מרצון של קורא (הכרעות 5, 9, 19, ג3): כל השדות אינם חובה. טלפון או מייל
  // נותנים מפתח קבוע, וכך אותו אדם מזוהה בכל מכשיר ורואה מה פתוח אצלו.
  if (parts[1] === "me") {
    let b = {};
    if (request.method === "POST") {
      try {
        b = await request.json();
      } catch (e) {
        b = {};
      }
    }
    const rkIn = cleanFree(b.readerKey || url.searchParams.get("rk"), 40);
    if (request.method !== "POST") {
      if (!rkIn || rkIn[0] !== "p") return json({ ok: true, known: 0, marked: 0 }, 200, origin);
      return json(await doCall(counter(env), "person-get", { pkey: rkIn.slice(1) }), 200, origin);
    }
    const phone = String(b.phone || "").replace(/[^0-9]/g, "").replace(/^972/, "0");
    const email = cleanFree(b.email, 80).toLowerCase();
    const okPhone = /^0\d{8,9}$/.test(phone);
    const okMail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
    const first = cleanFree(b.first, 40);
    const last = cleanFree(b.last, 40);
    if (!okPhone && !okMail) return json({ ok: true, rk: rkIn, known: 0 }, 200, origin);
    const ident = okPhone ? "ph:" + phone : "em:" + email;
    const pkey = (await manageSig(ident, env.TEHILLIM_TOKEN_SECRET)).slice(0, 20);
    const rk = "p" + pkey;
    const person = await doCall(counter(env), "person-upsert", {
      pkey: pkey,
      first: first,
      last: last,
      email: okMail ? email : "",
    });
    const tok = cleanFree(b.book, 24);
    if (tok && rkIn) {
      const p = await resolve(tok, env, "p");
      if (p) {
        await doCall(book(env, p.b), "rekey", {
          oldKey: rkIn,
          newKey: rk,
          name: first,
          phoneTail: okPhone ? phone.slice(-4) : "",
          email: okMail ? email : "",
        });
      }
    }
    return json({ ok: true, rk: rk, known: person.known, first: person.first, marked: person.marked }, 200, origin);
  }

  // ניהול הספרים שפתחתי: POST {phone, email} או GET ?t=<טוקן בעלים>.
  // תשובה זהה כשאין התאמה וכשאין ספרים, כדי לא לאשר לזר שטלפון מסוים פתח ספר.
  if (parts[1] === "mine") {
    const secret = env.TEHILLIM_TOKEN_SECRET;
    if (!secret) return fail("no_secret", origin);
    let k = null;
    if (request.method === "POST") {
      let b = {};
      try {
        b = await request.json();
      } catch (e) {
        b = {};
      }
      k = await openerKeys(b.phone, b.email, secret);
      if (!k) return json({ ok: false, error: "bad_input" }, 400, origin);
    } else {
      k = await ownerFromToken(url.searchParams.get("t"), secret);
      if (!k) return json({ ok: false, error: "bad_token" }, 403, origin);
    }
    const ix = await doCall(counter(env), "opener-books", k);
    const books = [];
    for (const it of (ix && ix.ok ? ix.books : []).slice(0, 60)) {
      const c = await doCall(book(env, it.id), "counts", {});
      if (!c || !c.exists) continue;
      const st = String(c.states || "");
      books.push({
        id: it.id,
        manage: SHORT + "/m/" + (await manageToken(it.id, secret)),
        open: SHORT + "/" + (await publicToken(it.id)),
        label: labelFor(Object.assign({ id: it.id }, c)),
        status: c.status,
        closedBy: c.closedBy,
        noRenew: Number(c.noRenew || 0),
        cycle: Number(c.cycle || 1),
        read: (st.match(/r/g) || []).length,
        total: st.length,
        createdAt: Number(c.createdAt || 0),
      });
    }
    if (!books.length) return json({ ok: true, found: 0, books: [] }, 200, origin);
    return json({ ok: true, found: books.length, owner: await ownerToken(k, secret), books: books }, 200, origin);
  }

  // מילוי אינדקס הפותחים לאחור: כל ספר שהקטלוג הכיר, ועוד מזהים שנמסרו בגוף.
  // מוגן בסוד עצמו בכותרת, כי הוא קורא פרטי פותחים.
  if (parts[1] === "admin" && parts[2] === "openers-backfill" && request.method === "POST") {
    const secret = env.TEHILLIM_TOKEN_SECRET;
    if (!secret || !sameSig(String(request.headers.get("x-admin") || ""), secret)) {
      return json({ ok: false, error: "forbidden" }, 403, origin);
    }
    let b = {};
    try {
      b = await request.json();
    } catch (e) {
      b = {};
    }
    const all = await doCall(counter(env), "catalog-all", {});
    const ids = Array.from(new Set([].concat(all && all.ok ? all.ids : [], Array.isArray(b.ids) ? b.ids : [])))
      .filter((id) => ID_RE.test(id) && id !== KLALI_ID);
    let added = 0, skipped = 0;
    for (const id of ids) {
      const o = await doCall(book(env, id), "opener-info", {});
      if (o && o.exists && (await openerIndexAdd(env, id, o.phone, o.email, o.createdAt))) added++;
      else skipped++;
    }
    return json({ ok: true, scanned: ids.length, added: added, skipped: skipped }, 200, origin);
  }

  if (parts[1] === "stats") {
    const s = await doCall(counter(env), "stats", {});
    if (s && s.ok) {
      // total ו-booksDone כוללים את בסיס הקריאה שמחוץ לאתר (tehillim-offline.js),
      // שגדל ב-2 ספרים בכל מוצאי שבת. books נשאר מספר הספרים שנפתחו באתר, כפי שהיה.
      const off = offlineBase(Date.now());
      s.total = Number(s.total || 0) + off.chapters;
      s.booksDone = Number(s.done || 0) + off.books;
      s.offline = off;
    }
    return json(s, 200, origin, { "Cache-Control": "public, max-age=30" });
  }

  // "לקרוא עכשיו" בעמוד הפתיחה (הכרעות ה2, ה5): הספר הוותיק ביותר מבין
  // הספרים שהפכו לכלליים, ואם אין - הקריאה הכללית. רק ספרים שהפותח הסכים
  // לפרסם בקטלוג נבחנים: ספר שלא פורסם לא נשלח לזרים.
  if (parts[1] === "general" && request.method === "GET") {
    const reg = await doCall(counter(env), "catalog-list", { limit: 100, oldest: true });
    const ids = (reg && reg.ok ? reg.books.map((b) => b.id) : []).filter((id) => id !== KLALI_ID);
    const rows = await bookRows(env, ids);
    const now = Date.now();
    const sticky = await generalSticky(env, rows, now);
    const g = pickGeneral(rows, now, sticky);
    if (g) {
      const tok = await publicToken(g.id);
      return json({ ok: true, url: SHORT + "/" + tok, token: tok, title: labelFor(g), idle: true }, 200, origin,
        { "Cache-Control": "public, max-age=30" });
    }
    const r = await doCall(book(env, KLALI_ID), "reopen", { meta: KLALI_META });
    if (!r || !r.ok) return fail("klali_failed", origin);
    const tok = await publicToken(KLALI_ID);
    return json({ ok: true, url: SHORT + "/" + tok, token: tok, title: KLALI_META.title, idle: false }, 200, origin,
      { "Cache-Control": "public, max-age=30" });
  }

  // נר לאחד נר למאה: רשימת השמות שצורפו לספר הכללי, לכל הקוראים (הכרעה כ2).
  if (parts[1] === "ner" && request.method === "GET") {
    let r;
    try {
      r = await doCall(counter(env), "ner-list", {});
    } catch (e) {
      r = null;
    }
    const names = r && r.ok ? r.names : [];
    return json({ ok: true, n: names.length, names: names }, 200, origin, { "Cache-Control": "public, max-age=60" });
  }

  if (parts[1] === "group" && request.method === "GET") {
    const g = await currentGroup();
    // הכתובת שמוצגת היא הקבועה, לא של וואטסאפ: מה שנשלח לקבוצות לא משתנה
    // כשקבוצה מתמלאת.
    return json(g ? { ok: true, n: g.n, url: SHORT + "/kvutza" } : { ok: false }, 200, origin,
      { "Cache-Control": "public, max-age=60" });
  }

  if (parts[1] === "catalog" && request.method === "GET") {
    const items = await catalogItems(env);
    return json({ ok: true, books: items }, 200, origin, { "Cache-Control": "public, max-age=60" });
  }

  if (parts[1] === "book" && parts.length === 2 && request.method === "POST") {
    return createBook(request, env, origin);
  }

  // הקריאה הכללית - הבריכה התמידית. ספר קבוע אחד שנפתח מחדש כשהוא נסגר.
  if (parts[1] === "klali") {
    const secret = env.TEHILLIM_TOKEN_SECRET;
    if (!secret) return fail("no_secret", origin);
    const r = await doCall(book(env, KLALI_ID), "reopen", { meta: KLALI_META });
    if (!r || !r.ok) return fail("klali_failed", origin);
    const tok = await publicToken(KLALI_ID);
    return json({ ok: true, url: SHORT + "/" + tok, token: tok, cycle: r.cycle }, 200, origin);
  }

  if (parts[1] === "book" && parts.length >= 3) {
    const p = await resolve(parts[2], env, "p");
    if (!p) return json({ ok: false, error: "bad_token" }, 403, origin);
    const stub = book(env, p.b);
    const op = parts[3] || "state";

    let b = {};
    if (request.method === "POST") {
      try {
        b = await request.json();
      } catch (e) {
        b = {};
      }
    }
    const readerKey = cleanFree(b.readerKey || url.searchParams.get("rk"), 40);

    if (op === "state") {
      const s = await doCall(stub, "state", { readerKey: readerKey });
      // מזהה שעובר את תבנית המזהים אבל מעולם לא נפתח כספר (למשל "tehillim" מכתובת
      // /tehillim/book.html בלי מזהה) מקבל מופע ריק בלי יחידות. זה לא ספר - הדף
      // מציג "הקישור אינו תקין" במקום רשת ריקה של אפס פרקים.
      if (s && s.ok && !s.createdAt && !(s.units && s.units.length)) {
        return json({ ok: false, error: "no_book" }, 404, origin);
      }
      s.quiet = inQuietWindow(Date.now());
      // ספר שהפותח סגר: status "closed" ו-closedBy "owner" (ספר שהושלם נשאר closedBy ריק).
      // הדף מציג את closedMessage ואת כפתור הספר הכללי (generalUrl), ולא את הרשת.
      if (s && s.closedBy === "owner") {
        s.chaptersRead = chaptersReadOf(s.units);
        s.closedMessage = closedMessage(s.chaptersRead);
        s.generalUrl = SHORT + "/" + KLALI_ID;
      }
      return json(s, 200, origin);
    }

    // הפרק המוצע (הכרעה ה1). אינו תופס את הפרק ואינו נספר - רק take/read משנים מצב.
    if (op === "suggest" && request.method === "GET") {
      const s = await doCall(stub, "state", { readerKey: readerKey });
      if (!s || !s.ok || (!s.createdAt && !(s.units && s.units.length))) {
        return json({ ok: false, error: "no_book" }, 404, origin);
      }
      const left = s.counts ? s.counts.total - s.counts.read : 0;
      if (s.closedBy === "owner") {
        return json({ ok: true, idx: null, done: false, closed: true, closedBy: "owner", left: left }, 200, origin);
      }
      const pick = s.status === "open" ? pickSuggest(s.units) : null;
      if (!pick) return json({ ok: true, idx: null, done: true, left: left }, 200, origin);
      const u = UNITS[pick.idx] || {};
      return json({
        ok: true,
        idx: pick.idx,
        done: false,
        state: pick.state,
        unit: { i: pick.idx, ch: u.ch, part: u.part, name: u.name, v: u.v, min: u.min },
        left: left,
      }, 200, origin);
    }

    if (op === "take" && request.method === "POST") {
      const idxs = cleanIdxs(b.idxs);
      if (!idxs || !readerKey) return json({ ok: false, error: "bad_request" }, 400, origin);
      const r = await doCall(stub, "take", {
        readerKey: readerKey,
        readerName: cleanFree(b.readerName, 40),
        idxs: idxs,
        budgetMs: DEFAULT_BUDGET_MS,
      });
      return json(r, r.ok ? 200 : 409, origin);
    }

    if (op === "read" && request.method === "POST") {
      const idxs = cleanIdxs(b.idxs);
      if (!idxs || !readerKey) return json({ ok: false, error: "bad_request" }, 400, origin);
      const r = await doCall(stub, "read", { readerKey: readerKey, idxs: idxs, readerName: cleanFree(b.readerName, 40) });
      // שום קריאה אינה הולכת לאיבוד (יעקב, 24.11.2026): „כולם קוראים בשביל כולם, גם
      // כשעושים את זה עם ספר אישי". פרק שכבר נקרא בספר הזה נזקף לספר פתוח אחר שבו
      // הוא עוד חסר, והקורא נספר עליו במונה הכללי ובספירה האישית.
      if (r.ok && r.already && r.already.length) {
        try {
          r.overflow = await placeOverflow(env, p.b, r.already, readerKey, cleanFree(b.readerName, 40));
        } catch (e) {
          r.overflow = [];
        }
        const extra = r.already.length;
        if (readerKey[0] === "p") {
          try {
            await doCall(counter(env), "person-bump", { pkey: readerKey.slice(1), n: extra });
          } catch (e) {
            /* לא קריטי */
          }
        }
        try {
          await doCall(counter(env), "bump", { n: extra });
        } catch (e) {
          /* לא קריטי */
        }
      }
      if (r.ok && r.read && r.read.length) {
        if (readerKey[0] === "p") {
          try {
            await doCall(counter(env), "person-bump", { pkey: readerKey.slice(1), n: r.read.length });
          } catch (e) {
            /* הספירה האישית אינה קריטית לסימון */
          }
        }
        try {
          await doCall(counter(env), "bump", { n: r.read.length });
        } catch (e) {
          /* המונה אינו קריטי לסימון */
        }
      }
      // כל ספר שנגמר נפתח מיד לסבב נוסף, ולא רק הקריאה הכללית (הכרעה 13, 10.10:
      // „ברגע שהוא נסגר לפתוח עוד אחד"). סבב נוסף שאין בו קוראים שבוע יורד מהקטלוג
      // מעצמו (tehillim-catalog.js), כך שסבבים ריקים אינם מציפים אותו.
      if (r.ok && r.closed && r.read && r.read.length) {
        try {
          await doCall(counter(env), "book-done", {});
        } catch (e) {
          /* המונה אינו קריטי לסימון */
        }
      }
      // הפותח ביקש לסיים אחרי הסבב הזה: הספר נסגר במקום להיפתח לסבב נוסף.
      if (r.ok && r.closed && p.b !== KLALI_ID) {
        try {
          const c = await doCall(stub, "counts", {});
          if (c && Number(c.noRenew) === 1) {
            await doCall(stub, "shut", { reason: "filled", note: "" });
            try {
              await doCall(counter(env), "ner-del", { bookId: p.b });
              await doCall(counter(env), "catalog-set", { bookId: p.b, listed: 0 });
            } catch (e) {
              /* הקטלוג מסנן לפי status בכל מקרה */
            }
            r.finished = true;
            return json(r, 200, origin);
          }
        } catch (e) {
          /* בכשל - ממשיכים לסבב נוסף כרגיל, ולא נועלים ספר בטעות */
        }
      }
      if (r.ok && r.closed) {
        r.reopened = true;
        try {
          await doCall(stub, "reopen", { meta: p.b === KLALI_ID ? KLALI_META : {} });
        } catch (e) {
          /* ייפתח בקריאה הבאה ל-/api/klali */
        }
      }
      return json(r, r.ok ? 200 : r.error === "closed" ? 409 : 429, origin);
    }

    if (op === "release" && request.method === "POST") {
      const idxs = cleanIdxs(b.idxs);
      if (!idxs || !readerKey) return json({ ok: false, error: "bad_request" }, 400, origin);
      const r = await doCall(stub, "release", { readerKey: readerKey, idxs: idxs });
      return json(r, 200, origin);
    }
  }

  // ---- מסך הניהול של פותח הספר, מאחורי טוקן נפרד ----
  if (parts[1] === "manage" && parts.length >= 3) {
    const p = await resolve(parts[2], env, "m");
    if (!p) return json({ ok: false, error: "bad_token" }, 403, origin);
    const stub = book(env, p.b);
    const op = parts[3] || "state";

    let b = {};
    if (request.method === "POST") {
      try {
        b = await request.json();
      } catch (e) {
        b = {};
      }
    }

    if (op === "state") {
      const s = await doCall(stub, "state", {});
      const r = await doCall(stub, "roster", {});
      s.roster = r && r.ok ? r.readers : [];
      s.quiet = inQuietWindow(Date.now());
      s.publicUrl = SHORT + "/" + (await publicToken(p.b));
      const cg = await doCall(counter(env), "catalog-get", { bookId: p.b });
      s.listed = cg && cg.listed ? 1 : 0;
      try {
        const ng = await doCall(counter(env), "ner-get", { bookId: p.b });
        s.ner = ng && ng.joined ? { until: ng.until } : null;
      } catch (e) {
        s.ner = null;
      }
      // הפותח רואה גם את הסיבה שבחר, כדי שמסך הסגירה יחזור אחרי רענון
      s.closable = p.b !== KLALI_ID && s.kind !== "klali" ? 1 : 0;
      if (s.closedBy === "owner") {
        const si = await doCall(stub, "shut-info", {});
        s.closeReason = si && si.shut ? si.shut.reason : "";
        s.closeNote = si && si.shut ? si.shut.note : "";
        s.chaptersRead = chaptersReadOf(s.units);
      }
      return json(s, 200, origin);
    }

    // סגירת ספר (הכרעות ט5, ט6): סופית, בלי פתיחה מחדש. גוף {reason, note}.
    // reason אחד מ-CLOSE_REASONS; note טקסט קצר לא חובה (נשמר רק ב-"other").
    // הקריאה הכללית אינה נסגרת לעולם.
    if (op === "close" && request.method === "POST") {
      if (p.b === KLALI_ID) return json({ ok: false, error: "klali" }, 403, origin);
      const reason = CLOSE_REASONS.indexOf(b.reason) !== -1 ? b.reason : "";
      if (!reason) return json({ ok: false, error: "bad_reason" }, 400, origin);
      const note = reason === "other" ? cleanFree(b.note, 80) : "";
      const r = await doCall(stub, "shut", { reason: reason, note: note });
      if (!r || !r.ok) {
        if (r && r.error === "klali") return json(r, 403, origin);
        if (r && r.error === "no_book") return json(r, 404, origin);
        return fail("close_failed", origin);
      }
      // ספר שנסגר יוצא גם מרשימת השמות של הספר הכללי.
      try {
        await doCall(counter(env), "ner-del", { bookId: p.b });
      } catch (e) {
        /* יפוג מעצמו אחרי 30 יום */
      }
      // יוצא גם מרישום הקטלוג. הספר כבר לא מוצג בכל מקרה (status), זה ניקיון בלבד.
      try {
        await doCall(counter(env), "catalog-set", { bookId: p.b, listed: 0 });
      } catch (e) {
        /* הקטלוג מסנן לפי status בכל מקרה */
      }
      return json(r, 200, origin);
    }

    // נר לאחד נר למאה: הפותח מצרף את השם לספר הכללי ל-30 יום, מאריך או מסיר.
    // גוף {action: "add" | "extend" | "remove"}. רק מאחורי טוקן הניהול.
    if (op === "ner" && request.method === "POST") {
      if (p.b === KLALI_ID) return json({ ok: false, error: "klali" }, 403, origin);
      if (b.action === "remove") {
        const r = await doCall(counter(env), "ner-del", { bookId: p.b });
        return json(r, 200, origin);
      }
      if (b.action !== "add" && b.action !== "extend") return json({ ok: false, error: "bad_request" }, 400, origin);
      const c = await doCall(stub, "counts", {});
      if (!c || !c.ok || !c.exists || c.kind === "klali" || !c.patientName) {
        return json({ ok: false, error: "no_book" }, 404, origin);
      }
      if (c.status === "closed" && c.closedBy === "owner") return json({ ok: false, error: "closed" }, 409, origin);
      if (b.action === "add") {
        const cur = await doCall(counter(env), "ner-get", { bookId: p.b });
        if (cur && cur.joined) return json(cur, 200, origin);
      }
      const r = await doCall(counter(env), "ner-set", { bookId: p.b, label: labelFor(c), days: 30 });
      return json(r, r.ok ? 200 : 400, origin);
    }

    if (op === "listing" && request.method === "POST") {
      const r = await doCall(counter(env), "catalog-set", { bookId: p.b, listed: b.listed ? 1 : 0 });
      return json(r, r.ok ? 200 : 400, origin);
    }

    if (op === "distribute" && request.method === "POST") {
      const r = await doCall(stub, "distribute", {});
      return json(r, r.ok ? 200 : 409, origin);
    }

    if (op === "extend" && request.method === "POST") {
      const r = await doCall(stub, "extend", { targetDate: cleanFree(b.targetDate, 20) });
      return json(r, 200, origin);
    }

    // "לסיים אחרי הסבב הזה": גוף {on: 1|0}.
    if (op === "norenew" && request.method === "POST") {
      if (p.b === KLALI_ID) return json({ ok: false, error: "klali" }, 403, origin);
      const r = await doCall(stub, "norenew", { on: b.on ? 1 : 0 });
      return json(r, r && r.ok ? 200 : 400, origin);
    }
  }

  return json({ ok: false, error: "not_found" }, 404, origin);
}

// ===== הגשת הדפים =====
// הדפים עצמם נשארים קבצים סטטיים בריפו ומוגשים מ-GitHub Pages. ה-Worker רק
// מושך אותם ומגיש תחת הכתובת הקצרה. כך אפשר לערוך עיצוב בדחיפה לגיט בלי
// לפרוס Worker, ובלי לכתוב HTML בתוך מחרוזת JavaScript - שם בדיוק גרשיים
// עבריות שוברות סקריפט שלם בלי הודעת שגיאה.

// דקה ולא חמש: הדף הוא קובץ סטטי בריפו, ותיקון שנדחף לגיט חייב להופיע
// בזמן סביר. חמש דקות של מטמון שאי אפשר לנקות הן חמש דקות של ניפוי באג
// שכבר תוקן.
async function servePage(path) {
  const r = await fetch(SITE + path, { cf: { cacheTtl: 60, cacheEverything: true } });
  if (!r.ok) return new Response("not found", { status: 404 });
  const html = await r.text();
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    try {
      if (url.pathname === "/" || url.pathname === "") {
        return Response.redirect(SITE + "/tehillim.html", 302);
      }
      if (url.pathname.startsWith("/api/")) {
        return handleApi(request, url, env, origin);
      }
      // ה-service worker של תהילים ישראל חייב לבוא מאותו מקור כמו הדף, ולכן תת-הדומיין
      // מגיש את הקובץ של האתר הראשי בכתובת משלו (קריאה בלי רשת, 30.11.2026).
      if (url.pathname === "/tehillim-sw.js") {
        const r = await fetch(SITE + "/tehillim-sw.js", { cf: { cacheTtl: 60, cacheEverything: true } });
        if (!r.ok) return new Response("not found", { status: 404 });
        return new Response(await r.text(), {
          headers: { "content-type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" },
        });
      }
      if (url.pathname.startsWith("/m/")) {
        return servePage("/tehillim/manage.html");
      }
      // הספרים שפתחתי (יעקב, 15.12.2026): כפתור קבוע בדף הראשי מוביל לכאן.
      if (url.pathname === "/sefarai" || url.pathname === "/sefarai/") {
        return servePage("/tehillim/mine.html");
      }
      if (url.pathname === "/kvutza" || url.pathname === "/kvutza/") {
        const g = await currentGroup();
        if (g) return new Response(null, { status: 302, headers: { Location: g.url, "Cache-Control": "no-store" } });
        return new Response(
          "<!DOCTYPE html><html lang='he' dir='rtl'><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
            "<title>תהילים ישראל</title><body style='font-family:Arial,sans-serif;font-size:18px;padding:30px;line-height:1.8'>" +
            "<p>קבוצת הוואטסאפ של תהילים ישראל עדיין לא נפתחה.</p><p><a href='" + SITE + "/tehillim.html'>חזרה לתהילים ישראל</a></p></body></html>",
          { status: 404, headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
        );
      }
      // ו1 (18.10): הקטלוג מוגש גם תחת הדומיין הראשי, דרך Workers Route על hamikdash.co.il/tehillim/sfarim*.
      // /sfarim בדומיין הראשי הוא מדור הספרים של יעקב ואינו מנותב לכאן.
      // שינוי הנתיב מחייב גם עדכון של הראוט בקלאודפלייר וגם של השורה ב-scripts/hamikdash_site_tree.py
      // (ילד של „תהילים ישראל"), אחרת נוצר קישור שבור בכל דפי תהילים.
      if (url.pathname === "/sfarim" || url.pathname === "/sfarim/" || url.pathname === "/tehillim/sfarim" || url.pathname === "/tehillim/sfarim/") {
        const items = await catalogItems(env);
        const g = await currentGroup();
        return new Response(renderCatalog(items, g ? { groupUrl: SHORT + "/kvutza" } : {}), {
          headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" },
        });
      }
      // ד2 (הכרעת יעקב 11.10): הקטלוג נשאר על תת-הדומיין, ולכן תת-הדומיין צריך
      // robots ו-sitemap משל עצמו. עמודי הספרים נושאים noindex ולכן אינם ברשימה -
      // הם אותו HTML בכל כתובת טוקן, וריבוי שלהם היה נראה לגוגל כתוכן משוכפל דק.
      if (url.pathname === "/robots.txt") {
        return new Response(
          "User-agent: *\nAllow: /\n\nSitemap: " + SHORT + "/sitemap.xml\n",
          { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" } }
        );
      }
      if (url.pathname === "/sitemap.xml") {
        const body =
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
          "<url><loc>" + SHORT + "/sfarim</loc><changefreq>daily</changefreq><priority>0.8</priority></url>" +
          "</urlset>";
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
        });
      }
      if (url.pathname === "/health") {
        return json({ ok: true, units: UNIT_COUNT }, 200, origin);
      }
      return servePage("/tehillim/book.html");
    } catch (e) {
      return fail("worker_error: " + (e && e.message ? e.message : String(e)), origin);
    }
  },
};
