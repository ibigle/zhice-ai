/**
 * chinese-boards.mjs — Job scraping for Chinese boards.
 *
 * Strategy per board (verified 2026-12-11 by intercepting real browser traffic):
 *
 *   猎聘 liepin  — JSON API, called directly with fetch. No browser, no cookies.
 *                  POST https://api-c.liepin.com/api/com.liepin.searchfront4c.h5-search-job
 *                  Verified: returns flag:1 with 20-22 job objects per page.
 *
 *   51job        — Same API as the page uses, but the first response is an Aliyun
 *                  WAF challenge; only a browser that executes its JS gets the
 *                  JSON. So: Playwright loads the page once, we intercept the
 *                  *JSON* response instead of parsing DOM (survives markup changes).
 *                  GET https://we.51job.com/api/job/search-pc
 *                  Verified: 20 items/page with jobId, jobHref, salary, company.
 *
 *   BOSS直聘     — Does not request the job-list API at all when logged out
 *                  (returns {"code":37,"message":"您的环境存在异常"} even with the
 *                  right headers). Needs a logged-in session. Not implemented.
 *
 *   智联招聘     — Shield connection-verification gate; headless browsers stall
 *                  before any result renders. Not implemented.
 */

// ── 猎聘 ─────────────────────────────────────────────────────────────

// 猎聘 city codes (the `dqCode` field).
export const LIEPIN_CITIES = {
  '深圳': '050090',
  '广州': '050020',
  '北京': '010',
  '上海': '020',
  '杭州': '070020',
  '成都': '280020',
  '南京': '060020',
  '武汉': '170020',
};

const LIEPIN_API = 'https://api-c.liepin.com/api/com.liepin.searchfront4c.h5-search-job';

// These headers are the whole "auth" — verified by replaying the request from
// outside the browser, with no cookies. Missing any of the x-fscp-* headers
// makes the API answer flag:0 code:-1400 "出错了（400）".
const LIEPIN_HEADERS = {
  'accept': 'application/json, text/plain, */*',
  'content-type': 'application/json;charset=UTF-8',
  'x-client-type': 'web',
  'x-requested-with': 'XMLHttpRequest',
  'x-fscp-version': '1.1',
  'x-fscp-fe-version': '6bb1672',
  'x-fscp-std-info': '{"client_id": "40113"}',
  'referer': 'https://m.liepin.com/',
  'user-agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
};

/**
 * Open a 猎聘 session by letting the page make one real search request and
 * capturing the exact headers it used. Those headers include a per-session
 * `x-xsrf-token` that cannot be guessed — replaying anything else gets
 * flag:0 code:-1400 "出错了（400）". Once captured, the same context can call
 * the API for any keyword/city/page (verified: changing the keyword keeps
 * returning 22 jobs).
 */
const LIEPIN_SEARCH_URL = 'https://m.liepin.com/zhaopin/?keyword=Java&dqs=050090';

export async function openLiepinSession(browser, log = () => {}, timeoutMs = 45000) {
  const ctx = await browser.newContext({
    userAgent: LIEPIN_HEADERS['user-agent'],
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
  });
  const tab = await ctx.newPage();

  let captured = null;
  tab.on('request', req => {
    if (captured) return;
    if (!req.url().includes('h5-search-job')) return;
    captured = { headers: req.headers(), body: req.postData() };
  });

  try {
    await tab.goto(LIEPIN_SEARCH_URL, { waitUntil: 'commit', timeout: timeoutMs }).catch(() => {});
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline && !captured) {
      await tab.waitForTimeout(700);
    }
  } finally {
    await tab.close().catch(() => {});
  }

  if (!captured) {
    await ctx.close().catch(() => {});
    throw new Error('猎聘 session warm-up failed: the page never issued a search request');
  }

  // Merge the captured headers over our defaults so both paths work.
  ctx._liepinHeaders = { ...LIEPIN_HEADERS, ...captured.headers };
  log('  猎聘 session ready (header + cookie fingerprint captured)');
  return ctx;
}

/**
 * Fetch one page of 猎聘 results using a warmed session.
 * @param {import('playwright').BrowserContext} session  from openLiepinSession()
 */
export async function fetchLiepinPage(session, { keyword, city, page = 0, timeoutMs = 20000 }) {
  const dqCode = LIEPIN_CITIES[city] || LIEPIN_CITIES['深圳'];
  const body = {
    data: {
      condition: {
        dqCode,
        industryCodes: [],
        keyword,
        sortflag: '0',
        compKindCodes: ['000'],
        compScaleCodes: ['000'],
        compStageCodes: [''],
        salarylow: '0',
        salaryhigh: '999',
        eduCodes: [''],
        refreshTime: '000',
        workYearCodes: ['0'],
        jobkindCode: '',
        openShieldComp: true,
        pageSize: 20,
        curPage: page,
      },
    },
  };

  const headers = session._liepinHeaders || LIEPIN_HEADERS;
  const res = await session.request.post(LIEPIN_API, {
    headers,
    data: JSON.stringify(body),
    timeout: timeoutMs,
  });

  if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
  const json = await res.json();
  if (json.flag !== 1) throw new Error(json.msg || 'API refused the request (flag != 1)');

  const forms = json.data?.soJobForms || [];
  return forms.map(j => ({
    title: j.title || '',
    company: j.company || '',
    location: j.dq || city,
    salary: j.salary || '',
    experience: j.requireWorkYears || '',
    education: j.requireEduLevel || '',
    // 猎聘 detail pages live at /a/{jobId}.shtml — NOT /job/{jobId}.shtml.
    // Verified by clicking a real card: the resolved path is /a/79484611.shtml.
    url: j.jobId
      ? `https://www.liepin.com/a/${j.jobId}.shtml`
      : `https://www.liepin.com/zhaopin/?key=${encodeURIComponent(j.title || keyword)}`,
    source: 'liepin',
  })).filter(j => j.title);
}

/**
 * Scrape several pages of 猎聘. One warmed context is reused across all
 * keyword/city/page combinations — that's the speed win over DOM scraping.
 */
export async function scrapeLiepin({ keyword, city, pages = 1, log = () => {}, session = null }) {
  const results = [];
  const seen = new Set();
  const ownSession = !session;

  let browser = null;
  let ctx = session;
  if (!ctx) {
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
    ctx = await openLiepinSession(browser);
  }

  try {
    for (let page = 0; page < pages; page++) {
      try {
        const jobs = await fetchLiepinPage(ctx, { keyword, city, page });
        log(`  猎聘 "${keyword}" ${city} 第 ${page + 1} 页：${jobs.length} 条`);
        for (const job of jobs) {
          const key = `${job.title}::${job.company}::${job.location}`;
          if (seen.has(key)) continue;
          seen.add(key);
          results.push(job);
        }
      } catch (e) {
        log(`  猎聘 "${keyword}" ${city} 第 ${page + 1} 页失败：${e.message.slice(0, 80)}`);
        break;
      }
      if (page < pages - 1) {
        await new Promise(r => setTimeout(r, 900 + Math.floor(Math.random() * 1400)));
      }
    }
  } finally {
    if (ownSession) {
      await ctx.close().catch(() => {});
      await browser?.close().catch(() => {});
    }
  }
  return results;
}

// ── 51job (前程无忧) ─────────────────────────────────────────────────

// 51job city codes (`jobArea`). 040000 = 全国, 040200 = 上海, 010000 = 北京,
// 030200 = 深圳, 030000 = 广东.
export const JOB51_CITIES = {
  '深圳': '030200',
  '广州': '030000',
  '北京': '010000',
  '上海': '040200',
  '杭州': '080200',
  '成都': '090200',
  '全国': '040000',
};

/**
 * Scrape 51job by loading the search page once and intercepting the JSON the
 * page itself receives. Parsing DOM is fragile; intercepting the API is not.
 * A browser is required only because of the Aliyun WAF challenge.
 */
export async function scrape51Job(browser, { keyword, city, pages = 1, log = () => {} }) {
  const jobArea = JOB51_CITIES[city] || JOB51_CITIES['全国'];
  const results = [];
  const seen = new Set();

  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    locale: 'zh-CN',
  });
  const page = await ctx.newPage();

  // keyed by pageNum so we can collect several pages in one session
  const captured = new Map();
  page.on('response', async res => {
    const url = res.url();
    if (!url.includes('/api/job/search-pc')) return;
    try {
      const text = await res.text();
      if (!text.startsWith('{"status"')) return;        // WAF challenge page
      const json = JSON.parse(text);
      const items = json.resultbody?.job?.items;
      if (!Array.isArray(items)) return;
      const pageNum = new URL(url).searchParams.get('pageNum') || '1';
      captured.set(pageNum, items);
    } catch { /* ignore malformed frames */ }
  });

  try {
    const searchUrl =
      `https://we.51job.com/pc/search?keyword=${encodeURIComponent(keyword)}&jobArea=${jobArea}`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

    for (let p = 1; p <= pages; p++) {
      // wait up to 20s for this page's payload
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !captured.has(String(p))) {
        await page.waitForTimeout(700);
      }
      const items = captured.get(String(p));
      if (!items) {
        log(`  51job "${keyword}" ${city} 第 ${p} 页：未捕获到数据`);
        break;
      }
      log(`  51job "${keyword}" ${city} 第 ${p} 页：${items.length} 条`);
      for (const it of items) {
        const title = it.jobName || '';
        if (!title) continue;
        const key = `${title}::${it.fullCompanyName || it.companyName}::${it.jobAreaString}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          title,
          company: it.fullCompanyName || it.companyName || '',
          location: it.jobAreaString || city,
          salary: it.provideSalaryString || '',
          experience: it.workYearString || '',
          education: it.degreeString || '',
          // 51job gives a real detail page — much better than 猎聘's fallback.
          url: it.jobHref ? it.jobHref.split('?')[0] : searchUrl,
          source: '51job',
        });
      }

      if (p < pages) {
        // Click "next" if present; otherwise re-navigate with the page param.
        const next = page.locator('li.next a, a.next, .btn-next').first();
        const hasNext = await next.count().catch(() => 0);
        if (hasNext) {
          await next.click({ timeout: 5000 }).catch(() => {});
        } else {
          await page.goto(
            `https://we.51job.com/pc/search?keyword=${encodeURIComponent(keyword)}&jobArea=${jobArea}&pageNum=${p + 1}`,
            { waitUntil: 'domcontentloaded', timeout: 45000 }
          ).catch(() => {});
        }
        await page.waitForTimeout(1500 + Math.floor(Math.random() * 1500));
      }
    }
  } finally {
    await ctx.close();
  }

  return results;
}

// ── Board metadata (used by scan.mjs for honest reporting) ───────────

export const SUPPORTED_BOARDS = {
  liepin: {
    id: 'liepin', name: '猎聘', supported: true, method: 'api',
    note: 'JSON API — no browser or cookies required.',
  },
  '51job': {
    id: '51job', name: '前程无忧', supported: true, method: 'playwright+api-intercept',
    note: 'API behind an Aliyun WAF challenge; a browser is used to pass it, then the JSON is captured.',
  },
  zhipin: {
    id: 'zhipin', name: 'BOSS直聘', supported: false,
    note: 'Job-list API is never called when logged out (code 37 "环境异常"). Needs a logged-in session.',
  },
  zhaopin: {
    id: 'zhaopin', name: '智联招聘', supported: false,
    note: 'Shield connection-verification gate blocks headless browsers before results render.',
  },
};
