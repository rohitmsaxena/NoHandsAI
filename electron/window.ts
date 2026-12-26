import fs from "node:fs/promises";
import path from "node:path";
import {app, BaseWindow, dialog, Menu, type MenuItemConstructorOptions, net, safeStorage, session, WebContentsView} from "electron";
import {
    type AttachedFile, type BrowserUiState, type FindState, groupColors, providerIds, type Result, type SidebarUiState, type SidebarApi,
    type ToolbarApi
} from "../shared/types.ts";
import {findProblem} from "../shared/workflow.ts";
import {chatKey} from "../shared/teach.ts";
import {homeUrl, isWebUrl} from "./browser/address.ts";
import {Bookmarks} from "./browser/bookmarks.ts";
import {setupContextMenu} from "./browser/contextMenu.ts";
import {Downloads} from "./browser/downloads.ts";
import {setupPermissions} from "./browser/permissions.ts";
import {type Tab, Tabs} from "./browser/tabs.ts";
import {Chats, type Scope} from "./agent/chats.ts";
import {AgentCursor} from "./agent/cursor.ts";
import {AgentSettings, type KeyVault} from "./agent/settings.ts";
import {AgentPage} from "./agent/page.ts";
import {registerUi} from "./ipc.ts";
import {readJson, writeJson} from "./store.ts";
import {LocalEngine} from "./models/engine.ts";
import {formatExamples, formatPassages, TeachLibrary} from "./teach/library.ts";
import {Trainer} from "./teach/trainer.ts";
import {Hub, type Probe} from "./models/hub.ts";
import {ModelLibrary} from "./models/library.ts";
import {WorkflowRunner} from "./workflows/runner.ts";
import {WorkflowStore} from "./workflows/store.ts";

const tabsHeight = 40;
const addressHeight = 46;
const bookmarksHeight = 34;
const dialogHeight = 46;
const downloadsHeight = 38;
const findHeight = 42;
const sidebarWidth = 380;
const wideSidebarWidth = 860;

const maxFileCharacters = 150_000;
const fetchFromApp = (url: string, options: RequestInit) => net.fetch(url, options);
/** Tests use a stand-in for Hugging Face */
const downloadsFolder = () => (!app.isPackaged && process.env["NOHANDS_DOWNLOADS"]) || app.getPath("downloads");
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
    private readonly downloads: Downloads;
    private readonly webSession: Electron.Session;
    private downloadsOpen = false;
    private findState: FindState | null = null;
    private findText = "";
    private readonly settings: AgentSettings;
    private readonly chats: Chats;
    private readonly teach: TeachLibrary;
    private readonly trainer: Trainer;
    private readonly sessionPath: string;
    private readonly library: ModelLibrary;
    private readonly engine: LocalEngine;
    private readonly workflows: WorkflowStore;
    private readonly workflowRunner: WorkflowRunner;
    private agentTab: Tab | null = null;
    private findTab: Tab | null = null;
    /** The tabs that the running workflow's browsing steps may use */
    private workflowScope: Scope | null = null;
    private editingGroupId: string | null = null;
    private shownDialog: Tab["dialog"] = null;
    private saveTimer: NodeJS.Timeout | undefined;
    private isSidebarOpen = true;
    /** The workflow drawing is open, which needs more room than a chat */
    private isSidebarWide = false;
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
        this.webSession = webSession;
        this.downloads = new Downloads(webSession, downloadsFolder, () => {
            // The list shows itself when something starts, and goes away with its last entry
            const isRunning = this.downloads.list.some((file) => file.status === "running");
            this.downloadsOpen = this.downloads.list.length > 0 && (this.downloadsOpen || isRunning);
            this.layout();
            this.sendState();
        });
        this.tabs = new Tabs(webSession, openExternal);
        this.tabs.on("created", (tab) => this.setupTab(tab));

        const modelsChanged = () => {
            this.settings.syncDownloaded();
            this.sendState();
        };
        this.library = new ModelLibrary(
            path.join(dataPath, "models"), fetchFromApp, vault, modelsChanged, (getToken) => new Hub(hubUrl, fetchFromApp, probe, getToken)
        );
        this.engine = new LocalEngine((id) => this.library.locate(id), fetchFromApp, modelsChanged);
        // The model to train is the MLX form of a downloaded one, which the MLX community publishes under a matching name
        const guessTrainable = () => {
            const name = this.library.installed[0]?.id.split("/")[1]?.replace(/-GGUF$/i, "");
            return name == null ? "" : `mlx-community/${name}-8bit`;
        };
        this.trainer = new Trainer(path.join(dataPath, "training"), fetchFromApp, guessTrainable, modelsChanged);
        this.settings = new AgentSettings(path.join(dataPath, "agent-settings.json"), vault, fetchFromApp, {
            list: () => this.library.installed.map((model) => model.id),
            isReady: () => this.engine.isInstalled,
            use: (model, signal, request) => this.engine.use(model, signal, request)
        }, () => this.sendState(), {
            list: () => this.trainer.list(),
            isReady: () => true,
            use: (model, signal, request) => this.trainer.use(model, signal, request)
        });
        this.teach = new TeachLibrary(path.join(dataPath, "teach"), () => this.sendState());
        const {settings, teach} = this;
        // The agent in the chat works by the skills the user turned on for it
        this.chats = new Chats(this.tabs, {
            createClient: () => settings.createClient(),
            get coordinates() {
                return settings.coordinates;
            },
            get approval() {
                return settings.approval;
            },
            get typingMistakes() {
                return settings.typingMistakes;
            },
            guidance: () => teach.skillsText(teach.agentSkills)
        }, this.createChatHost(), () => this.sendState());
        this.sessionPath = path.join(dataPath, "session.json");
        this.workflows = new WorkflowStore(path.join(dataPath, "workflows.json"));
        this.workflowRunner = new WorkflowRunner(this.settings, () => this.captureActivePage(), () => this.sendState(), this.teach);

        this.window.contentView.addChildView(this.toolbar);
        this.window.contentView.addChildView(this.sidebar);
        this.window.contentView.addChildView(this.cursor.view);
        registerUi(this.toolbar.webContents, this.createToolbarApi());
        registerUi(this.sidebar.webContents, this.createSidebarApi());

        this.tabs.on("change", () => {
            this.chats.sync();
            if (this.tabs.getGroup(this.editingGroupId) == null)
                this.editingGroupId = null;

            this.saveSession();
            // A page's message takes a row of the toolbar, and is answered from the keyboard there
            const dialog = this.tabs.active?.dialog ?? null;
            if (dialog != null && dialog !== this.shownDialog)
                this.toolbar.webContents.focus();

            this.shownDialog = dialog;
            this.layout();
            this.sendState();
        });
        this.tabs.on("layout", () => {
            // What was found belongs to the page that was on screen
            if (this.findState != null && this.findTab !== this.tabs.active)
                this.closeFind();

            this.arrange();
        });
        this.tabs.on("popup", (tab, opener) => {
            this.chats.followPopup(tab, opener);
            if (this.workflowScope != null && this.workflowRunner.currentTab === opener)
                this.chats.adopt(this.workflowScope, tab, opener);

            this.workflowRunner.followPopup(tab, opener);
        });
        this.tabs.on("closed", (tab) => {
            this.window.contentView.removeChildView(tab.view);
            this.chats.tabClosed(tab);
            this.workflowRunner.tabClosed(tab);
            if (this.agentTab === tab)
                this.agentTab = null;
        });
        this.tabs.on("empty", () => this.window.close());
        this.window.on("resize", () => this.layout());
        this.window.on("closed", () => this.dispose());

        this.toolbar.webContents.loadURL(rendererUrl("index")).catch((error) => console.error("Could not load the toolbar", error));
        this.sidebar.webContents.loadURL(rendererUrl("sidebar")).catch((error) => console.error("Could not load the sidebar", error));

        if (!this.tabs.restore(readJson(this.sessionPath)))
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

    public openFind() {
        if (this.tabs.active == null)
            return;

        this.findTab = this.tabs.active;
        this.findState = {matches: 0, current: 0, ...this.findState, focusRequest: (this.findState?.focusRequest ?? 0) + 1};
        this.toolbar.webContents.focus();
        this.layout();
        this.sendState();
    }

    /** Removes cookies, cached files and everything else websites stored. Bookmarks, tabs and models stay */
    public async clearBrowsingData() {
        const {response} = await dialog.showMessageBox(this.window, {
            type: "warning",
            buttons: ["Clear", "Cancel"],
            defaultId: 1,
            cancelId: 1,
            message: "Clear browsing data?",
            detail: "This removes cookies, cached files and other data that websites stored. You'll be signed out of most sites."
        });
        if (response !== 0)
            return;

        try {
            await this.webSession.clearStorageData();
            await this.webSession.clearCache();
        } catch (error) {
            console.error("Could not clear the browsing data", error);
        }
    }

    public groupActiveTab() {
        if (this.tabs.active != null)
            this.groupTab(this.tabs.active.id, null);
    }

    public reopenClosedTab() {
        this.tabs.reopenClosed();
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
            moveTab: (tabId, targetId, side) => this.tabs.move(tabId, targetId, side === "after" ? "after" : "before"),
            showTabMenu: (tabId) => this.showTabMenu(tabId),
            showGroupMenu: (groupId) => this.showGroupMenu(groupId),
            groupTab: (tabId, groupId) => this.groupTab(tabId, groupId ?? null),
            ungroupTab: (tabId) => this.tabs.ungroup(tabId),
            renameGroup: (groupId, name) => {
                this.editingGroupId = null;
                this.tabs.updateGroup(groupId, {name: String(name).trim()});
                this.sendState();
            },
            setGroupColor: (groupId, color) => this.tabs.updateGroup(groupId, {color}),
            toggleGroup: (groupId) => this.tabs.updateGroup(groupId, {collapsed: this.tabs.getGroup(groupId)?.collapsed !== true}),
            removeGroup: (groupId) => this.tabs.removeGroup(groupId),
            closeGroup: (groupId) => this.tabs.closeGroup(groupId),
            reopenClosedTab: () => this.reopenClosedTab(),
            find: (text, forward) => this.find(String(text), forward !== false),
            closeFind: () => this.closeFind(),
            toggleDownloads: () => {
                this.downloadsOpen = !this.downloadsOpen && this.downloads.list.length > 0;
                this.layout();
                this.sendState();
            },
            showDownload: (id) => this.downloads.show(id),
            cancelDownload: (id) => this.downloads.cancel(id),
            clearDownloads: () => this.downloads.clear(),
            answerDialog: (tabId, accept) => this.tabs.answerDialog(tabId, accept === true),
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
            setTypingMistakes: (isOn) => this.settings.setTypingMistakes(isOn === true),
            saveSkill: (json) => this.teach.saveSkill(String(json)),
            removeSkill: (id) => this.teach.removeSkill(id),
            addDocument: () => this.addDocument(),
            removeDocument: (id) => this.teach.removeDocument(id),
            setAgentLookup: (isOn) => this.teach.setAgentLookup(isOn === true),
            saveStepExample: (stepId, answer) => {
                const example = this.workflowRunner.exampleOf(stepId);
                return this.saveExample(example, String(answer));
            },
            saveChatExample: (answer) => {
                const exchange = this.chats.find(this.tabs.active)?.lastExchange;
                return this.saveExample(exchange == null ? null : {
                    ...exchange, key: chatKey, label: "Chat", instructions: "", model: this.settings.describe().providers[this.settings.describe().activeProvider ?? "local"].model
                }, String(answer));
            },
            removeExample: (id) => this.teach.removeExample(id),
            setUseExamples: (isOn) => this.teach.setUseExamples(isOn === true),
            exportExamples: () => this.exportExamples(),
            setUpTraining: () => {
                void this.trainer.setUp();
            },
            setTrainingModel: (model) => this.trainer.setBaseModel(String(model)),
            startTraining: () => {
                const problem = this.trainer.start(this.teach.allExamples);
                return problem == null ? {ok: true, value: null} : {ok: false, error: problem};
            },
            stopTraining: () => this.trainer.stop(),
            setAddOnEnabled: (id, isEnabled) => this.trainer.setEnabled(String(id), isEnabled === true),
            removeAddOn: (id) => this.trainer.remove(String(id)),
            setWide: (isWide) => {
                if (this.isSidebarWide !== (isWide === true)) {
                    this.isSidebarWide = isWide === true;
                    this.layout();
                }
            },
            send: (text) => {
                const tab = this.tabs.active;
                if (tab != null && !this.workflowRunner.isBusy && this.chats.busy == null)
                    void this.chats.open(tab).send(String(text), this.chatContext(String(text)));
            },
            stop: () => this.chats.find(this.tabs.active)?.stop(),
            reset: () => this.chats.reset(this.tabs.active),
            respond: (requestId, answer) => this.chats.find(this.tabs.active)?.respond(requestId, String(answer)),
            showBusyChat: () => {
                const tab = this.chats.busyTab();
                if (tab != null)
                    this.tabs.activate(tab.id);
            },
            openLink: (url) => this.openWebLink(url),
            searchModels: (query, onlyVision, sort) => this.library.search(String(query), onlyVision === true, sort),
            starModel: (repo, canSee, isStarred) => {
                void this.library.star(String(repo), canSee === true, isStarred === true);
            },
            listFiles: (repo) => this.library.listFiles(String(repo)),
            downloadModel: (id) => {
                void this.library.download(String(id));
            },
            cancelDownload: (id) => this.library.cancel(id),
            removeModel: async (id) => {
                this.engine.stop(id);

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
        if (this.chats.busy != null || this.workflowRunner.isBusy)
            return {ok: false, error: "Wait for the current task to finish, or stop it."};

        const problem = findProblem(workflow, this.settings.describe());
        if (problem != null)
            return {ok: false, error: problem};

        const scope = this.chats.createScope(this.tabs.active);
        this.workflowScope = scope;
        void this.workflowRunner.run(workflow, text, scope.browser).finally(() => {
            if (this.workflowScope === scope)
                this.workflowScope = null;
        });
        return {ok: true, value: null};
    }

    private async captureActivePage() {
        const contents = this.activeContents;
        if (contents == null)
            throw new Error("There's no page open.");

        return await new AgentPage(contents, {x: 0, y: 0}, () => undefined, () => undefined).screenshot();
    }

    /** What's looked up for a chat message: passages from the user's documents, and answers they approved to similar questions */
    private chatContext(text: string) {
        const passages = this.teach.agentLooksThingsUp ? this.teach.lookUp(text) : [];
        const examples = this.teach.examplesFor(chatKey, text);
        return (passages.length === 0 ? "" : `\n\nFrom the user's documents, which may help:\n\n${formatPassages(passages)}`) +
            (examples.length === 0 ? "" : `\n\nAnswers the user approved before. Answer in the same form and style:\n\n${formatExamples(examples)}`);
    }

    private saveExample(
        example: {key: string, label: string, instructions: string, prompt: string, answer: string, model: string} | null, answer: string
    ): Result<null> {
        const text = answer.trim();
        if (example == null || text === "")
            return {ok: false, error: "There's no finished answer to save."};

        this.teach.saveExample({...example, answer: text, corrected: text !== example.answer.trim()});
        return {ok: true, value: null};
    }

    private async addDocument(): Promise<Result<null>> {
        const picked = await this.pickFile();
        if (!picked.ok || picked.value == null)
            return picked.ok ? {ok: true, value: null} : picked;

        try {
            this.teach.addDocument(picked.value.name, picked.value.text);
            return {ok: true, value: null};
        } catch (error) {
            return {ok: false, error: (error as Error).message};
        }
    }

    private async exportExamples(): Promise<Result<number>> {
        const count = this.teach.describe().examples.length;
        const {filePath} = await dialog.showSaveDialog(this.window, {
            defaultPath: "nohandsai-examples.jsonl", filters: [{name: "JSON Lines", extensions: ["jsonl"]}]
        });
        if (filePath == null || filePath === "")
            return {ok: true, value: 0};

        try {
            await fs.writeFile(filePath, `${this.teach.exportExamples()}\n`);
            return {ok: true, value: count};
        } catch (error) {
            console.error("Could not save the examples", error);
            return {ok: false, error: "The file couldn't be saved there."};
        }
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

    /** What every tab gets: a right-click menu, and the count for find in page */
    private setupTab(tab: Tab) {
        const contents = tab.view.webContents;
        setupContextMenu(contents, {
            isAllowed: () => tab !== this.agentTab,
            openInNewTab: (url) => this.tabs.create(url, {background: true, after: tab, groupId: tab.groupId}),
            search: (text) => this.tabs.create(text, {after: tab, groupId: tab.groupId}),
            popup: (menu) => menu.popup({window: this.window})
        });
        contents.on("found-in-page", (_event, result) => {
            if (this.findState != null && this.findTab === tab && result.finalUpdate) {
                this.findState = {...this.findState, matches: result.matches, current: result.activeMatchOrdinal};
                this.sendState();
            }
        });
    }

    private find(text: string, forward: boolean) {
        const tab = this.findTab;
        if (this.findState == null || tab == null || tab.view.webContents.isDestroyed())
            return;

        if (text === "") {
            tab.view.webContents.stopFindInPage("clearSelection");
            this.findState = {...this.findState, matches: 0, current: 0};
            this.sendState();
        } else
            tab.view.webContents.findInPage(text, {forward, findNext: text !== this.findText});

        this.findText = text;
    }

    private closeFind() {
        if (this.findTab != null && !this.findTab.view.webContents.isDestroyed())
            this.findTab.view.webContents.stopFindInPage("clearSelection");

        this.findState = null;
        this.findTab = null;
        this.findText = "";
        this.layout();
        this.sendState();
    }

    private createChatHost() {
        return {
            opensInBackground: () => this.agentTab != null && this.agentTab !== this.tabs.active,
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

    private groupTab(tabId: string, groupId: string | null) {
        const group = this.tabs.group([tabId], groupId);
        // A new group asks for its name right away
        if (group != null && groupId == null) {
            this.editingGroupId = group.id;
            this.toolbar.webContents.focus();
            this.sendState();
        }
    }

    private showTabMenu(tabId: string) {
        const tab = this.tabs.get(tabId);
        if (tab == null)
            return;

        const others = this.tabs.groups.filter((group) => group.id !== tab.groupId);
        const template: MenuItemConstructorOptions[] = [
            {label: "New Tab to the Right", click: () => this.tabs.create(homeUrl, {after: tab, groupId: tab.groupId})},
            {label: "Reload", click: () => tab.view.webContents.reload()},
            {label: "Duplicate", click: () => this.tabs.create(this.tabs.urlOf(tab), {after: tab, groupId: tab.groupId})},
            {type: "separator"},
            {label: "Add to New Group", click: () => this.groupTab(tab.id, null)},
            ...(others.length === 0 ? [] : [{
                label: "Add to Group",
                submenu: others.map((group) => ({label: group.name || "Unnamed group", click: () => this.groupTab(tab.id, group.id)}))
            }]),
            ...(tab.groupId == null ? [] : [{label: "Remove from Group", click: () => this.tabs.ungroup(tab.id)}]),
            {type: "separator"},
            {label: "Close", click: () => this.tabs.close(tab.id)},
            {
                label: "Close Other Tabs",
                enabled: this.tabs.list.length > 1,
                click: () => {
                    for (const other of this.tabs.list.filter((item) => item !== tab))
                        this.tabs.close(other.id);
                }
            },
            {label: "Reopen Closed Tab", enabled: this.tabs.canReopen, click: () => this.reopenClosedTab()}
        ];
        Menu.buildFromTemplate(template).popup({window: this.window});
    }

    private showGroupMenu(groupId: string) {
        const group = this.tabs.getGroup(groupId);
        if (group == null)
            return;

        const template: MenuItemConstructorOptions[] = [
            {
                label: "Rename",
                click: () => {
                    this.editingGroupId = group.id;
                    this.toolbar.webContents.focus();
                    this.sendState();
                }
            },
            {
                label: "Color",
                submenu: groupColors.map((color) => ({
                    label: color[0]!.toUpperCase() + color.slice(1),
                    type: "radio" as const,
                    checked: group.color === color,
                    click: () => this.tabs.updateGroup(group.id, {color})
                }))
            },
            {type: "separator"},
            {label: "New Tab in Group", click: () => this.tabs.create(homeUrl, {groupId: group.id})},
            {label: group.collapsed ? "Expand" : "Collapse", click: () => this.tabs.updateGroup(group.id, {collapsed: !group.collapsed})},
            {type: "separator"},
            {label: "Ungroup", click: () => this.tabs.removeGroup(group.id)},
            {label: "Close Group", click: () => this.tabs.closeGroup(group.id)}
        ];
        Menu.buildFromTemplate(template).popup({window: this.window});
    }

    /** Remembers the open tabs and groups shortly after they change, to bring them back at the next start */
    private saveSession() {
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            if (!this.isClosed)
                writeJson(this.sessionPath, this.tabs.snapshot());
        }, 400);
    }

    private pageBounds() {
        const {width, height} = this.window.getContentBounds();
        const top = tabsHeight + addressHeight + (this.bookmarks.list.length > 0 ? bookmarksHeight : 0) +
            (this.downloadsOpen ? downloadsHeight : 0) + (this.findState != null ? findHeight : 0) +
            (this.tabs.active?.dialog != null ? dialogHeight : 0);
        const wide = Math.max(sidebarWidth, Math.min(wideSidebarWidth, Math.round(width * 0.58)));
        const right = this.isSidebarOpen ? (this.isSidebarWide ? wide : sidebarWidth) : 0;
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
            groups: [...this.tabs.groups],
            editingGroupId: this.editingGroupId,
            activeTabId: this.tabs.active?.id ?? null,
            bookmarks: [...this.bookmarks.list],
            downloads: [...this.downloads.list],
            downloadsOpen: this.downloadsOpen,
            find: this.findState,
            sidebarOpen: this.isSidebarOpen,
            focusAddressRequest: this.focusAddressRequest
        };
    }

    private sidebarState(): SidebarUiState {
        const active = this.tabs.active;
        return {
            ...this.chats.describe(active),
            attachment: this.chats.attachment(active),
            busyElsewhere: this.chats.busy != null && this.chats.busy.runner !== this.chats.find(active) ? this.chats.describeBusy() : null,
            settings: this.settings.describe(),
            library: {...this.library.describe(), hasEngine: this.engine.isInstalled, loadedModels: this.engine.loadedModels},
            workflows: {list: this.workflows.list, run: this.workflowRunner.describe()},
            teach: {...this.teach.describe(), training: this.trainer.describe()}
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
        // Saved now, while the tabs are still there. Closing the last tab by hand leaves nothing to bring back
        clearTimeout(this.saveTimer);
        if (this.tabs.list.length > 0)
            writeJson(this.sessionPath, this.tabs.snapshot());

        this.downloads.cancelAll();
        // Cookies are written to disk a little after they change. This makes sure the latest ones are there next time
        this.webSession.cookies.flushStore().catch((error) => console.error("Could not save the cookies", error));
        this.chats.stopAll();
        this.workflowRunner.stop();
        this.library.stopAll();
        this.engine.dispose();
        this.trainer.dispose();
        this.tabs.removeAllListeners();
        this.tabs.closeAll();
        for (const view of [this.toolbar, this.sidebar, this.cursor.view])
            view.webContents?.close();
    }
}
