import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function moduleDirectory(metaUrlOrPath) {
  return metaUrlOrPath.startsWith("file:")
    ? path.dirname(fileURLToPath(metaUrlOrPath))
    : path.dirname(metaUrlOrPath);
}

function isWorkspaceRoot(candidate) {
  const packageJsonPath = path.join(candidate, "package.json");
  if (!existsSync(packageJsonPath)) {
    return false;
  }
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return pkg.name === "globalstack-azure";
  } catch {
    return false;
  }
}

export function workspaceRoot(metaUrlOrPath) {
  let current = moduleDirectory(metaUrlOrPath);
  while (true) {
    if (isWorkspaceRoot(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Unable to locate GlobalStack workspace root from ${metaUrlOrPath}`);
    }
    current = parent;
  }
}

export function distPath(root, ...segments) {
  return path.join(root, "dist", ...segments);
}

export function conformanceHistoryPath(root, ...segments) {
  return distPath(root, "conformance-history", ...segments);
}
