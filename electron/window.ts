import fs from "node:fs/promises";
import path from "node:path";
import {app, BaseWindow, dialog, net, safeStorage, session, WebContentsView} from "electron";
import {type AttachedFile, type BrowserUiState, providerIds, type Result, type SidebarUiState, type SidebarApi, type ToolbarApi} from "../shared/types.ts";
import {findProblem} from "../shared/workflow.ts";
import {homeUrl, isWebUrl} from "./browser/address.ts";
import {Bookmarks} from "./browser/bookmarks.ts";
import {setupPermissions} from "./browser/permissions.ts";
import {type Tab, Tabs} from "./browser/tabs.ts";
import {AgentCursor} from "./agent/cursor.ts";
import {AgentRunner} from "./agent/runner.ts";
import {AgentSettings, type KeyVault} from "./agent/settings.ts";
import {AgentPage} from "./agent/page.ts";
import {registerUi} from "./ipc.ts";
import {LocalEngine} from "./models/engine.ts";
import {Hub, type Probe} from "./models/hub.ts";
import {ModelLibrary} from "./models/library.ts";
import {WorkflowRunner} from "./workflows/runner.ts";
import {WorkflowStore} from "./workflows/store.ts";

const tabsHeight = 40;
const addressHeight = 46;
const bookmarksHeight = 34;
const sidebarWidth = 380;

const maxFileCharacters = 150_000;
const fetchFromApp = (url: string, options: RequestInit) => net.fetch(url, options);
/** Tests use a stand-in for Hugging Face */
const hubUrl = (!app.isPackaged && process.env["NOHANDS_HUB_URL"]) || "https://huggingface.co";

const probe: Probe = (url, headers) => new Promise((resolve, reject) => {
    const request = net.request({url, headers, redirect: "manual", credentials: "omit"});
    request.on("redirect", (status, _method, location) => {
        resolve({status, location});
        request.abort();
    });
    request.on("response", (response) => {
        resolve({status: response.statusCode, location: null});
        request.abort();
    });
    request.on("error", reject);
    request.end();
});

const vault: KeyVault = {
    async encrypt(text) {
        if (!await isVaultSecure())
            return null;

        return (await safeStorage.encryptStringAsync(text)).toString("base64");
    },
    async decrypt(encrypted) {
        try {
            if (!await isVaultSecure())
                return null;

            const {result} = await safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64"));
            return result;
        } catch (error) {
            console.error("A saved key couldn't be read, so it has to be entered again", error);
            return null;
        }
    }
};

async function isVaultSecure() {
    // Without a keyring, Linux falls back to a fixed password, which protects nothing
    if (process.platform === "linux" && ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()))
        return false;

    return await safeStorage.isAsyncEncryptionAvailable();
}

/** The browser window: the toolbar on top, the agent sidebar on the right, and the tabs in between */
export class BrowserWindow {
    public readonly tabs: Tabs;
    private readonly window: BaseWindow;
    private readonly toolbar: WebContentsView;
    private readonly sidebar: WebContentsView;
    private readonly cursor = new AgentCursor();
    private readonly bookmarks: Bookmarks;
    private readonly settings: AgentSettings;
    private readonly agent: AgentRunner;
    private readonly library: ModelLibrary;
    private readonly engine: LocalEngine;
    private readonly workflows: WorkflowStore;
    private readonly workflowRunner: WorkflowRunner;
    private agentTab: Tab | null = null;
    private isSidebarOpen = true;
    private focusAddressRequest = 0;
    private isClosed = false;
    private sendScheduled = false;

    public constructor(rendererUrl: (page: "index" | "sidebar") => string) {
        const dataPath = app.getPath("userData");
        const webSession = session.fromPartition("persist:web");
        // Some sites turn away anything that isn't a plain Chrome
        webSession.setUserAgent(webSession.getUserAgent().replace(/ (Electron|NoHandsAI|nohandsai)\/\S+/g, ""));
        // The app's own views need no permissions at all
        session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        session.defaultSession.setPermissionCheckHandler(() => false);
        const {openExternal} = setupPermissions(webSession, () => (this.isClosed ? null : this.window));

        this.window = new BaseWindow({width: 1360, height: 860, minWidth: 880, minHeight: 560, title: "NoHandsAI"});
        this.toolbar = this.createUiView();
        this.sidebar = this.createUiView();
        this.bookmarks = new Bookmarks(path.join(dataPath, "bookmarks.json"));
        this.tabs = new Tabs(webSession, openExternal);

        const modelsChanged = () => {
            this.settings.syncDownloaded();
            this.sendState();
        };
        this.library = new ModelLibrary(
            path.join(dataPath, "models"), fetchFromApp, vault, modelsChanged, (getToken) => new Hub(hubUrl, fetchFromApp, probe, getToken)
        );
        this.engine = new LocalEngine((id) => this.library.locate(id), fetchFromApp, modelsChanged);
        this.settings = new AgentSettings(path.join(dataPath, "agent-settings.json"), vault, fetchFromApp, {
            list: () => this.library.installed.map((model) => model.id),
            isReady: () => this.engine.isInstalled,
            use: (model, signal, request) => this.engine.use(model, signal, request)
        }, () => this.sendState());
        const agentBrowser = this.createAgentBrowser();
        this.agent = new AgentRunner(this.settings, agentBrowser, () => this.sendState());
        this.workflows = new WorkflowStore(path.join(dataPath, "workflows.json"));
        this.workflowRunner = new WorkflowRunner(this.settings, agentBrowser, () => this.captureActivePage(), () => this.sendState());

        this.window.contentView.addChildView(this.toolbar);
        this.window.contentView.addChildView(this.sidebar);
        this.window.contentView.addChildView(this.cursor.view);
        registerUi(this.toolbar.webContents, this.createToolbarApi());
        registerUi(this.sidebar.webContents, this.createSidebarApi());

        this.tabs.on("change", () => this.sendState());
        this.tabs.on("layout", () => this.arrange());
        this.tabs.on("popup", (tab, opener) => {
            this.agent.followPopup(tab, opener);
            this.workflowRunner.followPopup(tab, opener);
        });
        this.tabs.on("closed", (tab) => {
            this.window.contentView.removeChildView(tab.view);
            this.agent.tabClosed(tab);
            this.workflowRunner.tabClosed(tab);
            if (this.agentTab === tab)
                this.agentTab = null;
        });
        this.tabs.on("empty", () => this.window.close());
        this.window.on("resize", () => this.layout());
        this.window.on("closed", () => this.dispose());

        this.toolbar.webContents.loadURL(rendererUrl("index")).catch((error) => console.error("Could not load the toolbar", error));
        this.sidebar.webContents.loadURL(rendererUrl("sidebar")).catch((error) => console.error("Could not load the sidebar", error));

        this.tabs.create(homeUrl);
        this.library.load()
            .then(() => this.settings.load())
            .catch((error) => console.error("Could not load the agent settings", error));
    }

    public get closed() {
        return this.isClosed;
    }

    public get activeContents() {
        return this.tabs.active?.view.webContents ?? null;
    }

    public focus() {
        if (this.window.isMinimized())
            this.window.restore();

        this.window.focus();
    }

    public close() {
        this.window.close();
    }

    public newTab(address?: string) {
        this.tabs.create(address);
        if (address == null)
            this.focusAddress();
    }

    public closeActiveTab() {
        if (this.tabs.active != null)
            this.tabs.close(this.tabs.active.id);
    }

    public focusAddress() {
        this.focusAddressRequest++;
        this.toolbar.webContents.focus();
        this.sendState();
    }

    public toggleBookmark() {
        const tab = this.tabs.active;
        if (tab == null)
            return;

        this.bookmarks.toggle(tab.view.webContents.getURL(), tab.title);
        this.layout();
        this.sendState();
    }

    public toggleSidebar() {
        this.isSidebarOpen = !this.isSidebarOpen;
        this.layout();
        this.sendState();
    }

    private createUiView() {
        const view = new WebContentsView({
            webPreferences: {
                preload: path.join(import.meta.dirname, "preload.mjs"),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true
            }
        });

        // These views can control the browser, so no other page may ever load in them
        view.webContents.on("will-navigate", (event) => event.preventDefault());
        view.webContents.setWindowOpenHandler(({url}) => {
            this.openWebLink(url);
            return {action: "deny"};
        });
        return view;
    }

    private openWebLink(url: string) {
        if (/^https?:/i.test(url) && isWebUrl(url))
            this.tabs.create(url);
    }

    private createToolbarApi(): ToolbarApi {
        const withActive = (action: (tab: Tab) => void) => () => {
            if (this.tabs.active != null)
                action(this.tabs.active);
        };

        return {
            getState: () => this.browserState(),
            newTab: () => this.newTab(),
            closeTab: (tabId) => this.tabs.close(tabId),
            switchTab: (tabId) => this.tabs.activate(tabId),
            navigate: (input) => {
                if (typeof input !== "string")
                    return;

                const tab = this.tabs.active;
                if (tab == null) {
                    this.tabs.create(input);
                    return;
                }

                this.tabs.navigate(tab, input);
                tab.view.webContents.focus();
            },
            goBack: withActive((tab) => this.tabs.goBack(tab)),
            goForward: withActive((tab) => this.tabs.goForward(tab)),
            reload: withActive((tab) => tab.view.webContents.reload()),
            stop: withActive((tab) => tab.view.webContents.stop()),
            toggleBookmark: () => this.toggleBookmark(),
            openBookmark: (url, inNewTab) => {
                if (!this.bookmarks.has(url))
                    return;

                if (inNewTab || this.tabs.active == null)
                    this.tabs.create(url, {background: inNewTab});
                else
                    this.tabs.navigate(this.tabs.active, url);
            },
            removeBookmark: (url) => {
                this.bookmarks.remove(url);
                this.layout();
                this.sendState();
            },
            toggleSidebar: () => this.toggleSidebar()
        };
    }

    private createSidebarApi(): SidebarApi {
        const known = <Args extends unknown[], Result>(action: (provider: (typeof providerIds)[number], ...args: Args) => Result) => (
            (provider: (typeof providerIds)[number], ...args: Args) => {
                if (!providerIds.includes(provider))
                    throw new Error("Unknown provider");

                return action(provider, ...args);
            }
        );

        return {
            getState: () => this.sidebarState(),
            connect: known((provider, options) => this.settings.connect(provider, options ?? {})),
            disconnect: known((provider) => this.settings.disconnect(provider)),
            selectProvider: known((provider) => this.settings.selectProvider(provider)),
            selectModel: known((provider, model) => this.settings.selectModel(provider, model)),
            setCoordinates: known((provider, mode) => this.settings.setCoordinates(provider, mode === "grid1000" || mode === "pixels" ? mode : "auto")),
            setApproval: (mode) => this.settings.setApproval(mode === "every" ? mode : "risky"),
            send: (text) => {
                if (!this.workflowRunner.isBusy)
                    void this.agent.send(String(text));
            },
            stop: () => this.agent.stop(),
            reset: () => this.agent.reset(),
            respond: (requestId, answer) => this.agent.respond(requestId, String(answer)),
            openLink: (url) => this.openWebLink(url),
            searchModels: (query, onlyVision) => this.library.search(String(query), onlyVision === true),
            listFiles: (repo) => this.library.listFiles(String(repo)),
            downloadModel: (id) => {
                void this.library.download(String(id));
            },
            cancelDownload: (id) => this.library.cancel(id),
            removeModel: async (id) => {
                if (this.engine.loadedModel === id)
                    this.engine.stop();

                await this.library.remove(id);
            },
            setHubToken: (token) => this.library.setToken(String(token)),
            checkEngine: () => this.engine.check(),
            saveWorkflow: (json) => {
                const isSaved = this.workflows.save(String(json));
                this.sendState();
                return isSaved;
            },
            removeWorkflow: (id) => {
                this.workflows.remove(id);
                this.sendState();
            },
            pickFile: () => this.pickFile(),
            runWorkflow: (id, text) => this.runWorkflow(id, String(text)),
            stopWorkflow: () => this.workflowRunner.stop(),
            closeRun: () => this.workflowRunner.close(),
            approveStep: (stepId, text) => this.workflowRunner.approve(stepId, String(text)),
            respondToStep: (stepId, requestId, answer) => this.workflowRunner.respond(stepId, requestId, String(answer))
        };
    }

    private runWorkflow(id: string, text: string): Result<null> {
        const workflow = this.workflows.get(id);
        if (workflow == null)
            return {ok: false, error: "That workflow doesn't exist any more."};
        if (this.agent.isBusy || this.workflowRunner.isBusy)
            return {ok: false, error: "Wait for the current task to finish, or stop it."};

        const problem = findProblem(workflow, this.settings.describe());
        if (problem != null)
            return {ok: false, error: problem};

        void this.workflowRunner.run(workflow, text);
        return {ok: true, value: null};
    }

    private async captureActivePage() {
        const contents = this.activeContents;
        if (contents == null)
            throw new Error("There's no page open.");

        return await new AgentPage(contents, {x: 0, y: 0}, () => undefined, () => undefined).screenshot();
    }

    private async pickFile(): Promise<Result<AttachedFile | null>> {
        const {filePaths: [filePath]} = await dialog.showOpenDialog(this.window, {
            properties: ["openFile"],
            filters: [{name: "Text", extensions: ["txt", "md", "csv", "tsv", "json", "xml", "html", "log", "yaml", "yml"]}, {name: "All files", extensions: ["*"]}]
        });
        if (filePath == null)
            return {ok: true, value: null};

        try {
            const {size} = await fs.stat(filePath);
            const text = size > maxFileCharacters * 4 ? "" : await fs.readFile(filePath, "utf8");
            if (size > maxFileCharacters * 4 || text.length > maxFileCharacters)
                return {ok: false, error: `That file is too long. The limit is ${maxFileCharacters.toLocaleString("en")} characters.`};
            if (text.includes("\0") || text.includes("\uFFFD"))
                return {ok: false, error: "That isn't a text file. PDF and Word files have to be converted to text first."};

            return {ok: true, value: {name: path.basename(filePath), text}};
        } catch (error) {
            console.error("Could not read the chosen file", error);
            return {ok: false, error: "That file couldn't be read."};
        }
    }

    private createAgentBrowser() {
        return {
            listTabs: () => this.tabs.list.map((tab) => ({tab, title: tab.title, url: this.tabs.urlOf(tab)})),
            activeTab: () => this.tabs.active,
            openTab: (address: string) => this.tabs.create(address, {
                background: this.agentTab != null && this.agentTab !== this.tabs.active
            }),
            closeTab: (tab: Tab) => this.tabs.close(tab.id),
            navigate: (tab: Tab, address: string) => this.tabs.navigate(tab, address),
            goBack: (tab: Tab) => this.tabs.goBack(tab),
            setAgentTab: (tab: Tab | null) => {
                const wasWatching = this.agentTab != null && this.agentTab === this.tabs.active;
                this.agentTab = tab;
                if (tab != null && wasWatching && this.tabs.active !== tab)
                    this.tabs.activate(tab.id);
                else
                    this.arrange();

                this.sendState();
            },
            pageSize: () => {
                const {width, height} = this.pageBounds();
                return {width, height};
            },
            moveCursor: (position: {x: number, y: number}) => this.cursor.moveTo(position),
            pressCursor: () => this.cursor.press()
        };
    }

    private pageBounds() {
        const {width, height} = this.window.getContentBounds();
        const top = tabsHeight + addressHeight + (this.bookmarks.list.length > 0 ? bookmarksHeight : 0);
        const right = this.isSidebarOpen ? sidebarWidth : 0;
        return {x: 0, y: top, width: Math.max(1, width - right), height: Math.max(1, height - top)};
    }

    /** The one place that decides where everything goes */
    private layout() {
        if (this.isClosed)
            return;

        const {width, height} = this.window.getContentBounds();
        const page = this.pageBounds();
        const active = this.tabs.active;

        if (active?.isFullscreen) {
            active.view.setBounds({x: 0, y: 0, width, height});
            return;
        }

        this.toolbar.setBounds({x: 0, y: 0, width: page.width, height: page.y});
        this.sidebar.setBounds({x: page.width, y: 0, width: width - page.width, height});
        this.cursor.setOrigin(page);
        for (const tab of this.tabs.list)
            tab.view.setBounds(page);
    }

    /** Puts the active tab in front. The agent's tab stays visible underneath, because a hidden page can't be captured */
    private arrange() {
        if (this.isClosed)
            return;

        const active = this.tabs.active;
        const isFullscreen = active?.isFullscreen === true;
        for (const tab of this.tabs.list)
            tab.view.setVisible(tab === active || tab === this.agentTab);

        for (const tab of [this.agentTab === active ? null : this.agentTab, active]) {
            if (tab != null)
                this.window.contentView.addChildView(tab.view);
        }

        this.toolbar.setVisible(!isFullscreen);
        this.sidebar.setVisible(!isFullscreen);
        this.cursor.view.setVisible(this.agentTab != null && this.agentTab === active);
        this.window.contentView.addChildView(this.cursor.view);
        this.layout();
    }

    private browserState(): BrowserUiState {
        return {
            tabs: this.tabs.list.map((tab) => this.tabs.describe(tab, tab === this.agentTab)),
            activeTabId: this.tabs.active?.id ?? null,
            bookmarks: [...this.bookmarks.list],
            sidebarOpen: this.isSidebarOpen,
            focusAddressRequest: this.focusAddressRequest
        };
    }

    private sidebarState(): SidebarUiState {
        return {
            ...this.agent.describe(),
            settings: this.settings.describe(),
            library: {...this.library.describe(), hasEngine: this.engine.isInstalled, loadedModel: this.engine.loadedModel},
            workflows: {list: this.workflows.list, run: this.workflowRunner.describe()}
        };
    }

    /** Several changes in a row become one update */
    private sendState() {
        if (this.sendScheduled)
            return;

        this.sendScheduled = true;
        setTimeout(() => {
            this.sendScheduled = false;
            if (this.isClosed)
                return;

            this.toolbar.webContents.send("ui:state", this.browserState());
            this.sidebar.webContents.send("ui:state", this.sidebarState());
        }, 16);
    }

    private dispose() {
        this.isClosed = true;
        this.agent.stop();
        this.workflowRunner.stop();
        this.library.stopAll();
        this.engine.dispose();
        this.tabs.removeAllListeners();
        this.tabs.closeAll();
        for (const view of [this.toolbar, this.sidebar, this.cursor.view])
            view.webContents?.close();
    }
}
