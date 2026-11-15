import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
const root = new URL("../skills/", import.meta.url).pathname;
const files = {};
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else files[relative(root, path)] = await readFile(path, "utf8");
  }
}
await walk(root);
await writeFile(
  new URL("../src/skills.json", import.meta.url),
  JSON.stringify(files),
);
