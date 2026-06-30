const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const snapshotPath = path.resolve(valueFor("--snapshot=") || path.join(__dirname, "users-snapshot.json"));
const outputPath = path.resolve(valueFor("--output=") || path.join(__dirname, "users-new-sft-hope.csv"));
const passwordsPath = path.resolve(valueFor("--passwords=") || path.join(__dirname, "users-new-sft-hope-passwords.json"));

function valueFor(prefix) {
  const arg = args.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : "";
}

function clean(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function splitSecurityProfiles(value) {
  const text = clean(value);
  if (!text || text === "-") return [];
  const direct = text.split(/\s*(?:,|\||;|\n)\s*/).map(clean).filter(Boolean);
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
  return /desk/i.test(clean(value)) ? "desk" : "soft";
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

function withParsedName(user) {
  const nameLastFirst = clean(user.raw && user.raw.mapped && user.raw.mapped["name last first"]);
  if ((!user.firstName || !user.lastName) && nameLastFirst.includes(",")) {
    const [lastName, firstName] = nameLastFirst.split(",", 2).map(clean);
    return {
      ...user,
      firstName: user.firstName || firstName,
      lastName: user.lastName || lastName,
    };
  }
  return user;
}

function loadPasswords() {
  if (!fs.existsSync(passwordsPath)) return {};
  const data = JSON.parse(fs.readFileSync(passwordsPath, "utf8"));
  const map = {};
  for (const [login, password] of Object.entries(data)) {
    map[clean(login).toLowerCase()] = password;
  }
  return map;
}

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

const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
const passwords = loadPasswords();
const users = (snapshot.newUsers || []).map(withParsedName).sort((a, b) => {
  return clean(a.login || a.username).localeCompare(clean(b.login || b.username), undefined, { sensitivity: "base" });
});

const rows = users.map((user) => {
  const login = user.login || user.username;
  const password = passwords[clean(login).toLowerCase()] || "";
  return [
    user.firstName,
    user.lastName,
    login,
    password,
    "",
    user.routingProfile,
    splitSecurityProfiles(user.securityProfiles).join("|"),
    "",
    normalizePhoneType(user.phoneType),
    "",
    "",
    /^yes$/i.test(clean(user.raw && user.raw.mapped && user.raw.mapped["persistent connection"])) ? "yes" : "yes",
    normalizeAudioEnhancement(user.raw && user.raw.mapped && user.raw.mapped["audio enhancement"]),
  ];
});

const csv = [headers, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n");
fs.writeFileSync(outputPath, `${csv}\r\n`);
console.log(`Wrote ${users.length} user(s) to ${outputPath}`);
