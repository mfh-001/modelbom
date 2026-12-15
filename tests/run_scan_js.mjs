// node tests/run_scan_js.mjs <dir> <calendar.json> <today> <days>
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { report } from "../site/scan.mjs";

const [dir, calPath, today, days] = process.argv.slice(2);
const files = [];
const walk = (d) => {
  for (const name of readdirSync(d)) {
    const full = join(d, name);
    if (statSync(full).isDirectory()) walk(full);
    else files.push({ path: relative(dir, full), text: readFileSync(full, "utf8") });
  }
};
walk(dir);
const cal = JSON.parse(readFileSync(calPath, "utf8"));
console.log(JSON.stringify(report(files, cal, Number(days), today)));
