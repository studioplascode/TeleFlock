import { registerBrowserPageOverlay, registerBrowserToolbarItem } from "@/features/browser/observe";
import { CaptureLayer, SendToAgentButton } from "./BrowserSend";
import { LeftPreviewBar } from "./LeftPreviewBar";

/*
 * Send what you see in the TeleFlock Browser (docs/architecture.md §6.37). Imported by the browser
 * panel: Send to agent joins its toolbar on an agent's preview, the capture's freeze its page, and
 * a preview tab's page that tried to leave the tunnel's origin gets the bar saying where.
 */

registerBrowserToolbarItem("sendWhatYouSee", SendToAgentButton);
// The bar first: a capture's freeze covers it while the user marks.
registerBrowserPageOverlay("previewLeft", LeftPreviewBar);
registerBrowserPageOverlay("sendWhatYouSee", CaptureLayer);
