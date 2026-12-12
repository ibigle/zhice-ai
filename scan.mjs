#!/usr/bin/env node

/**
 * scan.mjs — Zero-token portal scanner
 *
 * Fetches Greenhouse, Ashby, and Lever APIs directly, applies title
 * filters from portals.yml, deduplicates against existing history,
 * and appends new offers to pipeline.md + scan-history.tsv.
 *
 * Zero Claude API tokens — pure HTTP + JSON.
 *
 * Usage:
 *   node scan.mjs                  # scan all enabled companies
 *   node scan.mjs --dry-run        # preview without writing files
 *   node scan.mjs --company Cohere # scan a single company
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import yaml from 'js-yaml';
import { scrapeLiepin, openLiepinSession, scrape51Job, SUPPORTED_BOARDS, LIEPIN_CITIES, JOB51_CITIES } from './chinese-boards.mjs';
const parseYaml = yaml.load;

// ── Config ──────────────────────────────────────────────────────────

const PORTALS_PATH = 'portals.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';

// Ensure required directories exist (fresh setup)
mkdirSync('data', { recursive: true });

const CONCURRENCY = 10;
const FETCH_TIMEOUT_MS = 10_000;

// ── API detection ───────────────────────────────────────────────────

function detectApi(company) {
  // Greenhouse: explicit api field
  if (company.api && company.api.includes('greenhouse')) {
    return { type: 'greenhouse', url: company.api };
  }

  const url = company.careers_url || '';

  // Ashby
  const ashbyMatch = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (ashbyMatch) {
    return {
      type: 'ashby',
      url: `https://api.ashbyhq.com/posting-api/job-board/${ashbyMatch[1]}?includeCompensation=true`,
    };
  }

  // Lever
  const leverMatch = url.match(/jobs\.lever\.co\/([^/?#]+)/);
  if (leverMatch) {
    return {
      type: 'lever',
      url: `https://api.lever.co/v0/postings/${leverMatch[1]}`,
    };
  }

  // Greenhouse EU boards
  const ghEuMatch = url.match(/job-boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/);
  if (ghEuMatch && !company.api) {
    return {
      type: 'greenhouse',
      url: `https://boards-api.greenhouse.io/v1/boards/${ghEuMatch[1]}/jobs`,
    };
  }

  return null;
}

// ── API parsers ─────────────────────────────────────────────────────

function parseGreenhouse(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.absolute_url || '',
    company: companyName,
    location: j.location?.name || '',
  }));
}

function parseAshby(json, companyName) {
  const jobs = json.jobs || [];
  return jobs.map(j => ({
    title: j.title || '',
    url: j.jobUrl || '',
    company: companyName,
    location: j.location || '',
  }));
}

function parseLever(json, companyName) {
  if (!Array.isArray(json)) return [];
  return json.map(j => ({
    title: j.text || '',
    url: j.hostedUrl || '',
    company: companyName,
    location: j.categories?.location || '',
  }));
}

const PARSERS = { greenhouse: parseGreenhouse, ashby: parseAshby, lever: parseLever };

// ── Fetch with timeout ──────────────────────────────────────────────

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ── Title filter ────────────────────────────────────────────────────

function buildTitleFilter(titleFilter) {
  const positive = (titleFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());

  return (title) => {
    const lower = title.toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const hasNegative = negative.some(k => lower.includes(k));
    return hasPositive && !hasNegative;
  };
}

function buildLocationFilter(locationFilter) {
  const positive = (locationFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (locationFilter?.negative || []).map(k => k.toLowerCase());
  const remoteOk = !!locationFilter?.allow_remote;

  return (location) => {
    if (positive.length === 0 && negative.length === 0 && !remoteOk) return true;
    const lower = (location || '').toLowerCase();
    if (negative.some(k => lower.includes(k))) return false;
    if (positive.length === 0) return true;
    if (remoteOk && /\b(remote|anywhere|distributed|work from home|wfh)\b/.test(lower)) return true;
    return positive.some(k => lower.includes(k));
  };
}

function buildExperienceFilter(experienceFilter) {
  const allowed = (experienceFilter?.levels || []).map(k => k.toLowerCase());
  if (allowed.length === 0) return () => true;

  // All level signals we recognize. If a title mentions one of these and it's
  // NOT in the allowed list, reject. If the title mentions no level at all,
  // allow it through — most job titles ("AI Engineer") don't have a level word
  // and shouldn't be excluded.
  const knownLevels = [
    'intern', 'graduate', 'entry', 'junior', 'jr.', 'jr ',
    'mid-', 'mid level', 'mid-level',
    'senior', 'sr.', 'sr ',
    'staff', 'principal', 'lead', 'head of', 'director', 'vp', 'chief'
  ];

  return (title) => {
    const lower = title.toLowerCase();
    const mentioned = knownLevels.filter(l => lower.includes(l));
    if (mentioned.length === 0) return true;
    return allowed.some(a => lower.includes(a));
  };
}

// ── Dedup ───────────────────────────────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();

  // scan-history.tsv
  if (existsSync(SCAN_HISTORY_PATH)) {
    const lines = readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n');
    for (const line of lines.slice(1)) { // skip header
      const url = line.split('\t')[0];
      if (url) seen.add(url);
    }
  }

  // pipeline.md — extract URLs from checkbox lines
  if (existsSync(PIPELINE_PATH)) {
    const text = readFileSync(PIPELINE_PATH, 'utf-8');
    for (const match of text.matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)) {
      seen.add(match[1]);
    }
  }

  // applications.md — extract URLs from report links and any inline URLs
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    for (const match of text.matchAll(/https?:\/\/[^\s|)]+/g)) {
      seen.add(match[0]);
    }
  }

  return seen;
}

function loadSeenCompanyRoles() {
  const seen = new Set();
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    // Parse markdown table rows: | # | Date | Company | Role | ...
    for (const match of text.matchAll(/\|[^|]+\|[^|]+\|\s*([^|]+)\s*\|\s*([^|]+)\s*\|/g)) {
      const company = match[1].trim().toLowerCase();
      const role = match[2].trim().toLowerCase();
      if (company && role && company !== 'company') {
        seen.add(`${company}::${role}`);
      }
    }
  }
  return seen;
}

// ── Pipeline writer ─────────────────────────────────────────────────

function appendToPipeline(offers) {
  if (offers.length === 0) return;

  let text = readFileSync(PIPELINE_PATH, 'utf-8');

  // Find "## Pendientes" section and append after it
  const marker = '## Pendientes';
  const idx = text.indexOf(marker);
  if (idx === -1) {
    // No Pendientes section — append at end before Procesadas
    const procIdx = text.indexOf('## Procesadas');
    const insertAt = procIdx === -1 ? text.length : procIdx;
    const block = `\n${marker}\n\n` + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}`
    ).join('\n') + '\n\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    // Find the end of existing Pendientes content (next ## or end)
    const afterMarker = idx + marker.length;
    const nextSection = text.indexOf('\n## ', afterMarker);
    const insertAt = nextSection === -1 ? text.length : nextSection;

    const block = '\n' + offers.map(o => {
      // Chinese-board entries carry salary/experience in `location`; keep them
      // so the pipeline line is readable without opening the page.
      const extra = o.source === 'liepin' ? ` | ${o.location}` : '';
      return `- [ ] ${o.url} | ${o.company} | ${o.title}${extra}`;
    }).join('\n') + '\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  }

  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

function appendToScanHistory(offers, date) {
  // Ensure file + header exist
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n', 'utf-8');
  }

  const lines = offers.map(o =>
    `${o.url}\t${date}\t${o.source}\t${o.title}\t${o.company}\tadded`
  ).join('\n') + '\n';

  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf-8');
}

// ── Parallel fetch with concurrency limit ───────────────────────────

async function parallelFetch(tasks, limit) {
  const results = [];
  let i = 0;

  async function next() {
    while (i < tasks.length) {
      const task = tasks[i++];
      results.push(await task());
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => next());
  await Promise.all(workers);
  return results;
}

// ── Chinese job boards ──────────────────────────────────────────────

/**
 * Scrape the Chinese boards configured under `chinese_boards` in portals.yml.
 * Only 猎聘 is technically scrapeable; the others are reported as skipped so the
 * user isn't left wondering why nothing came back.
 */
async function scanChineseBoards({ config, titleFilter, locationFilter, experienceFilter, seenUrls, seenCompanyRoles }) {
  const cfg = config.chinese_boards;
  const out = { found: 0, matched: 0, newOffers: [], skipped: [], perBoard: {} };
  if (!cfg || cfg.enabled === false) return out;

  const boards = cfg.boards || {};

  // Report boards the user listed but that we cannot scrape, with the reason.
  for (const [id, bcfg] of Object.entries(boards)) {
    if (bcfg?.enabled === false) continue;
    const meta = SUPPORTED_BOARDS[id];
    if (!meta) { out.skipped.push({ id, reason: 'Unknown board id' }); continue; }
    if (!meta.supported) out.skipped.push({ id, name: meta.name, reason: meta.note });
  }
  if (out.skipped.length) {
    console.log('\nSkipped boards:');
    for (const s of out.skipped) console.log(`  – ${s.name || s.id}: ${s.reason}`);
  }

  const wanted = ['liepin', '51job'].filter(id => boards[id] && boards[id].enabled !== false);
  if (!wanted.length) return out;

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    out.skipped.push({ id: 'all', reason: 'Playwright not installed — run npm install' });
    return out;
  }

  const accept = (job, boardId) => {
    if (!titleFilter(job.title)) return false;
    if (!experienceFilter(job.title)) return false;
    if (!locationFilter(job.location)) return false;
    // Dedup on company+title: some boards share one URL across a whole listing,
    // so URL-based dedup would collapse every result into one.
    const key = `${job.company.toLowerCase()}::${job.title.toLowerCase()}`;
    if (seenCompanyRoles.has(key)) return false;
    const urlKey = `${boardId}::${job.title.toLowerCase()}::${job.company.toLowerCase()}`;
    if (seenUrls.has(urlKey)) return false;
    seenUrls.add(urlKey);
    seenCompanyRoles.add(key);
    return true;
  };

  const browser = await chromium.launch();
  try {
    // ── 猎聘: one warmed session, then pure JSON calls ──────────────────
    if (wanted.includes('liepin')) {
      const lp = boards.liepin;
      const keywords = (lp.keywords || []).filter(Boolean);
      const cities = (lp.cities || []).filter(c => LIEPIN_CITIES[c]);
      const pages = Number(lp.pages || 1);
      const stats = { found: 0, matched: 0 };

      if (!keywords.length || !cities.length) {
        out.skipped.push({ id: 'liepin', name: '猎聘', reason: 'No keywords or unsupported cities configured' });
      } else {
        console.log(`\n猎聘 (API) — ${keywords.length} keyword(s) × ${cities.length} city(ies) × ${pages} page(s)`);
        try {
          const session = await openLiepinSession(browser, console.log);
          try {
            for (const city of cities) {
              for (const keyword of keywords) {
                const jobs = await scrapeLiepin({ keyword, city, pages, log: console.log, session });
                stats.found += jobs.length;
                out.found += jobs.length;
                for (const job of jobs) {
                  if (!accept(job, 'liepin')) continue;
                  stats.matched++;
                  out.matched++;
                  out.newOffers.push({ ...job, location: `${job.location}｜${job.experience}｜${job.salary}` });
                }
              }
            }
          } finally {
            await session.close().catch(() => {});
          }
        } catch (e) {
          console.log(`  猎聘 失败：${e.message}`);
          out.skipped.push({ id: 'liepin', name: '猎聘', reason: e.message });
        }
      }
      out.perBoard.liepin = stats;
    }

    // ── 51job: API intercepted from a real page load ───────────────────
    if (wanted.includes('51job')) {
      const jb = boards['51job'];
      const keywords = (jb.keywords || []).filter(Boolean);
      const cities = (jb.cities || []).filter(c => JOB51_CITIES[c]);
      const pages = Number(jb.pages || 1);
      const stats = { found: 0, matched: 0 };

      if (!keywords.length || !cities.length) {
        out.skipped.push({ id: '51job', name: '前程无忧', reason: 'No keywords or unsupported cities configured' });
      } else {
        console.log(`\n前程无忧 (WAF + API intercept) — ${keywords.length} keyword(s) × ${cities.length} city(ies) × ${pages} page(s)`);
        for (const city of cities) {
          for (const keyword of keywords) {
            try {
              const jobs = await scrape51Job(browser, { keyword, city, pages, log: console.log });
              stats.found += jobs.length;
              out.found += jobs.length;
              for (const job of jobs) {
                if (!accept(job, '51job')) continue;
                stats.matched++;
                out.matched++;
                out.newOffers.push({ ...job, location: `${job.location}｜${job.experience}｜${job.salary}` });
              }
            } catch (e) {
              console.log(`  前程无忧 "${keyword}" ${city} 失败：${e.message.slice(0, 80)}`);
            }
          }
        }
      }
      out.perBoard['51job'] = stats;
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return out;
}

// ── Main ────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const companyFlag = args.indexOf('--company');
  const filterCompany = companyFlag !== -1 ? args[companyFlag + 1]?.toLowerCase() : null;
  const regionFlag = args.indexOf('--region');
  const regionArg = regionFlag !== -1 ? args[regionFlag + 1]?.toUpperCase() : null;

  // 1. Read portals.yml
  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found. Run onboarding first.');
    process.exit(1);
  }

  const config = parseYaml(readFileSync(PORTALS_PATH, 'utf-8'));

  // Scan region: CN (Chinese boards only), US (overseas career pages only),
  // ALL (both). A --region flag beats the file, which beats the CN default.
  const REGIONS = ['CN', 'US', 'ALL'];
  let region = (regionArg || String(config.scan_region || 'CN')).toUpperCase();
  if (!REGIONS.includes(region)) {
    console.warn(`Unknown scan_region "${region}" — falling back to CN. Valid: ${REGIONS.join(', ')}`);
    region = 'CN';
  }
  const scanCN = region === 'CN' || region === 'ALL';
  const scanUS = region === 'US' || region === 'ALL';

  const companies = scanUS ? (config.tracked_companies || []) : [];
  const titleFilter = buildTitleFilter(config.title_filter);
  const locationFilter = buildLocationFilter(config.location_filter);
  const experienceFilter = buildExperienceFilter(config.experience_filter);

  console.log(`Scan region: ${region}` +
    ` (Chinese boards: ${scanCN ? 'on' : 'off'}, overseas companies: ${scanUS ? 'on' : 'off'})`);

  // 2. Filter to enabled companies with detectable APIs
  const targets = companies
    .filter(c => c.enabled !== false)
    .filter(c => !filterCompany || c.name.toLowerCase().includes(filterCompany))
    .map(c => ({ ...c, _api: detectApi(c) }))
    .filter(c => c._api !== null);

  const skippedCount = companies.filter(c => c.enabled !== false).length - targets.length;

  if (scanUS && companies.length === 0) {
    console.log('Note: region includes overseas companies, but portals.yml has no `tracked_companies` block.');
    console.log('      Copy the one from templates/portals.example.yml to scan US/global career pages.');
  }
  console.log(`Scanning ${targets.length} companies via API (${skippedCount} skipped — no API detected)`);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // 3. Load dedup sets
  const seenUrls = loadSeenUrls();
  const seenCompanyRoles = loadSeenCompanyRoles();

  // 4. Fetch all APIs
  const date = new Date().toISOString().slice(0, 10);
  let totalFound = 0;
  let rejectedByTitle = 0;
  let rejectedByExperience = 0;
  let rejectedByLocation = 0;
  let totalDupes = 0;
  let completed = 0;
  const newOffers = [];
  const errors = [];

  const tasks = targets.map(company => async () => {
    const { type, url } = company._api;
    let companyNew = 0;
    try {
      const json = await fetchJson(url);
      const jobs = PARSERS[type](json, company.name);
      totalFound += jobs.length;

      for (const job of jobs) {
        if (!titleFilter(job.title))      { rejectedByTitle++;      continue; }
        if (!experienceFilter(job.title)) { rejectedByExperience++; continue; }
        if (!locationFilter(job.location)){ rejectedByLocation++;   continue; }
        if (seenUrls.has(job.url)) {
          totalDupes++;
          continue;
        }
        const key = `${job.company.toLowerCase()}::${job.title.toLowerCase()}`;
        if (seenCompanyRoles.has(key)) {
          totalDupes++;
          continue;
        }
        // Mark as seen to avoid intra-scan dupes
        seenUrls.add(job.url);
        seenCompanyRoles.add(key);
        newOffers.push({ ...job, source: `${type}-api` });
        companyNew++;
      }
      completed++;
      const tag = companyNew > 0 ? `+${companyNew} new` : 'no new matches';
      console.log(`[${completed}/${targets.length}] ${company.name} — ${tag}`);
    } catch (err) {
      errors.push({ company: company.name, error: err.message });
      completed++;
      console.log(`[${completed}/${targets.length}] ${company.name} — ✗ ${err.message}`);
    }
  });

  await parallelFetch(tasks, CONCURRENCY);

  // 4b. Chinese job boards (Playwright — no public API to hit)
  // 4b. Chinese job boards (skipped entirely when the region excludes CN)
  const boardResults = scanCN
    ? await scanChineseBoards({
        config, titleFilter, locationFilter, experienceFilter,
        seenUrls, seenCompanyRoles, dryRun,
      })
    : { found: 0, matched: 0, newOffers: [], skipped: [], perBoard: {} };
  totalFound += boardResults.found;
  if (boardResults.newOffers.length) newOffers.push(...boardResults.newOffers);
  // 5. Write results
  if (!dryRun && newOffers.length > 0) {
    appendToPipeline(newOffers);
    appendToScanHistory(newOffers, date);
  }

  // 6. Print summary
  console.log(`\n${'━'.repeat(45)}`);
  console.log(`Portal Scan — ${date}`);
  console.log(`${'━'.repeat(45)}`);
  console.log(`Companies scanned:     ${targets.length}`);
  console.log(`Total jobs found:      ${totalFound}`);
  console.log(`Rejected by title:     ${rejectedByTitle}`);
  console.log(`Rejected by experience:${rejectedByExperience}`);
  console.log(`Rejected by location:  ${rejectedByLocation}`);
  console.log(`Duplicates:            ${totalDupes} skipped`);
  console.log(`New offers added:      ${newOffers.length}`);

  if (boardResults.found > 0) {
    const parts = Object.entries(boardResults.perBoard || {})
      .map(([id, s]) => `${id} ${s.found}→${s.matched}`).join(', ');
    console.log(`Chinese boards:        ${boardResults.found} scraped → ${boardResults.matched} passed filters`);
    if (parts) console.log(`  per board:           ${parts}`);
  }

  if (totalFound > 0 && newOffers.length === 0) {
    console.log('\nHint: every job was rejected. Common fixes:');
    if (rejectedByTitle === totalFound)      console.log('  • Title filter is too narrow. Add broader keywords (e.g. "Software Engineer", "Backend") or remove avoid keywords.');
    else if (rejectedByExperience > 0)        console.log('  • Experience filter dropped jobs. Toggle more levels or clear it for no constraint.');
    else if (rejectedByLocation > 0)          console.log('  • Location filter dropped jobs. Add more cities or enable "Allow remote".');
  }

  if (errors.length > 0) {
    console.log(`\nErrors (${errors.length}):`);
    for (const e of errors) {
      console.log(`  ✗ ${e.company}: ${e.error}`);
    }
  }

  if (newOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of newOffers) {
      console.log(`  + ${o.company} | ${o.title} | ${o.location || 'N/A'}`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log(`\nResults saved to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}`);
    }
  }

  console.log(`\n→ Run /career-ops pipeline to evaluate new offers.`);
  console.log('→ Share results and get help: https://discord.gg/8pRpHETxa4');
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
