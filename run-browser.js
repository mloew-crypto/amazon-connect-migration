/**
 * Run the browser UI script from the terminal.
 *
 * Usage:
 *   node run-browser.js
 *   node run-browser.js "https://....console.aws.amazon.com/connect/.../prompts"
 *
 * Opens Chromium, injects download-prompts-browser.js into the page, then clicks Download on each row.
 */

const path = require("path");
const readline = require("readline");
const { chromium } = require("playwright");

const scriptPath = path.join(__dirname, "download-prompts-browser.js");
const url = process.argv[2];
const delayArg = process.argv.find((a) => a.startsWith("--delay-ms="));
const delayMs = delayArg ? Number(delayArg.split("=")[1]) : 1500;

function waitForEnter(message) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

async function main() {
  const browser = await chromium.launch({ headless: false });
  const page = await browser.newPage();

  if (url) {
    console.log("Opening:", url);
    await page.goto(url, { waitUntil: "domcontentloaded" });
  } else {
    console.log("Opening blank page — navigate to Amazon Connect → Prompts in the browser window.");
    await page.goto("about:blank");
  }

  await waitForEnter("\nWhen the Prompts table is visible, press Enter here to start downloads…\n");

  await page.waitForSelector('picasa-icon-button[data-test-id="download"], picasa-icon-button[icon="picasa-icon-download"]', {
    timeout: 120000,
  });
  await page.addScriptTag({ path: scriptPath });

  const count = await page.evaluate(async (ms) => {
    if (typeof downloadAllConnectPrompts !== "function") {
      throw new Error("Script did not load.");
    }
    window.DELAY_MS_OVERRIDE = ms;
    await downloadAllConnectPrompts();
    return document.querySelectorAll('picasa-icon-button[data-test-id="download"]').length;
  }, delayMs);

  console.log(`Triggered downloads for ${count} row(s). Check your Downloads folder.`);
  await waitForEnter("Press Enter to close the browser…\n");
  await browser.close();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
