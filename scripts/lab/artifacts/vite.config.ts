// The artifacts lab's dev server (setup.sh serves the app with it): the app's config without hot reload, so other
// edits to the working tree never reload the page in the middle of drive.ts's form walk, its dependency cache in the
// lab's TMPDIR, so this config never makes the shared node_modules/.vite optimize again.
import { tmpdir } from "node:os";
import { mergeConfig } from "vite";
import app from "../../../vite.config";

export default mergeConfig(app, { cacheDir: `${tmpdir()}/vite`, server: { hmr: false, watch: null } });
