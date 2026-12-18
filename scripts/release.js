// Выпуск всех пакетов ядра одной версией — корневой из package.json (https://aom.js.org/publishing/).
// `--dry-run` — всё то же без публикации и метки git: проверить сборку и состав пакетов.
// `--if-needed` — версия уже выпущена: не ошибка, а «выпускать нечего» (`bun release:git`, его зовёт .github/workflows/release.yml).
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const packages = require("./packages");
const { staleWorkspaces } = require("./lock-versions");
const { version } = require("../package.json");

const dryRun = process.argv.includes("--dry-run");
const ifNeeded = process.argv.includes("--if-needed");
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
const out = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const nameOf = (dir) => `@aom-js/${path.basename(dir)}`;

if (!dryRun && out("git", ["status", "--porcelain"])) {
  throw new Error("рабочее дерево не чистое: выпуск — только из закоммиченного состояния");
}

// уже выпущенные этой версией пропускаем: так повторный запуск дотягивает прерванный выпуск
const published = (dir) => {
  try {
    return out("npm", ["view", `${nameOf(dir)}@${version}`, "version"]) === version;
  } catch {
    return false; // пакета ещё нет в npm
  }
};
const pending = packages.filter((dir) => !published(dir));
if (!pending.length) {
  const message = `${version} уже выпущена у всех пакетов`;
  if (!ifNeeded) throw new Error(`${message}: поднимите версию в package.json`);
  console.log(`${message}: выпускать нечего`);
  process.exit(0);
}

const stale = staleWorkspaces(fs.readFileSync(path.join(__dirname, "../bun.lock"), "utf8"), version);
if (stale.length) {
  const list = stale.map(({ name, locked }) => `${name}@${locked}`).join(", ");
  throw new Error(
    `bun.lock отстаёт от ${version}: ${list} — выполните node scripts/prebuild.js && bun install и закоммитьте bun.lock`,
  );
}

run("bunx", ["vitest", "run"]);
run("bun", ["run", "build"]);
run("bunx", ["tsc", "-p", "tsconfig.json", "--noEmit"]);
run("node", ["scripts/lint-ratchet.js"]);

// зависимости — раньше зависящих: пока идёт выпуск, у опубликованного пакета уже есть его зависимости
const order = [];
const visit = (dir) => {
  if (order.includes(dir)) return;
  const { dependencies = {} } = require(path.join(dir, "package.json"));
  Object.keys(dependencies)
    .filter((dep) => dep.startsWith("@aom-js/"))
    .forEach((dep) => visit(path.join(path.dirname(dir), dep.slice("@aom-js/".length))));
  order.push(dir);
};
pending.forEach(visit);

// метка — до публикации: если она уже стоит на другом коммите, git откажет, и одна версия не выйдет из двух
if (!dryRun) run("git", ["push", "origin", `HEAD:refs/tags/v${version}`]);

// без `--tag` npm ставит latest и сам откажет, если в npm уже есть версия выше
const tag = version.includes("-") ? ["--tag", "next"] : [];
const archives = fs.mkdtempSync(path.join(os.tmpdir(), "aom-release-"));
for (const dir of order.filter((dir) => pending.includes(dir))) {
  console.log(`\n${nameOf(dir)}@${version} → npm`);
  // архив собирает bun: он заменяет `workspace:*` на версию; отправляет npm: только он входит без токена
  run("bun", ["pm", "pack", "--quiet", "--destination", archives], dir);
  const archive = path.join(archives, `aom-js-${path.basename(dir)}-${version}.tgz`);
  run("npm", ["publish", archive, "--access", "public", ...tag, ...(dryRun ? ["--dry-run"] : [])]);
}
fs.rmSync(archives, { recursive: true });
