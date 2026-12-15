// CounterDO - אובייקט יחיד לכל המערכת, מחזיק את המונה הגלובלי.
// שלושה מונים: היום, החודש, ומאז ההתחלה. הגלגול לפי שעון ישראל.
//
// אובייקט יחיד הוא צוואר בקבוק תיאורטי, אבל בקצב של אלפי סימונים ביום הוא
// אינו מתקרב לגבול, והתשובה החוצה ממילא מוגשת ממטמון של 30 שניות.
// אם אי פעם יגיע עומס אמיתי - מפצלים לעשרה מונים וסוכמים. לא עכשיו.

import { personalOp } from "./tehillim-personal.js";

export class CounterDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS c (k TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0)");
    // אינדקס הספרים שהפותח הסכים לפרסם בקטלוג הציבורי. אין אינדקס אחר:
    // כל BookDO נמצא לפי שמו בלבד ואי אפשר למנות אותם. הטבלה כאן ולא ב-DO
    // חדש כדי שלא תידרש מחלקה חדשה ו-migration בפריסה. מונים ומצב אינם
    // נשמרים כאן - הם נשלפים חי מכל ספר, כדי שלא תהיה סטייה.
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS catalog (" +
        "bookId TEXT PRIMARY KEY, listed INTEGER NOT NULL DEFAULT 1, addedAt INTEGER NOT NULL)"
    );
    // קוראים שנרשמו מרצונם (הכרעות 5, 9). המפתח נגזר מהטלפון או מהמייל ב-HMAC
    // בצד השרת, כך שאותו אדם הוא אותו קורא בכל מכשיר בלי קוד אימות (ג3).
    // הטלפון עצמו אינו נשמר - רק המפתח. המייל נשמר, כי אליו נשלח המייל החודשי (הכרעה 10).
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS people (" +
        "pkey TEXT PRIMARY KEY, first TEXT, last TEXT, email TEXT, " +
        "marked INTEGER NOT NULL DEFAULT 0, firstAt INTEGER NOT NULL, lastAt INTEGER NOT NULL)"
    );
  }

  // נר לאחד נר למאה (יעקב, 04.12.2026): שמות שפותח ספר צירף לספר הכללי.
  // השם נשמר כמחרוזת מוכנה ("לרפואת שמואל בן רחל"), נשאר 30 יום (הכרעה כ1)
  // ומוצג לכל הקוראים ברשימה סגורה בראש הספר הכללי (הכרעה כ2).
  nerTable() {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS ner (" +
        "bookId TEXT PRIMARY KEY, label TEXT NOT NULL, addedAt INTEGER NOT NULL, until INTEGER NOT NULL)"
    );
  }

  nerGet(bookId) {
    this.nerTable();
    const r = this.sql.exec("SELECT label, addedAt, until FROM ner WHERE bookId = ?", bookId || "").toArray()[0];
    if (!r || Number(r.until) <= Date.now()) return { ok: true, joined: 0 };
    return { ok: true, joined: 1, label: r.label, addedAt: Number(r.addedAt), until: Number(r.until) };
  }

  // מצרף או מאריך: התוקף נמדד מהיום או מסוף התוקף הקיים, המאוחר מביניהם.
  nerSet(bookId, label, days) {
    if (!bookId || !label) return { ok: false, error: "bad_request" };
    this.nerTable();
    const now = Date.now();
    const add = Math.max(1, Math.min(90, Number(days) || 30)) * 86400000;
    const cur = this.nerGet(bookId);
    const until = (cur.joined ? Math.max(cur.until, now) : now) + add;
    this.sql.exec(
      "INSERT INTO ner (bookId, label, addedAt, until) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(bookId) DO UPDATE SET label = excluded.label, until = excluded.until, " +
        "addedAt = CASE WHEN ner.until <= ? THEN excluded.addedAt ELSE ner.addedAt END",
      bookId, String(label).slice(0, 120), now, until, now
    );
    return this.nerGet(bookId);
  }

  nerDel(bookId) {
    this.nerTable();
    this.sql.exec("DELETE FROM ner WHERE bookId = ?", bookId || "");
    return { ok: true, joined: 0 };
  }

  nerList() {
    this.nerTable();
    const now = Date.now();
    this.sql.exec("DELETE FROM ner WHERE until <= ?", now);
    const rows = this.sql.exec("SELECT label FROM ner ORDER BY addedAt DESC LIMIT 500").toArray();
    return { ok: true, names: rows.map((r) => r.label) };
  }

  personUpsert(b) {
    if (!b || !b.pkey) return { ok: false, error: "bad_request" };
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO people (pkey, first, last, email, firstAt, lastAt) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(pkey) DO UPDATE SET " +
        "first = CASE WHEN excluded.first != '' THEN excluded.first ELSE first END, " +
        "last = CASE WHEN excluded.last != '' THEN excluded.last ELSE last END, " +
        "email = CASE WHEN excluded.email != '' THEN excluded.email ELSE email END, " +
        "lastAt = excluded.lastAt",
      b.pkey,
      b.first || "",
      b.last || "",
      b.email || "",
      now,
      now
    );
    return this.personGet(b.pkey);
  }

  personBump(pkey, n) {
    const amount = Math.max(0, Math.min(200, Number(n) || 0));
    if (!pkey || !amount) return { ok: true };
    this.sql.exec("UPDATE people SET marked = marked + ?, lastAt = ? WHERE pkey = ?", amount, Date.now(), pkey);
    return { ok: true };
  }

  personGet(pkey) {
    const r = this.sql.exec("SELECT first, marked FROM people WHERE pkey = ?", pkey || "").toArray()[0];
    return r ? { ok: true, known: 1, first: r.first || "", marked: Number(r.marked || 0) } : { ok: true, known: 0, marked: 0 };
  }

  // למייל החודשי בלבד. אותו נוסח לכולם ובלי מספרים אישיים (הכרעה 10).
  mailList() {
    const rows = this.sql.exec("SELECT first, email FROM people WHERE email != '' ORDER BY firstAt").toArray();
    return { ok: true, people: rows.map((r) => ({ first: r.first || "", email: r.email })) };
  }

  // הסרה מהמייל החודשי: המייל נמחק, הקורא והספירה שלו נשארים.
  personUnsub(email) {
    const e = String(email || "").toLowerCase();
    if (!e) return { ok: false, error: "bad_request" };
    this.sql.exec("UPDATE people SET email = '' WHERE email = ?", e);
    return { ok: true };
  }

  get(k) {
    const rows = this.sql.exec("SELECT v FROM c WHERE k = ?", k).toArray();
    return rows.length ? Number(rows[0].v) : 0;
  }

  add(k, n) {
    this.sql.exec(
      "INSERT INTO c (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v",
      k,
      n
    );
  }

  // מפתחות היום והחודש לפי שעון ישראל, כדי שהגלגול יקרה בחצות שלנו
  // ולא בחצות UTC.
  keys(now) {
    const d = new Date(now);
    const il = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
    return { day: "d:" + il, month: "m:" + il.slice(0, 7) };
  }

  bump(n) {
    const now = Date.now();
    const k = this.keys(now);
    const amount = Math.max(0, Math.min(200, Number(n) || 0));
    if (!amount) return this.stats();
    this.add(k.day, amount);
    this.add(k.month, amount);
    this.add("total", amount);
    return this.stats();
  }

  bumpBooks() {
    this.add("books", 1);
    return this.stats();
  }

  // "books" סופר ספרים שנפתחו. "done" סופר ספרים שהושלמו - כל סבב שנגמר,
  // גם של הקריאה הכללית. התחיל לספור ב-5.11.2026 (הכרעה ה3).
  bumpDone() {
    this.add("done", 1);
    return this.stats();
  }

  // ספרים שהפכו לכלליים (הכרעה ה5). שורות gen:<bookId> בטבלת c הקיימת,
  // כדי שלא יידרש שינוי סכמה. v = הזמן שבו זוהו כרדומים.
  genList() {
    const rows = this.sql.exec("SELECT k, v FROM c WHERE k LIKE 'gen:%'").toArray();
    const out = {};
    for (const r of rows) out[String(r.k).slice(4)] = Number(r.v);
    return { ok: true, general: out };
  }

  genMark(ids) {
    const now = Date.now();
    for (const id of (ids || []).slice(0, 100)) {
      if (!id) continue;
      this.sql.exec("INSERT OR IGNORE INTO c (k, v) VALUES (?, ?)", "gen:" + String(id).slice(0, 24), now);
    }
    return { ok: true };
  }

  // ---- הקטלוג הציבורי ----
  catalogSet(bookId, listed) {
    if (!bookId) return { ok: false, error: "bad_request" };
    this.sql.exec(
      "INSERT INTO catalog (bookId, listed, addedAt) VALUES (?, ?, ?) " +
        "ON CONFLICT(bookId) DO UPDATE SET listed = excluded.listed",
      bookId,
      listed ? 1 : 0,
      Date.now()
    );
    return { ok: true, listed: listed ? 1 : 0 };
  }

  catalogGet(bookId) {
    const rows = this.sql.exec("SELECT listed FROM catalog WHERE bookId = ?", bookId).toArray();
    return { ok: true, listed: rows.length ? Number(rows[0].listed) : 0 };
  }

  // הרשומים, החדשים קודם. התקרה מגנה על העמוד: כל ספר הוא קריאה ל-DO.
  // oldest - הוותיקים קודם (לבחירת הספר הכללי), אחרת החדשים קודם.
  catalogList(limit, oldest) {
    const n = Math.max(1, Math.min(100, Number(limit) || 60));
    const rows = this.sql
      .exec(
        "SELECT bookId, addedAt FROM catalog WHERE listed = 1 ORDER BY addedAt " + (oldest ? "ASC" : "DESC") + " LIMIT ?",
        n
      )
      .toArray();
    return { ok: true, books: rows.map((r) => ({ id: r.bookId, addedAt: Number(r.addedAt) })) };
  }

  // ניהול הספרים שפתחתי (יעקב, 15.12.2026): אינדקס פותחים -> ספרים.
  // okey נגזר מהטלפון ו-ekey מהמייל, שניהם HMAC בצד השרת; הערכים עצמם לא נשמרים.
  // הזיהוי דורש את שניהם יחד, כמו שנמסרו בפתיחת הספר.
  openersTable() {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS openers (" +
        "okey TEXT NOT NULL, ekey TEXT NOT NULL, bookId TEXT NOT NULL, addedAt INTEGER NOT NULL, " +
        "PRIMARY KEY (okey, ekey, bookId))"
    );
  }

  openerAdd(okey, ekey, bookId, at) {
    if (!okey || !ekey || !bookId) return { ok: false, error: "bad" };
    this.openersTable();
    this.sql.exec(
      "INSERT OR IGNORE INTO openers (okey, ekey, bookId, addedAt) VALUES (?, ?, ?, ?)",
      okey, ekey, bookId, Number(at) || Date.now()
    );
    return { ok: true };
  }

  openerBooks(okey, ekey) {
    this.openersTable();
    const rows = this.sql
      .exec("SELECT bookId, addedAt FROM openers WHERE okey = ? AND ekey = ? ORDER BY addedAt DESC LIMIT 100", okey || "", ekey || "")
      .toArray();
    return { ok: true, books: rows.map((r) => ({ id: r.bookId, addedAt: Number(r.addedAt) })) };
  }

  // כל הספרים שהקטלוג הכיר אי פעם (גם שירדו ממנו), למילוי האינדקס לאחור.
  catalogAll() {
    const rows = this.sql.exec("SELECT bookId FROM catalog").toArray();
    return { ok: true, ids: rows.map((r) => r.bookId) };
  }

  stats() {
    const k = this.keys(Date.now());
    return {
      ok: true,
      today: this.get(k.day),
      month: this.get(k.month),
      total: this.get("total"),
      books: this.get("books"),
      done: this.get("done"),
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const op = url.pathname.replace(/^\//, "");
    let body = {};
    if (request.method === "POST") {
      try {
        body = await request.json();
      } catch (e) {
        body = {};
      }
    }
    let out;
    if (op === "bump") out = this.bump(body.n);
    else if (op === "book") out = this.bumpBooks();
    else if (op === "catalog-set") out = this.catalogSet(body.bookId, body.listed);
    else if (op === "catalog-get") out = this.catalogGet(body.bookId);
    else if (op === "catalog-list") out = this.catalogList(body.limit, body.oldest);
    else if (op === "book-done") out = this.bumpDone();
    else if (op === "gen-list") out = this.genList();
    else if (op === "gen-mark") out = this.genMark(body.ids);
    else if (op === "person-upsert") out = this.personUpsert(body);
    else if (op === "person-bump") out = this.personBump(body.pkey, body.n);
    else if (op === "person-get") out = this.personGet(body.pkey);
    else if (op === "mail-list") out = this.mailList();
    else if (op === "person-unsub") out = this.personUnsub(body.email);
    else if (op === "ner-get") out = this.nerGet(body.bookId);
    else if (op === "ner-set") out = this.nerSet(body.bookId, body.label, body.days);
    else if (op === "ner-del") out = this.nerDel(body.bookId);
    else if (op === "ner-list") out = this.nerList();
    else if (op === "opener-add") out = this.openerAdd(body.okey, body.ekey, body.bookId, body.at);
    else if (op === "opener-books") out = this.openerBooks(body.okey, body.ekey);
    else if (op === "catalog-all") out = this.catalogAll();
    // תהילים אישי: רשימות אישיות, במופע נפרד בשם "personal" (ראה tehillim-personal.js).
    // הטבלה נוצרת רק כשה-op מגיע, ולכן המופע "global" לא מקבל אותה.
    else if (op.startsWith("plist-")) out = personalOp(this.sql, op, body);
    else out = this.stats();

    return new Response(JSON.stringify(out), {
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
}
