// Tests for the INPI monitor's response parsing. Run: node scripts/monitor-inpi.test.js
const assert = require("assert");
const { parsePage, extractMarque, extractBrevet, extractDessin, statusChanges } = require("./monitor-inpi");

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log(`  ✓ ${name}`); };
const item = (fields, documentId) => ({
  documentId,
  fields: Object.entries(fields).map(([name, v]) => (Array.isArray(v) ? { name, values: v } : { name, value: v })),
});

test("parsePage rejects malformed answers instead of reporting no filings", () => {
  assert.deepStrictEqual(parsePage("marques", '{"metadata":{"count":0},"results":[]}'), { count: 0, results: [] });
  assert.throws(() => parsePage("marques", '{"metadata":{"count":2}}'), /Unexpected/);
  assert.throws(() => parsePage("marques", '{"results":[]}'), /Unexpected/);
  assert.throws(() => parsePage("marques", "<html>"), /parse/);
});

test("extractMarque reads named fields", () => {
  assert.deepStrictEqual(
    extractMarque(item({ ApplicationNumber: "5216687", Mark: "AMI Labs", ApplicationDate: "20260113", MarkCurrentStatusCode: "Demande publiée", ClassNumber: ["09", "35", "42"], ukey: "FMARK|5216687" })),
    { id: "5216687", titre: "AMI Labs", dateDepot: "2026-01-13", statut: "Demande publiée", classes: ["9", "35", "42"], url: "https://data.inpi.fr/marques/FR5216687" }
  );
});

test("extractBrevet cleans XML fragments", () => {
  const b = extractBrevet(item({ PUBN: "<country>FR</country><doc-number>3073063</doc-number>", TIT: "Proc&#233;d&#233;", PUBD: "20270601" }));
  assert.strictEqual(b.id, "FR3073063");
  assert.strictEqual(b.titre, "Procédé");
  assert.strictEqual(b.datePublication, "2027-06-01");
});

test("extractDessin keeps designs from one filing distinct", () => {
  const a = extractDessin(item({ DesignApplicationNumber: "20140182" }, "FR20140182-001"));
  const b = extractDessin(item({ DesignApplicationNumber: "20140182" }, "FR20140182-002"));
  assert.notStrictEqual(a.id, b.id);
});

test("items without an identifier are an error", () => {
  assert.throws(() => extractMarque(item({ Mark: "AMI" })), /identifier/);
});

test("statusChanges reports only real changes on known items", () => {
  const prev = [{ id: "1", statut: "Demande publiée" }, { id: "2", statut: "Marque enregistrée" }, { id: "3", statut: "Demande publiée" }];
  const next = [
    { id: "1", statut: "Marque enregistrée" }, // changed
    { id: "2", statut: "Marque enregistrée" }, // same
    { id: "3", statut: null }, // missing: keep the last known status
    { id: "4", statut: "Demande publiée" }, // new filing, reported separately
  ];
  assert.deepStrictEqual(statusChanges(prev, next).map((c) => [c.item.id, c.from, c.to]), [["1", "Demande publiée", "Marque enregistrée"]]);
  assert.strictEqual(next[2].statut, "Demande publiée");
});

console.log(`${passed} passed`);
