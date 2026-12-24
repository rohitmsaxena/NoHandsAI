// Types shared by the main process and the two UI views (toolbar and sidebar).

import type {Workflow} from "./workflow.ts";

export type TabInfo = {
    id: string,
    url: string,
    title: string,
    favicon?: string,
    isLoading: boolean,
    canGoBack: boolean,
    canGoForward: boolean,
    /** The agent is working in this tab right now */
    agentActive: boolean
};

export type Bookmark = {
    url: string,
    title: string
};

export type BrowserUiState = {
    tabs: TabInfo[],
    activeTabId: string | null,
    bookmarks: Bookmark[],
    sidebarOpen: boolean,
    /** Increases each time the address bar should take focus */
    focusAddressRequest: number
};

export const providerIds = ["anthropic", "openai", "downloaded", "local", "remote"] as const;
export type ProviderId = (typeof providerIds)[number];

/** How a model reports positions: pixels of the screenshot, or a 0-1000 grid. "auto" goes by the model's name */
export type CoordinateMode = "auto" | "pixels" | "grid1000";

/** "risky": the agent asks before steps that are hard to undo. "every": it asks before each click, key press and navigation */
export type ApprovalMode = "risky" | "every";

export type ProviderInfo = {
    connected: boolean,
    hasKey: boolean,
    /** False when the system has no secure storage, so the key is forgotten on quit */
    keyIsSaved: boolean,
    baseUrl: string,
    model: string,
    models: string[],
    coordinates: CoordinateMode
};

export type SettingsInfo = {
    activeProvider: ProviderId | null,
    approval: ApprovalMode,
    providers: Record<ProviderId, ProviderInfo>
};

export type ChatItem =
    | {id: number, type: "user", text: string}
    | {id: number, type: "assistant", text: string}
    | {id: number, type: "action", text: string, status: "running" | "done" | "failed"}
    | {id: number, type: "error", text: string};

export type PendingRequest = {
    id: number,
    /** "question" takes a typed answer, "approval" is allow or don't allow */
    kind: "question" | "approval",
    text: string,
    /** The user may also allow everything else in this task */
    canAllowRest: boolean
};

export type AgentState = {
    status: "idle" | "running" | "waiting",
    items: ChatItem[],
    pending: PendingRequest | null
};

/** A search result on Hugging Face */
export type HubModel = {
    /** Owner and name, such as "Qwen/Qwen3-VL-4B-Instruct-GGUF" */
    repo: string,
    downloads: number,
    likes: number,
    canSee: boolean
};

/** One version of a model that can be downloaded. Large ones are split into several files */
export type HubFile = {
    /** Identifies the version: the repository and its first file */
    id: string,
    name: string,
    /** Size of everything to download, including the part that reads images */
    size: number,
    canSee: boolean,
    /** Whether it's likely to run well with this computer's memory */
    fits: boolean
};

export type InstalledModel = {
    id: string,
    size: number,
    canSee: boolean
};

export type Download = {
    id: string,
    received: number,
    total: number,
    status: "waiting" | "downloading" | "checking" | "failed",
    error?: string
};

export type LibraryInfo = {
    /** Whether llama.cpp's server, which runs downloaded models, is installed */
    hasEngine: boolean,
    /** The model in memory right now */
    loadedModel: string | null,
    installed: InstalledModel[],
    downloads: Download[],
    hasToken: boolean
};

export type StepStatus = "waiting" | "running" | "review" | "done" | "failed" | "skipped";

export type StepRun = {
    stepId: string,
    status: StepStatus,
    /** The step's result, or the reason it failed */
    text: string,
    /** What a browsing step did */
    items: ChatItem[],
    pending: PendingRequest | null
};

export type WorkflowRun = {
    /** The workflow as it was when it started, so later edits don't change what's shown */
    workflow: Workflow,
    status: "running" | "done" | "failed" | "stopped",
    steps: StepRun[]
};

export type WorkflowsInfo = {
    list: Workflow[],
    run: WorkflowRun | null
};

export type SidebarUiState = AgentState & {
    settings: SettingsInfo,
    library: LibraryInfo,
    workflows: WorkflowsInfo
};

export type Result<Value> = {ok: true, value: Value} | {ok: false, error: string};

export type AttachedFile = {
    name: string,
    text: string
};

export type ConnectOptions = {
    apiKey?: string,
    baseUrl?: string
};

export type ConnectResult = {ok: true} | {ok: false, error: string};

/** Calls the toolbar view may make */
export type ToolbarApi = {
    getState(): BrowserUiState,
    newTab(): void,
    closeTab(tabId: string): void,
    switchTab(tabId: string): void,
    navigate(input: string): void,
    goBack(): void,
    goForward(): void,
    reload(): void,
    stop(): void,
    toggleBookmark(): void,
    openBookmark(url: string, inNewTab: boolean): void,
    removeBookmark(url: string): void,
    toggleSidebar(): void
};

/** Calls the sidebar view may make */
export type SidebarApi = {
    getState(): SidebarUiState,
    connect(provider: ProviderId, options: ConnectOptions): Promise<ConnectResult>,
    disconnect(provider: ProviderId): void,
    selectProvider(provider: ProviderId): void,
    selectModel(provider: ProviderId, model: string): void,
    setCoordinates(provider: ProviderId, mode: CoordinateMode): void,
    setApproval(mode: ApprovalMode): void,
    send(text: string): void,
    stop(): void,
    reset(): void,
    respond(requestId: number, answer: string): void,
    openLink(url: string): void,
    searchModels(query: string, onlyVision: boolean): Promise<Result<HubModel[]>>,
    listFiles(repo: string): Promise<Result<HubFile[]>>,
    downloadModel(id: string): void,
    cancelDownload(id: string): void,
    removeModel(id: string): Promise<void>,
    setHubToken(token: string): Promise<Result<null>>,
    checkEngine(): void,
    /** The workflow as JSON. Answers false when it isn't valid */
    saveWorkflow(json: string): boolean,
    removeWorkflow(id: string): void,
    pickFile(): Promise<Result<AttachedFile | null>>,
    runWorkflow(id: string, text: string): Result<null>,
    stopWorkflow(): void,
    closeRun(): void,
    /** Ends a review. The text may have been edited */
    approveStep(stepId: string, text: string): void,
    respondToStep(stepId: string, requestId: number, answer: string): void
};
