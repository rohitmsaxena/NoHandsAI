import {randomUUID} from "node:crypto";
import {EventEmitter} from "node:events";
import {type Session, type WebContents, WebContentsView} from "electron";
import {type GroupColor, groupColors, type PageDialog, type TabGroupInfo, type TabInfo} from "../../shared/types.ts";
import {homeUrl, isWebUrl, parseAddress} from "./address.ts";

export type Tab = {
    readonly id: string,
    readonly view: WebContentsView,
    /** The group this tab is in. Tabs of a group are always next to each other */
    groupId: string | null,
    title: string,
    /** Address being loaded, shown until the page commits */
    pendingUrl: string | null,
    favicon?: string,
    isFullscreen: boolean,
    /** Set while loading an address whose https was a guess */
    httpFallback: string | null,
    /** The message the page is waiting on, and how to answer it */
    dialog: (PageDialog & {answer(accept: boolean): void}) | null
};

/** How Electron hands over a page's alert or confirm. It isn't in Electron's documentation. Electron has no prompt at all */
type DialogRequest = {frame?: {url?: string}, dialogType?: string, messageText?: string};
type DialogEvents = {
    listenerCount(name: string): number,
    removeAllListeners(name: string): void,
    on(name: "-run-dialog", listener: (info: DialogRequest, callback: (accept: boolean) => void) => void): void,
    on(name: "-cancel-dialogs", listener: () => void): void
};

const maxDialogText = 2000;

/** Where a new tab goes: in a group, and after which tab */
type Placement = {groupId?: string | null, after?: Tab | null};

/** Enough of the open tabs to bring them back after a restart */
export type SessionSnapshot = {
    tabs: Array<{url: string, title: string, groupId: string | null}>,
    groups: TabGroupInfo[],
    active: number
};

const maxClosedTabs = 25;

type TabEvents = {
    /** Something shown in the toolbar changed */
    change: [],
    /** Another tab is showing, or a tab went full screen */
    layout: [],
    /** A tab was added, before it loads anything */
    created: [tab: Tab],
    /** A page opened a new foreground tab */
    popup: [tab: Tab, opener: Tab],
    closed: [tab: Tab],
    empty: []
};

/** Failures to connect at all. Certificate errors are left out, so they never cause a downgrade to http */
const connectionErrors = new Set([-7, -100, -101, -102, -104, -107, -109, -118, -324]);
const abortedError = -3;
const maxGroupName = 60;

export class Tabs extends EventEmitter<TabEvents> {
    private readonly session: Session;
    private readonly openExternal: (url: string) => Promise<void>;
    private tabs: Tab[] = [];
    private groupList: TabGroupInfo[] = [];
    private closedTabs: Array<{url: string, groupId: string | null}> = [];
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

    public get groups(): readonly TabGroupInfo[] {
        return this.groupList;
    }

    public get canReopen() {
        return this.closedTabs.length > 0;
    }

    public get(tabId: string | null) {
        return this.tabs.find((tab) => tab.id === tabId) ?? null;
    }

    public getGroup(groupId: string | null) {
        return this.groupList.find((group) => group.id === groupId) ?? null;
    }

    public tabsIn(groupId: string) {
        return this.tabs.filter((tab) => tab.groupId === groupId);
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
            agentActive,
            groupId: tab.groupId,
            dialog: tab.dialog == null ? null : {kind: tab.dialog.kind, origin: tab.dialog.origin, message: tab.dialog.message}
        };
    }

    public urlOf(tab: Tab) {
        return tab.pendingUrl ?? tab.view.webContents.getURL();
    }

    public create(address: string = homeUrl, {background = false, ...placement}: {background?: boolean} & Placement = {}) {
        const view = new WebContentsView({webPreferences: this.webPreferences()});
        const tab = this.add(view, background, placement);
        this.navigate(tab, address);
        return tab;
    }

    public close(tabId: string) {
        const index = this.tabs.findIndex((tab) => tab.id === tabId);
        const tab = this.tabs[index];
        if (tab == null)
            return;

        const url = this.urlOf(tab);
        if (isWebUrl(url) && url !== "about:blank")
            this.closedTabs = [...this.closedTabs, {url, groupId: tab.groupId}].slice(-maxClosedTabs);

        this.tabs = this.tabs.filter((item) => item !== tab);
        this.dropEmptyGroups();
        if (this.activeId === tabId) {
            // The nearest tab that can be seen: the one that took this one's place, or else the one before it
            const next = this.tabs.slice(index).find((item) => this.isShown(item)) ??
                this.tabs.slice(0, index).findLast((item) => this.isShown(item)) ?? this.tabs[index] ?? this.tabs[index - 1];
            this.activeId = next?.id ?? null;
            if (next != null)
                this.expand(next);
        }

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

        this.leave(tab);
        this.activeId = tabId;
        this.expand(tab);
        this.emit("layout");
        this.emit("change");
        tab.view.webContents.focus();
    }

    /** Goes to the next or previous tab, passing over the ones in collapsed groups */
    public cycle(step: 1 | -1) {
        const shown = this.tabs.filter((tab) => this.isShown(tab) || tab.id === this.activeId);
        const index = shown.findIndex((tab) => tab.id === this.activeId);
        const next = shown[(index + step + shown.length) % shown.length];
        if (next != null)
            this.activate(next.id);
    }

    /** Activates a tab by its place among the ones that can be seen. The last place is the last tab, as in other browsers */
    public activateAt(place: number, isLast = false) {
        const shown = this.tabs.filter((tab) => this.isShown(tab));
        const tab = isLast ? shown.at(-1) : shown[place];
        if (tab != null)
            this.activate(tab.id);
    }

    public answerDialog(tabId: string, accept: boolean) {
        this.get(tabId)?.dialog?.answer(accept);
    }

    public reopenClosed() {
        const closed = this.closedTabs.at(-1);
        if (closed == null)
            return null;

        this.closedTabs = this.closedTabs.slice(0, -1);
        return this.create(closed.url, {groupId: this.getGroup(closed.groupId)?.id ?? null});
    }

    /** Puts tabs in a group. Without a group, a new one is made for them */
    public group(tabIds: string[], groupId: string | null = null, name = "") {
        const tabs = tabIds.map((id) => this.get(id)).filter((tab) => tab != null);
        let group = this.getGroup(groupId);
        if (tabs.length === 0 || (groupId != null && group == null))
            return null;

        if (group == null) {
            const used = new Set(this.groupList.map((other) => other.color));
            const color = groupColors.find((option) => option !== "grey" && !used.has(option)) ??
                groupColors[this.groupList.length % groupColors.length]!;
            group = {id: randomUUID(), name: name.slice(0, maxGroupName), color, collapsed: false};
            this.groupList = [...this.groupList, group];
        }

        for (const tab of tabs) {
            if (tab.groupId === group.id)
                continue;

            // A new group starts where its first tab is, but never inside the group that tab came from
            this.place(tab, group.id, this.lastOther(tab));
        }

        this.dropEmptyGroups();
        this.emit("change");
        return group;
    }

    /** Takes a tab out of its group. It moves to just after the group */
    public ungroup(tabId: string) {
        const tab = this.get(tabId);
        if (tab?.groupId == null)
            return;

        this.place(tab, null, this.lastOther(tab));
        this.dropEmptyGroups();
        this.emit("change");
    }

    /** Moves a tab next to another one. It joins that tab's group, or leaves its own when that tab has none */
    public move(tabId: string, targetId: string, side: "before" | "after") {
        const tab = this.get(tabId);
        const target = this.get(targetId);
        if (tab == null || target == null || tab === target)
            return;

        const others = this.tabs.filter((other) => other !== tab);
        tab.groupId = target.groupId;
        this.tabs = others.toSpliced(others.indexOf(target) + (side === "after" ? 1 : 0), 0, tab);
        this.dropEmptyGroups();
        this.emit("change");
    }

    public updateGroup(groupId: string, values: {name?: string, color?: GroupColor, collapsed?: boolean}) {
        const group = this.getGroup(groupId);
        if (group == null)
            return;

        const updated: TabGroupInfo = {
            ...group,
            ...(typeof values.name === "string" ? {name: values.name.slice(0, maxGroupName)} : {}),
            ...(values.color != null && groupColors.includes(values.color) ? {color: values.color} : {}),
            ...(typeof values.collapsed === "boolean" ? {collapsed: values.collapsed} : {})
        };
        this.groupList = this.groupList.map((other) => (other === group ? updated : other));

        // The tab on screen can't be one that's hidden in the tab strip
        if (updated.collapsed && this.active?.groupId === groupId) {
            const index = this.tabs.indexOf(this.active);
            const next = this.tabs.slice(index).find((tab) => this.isShown(tab)) ??
                this.tabs.slice(0, index).findLast((tab) => this.isShown(tab));
            if (next == null)
                this.create();
            else
                this.activate(next.id);
        }

        this.emit("change");
    }

    /** Keeps the tabs and forgets the group */
    public removeGroup(groupId: string) {
        for (const tab of this.tabsIn(groupId))
            tab.groupId = null;

        this.dropEmptyGroups();
        this.emit("change");
    }

    public closeGroup(groupId: string) {
        for (const tab of this.tabsIn(groupId))
            this.close(tab.id);
    }

    public snapshot(): SessionSnapshot {
        return {
            tabs: this.tabs.map((tab) => ({url: this.urlOf(tab), title: tab.title, groupId: tab.groupId})),
            groups: [...this.groupList],
            active: this.tabs.findIndex((tab) => tab.id === this.activeId)
        };
    }

    /** Opens the tabs of an earlier session. Returns false when there was nothing usable to open */
    public restore(saved: unknown) {
        const snapshot = saved as Partial<SessionSnapshot> | null;
        const entries = (Array.isArray(snapshot?.tabs) ? snapshot.tabs : [])
            .filter((entry) => typeof entry?.url === "string" && isWebUrl(entry.url));
        if (entries.length === 0)
            return false;

        const groups = (Array.isArray(snapshot?.groups) ? snapshot.groups : [])
            .filter((group) => typeof group?.id === "string" && typeof group.name === "string" && groupColors.includes(group.color))
            .map(({id, name, color, collapsed}): TabGroupInfo => (
                {id, name: name.slice(0, maxGroupName), color, collapsed: collapsed === true}
            ));
        this.groupList = groups;

        const tabs = entries.map((entry) => {
            const groupId = groups.some((group) => group.id === entry.groupId) ? entry.groupId : null;
            const tab = this.create(entry.url, {background: true, groupId});
            if (typeof entry.title === "string" && entry.title !== "")
                tab.title = entry.title.slice(0, 300);

            return tab;
        });
        this.dropEmptyGroups();
        this.activate((tabs[Number(snapshot?.active)] ?? tabs[0]!).id);
        return true;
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

    /** A page's message is closed when the user goes to another tab, as in other browsers. The page couldn't hold on to it anyway */
    private leave(next: Tab) {
        const previous = this.active;
        if (previous != null && previous !== next)
            previous.dialog?.answer(previous.dialog.kind === "alert");
    }

    /** The last other tab of a tab's group, which is where the tab goes when it leaves */
    private lastOther(tab: Tab) {
        return tab.groupId == null ? null : this.tabs.findLast((other) => other.groupId === tab.groupId && other !== tab) ?? null;
    }

    /**
     * Shows a page's alert and confirm in the toolbar of its own tab. Electron's own version is a system dialog
     * that takes over the whole window on macOS, so one page could keep the user and the agent out of every other tab.
     */
    private watchDialogs(tab: Tab, changed: () => void) {
        const events = tab.view.webContents as unknown as DialogEvents;
        // Without Electron's handler there's nothing to replace, and its own dialogs stay
        if (events.listenerCount("-run-dialog") === 0)
            return;

        events.removeAllListeners("-run-dialog");
        events.on("-run-dialog", (info, callback) => {
            const kind = info.dialogType === "confirm" ? "confirm" : "alert";
            // A page that can't be seen doesn't get to wait for an answer. Chromium moves such a page on by itself
            if (!tab.view.getVisible()) {
                callback(kind === "alert");
                return;
            }

            let origin = "";
            try {
                origin = new URL(info.frame?.url ?? "").host;
            } catch {
                // A frame without a web address, such as about:blank
            }

            // A page can only wait on one message at a time
            tab.dialog?.answer(false);
            const dialog: NonNullable<Tab["dialog"]> = {
                kind,
                origin: origin || "This page",
                message: String(info.messageText ?? "").slice(0, maxDialogText),
                answer: (accept) => {
                    if (tab.dialog !== dialog)
                        return;

                    tab.dialog = null;
                    try {
                        callback(accept);
                    } catch (error) {
                        console.error("Could not answer a page's dialog", error);
                    }

                    changed();
                }
            };
            tab.dialog = dialog;
            changed();
        });
        const forget = () => {
            if (tab.dialog != null) {
                tab.dialog = null;
                changed();
            }
        };
        // The page went away, so nothing waits for an answer any more
        events.on("-cancel-dialogs", forget);
        // The agent's connection to the page closes an open message when it lets go, and doesn't say so
        tab.view.webContents.debugger.on("detach", forget);
        tab.view.webContents.debugger.on("message", (_event, method) => {
            if (method === "Page.javascriptDialogClosed")
                forget();
        });
    }

    private isShown(tab: Tab) {
        return this.getGroup(tab.groupId)?.collapsed !== true;
    }

    private expand(tab: Tab) {
        if (!this.isShown(tab))
            this.groupList = this.groupList.map((group) => (group.id === tab.groupId ? {...group, collapsed: false} : group));
    }

    private dropEmptyGroups() {
        this.groupList = this.groupList.filter((group) => this.tabs.some((tab) => tab.groupId === group.id));
    }

    /** Puts a tab where it belongs: at the end of its group, or after another tab without splitting that tab's group */
    private place(tab: Tab, groupId: string | null, after: Tab | null) {
        const others = this.tabs.filter((other) => other !== tab);
        const lastOf = (id: string | null) => (id == null ? null : others.findLast((other) => other.groupId === id) ?? null);
        const anchor = lastOf(groupId) != null
            ? (after?.groupId === groupId && others.includes(after) ? after : lastOf(groupId))
            : after != null && others.includes(after) ? lastOf(after.groupId) ?? after : null;
        const index = anchor != null ? others.indexOf(anchor) + 1 : this.tabs.includes(tab) ? this.tabs.indexOf(tab) : others.length;

        tab.groupId = groupId;
        this.tabs = others.toSpliced(index, 0, tab);
    }

    private add(view: WebContentsView, background: boolean, {groupId = null, after = null}: Placement = {}) {
        const tab: Tab = {
            id: randomUUID(), view, groupId: null, title: "New tab", pendingUrl: null, isFullscreen: false, httpFallback: null, dialog: null
        };
        view.setBackgroundColor("#ffffff");
        this.watch(tab);
        this.emit("created", tab);

        // A tab opened in the background sits next to the one it came from
        const opener = after ?? (background ? this.active : null);
        this.place(tab, this.getGroup(groupId)?.id ?? null, opener);

        if (!background || this.activeId == null) {
            this.leave(tab);
            this.activeId = tab.id;
            this.expand(tab);
        }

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

        this.watchDialogs(tab, changed);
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
                    // A page behind the current tab can't push its new tab in front of the user.
                    // The new tab sits after the one that opened it, and in the same group
                    const popupTab = this.add(popup, wantsBackground || this.activeId !== tab.id, {groupId: tab.groupId, after: tab});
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
