/**
 * Compare Amazon Connect users between two instances and create users missing
 * from the target instance.
 */

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const oldUrl = valueFor("--old-url=") || "https://hopescholarship.my.connect.aws/users";
const newUrl = valueFor("--new-url=") || "https://sft-hope.my.connect.aws/users";
const username = valueFor("--username=") || process.env.CONNECT_USERNAME || "";
const oldUsername = valueFor("--old-username=") || "";
const newUsername = valueFor("--new-username=") || "";
const limit = Number(valueFor("--limit=") || 0);
const dryRun = args.includes("--dry-run");
const exportOnly = args.includes("--export-only");
const keepOpen = args.includes("--keep-open");
const freshProfiles = args.includes("--fresh-profile");
const profileSuffix = freshProfiles ? `-${Date.now()}` : "";

const oldProfileDir = path.join(__dirname, ".playwright-connect-old-users-profile");
const newProfileDir = path.join(__dirname, ".playwright-connect-new-users-profile");
const missingUsersPath = path.join(__dirname, "users-missing.json");
const snapshotPath = path.join(__dirname, "users-snapshot.json");
const importCsvPath = path.join(__dirname, "users-missing-import.csv");
const excludedLogins = new Set(["mloew"]);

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

function splitMultiValue(value) {
  return clean(value)
    .split(/\s*(?:,|\||;|\n)\s*/)
    .map(clean)
    .filter(Boolean)
    .filter((item) => item !== "-");
}

function splitSecurityProfiles(value) {
  const text = clean(value);
  if (!text || text === "-") return [];

  const direct = splitMultiValue(text);
  if (direct.length > 1 || direct[0] !== text) return direct;

  const knownProfiles = [
    "Admin-without-listening-in",
    "CallCenterManager",
    "QualityAnalyst",
    "Admin",
    "Agent",
  ];
  const profiles = [];
  let remaining = text;

  while (remaining) {
    const match = knownProfiles.find((profile) => remaining.toLowerCase().startsWith(profile.toLowerCase()));
    if (!match) break;
    profiles.push(match);
    remaining = remaining.slice(match.length);
  }

  return remaining ? [text] : profiles;
}

function normalizePhoneType(value) {
  const text = clean(value).toLowerCase();
  if (/desk/.test(text)) return "desk";
  return "soft";
}

function normalizeAudioEnhancement(value) {
  const text = clean(value).toLowerCase();
  if (/isolate/.test(text)) return "isolate voice";
  if (/suppress/.test(text)) return "suppress noise";
  return "none";
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function randomPassword(length = 20) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=+[]{};:,.<>?";
  let password = "";
  for (let i = 0; i < length; i += 1) {
    password += chars[Math.floor(Math.random() * chars.length)];
  }
  return password;
}

function userKey(user) {
  return normalizeKey(user.login || user.username || user.email || user.name);
}

function displayName(user) {
  return clean(user.name || [user.firstName, user.lastName].filter(Boolean).join(" ") || user.login || user.username);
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
    label === "OLD"
      ? oldUsername || username
      : label === "NEW"
        ? newUsername || username
        : username;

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

async function findUsersFrame(page) {
  for (const frame of page.frames()) {
    try {
      const rows = await frame
        .locator("table tbody tr, [role='row'], .picasa-table-row, [class*='picasa'][class*='row'], [class*='table'][class*='row']")
        .count();
      const bodyText = await frame.locator("body").innerText({ timeout: 500 }).catch(() => "");
      if ((rows > 0 || /create user|add user|routing profile|security profile/i.test(bodyText)) && /user/i.test(bodyText)) {
        return frame;
      }
    } catch (err) {
      // Try next frame.
    }
  }

  return page.mainFrame();
}

async function waitForUsersTable(page, label, expectedUrl) {
  console.log(`${label}: waiting for Users table...`);
  const started = Date.now();
  const timeoutMs = 15 * 60 * 1000;
  const expectedHost = new URL(expectedUrl).host;

  while (Date.now() - started < timeoutMs) {
    try {
      await fillUsernameIfPresent(page, label);

      const currentUrl = new URL(page.url());
      const frame = await findUsersFrame(page);
      const rows = await collectTableUsers(frame).catch(() => []);
      const bodyText = await frame.locator("body").innerText({ timeout: 1000 }).catch(() => "");
      const diagnosticCounts = await frame
        .evaluate(() => ({
          tableRows: document.querySelectorAll("table tbody tr").length,
          roleRows: document.querySelectorAll("[role='row']").length,
          gridCells: document.querySelectorAll("[role='gridcell'], [role='cell']").length,
          picasaTableRows: document.querySelectorAll(".picasa-table-row").length,
          picasaTableCells: document.querySelectorAll(".picasa-table-cell").length,
          picasaRows: document.querySelectorAll("[class*='picasa'][class*='row']").length,
          tableClassRows: document.querySelectorAll("[class*='table'][class*='row']").length,
        }))
        .catch(() => null);
      const looksLikeUsers =
        currentUrl.host === expectedHost &&
        /\/users\/?/.test(currentUrl.pathname) &&
        (/users/i.test(bodyText) || /create user|add user/i.test(bodyText) || rows.length > 0);

      if (looksLikeUsers && rows.length > 0) {
        console.log(`${label}: found ${rows.length} visible user row(s).`);
        return;
      }

      if (looksLikeUsers && diagnosticCounts) {
        const elapsedSeconds = Math.floor((Date.now() - started) / 1000);
        if (elapsedSeconds % 10 < 2) {
          console.log(
            `${label}: still waiting for rows. ` +
              `table=${diagnosticCounts.tableRows}, roleRows=${diagnosticCounts.roleRows}, ` +
              `gridCells=${diagnosticCounts.gridCells}, picasaTableRows=${diagnosticCounts.picasaTableRows}, ` +
              `picasaTableCells=${diagnosticCounts.picasaTableCells}, picasaRows=${diagnosticCounts.picasaRows}, ` +
              `tableClassRows=${diagnosticCounts.tableClassRows}`
          );
        }
      }
    } catch (err) {
      // Continue while login/navigation finishes.
    }

    await page.waitForTimeout(2000);
  }

  throw new Error(`${label}: timed out waiting for Users table.`);
}

async function collectTableUsers(frame) {
  return frame.evaluate(() => {
    function cleanText(text) {
      return String(text || "").replace(/\s+/g, " ").trim();
    }

    function normalizeHeader(text) {
      return cleanText(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    }

    function valueFor(mapped, names) {
      for (const name of names) {
        if (mapped[name]) return mapped[name];
      }
      return "";
    }

    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    }

    function uniqueElements(elements) {
      return Array.from(new Set(elements));
    }

    function cellsFor(row) {
      const selectors = [
        "td",
        ".picasa-table-cell",
        "[role='gridcell']",
        "[role='cell']",
        "[class*='picasa'][class*='cell']",
        "[class*='table'][class*='cell']",
        "[class*='column']",
      ];
      for (const selector of selectors) {
        const cells = Array.from(row.querySelectorAll(selector)).filter(visible);
        if (cells.length >= 2) return cells;
      }

      return Array.from(row.children).filter(visible);
    }

    const headers = Array.from(
      document.querySelectorAll("table thead th, [role='columnheader'], [class*='header'][class*='cell']")
    ).map((th) => normalizeHeader(th.textContent));
    const rows = uniqueElements([
      ...Array.from(document.querySelectorAll("table tbody tr")),
      ...Array.from(document.querySelectorAll("[role='row']")).filter((row) => !row.querySelector("[role='columnheader']")),
      ...Array.from(document.querySelectorAll(".picasa-table-row")),
      ...Array.from(document.querySelectorAll("[class*='picasa'][class*='row']")),
      ...Array.from(document.querySelectorAll("[class*='table'][class*='row']")),
    ]).filter(visible);
    const users = [];

    for (const row of rows) {
      const cells = cellsFor(row);
      if (!cells.length) continue;

      const values = cells.map((cell) => cleanText(cell.textContent));
      if (values.length < 2) continue;
      if (!values.some(Boolean)) continue;
      if (/no results were found/i.test(values.join(" "))) continue;
      if (
        normalizeHeader(values[1]) === "login" &&
        normalizeHeader(values[2]) === "name last first"
      ) {
        continue;
      }

      const mapped = {};
      values.forEach((value, index) => {
        const header = headers[index] || `column${index}`;
        mapped[header] = value;
      });

      const link = row.querySelector("a[href]");
      const login =
        valueFor(mapped, ["login", "user login", "username", "user name"]) ||
        values.find((value) => /@/.test(value)) ||
        values[0] ||
        "";
      const firstName = valueFor(mapped, ["first name", "firstname"]);
      const lastName = valueFor(mapped, ["last name", "lastname"]);
      const nameLastFirst = valueFor(mapped, ["name last first"]);
      let parsedFirstName = firstName;
      let parsedLastName = lastName;
      if ((!parsedFirstName || !parsedLastName) && nameLastFirst.includes(",")) {
        const [last, first] = nameLastFirst.split(",", 2).map(cleanText);
        parsedFirstName = parsedFirstName || first;
        parsedLastName = parsedLastName || last;
      }
      const name =
        valueFor(mapped, ["name", "display name"]) ||
        nameLastFirst ||
        [parsedFirstName, parsedLastName].filter(Boolean).join(" ");
      const email = valueFor(mapped, ["email", "email address"]);
      const routingProfile = valueFor(mapped, ["routing profile", "routing profiles"]);
      const securityProfiles = valueFor(mapped, ["security profile", "security profiles"]);
      const phoneType = valueFor(mapped, ["phone type", "phone"]);

      users.push({
        login,
        username: login,
        name,
        firstName: parsedFirstName,
        lastName: parsedLastName,
        email,
        routingProfile,
        securityProfiles,
        phoneType,
        href: link ? link.href || link.getAttribute("href") || "" : "",
        raw: { headers, values, mapped },
      });
    }

    return users;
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
        .evaluate((el) => {
          return (
            el.disabled ||
            el.getAttribute("aria-disabled") === "true" ||
            String(el.className || "").toLowerCase().includes("disabled")
          );
        })
        .catch(() => false);
      if (disabled) continue;
      await item.click({ timeout: 3000 });
      await frame.page().waitForTimeout(2000);
      return true;
    }
  }

  return false;
}

async function collectAllUsers(page, label) {
  const all = [];
  let pageNumber = 1;

  while (true) {
    const frame = await findUsersFrame(page);
    console.log(`${label}: collecting Users page ${pageNumber}...`);
    await frame.waitForSelector(
      "table tbody tr, .picasa-table-row, [role='row'], [class*='picasa'][class*='row'], [class*='table'][class*='row']",
      { timeout: 120000 }
    );
    const users = await collectTableUsers(frame);
    console.log(`${label} Users page ${pageNumber}: found ${users.length} row(s).`);
    all.push(...users);

    if (!(await clickNextPage(frame))) break;
    pageNumber += 1;
  }

  const seen = new Set();
  return all.filter((user) => {
    const key = userKey(user);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function clickFirstVisible(locators, timeoutMs = 3000) {
  for (const locator of locators) {
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const item = locator.nth(i);
      if (!(await item.isVisible({ timeout: 250 }).catch(() => false))) continue;
      const disabled = await item.evaluate((el) => {
        return (
          el.hasAttribute("disabled") ||
          el.getAttribute("aria-disabled") === "true" ||
          el.shadowRoot?.querySelector("button")?.hasAttribute("disabled")
        );
      }).catch(() => false);
      if (disabled) continue;
      const clicked = await item.click({ timeout: timeoutMs }).then(() => true).catch(() => false);
      if (clicked) return true;
    }
  }

  return false;
}

async function clickPicasaShadowButton(page, testId, label) {
  const clicked = await page.evaluate(({ testId }) => {
    const host = document.querySelector(`[data-test-id="${testId}"]`);
    const button = host && host.shadowRoot && host.shadowRoot.querySelector("button");
    if (!button) return false;
    button.click();
    return true;
  }, { testId }).catch(() => false);

  if (!clicked) throw new Error(`Could not click ${label}.`);
}

async function dumpUploadModalControls(page) {
  const controls = await page.evaluate(() => {
    const cleanText = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const modal = document.querySelector('[data-test-id="upload-users-modal"]') || document;
    return Array.from(modal.querySelectorAll("picasa-button, button, [role='button'], [data-test-id]"))
      .filter(visible)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        testId: el.getAttribute("data-test-id") || "",
        text: cleanText(el.textContent),
        disabled: el.hasAttribute("disabled") ||
          el.getAttribute("aria-disabled") === "true" ||
          !!el.shadowRoot?.querySelector("button")?.hasAttribute("disabled"),
      }));
  }).catch(() => []);

  console.log("Upload modal controls:");
  for (const control of controls) {
    console.log(`  ${control.tag} testId=${control.testId || "(none)"} disabled=${control.disabled} text="${control.text}"`);
  }
}

async function clickUploadModalPrimaryButton(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('[data-test-id="upload-users-modal"]');
    if (!modal) return false;

    const candidates = Array.from(modal.querySelectorAll("picasa-button, button"))
      .filter((el) => {
        const text = String(el.textContent || "").replace(/\s+/g, " ").trim();
        const disabled =
          el.hasAttribute("disabled") ||
          el.getAttribute("aria-disabled") === "true" ||
          !!el.shadowRoot?.querySelector("button")?.hasAttribute("disabled");
        return !disabled && /save|create|import|submit|finish|done|confirm/i.test(text);
      });

    const target = candidates[0];
    if (!target) return false;
    const button = target.shadowRoot?.querySelector("button") || target;
    button.click();
    return true;
  }).catch(() => false);
}

async function openCreateUser(page) {
  if (!/\/users\/?/.test(new URL(page.url()).pathname)) {
    await page.goto(newUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await page.waitForTimeout(500);

  const opened = await clickFirstVisible([
    page.getByRole("button", { name: /import new users/i }),
    page.getByRole("link", { name: /import new users/i }),
    page.getByRole("button", { name: /import users/i }),
    page.getByRole("link", { name: /import users/i }),
    page.getByRole("button", { name: /create user/i }),
    page.getByRole("button", { name: /add user/i }),
    page.getByRole("link", { name: /create user/i }),
    page.getByRole("link", { name: /add user/i }),
    page.locator('button:has-text("Import new users")'),
    page.locator('a:has-text("Import new users")'),
    page.locator('button:has-text("Import users")'),
    page.locator('a:has-text("Import users")'),
    page.locator('button:has-text("Create user")'),
    page.locator('button:has-text("Add user")'),
    page.locator('a:has-text("Create user")'),
    page.locator('a:has-text("Add user")'),
  ]);

  if (!opened) throw new Error("Could not find Import/Add/Create user button.");
  await page.waitForTimeout(1000);
}

async function fillField(page, labelRegexes, value, label) {
  if (!value) return true;

  for (const labelRegex of labelRegexes) {
    const candidates = [
      page.getByLabel(labelRegex),
      page.getByPlaceholder(labelRegex),
      page.locator(`input[name*="${label}" i]`),
      page.locator(`input[id*="${label}" i]`),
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
        if (tagName === "select") {
          await item.selectOption({ label: value });
          return true;
        }

        await item.click({ timeout: 3000 });
        await page.waitForTimeout(500);

        if (tagName === "input" || tagName === "textarea") {
          await item.fill(value, { timeout: 3000 }).catch(() => {});
        } else {
          const search = page.getByRole("textbox").last();
          if (await search.isVisible({ timeout: 500 }).catch(() => false)) {
            await search.fill(value, { timeout: 3000 }).catch(() => {});
          }
        }

        await page.waitForTimeout(1000);
        const exact = page.getByRole("option", {
          name: new RegExp(`^\\s*${escapeRegex(value)}\\s*$`, "i"),
        });
        if (await exact.first().isVisible({ timeout: 2000 }).catch(() => false)) {
          await exact.first().click({ timeout: 3000 });
          return true;
        }

        const fuzzy = page.getByRole("option", { name: new RegExp(escapeRegex(value), "i") });
        if (await fuzzy.first().isVisible({ timeout: 2000 }).catch(() => false)) {
          await fuzzy.first().click({ timeout: 3000 });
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

async function assertNoRequiredErrors(page, user) {
  const errors = await page.locator("text=/Required|must be|invalid/i").count().catch(() => 0);
  if (errors > 0) throw new Error(`Form still has ${errors} validation error(s) for ${displayName(user)}`);
}

async function createUser(page, user) {
  await openCreateUser(page);

  const login = user.login || user.username;
  console.log(`  Filling user: ${displayName(user)} (${login})`);

  const missing = [];
  if (!login) missing.push("login/username");
  if (!user.firstName) missing.push("firstName");
  if (!user.lastName) missing.push("lastName");
  if (!user.routingProfile) missing.push("routingProfile");
  if (!user.securityProfiles) missing.push("securityProfiles");
  if (missing.length) throw new Error(`Missing required user data: ${missing.join(", ")}`);

  if (!(await fillField(page, [/login/i, /user name/i, /username/i], login, "login"))) {
    throw new Error(`Could not fill login/username for ${login}`);
  }
  await fillField(page, [/first name/i], user.firstName, "first");
  await fillField(page, [/last name/i], user.lastName, "last");
  await fillField(page, [/email/i], user.email, "email");

  if (user.phoneType) {
    await chooseValue(page, [/phone type/i, /^phone$/i], user.phoneType, "phone type").catch(() => {});
  }

  if (!(await chooseValue(page, [/routing profile/i], user.routingProfile, "routing profile"))) {
    throw new Error(`Could not select routing profile: ${user.routingProfile}`);
  }

  for (const profile of splitMultiValue(user.securityProfiles)) {
    if (!(await chooseValue(page, [/security profile/i], profile, "security profile"))) {
      throw new Error(`Could not select security profile: ${profile}`);
    }
  }

  await page.waitForTimeout(500);
  await assertNoRequiredErrors(page, user);

  const saved = await clickFirstVisible([
    page.getByRole("button", { name: /^create$/i }),
    page.getByRole("button", { name: /^save$/i }),
    page.getByRole("button", { name: /create user/i }),
    page.getByRole("button", { name: /save user/i }),
    page.locator('button:has-text("Create")'),
    page.locator('button:has-text("Save")'),
  ], 5000);

  if (!saved) throw new Error("Could not find Create/Save user button.");
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1500);
}

function writeUsersCsv(users) {
  const headers = [
    "first name",
    "last name",
    "user login",
    "Password",
    "agent hierarchy",
    "routing profile name",
    "security_profile_name_1|security_profile_name_2",
    "user_hierarchy_1|user_hierarchy_2",
    "phone type (soft/desk)",
    "phone number",
    "tags",
    "persistent connection",
    "audio enhancement(none/isolate voice/suppress noise)",
  ];

  const rows = users.map((user) => {
    const missing = [];
    if (!user.firstName) missing.push("first name");
    if (!user.lastName) missing.push("last name");
    if (!(user.login || user.username)) missing.push("user login");
    if (!user.routingProfile) missing.push("routing profile name");
    if (!user.securityProfiles) missing.push("security profile name");
    if (missing.length) {
      throw new Error(`Cannot write CSV for ${displayName(user)}; missing ${missing.join(", ")}`);
    }

    return [
      user.firstName,
      user.lastName,
      user.login || user.username,
      randomPassword(20),
      "",
      user.routingProfile,
      splitSecurityProfiles(user.securityProfiles).join("|"),
      "",
      normalizePhoneType(user.phoneType),
      "",
      "",
      "yes",
      normalizeAudioEnhancement(user.raw && user.raw.mapped && user.raw.mapped["audio enhancement"]),
    ];
  });

  const csv = [headers, ...rows]
    .map((row) => row.map(csvEscape).join(","))
    .join("\r\n");
  fs.writeFileSync(importCsvPath, `${csv}\r\n`);
  return importCsvPath;
}

async function clickCaseInsensitiveText(page, textPattern, label) {
  const locators = [
    page.locator("picasa-button").filter({ hasText: textPattern }),
    page.locator("[data-test-id]").filter({ hasText: textPattern }),
    page.locator("picasa-radio").filter({ hasText: textPattern }),
    page.locator("picasa-link").filter({ hasText: textPattern }),
    page.locator("picasa-menu-item").filter({ hasText: textPattern }),
    page.getByRole("button", { name: textPattern }),
    page.getByRole("link", { name: textPattern }),
    page.getByRole("radio", { name: textPattern }),
    page.getByText(textPattern),
  ];

  if (await clickFirstVisible(locators, 5000)) return true;
  throw new Error(`Could not find ${label}.`);
}

async function importUsersCsv(page, users) {
  const csvPath = writeUsersCsv(users);
  console.log(`Wrote import CSV: ${csvPath}`);

  if (!/\/users\/?/.test(new URL(page.url()).pathname)) {
    await page.goto(newUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await page.waitForTimeout(500);

  if (
    !(await clickFirstVisible([
      page.locator('[data-test-id="user-add-button"]'),
      page.locator("picasa-button").filter({ hasText: /add new users/i }),
    ], 5000))
  ) {
    await clickCaseInsensitiveText(page, /add new users/i, "Add new users button");
  }
  await page.waitForTimeout(1000);
  const uploadRadio = page.locator('input.picasa-radio__button__native-control[value="UPLOAD" i]').first();
  if ((await uploadRadio.count().catch(() => 0)) > 0) {
    await uploadRadio.click({ force: true, timeout: 3000 });
  } else {
    await clickCaseInsensitiveText(page, /import users using a \.csv template/i, "Import users using a .csv template option");
  }
  await page.waitForTimeout(1000);

  if (
    !(await clickFirstVisible([
      page.locator('[data-test-id="upload-users-modal-trigger"]'),
      page.locator("picasa-button").filter({ hasText: /^upload file$/i }),
    ], 5000))
  ) {
    await clickCaseInsensitiveText(page, /^upload file$/i, "Upload file button");
  }
  await page.locator('[data-test-id="upload-users-modal"][open]').waitFor({ state: "attached", timeout: 10000 });
  await page.waitForTimeout(500);

  const chooserPromise = page.waitForEvent("filechooser", { timeout: 10000 });
  const clickedChooseFile = await clickFirstVisible([
    page.getByRole("button", { name: /^choose file$/i }),
    page.locator('button:has-text("Choose file")'),
  ], 3000);
  if (!clickedChooseFile) {
    await clickPicasaShadowButton(page, "upload-users-modal-choose-file-button", "Choose file button");
  }
  const fileChooser = await chooserPromise;
  await fileChooser.setFiles(csvPath);

  await page.waitForTimeout(1000);
  const verifyClicked = await clickFirstVisible([
    page.locator('[data-test-id="upload-users-modal-verify-button"]'),
    page.locator("picasa-button").filter({ hasText: /upload file and verify/i }),
    page.getByRole("button", { name: /upload file and verify/i }),
    page.locator('button:has-text("Upload file and verify")'),
  ], 5000);

  if (!verifyClicked) {
    await dumpUploadModalControls(page);
    throw new Error("Uploaded CSV, but no Upload file and verify button was detected.");
  }

  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2000);

  const saved = await clickFirstVisible([
    page.locator('[data-test-id*="upload-users-modal"]').filter({ hasText: /save|create users|import users|submit|finish|done|confirm/i }),
    page.locator('[data-test-id*="upload-users-modal"][type="primary"]').filter({ hasText: /save|create|import|submit|finish|done|confirm/i }),
    page.locator("picasa-button").filter({ hasText: /^save$/i }),
    page.locator("picasa-button").filter({ hasText: /create users/i }),
    page.locator("picasa-button").filter({ hasText: /import users/i }),
    page.locator("picasa-button").filter({ hasText: /submit|finish|done|confirm/i }),
    page.getByRole("button", { name: /^save$/i }).locator(":enabled"),
    page.getByRole("button", { name: /create users/i }).locator(":enabled"),
    page.getByRole("button", { name: /import users/i }).locator(":enabled"),
    page.getByRole("button", { name: /submit|finish|done|confirm/i }).locator(":enabled"),
    page.locator('button:has-text("Save"):enabled'),
    page.locator('button:has-text("Create users"):enabled'),
    page.locator('button:has-text("Import users"):enabled'),
    page.locator('button:has-text("Submit"):enabled'),
    page.locator('button:has-text("Finish"):enabled'),
    page.locator('button:has-text("Done"):enabled'),
    page.locator('button:has-text("Confirm"):enabled'),
  ], 5000);

  if (!saved) {
    await dumpUploadModalControls(page);
    if (await clickUploadModalPrimaryButton(page)) {
      await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);
      return;
    }
    console.log("CSV verified/uploaded. Waiting for manual save because no save/import button was detected.");
    return;
  }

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
  console.log(`  OLD users: ${oldUrl}`);
  console.log(`  NEW users: ${newUrl}`);
  console.log("No Enter key needed. The script continues after both Users tables load.");

  await Promise.all([
    waitForUsersTable(oldPage, "OLD", oldUrl),
    waitForUsersTable(newPage, "NEW", newUrl),
  ]);

  const [oldUsers, newUsers] = await Promise.all([
    collectAllUsers(oldPage, "OLD"),
    collectAllUsers(newPage, "NEW"),
  ]);

  const newKeys = new Set(newUsers.map(userKey).filter(Boolean));
  let missingUsers = oldUsers.filter((user) => {
    const key = userKey(user);
    return key && !newKeys.has(key) && !excludedLogins.has(key);
  });
  if (limit) missingUsers = missingUsers.slice(0, limit);

  fs.writeFileSync(snapshotPath, JSON.stringify({ oldUsers, newUsers }, null, 2));
  fs.writeFileSync(missingUsersPath, JSON.stringify(missingUsers, null, 2));

  console.log(`Old users: ${oldUsers.length}. New users: ${newUsers.length}. Missing in new: ${missingUsers.length}.`);
  console.log(`Wrote snapshot: ${snapshotPath}`);
  console.log(`Wrote missing users: ${missingUsersPath}`);

  if (exportOnly || dryRun) {
    console.log(exportOnly ? "Export-only mode; not creating users." : "Dry run; not creating users.");
    await closeContexts(oldContext, newContext);
    return;
  }

  if (missingUsers.length === 0) {
    console.log("No missing users to import.");
    await closeContexts(oldContext, newContext);
    return;
  }

  await importUsersCsv(newPage, missingUsers);
  console.log(`Done. Submitted CSV import for ${missingUsers.length} missing user(s).`);
  await closeContexts(oldContext, newContext);
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
