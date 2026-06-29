const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const sourceFile = path.resolve(valueFor("--source-file=") || path.join(__dirname, "quick-connects-source.json"));
const newUrl = valueFor("--new-url=") || "https://sft-hope.my.connect.aws/transfer-dests/";
const username = valueFor("--username=") || "";
const limit = Number(valueFor("--limit=") || 0);
const skip = Number(valueFor("--skip=") || 0);
const keepOpen = args.includes("--keep-open");
const completeOnly = !args.includes("--include-incomplete");
const profileDir = `${path.join(__dirname, ".playwright-connect-new-queues-profile")}${args.includes("--fresh-profile") ? `-${Date.now()}` : ""}`;
const expectedHost = new URL(newUrl).host;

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

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

async function waitForNewQuickConnectsPage(page) {
  console.log("Waiting for NEW Quick Connects page...");
  const started = Date.now();
  while (Date.now() - started < 15 * 60 * 1000) {
    await fillUsernameIfPresent(page).catch(() => {});
    const url = page.url();
    const pathName = new URL(url).pathname;
    const bodyText = await page.locator("body").innerText({ timeout: 1000 }).catch(() => "");
    if (new URL(url).host === expectedHost && /\/transfer-dests\/?/.test(pathName)) {
      if (/quick connect|create quick connect|add quick connect|no results/i.test(bodyText)) {
        console.log("NEW Quick Connects page detected.");
        return;
      }
    }
    await page.waitForTimeout(2000);
  }
  throw new Error("Timed out waiting for NEW Quick Connects page.");
}

async function warmUpViaQueues(page) {
  const queuesUrl = new URL("/queues", newUrl).toString();
  console.log(`Opening Queues first: ${queuesUrl}`);
  await page.goto(queuesUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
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

async function openCreateQuickConnect(page) {
  if (!/\/transfer-dests\/?/.test(new URL(page.url()).pathname)) {
    await page.goto(newUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(300);

  const opened = await clickFirstVisible([
    page.getByRole("button", { name: /create quick connect/i }),
    page.getByRole("button", { name: /add quick connect/i }),
    page.getByRole("link", { name: /create quick connect/i }),
    page.locator('button:has-text("Create quick connect")'),
    page.locator('button:has-text("Add quick connect")'),
    page.locator('a:has-text("Create quick connect")'),
    page.locator('a:has-text("Add quick connect")'),
  ]);
  if (!opened) throw new Error("Could not find Add/Create quick connect button.");
  await page.waitForTimeout(600);
}

async function fillByPlaceholder(page, placeholder, value) {
  if (!value) return true;
  const field = page.getByPlaceholder(placeholder).first();
  if (!(await field.isVisible({ timeout: 3000 }).catch(() => false))) return false;
  await field.fill(value, { timeout: 3000 });
  return true;
}

async function fillVisibleFieldByIndex(page, index, value) {
  if (!value) return true;

  const fields = page.locator(
    'input:not([type="hidden"]):not([disabled]), textarea:not([disabled])'
  );
  const count = await fields.count().catch(() => 0);
  let visibleIndex = 0;

  for (let i = 0; i < count; i += 1) {
    const field = fields.nth(i);
    if (!(await field.isVisible({ timeout: 250 }).catch(() => false))) continue;

    const readOnly = await field.evaluate((el) => el.readOnly || el.getAttribute("aria-readonly") === "true");
    if (readOnly) continue;

    if (visibleIndex === index) {
      await field.fill(value, { timeout: 3000 });
      return true;
    }

    visibleIndex += 1;
  }

  return false;
}

async function chooseByPlaceholder(page, placeholder, value, label) {
  if (!value) return true;
  console.log(`  Selecting ${label}: ${value}`);
  const field = page.getByPlaceholder(placeholder).first();
  if (!(await field.isVisible({ timeout: 5000 }).catch(() => false))) {
    throw new Error(`Could not find ${label} dropdown/search box.`);
  }
  await field.click({ timeout: 3000 });
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => {});
  await field.fill(value, { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(900);

  const exact = page.getByRole("option", { name: new RegExp(`^\\s*${escapeRegex(value)}\\s*$`, "i") });
  if (await exact.first().isVisible({ timeout: 2500 }).catch(() => false)) {
    await exact.first().click({ timeout: 3000 });
    return true;
  }

  const fuzzy = page.getByRole("option", { name: new RegExp(escapeRegex(value), "i") });
  if (await fuzzy.first().isVisible({ timeout: 2500 }).catch(() => false)) {
    await fuzzy.first().click({ timeout: 3000 });
    return true;
  }

  await page.keyboard.press("ArrowDown").catch(() => {});
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter").catch(() => {});
  await page.waitForTimeout(700);
  return true;
}

async function clickAndFillElement(page, selector, value, label) {
  const marked = await page.evaluate(
    ({ selector }) => {
      function visible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      }

      document
        .querySelectorAll("[data-connect-target]")
        .forEach((el) => el.removeAttribute("data-connect-target"));

      const el = Array.from(document.querySelectorAll(selector)).find(visible);
      if (!el) return false;
      el.setAttribute("data-connect-target", "true");
      return true;
    },
    { selector }
  );

  if (!marked) throw new Error(`Could not find ${label}.`);

  const target = page.locator('[data-connect-target="true"]').first();
  await target.click({ timeout: 3000 });
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => {});
  await target.fill(value, { timeout: 3000 }).catch(async () => {
    await page.keyboard.type(value, { delay: 20 });
  });
  await page.waitForTimeout(300);
}

async function clickTextBoxAndType(page, textRegex, value, label) {
  const marked = await page.evaluate(
    ({ textSource }) => {
      const regex = new RegExp(textSource, "i");

      function visible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      }

      document
        .querySelectorAll("[data-connect-textbox-target]")
        .forEach((el) => el.removeAttribute("data-connect-textbox-target"));

      const candidates = Array.from(document.querySelectorAll("div, span, label, input, textarea"))
        .filter((el) => visible(el) && regex.test((el.textContent || el.getAttribute("placeholder") || "").trim()));

      for (const candidate of candidates) {
        let current = candidate;
        for (let depth = 0; current && depth < 4; depth += 1) {
          const rect = current.getBoundingClientRect();
          if (rect.width >= 120 && rect.height >= 40) {
            current.setAttribute("data-connect-textbox-target", "true");
            return true;
          }
          current = current.parentElement;
        }
      }

      return false;
    },
    { textSource: textRegex.source }
  );

  if (!marked) return false;

  const target = page.locator('[data-connect-textbox-target="true"]').first();
  const box = await target.boundingBox();
  if (!box) return false;

  console.log(`  Filling ${label} via visible text box`);
  await page.mouse.click(box.x + Math.min(50, box.width / 2), box.y + box.height / 2);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => {});
  await page.keyboard.type(value, { delay: 20 });
  await page.waitForTimeout(300);
  return true;
}

async function clickFirstDropdownOptionByMouse(page, caretBox, label) {
  const point = await page.evaluate(
    ({ caretBox }) => {
      function visible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      }

      const all = Array.from(document.querySelectorAll(
        ".picasa-select-option, [role='option'], [role='menuitem'], li, div, span, button"
      ));
      const candidates = all.filter((el) => {
        if (!visible(el)) return false;
        const text = String(el.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || /no (options|results)|not found/i.test(text)) return false;

        const role = el.getAttribute("role") || "";
        const inPopup = Boolean(el.closest(
          "[role='listbox'], [role='menu'], [class*='menu'], [class*='popover'], [class*='option'], .picasa-select-option"
        ));
        const rect = el.getBoundingClientRect();
        const nearDropdown =
          rect.top >= caretBox.y - 20 &&
          rect.left < caretBox.x + 800 &&
          rect.right > caretBox.x - 800;

        return nearDropdown && (
          role === "option" ||
          role === "menuitem" ||
          el.tagName === "LI" ||
          inPopup ||
          rect.height <= 80
        );
      });

      const option = candidates
        .sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return ar.top - br.top || ar.height - br.height || ar.width - br.width;
        })[0];
      if (!option) return null;

      option.scrollIntoView({ block: "center" });
      const rect = option.getBoundingClientRect();
      return {
        x: rect.left + Math.min(rect.width / 2, 40),
        y: rect.top + rect.height / 2,
        text: String(option.textContent || "").replace(/\s+/g, " ").trim(),
      };
    },
    { caretBox }
  );

  if (!point) throw new Error(`Could not find first visible ${label} option.`);
  console.log(`  Mouse-clicking first ${label} option: ${point.text}`);
  await page.mouse.click(point.x, point.y);
  await page.waitForTimeout(800);
}

async function focusDropdownSearchByMouse(page, caretBox) {
  const point = await page.evaluate(
    ({ caretBox }) => {
      function visible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      }

      const fields = Array.from(document.querySelectorAll(
        "input:not([type='hidden']):not([disabled]), textarea:not([disabled]), [contenteditable='true']"
      ));
      const candidates = fields.filter((el) => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        return (
          rect.top >= caretBox.y - 40 &&
          rect.top <= caretBox.y + 120 &&
          rect.left < caretBox.x + 300 &&
          rect.right > caretBox.x - 900
        );
      });

      const field = candidates
        .sort((a, b) => {
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return Math.abs(ar.top - caretBox.y) - Math.abs(br.top - caretBox.y) || br.width - ar.width;
        })[0];
      if (!field) return { x: caretBox.x - 180, y: caretBox.y + caretBox.height / 2 };

      const rect = field.getBoundingClientRect();
      return { x: rect.left + Math.min(40, rect.width / 2), y: rect.top + rect.height / 2 };
    },
    { caretBox }
  );

  await page.mouse.click(point.x, point.y);
  await page.waitForTimeout(200);
}

async function clickDropdownByIndex(page, index, value, label, options = {}) {
  console.log(`  Selecting ${label}: ${value}`);

  const caret = page
    .locator('button.picasa-icon-button:has(i[style*="picasa-icon-sort-down"])')
    .nth(index);

  if (!(await caret.isVisible({ timeout: 5000 }).catch(() => false))) {
    throw new Error(`Could not find ${label} dropdown caret at index ${index}.`);
  }

  const caretBox = await caret.boundingBox();
  if (!caretBox) throw new Error(`Could not locate ${label} dropdown caret bounds.`);

  await caret.click({ timeout: 3000 });
  await page.waitForTimeout(1000);

  if (options.pickFirst) {
    await clickFirstDropdownOptionByMouse(page, caretBox, label);
    return;
  }

  if (options.usePicasaOptions) {
    await focusDropdownSearchByMouse(page, caretBox);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => {});
    await page.keyboard.type(value, { delay: 20 });
    await page.waitForTimeout(2000);
    await clickFirstDropdownOptionByMouse(page, caretBox, label);
    await page.waitForTimeout(1200);
    return;
  }

  if (options.filterAndPickFirst) {
    await focusDropdownSearchByMouse(page, caretBox);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => {});
    await page.keyboard.type(value, { delay: 20 });
    await page.waitForTimeout(2000);
  }

  const clickedByText = await page.evaluate(
    ({ value, caretBox }) => {
      function visible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      }

      const normalized = String(value || "").trim().toLowerCase();
      const all = Array.from(document.querySelectorAll("div, span, li, button, [role='option'], [role='menuitem']"));
      const candidates = all.filter((el) => {
        if (!visible(el)) return false;
        const text = String(el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        if (!text || !(text === normalized || text.includes(normalized) || normalized.includes(text))) return false;

        const role = el.getAttribute("role") || "";
        const inPopup = Boolean(el.closest("[role='listbox'], [role='menu'], [class*='menu'], [class*='popover'], [class*='option']"));
        const rect = el.getBoundingClientRect();
        const nearDropdown =
          rect.top >= caretBox.y - 10 &&
          rect.left < caretBox.x + 600 &&
          rect.right > caretBox.x - 600;

        return nearDropdown && (role === "option" || role === "menuitem" || el.tagName === "LI" || inPopup || rect.height <= 80);
      });

      // Prefer exact text, then the smallest leaf-like visible match. Containers
      // often duplicate text from their children.
      const option = candidates
        .sort((a, b) => {
          const at = String(a.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          const bt = String(b.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (at === normalized && bt !== normalized) return -1;
          if (bt === normalized && at !== normalized) return 1;
          const ar = a.getBoundingClientRect();
          const br = b.getBoundingClientRect();
          return ar.height - br.height || ar.width - br.width;
        })[0];
      if (!option) return false;

      option.scrollIntoView({ block: "center" });
      option.click();
      return true;
    },
    { value, caretBox }
  );
  if (clickedByText) {
    await page.waitForTimeout(700);
    return;
  }

  if (options.filterAndPickFirst) {
    const clickedFirst = await page.evaluate(
      ({ caretBox }) => {
        function visible(el) {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
        }

        const all = Array.from(document.querySelectorAll("div, span, li, button, [role='option'], [role='menuitem']"));
        const candidates = all.filter((el) => {
          if (!visible(el)) return false;
          const text = String(el.textContent || "").replace(/\s+/g, " ").trim();
          if (!text || /no (options|results)|not found/i.test(text)) return false;

          const role = el.getAttribute("role") || "";
          const inPopup = Boolean(el.closest("[role='listbox'], [role='menu'], [class*='menu'], [class*='popover'], [class*='option']"));
          const rect = el.getBoundingClientRect();
          const nearDropdown =
            rect.top >= caretBox.y - 10 &&
            rect.left < caretBox.x + 600 &&
            rect.right > caretBox.x - 600;

          return nearDropdown && (role === "option" || role === "menuitem" || el.tagName === "LI" || inPopup || rect.height <= 80);
        });

        const option = candidates
          .sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            return ar.top - br.top || ar.height - br.height || ar.width - br.width;
          })[0];
        if (!option) return false;

        option.scrollIntoView({ block: "center" });
        option.click();
        return true;
      },
      { caretBox }
    );
    if (clickedFirst) {
      await page.waitForTimeout(700);
      return;
    }

    await clickFirstDropdownOptionByMouse(page, caretBox, label);
    return;
  }

  throw new Error(`Could not find matching ${label} option: ${value}`);
}

async function waitForDependentFields(page, type) {
  const t = normalizeType(type).toLowerCase();
  await page.waitForTimeout(1200);
  const caretLocator = page.locator('button.picasa-icon-button:has(i[style*="picasa-icon-sort-down"])');
  const caretCount = await caretLocator.count().catch(() => 0);
  console.log(`  Visible dropdown carets after type: ${caretCount}`);

  if (/user/.test(t)) {
    await caretLocator.nth(2).waitFor({ state: "visible", timeout: 10000 });
    return;
  } else if (/queue/.test(t)) {
    await caretLocator.nth(2).waitFor({ state: "visible", timeout: 10000 });
    return;
  } else if (/phone/.test(t)) {
    await page.getByPlaceholder(/phone/i).first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
  } else if (/flow/.test(t)) {
    await caretLocator.nth(1).waitFor({ state: "visible", timeout: 10000 });
  }
}

function isComplete(record) {
  const type = normalizeType(record.type).toLowerCase();
  if (!record.name || !record.type) return false;
  if (/user|queue/.test(type)) return Boolean(record.destination && record.flow);
  if (/phone|flow/.test(type)) return Boolean(record.destination);
  return false;
}

function normalizeImportRecord(record) {
  const type = normalizeType(record.type);
  const lowerType = type.toLowerCase();
  const normalized = {
    ...record,
    type,
    flow: clean(record.flow || record.contactFlow),
    destination: clean(record.destination),
  };

  if (/user/.test(lowerType)) {
    normalized.destination =
      normalized.destination ||
      clean(record.name).replace(/^(admin|agent)\s*-\s*/i, "");
    normalized.flow = normalized.flow || "Default agent transfer";
  } else if (/queue/.test(lowerType)) {
    normalized.flow = normalized.flow || "Default queue transfer";
  }

  return normalized;
}

async function createQuickConnect(page, record) {
  await openCreateQuickConnect(page);
  console.log(`  Filling name: ${record.name}`);
  if (
    !(await fillByPlaceholder(page, /^name$/i, record.name)) &&
    !(await fillVisibleFieldByIndex(page, 0, record.name)) &&
    !(await clickTextBoxAndType(page, /^name$/i, record.name, "name"))
  ) {
    throw new Error("Could not find name input.");
  }
  if (record.description) {
    if (!(await fillByPlaceholder(page, /^description$/i, record.description))) {
      await fillVisibleFieldByIndex(page, 1, record.description).catch(() => {});
    }
  }

  const type = normalizeType(record.type);
  await clickDropdownByIndex(page, 0, type, "type");
  await waitForDependentFields(page, type);

  const lowerType = type.toLowerCase();
  if (/user/.test(lowerType)) {
    await clickDropdownByIndex(page, 1, record.destination, "user", {
      filterAndPickFirst: true,
      usePicasaOptions: true,
    });
    console.log("  Using default flow.");
  } else if (/queue/.test(lowerType)) {
    await clickDropdownByIndex(page, 1, record.destination, "queue");
    await clickDropdownByIndex(page, 2, record.flow, "flow", { pickFirst: true }).catch((err) => {
      console.log(`  Flow selection skipped: ${err.message}`);
    });
  } else if (/phone/.test(lowerType)) {
    await fillByPlaceholder(page, /phone/i, record.destination);
  } else if (/flow/.test(lowerType)) {
    await clickDropdownByIndex(page, 1, record.destination, "flow", { filterAndPickFirst: true });
  }

  await page.waitForTimeout(600);
  const formPreview = await page.locator("body").innerText({ timeout: 2000 }).catch(() => "");
  console.log(
    `  Verifying before save: name=${formPreview.includes(record.name)}, ` +
      `type=${formPreview.includes(type)}, ` +
      `destination=${record.destination ? formPreview.includes(record.destination) : true}, ` +
      `flow=${record.flow ? formPreview.includes(record.flow) : true}`
  );

  const saved = await clickFirstVisible([
    page.getByRole("button", { name: /^save$/i }),
    page.getByRole("button", { name: /^create$/i }),
    page.locator('button:has-text("Save")'),
    page.locator('button:has-text("Create")'),
  ], 5000);
  if (!saved) throw new Error("Could not find Save/Create button.");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

async function main() {
  const records = JSON.parse(fs.readFileSync(sourceFile, "utf8")).map(normalizeImportRecord);
  const importable = records.filter((record) => (completeOnly ? isComplete(record) : true));
  const selected = limit ? importable.slice(skip, skip + limit) : importable.slice(skip);
  const skipped = records.length - importable.length;

  console.log(`Loaded ${records.length} Quick Connect record(s) from ${sourceFile}.`);
  console.log(`Importable: ${importable.length}. Skipped incomplete: ${skipped}.`);
  if (skip) console.log(`Skipping first ${skip} importable record(s).`);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());
  await warmUpViaQueues(page);
  await page.goto(newUrl, { waitUntil: "domcontentloaded" });
  await waitForNewQuickConnectsPage(page);

  let created = 0;
  for (let i = 0; i < selected.length; i += 1) {
    const record = selected[i];
    console.log(`[${i + 1}/${selected.length}] Creating ${record.name}`);
    try {
      await page.goto(newUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await waitForNewQuickConnectsPage(page);
      await createQuickConnect(page, record);
      created += 1;
      console.log("  Created.");
    } catch (err) {
      console.error(`  FAILED: ${err.message}`);
      await page.keyboard.press("Escape").catch(() => {});
    }
  }

  console.log(`Done. Created ${created}/${selected.length}.`);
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
