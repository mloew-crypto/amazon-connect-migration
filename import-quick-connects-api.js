const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const sourceFile = path.resolve(valueFor("--source-file=") || path.join(__dirname, "quick-connects-export.json"));
const url = valueFor("--url=") || "https://sft-hope.my.connect.aws/transfer-dests/";
const instanceId = valueFor("--instance-id=") || "0e45bb21-638e-4a99-8c2b-c126ed083148";
const skip = Number(valueFor("--skip=") || 0);
const limit = Number(valueFor("--limit=") || 0);
const profileDir = `${path.join(__dirname, ".playwright-connect-new-queues-profile")}${args.includes("--fresh-profile") ? `-${Date.now()}` : ""}`;
const resultPath = path.join(__dirname, "quick-connects-api-result.json");
const defaultAgentTransferFlowId = "5c2728a2-ef79-4394-95b0-dcabf3d862e9";
const userAliases = new Map([
  ["Chris Conti", "Christopher Conti"],
]);

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function splitName(name) {
  const cleaned = clean(userAliases.get(clean(name)) || name).replace(/^(admin|agent)\s*-\s*/i, "");
  const parts = cleaned.split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || cleaned,
    lastName: parts.slice(1).join(" "),
    displayName: cleaned,
  };
}

async function fetchJson(page, request) {
  const result = await page.evaluate(async (request) => {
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
    } catch (err) {
      data = text;
    }
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      data,
    };
  }, request);

  return result;
}

async function getBootstrap(page, type) {
  const response = await fetchJson(page, {
    url: `/resource-configuration/bootstrap-v2?type=${encodeURIComponent(type)}`,
    headers: { "Content-Type": "application/json" },
  });
  if (!response.ok) throw new Error(`Bootstrap ${type} failed: ${response.status} ${JSON.stringify(response.data)}`);
  return response.data;
}

async function searchUser(page, userBootstrap, name) {
  const { firstName, lastName, displayName } = splitName(name);
  const orConditions = [
    { StringCondition: { FieldName: "firstname", Value: firstName.toLowerCase(), ComparisonType: "CONTAINS" } },
  ];
  if (lastName) {
    orConditions.push({
      StringCondition: { FieldName: "lastname", Value: lastName.toLowerCase(), ComparisonType: "CONTAINS" },
    });
  }

  const response = await fetchJson(page, {
    url: "/user-management/search-users",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Pragma: "no-cache",
      "Cache-Control": "no-cache, no-store",
      "x-amz-lily-csrf": userBootstrap.CSRFToken,
    },
    body: {
      MaxResults: 25,
      SearchCriteria: { AndConditions: [{ OrConditions: orConditions }] },
    },
  });

  if (!response.ok) {
    throw new Error(`User search failed for ${displayName}: ${response.status} ${JSON.stringify(response.data)}`);
  }

  const users = response.data.UserList || [];
  const target = users.find((user) => {
    const fullName = `${clean(user.FirstName)} ${clean(user.LastName)}`.toLowerCase();
    return fullName === displayName.toLowerCase();
  }) || users.find((user) => {
    const fullName = `${clean(user.FirstName)} ${clean(user.LastName)}`.toLowerCase();
    return fullName.includes(displayName.toLowerCase()) || displayName.toLowerCase().includes(fullName);
  });

  if (!target) {
    throw new Error(`No matching user found for ${displayName}`);
  }
  return target;
}

async function createUserQuickConnect(page, qcBootstrap, record, user) {
  const payload = {
    Name: clean(record.name),
    QuickConnectConfig: {
      QuickConnectType: "USER",
      UserConfig: {
        UserId: user.Id,
        ContactFlowId: defaultAgentTransferFlowId,
      },
    },
  };
  const description = clean(record.description);
  if (description) payload.Description = description;

  const response = await fetchJson(page, {
    url: `/api-proxy/connect/quick-connects/${instanceId}`,
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "x-amz-lily-csrf": qcBootstrap.CSRFToken,
      "X-Access-Section": "CREATE_QUICK_CONNECT",
    },
    body: payload,
  });

  if (!response.ok) {
    const message = JSON.stringify(response.data);
    if (/DuplicateResourceException|duplicate|already exists/i.test(message)) {
      return { duplicate: true, response: response.data };
    }
    throw new Error(`Create failed: ${response.status} ${message}`);
  }

  return { duplicate: false, response: response.data };
}

async function main() {
  const allRecords = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
  const userRecords = allRecords.filter((record) => /user/i.test(record.type || ""));
  const selected = limit ? userRecords.slice(skip, skip + limit) : userRecords.slice(skip);

  console.log(`Loaded ${allRecords.length} Quick Connect record(s). User records: ${userRecords.length}.`);
  if (skip) console.log(`Skipping first ${skip} user record(s).`);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});

  const [qcBootstrap, userBootstrap] = await Promise.all([
    getBootstrap(page, "TransferDestination"),
    getBootstrap(page, "User"),
  ]);

  const result = { created: [], duplicates: [], failed: [] };
  for (let i = 0; i < selected.length; i += 1) {
    const record = selected[i];
    console.log(`[${i + 1}/${selected.length}] Creating ${record.name}`);
    try {
      const user = await searchUser(page, userBootstrap, record.name);
      console.log(`  User: ${user.Username} (${user.FirstName} ${user.LastName})`);
      const created = await createUserQuickConnect(page, qcBootstrap, record, user);
      if (created.duplicate) {
        result.duplicates.push(record.name);
        console.log("  Already exists.");
      } else {
        result.created.push({ name: record.name, quickConnect: created.response, userId: user.Id });
        console.log("  Created.");
      }
    } catch (err) {
      result.failed.push({ name: record.name, error: err.message });
      console.error(`  FAILED: ${err.message}`);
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
