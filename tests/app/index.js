// Node 22 runs a folder given to --test as a module, so this loads every test file in it.
import { readdirSync } from "node:fs";

for (const f of readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".test.js")).sort()) {
  await import(new URL(f, import.meta.url));
}
