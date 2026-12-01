// שורת "כבר נקרא ספר אחד. זה ספר 2" ליד השם (הוראת יעקב 01.12.2026)
import { roundNote, selectItems, renderCatalog } from "./tehillim-catalog.js";
import { UNITS } from "./tehillim-units.js";
let fail = 0;
const eq = (a, b, m) => { if (a !== b) { fail++; console.log("FAIL", m, JSON.stringify(a)); } };
eq(roundNote(0), "", "no cycle");
eq(roundNote(1), "", "first round");
eq(roundNote(2), "כבר נקרא ספר אחד. זה ספר 2", "round 2");
eq(roundNote(3), "כבר נקראו 2 ספרים. זה ספר 3", "round 3");
eq(roundNote(5, true), "", "klali");
const NOW = Date.now();
const r = { ok: true, exists: true, status: "open", kind: "private", patientName: "עמליה", motherName: "רג'ינה",
  gender: "f", intent: "refua", cycle: 2, createdAt: NOW - 1000, cycleStartedAt: NOW - 500, lastMarkAt: NOW - 100,
  states: "f".repeat(UNITS.length), id: "b1" };
const it = selectItems([r], NOW);
eq(it.length, 1, "listed");
eq(it[0].roundNote, "כבר נקרא ספר אחד. זה ספר 2", "item note");
eq(renderCatalog(it, {}).includes("זה ספר 2"), true, "catalog html");
console.log(fail ? fail + " failed" : "ok");
process.exit(fail ? 1 : 0);
