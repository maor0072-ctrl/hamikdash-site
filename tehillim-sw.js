// Service worker של תהילים ישראל (22.11.2026; גרסה 2 - 30.11.2026, קריאה בלי רשת).
//
// אותו קובץ רץ בשני מקורות:
//   hamikdash.co.il      - scope "/tehillim" (התאמת קידומת: /tehillim.html ו-/tehillim/*).
//   t.hamikdash.co.il    - scope "/" (הספרים המשותפים, כולל הספר הכללי). ה-Worker
//                          מגיש את הקובץ הזה בכתובת /tehillim-sw.js של תת-הדומיין.
//
// למה גרסה 2: ב-30.11.2026 נפלה הרשת אצל יעקב, והספר הכללי הציג את משחק הדינוזאור
// של כרום. שלוש סיבות: לתת-הדומיין לא היה service worker בכלל, reader.css לא
// נשמר מעולם, וטקסטי הפרקים חוממו רק באפליקציה מותקנת. הדוח:
// outputs/documents/2026-11-30-network-outage-not-a-takeover.md (בריפו של AIOS).
//
// אסטרטגיה:
//   דפי HTML (ניווט)   - רשת קודם; בלי רשת - העותק השמור, ואם אין - דף הקריאה
//                         בלי חיבור (/tehillim/offline.html), שקורא את כל הספר מהמטמון.
//   קבצים סטטיים         - מהמטמון מיד ומתעדכנים ברקע (stale-while-revalidate).
//   גופני גוגל          - נשמרים כבר בהתקנה, כדי שהכותרות לא ייפלו לגופן אחר.
//   ה-API וכל השאר      - לא נוגעים, עובר ישר לרשת.
// גרסה 3 (01.12.2026): ההחלפה ברקע עוקפת את מטמון הדפדפן - ראו staleWhileRevalidate.
// גרסה 4 (01.12.2026): פרקים חסרים קודם - reader.js ו-reader.css חדשים.
// גרסה 5 (04.12.2026): reader.js - פרק שנקרא עד סופו נספר גם ביציאה בלי "סיימתי".
// גרסה 6 (04.12.2026): book.html - מסך הסיום החדש, הפרק הבא שלא נקרא, ואין מסך בלי המשך.
// גרסה 7 (04.12.2026): הצעת תהילים יומי במסך הסיום, והקריאה היומית נזקפת לספר הכללי.
// להחלפת גרסה: להעלות את VERSION. מטמונים ישנים נמחקים ב-activate, והטקסטים
// מחוממים מחדש מעצמם בביקור הבא (install.js שולח warm-texts מכל דף).

const VERSION = "v9";
const CACHE = "tehillim-" + VERSION;
const TEXT_COUNT = 171; // tehillim/text/0.json עד 170.json

const ON_SHORT = /^t\./.test(self.location.hostname);
// הבסיס של הקבצים: תחת תת-הדומיין - האתר הראשי; אחרת אותו מקור (כך זה עובד גם בבדיקה מקומית).
const SITE = ON_SHORT ? "https://hamikdash.co.il" : self.location.origin;
const OFFLINE = SITE + "/tehillim/offline.html";

// חיוניים: בלעדיהם אין קריאה בלי רשת. ההתקנה נכשלת אם אחד מהם לא נשמר,
// וה-service worker הישן ממשיך לשלוט עד הביקור הבא - כישלון גלוי ולא שקט.
const CORE = ["/tehillim/offline.html", "/tehillim/reader.js", "/tehillim/reader.css", "/tehillim/units.json"].map((p) => SITE + p);

// טוב שיהיו. קובץ שחסר לא מפיל את ההתקנה.
const EXTRA = [
  "/assets/style.css",
  "/assets/favicon.png",
  "/assets/qrcode.js",
  "/tehillim/install.js",
  "/tehillim/topics.js",
  "/tehillim/quiet.json",
  "/tehillim/groups.json",
  "/tehillim/manifest.webmanifest",
  "/tehillim/icons/icon-192.png",
  "/tehillim/icons/icon-512.png",
  "/tehillim/icons/apple-touch-icon.png",
]
  .concat(
    // הדפים עצמם נשמרים רק במקור שבו הם נפתחים
    ON_SHORT
      ? []
      : [
          "/tehillim.html",
          "/tehillim/personal.html",
          "/tehillim/app.html",
          "/tehillim/personal-core.js",
          "/tehillim/wheel.js",
          "/tehillim/personal-extras.js",
          "/tehillim/personal-extras.json",
        ]
  )
  .map((p) => SITE + p);

// בדיוק הכתובות שהדפים טוענים. הדפדפן מבקש את גופן הגוגל לפי הכתובת המלאה.
const FONT_CSS = [
  "https://fonts.googleapis.com/css2?family=Heebo:wght@400;500;700;800&family=Frank+Ruhl+Libre:wght@400;500;600;700&display=swap",
  "https://fonts.googleapis.com/css2?family=Heebo:wght@400;500;600;700;800&family=Frank+Ruhl+Libre:wght@600;700;800&display=swap",
  "https://fonts.googleapis.com/css2?family=Heebo:wght@400;700;800&display=swap",
  "https://fonts.googleapis.com/css2?family=Heebo:wght@400;500;700;800&display=swap",
];

// מהגופנים נשמרים רק החלקים של עברית ושל לטינית בסיסית - השאר לא מוצג בתהילים.
async function cacheFonts(c) {
  for (const u of FONT_CSS) {
    try {
      const r = await fetch(u);
      if (!r.ok) continue;
      const css = await r.clone().text();
      await c.put(u, r);
      const blocks = css.split("@font-face").slice(1);
      for (const b of blocks) {
        const range = (/unicode-range:\s*([^;]+);/.exec(b) || [])[1] || "";
        if (range && !/U\+0590|U\+0000-00FF|U\+05/i.test(range)) continue;
        const m = /url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.woff2)\)/.exec(b);
        if (!m || (await c.match(m[1]))) continue;
        const f = await fetch(m[1]).catch(() => null);
        if (f && f.ok) await c.put(m[1], f);
      }
    } catch (e) {
      /* גופן שלא נשמר - הטקסט עדיין נקרא, בגופן אחר */
    }
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (c) => {
      await c.addAll(CORE.map((u) => new Request(u, { cache: "reload" })));
      await Promise.all(EXTRA.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => null)));
      await cacheFonts(c);
      await self.skipWaiting();
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("tehillim-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// חימום 171 טקסטי הפרקים (כ-800KB) לכל מבקר, לא רק לאפליקציה מותקנת.
// הדף שולח warm-texts אחרי שהוא נטען ונח. אחד-אחד עם הפסקה קצרה, כדי לא להעמיס
// על טלפון חלש; מה שכבר שמור מדולג, ולכן חימום שנקטע ממשיך מאותו מקום בביקור הבא.
let warming = null;
function warmTexts() {
  if (warming) return warming;
  warming = caches
    .open(CACHE)
    .then(async (c) => {
      for (let i = 0; i < TEXT_COUNT; i++) {
        const u = SITE + "/tehillim/text/" + i + ".json";
        if (await c.match(u)) continue;
        let r;
        try {
          r = await fetch(u);
        } catch (e) {
          return; // אין רשת - ממשיכים בביקור הבא
        }
        if (r.ok) await c.put(u, r);
        await new Promise((ok) => setTimeout(ok, 120));
      }
    })
    .finally(() => {
      warming = null;
    });
  return warming;
}

self.addEventListener("message", (event) => {
  const d = event.data || {};
  if (d.type === "warm-texts") event.waitUntil(warmTexts());
  if (d.type === "warm-status") {
    event.waitUntil(
      caches.open(CACHE).then(async (c) => {
        let n = 0;
        for (let i = 0; i < TEXT_COUNT; i++) if (await c.match(SITE + "/tehillim/text/" + i + ".json")) n++;
        if (event.source) event.source.postMessage({ type: "warm-status", cached: n, total: TEXT_COUNT });
      })
    );
  }
});

function isStatic(url) {
  // הקבצים של תהילים יושבים באתר הראשי, וגם הדפים בתת-הדומיין טוענים אותם משם.
  const h = url.hostname;
  if (h === "hamikdash.co.il" || h === "www.hamikdash.co.il" || (!ON_SHORT && url.origin === self.location.origin)) {
    return (
      (url.pathname.startsWith("/tehillim/") || url.pathname.startsWith("/assets/")) &&
      /\.(js|css|json|png|jpg|svg|ico|webmanifest|woff2?)$/.test(url.pathname)
    );
  }
  return h === "fonts.googleapis.com" || h === "fonts.gstatic.com";
}

function staleWhileRevalidate(event, req) {
  return caches.open(CACHE).then(async (c) => {
    // reader.js?v=... בדף האישי - אם הכתובת המדויקת עוד לא נשמרה, אותו קובץ בלי הפרמטר
    const hit = (await c.match(req)) || (await c.match(req, { ignoreSearch: true }));
    // cache: "no-cache" - הבדיקה ברקע עוקפת את מטמון ה-HTTP של הדפדפן (max-age של 4 שעות).
    // בלי זה ההחלפה ברקע קיבלה מהדפדפן את אותו עותק ישן, ושינוי ב-reader.css לא הגיע
    // לטלפון גם אחרי כמה פתיחות (01.12.2026, מרווח השורות). שרת שלא השתנה עונה 304 זול.
    const net = fetch(req, { cache: "no-cache" })
      .then((r) => {
        if (r && (r.ok || r.type === "opaque")) c.put(req, r.clone());
        return r;
      })
      .catch(() => hit);
    if (hit) {
      event.waitUntil(net.catch(() => null));
      return hit;
    }
    return net;
  });
}

// תגובה לניווט חייבת להיות מהמקור של הדף. דף הגיבוי נשמר מהאתר הראשי,
// ולכן בתת-הדומיין עוטפים אותו בתגובה חדשה.
async function offlinePage() {
  const hit = await caches.match(OFFLINE, { ignoreSearch: true });
  if (hit) {
    return new Response(await hit.text(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
  }
  return new Response(
    "<!DOCTYPE html><html lang='he' dir='rtl'><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
      "<body style='font-family:Arial;padding:30px;font-size:18px;line-height:1.8'>אין חיבור לאינטרנט כרגע, וספר התהילים עוד לא נשמר בטלפון הזה. " +
      "כשהחיבור יחזור, מספיק לפתוח את תהילים ישראל פעם אחת, והספר כולו יישמר לקריאה גם בלי רשת.</body></html>",
    { status: 503, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

function networkFirst(req) {
  // בתת-הדומיין עוקפים את מטמון הדפדפן: עותק של דף ספר ממנו נפתח בלי רשת, ואז נתקע
  // בלי השרת ("לא הצלחנו לטעון את הספר") במקום שיוגש דף הקריאה של כל הספר.
  const go = ON_SHORT ? fetch(req.url, { cache: "no-store", credentials: "include" }) : fetch(req);
  return go
    .then((r) => {
      // בתת-הדומיין הדף של ספר משותף חי מהשרת; עותק שמור שלו לא יעבוד בלי רשת,
      // ולכן שם לא שומרים דפים - בלי רשת מוגש דף הקריאה של כל הספר.
      if (r && r.ok && !ON_SHORT) {
        const copy = r.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return r;
    })
    .catch(async () => {
      if (!ON_SHORT) {
        const hit = await caches.match(req, { ignoreSearch: true });
        if (hit) return hit;
      }
      return offlinePage();
    });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (req.mode === "navigate") {
    if (url.origin !== self.location.origin) return;
    // ה-API, קישור הניהול ומפת האתר של תת-הדומיין - לא נוגעים
    if (ON_SHORT && /^\/(api|m|kvutza|robots\.txt|sitemap\.xml|health)(\/|$)/.test(url.pathname)) return;
    event.respondWith(networkFirst(req));
    return;
  }
  if (isStatic(url)) {
    event.respondWith(staleWhileRevalidate(event, req));
  }
  // כל השאר - בלי respondWith, הדפדפן מטפל כרגיל.
});
