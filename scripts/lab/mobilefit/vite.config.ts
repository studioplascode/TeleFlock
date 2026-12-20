// MobileFit's dev server: the app's config without hot reload, so edits other agents make to the working
// tree never reload a page in the middle of an audit (audit.ts and layout.test.ts serve the app with it). Its
// dependencies are prebundled into a folder of its own: `vite` with the app's config prebundles them for that
// config into node_modules/.vite, and two configs sharing it re-bundle it under each other's running servers.
import { mergeConfig } from "vite";
import app from "../../../vite.config";

export default mergeConfig(app, { cacheDir: "node_modules/.vite-mobilefit", server: { hmr: false, watch: null } });
