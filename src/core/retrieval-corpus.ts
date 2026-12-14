import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { rgPath } from "@vscode/ripgrep";
import { isWithin, type VaultPaths } from "./paths.js";

const excluded = [
  ".git", ".obsidian", ".stversions", "*.sync-conflict-*.md", ".trash", ".tmp-*", "_raw", "_attachments", "_system", "_templates",
  "_index.md", "_hot.md", "_log.md", "_contradictions.md",
];

export const retrievalGlobs = ["-g", "*.md", ...excluded.flatMap((name) => ["-g", `!${name}`])];

export function resolveRetrievalNote(paths: VaultPaths, relative: string): string | null {
  const segments = relative.split("/");
  if (
    !relative.endsWith(".md") || relative.includes(".sync-conflict-") || relative.includes("\\") || relative.includes("\0") ||
    segments.some((part) => !part || part.startsWith(".") || excluded.includes(part.toLowerCase()))
  ) return null;
  try {
    const file = paths.resolveExisting(relative);
    const canonical = realpathSync(file);
    // Like ripgrep, never follow aliases to a file or directory through a symlink.
    if (!isWithin(paths.root, canonical) || path.relative(file, canonical) || !lstatSync(file).isFile()) return null;
    return file;
  } catch {
    return null;
  }
}

export function listRetrievalNotes(paths: VaultPaths): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      rgPath, ["--no-config", "--files", "--null", ...retrievalGlobs],
      { cwd: paths.root, maxBuffer: 16 * 1024 * 1024, timeout: 30_000, windowsHide: true },
      (error, stdout) => {
        if (error && error.code !== 1) return reject(error);
        resolve(stdout.split("\0").filter(Boolean).map((file) => file.split(path.sep).join("/")).sort());
      },
    );
  });
}
