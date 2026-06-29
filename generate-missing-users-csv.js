const fs = require("fs");
const path = require("path");

const missingUsersPath = path.join(__dirname, "users-missing.json");
const outputPath = path.join(__dirname, "users-missing-import.csv");
const excludedLogins = new Set(["mloew"]);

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

function randomPassword(length = 20) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=+[]{};:,.<>?";
  let password = "";
  for (let i = 0; i < length; i += 1) {
    password += chars[Math.floor(Math.random() * chars.length)];
  }
  return password;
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

const users = JSON.parse(fs.readFileSync(missingUsersPath, "utf8"))
  .map(withParsedName)
  .filter((user) => !excludedLogins.has(clean(user.login || user.username).toLowerCase()));
const rows = users.map((user) => [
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
]);

const csv = [headers, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n");
fs.writeFileSync(outputPath, `${csv}\r\n`);
console.log(`Wrote ${users.length} user(s) to ${outputPath}`);
