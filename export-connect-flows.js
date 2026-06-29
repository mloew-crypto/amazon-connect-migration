/**
 * Export Amazon Connect flows by driving the UI.
 *
 * Usage:
 *   node export-connect-flows.js "C:\Downloads\connect-flows"
 *   node export-connect-flows.js "C:\Downloads\connect-flows" --url="https://..."
 *
 * A Chromium window opens. Log in and navigate to Amazon Connect -> Flows,
 * then press Enter in the terminal. The script opens each flow and chooses
 * the Export option from the Save/Actions menu, saving downloads to OutputDir.
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const outputDirArg = args.find((arg) => !arg.startsWith("--"));
const urlArg = args.find((arg) => arg.startsWith("--url="));
const delayArg = args.find((arg) => arg.startsWith("--delay-ms="));
const limitArg = args.find((arg) => arg.startsWith("--limit="));

const outputDir = path.resolve(
  outputDirArg || path.join(process.env.USERPROFILE || ".", "Downloads", "connect-flows")
);
const startUrl = urlArg ? urlArg.slice("--url=".length) : "";
const delayMs = delayArg ? Number(delayArg.slice("--delay-ms=".length)) : 1500;
const limit = limitArg ? Number(limitArg.slice("--limit=".length)) : 0;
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

function sanitizeFilename(name) {
  return String(name || "flow")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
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

async function findFlowsFrame(page) {
  for (const frame of page.frames()) {
    try {
      const count = await frame.locator("table tbody tr").count();
      const links = await frame.locator("table tbody tr a").count();
      if (count > 0 && links > 0) return frame;
    } catch (err) {
      // Cross-origin or transient frames can fail while the app loads.
    }
  }

  return page.mainFrame();
}

async function collectVisibleFlows(frame) {
  return frame.evaluate(() => {
    function clean(text) {
      return String(text || "").replace(/\s+/g, " ").trim();
    }

    const rows = Array.from(document.querySelectorAll("table tbody tr"));
    const flows = [];

    for (const row of rows) {
      const cells = Array.from(row.querySelectorAll("td"));
      const firstCell = cells[0] || row;
      const link =
        firstCell.querySelector("a[href]") ||
        firstCell.querySelector('[role="link"]') ||
        row.querySelector("a[href]");

      if (!link) continue;

      const name = clean(link.textContent || firstCell.textContent);
      if (!name) continue;

      flows.push({
        name,
        href: link.href || link.getAttribute("href") || "",
        type: clean(cells[1] && cells[1].textContent),
      });
    }

    return flows;
  });
}

async function clickFirstVisible(locators, timeoutMs = 2000) {
  for (const locator of locators) {
    try {
      const count = await locator.count();
      for (let i = 0; i < count; i += 1) {
        const item = locator.nth(i);
        if (await item.isVisible({ timeout: 250 }).catch(() => false)) {
          await item.click({ timeout: timeoutMs });
          return true;
        }
      }
    } catch (err) {
      // Try the next locator.
    }
  }

  return false;
}

async function clickExportMenuItem(page) {
  return clickFirstVisible(
    [
      page.getByRole("menuitem", { name: /export/i }),
      page.getByRole("button", { name: /^export( flow)?$/i }),
      page.getByRole("link", { name: /export/i }),
      page.locator("text=/^\\s*Export( flow)?\\s*$/i"),
      page.locator("text=/Export flow/i"),
    ],
    3000
  );
}

async function clickJsonExportOption(page) {
  return clickFirstVisible(
    [
      page.getByRole("menuitem", { name: /^json$/i }),
      page.getByRole("menuitem", { name: /json/i }),
      page.getByRole("option", { name: /json/i }),
      page.getByRole("button", { name: /json/i }),
      page.getByRole("link", { name: /json/i }),
      page.locator("text=/^\\s*JSON\\s*$/i"),
      page.locator("text=/JSON/i"),
    ],
    5000
  );
}

async function chooseExportJson(page) {
  // In the Amazon Connect flow editor, the Save dropdown opens a single menu:
  // Save As, Import, Export (beta), JSON, PNG, PDF, Archive. "Export (beta)"
  // is a section label, while JSON is the actual clickable export option.
  if (await clickJsonExportOption(page)) return true;

  // Fallback for variants where Export is a real menu item first.
  if (!(await clickExportMenuItem(page))) return false;
  await page.waitForTimeout(500);
  if (await clickJsonExportOption(page)) return true;

  return false;
}

async function clickExportConfirmation(page) {
  await page.waitForTimeout(700);

  const dialogExportButtons = [
    page.getByRole("dialog").getByRole("button", { name: /^export$/i }),
    page.locator('[role="dialog"] button:has-text("Export")'),
    page.locator('[aria-modal="true"] button:has-text("Export")'),
  ];

  if (await clickFirstVisible(dialogExportButtons, 5000)) return true;

  // Fallback for modal implementations that do not expose dialog roles.
  return clickFirstVisible(
    [
      page.getByRole("button", { name: /^export$/i }),
      page.locator('button:has-text("Export")'),
    ],
    2000
  );
}

async function clickSaveDropdown(page) {
  const candidate = await page.evaluate(() => {
    function isVisible(el) {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return (
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0
      );
    }

    function labelFor(el) {
      return [
        el.textContent || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("title") || "",
      ]
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    }

    function isDropdownTrigger(el) {
      const label = labelFor(el);
      return (
        el.getAttribute("aria-haspopup") === "menu" ||
        el.getAttribute("aria-expanded") !== null ||
        /dropdown|menu|more|actions|caret|chevron/i.test(label) ||
        /[▾▼⌄]/.test(label)
      );
    }

    document
      .querySelectorAll("[data-connect-export-dropdown]")
      .forEach((el) => el.removeAttribute("data-connect-export-dropdown"));

    const buttons = Array.from(document.querySelectorAll("button, [role='button']"))
      .filter(isVisible);
    const saveButtons = buttons.filter((button) => /\bsave\b/i.test(labelFor(button)));

    for (const saveButton of saveButtons) {
      const containers = [];
      let current = saveButton.parentElement;

      while (current && containers.length < 6) {
        containers.push(current);
        current = current.parentElement;
      }

      for (const container of containers) {
        const relatedButtons = Array.from(container.querySelectorAll("button, [role='button']"))
          .filter((button) => button !== saveButton && isVisible(button));

        const saveRect = saveButton.getBoundingClientRect();
        const dropdown = relatedButtons.find((button) => {
          const rect = button.getBoundingClientRect();
          const closeToSave =
            Math.abs(rect.top - saveRect.top) < Math.max(rect.height, saveRect.height) + 8 &&
            rect.left >= saveRect.left - 4 &&
            rect.left <= saveRect.right + 80;

          return closeToSave && isDropdownTrigger(button);
        });

        if (dropdown) {
          dropdown.setAttribute("data-connect-export-dropdown", "true");
          return labelFor(dropdown) || "adjacent Save dropdown";
        }
      }
    }

    const fallback = buttons.find((button) => {
      const label = labelFor(button);
      return isDropdownTrigger(button) && /save|actions|more|menu/i.test(label);
    });

    if (fallback) {
      fallback.setAttribute("data-connect-export-dropdown", "true");
      return labelFor(fallback) || "fallback dropdown";
    }

    return "";
  });

  if (!candidate) return false;

  await page.locator('[data-connect-export-dropdown="true"]').first().click({ timeout: 3000 });
  await page.waitForTimeout(600);
  return true;
}

async function openExportMenu(page) {
  // Amazon Connect uses a split Save button in the flow editor. Clicking the
  // main Save button only saves the draft; the export option is behind the
  // small adjacent dropdown/caret. Prefer that side-button first.
  if (await clickSaveDropdown(page)) {
    if (await chooseExportJson(page)) return true;
    await page.keyboard.press("Escape").catch(() => {});
  }

  const menuOpeners = [
    page.getByRole("button", { name: /actions/i }),
    page.getByRole("button", { name: /more/i }),
    page.locator('[aria-label*="Actions" i]'),
    page.locator('[aria-label*="More" i]'),
  ];

  for (const opener of menuOpeners) {
    try {
      const count = await opener.count();
      for (let i = 0; i < count; i += 1) {
        const item = opener.nth(i);
        if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;

        await item.click({ timeout: 3000 });
        await page.waitForTimeout(600);

        if (await chooseExportJson(page)) return true;

        await page.keyboard.press("Escape").catch(() => {});
      }
    } catch (err) {
      // Try the next opener.
    }
  }

  return false;
}

async function exportFlow(context, flow, baseUrl) {
  const flowPage = await context.newPage();
  const url = flow.href ? new URL(flow.href, baseUrl).toString() : "";

  if (!url) throw new Error(`No link URL found for ${flow.name}`);

  await flowPage.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await flowPage.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await flowPage.waitForTimeout(2500);
  await flowPage.keyboard.press("Escape").catch(() => {});

  const downloadPromise = flowPage.waitForEvent("download", { timeout: 45000 });

  if (!(await chooseExportJson(flowPage))) {
    if (!(await openExportMenu(flowPage))) {
      throw new Error("Could not find Export -> JSON option. The Save/Actions menu selector may need tuning.");
    }
  }

  if (!(await clickExportConfirmation(flowPage))) {
    throw new Error("Could not find the Export button in the JSON export confirmation dialog.");
  }

  const download = await downloadPromise;
  const suggested = download.suggestedFilename();
  const ext = path.extname(suggested) || ".json";
  const filename = `${sanitizeFilename(flow.name)}${ext}`;
  const destination = uniquePath(outputDir, filename);

  await download.saveAs(destination);
  await flowPage.close();

  return destination;
}

async function clickNextPage(frame) {
  const candidates = [
    frame.getByRole("button", { name: /next/i }),
    frame.locator('button[aria-label*="Next" i]'),
    frame.locator('[role="button"][aria-label*="Next" i]'),
    frame.locator('picasa-icon-button[icon*="arrow-right"]'),
    frame.locator('button:has-text(">")'),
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
  fs.mkdirSync(outputDir, { recursive: true });

  console.log("Output folder:", outputDir);
  console.log("Browser profile:", profileDir);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());

  if (startUrl) {
    await page.goto(startUrl, { waitUntil: "domcontentloaded" });
  } else {
    await page.goto("about:blank");
  }

  console.log("Open Amazon Connect -> Flows in the browser window.");
  await waitForEnter("When the Flows table is visible, press Enter here to start exporting...\n");

  const seen = new Set();
  let exported = 0;
  let pageNumber = 1;

  while (true) {
    const frame = await findFlowsFrame(page);
    await frame.waitForSelector("table tbody tr", { timeout: 120000 });

    const flows = await collectVisibleFlows(frame);
    console.log(`Page ${pageNumber}: found ${flows.length} flow link(s).`);

    for (const flow of flows) {
      const key = flow.href || flow.name;
      if (seen.has(key)) continue;
      seen.add(key);

      if (limit && exported >= limit) {
        console.log(`Limit ${limit} reached.`);
        await context.close();
        return;
      }

      console.log(`[${exported + 1}] Exporting ${flow.name}${flow.type ? ` (${flow.type})` : ""}`);

      try {
        const savedPath = await exportFlow(context, flow, page.url());
        exported += 1;
        console.log(`  -> ${savedPath}`);
      } catch (err) {
        console.error(`  FAILED: ${err.message}`);
      }

      await page.waitForTimeout(delayMs);
    }

    if (!(await clickNextPage(frame))) break;
    pageNumber += 1;
  }

  console.log(`Done. Exported ${exported} flow(s) to ${outputDir}`);
  await waitForEnter("Press Enter to close the browser...\n");
  await context.close();
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
