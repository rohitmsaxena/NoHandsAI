import {randomUUID} from "node:crypto";
import {EventEmitter} from "node:events";
import {type Session, type WebContents, WebContentsView} from "electron";
import {homeUrl, isWebUrl, parseAddress} from "./address.ts";
import type {TabInfo} from "../../shared/types.ts";

export type Tab = {
    readonly id: string,
    readonly view: WebContentsView,
    title: string,
    /** Address being loaded, shown until the page commits */
    pendingUrl: string | null,
    favicon?: string,
    isFullscreen: boolean,
    /** Set while loading an address whose https was a guess */
    httpFallback: string | null
};

type TabEvents = {
    /** Something shown in the toolbar changed */
    change: [],
    /** Another tab is showing, or a tab went full screen */
    layout: [],
    /** A page opened a new foreground tab */
    popup: [tab: Tab, opener: Tab],
    closed: [tab: Tab],
    empty: []
};

/** Failures to connect at all. Certificate errors are left out, so they never cause a downgrade to http */
const connectionErrors = new Set([-7, -100, -101, -102, -104, -107, -109, -118, -324]);
const abortedError = -3;

export class Tabs extends EventEmitter<TabEvents> {
    private readonly session: Session;
    private readonly openExternal: (url: string) => Promise<void>;
    private tabs: Tab[] = [];
    private activeId: string | null = null;

    public constructor(session: Session, openExternal: (url: string) => Promise<void>) {
        super();
        this.session = session;
        this.openExternal = openExternal;
    }

    public get list(): readonly Tab[] {
        return this.tabs;
    }

    public get active() {
        return this.get(this.activeId);
    }

    public get(tabId: string | null) {
        return this.tabs.find((tab) => tab.id === tabId) ?? null;
    }

    public describe(tab: Tab, agentActive = false): TabInfo {
        const contents = tab.view.webContents;
        return {
            id: tab.id,
            url: this.urlOf(tab),
            title: tab.title,
            favicon: tab.favicon,
            isLoading: contents.isLoadingMainFrame(),
            canGoBack: contents.navigationHistory.canGoBack(),
            canGoForward: contents.navigationHistory.canGoForward(),
            agentActive
        };
    }

    public urlOf(tab: Tab) {
        return tab.pendingUrl ?? tab.view.webContents.getURL();
    }

    public create(address: string = homeUrl, {background = false} = {}) {
        const view = new WebContentsView({webPreferences: this.webPreferences()});
        const tab = this.add(view, background);
        this.navigate(tab, address);
        return tab;
    }

    public close(tabId: string) {
        const index = this.tabs.findIndex((tab) => tab.id === tabId);
        const tab = this.tabs[index];
        if (tab == null)
            return;

        this.tabs = this.tabs.filter((item) => item !== tab);
        if (this.activeId === tabId)
            this.activeId = (this.tabs[index] ?? this.tabs[index - 1])?.id ?? null;

        this.emit("closed", tab);

        // Dropping the reference isn't enough: the page would keep running, and keep playing sound
        if (!tab.view.webContents.isDestroyed())
            tab.view.webContents.close();

        this.emit("layout");
        this.emit("change");

        if (this.tabs.length === 0)
            this.emit("empty");
    }

    public activate(tabId: string) {
        const tab = this.get(tabId);
        if (tab == null)
            return;

        this.activeId = tabId;
        this.emit("layout");
        this.emit("change");
        tab.view.webContents.focus();
    }

    public cycle(step: 1 | -1) {
        const index = this.tabs.findIndex((tab) => tab.id === this.activeId);
        const next = this.tabs[(index + step + this.tabs.length) % this.tabs.length];
        if (next != null)
            this.activate(next.id);
    }

    public navigate(tab: Tab, address: string) {
        const parsed = parseAddress(address);
        if (parsed == null)
            return;

        tab.httpFallback = parsed.guessedHttps ? parsed.url.replace(/^https:/, "http:") : null;
        this.load(tab, parsed.url);
    }

    public goBack(tab: Tab) {
        if (tab.view.webContents.navigationHistory.canGoBack())
            tab.view.webContents.navigationHistory.goBack();
    }

    public goForward(tab: Tab) {
        if (tab.view.webContents.navigationHistory.canGoForward())
            tab.view.webContents.navigationHistory.goForward();
    }

    public closeAll() {
        for (const tab of this.tabs) {
            if (!tab.view.webContents.isDestroyed())
                tab.view.webContents.close();
        }

        this.tabs = [];
        this.activeId = null;
    }

    private webPreferences() {
        return {
            session: this.session,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            spellcheck: true
        } as const;
    }

    private load(tab: Tab, url: string) {
        tab.pendingUrl = url;
        this.emit("change");

        // Failures are shown by the did-fail-load handler
        tab.view.webContents.loadURL(url).catch(() => undefined);
    }

    private add(view: WebContentsView, background: boolean) {
        const tab: Tab = {id: randomUUID(), view, title: "New tab", pendingUrl: null, isFullscreen: false, httpFallback: null};
        view.setBackgroundColor("#ffffff");
        this.watch(tab);

        const openerIndex = this.tabs.findIndex((item) => item.id === this.activeId);
        this.tabs = background && openerIndex >= 0
            ? this.tabs.toSpliced(openerIndex + 1, 0, tab)
            : [...this.tabs, tab];

        if (!background || this.activeId == null)
            this.activeId = tab.id;

        this.emit("layout");
        this.emit("change");
        return tab;
    }

    private watch(tab: Tab) {
        const contents = tab.view.webContents;
        const changed = () => {
            if (this.tabs.includes(tab) && !contents.isDestroyed())
                this.emit("change");
        };

        contents.on("page-title-updated", (_event, title) => {
            tab.title = title;
            changed();
        });
        contents.on("page-favicon-updated", (_event, favicons) => {
            tab.favicon = favicons.find((url) => url.startsWith("https:") || url.startsWith("data:image/"));
            changed();
        });
        contents.on("did-start-loading", changed);
        contents.on("did-stop-loading", changed);
        contents.on("did-navigate", (_event, url) => {
            tab.pendingUrl = null;
            tab.favicon = undefined;
            tab.title = contents.getTitle() || url;
            changed();
        });
        contents.on("did-navigate-in-page", changed);
        contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
            if (!isMainFrame)
                return;

            const fallback = tab.httpFallback;
            tab.httpFallback = null;

            if (code === abortedError) {
                // Stopped, or replaced by another navigation or a download
                if (!contents.isLoadingMainFrame())
                    tab.pendingUrl = null;
            } else if (fallback != null && connectionErrors.has(code))
                this.load(tab, fallback);
            else {
                tab.title = "Page didn't load";
                void showLoadError(contents, url, description);
            }

            changed();
        });
        contents.on("did-finish-load", () => {
            tab.httpFallback = null;
        });
        contents.on("render-process-gone", (_event, details) => {
            if (details.reason !== "clean-exit") {
                console.error("A tab crashed", details.reason);
                tab.title = "Page crashed (reload to retry)";
                changed();
            }
        });

        contents.on("enter-html-full-screen", () => {
            tab.isFullscreen = true;
            this.emit("layout");
        });
        contents.on("leave-html-full-screen", () => {
            tab.isFullscreen = false;
            this.emit("layout");
        });
        contents.on("destroyed", () => {
            // For example, a sign-in popup that closed itself
            this.close(tab.id);
        });

        contents.on("will-navigate", (event) => {
            if (!event.isMainFrame || isWebUrl(event.url) || event.url.startsWith("blob:"))
                return;

            event.preventDefault();
            void this.openExternal(event.url);
        });

        contents.setWindowOpenHandler(({url, disposition}) => {
            // An empty address is normal for sign-in popups, which fill it in afterwards
            if (url !== "" && !isWebUrl(url) && !url.startsWith("blob:")) {
                void this.openExternal(url);
                return {action: "deny"};
            }

            return {
                action: "allow",
                outlivesOpener: true,
                // Opens popups as tabs while keeping their link to the page that opened them
                createWindow: (options) => {
                    const popup = new WebContentsView({
                        webPreferences: {...options.webPreferences, ...this.webPreferences()},
                        webContents: (options as {webContents?: WebContents}).webContents
                    });
                    const wantsBackground = disposition === "background-tab";
                    // A page behind the current tab can't push its new tab in front of the user
                    const popupTab = this.add(popup, wantsBackground || this.activeId !== tab.id);
                    if (!wantsBackground)
                        this.emit("popup", popupTab, tab);

                    return popup.webContents;
                }
            };
        });
    }
}

async function showLoadError(contents: WebContents, url: string, description: string) {
    const html = `
        <meta name="color-scheme" content="light dark">
        <div style="font:16px system-ui;max-width:32em;margin:18vh auto;padding:0 24px;line-height:1.5">
            <h1 style="font-size:22px">This page didn't load</h1>
            <p id="address" style="overflow-wrap:anywhere"></p>
            <p id="reason" style="opacity:.6;font-size:14px"></p>
        </div>`;

    try {
        await contents.executeJavaScript(`
            if (location.protocol !== "chrome-error:") throw new Error("Not an error page");
            document.documentElement.innerHTML = ${JSON.stringify(html)};
            document.getElementById("address").textContent = ${JSON.stringify(url)};
            document.getElementById("reason").textContent = ${JSON.stringify(description)};
            void 0;
        `);
    } catch {
        // The tab was closed or moved on
    }
}
