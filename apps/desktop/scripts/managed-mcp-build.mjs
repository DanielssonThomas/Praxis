import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const developmentBuild = "praxis-managed-mcp-development";

async function hashDirectory(host, directory, hash) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await hashDirectory(host, path, hash);
    } else if (entry.isFile()) {
      const contents = await readFile(path);
      hash.update(JSON.stringify([relative(host, path).split(sep).join("/"), contents.length]));
      hash.update(contents);
    } else {
      throw new Error("The staged managed MCP package contains an unsupported entry.");
    }
  }
}

export async function stampManagedMcpPackage(host) {
  const entry = join(host, "app", "dist", "managed-mcp.js");
  const source = await readFile(entry, "utf8");
  if (source.split(developmentBuild).length !== 2) throw new Error("Expected one managed MCP build placeholder.");

  const hash = createHash("sha256").update(JSON.stringify(["praxis-managed-mcp", process.versions.node]));
  for (const group of ["app", "setup", "node_modules"]) await hashDirectory(host, join(host, group), hash);
  const build = hash.digest("hex");
  await writeFile(entry, source.replace(developmentBuild, build));
  await writeFile(join(host, "app", "dist", "managed-mcp-build"), `${build}\n`, { flag: "wx" });
}
