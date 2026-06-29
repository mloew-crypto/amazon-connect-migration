/**
 * Compare Amazon Connect Agent Statuses between two instances and create the
 * enabled custom statuses missing from the target instance.
 */

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const args = process.argv.slice(2);
const oldUrl = valueFor("--old-url=") || "https://hopescholarship.my.connect.aws/agent-states";
const newUrl = valueFor("--new-url=") || "https://sft-hope.my.connect.aws/agent-states";
const limit = Number(valueFor("--limit=") || 0);
const dryRun = args.includes("--dry-run");
const includeDisabled = args.includes("--include-disabled");
const keepOpen = args.includes("--keep-open");
const freshProfiles = args.includes("--fresh-profile");
const profileSuffix = freshProfiles ? `-${Date.now()}` : "";

const oldProfileDir = path.join(__dirname, ".playwright-connect-old-queues-profile");
const newProfileDir = path.join(__dirname, ".playwright-connect-new-queues-profile");
const snapshotPath = path.join(__dirname, "agent-statuses-snapshot.json");
const missingPath = path.join(__dirname, "agent-statuses-missing.json");
const resultPath = path.join(__dirname, "agent-statuses-import-result.json");

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function statusKey(status) {
  return clean(status.Name || status.name).toLowerCase();
}

async function closeContexts(oldContext, newContext) {
  if (keepOpen) {
    console.log("Keeping Chromium windows open (--keep-open). Close them manually when finished.");
    return;
  }
  await oldContext.close();
  await newContext.close();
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
    return { ok: response.ok, status: response.status, statusText: response.statusText, data };
  }, request);
}

async function getBootstrap(page) {
  const response = await fetchJson(page, {
    url: "/resource-configuration/bootstrap-v2?type=AgentStatus",
    headers: { "Content-Type": "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Agent Status bootstrap failed: ${response.status} ${JSON.stringify(response.data)}`);
  }
  return response.data;
}

async function warmUp(page, targetUrl) {
  const queuesUrl = new URL("/queues", targetUrl).toString();
  await page.goto(queuesUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
}

async function listAgentStatuses(page, label) {
  const bootstrap = await getBootstrap(page);
  const instanceId = bootstrap.OrganizationId;
  if (!instanceId) throw new Error(`${label}: bootstrap did not include OrganizationId.`);

  const all = [];
  let nextToken = null;
  do {
    const body = { InstanceId: instanceId, MaxResults: 100 };
    if (nextToken) body.NextToken = nextToken;

    const response = await fetchJson(page, {
      url: "/api-proxy/connect/search-agent-statuses",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-amz-lily-csrf": bootstrap.CSRFToken,
        "X-Access-Section": "SEARCH_AGENT_STATUSES",
      },
      body,
    });
    if (!response.ok) {
      throw new Error(`${label}: search failed: ${response.status} ${JSON.stringify(response.data)}`);
    }

    all.push(...(response.data.AgentStatuses || []));
    nextToken = response.data.NextToken || null;
  } while (nextToken);

  return { bootstrap, instanceId, statuses: all };
}

function createPayload(instanceId, status) {
  const payload = {
    InstanceId: instanceId,
    Name: clean(status.Name),
    Description: clean(status.Description),
    State: clean(status.State) || "ENABLED",
  };
  if (status.DisplayOrder !== null && status.DisplayOrder !== undefined) {
    payload.DisplayOrder = status.DisplayOrder;
  }
  if (status.Tags && Object.keys(status.Tags).length > 0) {
    payload.Tags = status.Tags;
  }
  return payload;
}

async function createAgentStatus(page, bootstrap, instanceId, status) {
  const payload = createPayload(instanceId, status);
  const response = await fetchJson(page, {
    url: `/api-proxy/connect/agent-status/${instanceId}`,
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "x-amz-lily-csrf": bootstrap.CSRFToken,
      "X-Access-Section": "CREATE_AGENT_STATUS",
    },
    body: payload,
  });

  if (!response.ok) {
    const message = JSON.stringify(response.data);
    if (/already exists|DuplicateResourceException|duplicate/i.test(message)) {
      return { duplicate: true, response: response.data };
    }
    throw new Error(`Create failed: ${response.status} ${message}`);
  }

  return { duplicate: false, response: response.data };
}

async function main() {
  const oldContext = await chromium.launchPersistentContext(`${oldProfileDir}${profileSuffix}`, { headless: false });
  const newContext = await chromium.launchPersistentContext(`${newProfileDir}${profileSuffix}`, { headless: false });
  const oldPage = oldContext.pages()[0] || (await oldContext.newPage());
  const newPage = newContext.pages()[0] || (await newContext.newPage());

  console.log(`OLD Agent Statuses: ${oldUrl}`);
  console.log(`NEW Agent Statuses: ${newUrl}`);
  await Promise.all([warmUp(oldPage, oldUrl), warmUp(newPage, newUrl)]);

  const [oldData, newData] = await Promise.all([
    listAgentStatuses(oldPage, "OLD"),
    listAgentStatuses(newPage, "NEW"),
  ]);

  const newKeys = new Set(newData.statuses.map(statusKey));
  let missing = oldData.statuses.filter((status) => {
    if (newKeys.has(statusKey(status))) return false;
    if (!includeDisabled && status.State === "DISABLED") return false;
    if (status.Type !== "CUSTOM") return false;
    return true;
  });
  if (limit) missing = missing.slice(0, limit);

  fs.writeFileSync(snapshotPath, JSON.stringify({ old: oldData.statuses, new: newData.statuses }, null, 2));
  fs.writeFileSync(missingPath, JSON.stringify(missing, null, 2));

  console.log(`Old statuses: ${oldData.statuses.length}. New statuses: ${newData.statuses.length}. Missing custom statuses: ${missing.length}.`);
  console.log(`Wrote snapshot: ${snapshotPath}`);
  console.log(`Wrote missing statuses: ${missingPath}`);

  const result = { created: [], duplicates: [], failed: [] };
  if (dryRun) {
    console.log("Dry run; not creating agent statuses.");
    fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
    await closeContexts(oldContext, newContext);
    return;
  }

  for (let i = 0; i < missing.length; i += 1) {
    const status = missing[i];
    console.log(`[${i + 1}/${missing.length}] Creating ${status.Name}`);
    try {
      const created = await createAgentStatus(newPage, newData.bootstrap, newData.instanceId, status);
      if (created.duplicate) {
        result.duplicates.push(status.Name);
        console.log("  Already exists.");
      } else {
        result.created.push({ name: status.Name, response: created.response });
        console.log("  Created.");
      }
    } catch (err) {
      result.failed.push({ name: status.Name, error: err.message });
      console.error(`  FAILED: ${err.message}`);
    }
  }

  fs.writeFileSync(resultPath, JSON.stringify(result, null, 2));
  console.log(`Wrote result: ${resultPath}`);
  console.log(`Done. Created ${result.created.length}; already existed ${result.duplicates.length}; failed ${result.failed.length}.`);
  await closeContexts(oldContext, newContext);
}

main().catch((err) => {
  console.error(err.stack || err.message || err);
  process.exit(1);
});
