const fs = require("node:fs");
const path = require("node:path");

// Our forks ship as tarballs in apps/mobile/deps and apps/web/deps. A pnpm patch on one is a
// second source of truth that the next tarball silently drops, so changes go to the fork (see
// the README beside each tarball).
const FORK_APPS = ["apps/mobile", "apps/web"];

function forkTarballPatches(patchedDependencies) {
  if (!patchedDependencies) return [];
  const forks = FORK_APPS.flatMap((app) => {
    const manifestPath = path.join(__dirname, app, "package.json");
    // Release staging installs a partial workspace without every app.
    if (!fs.existsSync(manifestPath)) return [];
    const { dependencies = {} } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return Object.keys(dependencies).filter((name) =>
      String(dependencies[name]).startsWith("file:deps/"),
    );
  });
  return Object.keys(patchedDependencies).filter((key) =>
    forks.some((name) => key === name || key.startsWith(`${name}@`)),
  );
}

module.exports = {
  hooks: {
    // Windows still installs Linux x64 packages for WSL, but those packages also
    // register `bin.rg` as an extensionless ELF. pnpm then points node_modules/.bin/rg
    // at that file; cmd/PowerShell/Git Bash ShellExecute it and Windows shows Open With.
    // Drop the Linux package's bin so .bin/rg comes from @cursor/sdk-win32-*.
    readPackage(pkg) {
      if (
        // oxlint-disable-next-line t3code/no-global-process-runtime -- pnpm loads this file before any Effect runtime exists.
        process.platform === "win32" &&
        typeof pkg.name === "string" &&
        pkg.name.startsWith("@cursor/sdk-linux-")
      ) {
        delete pkg.bin;
      }
      return pkg;
    },
    updateConfig(config) {
      const forkPatches = forkTarballPatches(config.patchedDependencies);
      if (forkPatches.length > 0) {
        throw new Error(
          `pnpm-workspace.yaml patches ${forkPatches.join(", ")}, which ships as a fork tarball in ` +
            "an app's deps directory. Change the fork and replace the tarball instead (deps/README.md).",
        );
      }
      // Windows installs need Linux x64 glibc binaries because WSL shares node_modules.
      // Keep other platforms native; release scripts set their own architectures.
      // oxlint-disable-next-line t3code/no-global-process-runtime -- pnpm loads this file before any Effect runtime exists.
      if (process.platform !== "win32") return config;
      return {
        ...config,
        supportedArchitectures: {
          os: ["current", "linux"],
          cpu: ["current", "x64"],
          libc: ["current", "glibc"],
        },
      };
    },
  },
};
