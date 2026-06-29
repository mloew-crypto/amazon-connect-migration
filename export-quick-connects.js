/**
 * Export Amazon Connect Quick Connects from one instance to JSON/CSV.
 *
 * This is intentionally read-only. It opens the source Quick Connects page,
 * collects the table rows, visits each Quick Connect details page, and writes
 * a portable file that can be used later for creation in another instance.
 */

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const url = valueFor("--url=") || "https://presidiohealthcare.my.connect.aws/transfer-dests/";
const username = valueFor("--username=") || "";
const keepOpen = args.includes("--keep-open");
const freshProfile = args.includes("--fresh-profile");
const outDir = path.resolve(valueFor("--out-dir=") || __dirname);
const profileDir = `${path.join(__dirname, ".playwright-connect-export-profile")}${freshProfile ? `-${Date.now()}` : ""}`;

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function normalizeType(type) {
  const value = clean(type).toLowerCase();
  if (/queue/.test(value)) return "Queue";
  if (/user|agent/.test(value)) return "User";
  if (/phone|number/.test(value)) return "Phone number";
  if (/flow/.test(value)) return "Flow";
  return clean(type);
}

function normalizeDescription(description) {
  const value = clean(description);
  return value === "-" ? "" : value;
}

function inferUserFromName(name) {
  return clean(name).replace(/^(admin|agent)\s*-\s*/i, "");
}

function escapeCsv(value) {
  const text = String(value ?? "");
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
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

async function waitForQuickConnectsPage(page) {
  console.log("Waiting for source Quick Connects page...");
  const started = Date.now();
  const timeoutMs = 15 * 60 * 1000;

  while (Date.now() - started < timeoutMs) {
    await fillUsernameIfPresent(page).catch(() => {});

    for (const frame of page.frames()) {
      const frameUrl = frame.url() || page.url();
      const isQuickConnectPath = /\/transfer-dests\/?/.test(new URL(frameUrl).pathname);
      const rows = await collectVisibleRows(frame).catch(() => []);
      const bodyText = await frame.locator("body").innerText({ timeout: 1000 }).catch(() => "");

      if (isQuickConnectPath && rows.length > 0 && !/no results were found/i.test(bodyText)) {
        console.log(`Found source Quick Connects table (${rows.length} row(s) visible).`);
        return frame;
      }
    }

    await page.waitForTimeout(2000);
  }

  throw new Error("Timed out waiting for source Quick Connects table.");
}

async function collectVisibleRows(page) {
  return page.evaluate(() => {
    function cleanText(text) {
      return String(text || "").replace(/\s+/g, " ").trim();
    }

    const rows = Array.from(document.querySelectorAll("table tbody tr"));
    const items = [];

    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("td"));
      if (!cells.length) continue;

      const nameCell = cells[0];
      const link =
        nameCell.querySelector("a[href]") ||
        nameCell.querySelector('[role="link"]') ||
        row.querySelector("a[href]");

      const name = cleanText((link && link.textContent) || nameCell.textContent);
      if (!name || /no results were found/i.test(name)) continue;

      items.push({
        name,
        href: (link && (link.href || link.getAttribute("href"))) || "",
        type: cleanText(cells[1] && cells[1].textContent),
        description: cleanText(cells[2] && cells[2].textContent),
      });
    }

    return items;
  });
}

async function clickNextPage(page) {
  const candidates = [
    page.getByRole("button", { name: /next/i }),
    page.locator('button[aria-label*="Next" i]'),
    page.locator('[role="button"][aria-label*="Next" i]'),
    page.locator('picasa-icon-button[icon*="arrow-right"]'),
  ];

  for (const locator of candidates) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
      const disabled = await item.evaluate((el) => {
        return (
          el.disabled ||
          el.getAttribute("aria-disabled") === "true" ||
          String(el.className).toLowerCase().includes("disabled")
        );
      });
      if (disabled) continue;
      await item.click({ timeout: 3000 });
      const ownerPage = typeof page.page === "function" ? page.page() : page;
      await ownerPage.waitForTimeout(2500);
      return true;
    }
  }

  return false;
}

async function collectAllRows(pageOrFrame) {
  const all = [];
  let pageNumber = 1;

  while (true) {
    const rows = await collectVisibleRows(pageOrFrame);
    console.log(`Page ${pageNumber}: ${rows.length} row(s).`);
    all.push(...rows);
    if (!(await clickNextPage(pageOrFrame))) break;
    pageNumber += 1;
  }

  const seen = new Set();
  return all.filter((item) => {
    const key = item.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function scrapeDetails(context, baseUrl, row) {
  if (!row.href) return {};

  const page = await context.newPage();
  try {
    await page.goto(new URL(row.href, baseUrl).toString(), {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);

    return page.evaluate(() => {
      function cleanText(text) {
        return String(text || "").replace(/\s+/g, " ").trim();
      }

      function visible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      }

      const fields = [];
      const controls = Array.from(
        document.querySelectorAll("input, textarea, select, [role='combobox'], [role='button'], button")
      ).filter(visible);

      for (const control of controls) {
        const labelParts = [
          control.getAttribute("aria-label"),
          control.getAttribute("placeholder"),
          control.getAttribute("name"),
          control.getAttribute("id"),
          control.closest("label") && control.closest("label").textContent,
        ];

        const selected =
          control.querySelector && control.querySelector("[aria-selected='true'], option:checked");

        fields.push({
          label: cleanText(labelParts.filter(Boolean).join(" ")),
          value: cleanText(control.value || (selected && selected.textContent) || control.textContent),
        });
      }

      return {
        title: cleanText(document.querySelector("h1,h2") && document.querySelector("h1,h2").textContent),
        bodyText: cleanText(document.body && document.body.innerText).slice(0, 5000),
        fields,
      };
    });
  } finally {
    await page.close().catch(() => {});
  }
}

function derivePortableRecord(row, details) {
  const type = normalizeType(row.type);
  const body = clean(details.bodyText || "");
  const fields = Array.isArray(details.fields) ? details.fields : [];

  function fieldValue(labelRegex, valueRegex) {
    for (const field of fields) {
      const label = clean(field.label);
      const value = clean(field.value);
      if (!value) continue;
      if (labelRegex && labelRegex.test(label)) return value;
      if (valueRegex && valueRegex.test(value)) return value;
    }
    return "";
  }

  let destination = "";
  let flow = "";

  if (type === "User") {
    destination =
      fieldValue(/user|agent/i) ||
      inferUserFromName(row.name);
    flow =
      fieldValue(/flow/i, /agent transfer|user transfer/i) ||
      "Default agent transfer";
  } else if (type === "Queue") {
    destination = fieldValue(/queue|destination/i);
    flow = fieldValue(/flow/i, /queue transfer/i) || "Default queue transfer";
  } else if (type === "Phone number") {
    destination = fieldValue(/phone|number/i, /\+?\d[\d\s().-]{6,}/);
  } else if (type === "Flow") {
    destination = fieldValue(/flow|destination/i);
  }

  return {
    name: row.name,
    description: normalizeDescription(row.description),
    type,
    destination: clean(destination),
    flow: clean(flow),
    sourceHref: row.href,
    raw: {
      table: row,
      details,
      bodyPreview: body.slice(0, 1000),
    },
  };
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(url, { waitUntil: "domcontentloaded" });
  const quickConnectsFrame = await waitForQuickConnectsPage(page);

  const rows = await collectAllRows(quickConnectsFrame);
  console.log(`Collected ${rows.length} Quick Connect(s). Reading details...`);

  const records = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    console.log(`[${i + 1}/${rows.length}] ${row.name}`);
    const details = await scrapeDetails(context, page.url(), row).catch((err) => {
      console.error(`  Detail scrape failed: ${err.message}`);
      return {};
    });
    records.push(derivePortableRecord(row, details));
  }

  const jsonPath = path.join(outDir, "quick-connects-source.json");
  const csvPath = path.join(outDir, "quick-connects-source.csv");

  fs.writeFileSync(jsonPath, JSON.stringify(records, null, 2));
  fs.writeFileSync(
    csvPath,
    [
      ["name", "description", "type", "destination", "flow", "sourceHref"].map(escapeCsv).join(","),
      ...records.map((record) =>
        [record.name, record.description, record.type, record.destination, record.flow, record.sourceHref]
          .map(escapeCsv)
          .join(",")
      ),
    ].join("\n")
  );

  console.log(`Wrote ${jsonPath}`);
  console.log(`Wrote ${csvPath}`);

  if (keepOpen) {
    console.log("Keeping Chromium open (--keep-open).");
    return;
  }

  await context.close();
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
