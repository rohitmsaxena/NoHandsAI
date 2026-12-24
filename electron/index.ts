import path from "node:path";
import {pathToFileURL} from "node:url";
import {app} from "electron";
import {startIpc} from "./ipc.ts";
import {setupMenu} from "./menu.ts";
import {BrowserWindow} from "./window.ts";

const devServerUrl = app.isPackaged ? undefined : process.env["VITE_DEV_SERVER_URL"];
let window: BrowserWindow | null = null;

function rendererUrl(page: "index" | "sidebar") {
    return devServerUrl != null
        ? new URL(`${page}.html`, devServerUrl).href
        : pathToFileURL(path.join(import.meta.dirname, "..", "dist", `${page}.html`)).href;
}

const currentWindow = () => (window == null || window.closed ? null : window);

function openWindow() {
    const open = currentWindow();
    if (open != null)
        open.focus();
    else
        window = new BrowserWindow(rendererUrl);
}

// Two copies would overwrite each other's bookmarks and settings
if (!app.requestSingleInstanceLock())
    app.quit();
else {
    app.on("second-instance", openWindow);
    app.on("activate", openWindow);
    app.on("window-all-closed", () => {
        if (process.platform !== "darwin")
            app.quit();
    });
    app.on("web-contents-created", (_event, contents) => {
        // Nothing here uses <webview>, so a page that tries to add one is up to no good
        contents.on("will-attach-webview", (event) => event.preventDefault());
    });

    app.whenReady()
        .then(() => {
            startIpc();
            setupMenu(currentWindow, openWindow);
            openWindow();
        })
        .catch((error) => {
            console.error("Could not start", error);
            app.quit();
        });
}
