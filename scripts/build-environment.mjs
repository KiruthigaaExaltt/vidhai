import {
  access,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  verifyEcosystemText,
  verifyFrontendApi,
  verifyZip,
} from "./verify-build-package.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendDir = path.join(root, "artifacts", "vidhai-erp");
const backendDir = path.join(root, "artifacts", "api-server");
const outputRoot = path.join(root, "build files");
const environment = process.argv[2];
const clientOnly = process.argv.includes("--client-only");
const serverOnly = process.argv.includes("--server-only");
const checkOnly = process.argv.includes("--check");

if (!["demo", "staging", "prod"].includes(environment)) {
  throw new Error(
    "Usage: node scripts/build-environment.mjs <demo|staging|prod> [--client-only|--server-only|--check]",
  );
}
if (clientOnly && serverOnly)
  throw new Error("Choose either --client-only or --server-only, not both.");

const environmentName = environment === "prod" ? "production" : environment;
const envFileName = `.env.${environmentName}`;
const frontendEnv = path.join(frontendDir, envFileName);
const backendEnv = path.join(backendDir, envFileName);
const label = environment === "prod" ? "production" : environment;
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
// npm script name in the deployment package -> bundled file in dist/scripts.
const MIGRATION_SCRIPTS = {
  "party-ledger:grant": "grant-party-ledger",
  "groups:seed": "seed-account-groups",
  "bulk:migrate": "migrate-bulk-payments",
  "bulk:rollback": "rollback-bulk-payments",
  "openings:convert": "convert-openings",
  "contacts:link": "link-party-contacts",
  "balances:recalc": "recalc-account-balances",
  remap: "remap-accounts",
  "account:rename": "rename-account",
  "uploads:move": "move-uploads",
};
const { apiOrigin: frontendApiOrigin } = await frontendBuildConfig();

function parseEnvFile(contents) {
  return Object.fromEntries(
    contents
      .split(/\r?\n/)
      .filter(
        (line) =>
          line.trim() && !line.trim().startsWith("#") && line.includes("="),
      )
      .map((line) => {
        const i = line.indexOf("=");
        return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
      }),
  );
}

function requireEnvValue(values, name) {
  if (!values[name]) throw new Error(`${envFileName}: ${name} is required`);
  return values[name];
}

function requirePositiveInteger(values, name) {
  const raw = requireEnvValue(values, name);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${envFileName}: ${name} must be a positive integer`);
  return value;
}

async function exists(file) {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function requireFile(file, purpose) {
  if (!(await exists(file)))
    throw new Error(`${purpose} is missing: ${path.relative(root, file)}`);
}

async function frontendBuildConfig() {
  const values = parseEnvFile(await readFile(frontendEnv, "utf8"));
  if (!values.BASE_PATH?.startsWith("/") || !values.BASE_PATH.endsWith("/"))
    throw new Error(`${envFileName}: BASE_PATH must start and end with /`);
  const raw = values.VITE_API_BASE;
  if (["demo", "staging", "prod"].includes(environment) && !raw)
    throw new Error(
      `${envFileName}: VITE_API_BASE is required so deployed API calls do not fall through to SPA index.html`,
    );
  const backendValues = parseEnvFile(await readFile(backendEnv, "utf8"));
  validateBackendEnv(backendValues);
  const corsRaw =
    backendValues.CORS_ALLOWED_ORIGINS || backendValues.CORS_ORIGIN;
  if (["demo", "staging", "prod"].includes(environment) && !corsRaw)
    throw new Error(`${envFileName}: backend CORS_ALLOWED_ORIGINS is required`);
  for (const origin of String(corsRaw || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)) {
    let corsUrl;
    try {
      corsUrl = new URL(origin);
    } catch {
      throw new Error(`${envFileName}: invalid CORS origin ${origin}`);
    }
    if (
      !["http:", "https:"].includes(corsUrl.protocol) ||
      corsUrl.origin !== origin.replace(/\/$/, "")
    )
      throw new Error(`${envFileName}: CORS origins must not contain paths`);
  }
  if (!raw) return { apiOrigin: null };
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      `${envFileName}: VITE_API_BASE must be an absolute HTTP(S) URL`,
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new Error(
      `${envFileName}: VITE_API_BASE must contain only the API origin, without /api or another path`,
    );
  return { apiOrigin: url.origin };
}

function validateBackendEnv(values) {
  for (const name of [
    "MONGODB_URI",
    "SESSION_SECRET",
    "PORT",
    "UPLOAD_ROOT",
    "JWT_ACCESS_SECRET",
    "JWT_REFRESH_SECRET",
    "JWT_ACCESS_EXPIRY",
    "JWT_REFRESH_EXPIRY",
    "JWT_REFRESH_COOKIE_MAX_AGE_MS",
    "SESSION_COOKIE_MAX_AGE_MS",
  ])
    requireEnvValue(values, name);

  requirePositiveInteger(values, "PORT");
  requirePositiveInteger(values, "JWT_REFRESH_COOKIE_MAX_AGE_MS");
  requirePositiveInteger(values, "SESSION_COOKIE_MAX_AGE_MS");

  if (environment === "prod" && values.NODE_ENV !== "production")
    throw new Error(`${envFileName}: NODE_ENV must be production`);

  for (const name of ["SESSION_SECRET", "JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET"])
    if (values[name].length < 32)
      throw new Error(`${envFileName}: ${name} must be at least 32 characters`);

  if (values.JWT_ACCESS_SECRET === values.JWT_REFRESH_SECRET)
    throw new Error(
      `${envFileName}: JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different`,
    );

  const sameSite = values.JWT_COOKIE_SAME_SITE || "lax";
  if (!["lax", "strict", "none"].includes(sameSite))
    throw new Error(
      `${envFileName}: JWT_COOKIE_SAME_SITE must be lax, strict, or none`,
    );
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const isWindowsCommand =
      process.platform === "win32" && command.toLowerCase().endsWith(".cmd");
    const executable = isWindowsCommand ? process.env.ComSpec || "cmd.exe" : command;
    const executableArgs = isWindowsCommand
      ? ["/d", "/s", "/c", command, ...args]
      : args;
    const child = spawn(executable, executableArgs, {
      cwd: options.cwd ?? root,
      stdio: "inherit",
      env: { ...process.env, ...options.env },
      shell: options.shell ?? false,
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited with code ${code}`)),
    );
  });
}

async function nextPackage(prefix) {
  await mkdir(outputRoot, { recursive: true });
  const pattern = new RegExp(
    `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)$`,
  );
  const entries = await readdir(outputRoot, { withFileTypes: true });
  const highest = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name.match(pattern))
    .filter(Boolean)
    .reduce((max, match) => Math.max(max, Number(match[1])), 0);
  const name = `${prefix}-${highest + 1}`;
  return {
    name,
    directory: path.join(outputRoot, name),
    zip: path.join(outputRoot, `${name}.zip`),
    number: highest + 1,
  };
}

async function zipDirectory(directory, destination) {
  await rm(destination, { force: true });
  if (process.platform === "win32") {
    const quote = (value) => value.replaceAll("'", "''");
    const command = `$items=Get-ChildItem -LiteralPath '${quote(directory)}' -Force; Compress-Archive -Path $items.FullName -DestinationPath '${quote(destination)}' -Force`;
    await run("powershell.exe", ["-NoProfile", "-Command", command], {
      shell: false,
    });
  } else {
    await run("zip", ["-rq", destination, "."], { cwd: directory });
  }
}

// Source maps are for local debugging only; hosting never needs them.
const withoutSourceMaps = (file) => !file.endsWith(".map");

async function packageFrontend() {
  const source = path.join(frontendDir, "dist", "public");
  await requireFile(path.join(source, "index.html"), "Compiled frontend");
  const target = await nextPackage(`vidhai-frontend-${environment}-build`);
  await mkdir(target.directory, { recursive: false });
  await cp(source, target.directory, { recursive: true, filter: withoutSourceMaps });
  const readme = `# Vidhai ERP frontend\n\nEnvironment: ${label}\nBuild: ${target.number}\nGenerated: ${new Date().toISOString()}\nAPI origin: ${frontendApiOrigin ?? "same-origin /api proxy"}\n\nExtract this archive directly into an empty web-server document root. The archive root contains \`index.html\`, \`assets/\`, and \`sw.js\`; do not place them inside another \`public/\` folder. Remove the previous release first because extracting over existing files can cause hosting panels to create \`_copy\` filenames.\n`;
  await writeFile(path.join(target.directory, "README.md"), readme);
  await zipDirectory(target.directory, target.zip);
  if (frontendApiOrigin)
    await verifyFrontendApi(target.directory, frontendApiOrigin);
  await verifyZip(target.zip, "frontend", environment);
  console.log(
    `Created ${path.relative(root, target.directory)} and ${path.relative(root, target.zip)}`,
  );
}

async function packageBackend() {
  const source = path.join(backendDir, "dist");
  await requireFile(path.join(source, "index.mjs"), "Compiled backend");
  const target = await nextPackage(`vidhai-backend-${environment}-build`);
  await mkdir(target.directory, { recursive: false });
  await cp(source, path.join(target.directory, "dist"), { recursive: true, filter: withoutSourceMaps });
  await copyFile(backendEnv, path.join(target.directory, envFileName));
  // Only the empty uploads folder ships. Files uploaded on this machine stay
  // here; the server keeps its own under UPLOAD_ROOT.
  const packagedUploads = path.join(target.directory, "uploads");
  await mkdir(packagedUploads, { recursive: true });
  await writeFile(path.join(packagedUploads, ".gitkeep"), "");
  const ecosystem = `module.exports = {
  apps: [{
    name: "vidhai-api-server",
    cwd: __dirname,
    script: "./dist/index.mjs",
    interpreter: "node",
    node_args: "--env-file=${envFileName} --enable-source-maps",
    instances: 1,
    exec_mode: "fork",
    autorestart: true,
    watch: false,
    max_memory_restart: "1G",
    time: true,
    env: { NODE_ENV: "${label}" }
  }]
};
`;
  await writeFile(
    path.join(target.directory, "ecosystem.config.cjs"),
    ecosystem,
  );
  verifyEcosystemText(ecosystem, environmentName);
  const sourcePackage = JSON.parse(
    await readFile(path.join(backendDir, "package.json"), "utf8"),
  );
  const seedCommand = `node --env-file=${envFileName} --enable-source-maps ./dist/seed-data.mjs`;
  // Migration scripts bundled by artifacts/api-server/build.mjs. Each one is a
  // dry run unless given "-- --apply" (see the script's header for options).
  const migrationCommands = Object.fromEntries(
    Object.entries(MIGRATION_SCRIPTS).map(([command, file]) => [
      command,
      `node --env-file=${envFileName} ./dist/scripts/${file}.mjs`,
    ]),
  );
  for (const file of Object.values(MIGRATION_SCRIPTS))
    await requireFile(path.join(source, "scripts", `${file}.mjs`), `Migration script ${file}`);
  const runtimePackage = {
    name: "vidhai-api-server",
    version: sourcePackage.version,
    private: true,
    type: "module",
    main: "./dist/index.mjs",
    scripts: {
      start: `node --env-file=${envFileName} --enable-source-maps ./dist/index.mjs`,
      "data:seed": `${seedCommand} seed --confirm-production`,
      "data:clear": `${seedCommand} clear --confirm-production`,
      [`${environmentName}:data:seed`]: `${seedCommand} seed --confirm-production`,
      [`${environmentName}:data:clear`]: `${seedCommand} clear --confirm-production`,
      ...migrationCommands,
    },
    engines: { node: ">=20.19.0" },
  };
  await writeFile(
    path.join(target.directory, "package.json"),
    `${JSON.stringify(runtimePackage, null, 2)}\n`,
  );
  const readme = `# Vidhai ERP API\n\nEnvironment: ${label}\nBuild: ${target.number}\nGenerated: ${new Date().toISOString()}\n\nStart with \`npm start\` or \`pm2 start ecosystem.config.cjs\`. The runtime configuration is loaded from \`${envFileName}\`. Protect that file because it may contain secrets. Keep the \`uploads/\` directory persistent between deployments.\n\nFrom this extracted backend directory, seed the configured database with \`npm run data:seed\`. Remove only the seeded dataset with \`npm run data:clear\`. Both commands load \`${envFileName}\`.\n\n## Data migration scripts\n\nBack up the database first (mongodump). Run from this directory; each is a dry run unless you add \`-- --apply\`: ${Object.keys(MIGRATION_SCRIPTS).map((name) => `\`npm run ${name}\``).join(", ")}.\n`;
  await writeFile(path.join(target.directory, "README.md"), readme);
  await zipDirectory(target.directory, target.zip);
  await verifyZip(target.zip, "backend", environmentName);
  console.log(
    `Created ${path.relative(root, target.directory)} and ${path.relative(root, target.zip)}`,
  );
}

await requireFile(frontendEnv, `${label} frontend environment file`);
await requireFile(backendEnv, `${label} backend environment file`);
if (checkOnly) {
  console.log(`Build configuration OK: ${envFileName}`);
  process.exit(0);
}

if (!serverOnly) {
  await run(pnpm, [
    "--dir",
    "artifacts/vidhai-erp",
    "exec",
    "vite",
    "build",
    "--config",
    "vite.config.ts",
    "--mode",
    environmentName,
  ]);
  for (const name of [".htaccess", "web.config"]) {
    const source = path.join(frontendDir, name);
    if (await exists(source))
      await copyFile(source, path.join(frontendDir, "dist", "public", name));
  }
  await packageFrontend();
}
if (!clientOnly) {
  await run(pnpm, ["--dir", "artifacts/api-server", "run", "build"], {
    env: { NODE_ENV: label },
  });
  await packageBackend();
}
