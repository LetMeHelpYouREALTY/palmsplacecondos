#!/usr/bin/env node
/**
 * Self-improving SEO / GEO / AEO audit.
 *
 * Static, dependency-free checks against this repo's own SEO surface —
 * no network calls, no external services. Runs in CI (see
 * .github/workflows/seo-geo-aeo-self-improve.yml) on a weekly schedule and
 * on every PR touching content/SEO files, so drift is caught automatically
 * instead of waiting for a human to notice a stale guide or a duplicate
 * title in Search Console weeks later.
 *
 * Checks:
 *  1. Route coverage   — every MARKETING_ROUTES path resolves to a real
 *                         page.tsx (catches sitemap/llms.txt entries that
 *                         would 404).
 *  2. Orphan pages      — static page.tsx files that exist but are not in
 *                         MARKETING_ROUTES (missing from sitemap/llms.txt).
 *  3. Title/description — length and sitewide duplicates (duplicate titles
 *                         and descriptions are a classic SEO/AEO
 *                         disambiguation problem for both Google and
 *                         answer engines).
 *  4. Content freshness — dateModified / sitemap lastmod values older than
 *                         FRESHNESS_WARN_DAYS. GEO best practice treats
 *                         content freshness as a citation-priority signal
 *                         for AI answer engines, distinct from Google
 *                         ranking.
 *  5. AI crawler allow-list — robots.ts includes the answer-engine crawlers
 *                         this site intentionally welcomes for GEO/AEO
 *                         visibility.
 *  6. AEO query coverage  — every AEO_QUERY_MAP id is referenced from a page
 *                         FAQ (canonicalQueryAsFaqItem / getCanonicalQuery),
 *                         and its canonicalPath is a MARKETING_ROUTES entry.
 *  7. Past special hours  — site-contact must not keep a holiday closure
 *                         whose validThrough date is already in the past.
 *  8. LLM answer index    — /llms.txt links each canonical question and
 *                         /llms-full.txt carries the answer, both on the
 *                         same request host as sitemap.xml.
 *  9. CDN caching         — no headers()/cookies() in layouts, components or
 *                         marketing pages. One call in the root layout makes
 *                         every page dynamic (`no-store`, never CDN-cached).
 *                         Also checks that metadata stays in <head> for all bots.
 * 10. Listing authority   — every route in the listing-authority map has a
 *                         page.tsx that renders <PalmsPlaceListingAuthority>.
 * 11. Dated market facts  — MLS snapshot and featured-listing price warn at
 *                         45 days (refresh due) and 60 days (stale).
 *
 * Usage: node scripts/seo-geo-aeo-audit.mjs [--strict] [--out <file>]
 *   --strict  exit 1 on warnings too (default: only hard errors exit 1)
 *   --out     also write the full Markdown report to this file
 */

import { readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const APP_DIR = path.join(ROOT, "src", "app");
const CONTENT_DIR = path.join(ROOT, "src", "lib", "content");

const FRESHNESS_WARN_DAYS = 180;
/** Prices and MLS figures go stale faster than guides: refresh by 60 days, remind at 45. */
const MARKET_FACT_STALE_DAYS = 60;
const MARKET_FACT_DUE_DAYS = 45;
const TITLE_MIN = 15;
const TITLE_MAX = 70;
const DESCRIPTION_MIN = 70;
const DESCRIPTION_MAX = 185;

/** Answer-engine / AI crawlers this site intentionally allows (GEO/AEO visibility). */
const EXPECTED_AI_CRAWLERS = [
  "GPTBot",
  "ChatGPT-User",
  "OAI-SearchBot",
  "PerplexityBot",
  "Perplexity-User",
  "ClaudeBot",
  "Claude-User",
  "Claude-SearchBot",
  "anthropic-ai",
  "Google-Extended",
  "Applebot-Extended",
  "CCBot",
  "YouBot",
  "DuckAssistBot",
  "meta-webindexer",
  "meta-externalfetcher",
  "MistralAI-Index",
  "MistralAI-User",
];

const errors = [];
const warnings = [];
const notes = [];

function readText(absPath) {
  return readFileSync(absPath, "utf8");
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Parse MARKETING_ROUTES from src/lib/marketing-routes.ts (regex, no TS exec)
// ---------------------------------------------------------------------------

const marketingRoutesSrc = readText(path.join(ROOT, "src", "lib", "marketing-routes.ts"));
const routeBlockMatch = marketingRoutesSrc.match(
  /MARKETING_ROUTES:\s*MarketingRoute\[\]\s*=\s*\[([\s\S]*?)\n\];/,
);
if (!routeBlockMatch) {
  errors.push("Could not locate MARKETING_ROUTES array in src/lib/marketing-routes.ts — audit cannot run.");
}
const routeEntries = [];
if (routeBlockMatch) {
  const entryRe = /path:\s*"([^"]*)"/g;
  let m;
  while ((m = entryRe.exec(routeBlockMatch[1])) !== null) {
    routeEntries.push(m[1]);
  }
}

function routeToStaticFile(routePath) {
  const segments = routePath.split("/").filter(Boolean);
  return path.join(APP_DIR, ...segments, "page.tsx");
}

/** Resolve a route to its backing page.tsx, following one level of [dynamicSlug] fallback. */
function resolveRouteFile(routePath) {
  const staticFile = routeToStaticFile(routePath);
  if (existsSync(staticFile)) return { file: staticFile, dynamic: false };

  const segments = routePath.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const parentDir = path.join(APP_DIR, ...segments.slice(0, -1));
  if (!existsSync(parentDir)) return null;
  const dynamicChild = readdirSync(parentDir, { withFileTypes: true }).find(
    (e) => e.isDirectory() && /^\[.+\]$/.test(e.name),
  );
  if (!dynamicChild) return null;
  const dynamicFile = path.join(parentDir, dynamicChild.name, "page.tsx");
  return existsSync(dynamicFile) ? { file: dynamicFile, dynamic: true, slug: segments[segments.length - 1] } : null;
}

const resolvedRoutes = [];
for (const routePath of routeEntries) {
  const resolved = resolveRouteFile(routePath);
  if (!resolved) {
    errors.push(
      `Route coverage: "${routePath || "/"}" is listed in MARKETING_ROUTES (sitemap, llms.txt, IndexNow) but no page.tsx resolves for it. This will 404.`,
    );
    continue;
  }
  resolvedRoutes.push({ routePath, ...resolved });
}

// ---------------------------------------------------------------------------
// 2. Orphan static pages — page.tsx files not represented in MARKETING_ROUTES
// ---------------------------------------------------------------------------

const marketingPathSet = new Set(routeEntries.map((p) => (p === "" ? "/" : p)));
// Intentionally noindexed hubs (NOINDEX_SECONDARY_ROUTES) are kept out of the sitemap on purpose.
const noindexBlockMatch = marketingRoutesSrc.match(/NOINDEX_SECONDARY_ROUTES\s*=\s*\[([\s\S]*?)\]/);
const noindexPathSet = new Set(
  noindexBlockMatch ? [...noindexBlockMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [],
);
const allPageFiles = walk(APP_DIR).filter((f) => f.endsWith(`${path.sep}page.tsx`) || f === path.join(APP_DIR, "page.tsx"));

for (const file of allPageFiles) {
  const rel = path.relative(APP_DIR, file);
  const dir = path.dirname(rel);
  if (dir.split(path.sep).some((seg) => /^\[.+\]$/.test(seg))) continue; // dynamic — can't statically enumerate
  const routePath = dir === "." ? "/" : `/${dir.split(path.sep).join("/")}`;
  if (!marketingPathSet.has(routePath) && !noindexPathSet.has(routePath)) {
    warnings.push(
      `Orphan page: "${routePath}" has a page.tsx but is not in MARKETING_ROUTES — it is missing from sitemap.xml, llms.txt, and IndexNow submissions.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Title / description length + sitewide duplicates
// ---------------------------------------------------------------------------

// Slug -> description, sourced from field-notes content modules (dynamic /insights/:slug pages).
const fieldNotesDir = path.join(CONTENT_DIR, "field-notes");
const fieldNoteDescByFile = new Map();
if (existsSync(fieldNotesDir)) {
  for (const file of readdirSync(fieldNotesDir)) {
    if (!file.endsWith(".ts") || file === "index.ts" || file === "types.ts") continue;
    const src = readText(path.join(fieldNotesDir, file));
    const title = src.match(/\btitle:\s*"([^"]+)"/)?.[1];
    const description = src.match(/\bdescription:\s*\n?\s*"([^"]+)"/)?.[1];
    const slug = src.match(/\bslug:\s*"([^"]+)"/)?.[1];
    if (slug) fieldNoteDescByFile.set(slug, { title, description });
  }
}

const titleByPath = new Map();
const descByPath = new Map();

for (const { routePath, file, dynamic, slug } of resolvedRoutes) {
  const label = routePath || "/";
  let title;
  let description;

  if (dynamic) {
    const entry = slug ? fieldNoteDescByFile.get(slug) : undefined;
    title = entry?.title;
    description = entry?.description;
  } else {
    const src = readText(file);
    title = src.match(/const\s+title\s*=\s*"([^"]+)"/)?.[1] ?? src.match(/\btitle:\s*"([^"]+)"/)?.[1];
    description =
      src.match(/const\s+description\s*=\s*"([^"]+)"/)?.[1] ?? src.match(/\bdescription:\s*"([^"]+)"/)?.[1];
  }

  if (!title || !description) {
    // generateMetadata()-only routes (e.g. dynamic pages without a matched content file) —
    // not enough static signal to check safely; skip rather than false-positive.
    continue;
  }

  titleByPath.set(label, title);
  descByPath.set(label, description);

  if (title.length < TITLE_MIN || title.length > TITLE_MAX) {
    warnings.push(`Title length: "${label}" is ${title.length} chars (target ${TITLE_MIN}-${TITLE_MAX}): "${title}"`);
  }
  if (description.length < DESCRIPTION_MIN || description.length > DESCRIPTION_MAX) {
    warnings.push(
      `Description length: "${label}" is ${description.length} chars (target ${DESCRIPTION_MIN}-${DESCRIPTION_MAX}): "${description}"`,
    );
  }
}

function reportDuplicates(byPath, kind) {
  const seen = new Map();
  for (const [routePath, value] of byPath) {
    const key = value.trim().toLowerCase();
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(routePath);
  }
  for (const [value, paths] of seen) {
    if (paths.length > 1) {
      warnings.push(`Duplicate ${kind} across ${paths.length} pages (${paths.join(", ")}): "${value}"`);
    }
  }
}
reportDuplicates(titleByPath, "title");
reportDuplicates(descByPath, "description");

// ---------------------------------------------------------------------------
// 4. Content freshness
// ---------------------------------------------------------------------------

const now = new Date();
function daysSince(isoDate) {
  const then = new Date(`${isoDate}T12:00:00.000Z`);
  return Math.round((now.getTime() - then.getTime()) / (1000 * 60 * 60 * 24));
}

const freshnessSources = [
  ...walk(CONTENT_DIR).filter((f) => f.endsWith(".ts") && f !== path.join(fieldNotesDir, "types.ts")),
  path.join(ROOT, "src", "lib", "sitemap-last-modified.ts"),
];

const seenDates = new Set();
for (const file of freshnessSources) {
  const src = readText(file);
  const re = /dateModified:\s*"(\d{4}-\d{2}-\d{2})"|"(\/[^"]*)"\s*:\s*"(\d{4}-\d{2}-\d{2})"/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const isoDate = m[1] ?? m[3];
    const label = m[2] ? m[2] : path.relative(ROOT, file);
    const key = `${label}:${isoDate}`;
    if (seenDates.has(key)) continue;
    seenDates.add(key);
    const age = daysSince(isoDate);
    if (age > FRESHNESS_WARN_DAYS) {
      warnings.push(
        `Content freshness: "${label}" last modified ${isoDate} (${age} days ago, threshold ${FRESHNESS_WARN_DAYS}) — refresh copy/facts and bump dateModified for GEO citation priority.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 5. AI crawler allow-list in robots.ts
// ---------------------------------------------------------------------------

const robotsSrc = readText(path.join(APP_DIR, "robots.ts"));
const missingCrawlers = EXPECTED_AI_CRAWLERS.filter((bot) => !robotsSrc.includes(`"${bot}"`));
if (missingCrawlers.length > 0) {
  warnings.push(
    `robots.ts is missing recommended AI/answer-engine crawlers for GEO/AEO visibility: ${missingCrawlers.join(", ")}.`,
  );
}

notes.push(`Checked ${routeEntries.length} MARKETING_ROUTES, ${allPageFiles.length} page.tsx files, ${freshnessSources.length} content modules for freshness.`);

// ---------------------------------------------------------------------------
// 6. AEO query map — each canonical question must be rendered somewhere
// ---------------------------------------------------------------------------

const aeoSrc = readText(path.join(CONTENT_DIR, "aeo-query-map.ts"));
const aeoItems = [];
for (const block of aeoSrc.split(/\n\s*\{/).slice(1)) {
  const id = block.match(/\bid:\s*"([^"]+)"/)?.[1];
  const canonicalPath = block.match(/\bcanonicalPath:\s*"([^"]+)"/)?.[1];
  if (id && canonicalPath) aeoItems.push({ id, canonicalPath });
}
const srcFiles = walk(path.join(ROOT, "src")).filter(
  (f) => (f.endsWith(".ts") || f.endsWith(".tsx")) && !f.endsWith(`${path.sep}aeo-query-map.ts`),
);
const srcCorpus = srcFiles.map((f) => readText(f)).join("\n");
for (const { id, canonicalPath } of aeoItems) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const callRe = new RegExp(`(?:canonicalQueryAsFaqItem|getCanonicalQuery)\\(\\s*"${escaped}"`);
  if (!callRe.test(srcCorpus)) {
    warnings.push(
      `AEO coverage: canonical query "${id}" has no canonicalQueryAsFaqItem or getCanonicalQuery call — answer engines have no on-page FAQ for it.`,
    );
  }
  if (!marketingPathSet.has(canonicalPath)) {
    warnings.push(
      `AEO coverage: canonical path "${canonicalPath}" for "${id}" is not in MARKETING_ROUTES, so sitemap, llms.txt, and IndexNow omit the page that owns the answer.`,
    );
  }
}
notes.push(`Checked ${aeoItems.length} AEO canonical queries for an on-page reference and a marketing route.`);

// ---------------------------------------------------------------------------
// 8. LLM index must cite the same canonical answers, on the sitemap host
// ---------------------------------------------------------------------------

const llmsLib = readText(path.join(ROOT, "src", "lib", "llms-txt.ts"));
if (!llmsLib.includes("AEO_QUERY_MAP")) {
  warnings.push(
    "LLM answer index: src/lib/llms-txt.ts does not cite AEO_QUERY_MAP, so /llms.txt and /llms-full.txt omit the canonical questions.",
  );
}
if (!llmsLib.includes("## Canonical answers")) {
  warnings.push(
    "LLM answer index: src/lib/llms-txt.ts has no Canonical answers section for answer engines that fetch the plain-text index.",
  );
}
for (const rel of ["src/app/llms.txt/route.ts", "src/app/llms-full.txt/route.ts"]) {
  const src = readText(path.join(ROOT, rel));
  if (!src.includes("getPublicSiteOrigin")) {
    warnings.push(
      `LLM answer index: ${rel} does not use getPublicSiteOrigin(), so it can cite a *.vercel.app host when NEXT_PUBLIC_SITE_URL is unset.`,
    );
  }
  if (!src.includes("X-Robots-Tag")) {
    warnings.push(
      `LLM answer index: ${rel} does not send X-Robots-Tag: noindex, so Google can index the plain-text copy instead of the canonical HTML page.`,
    );
  }
}
notes.push("Checked /llms.txt and /llms-full.txt for canonical answers on the sitemap host.");

// ---------------------------------------------------------------------------
// 7. Past special hours — do not cite a holiday that has already passed
// ---------------------------------------------------------------------------

const siteContactSrc = readText(path.join(ROOT, "src", "lib", "site-contact.ts"));
const todayIso = now.toISOString().slice(0, 10);
const MONTHS = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

function warnIfPastIso(label, isoDate) {
  if (isoDate < todayIso) {
    warnings.push(
      `Past special hours: ${label} cites ${isoDate}, which is before ${todayIso}. Remove it so hours answers match the live Google Business Profile.`,
    );
  }
}

const specialThroughRe = /validThrough:\s*"(\d{4}-\d{2}-\d{2})"/g;
let specialMatch;
while ((specialMatch = specialThroughRe.exec(siteContactSrc)) !== null) {
  warnIfPastIso("site-contact.ts validThrough", specialMatch[1]);
}

const hoursLine = siteContactSrc.match(/officeSpecialHoursLine:\s*"([^"]+)"/)?.[1];
if (hoursLine) {
  const lineDate = hoursLine.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\b/,
  );
  if (lineDate) {
    const month = MONTHS[lineDate[1].toLowerCase()];
    const isoDate = `${lineDate[3]}-${month}-${lineDate[2].padStart(2, "0")}`;
    warnIfPastIso("officeSpecialHoursLine", isoDate);
  }
}

const publicDir = path.join(ROOT, "public");
if (existsSync(publicDir)) {
  const monthDateRe =
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\b/g;
  for (const file of walk(publicDir).filter((f) => f.endsWith(".html"))) {
    const src = readText(file);
    for (const line of src.split("\n")) {
      if (!/closed|hours/i.test(line)) continue;
      let dateMatch;
      while ((dateMatch = monthDateRe.exec(line)) !== null) {
        const month = MONTHS[dateMatch[1].toLowerCase()];
        const isoDate = `${dateMatch[3]}-${month}-${dateMatch[2].padStart(2, "0")}`;
        warnIfPastIso(path.relative(ROOT, file), isoDate);
      }
      monthDateRe.lastIndex = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// 9. CDN caching — request APIs in a layout/component make pages uncacheable
// ---------------------------------------------------------------------------

for (const file of srcFiles) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  // Route handlers and metadata routes (robots, sitemap) resolve the host per request on purpose.
  const rendersInPages = rel.startsWith("src/components/") || /^src\/app\/.*(?:page|layout|template|not-found|error)\.tsx$/.test(rel);
  if (rendersInPages && /from\s+["'](?:next\/headers|@\/lib\/public-site-origin)["']/.test(readText(file))) {
    errors.push(
      `CDN caching: ${rel} imports next/headers (or public-site-origin, which calls it), so every page that renders it is dynamic and sent with "no-store". Pass the value as a prop instead.`,
    );
  }
}

if (!/^\s*htmlLimitedBots:\s*\/\.\*\/i?\s*,?/m.test(readText(path.join(ROOT, "next.config.ts")))) {
  warnings.push(
    "Head metadata: next.config.ts no longer sets htmlLimitedBots: /.*/, so dynamic pages stream <title> and canonical into <body> for AI crawlers.",
  );
}

// ---------------------------------------------------------------------------
// 10. Listing authority section — rendered per page (not from the layout)
// ---------------------------------------------------------------------------

const authoritySrc = readText(path.join(CONTENT_DIR, "palms-place-listing-authority.ts"));
const authorityPaths = [...authoritySrc.matchAll(/^ {2}"(\/[^"]*)": \{/gm)].map((m) => m[1]);
if (authorityPaths.length === 0) {
  warnings.push("Listing authority: no routes parsed from palms-place-listing-authority.ts — update the audit pattern.");
}
for (const authorityPath of authorityPaths) {
  const resolved = resolveRouteFile(authorityPath);
  if (!resolved || !readText(resolved.file).includes("<PalmsPlaceListingAuthority")) {
    warnings.push(
      `Listing authority: "${authorityPath}" has a section in palms-place-listing-authority.ts but its page.tsx does not render <PalmsPlaceListingAuthority>.`,
    );
  }
}
notes.push(`Checked ${authorityPaths.length} listing-authority routes and request-API use in pages, layouts, and components.`);

// ---------------------------------------------------------------------------
// 11. Dated market facts — MLS snapshot + featured listing price
// ---------------------------------------------------------------------------

for (const { file, field, label } of [
  { file: "palms-place-market-snapshot.ts", field: "asOf", label: "MLS closed-sales snapshot" },
  { file: "featured-listing.ts", field: "verifiedAsOf", label: "Featured listing price and status" },
]) {
  const isoDate = readText(path.join(CONTENT_DIR, file)).match(
    new RegExp(`\\b${field}:\\s*"(\\d{4}-\\d{2}-\\d{2})"`),
  )?.[1];
  if (!isoDate) {
    warnings.push(`Market facts: ${file} has no ${field} date, so its age cannot be checked.`);
    continue;
  }
  const age = daysSince(isoDate);
  if (age > MARKET_FACT_STALE_DAYS) {
    warnings.push(`Market facts STALE: ${label} is dated ${isoDate} (${age} days, limit ${MARKET_FACT_STALE_DAYS}). Re-verify against the MLS or remove it.`);
  } else if (age >= MARKET_FACT_DUE_DAYS) {
    warnings.push(`Market facts due: ${label} is dated ${isoDate} (${age} days, goes stale after ${MARKET_FACT_STALE_DAYS}). Re-verify against the MLS.`);
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const lines = [];
lines.push("# SEO / GEO / AEO self-audit");
lines.push("");
lines.push(`Generated ${now.toISOString().slice(0, 10)} · ${errors.length} error(s) · ${warnings.length} warning(s)`);
lines.push("");

if (errors.length > 0) {
  lines.push("## Errors (break the build)");
  lines.push("");
  for (const e of errors) lines.push(`- ❌ ${e}`);
  lines.push("");
}

if (warnings.length > 0) {
  lines.push("## Warnings (review, not blocking)");
  lines.push("");
  for (const w of warnings) lines.push(`- ⚠️ ${w}`);
  lines.push("");
} else {
  lines.push("## Warnings");
  lines.push("");
  lines.push("None. 🎉");
  lines.push("");
}

lines.push("## Notes");
lines.push("");
for (const n of notes) lines.push(`- ${n}`);
lines.push("");

const report = lines.join("\n");
console.log(report);

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const outIdx = args.indexOf("--out");
if (outIdx !== -1 && args[outIdx + 1]) {
  writeFileSync(path.resolve(ROOT, args[outIdx + 1]), report, "utf8");
}

if (errors.length > 0 || (strict && warnings.length > 0)) {
  process.exitCode = 1;
}
