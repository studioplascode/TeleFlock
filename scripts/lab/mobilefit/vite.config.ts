// MobileFit's dev server: the app's config without hot reload, so edits other agents make to the working
// tree never reload a page in the middle of an audit (audit.ts serves the app with it).
import { mergeConfig } from "vite";
import app from "../../../vite.config";

export default mergeConfig(app, { server: { hmr: false, watch: null } });
