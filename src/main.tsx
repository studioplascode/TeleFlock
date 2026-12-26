import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/design/styles/index.css";
import { App } from "@/app/App";
import { startCore, startDrafts, startDraftSweep } from "@/core";
import { applyInitialMotionAttribute, isAndroid, isTauri, startTheme } from "@/design";
import { resumeInterruptedNaming } from "@/features/dispatch/store";
import { startOutbox } from "@/features/session/composer/outbox";
import { installFieldUndo } from "@/features/shell/fieldUndo";
import { guardStrayFileDrops } from "@/features/shell/fileDrops";
import { guardNativeMenu } from "@/features/shell/nativeMenu";
// Browser recordings attached to composer drafts come back after a restart (before drafts load).
import "@/features/recording/register";

applyInitialMotionAttribute();
// The theme's <style> lands after the app's styles before anything renders (no flash of the default).
startTheme({ owner: true });
startCore();
// This page writes the drafts (Quick capture only reads them) and answers the shell's flush requests.
startDrafts();
startDraftSweep();
// Messages an earlier run couldn't send are offered again (never sent by themselves).
startOutbox();
// Dispatch entries a reload caught mid-"Naming…" go out without waiting for Dispatch to be opened.
resumeInterruptedNaming();
// A file dropped outside a drop zone never replaces the app (the webview would open it).
guardStrayFileDrops();
// A right-click where the app has no menu shows none, instead of the browser's Back, Refresh and Save as.
if (isTauri() && !isAndroid && !import.meta.env.DEV) guardNativeMenu();
// Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (Ctrl+Y) in every text field (WebKitGTK binds no key to undo).
installFieldUndo();

const root = document.getElementById("root");
if (!root) throw new Error("#root missing from index.html");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
