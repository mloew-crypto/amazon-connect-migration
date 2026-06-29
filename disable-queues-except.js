/**
 * Disable Amazon Connect queues in one instance, except an allow-list.
 */

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const url = valueFor("--url=") || "https://sft-hope.my.connect.aws/queues";
const instanceId = valueFor("--instance-id=") || "0e45bb21-638e-4a99-8c2b-c126ed083148";
const username = valueFor("--username=") || process.env.CONNECT_USERNAME || "";
const keepNames = (valueFor("--keep=") || "englishqueue,spanishqueue")
  .split(",")
  .map((item) => normalizeKeepKey(item))
  .filter(Boolean);
const dryRun = args.includes("--dry-run");
const keepOpen = args.includes("--keep-open");
const freshProfile = args.includes("--fresh-profile");
const profileSuffix = freshProfile ? `-${Date.now()}` : "";

const profileDir = path.join(__dirname, ".playwright-connect-new-queues-profile");
const resultPath = path.join(__dirname, "queues-disable-result.json");

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function normalizeKeepKey(value) {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function queueKey(queue) {
  return normalizeKeepKey(queue.name);
}

async function fillUsernameIfPresent(page) {
  if (!username) return;

  const candidates = [
    page.getByLabel(/^username$/i),
    page.getByLabel(/username/i),
    page.getByPlaceholder(/^username$/i),
    page.locator('input[name="username" i]'),
    page.locator('input[id="username" i]'),
    page.locator('input[name*="username" i]'),
    page.locator('input[id*="username" i]'),
  ];

  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const input = locator.nth(i);
      if (!(await input.isVisible({ timeout: 250 }).catch(() => false))) continue;
      const current = await input.inputValue({ timeout: 500 }).catch(() => "");
      if (current) return;
      await input.fill(username, { timeout: 1000 });
      console.log("Filled username.");
      return;
    }
  }
}

async function findQueuesFrame(page) {
  for (const frame of page.frames()) {
    try {
      const rows = await frame
        .locator("table tbody tr, [role='row'], .picasa-table-row, [class*='picasa'][class*='row'], [class*='table'][class*='row']")
        .count();
      const bodyText = await frame.locator("body").innerText({ timeout: 500 }).catch(() => "");
      if ((rows > 0 || /add queue|edit queue|queue details/i.test(bodyText)) && /queue/i.test(bodyText)) {
        return frame;
      }
    } catch (err) {
      // Try next frame.
    }
  }

  return page.mainFrame();
}

async function collectTableQueues(frame) {
  return frame.evaluate(() => {
    function cleanText(text) {
      return String(text || "").replace(/\s+/g, " ").trim();
    }

    function normalizeHeader(text) {
      return cleanText(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    }

    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    }

    function cellsFor(row) {
      const selectors = [
        "td",
        ".picasa-table-cell",
        "[role='gridcell']",
        "[role='cell']",
        "[class*='picasa'][class*='cell']",
        "[class*='table'][class*='cell']",
      ];
      for (const selector of selectors) {
        const cells = Array.from(row.querySelectorAll(selector)).filter(visible);
        if (cells.length >= 1) return cells;
      }
      return Array.from(row.children).filter(visible);
    }

    const rows = Array.from(new Set([
      ...Array.from(document.querySelectorAll("table tbody tr")),
      ...Array.from(document.querySelectorAll("[role='row']")).filter((row) => !row.querySelector("[role='columnheader']")),
      ...Array.from(document.querySelectorAll(".picasa-table-row")),
      ...Array.from(document.querySelectorAll("[class*='picasa'][class*='row']")),
      ...Array.from(document.querySelectorAll("[class*='table'][class*='row']")),
    ])).filter(visible);

    const queues = [];
    for (const row of rows) {
      const cells = cellsFor(row);
      const values = cells.map((cell) => cleanText(cell.textContent));
      if (!values.some(Boolean)) continue;
      if (/no results were found/i.test(values.join(" "))) continue;
      if (normalizeHeader(values[0]) === "name" || normalizeHeader(values[1]) === "description") continue;

      const link = row.querySelector("a[href]");
      const name = values[0] || "";
      if (!name) continue;

      queues.push({
        name,
        status: values[1] || "",
        description: values[2] || "",
        href: link ? link.href || link.getAttribute("href") || "" : "",
        raw: values,
      });
    }

    return queues;
  });
}

async function clickNextPage(frame) {
  const candidates = [
    frame.getByRole("button", { name: /next/i }),
    frame.locator('button[aria-label*="Next" i]'),
    frame.locator('[role="button"][aria-label*="Next" i]'),
    frame.locator('picasa-icon-button[icon*="arrow-right"]'),
  ];

  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
      const disabled = await item
        .evaluate((el) => el.disabled || el.getAttribute("aria-disabled") === "true" || String(el.className || "").toLowerCase().includes("disabled"))
        .catch(() => false);
      if (disabled) continue;
      await item.click({ timeout: 3000 });
      await frame.page().waitForTimeout(2000);
      return true;
    }
  }

  return false;
}

async function collectAllQueues(page) {
  const all = [];
  let pageNumber = 1;

  while (true) {
    const frame = await findQueuesFrame(page);
    console.log(`Collecting Queues page ${pageNumber}...`);
    await frame.waitForSelector(
      "table tbody tr, .picasa-table-row, [role='row'], [class*='picasa'][class*='row'], [class*='table'][class*='row']",
      { timeout: 120000 }
    );
    const queues = await collectTableQueues(frame);
    console.log(`Queues page ${pageNumber}: found ${queues.length} row(s).`);
    all.push(...queues);

    if (!(await clickNextPage(frame))) break;
    pageNumber += 1;
  }

  const seen = new Set();
  return all.filter((queue) => {
    const key = queueKey(queue);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function waitForQueuesTable(page) {
  console.log("Waiting for Queues table...");
  const started = Date.now();
  const timeoutMs = 15 * 60 * 1000;
  const expectedHost = new URL(url).host;

  while (Date.now() - started < timeoutMs) {
    await fillUsernameIfPresent(page).catch(() => {});
    const currentUrl = new URL(page.url());
    const frame = await findQueuesFrame(page);
    const rows = await collectTableQueues(frame).catch(() => []);
    const bodyText = await frame.locator("body").innerText({ timeout: 1000 }).catch(() => "");
    const looksLikeQueues =
      currentUrl.host === expectedHost &&
      /\/queues\/?/.test(currentUrl.pathname) &&
      (/queues?/i.test(bodyText) || rows.length > 0);

    if (looksLikeQueues && rows.length > 0) {
      console.log(`Found ${rows.length} visible queue row(s).`);
      return;
    }

    await page.waitForTimeout(2000);
  }

  throw new Error("Timed out waiting for Queues table.");
}

async function clickFirstVisible(locators, timeoutMs = 3000) {
  for (const locator of locators) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
      const tagName = await item.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
      if (tagName === "a" && /docs\.aws\.amazon\.com/i.test(await item.getAttribute("href").catch(() => ""))) continue;
      await item.click({ timeout: timeoutMs }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function clickByDom(root, patterns) {
  const sources = patterns.map((pattern) => pattern.source);
  const flags = patterns.map((pattern) => pattern.flags);
  return root.evaluate(({ sources, flags }) => {
    function cleanText(text) {
      return String(text || "").replace(/\s+/g, " ").trim();
    }

    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    }

    const regexes = sources.map((source, index) => new RegExp(source, flags[index]));
    const candidates = Array.from(document.querySelectorAll("picasa-button, button, a, label, [role='button'], [role='radio'], [data-test-id]"));
    const target = candidates.find((el) => {
      if (!visible(el)) return false;
      const text = cleanText(el.textContent);
      const aria = cleanText(el.getAttribute("aria-label"));
      const testId = cleanText(el.getAttribute("data-test-id"));
      return regexes.some((regex) => regex.test(text) || regex.test(aria) || regex.test(testId));
    });

    if (!target) return false;
    const shadowButton = target.shadowRoot && target.shadowRoot.querySelector("button");
    (shadowButton || target).click();
    return true;
  }, { sources, flags }).catch(() => false);
}

async function disableQueue(page, queue) {
  if (!queue.href) throw new Error("Queue row did not include a details link.");
  const queueId = new URL(queue.href, url).searchParams.get("id");
  if (!queueId) throw new Error("Queue row did not include a queue id.");

  const result = await page.evaluate(async ({ instanceId, queueId }) => {
    const bootstrap = await fetch("/resource-configuration/bootstrap-v2?type=Queue", {
      credentials: "same-origin",
    }).then((response) => response.json()).catch(() => ({}));
    const token = bootstrap.CSRFToken || "";
    const headers = {
      "Content-Type": "application/json",
      "X-Access-Section": "UPDATE_QUEUE_STATUS",
    };
    for (const name of ["X-CSRF-Token", "X-Amz-CSRF-Token", "X-Amz-Csrf-Token", "x-amz-csrf-token", "X-Connect-CSRF-Token"]) {
      if (token) headers[name] = token;
    }

    const response = await fetch(`/api-proxy/connect/queues/${instanceId}/${queueId}/status`, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({ Status: "DISABLED" }),
    });
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      text: text.slice(0, 1000),
    };
  }, { instanceId, queueId });

  if (!result.ok) {
    throw new Error(`Status update failed (${result.status} ${result.statusText}): ${result.text}`);
  }
}

async function main() {
  const context = await chromium.launchPersistentContext(`${profileDir}${profileSuffix}`, {
    headless: false,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(url, { waitUntil: "domcontentloaded" });
  console.log(`Queue environment: ${url}`);
  console.log(`Instance ID: ${instanceId}`);
  console.log(`Keeping queues: ${keepNames.join(", ")}`);
  await waitForQueuesTable(page);

  const queues = await collectAllQueues(page);
  const targets = queues.filter((queue) => {
    if (keepNames.includes(queueKey(queue))) return false;
    return !/inactive|disabled/i.test(queue.status);
  });

  console.log(`Total queues: ${queues.length}. Will disable: ${targets.length}.`);
  targets.forEach((queue, index) => console.log(`[${index + 1}/${targets.length}] ${queue.name} (${queue.status || "unknown status"})`));

  const result = {
    url,
    keepNames,
    queues,
    targets,
    disabled: [],
    failed: [],
    dryRun,
  };

  if (!dryRun) {
    for (let i = 0; i < targets.length; i += 1) {
      const queue = targets[i];
      console.log(`[${i + 1}/${targets.length}] Disabling ${queue.name}`);
      try {
        await disableQueue(page, queue);
        result.disabled.push(queue);
        console.log("  Disabled.");
      } catch (err) {
        result.failed.push({ queue, error: err.message });
        console.error(`  FAILED: ${err.message}`);
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
  } else {
    console.log("Dry run; no queues disabled.");
  }

  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
  console.log(`Wrote result: ${resultPath}`);
  console.log(`Done. Disabled ${result.disabled.length}/${targets.length} queue(s).`);

  if (keepOpen) {
    console.log("Keeping Chromium window open (--keep-open). Close it manually when finished.");
    return;
  }
  await context.close();
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
