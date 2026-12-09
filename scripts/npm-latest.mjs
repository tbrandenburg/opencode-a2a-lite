// Query the exact npm latest dist-tag rather than parse npm's human-readable field output.
// Only validated stable versions may enter diagnostics or version comparisons.
import { execFileSync } from "node:child_process";

const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const [name, candidate] = process.argv.slice(2);
if (!name || !candidate || !stable.test(candidate)) {
  console.error("Invalid candidate release version.");
  process.exit(1);
}

let latest;
try {
  const result = execFileSync(
    "npm",
    ["view", name + "@latest", "version", "--json", "--prefer-online", "--color=false"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 },
  );
  latest = JSON.parse(result);
} catch {
  console.error("Could not read the npm latest version as JSON; publication stopped.");
  process.exit(1);
}
if (typeof latest !== "string" || !stable.test(latest)) {
  console.error("npm latest is missing or not a stable version; publication stopped.");
  process.exit(1);
}

const left = candidate.split(".").map(BigInt);
const right = latest.split(".").map(BigInt);
let relation = "equal";
for (let i = 0; i < 3; i++) {
  if (left[i] === right[i]) continue;
  relation = left[i] > right[i] ? "ahead" : "behind";
  break;
}
console.error(`npm stable channel: candidate ${candidate}, latest ${latest} (${relation}).`);
console.log(relation);
