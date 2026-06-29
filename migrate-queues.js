/**
 * Compare Amazon Connect queues between two instances and create queues missing
 * from the target instance.
 */

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const oldUrl = valueFor("--old-url=") || "https://hopescholarship.my.connect.aws/queues";
const newUrl = valueFor("--new-url=") || "https://sft-hope.my.connect.aws/queues";
const username = valueFor("--username=") || process.env.CONNECT_USERNAME || "";
const oldUsername = valueFor("--old-username=") || "";
const newUsername = valueFor("--new-username=") || "";
const limit = Number(valueFor("--limit=") || 0);
const dryRun = args.includes("--dry-run");
const exportOnly = args.includes("--export-only");
const keepOpen = args.includes("--keep-open");
const freshProfiles = args.includes("--fresh-profile");
const profileSuffix = freshProfiles ? `-${Date.now()}` : "";

const oldProfileDir = path.join(__dirname, ".playwright-connect-old-queues-profile");
const newProfileDir = path.join(__dirname, ".playwright-connect-new-queues-profile");
const snapshotPath = path.join(__dirname, "queues-snapshot.json");
const missingPath = path.join(__dirname, "queues-missing.json");
const defaultHoursOfOperation = valueFor("--default-hours=") || "Office hours";

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function normalizeKey(value) {
  return clean(value).toLowerCase();
}

function queueKey(queue) {
  return normalizeKey(queue.name);
}

async function closeContexts(oldContext, newContext) {
  if (keepOpen) {
    console.log("Keeping Chromium windows open (--keep-open). Close them manually when finished.");
    return;
  }

  await oldContext.close();
  await newContext.close();
}

async function fillUsernameIfPresent(page, label) {
  const effectiveUsername =
    label === "OLD" ? oldUsername || username : label === "NEW" ? newUsername || username : username;
  if (!effectiveUsername) return;

  try {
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
        await input.fill(effectiveUsername, { timeout: 1000 });
        console.log(`${label}: filled username.`);
        return;
      }
    }
  } catch (err) {
    // Login pages differ; keep polling.
  }
}

async function findQueuesFrame(page) {
  for (const frame of page.frames()) {
    try {
      const rows = await frame
        .locator("table tbody tr, [role='row'], .picasa-table-row, [class*='picasa'][class*='row'], [class*='table'][class*='row']")
        .count();
      const bodyText = await frame.locator("body").innerText({ timeout: 500 }).catch(() => "");
      if ((rows > 0 || /add queue|create queue|hours of operation/i.test(bodyText)) && /queue/i.test(bodyText)) {
        return frame;
      }
    } catch (err) {
      // Try next frame.
    }
  }

  return page.mainFrame();
}

async function waitForQueuesTable(page, label, expectedUrl) {
  console.log(`${label}: waiting for Queues table...`);
  const started = Date.now();
  const timeoutMs = 15 * 60 * 1000;
  const expectedHost = new URL(expectedUrl).host;

  while (Date.now() - started < timeoutMs) {
    try {
      await fillUsernameIfPresent(page, label);

      const currentUrl = new URL(page.url());
      const frame = await findQueuesFrame(page);
      const rows = await collectTableQueues(frame).catch(() => []);
      const bodyText = await frame.locator("body").innerText({ timeout: 1000 }).catch(() => "");
      const looksLikeQueues =
        currentUrl.host === expectedHost &&
        /\/queues\/?/.test(currentUrl.pathname) &&
        (/queues?/i.test(bodyText) || /add queue|create queue/i.test(bodyText) || rows.length > 0);

      if (looksLikeQueues && rows.length > 0) {
        console.log(`${label}: found ${rows.length} visible queue row(s).`);
        return;
      }
    } catch (err) {
      // Continue while login/navigation finishes.
    }

    await page.waitForTimeout(2000);
  }

  throw new Error(`${label}: timed out waiting for Queues table.`);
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

      const mapped = {};
      mapped.name = values[0] || "";
      mapped.status = values[1] || "";
      mapped.description = values[2] || "";
      values.forEach((value, index) => { mapped[`column${index}`] = value; });

      const link = row.querySelector("a[href]");
      const name = mapped.name;
      if (!name) continue;

      queues.push({
        name,
        description: mapped.description || "",
        hoursOfOperation: "",
        href: link ? link.href || link.getAttribute("href") || "" : "",
        raw: { values, mapped },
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

async function collectAllQueues(page, label) {
  const all = [];
  let pageNumber = 1;

  while (true) {
    const frame = await findQueuesFrame(page);
    console.log(`${label}: collecting Queues page ${pageNumber}...`);
    await frame.waitForSelector(
      "table tbody tr, .picasa-table-row, [role='row'], [class*='picasa'][class*='row'], [class*='table'][class*='row']",
      { timeout: 120000 }
    );
    const queues = await collectTableQueues(frame);
    console.log(`${label} Queues page ${pageNumber}: found ${queues.length} row(s).`);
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

async function readQueueDetails(context, baseUrl, queue) {
  if (!queue.href) return queue;

  const page = await context.newPage();
  try {
    await page.goto(new URL(queue.href, baseUrl).toString(), { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1000);

    const details = await page.evaluate(() => {
      function cleanText(text) {
        return String(text || "").replace(/\s+/g, " ").trim();
      }

      function elementValue(el) {
        if (!el) return "";
        if ("value" in el && el.value) return cleanText(el.value);
        const selected = el.querySelector && el.querySelector("[aria-selected='true'], option:checked");
        if (selected) return cleanText(selected.textContent);
        const text = cleanText(el.textContent);
        return text.length < 160 ? text : "";
      }

      function valueAfterLabel(labelRegexes) {
        const labels = Array.from(document.querySelectorAll("label, [aria-label], span, div, dt, th"));
        for (const label of labels) {
          const labelText = cleanText(label.getAttribute("aria-label") || label.textContent);
          if (!labelText || !labelRegexes.some((regex) => regex.test(labelText))) continue;
          const forId = label.getAttribute("for");
          if (forId) {
            const value = elementValue(document.getElementById(forId));
            if (value && value !== labelText) return value;
          }
          let current = label.parentElement;
          for (let depth = 0; current && depth < 5; depth += 1) {
            const controls = Array.from(current.querySelectorAll("input, textarea, select, [role='combobox'], [role='button']"));
            const control = controls.find((candidate) => {
              const value = elementValue(candidate);
              return value && value !== labelText && !value.startsWith(labelText);
            });
            const value = elementValue(control);
            if (value && value !== labelText && !value.startsWith(labelText)) return value;
            current = current.parentElement;
          }
        }
        return "";
      }

      return {
        name: valueAfterLabel([/^name$/i, /queue name/i]),
        description: valueAfterLabel([/description/i]),
        hoursOfOperation: valueAfterLabel([/hours of operation/i, /^hours$/i]),
        outboundCallerIdName: valueAfterLabel([/caller id name/i, /outbound caller.*name/i]),
        outboundCallerIdNumber: valueAfterLabel([/caller id number/i, /outbound caller.*number/i]),
        outboundWhisperFlow: valueAfterLabel([/outbound whisper/i, /whisper flow/i]),
      };
    });

    return {
      ...queue,
      name: clean(details.name) || queue.name,
      description: clean(details.description) && clean(details.description) !== queue.name ? clean(details.description) : queue.description,
      hoursOfOperation: clean(details.hoursOfOperation) && clean(details.hoursOfOperation) !== queue.name ? clean(details.hoursOfOperation) : queue.hoursOfOperation || defaultHoursOfOperation,
      outboundCallerIdName: clean(details.outboundCallerIdName) !== queue.name ? clean(details.outboundCallerIdName) : "",
      outboundCallerIdNumber: clean(details.outboundCallerIdNumber) !== queue.name ? clean(details.outboundCallerIdNumber) : "",
      outboundWhisperFlow: clean(details.outboundWhisperFlow) !== queue.name ? clean(details.outboundWhisperFlow) : "",
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function clickFirstVisible(locators, timeoutMs = 3000) {
  for (const locator of locators) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
      await item.click({ timeout: timeoutMs });
      return true;
    }
  }
  return false;
}

async function fillField(page, labelRegexes, value, label) {
  if (!value) return true;
  for (const labelRegex of labelRegexes) {
    const candidates = [
      page.getByLabel(labelRegex),
      page.getByPlaceholder(labelRegex),
      page.locator(`input[name*="${label}" i]`),
      page.locator(`textarea[name*="${label}" i]`),
      page.locator(`input[id*="${label}" i]`),
      page.locator(`textarea[id*="${label}" i]`),
    ];
    for (const locator of candidates) {
      const count = await locator.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const field = locator.nth(i);
        if (!(await field.isVisible({ timeout: 250 }).catch(() => false))) continue;
        await field.fill(value, { timeout: 3000 });
        return true;
      }
    }
  }
  return false;
}

async function chooseValue(page, labelRegexes, value, label) {
  if (!value || value === "-") return true;
  console.log(`  Selecting ${label}: ${value}`);

  for (const labelRegex of labelRegexes) {
    const controls = [
      page.getByLabel(labelRegex),
      page.getByPlaceholder(labelRegex),
      page.getByRole("combobox", { name: labelRegex }),
      page.getByRole("button", { name: labelRegex }),
    ];
    for (const control of controls) {
      const count = await control.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const item = control.nth(i);
        if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
        const tagName = await item.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
        if (tagName === "a") continue;
        if (tagName === "select") {
          await item.selectOption({ label: value });
          return true;
        }
        await item.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(500);
        const search = tagName === "input" ? item : page.getByRole("textbox").last();
        if (await search.isVisible({ timeout: 500 }).catch(() => false)) {
          await search.fill(value, { timeout: 3000 }).catch(() => {});
        }
        await page.waitForTimeout(700);

        const exact = page.getByRole("option", { name: new RegExp(`^\\s*${escapeRegex(value)}\\s*$`, "i") });
        if (await exact.first().isVisible({ timeout: 2000 }).catch(() => false)) {
          await exact.first().click({ timeout: 3000 });
          return true;
        }
        const textOption = page.locator(`text=${value}`).first();
        if (await textOption.isVisible({ timeout: 2000 }).catch(() => false)) {
          await textOption.click({ timeout: 3000 });
          return true;
        }
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
  }

  return false;
}

async function chooseFirstValue(page, labelRegexes, label) {
  console.log(`  Selecting first available ${label}`);

  for (const labelRegex of labelRegexes) {
    const controls = [
      page.getByLabel(labelRegex),
      page.getByPlaceholder(labelRegex),
      page.getByRole("combobox", { name: labelRegex }),
      page.getByRole("button", { name: labelRegex }),
    ];

    for (const control of controls) {
      const count = await control.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const item = control.nth(i);
        if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;

        const tagName = await item.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
        if (tagName === "a") continue;
        if (tagName === "select") {
          const selected = await item
            .evaluate((el) => {
              const option = Array.from(el.options).find((candidate) => candidate.value && candidate.textContent.trim());
              return option ? option.value : "";
            })
            .catch(() => "");
          if (selected) {
            await item.selectOption(selected);
            return true;
          }
        }

        await item.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(700);

        const option = page.getByRole("option").filter({ hasNotText: /^$/ }).first();
        if (await option.isVisible({ timeout: 2000 }).catch(() => false)) {
          await option.click({ timeout: 3000 });
          return true;
        }

        const picasaOption = page.locator(".picasa-select-option").filter({ hasNotText: /^$/ }).first();
        if (await picasaOption.isVisible({ timeout: 2000 }).catch(() => false)) {
          await picasaOption.click({ timeout: 3000 });
          return true;
        }

        await page.keyboard.press("ArrowDown").catch(() => {});
        await page.keyboard.press("Enter").catch(() => {});
        await page.waitForTimeout(500);
        return true;
      }
    }
  }

  return false;
}

async function clickAddQueueByDom(root) {
  return root.evaluate(() => {
    function cleanText(text) {
      return String(text || "").replace(/\s+/g, " ").trim();
    }

    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    }

    const candidates = Array.from(document.querySelectorAll("picasa-button, button, a, [role='button'], [data-test-id]"));
    const target = candidates.find((el) => {
      if (!visible(el)) return false;
      const text = cleanText(el.textContent);
      const testId = cleanText(el.getAttribute("data-test-id"));
      return /^add queue$/i.test(text) || /add.*queue|queue.*add/i.test(testId);
    });

    if (!target) return false;
    const shadowButton = target.shadowRoot && target.shadowRoot.querySelector("button");
    (shadowButton || target).click();
    return true;
  }).catch(() => false);
}

async function openCreateQueue(page) {
  if (!/\/queues\/?/.test(new URL(page.url()).pathname)) {
    await page.goto(newUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  const started = Date.now();
  let opened = false;
  while (!opened && Date.now() - started < 30000) {
    const frame = await findQueuesFrame(page);
    const roots = [frame, page];
    const locators = roots.flatMap((root) => [
      root.locator("picasa-button").filter({ hasText: /^add queue$/i }),
      root.getByRole("button", { name: /^add queue$/i }),
      root.getByText(/^add queue$/i),
      root.locator('[data-test-id*="queue"][data-test-id*="add" i]'),
      root.locator('[data-test-id*="add" i][data-test-id*="queue" i]'),
      root.locator("picasa-button").filter({ hasText: /add.*queue|create.*queue|add new queue/i }),
      root.getByRole("button", { name: /add.*queue|create.*queue|add new queue/i }),
      root.getByRole("link", { name: /add.*queue|create.*queue|add new queue/i }),
    ]);
    opened = await clickFirstVisible(locators, 3000);
    if (!opened) {
      for (const root of roots) {
        opened = await clickAddQueueByDom(root);
        if (opened) break;
      }
    }
    if (!opened) await page.waitForTimeout(1000);
  }
  if (!opened) throw new Error("Could not find Add/Create queue button.");
  await page.waitForTimeout(1000);
}

async function createQueue(page, queue) {
  await openCreateQueue(page);
  console.log(`  Filling queue: ${queue.name}`);

  if (!(await fillField(page, [/^name$/i, /queue name/i], queue.name, "name"))) {
    throw new Error(`Could not fill queue name: ${queue.name}`);
  }
  await fillField(page, [/description/i], queue.description, "description");
  if (!(await chooseFirstValue(page, [/hours of operation/i, /^hours$/i], "hours of operation"))) {
    throw new Error(`Could not select first hours of operation option`);
  }
  await fillField(page, [/caller id name/i, /outbound caller.*name/i], queue.outboundCallerIdName, "caller");
  if (queue.outboundCallerIdNumber) {
    await chooseValue(page, [/caller id number/i, /outbound caller.*number/i], queue.outboundCallerIdNumber, "caller ID number").catch(() => {});
  } else {
    await chooseFirstValue(page, [/caller id number/i, /outbound caller.*number/i], "caller ID number").catch(() => {});
  }
  if (queue.outboundWhisperFlow) {
    await chooseValue(page, [/outbound whisper/i, /whisper flow/i], queue.outboundWhisperFlow, "outbound whisper flow").catch(() => {});
  } else {
    await chooseFirstValue(page, [/outbound whisper/i, /whisper flow/i], "outbound whisper flow").catch(() => {});
  }

  const saved = await clickFirstVisible([
    page.getByRole("button", { name: /^save$/i }),
    page.getByRole("button", { name: /^create$/i }),
    page.getByRole("button", { name: /create queue/i }),
    page.locator('button:has-text("Save")'),
    page.locator('button:has-text("Create")'),
  ], 5000);
  if (!saved) throw new Error("Could not find Save/Create queue button.");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main() {
  const oldContext = await chromium.launchPersistentContext(`${oldProfileDir}${profileSuffix}`, {
    headless: false,
    acceptDownloads: true,
  });
  const newContext = await chromium.launchPersistentContext(`${newProfileDir}${profileSuffix}`, {
    headless: false,
    acceptDownloads: true,
  });
  const oldPage = oldContext.pages()[0] || (await oldContext.newPage());
  const newPage = newContext.pages()[0] || (await newContext.newPage());

  await oldPage.goto(oldUrl, { waitUntil: "domcontentloaded" });
  await newPage.goto(newUrl, { waitUntil: "domcontentloaded" });
  console.log("Two Chromium windows are open:");
  console.log(`  OLD queues: ${oldUrl}`);
  console.log(`  NEW queues: ${newUrl}`);
  console.log("No Enter key needed. The script continues after both Queues tables load.");

  await Promise.all([
    waitForQueuesTable(oldPage, "OLD", oldUrl),
    waitForQueuesTable(newPage, "NEW", newUrl),
  ]);

  const [oldQueues, newQueues] = await Promise.all([
    collectAllQueues(oldPage, "OLD"),
    collectAllQueues(newPage, "NEW"),
  ]);
  const newKeys = new Set(newQueues.map(queueKey).filter(Boolean));
  let missingQueues = oldQueues.filter((queue) => {
    const key = queueKey(queue);
    return key && !newKeys.has(key);
  });
  if (limit) missingQueues = missingQueues.slice(0, limit);

  console.log(`Old queues: ${oldQueues.length}. New queues: ${newQueues.length}. Missing in new: ${missingQueues.length}.`);
  console.log("Reading detail pages for missing queues...");
  const detailedMissing = [];
  for (let i = 0; i < missingQueues.length; i += 1) {
    const queue = missingQueues[i];
    console.log(`[${i + 1}/${missingQueues.length}] Reading ${queue.name}`);
    detailedMissing.push(await readQueueDetails(oldContext, oldUrl, queue));
  }

  fs.writeFileSync(snapshotPath, JSON.stringify({ oldQueues, newQueues }, null, 2));
  fs.writeFileSync(missingPath, JSON.stringify(detailedMissing, null, 2));
  console.log(`Wrote snapshot: ${snapshotPath}`);
  console.log(`Wrote missing queues: ${missingPath}`);

  if (exportOnly || dryRun) {
    console.log(exportOnly ? "Export-only mode; not creating queues." : "Dry run; not creating queues.");
    await closeContexts(oldContext, newContext);
    return;
  }

  let created = 0;
  for (let i = 0; i < detailedMissing.length; i += 1) {
    const queue = detailedMissing[i];
    console.log(`[${i + 1}/${detailedMissing.length}] Creating ${queue.name}`);
    try {
      await newPage.goto(newUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await createQueue(newPage, queue);
      created += 1;
      console.log("  Created.");
    } catch (err) {
      console.error(`  FAILED: ${err.message}`);
      await newPage.keyboard.press("Escape").catch(() => {});
    }
  }

  console.log(`Done. Created ${created}/${detailedMissing.length} missing queue(s).`);
  await closeContexts(oldContext, newContext);
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
