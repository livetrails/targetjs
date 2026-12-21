import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { name, version } = JSON.parse(readFileSync("package.json", "utf8"));
const npm = (cwd, ...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd, stdio: "inherit"
});

const dir = mkdtempSync(join(tmpdir(), "targetj-consumer-"));
try {
  // Run the real prepack lifecycle, then resolve imports outside the repository.
  npm(process.cwd(), "pack", "--foreground-scripts", "--pack-destination", dir);
  // Only the TypeScript consumer examples and their config belong in the temporary project.
  for (const file of readdirSync("test")) {
    if (file === "tsconfig.json" || file.endsWith(".mts")) {
      copyFileSync(join("test", file), join(dir, file));
    }
  }
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
  npm(dir, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-package-lock", `./${name}-${version}.tgz`);

  const names = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import TargetJS, * as api from "targetj";
    const names = Object.keys(api).filter(key => key !== "default");
    assert.deepEqual(Object.keys(TargetJS).sort(), names.sort());
    for (const key of names) assert.equal(TargetJS[key], api[key], key);
    assert.equal(typeof api.App, "function");
    assert.equal(typeof api.TModel.prototype.activateChild, "function");
    console.log(JSON.stringify(names));
  `], { cwd: dir, encoding: "utf8" }));

  const browser = await import("../src/index.js");
  assert.deepEqual(names, Object.keys(browser).sort(), "Browser and package exports differ");

  // Check both directions so declarations cannot advertise missing runtime values.
  const union = names.map(name => JSON.stringify(name)).join(" | ");
  writeFileSync(join(dir, "exports.mts"), `
    import TargetJS, * as api from "targetj";
    type Runtime = ${union};
    type Named = Exclude<keyof typeof api, "default">;
    type Default = keyof typeof TargetJS;
    type AssertNever<T extends never> = T;
    type Missing = AssertNever<Exclude<Runtime, Named & Default>>;
    type Extra = AssertNever<Exclude<Named | Default, Runtime>>;
  `);
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", dir], { stdio: "inherit" });
  console.log(`Installed consumer and ${names.length} runtime exports passed.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
