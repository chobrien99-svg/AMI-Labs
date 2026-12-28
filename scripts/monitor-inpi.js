#!/usr/bin/env node
/**
 * monitor-inpi.js
 * Monitors INPI (Institut National de la Propriété Industrielle) filings for
 * PengyouCo / AMI Labs (SIREN 994675254): Marques, Brevets, Dessins & Modèles.
 *
 * Required environment variables:
 *   INPI_USERNAME       — your data.inpi.fr email address
 *   INPI_PASSWORD       — your data.inpi.fr password
 *   GITHUB_TOKEN        — GitHub Actions token (auto-provided)
 *   GITHUB_REPOSITORY   — e.g. "chobrien99/AMI-Labs" (auto-provided)
 *
 * Auth flow (cookie-based XSRF):
 *   1. GET login page → extract XSRF-TOKEN cookie
 *   2. POST /auth/login with X-XSRF-TOKEN header + credentials
 *   3. Use returned cookies (and access token) for subsequent search requests
 *
 * Optional: INPI_DRY_RUN=1 searches and prints what it finds, without opening
 * GitHub Issues or writing data/inpi.json.
 */

const fs = require("fs");
const path = require("path");
const https = require("https");

const SIREN = "994675254";
const STATE_FILE = path.join(__dirname, "../data/inpi.json");
const BASE = "api-gateway.inpi.fr";
const DIFFUSION = "/services/apidiffusion/api";

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function request(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function requestWithRetry(options, body, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await request(options, body);
    } catch (err) {
      const transient = err.code === "ECONNRESET" || err.code === "ECONNREFUSED" || err.code === "ETIMEDOUT";
      if (transient && attempt < retries) {
        const delay = 2000 * attempt;
        console.warn(`[inpi] Network error (${err.code}), retry ${attempt}/${retries - 1} in ${delay / 1000}s...`);
        await new Promise((res) => setTimeout(res, delay));
      } else {
        throw err;
      }
    }
  }
}

/** Extract Set-Cookie values into a simple key=value map */
function parseCookies(res) {
  const map = {};
  const raw = res.headers["set-cookie"] ?? [];
  for (const line of raw) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return map;
}

function cookieHeader(map) {
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join("; ");
}

// ── Authentication ────────────────────────────────────────────────────────────

async function authenticate(username, password) {
  // Step 1: hit the login page to get the initial XSRF-TOKEN cookie
  const initRes = await request({
    hostname: BASE,
    path: "/auth/login",
    method: "GET",
    headers: { "User-Agent": "ami-inpi-monitor" },
  });
  const cookies = parseCookies(initRes);
  const xsrf = cookies["XSRF-TOKEN"];
  if (!xsrf) {
    throw new Error("Could not obtain XSRF-TOKEN from INPI login page. Status: " + initRes.status);
  }

  // Step 2: POST credentials
  const payload = JSON.stringify({ username, password, rememberMe: false });
  const loginRes = await request({
    hostname: BASE,
    path: "/auth/login",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-XSRF-TOKEN": xsrf,
      "Cookie": cookieHeader(cookies),
      "User-Agent": "ami-inpi-monitor",
      "Content-Length": Buffer.byteLength(payload),
    },
  }, payload);

  if (loginRes.status !== 200) {
    throw new Error(`INPI login failed (HTTP ${loginRes.status}): ${loginRes.body.slice(0, 200)}`);
  }

  // Merge any new cookies from the login response
  const loginCookies = { ...cookies, ...parseCookies(loginRes) };
  let token = loginCookies.access_token ?? null;
  try {
    token = JSON.parse(loginRes.body).access_token ?? token;
  } catch {
    // The token may only be sent as a cookie.
  }
  console.log("[inpi] Authenticated successfully.");
  return { cookies: loginCookies, token };
}

// ── Search ────────────────────────────────────────────────────────────────────

// Each INPI database has its own name for the company-number (SIREN) field.
// Queries are written [FIELD=value]; "OU" means OR.
const DOMAINS = {
  marques: {
    collections: ["FR", "EU", "WO"],
    query: `[ApplicantIdentifier=${SIREN}]`,
    fields: ["ApplicationNumber", "Mark", "MarkCurrentStatusCode", "DEPOSANT", "ClassNumber", "ApplicationDate", "ukey"],
  },
  brevets: {
    collections: ["FR", "EP"],
    query: `[(DESI OU TISI)=${SIREN}]`, // applicant or current owner
  },
  modeles: {
    collections: ["FR", "WO"],
    query: `[ApplicantIdentifier=${SIREN}]`,
  },
};
const PAGE_SIZE = 50;

// DIFFUSION already ends in `/api`, so the domain hangs directly off it.
const searchPath = (domain) => `${DIFFUSION}/${domain}/search`;

/** INPI errors embed a long Java stack trace; keep only the readable part. */
function errorMessage(body) {
  try {
    const e = JSON.parse(body);
    return e.detail ?? e.message ?? e.title ?? body.slice(0, 200);
  } catch {
    return body.slice(0, 200);
  }
}

/** Fetch one page: { count, results }. Throws on anything but a well-formed answer. */
async function searchPage(domain, position, session) {
  const { collections, query, fields } = DOMAINS[domain];
  const payload = JSON.stringify({ collections, query, position, size: PAGE_SIZE, ...(fields && { fields }) });
  const res = await requestWithRetry({
    hostname: BASE,
    path: searchPath(domain),
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      ...(session.token && { "Authorization": `Bearer ${session.token}` }),
      "X-XSRF-TOKEN": session.cookies["XSRF-TOKEN"] ?? "",
      "Cookie": cookieHeader(session.cookies),
      "User-Agent": "ami-inpi-monitor",
      "Content-Length": Buffer.byteLength(payload),
    },
  }, payload);

  // Throw rather than return []: an unreachable API is not the same as "no filings",
  // and silently conflating them is what let a 404 on every search sit unnoticed.
  if (res.status !== 200) {
    throw new Error(`${domain} search failed (HTTP ${res.status}) at ${searchPath(domain)}: ${errorMessage(res.body)}`);
  }
  return parsePage(domain, res.body);
}

function parsePage(domain, body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`Could not parse ${domain} response: ${body.slice(0, 100)}`);
  }
  const count = Number(data?.metadata?.count ?? NaN);
  if (!Number.isFinite(count) || !Array.isArray(data.results)) {
    throw new Error(`Unexpected ${domain} response format: ${body.slice(0, 200)}`);
  }
  return { count, results: data.results };
}

async function search(domain, session) {
  const all = [];
  for (;;) {
    const { count, results } = await searchPage(domain, all.length, session);
    all.push(...results);
    if (all.length >= count) return all;
    if (results.length === 0) throw new Error(`${domain} search returned ${all.length} of ${count} results`);
  }
}

// ── Field extractors ──────────────────────────────────────────────────────────

/** Strip the XML fragments and entities INPI leaves inside some values. */
function clean(value) {
  return String(value)
    .replace(/<\/country>\s*<doc-number>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Results carry [{ name, value } | { name, values }]; turn that into name → [strings]. */
function readFields(item) {
  const map = {};
  for (const f of item.fields ?? []) {
    if (f.name in map) continue;
    const values = (f.values ?? [f.value]).filter((v) => v !== null && v !== undefined).map(clean).filter(Boolean);
    if (values.length) map[f.name] = values;
  }
  return map;
}

/** YYYYMMDD → YYYY-MM-DD; anything else is left alone. */
function isoDate(value) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value ?? "");
  return m ? `${m[1]}-${m[2]}-${m[3]}` : value ?? null;
}

// An item we cannot identify can never be diffed, so it must not pass silently.
function requireId(id, item) {
  if (!id) throw new Error(`Result without an identifier: ${JSON.stringify(item).slice(0, 200)}`);
  return id;
}

function extractMarque(item) {
  const f = readFields(item);
  const id = requireId(f.ApplicationNumber?.[0], item);
  const office = { FMARK: "FR", CTMARK: "EU", TMINT: "WO" }[f.ukey?.[0]?.split("|")[0]];
  return {
    id,
    titre: f.Mark?.[0] ?? null,
    dateDepot: isoDate(f.ApplicationDate?.[0]),
    statut: f.MarkCurrentStatusCode?.[0] ?? null,
    classes: (f.ClassNumber ?? []).flatMap((c) => c.split(/[\s,;]+/)).filter(Boolean).map((c) => c.replace(/^0+(?=\d)/, "")),
    url: office ? `https://data.inpi.fr/marques/${office}${id}` : null,
  };
}

function extractBrevet(item) {
  const f = readFields(item);
  const id = requireId(f.PUBN?.[0] ?? f.DEPN?.[0] ?? item.documentId, item);
  return {
    id,
    titre: f.TIT?.[0] ?? null,
    dateDepot: isoDate(f.DEPD?.[0]),
    datePublication: isoDate(f.PUBD?.[0]),
    statut: f.NAT?.[0] ?? null,
    url: f.PUBN ? `https://data.inpi.fr/brevets/${encodeURIComponent(id.replace(/\s/g, ""))}` : null,
  };
}

function extractDessin(item) {
  const f = readFields(item);
  // One filing can hold several designs, so prefer the per-design identifier.
  const id = requireId(item.documentId ?? f.DesignReference?.[0] ?? f.DesignApplicationNumber?.[0], item);
  return {
    id,
    titre: f.DesignTitle?.[0] ?? null,
    dateDepot: isoDate(f.DesignApplicationDate?.[0]),
    statut: null,
    url: /^[A-Z]{2}.*-\d{3}$/.test(id) ? `https://data.inpi.fr/dessins_modeles/${encodeURIComponent(id.replace(/\//g, ""))}` : null,
  };
}

// ── Diff & GitHub Issues ──────────────────────────────────────────────────────

function newItems(prev, next, keyFn) {
  const prevIds = new Set(prev.map(keyFn).filter(Boolean));
  return next.filter((item) => !prevIds.has(keyFn(item)));
}

/**
 * Known items whose status differs from last time, as { item, from, to }.
 * An item that comes back without a status keeps its last known one, so a gap in
 * INPI's answer neither raises an alert nor hides a later change.
 */
function statusChanges(prev, next) {
  const before = new Map(prev.map((i) => [i.id, i.statut]));
  const changes = [];
  for (const item of next) {
    const from = before.get(item.id);
    if (!from) continue;
    if (!item.statut) item.statut = from;
    else if (item.statut !== from) changes.push({ item, from, to: item.statut });
  }
  return changes;
}

async function postGitHubIssue(title, body) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) {
    console.log("[inpi] Skipping GitHub Issue (no GITHUB_TOKEN/GITHUB_REPOSITORY)");
    return;
  }
  const payload = JSON.stringify({ title, body, labels: ["inpi-update"] });
  const res = await request({
    hostname: "api.github.com",
    path: `/repos/${repo}/issues`,
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "ami-inpi-monitor",
      "Accept": "application/vnd.github+json",
      "Content-Length": Buffer.byteLength(payload),
    },
  }, payload);

  if (res.status >= 400) {
    console.error("[inpi] GitHub Issue creation failed:", res.status, res.body.slice(0, 200));
  } else {
    const data = JSON.parse(res.body);
    console.log(`[inpi] Created GitHub Issue #${data.number}: ${title}`);
  }
}

function formatItems(items, labelFn) {
  return items.map(labelFn).join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const username = process.env.INPI_USERNAME;
  const password = process.env.INPI_PASSWORD;
  const dryRun = ["1", "true"].includes(process.env.INPI_DRY_RUN);
  if (!username || !password) {
    console.error("[inpi] INPI_USERNAME and INPI_PASSWORD must be set. Exiting.");
    process.exit(1);
  }

  // Load previous state
  let prev = { marques: [], brevets: [], dessinsModeles: [] };
  try {
    prev = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    console.log("[inpi] No existing state file, starting fresh.");
  }

  // Authenticate
  let session;
  try {
    session = await authenticate(username, password);
  } catch (err) {
    console.error("[inpi] Authentication failed:", err.message);
    process.exit(1);
  }

  // A failed domain keeps its previous entries rather than collapsing to []. Writing
  // [] would erase known filings, and every one of them would then resurface as "new"
  // once the API recovered, firing a burst of false issues.
  const failures = [];
  async function searchDomain(domain, label, extract, previous) {
    console.log(`[inpi] Searching ${label}...`);
    try {
      const found = (await search(domain, session)).map(extract);
      // Filings do not vanish from the register: going from some to none means the
      // query stopped matching, not that everything was withdrawn.
      if (found.length === 0 && previous.length > 0) {
        throw new Error(`${domain} search returned nothing, but ${previous.length} filing(s) were already known`);
      }
      return found;
    } catch (err) {
      console.error(`[inpi] ${err.message}`);
      failures.push(`${label}: ${err.message}`);
      console.warn(`[inpi] Carrying forward ${previous.length} previously known ${label} rather than treating this domain as empty.`);
      return previous;
    }
  }

  const marques = await searchDomain("marques", "marques", extractMarque, prev.marques ?? []);
  const brevets = await searchDomain("brevets", "brevets", extractBrevet, prev.brevets ?? []);
  const dessinsModeles = await searchDomain("modeles", "dessins & modèles", extractDessin, prev.dessinsModeles ?? []);

  const tally = `${marques.length} marques, ${brevets.length} brevets, ${dessinsModeles.length} dessins & modèles`;
  console.log(failures.length > 0
    ? `[inpi] Holding: ${tally} (includes carried-forward data — ${failures.length} of 3 searches failed)`
    : `[inpi] Found: ${tally}`);

  // Detect new items
  const newMarques = newItems(prev.marques ?? [], marques, (m) => m.id);
  const newBrevets = newItems(prev.brevets ?? [], brevets, (b) => b.id);
  const newDM = newItems(prev.dessinsModeles ?? [], dessinsModeles, (d) => d.id);

  const issues = [];

  if (newMarques.length > 0) {
    const lines = formatItems(newMarques, (m) =>
      `- **${m.titre ?? m.id}** (n° ${m.id ?? "?"})` +
      (m.dateDepot ? ` — déposée le ${m.dateDepot}` : "") +
      (m.statut ? ` — ${m.statut}` : "") +
      (m.classes.length ? ` — classes ${m.classes.join(", ")}` : "") +
      (m.url ? `\n  [Voir sur Data INPI](${m.url})` : "")
    );
    issues.push({
      title: `[AMI/PengyouCo] Nouvelle${newMarques.length > 1 ? "s" : ""} marque${newMarques.length > 1 ? "s" : ""} INPI`,
      body: `### Nouvelle${newMarques.length > 1 ? "s" : ""} marque${newMarques.length > 1 ? "s" : ""} déposée${newMarques.length > 1 ? "s" : ""}\n\n${lines}\n\n[Rechercher sur Data INPI](https://data.inpi.fr/marques?search=%5BSIREN%3D${SIREN}%5D)`,
    });
  }

  // Trademarks only: for patents INPI's search returns the document type, not a status.
  const changedMarques = statusChanges(prev.marques ?? [], marques);
  if (changedMarques.length > 0) {
    const lines = formatItems(changedMarques, ({ item, from, to }) =>
      `- **${item.titre ?? item.id}** (n° ${item.id}) : ${from} → **${to}**` +
      (item.url ? `\n  [Voir sur Data INPI](${item.url})` : "")
    );
    issues.push({
      title: `[AMI/PengyouCo] Changement de statut de marque${changedMarques.length > 1 ? "s" : ""} INPI`,
      body: `### Changement${changedMarques.length > 1 ? "s" : ""} de statut\n\n${lines}`,
    });
  }

  if (newBrevets.length > 0) {
    const lines = formatItems(newBrevets, (b) =>
      `- **${b.titre ?? b.id}** (n° ${b.id ?? "?"})` +
      (b.dateDepot ? ` — déposé le ${b.dateDepot}` : "") +
      (b.datePublication ? `, publié le ${b.datePublication}` : "") +
      (b.statut ? ` — ${b.statut}` : "") +
      (b.url ? `\n  [Voir sur Data INPI](${b.url})` : "")
    );
    issues.push({
      title: `[AMI/PengyouCo] Nouveau${newBrevets.length > 1 ? "x" : ""} brevet${newBrevets.length > 1 ? "s" : ""} INPI`,
      body: `### Nouveau${newBrevets.length > 1 ? "x" : ""} brevet${newBrevets.length > 1 ? "s" : ""} déposé${newBrevets.length > 1 ? "s" : ""}\n\n${lines}\n\n[Rechercher sur Data INPI](https://data.inpi.fr/brevets?search=%5BSIREN%3D${SIREN}%5D)`,
    });
  }

  if (newDM.length > 0) {
    const lines = formatItems(newDM, (d) =>
      `- **${d.titre ?? d.id}** (n° ${d.id ?? "?"})` +
      (d.dateDepot ? ` — déposé le ${d.dateDepot}` : "") +
      (d.statut ? ` — ${d.statut}` : "") +
      (d.url ? `\n  [Voir sur Data INPI](${d.url})` : "")
    );
    issues.push({
      title: `[AMI/PengyouCo] Nouveau${newDM.length > 1 ? "x" : ""} dessin${newDM.length > 1 ? "s" : ""} & modèle${newDM.length > 1 ? "s" : ""} INPI`,
      body: `### Nouveau${newDM.length > 1 ? "x" : ""} dessin${newDM.length > 1 ? "s" : ""} & modèle${newDM.length > 1 ? "s" : ""} déposé${newDM.length > 1 ? "s" : ""}\n\n${lines}\n\n[Rechercher sur Data INPI](https://data.inpi.fr/dessins_modeles?search=%5BSIREN%3D${SIREN}%5D)`,
    });
  }

  if (dryRun) {
    console.log("[inpi] DRY RUN — no GitHub Issues opened, no state saved.");
    console.log(JSON.stringify({ marques, brevets, dessinsModeles }, null, 2));
    console.log(`[inpi] Would report as new: ${[...newMarques, ...newBrevets, ...newDM].map((i) => `${i.titre} (${i.id})`).join("; ") || "nothing"}`);
    console.log(`[inpi] Would report as status changes: ${changedMarques.map((c) => `${c.item.titre} (${c.item.id}): ${c.from} → ${c.to}`).join("; ") || "none"}`);
    process.exit(failures.length > 0 ? 1 : 0);
  }

  for (const issue of issues) {
    await postGitHubIssue(issue.title, issue.body);
  }

  if (issues.length === 0) {
    console.log("[inpi] No new filings or status changes detected.");
  } else {
    console.log(`[inpi] ${issues.length} alert(s) detected and reported.`);
  }

  // Save updated state. `lastSuccessfulCheck` only advances when every domain
  // answered, so a run that could not reach the API cannot masquerade as a clean one.
  const now = new Date().toISOString();
  const next = {
    lastChecked: now,
    lastSuccessfulCheck: failures.length === 0 ? now : (prev.lastSuccessfulCheck ?? null),
    siren: SIREN,
    marques,
    brevets,
    dessinsModeles,
  };
  if (failures.length > 0) next.lastErrors = failures;
  fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + "\n");
  console.log("[inpi] State saved to " + STATE_FILE);

  if (failures.length > 0) {
    console.error(`[inpi] ${failures.length} of 3 searches failed — the monitor did not actually check for filings.`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[inpi] Unexpected error:", err);
    process.exit(1);
  });
}

module.exports = { parsePage, extractMarque, extractBrevet, extractDessin, statusChanges };
