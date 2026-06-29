const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { chromium } = require("playwright");

const outDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(process.env.USERPROFILE || ".", "Downloads", "connect-prompts");
const profileDir = path.join(__dirname, ".playwright-connect-profile");

function waitForEnter(message) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

function sanitize(name) {
  return String(name || "prompt")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
}

function ensureExt(name) {
  return /\.(wav|mp3|ogg|m4a)$/i.test(name) ? name : `${name}.wav`;
}

function uniquePath(dir, filename) {
  const parsed = path.parse(filename);
  let candidate = path.join(dir, filename);
  let index = 2;

  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${index})${parsed.ext}`);
    index += 1;
  }

  return candidate;
}

async function findPromptsFrame(page) {
  for (const frame of page.frames()) {
    try {
      const count = await frame.locator('picasa-icon-button[data-test-id="download"]').count();
      if (count > 0) return frame;
    } catch (e) {}
  }
  return page.mainFrame();
}

async function collectItems(frame) {
  return frame.evaluate(() => {
    function readCell(cell) {
      if (!cell) return "";
      const texts = [];
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const t = node.textContent.trim();
        if (t && !/view recent history/i.test(t)) texts.push(t);
      }
      return texts[0] || cell.textContent.replace(/\s+/g, " ").trim();
    }

    const rows = document.querySelectorAll("table tbody tr, [role='row']");
    const items = [];
    for (const row of rows) {
      const button = row.querySelector('picasa-icon-button[data-test-id="download"]');
      if (!button) continue;
      const cells = row.querySelectorAll("td, [role='cell'], [role='gridcell']");
      let name = cells.length > 1 ? readCell(cells[1]) : "";
      if (!name) {
        for (const cell of cells) {
          if (cell.contains(button)) continue;
          const t = readCell(cell);
          if (t && t.length < 150) {
            name = t;
            break;
          }
        }
      }
      items.push({ name: name || `prompt-${items.length + 1}` });
    }
    return items;
  });
}

async function savePromptDownload(page, button, destination) {
  const downloadPromise = page.waitForEvent("download", { timeout: 10000 }).catch(() => null);
  const popupPromise = page.waitForEvent("popup", { timeout: 10000 }).catch(() => null);

  await button.click();

  const download = await downloadPromise;
  if (download) {
    await download.saveAs(destination);
    return;
  }

  const popup = await popupPromise;
  if (popup) {
    await popup.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
    const url = popup.url();
    await popup.close().catch(() => {});

    if (!/^https?:\/\//i.test(url)) {
      throw new Error(`Popup did not expose a downloadable URL: ${url}`);
    }

    const response = await page.context().request.get(url, { timeout: 30000 });
    if (!response.ok()) {
      throw new Error(`Download URL returned HTTP ${response.status()}`);
    }

    fs.writeFileSync(destination, await response.body());
    return;
  }

  throw new Error("No browser download or audio popup appeared.");
}

async function clickNextPage(frame) {
  const candidates = [
    frame.getByRole("button", { name: /next/i }),
    frame.locator('button[aria-label*="Next" i]'),
    frame.locator('[role="button"][aria-label*="Next" i]'),
    frame.locator('picasa-icon-button[icon*="arrow-right"]'),
  ];

  for (const locator of candidates) {
    try {
      const count = await locator.count();
      for (let i = 0; i < count; i += 1) {
        const item = locator.nth(i);
        if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;

        const disabled = await item.evaluate((el) => {
          return (
            el.disabled ||
            el.getAttribute("aria-disabled") === "true" ||
            el.className.toString().toLowerCase().includes("disabled")
          );
        });

        if (disabled) continue;

        await item.click({ timeout: 3000 });
        await frame.page().waitForTimeout(2500);
        return true;
      }
    } catch (err) {
      // Try the next locator.
    }
  }

  return false;
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  console.log("Output folder:", outDir);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());

  console.log("Log in to Amazon Connect and open the Prompts page in the browser window.");
  await waitForEnter("When the prompts table is visible, press Enter here...\n");

  const seen = new Set();
  let saved = 0;
  let pageNumber = 1;

  while (true) {
    const frame = await findPromptsFrame(page);
    await frame.waitForSelector('picasa-icon-button[data-test-id="download"]', { timeout: 120000 });

    const items = await collectItems(frame);
    if (!items.length) {
      throw new Error("No prompts found in table.");
    }

    console.log(`Page ${pageNumber}: found ${items.length} prompt(s).`);
    const buttons = frame.locator('picasa-icon-button[data-test-id="download"]');

    for (let i = 0; i < items.length; i++) {
      const filename = ensureExt(sanitize(items[i].name));
      if (seen.has(filename.toLowerCase())) continue;
      seen.add(filename.toLowerCase());

      const dest = uniquePath(outDir, filename);
      console.log(`[${saved + 1}] ${filename}`);

      try {
        await savePromptDownload(page, buttons.nth(i).locator("button"), dest);
        saved++;
        console.log(`  -> ${dest}`);
      } catch (err) {
        console.error("  Failed:", err.message);
      }

      await page.waitForTimeout(1000);
    }

    if (!(await clickNextPage(frame))) break;
    pageNumber += 1;
  }

  console.log(`Done. Saved ${saved} prompt file(s) to ${outDir}`);
  await waitForEnter("Press Enter to close the browser...\n");
  await context.close();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
