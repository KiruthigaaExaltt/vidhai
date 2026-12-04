/**
 * Moves uploaded files from the folders older releases used into the
 * <module>/<submodule> layout (see LEGACY_UPLOAD_MOVES in
 * artifacts/api-server/src/lib/uploadStorage.ts):
 *
 *   accounts/<org>/<type>/              -> accounts/<type>/
 *   company-profile/<org>/<asset>/      -> settings/company-profile/<asset>/
 *   users/avatars/                      -> settings/user-avatars/
 *   crew/employees/                     -> crew/employee-photos/
 *
 * Only files move; database records keep working because their URLs name an
 * upload area, not a disk folder, and the server also looks in the old
 * folders until this has run.
 *
 *   pnpm --filter @workspace/scripts run development:uploads:move            # dry run
 *   pnpm --filter @workspace/scripts run development:uploads:move -- --apply # move
 *   (staging:uploads:move / production:uploads:move use those .env files)
 *
 * A file whose name already exists in the target is left where it is and
 * reported. Emptied old folders are removed.
 */
import path from "node:path";
import { copyFile, mkdir, readdir, rename, rmdir, stat, unlink } from "node:fs/promises";
import { LEGACY_UPLOAD_MOVES } from "../../artifacts/api-server/src/lib/uploadStorage";

const apply = process.argv.includes("--apply");
const apiDirectory = path.resolve(import.meta.dirname, "../../artifacts/api-server");
const supplied = String(process.env.UPLOAD_ROOT || "").trim();
if (process.env.NODE_ENV === "production" && !supplied) throw new Error("UPLOAD_ROOT is required when NODE_ENV=production");
const configured = supplied || "./uploads";
// A relative UPLOAD_ROOT is relative to the API server, as when it runs.
const uploadRoot = path.normalize(path.isAbsolute(configured) ? configured : path.resolve(apiDirectory, configured));

const isDirectory = async (target: string) => (await stat(target).catch(() => null))?.isDirectory() === true;
const subdirectories = async (target: string) =>
  (await readdir(target, { withFileTypes: true }).catch(() => null) ?? []).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

// Expands a pattern such as ["accounts", ":org", ":name"] to the existing
// folders it matches, remembering what ":name" matched.
async function expand(pattern: string[]): Promise<{ segments: string[]; name?: string }[]> {
  let matches: { segments: string[]; name?: string }[] = [{ segments: [] }];
  for (const part of pattern) {
    const next: typeof matches = [];
    for (const match of matches) {
      const base = path.join(uploadRoot, ...match.segments);
      if (part === ":org" || part === ":name") {
        for (const child of await subdirectories(base)) {
          if (part === ":org" && !/^\d+$/.test(child)) continue;
          next.push({ segments: [...match.segments, child], name: part === ":name" ? child : match.name });
        }
      } else if (await isDirectory(path.join(base, part))) next.push({ segments: [...match.segments, part], name: match.name });
    }
    matches = next;
  }
  return matches;
}

async function moveFile(from: string, to: string) {
  try {
    await rename(from, to);
  } catch (error: any) {
    if (error?.code !== "EXDEV") throw error;
    await copyFile(from, to); // across disks
    await unlink(from);
  }
}

async function main() {
  console.log(`UPLOAD_ROOT: ${uploadRoot}`);
  console.log(apply ? "Moving files." : "Dry run: nothing is changed. Add --apply to move.");
  let moved = 0;
  let conflicts = 0;
  for (const move of LEGACY_UPLOAD_MOVES) {
    for (const source of await expand(move.from)) {
      const targetSegments = move.to.map((part) => (part === ":name" ? String(source.name) : part));
      const sourceDir = path.join(uploadRoot, ...source.segments);
      const targetDir = path.join(uploadRoot, ...targetSegments);
      if (!targetDir.startsWith(`${uploadRoot}${path.sep}`)) throw new Error(`Target escapes UPLOAD_ROOT: ${targetDir}`);
      const files = (await readdir(sourceDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
      if (!files.length) continue;
      console.log(`\n${path.relative(uploadRoot, sourceDir)} -> ${path.relative(uploadRoot, targetDir)}: ${files.length} file(s)`);
      if (apply) await mkdir(targetDir, { recursive: true });
      for (const file of files) {
        const to = path.join(targetDir, file);
        if (await stat(to).catch(() => null)) {
          conflicts += 1;
          console.log(`  kept (name exists in target): ${file}`);
          continue;
        }
        if (apply) await moveFile(path.join(sourceDir, file), to);
        moved += 1;
      }
      // Remove the old folder and its now-empty parents (never the root).
      if (apply) {
        let dir = sourceDir;
        while (dir.startsWith(`${uploadRoot}${path.sep}`) && (await readdir(dir)).length === 0) {
          await rmdir(dir);
          dir = path.dirname(dir);
        }
      }
    }
  }
  console.log(`\n${apply ? "Moved" : "Would move"} ${moved} file(s); ${conflicts} left in place because of a name clash.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
