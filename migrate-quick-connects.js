/**
 * Migrate Amazon Connect Quick Connects between two accounts/instances by UI.
 *
 * Usage:
 *   node migrate-quick-connects.js --limit=3
 *   node migrate-quick-connects.js --old-url="https://..." --new-url="https://..."
 *
 * Two Chromium windows open with separate persistent profiles so different AWS
 * accounts can stay logged in at the same time. Open the old instance's Quick
 * Connects table in one window and the new instance's Quick Connects table in
 * the other, then press Enter.
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const oldUrl = valueFor("--old-url=");
const newUrl = valueFor("--new-url=");
const username = valueFor("--username=") || process.env.CONNECT_USERNAME || "";
const oldUsername = valueFor("--old-username=") || "";
const newUsername = valueFor("--new-username=") || "";
const limit = Number(valueFor("--limit=") || 0);
const dryRun = args.includes("--dry-run");
const exportOnly = args.includes("--export-only");
const keepOpen = args.includes("--keep-open");

const oldProfileDir = path.join(__dirname, ".playwright-connect-old-queues-profile");
const newProfileDir = path.join(__dirname, ".playwright-connect-new-queues-profile");
const exportPath = path.join(__dirname, "quick-connects-export.json");
const freshProfiles = args.includes("--fresh-profile");
const profileSuffix = freshProfiles ? `-${Date.now()}` : "";
const expectedOldHost = oldUrl ? new URL(oldUrl).host : "";
const expectedNewHost = newUrl ? new URL(newUrl).host : "";

async function closeContexts(oldContext, newContext) {
  if (keepOpen) {
    console.log("Keeping Chromium windows open (--keep-open). Close them manually when finished.");
    return;
  }

  await oldContext.close();
  await newContext.close();
}

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function waitForEnter(message) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

async function showLabelPage(page, label, detail) {
  await page.setContent(`
    <html>
      <head>
        <title>${label}</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 48px; background: #f7f9fb; }
          .card { max-width: 760px; padding: 32px; border-radius: 12px; background: white; box-shadow: 0 8px 28px rgba(0,0,0,.12); }
          h1 { margin-top: 0; color: #0b7285; }
          p { font-size: 18px; line-height: 1.5; }
          code { background: #eef2f7; padding: 2px 6px; border-radius: 4px; }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>${label}</h1>
          <p>${detail}</p>
          <p>Navigate this window to <code>Amazon Connect -> Quick Connects</code>.</p>
          <p>The script will continue automatically when both OLD and NEW windows are on their Quick Connects tables.</p>
        </div>
      </body>
    </html>
  `);
}

async function warmUpViaQueues(page, label, targetUrl) {
  if (!targetUrl) return;

  const queuesUrl = new URL("/queues", targetUrl).toString();
  console.log(`${label}: opening Queues first: ${queuesUrl}`);
  await page.goto(queuesUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);

  console.log(`${label}: switching to Quick Connects: ${targetUrl}`);
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
}

async function waitForQuickConnectTable(page, label, options = {}) {
  console.log(`${label}: waiting for Quick Connects table...`);
  const started = Date.now();
  const timeoutMs = 15 * 60 * 1000;
  const allowEmpty = Boolean(options.allowEmpty);

  while (Date.now() - started < timeoutMs) {
    try {
      await fillUsernameIfPresent(page, label);

      const currentUrl = new URL(page.url());
      const expectedHost = label === "OLD" ? expectedOldHost : label === "NEW" ? expectedNewHost : "";
      const isExpectedHost = !expectedHost || currentUrl.host === expectedHost;
      const isQuickConnectPath = /\/transfer-dests\/?/.test(currentUrl.pathname);

      const frame = await findQuickConnectsFrame(page);
      const rows = await collectTableQuickConnects(frame).catch(() => []);
      const pageText = await frame
        .locator("body")
        .innerText({ timeout: 1000 })
        .catch(() => "");
      const looksLikeQuickConnects =
        isExpectedHost &&
        isQuickConnectPath &&
        (/quick connects?/i.test(pageText) ||
          /create quick connect/i.test(pageText) ||
          /transfer-dests/i.test(page.url()));

      if (looksLikeQuickConnects && (rows.length > 0 || allowEmpty)) {
        console.log(`${label}: found ${rows.length} Quick Connect row(s).`);
        return;
      }
    } catch (err) {
      // Keep polling while the user logs in or pages navigate.
    }

    await page.waitForTimeout(2000);
  }

  throw new Error(`${label}: timed out waiting for Quick Connects table.`);
}

async function fillUsernameIfPresent(page, label) {
  const effectiveUsername =
    label === "OLD"
      ? oldUsername
      : label === "NEW"
        ? newUsername || username
        : username;

  if (!effectiveUsername) return;

  if (!fillUsernameIfPresent.filledPages) fillUsernameIfPresent.filledPages = new Set();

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
        const key = `${label}:${page.url()}`;
        if (current && current.toLowerCase().includes(effectiveUsername.toLowerCase())) {
          fillUsernameIfPresent.filledPages.add(key);
          return;
        }

        if (fillUsernameIfPresent.filledPages.has(key)) return;

        await input.fill(effectiveUsername, { timeout: 1000 });
        console.log(`${label}: filled username.`);
        fillUsernameIfPresent.filledPages.add(key);

        return;
      }
    }
  } catch (err) {
    // Keep polling; login pages differ across AWS/SSO setups.
  }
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

function usefulDetail(value) {
  const text = clean(value);
  if (!text || text === "-") return "";
  if (/you will be logged out soon/i.test(text)) return "";
  if (/quick connects?\.\.\./i.test(text)) return "";
  if (/quick connects?.*quick connects?/i.test(text)) return "";
  return text;
}

function inferDestination(item) {
  if (item.destination) return item.destination;

  const type = normalizeType(item.type).toLowerCase();
  const name = clean(item.name);

  if (/user/.test(type)) {
    return name
      .replace(/^(admin|agent)\s*-\s*/i, "")
      .trim();
  }

  return "";
}

function inferContactFlow(item) {
  if (item.contactFlow) return item.contactFlow;

  const type = normalizeType(item.type).toLowerCase();
  if (/user/.test(type)) return "Default agent transfer";
  if (/queue/.test(type)) return "Default queue transfer";
  return "";
}

function uniqueByName(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = item.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function quickConnectKey(item) {
  return clean(item.name).toLowerCase();
}

async function findQuickConnectsFrame(page) {
  for (const frame of page.frames()) {
    try {
      const rows = await frame.locator("table tbody tr").count();
      const links = await frame.locator("table tbody tr a").count();
      if (rows > 0 && links > 0) return frame;
    } catch (err) {
      // Ignore transient/cross-origin frame issues while Connect loads.
    }
  }

  return page.mainFrame();
}

async function collectTableQuickConnects(frame) {
  return frame.evaluate(() => {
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
      if (!name) continue;
      if (/no results were found/i.test(name)) continue;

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

async function collectAllQuickConnectRows(page, options = {}) {
  const all = [];
  let pageNumber = 1;
  const allowEmpty = Boolean(options.allowEmpty);

  while (true) {
    const frame = await findQuickConnectsFrame(page);
    await frame.waitForFunction(
      (allowEmpty) => {
        const rows = document.querySelectorAll("table tbody tr").length;
        const text = document.body ? document.body.innerText : "";
        return rows > 0 || (allowEmpty && /no results|no quick connects|no items/i.test(text));
      },
      allowEmpty,
      { timeout: 120000 }
    );

    const items = await collectTableQuickConnects(frame);
    console.log(`Old Quick Connects page ${pageNumber}: found ${items.length} row(s).`);
    all.push(...items);

    if (allowEmpty && items.length === 0) break;
    if (!(await clickNextPage(frame))) break;
    pageNumber += 1;
  }

  return uniqueByName(all);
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

async function readQuickConnectDetails(context, baseUrl, item) {
  if (!item.href) return item;

  const page = await context.newPage();
  try {
    await page.goto(new URL(item.href, baseUrl).toString(), {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);

    const details = await page.evaluate(() => {
      function cleanText(text) {
        return String(text || "").replace(/\s+/g, " ").trim();
      }

      function elementValue(el) {
        if (!el) return "";
        if ("value" in el && el.value) return cleanText(el.value);
        const selected = el.querySelector && el.querySelector("[aria-selected='true'], option:checked");
        if (selected) return cleanText(selected.textContent);
        return cleanText(el.textContent);
      }

      function valueAfterLabel(labelRegexes) {
        const candidates = Array.from(document.querySelectorAll("label, [aria-label], span, div, dt, th"));

        for (const label of candidates) {
          const labelText = cleanText(label.getAttribute("aria-label") || label.textContent);
          if (!labelText || !labelRegexes.some((regex) => regex.test(labelText))) continue;

          const forId = label.getAttribute("for");
          if (forId) {
            const byFor = document.getElementById(forId);
            const value = elementValue(byFor);
            if (value && value !== labelText) return value;
          }

          let current = label.parentElement;
          for (let depth = 0; current && depth < 5; depth += 1) {
            const control = current.querySelector(
              "input, textarea, select, [role='combobox'], [role='button'], [data-test-id]"
            );
            const value = elementValue(control);
            if (value && value !== labelText && !value.startsWith(labelText)) return value;

            const text = cleanText(current.textContent).replace(labelText, "").trim();
            if (text && text.length < 200) return text;

            current = current.parentElement;
          }
        }

        return "";
      }

      return {
        name: valueAfterLabel([/^name$/i, /quick connect name/i]),
        description: valueAfterLabel([/description/i]),
        type: valueAfterLabel([/^type$/i, /quick connect type/i]),
        destination: valueAfterLabel([/destination/i, /queue/i, /user/i, /phone number/i]),
        contactFlow: valueAfterLabel([/contact flow/i, /^flow$/i]),
      };
    });

    return {
      ...item,
      name: details.name || item.name,
      description: normalizeDescription(usefulDetail(details.description) || item.description),
      type: normalizeType(details.type || item.type),
      destination: usefulDetail(details.destination),
      contactFlow: usefulDetail(details.contactFlow),
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function fillByLabel(page, label, value) {
  if (!value) return true;

  const locators = [
    page.getByLabel(label),
    page.locator(`input[placeholder*="${label.source.replace(/[^a-z0-9 ]/gi, "")}" i]`),
  ];

  for (const locator of locators) {
    try {
      const count = await locator.count();
      for (let i = 0; i < count; i += 1) {
        const item = locator.nth(i);
        if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
        await item.fill(value, { timeout: 3000 });
        return true;
      }
    } catch (err) {
      // Try next.
    }
  }

  return false;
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

async function fillQuickConnectNameAndDescription(page, item) {
  const description = normalizeDescription(item.description);

  if (!(await fillByPlaceholder(page, /^name$/i, item.name)) && !(await fillByLabel(page, /name/i, item.name))) {
    await fillVisibleFieldByIndex(page, 0, item.name);
  }

  if (description) {
    if (
      !(await fillByPlaceholder(page, /^description$/i, description)) &&
      !(await fillByLabel(page, /description/i, description))
    ) {
      await fillVisibleFieldByIndex(page, 1, description);
    }
  }
}

async function fillByPlaceholder(page, placeholder, value) {
  if (!value) return true;

  const field = page.getByPlaceholder(placeholder).first();
  if (!(await field.isVisible({ timeout: 1000 }).catch(() => false))) return false;

  await field.fill(value, { timeout: 3000 });
  return true;
}

async function chooseByLabel(page, label, value) {
  if (!value) return true;

  const controls = [
    page.getByLabel(label),
    page.getByRole("combobox", { name: label }),
    page.getByRole("button", { name: label }),
  ];

  for (const control of controls) {
    try {
      const count = await control.count();
      for (let i = 0; i < count; i += 1) {
        const item = control.nth(i);
        if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;

        const tagName = await item.evaluate((el) => el.tagName.toLowerCase()).catch(() => "");
        if (tagName === "select") {
          await item.selectOption({ label: value });
          return true;
        }

        await item.click({ timeout: 3000 });
        await page.waitForTimeout(400);

        const search = page.getByRole("textbox").last();
        if (await search.isVisible({ timeout: 500 }).catch(() => false)) {
          await search.fill(value).catch(() => {});
          await page.waitForTimeout(500);
        }

        const option = page.getByRole("option", { name: new RegExp(escapeRegex(value), "i") });
        if (await option.first().isVisible({ timeout: 3000 }).catch(() => false)) {
          await option.first().click({ timeout: 3000 });
          return true;
        }

        const textOption = page.locator(`text=${value}`).first();
        if (await textOption.isVisible({ timeout: 3000 }).catch(() => false)) {
          await textOption.click({ timeout: 3000 });
          return true;
        }
      }
    } catch (err) {
      await page.keyboard.press("Escape").catch(() => {});
    }
  }

  return false;
}

async function chooseByPlaceholder(page, placeholder, value) {
  if (!value) return true;

  const field = page.getByPlaceholder(placeholder).first();
  if (!(await field.isVisible({ timeout: 1000 }).catch(() => false))) return false;

  await field.click({ timeout: 3000 });
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A").catch(() => {});
  await field.fill(value, { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(700);

  const exactOption = page.getByRole("option", {
    name: new RegExp(`^\\s*${escapeRegex(value)}\\s*$`, "i"),
  });
  if (await exactOption.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await exactOption.first().click({ timeout: 3000 });
    return true;
  }

  const fuzzyOption = page.getByRole("option", {
    name: new RegExp(escapeRegex(value), "i"),
  });
  if (await fuzzyOption.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await fuzzyOption.first().click({ timeout: 3000 });
    return true;
  }

  const textOption = page.locator(`text=${value}`).first();
  if (await textOption.isVisible({ timeout: 3000 }).catch(() => false)) {
    await textOption.click({ timeout: 3000 });
    return true;
  }

  // Amazon Connect's custom dropdown sometimes renders options in a way that
  // is not exposed as role=option. In that case, select the first filtered row.
  await page.keyboard.press("ArrowDown").catch(() => {});
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter").catch(() => {});
  await page.waitForTimeout(500);
  return true;
}

async function requireChooseByPlaceholder(page, placeholder, value, label) {
  console.log(`  Selecting ${label}: ${value}`);
  if (await chooseByPlaceholder(page, placeholder, value)) return;
  throw new Error(`Could not select ${label}: ${value}`);
}

async function waitForQuickConnectDependentFields(page, type) {
  const normalizedType = String(type || "").toLowerCase();

  if (/user/.test(normalizedType)) {
    await page.getByPlaceholder(/search user/i).first().waitFor({ state: "visible", timeout: 10000 });
    await page.getByPlaceholder(/search.*flow/i).first().waitFor({ state: "visible", timeout: 10000 });
    return;
  }

  if (/queue/.test(normalizedType)) {
    await page.getByPlaceholder(/search queue|search destination/i).first().waitFor({ state: "visible", timeout: 10000 });
    await page.getByPlaceholder(/search.*flow/i).first().waitFor({ state: "visible", timeout: 10000 });
    return;
  }

  if (/phone/.test(normalizedType)) {
    await page.getByPlaceholder(/phone/i).first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
    return;
  }

  if (/flow/.test(normalizedType)) {
    await page.getByPlaceholder(/search.*flow/i).first().waitFor({ state: "visible", timeout: 10000 });
  }
}

async function chooseSearchDropdownByHeading(page, heading, value) {
  if (!value) return true;

  const chosen = await page.evaluate(
    ({ headingSource }) => {
      const headingRegex = new RegExp(headingSource, "i");

      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      }

      function markNearHeading() {
        document
          .querySelectorAll("[data-connect-target-dropdown]")
          .forEach((el) => el.removeAttribute("data-connect-target-dropdown"));

        const labels = Array.from(document.querySelectorAll("label, div, span, h2, h3, h4"))
          .filter((el) => headingRegex.test(el.textContent || "") && isVisible(el));

        for (const label of labels) {
          let current = label.parentElement;
          for (let depth = 0; current && depth < 5; depth += 1) {
            const controls = Array.from(
              current.querySelectorAll("input, [role='combobox'], button, [role='button']")
            ).filter(isVisible);

            const usable = controls.find((control) => {
              const text = `${control.getAttribute("placeholder") || ""} ${control.textContent || ""} ${control.getAttribute("aria-label") || ""}`;
              return /search|select|user|flow|queue|destination|type/i.test(text) || control.tagName === "INPUT";
            });

            if (usable) {
              usable.setAttribute("data-connect-target-dropdown", "true");
              return true;
            }

            current = current.parentElement;
          }
        }

        return false;
      }

      return markNearHeading();
    },
    { headingSource: heading.source }
  );

  if (!chosen) return false;

  const control = page.locator('[data-connect-target-dropdown="true"]').first();
  await control.click({ timeout: 3000 });
  await page.waitForTimeout(500);

  if (await control.evaluate((el) => el.tagName.toLowerCase() === "input").catch(() => false)) {
    await control.fill(value).catch(() => {});
  } else {
    const search = page.getByRole("textbox").last();
    if (await search.isVisible({ timeout: 1000 }).catch(() => false)) {
      await search.fill(value).catch(() => {});
    }
  }

  await page.waitForTimeout(700);

  const option = page.getByRole("option", { name: new RegExp(escapeRegex(value), "i") });
  if (await option.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await option.first().click({ timeout: 3000 });
    return true;
  }

  const textOption = page.locator(`text=${value}`).first();
  if (await textOption.isVisible({ timeout: 3000 }).catch(() => false)) {
    await textOption.click({ timeout: 3000 });
    return true;
  }

  await page.keyboard.press("Escape").catch(() => {});
  return false;
}

async function chooseDropdownUnderHeading(page, heading, value) {
  if (!value) return true;

  const marked = await page.evaluate(
    ({ headingSource }) => {
      const headingRegex = new RegExp(headingSource, "i");

      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      }

      document
        .querySelectorAll("[data-connect-heading-dropdown]")
        .forEach((el) => el.removeAttribute("data-connect-heading-dropdown"));

      const labels = Array.from(document.querySelectorAll("label, div, span, h2, h3, h4"))
        .filter((el) => headingRegex.test(el.textContent || "") && isVisible(el));

      for (const label of labels) {
        let current = label.parentElement;
        for (let depth = 0; current && depth < 5; depth += 1) {
          const controls = Array.from(
            current.querySelectorAll("[role='combobox'], button, [role='button'], input")
          ).filter(isVisible);

          const labelRect = label.getBoundingClientRect();
          const belowOrNear = controls.find((control) => {
            const rect = control.getBoundingClientRect();
            return (
              rect.top >= labelRect.top - 8 &&
              rect.left >= labelRect.left - 24 &&
              rect.left <= labelRect.right + 360
            );
          });

          if (belowOrNear) {
            belowOrNear.setAttribute("data-connect-heading-dropdown", "true");
            return true;
          }

          current = current.parentElement;
        }
      }

      return false;
    },
    { headingSource: heading.source }
  );

  if (!marked) return false;

  const control = page.locator('[data-connect-heading-dropdown="true"]').first();
  await control.click({ timeout: 3000 });
  await page.waitForTimeout(500);

  const optionRegex = new RegExp(`^\\s*${escapeRegex(value)}\\s*$`, "i");
  const exactOption = page.getByRole("option", { name: optionRegex });
  if (await exactOption.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await exactOption.first().click({ timeout: 3000 });
    return true;
  }

  const exactText = page.locator(`text=${value}`).first();
  if (await exactText.isVisible({ timeout: 3000 }).catch(() => false)) {
    await exactText.click({ timeout: 3000 });
    return true;
  }

  await page.keyboard.press("Escape").catch(() => {});
  return false;
}

async function assertNoRequiredErrors(page, item) {
  const requiredErrors = await page
    .locator("text=/Required/i")
    .count()
    .catch(() => 0);

  if (requiredErrors > 0) {
    throw new Error(`Form still has ${requiredErrors} required field error(s) for ${item.name}`);
  }
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function openCreateQuickConnect(page) {
  const candidates = [
    page.getByRole("button", { name: /create quick connect/i }),
    page.getByRole("button", { name: /add quick connect/i }),
    page.getByRole("link", { name: /create quick connect/i }),
    page.locator('button:has-text("Create quick connect")'),
    page.locator('button:has-text("Add quick connect")'),
  ];

  for (const locator of candidates) {
    try {
      if (await locator.first().isVisible({ timeout: 1000 }).catch(() => false)) {
        await locator.first().click({ timeout: 3000 });
        await page.waitForTimeout(1500);
        return true;
      }
    } catch (err) {
      // Try next.
    }
  }

  return false;
}

async function createQuickConnect(page, item) {
  if (!(await openCreateQuickConnect(page))) {
    throw new Error("Could not find Create/Add quick connect button.");
  }

  console.log(`  Filling name: ${item.name}`);
  if (!(await fillByPlaceholder(page, /^name$/i, item.name))) {
    await fillQuickConnectNameAndDescription(page, item);
  }

  const description = normalizeDescription(item.description);
  if (description) {
    console.log(`  Filling description: ${description}`);
    await fillByPlaceholder(page, /^description$/i, description).catch(() => {});
  }

  const quickConnectType = normalizeType(item.type);
  await requireChooseByPlaceholder(page, /search type/i, quickConnectType, "type");
  await waitForQuickConnectDependentFields(page, quickConnectType);

  const type = quickConnectType.toLowerCase();
  const destination = inferDestination(item);
  const contactFlow = inferContactFlow(item);

  if (/phone/.test(type)) {
    if (destination) {
      console.log(`  Filling phone number: ${destination}`);
      await fillByPlaceholder(page, /phone/i, destination).catch(async () => {
        await fillByLabel(page, /phone/i, destination);
      });
    }
  } else if (/queue/.test(type)) {
    if (destination) await requireChooseByPlaceholder(page, /search queue|search destination/i, destination, "queue");
    if (contactFlow) await requireChooseByPlaceholder(page, /search.*flow/i, contactFlow, "flow");
  } else if (/user/.test(type)) {
    if (destination) await requireChooseByPlaceholder(page, /search user/i, destination, "user");
    if (contactFlow) await requireChooseByPlaceholder(page, /search.*flow/i, contactFlow, "flow");
  } else if (/flow/.test(type)) {
    if (destination) await requireChooseByPlaceholder(page, /search.*flow/i, destination, "flow");
  }

  await page.waitForTimeout(500);
  await assertNoRequiredErrors(page, item);

  const saveButtons = [
    page.getByRole("button", { name: /^create$/i }),
    page.getByRole("button", { name: /^save$/i }),
    page.getByRole("button", { name: /create quick connect/i }),
  ];

  for (const button of saveButtons) {
    if (await button.first().isVisible({ timeout: 1000 }).catch(() => false)) {
      await button.first().click({ timeout: 5000 });
      await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
      return;
    }
  }

  throw new Error("Could not find Create/Save button.");
}

async function returnToQuickConnectList(page, listUrl) {
  if (!listUrl) return;

  await page.goto(listUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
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

  if (oldUrl) await warmUpViaQueues(oldPage, "OLD", oldUrl);
  else await showLabelPage(oldPage, "OLD SOURCE - presidiohealthcare", "Use this window for the old/source AWS account.");

  if (newUrl) await warmUpViaQueues(newPage, "NEW", newUrl);
  else await showLabelPage(newPage, "NEW TARGET", "Use this window for the new/destination AWS account.");

  console.log("Two Chromium windows are open:");
  console.log("  OLD account: open the source Quick Connects table (presidiohealthcare).");
  console.log("  NEW account: open the target Quick Connects table.");
  console.log("No Enter key needed. The script will continue automatically.");

  await Promise.all([
    waitForQuickConnectTable(oldPage, "OLD"),
    waitForQuickConnectTable(newPage, "NEW", { allowEmpty: true }),
  ]);

  const newQuickConnectListUrl = newPage.url();

  const [oldRows, newRows] = await Promise.all([
    collectAllQuickConnectRows(oldPage),
    collectAllQuickConnectRows(newPage, { allowEmpty: true }),
  ]);
  const newKeys = new Set(newRows.map(quickConnectKey).filter(Boolean));
  const missingRows = oldRows.filter((row) => {
    const key = quickConnectKey(row);
    return key && !newKeys.has(key);
  });
  const limitedRows = limit ? missingRows.slice(0, limit) : missingRows;

  console.log(
    `Old Quick Connects: ${oldRows.length}. New Quick Connects: ${newRows.length}. Missing in new: ${missingRows.length}.`
  );
  console.log(`Preparing ${limitedRows.length} missing Quick Connect(s).`);

  const details = [];
  for (let i = 0; i < limitedRows.length; i += 1) {
    const row = limitedRows[i];
    console.log(`[${i + 1}/${limitedRows.length}] Reading ${row.name}`);
    const detail = await readQuickConnectDetails(oldContext, oldUrl, row);
    details.push({
      ...detail,
      description: normalizeDescription(detail.description),
      type: normalizeType(detail.type),
      destination: usefulDetail(detail.destination),
      contactFlow: usefulDetail(detail.contactFlow),
    });
  }

  fs.writeFileSync(exportPath, JSON.stringify(details, null, 2));
  console.log(`Wrote snapshot: ${exportPath}`);

  if (exportOnly || dryRun) {
    console.log(exportOnly ? "Export-only mode; not creating in new account." : "Dry run; not creating in new account.");
    await closeContexts(oldContext, newContext);
    return;
  }

  console.log("Creating Quick Connects in the NEW account.");
  console.log("Using name, description, and type from the old table.");
  console.log("Destination/contact-flow fields are only filled when the old detail page exposes a clean value.");

  let created = 0;
  for (let i = 0; i < details.length; i += 1) {
    const item = details[i];
    console.log(`[${i + 1}/${details.length}] Creating ${item.name}`);
    try {
      await returnToQuickConnectList(newPage, newQuickConnectListUrl);
      await createQuickConnect(newPage, item);
      created += 1;
      console.log("  Created.");
    } catch (err) {
      console.error(`  FAILED: ${err.message}`);
      await newPage.keyboard.press("Escape").catch(() => {});
    }
  }

  console.log(`Done. Created ${created}/${details.length} Quick Connect(s).`);
  await closeContexts(oldContext, newContext);
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
