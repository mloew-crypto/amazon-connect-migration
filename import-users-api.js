const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const sourceFile = path.resolve(valueFor("--source-file=") || path.join(__dirname, "users-missing-import.csv"));
const url = valueFor("--url=") || "https://sft-hope.my.connect.aws/users";
const profileDir = path.join(__dirname, ".playwright-connect-new-queues-profile");
const resultPath = path.join(__dirname, "users-api-import-result.json");

const routingProfileIds = new Map([
  ["basic routing profile", "668b61ba-f9c5-4939-af62-152988461541"],
  ["[test] sandbox routing profile", "db3ddf07-f558-4d70-b697-64fd942ffa4a"],
]);

const securityProfileIds = new Map([
  ["admin", "e088e8e6-a383-41f1-a2aa-c056e35c14df"],
  ["agent", "cf3769be-af92-4fcf-bec2-8dc0e6c13f4f"],
]);

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function csvParse(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quoted) {
      if (char === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (field || row.length) {
    row.push(field.replace(/\r$/, ""));
    rows.push(row);
  }

  return rows.filter((item) => item.some((value) => clean(value)));
}

function readUsersCsv() {
  const rows = csvParse(fs.readFileSync(sourceFile, "utf8"));
  const headers = rows.shift().map((header) => clean(header).toLowerCase());
  return rows.map((row) => {
    const record = {};
    headers.forEach((header, index) => {
      record[header] = clean(row[index]);
    });
    return record;
  });
}

async function fetchJson(page, request) {
  return page.evaluate(async (request) => {
    const response = await fetch(request.url, {
      method: request.method || "GET",
      credentials: "same-origin",
      headers: request.headers || {},
      body: request.body ? JSON.stringify(request.body) : undefined,
    });
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = text;
    }
    return { ok: response.ok, status: response.status, data };
  }, request);
}

function profileIdFor(map, name, type) {
  const id = map.get(clean(name).toLowerCase());
  if (!id) throw new Error(`Unknown ${type} profile: ${name}`);
  return id;
}

function splitSecurityProfiles(value) {
  return clean(value)
    .split("|")
    .map(clean)
    .filter(Boolean);
}

function userPayload(record) {
  const firstName = record["first name"];
  const lastName = record["last name"];
  const username = record["user login"];
  const password = record.password;
  const routingProfileId = profileIdFor(routingProfileIds, record["routing profile name"], "routing");
  const securityProfiles = splitSecurityProfiles(record["security_profile_name_1|security_profile_name_2"]);
  const securityProfileIdsForUser = securityProfiles.map((profile) => profileIdFor(securityProfileIds, profile, "security"));

  const missing = [];
  if (!firstName) missing.push("first name");
  if (!lastName) missing.push("last name");
  if (!username) missing.push("user login");
  if (!password) missing.push("Password");
  if (!securityProfileIdsForUser.length) missing.push("security profile");
  if (missing.length) throw new Error(`Missing ${missing.join(", ")} for ${username || `${firstName} ${lastName}`}`);

  return {
    Username: username,
    Password: password,
    IdentityInfo: {
      FirstName: firstName,
      LastName: lastName,
    },
    PhoneConfig: {
      PhoneType: /desk/i.test(record["phone type (soft/desk)"]) ? "DESK_PHONE" : "SOFT_PHONE",
      AutoAccept: false,
      AfterContactWorkTimeLimit: 0,
      PersistentConnection: /^yes$/i.test(record["persistent connection"] || "yes"),
      VoiceEnhancementMode: /suppress/i.test(record["audio enhancement(none/isolate voice/suppress noise)"]) ? "SUPPRESS_NOISE" : "NONE",
    },
    RoutingProfileId: routingProfileId,
    SecurityProfileIds: securityProfileIdsForUser,
  };
}

async function main() {
  const users = readUsersCsv();
  console.log(`Loaded ${users.length} user(s) from ${sourceFile}`);

  const context = await chromium.launchPersistentContext(profileDir, { headless: false });
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});

  const bootstrap = await fetchJson(page, {
    url: "/resource-configuration/bootstrap-v2?type=User",
    headers: { "Content-Type": "application/json" },
  });
  if (!bootstrap.ok) throw new Error(`User bootstrap failed: ${bootstrap.status} ${JSON.stringify(bootstrap.data)}`);

  const result = { created: [], duplicates: [], failed: [] };
  for (let i = 0; i < users.length; i += 1) {
    const record = users[i];
    const payload = userPayload(record);
    console.log(`[${i + 1}/${users.length}] Creating ${payload.Username}`);

    const response = await fetchJson(page, {
      url: "/user-management/users",
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-amz-lily-csrf": bootstrap.data.CSRFToken,
      },
      body: payload,
    });

    if (response.ok) {
      result.created.push({ username: payload.Username, response: response.data });
      console.log("  Created.");
      continue;
    }

    const message = JSON.stringify(response.data);
    if (/DuplicateResourceException|already exists|duplicate/i.test(message)) {
      result.duplicates.push(payload.Username);
      console.log("  Already exists.");
    } else {
      result.failed.push({ username: payload.Username, status: response.status, error: response.data });
      console.error(`  FAILED: ${response.status} ${message}`);
    }
  }

  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
  console.log(`Wrote result: ${resultPath}`);
  console.log(`Done. Created ${result.created.length}; already existed ${result.duplicates.length}; failed ${result.failed.length}.`);
  await context.close();
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
