/**
 * Recompare Hope users and import users missing from the new environment.
 */

const { spawnSync } = require("child_process");
const path = require("path");

const result = spawnSync(
  process.execPath,
  [
    path.join(__dirname, "migrate-users.js"),
    "--old-url=https://hopescholarship.my.connect.aws/users",
    "--new-url=https://sft-hope.my.connect.aws/users",
    ...process.argv.slice(2),
  ],
  {
    cwd: __dirname,
    stdio: "inherit",
  }
);

process.exit(result.status ?? 1);
