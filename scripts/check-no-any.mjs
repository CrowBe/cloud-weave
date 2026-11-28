import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const violations = [];

async function entries(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function scan(directory) {
  for (const entry of await entries(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await scan(path);
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;

    const source = ts.createSourceFile(path, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${relative(root, path)}:${line + 1}:${character + 1}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

for (const [group, folders] of [["packages", ["src", "tests"]], ["apps", ["src", "tests", "e2e"]]]) {
  for (const entry of await entries(join(root, group))) {
    if (!entry.isDirectory()) continue;
    for (const folder of folders) await scan(join(root, group, entry.name, folder));
  }
}

if (violations.length) {
  console.error(`Explicit any types found:\n${violations.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log("No explicit any types found.");
}
