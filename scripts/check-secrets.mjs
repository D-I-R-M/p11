// Fails if anything that looks like a credential is tracked or about to be committed.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

const PATTERNS = [
  [/rr_live_[A-Za-z0-9]{8,}/, "RailRadar live key"],
  [/AKIA[0-9A-Z]{16}/, "AWS access key id"],
  [/ASIA[0-9A-Z]{16}/, "AWS temporary access key id"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/aws_secret_access_key\s*[=:]\s*\S{20,}/i, "AWS secret access key"],
  [/gh[pousr]_[A-Za-z0-9]{30,}/, "GitHub token"],
  [/(api[_-]?key|secret|token|passw(or)?d)["']?\s*[:=]\s*["'][A-Za-z0-9/+_=-]{24,}["']/i, "hard-coded credential"],
];
const FORBIDDEN_FILES = [/(^|\/)\.env(\.|$)(?!example)/, /(^|\/)samconfig\.toml$/, /\.pem$/, /\.key$/];

let files = [];
try {
  files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split("\n").filter(Boolean);
} catch {
  console.error("check-secrets: not a git repository; skipping");
  process.exit(0);
}

let bad = 0;
for (const f of files) {
  if (!existsSync(f)) continue;
  if (FORBIDDEN_FILES.some((r) => r.test(f)) && !f.endsWith(".env.example")) {
    console.error(`FORBIDDEN FILE: ${f}`);
    bad++;
    continue;
  }
  if (/\.(png|jpg|ico|zip|map)$/.test(f) || f === "package-lock.json" || f.endsWith("page.generated.ts")) continue;
  const text = readFileSync(f, "utf8");
  for (const [re, label] of PATTERNS) {
    const m = re.exec(text);
    if (m) {
      console.error(`${label} in ${f}: ${m[0].slice(0, 6)}…`);
      bad++;
    }
  }
}
if (bad) {
  console.error(`\ncheck-secrets: ${bad} problem(s). Remove them (and rotate any real key that was exposed).`);
  process.exit(1);
}
console.log(`check-secrets: ${files.length} files clean`);
