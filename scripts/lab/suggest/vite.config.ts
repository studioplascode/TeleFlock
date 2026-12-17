// The suggest lab's dev server (setup.sh serves the app with it): the app's config without hot reload, so other
// edits to the working tree never reload the page in the middle of a run, its dependency cache in the lab's
// TMPDIR, so this config never makes the shared node_modules/.vite optimize again. Suggest work needs a host of
// 0.10.0 or newer (`SUGGEST_MIN_HOSTD`); until the release bumps the workspace to 0.10.0, the lab's tf-hostd
// answers suggest.work but reports the version before it, so the lab's page takes the workspace's own version as
// new enough and says so in its console. From 0.10.0 on this changes nothing.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { mergeConfig, type Plugin } from "vite";
import { versionBelow } from "../../../src/features/hosts/version";
import app from "../../../vite.config";

const pkg: unknown = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
const version = pkg && typeof pkg === "object" && "version" in pkg && typeof pkg.version === "string" ? pkg.version : "0.0.0";
const GATE = 'export const SUGGEST_MIN_HOSTD = "0.10.0";';

function preRelease(): Plugin {
  return {
    name: "suggest-lab:pre-release",
    enforce: "pre",
    transform(code, id) {
      if (!versionBelow(version, "0.10.0") || !id.split("?")[0]!.endsWith("/src/features/dispatch/suggest.ts")) return null;
      if (!code.includes(GATE)) throw new Error(`suggest lab: \`${GATE}\` is gone from suggest.ts; update scripts/lab/suggest/vite.config.ts`);
      return code.replace(GATE, `export const SUGGEST_MIN_HOSTD = ${JSON.stringify(version)}; console.info("suggest lab: hosts from ${version} on suggest work (pre-release ${version})");`);
    },
  };
}

export default mergeConfig(app, { cacheDir: `${tmpdir()}/vite`, server: { hmr: false, watch: null }, plugins: [preRelease()] });
