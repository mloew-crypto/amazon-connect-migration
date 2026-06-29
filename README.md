# Amazon Connect migration tools

Playwright/API automation for Amazon Connect migration tasks, including prompts,
flows, users, queues, Quick Connects, and Agent Statuses.

---

## Export contact flows

Use this for the Amazon Connect **Flows** table. It opens each blue flow link,
uses the flow editor's Save/Actions menu, clicks **Export**, and saves the
download to the folder you choose.

```powershell
cd "amazon-connect-migration"
.\run-export-flows.ps1 -OutputDir "C:\Downloads\connect-flows"
```

Optional: start at a specific Connect URL:

```powershell
.\run-export-flows.ps1 -OutputDir "C:\Downloads\connect-flows" -Url "https://us-east-1.console.aws.amazon.com/connect/v2/app/..."
```

If you want to test on just a few flows first:

```powershell
.\run-export-flows.ps1 -OutputDir "C:\Downloads\connect-flows" -Limit 3
```

What happens:

1. Chromium opens with a persistent Playwright profile.
2. Log in and open **Amazon Connect → Flows**.
3. Press **Enter** in the terminal.
4. The script exports visible flows, advances pages when it can, and saves files.

---

## Migrate Quick Connects

Use this when the old and new Amazon Connect instances are in different AWS
accounts. The script opens two separate Chromium profiles so both accounts can
stay logged in at the same time.

```powershell
cd "amazon-connect-migration"
.\run-migrate-quick-connects.ps1 -Limit 3
```

Workflow:

1. In the **OLD** browser window, log in and open the source **Quick Connects** table.
2. In the **NEW** browser window, log in and open the target **Quick Connects** table.
3. Press **Enter** in the terminal.
4. The script reads old Quick Connects, writes `quick-connects-export.json`, then creates them in the new account.

Recommended first pass:

```powershell
.\run-migrate-quick-connects.ps1 -ExportOnly
```

Then inspect `quick-connects-export.json`. If destination queues/users/contact flows
look correct, test a few creates:

```powershell
.\run-migrate-quick-connects.ps1 -Limit 3
```

Important: for queue/user Quick Connects, the destination queue/user and contact
flow must already exist in the new instance with matching visible names.

---

## Run from terminal (recommended)

```powershell
cd "amazon-connect-migration"
.\run-download-prompts.ps1
```

Or with npm:

```powershell
cd scripts\amazon-connect
npm install
npx playwright install chromium
npm run download
```

Optional: pass the Prompts page URL:

```powershell
.\run-download-prompts.ps1 -Url "https://us-east-1.console.aws.amazon.com/connect/v2/app/instances/YOUR-ID/..."
```

**What happens:**
1. Chromium opens
2. Log in / go to **Prompts** if needed
3. Press **Enter** in the terminal
4. The script injects `download-prompts-browser.js` and clicks every Download button

---

## Run inside the browser (no terminal)

You **cannot** type a file path in the DevTools console — the browser blocks that.

**Option A — Copy/paste once**
1. Open `download-prompts-browser.js` in Cursor
2. Ctrl+A, Ctrl+C
3. On the Prompts page: F12 → Console → Ctrl+V → Enter

**Option B — DevTools Snippet (save once, run anytime)**
1. F12 → **Sources** → **Snippets** → **+ New snippet**
2. Name it `download-prompts`, paste the file contents, Ctrl+S
3. Later: right-click snippet → **Run**, or select it and Ctrl+Enter

**Option C — Clipboard helper**

```powershell
Get-Content "scripts\amazon-connect\download-prompts-browser.js" | Set-Clipboard
```

Then F12 → Console → Ctrl+V → Enter on the Prompts page.

---

## Python + AWS API

Only if you want API access instead of UI clicks. See `download_connect_prompts.py`.
