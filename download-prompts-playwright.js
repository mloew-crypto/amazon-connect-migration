/**
 * External UI automation: opens the Connect Prompts page and clicks each Download button.
 *
 * Usage:
 *   node download-prompts-playwright.js "https://....console.aws.amazon.com/connect/.../prompts"
 *
 * Log in manually when the browser opens, then the script clicks Download on every row.
 */

const { chromium } = require("playwright");

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith("http"));
const delayArg = args.find((a) => a.startsWith("--delay-ms="));
const delayMs = delayArg ? Number(delayArg.split("=")[1]) : 1500;
const headless = args.includes("--headless");

if (!url) {
  console.error("Usage: node download-prompts-playwright.js <prompts-page-url> [--delay-ms=1500]");
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findDownloadButtons(page) {
  return page.evaluate(() => {
    const table = document.querySelector("table");
    if (!table) return [];

    const headers = [...table.querySelectorAll("thead th, thead td")];
    let downloadCol = headers.findIndex((th) => /download/i.test(th.textContent.trim()));

    const rows = [...table.querySelectorAll("tbody tr")].filter((row) => row.querySelector("td"));
    const items = [];

    for (const row of rows) {
      const name =
        row.querySelector("td a")?.textContent?.trim() ||
        row.cells[1]?.textContent?.trim() ||
        "unknown";

      let button = null;
      if (downloadCol >= 0 && row.cells[downloadCol]) {
        button = row.cells[downloadCol].querySelector("button, a[href], [role='button']");
      }
      if (!button) {
        button = row.querySelector('button[aria-label*="Download" i]');
      }
      if (!button) {
        const buttons = row.querySelectorAll("button");
        button = buttons.length >= 2 ? buttons[buttons.length - 2] : null;
      }
      if (button) {
        items.push({ name, selector: `[data-connect-row="${items.length}"]` });
        button.setAttribute("data-connect-row", String(items.length));
      }
    }

    return items;
  });
}

async function main() {
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  console.log("Opening:", url);
  await page.goto(url, { waitUntil: "domcontentloaded" });

  console.log("Log in and open the Prompts table if needed, then press Enter here…");
  await new Promise((resolve) => process.stdin.once("data", resolve));

  await page.waitForSelector("table tbody tr", { timeout: 120000 });
  const items = await findDownloadButtons(page);

  if (items.length === 0) {
    console.error("No Download buttons found.");
    await browser.close();
    process.exit(1);
  }

  console.log(`Clicking Download on ${items.length} prompt(s)…`);
  for (let i = 0; i < items.length; i++) {
    const { name, selector } = items[i];
    console.log(`[${i + 1}/${items.length}] ${name}`);
    await page.click(selector);
    await sleep(delayMs);
  }

  console.log("Done. Files should be in your browser Downloads folder.");
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
