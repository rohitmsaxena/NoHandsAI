// Types shared by the main process and the two UI views (toolbar and sidebar).

import type {TeachInfo} from "./teach.ts";
import type {Effort, Workflow} from "./workflow.ts";

export type TabInfo = {
    id: string,
    url: string,
    title: string,
    favicon?: string,
    isLoading: boolean,
    canGoBack: boolean,
    canGoForward: boolean,
    /** The agent is working in this tab right now */
    agentActive: boolean,
    groupId: string | null,
    /** A message the page is showing with alert or confirm. The page waits until it's answered */
    dialog: PageDialog | null
};

export type PageDialog = {
    kind: "alert" | "confirm",
    /** The site that's asking */
    origin: string,
    message: string
};

export const groupColors = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] as const;
export type GroupColor = (typeof groupColors)[number];

/** Tabs that belong together. They sit next to each other in the tab strip */
export type TabGroupInfo = {
    id: string,
    name: string,
    color: GroupColor,
    /** Its tabs are hidden in the tab strip, but stay open */
    collapsed: boolean
};

export type Bookmark = {
    url: string,
    title: string
};

/** A file a page is downloading, or has downloaded */
export type FileDownload = {
    id: string,
    name: string,
    path: string,
    received: number,
    /** 0 when the server didn't say how large the file is */
    total: number,
    status: "running" | "done" | "failed" | "cancelled"
};

/** Find in page: what's being looked for, and how many places have it */
export type FindState = {
    matches: number,
    /** Which match is marked, counted from 1 */
    current: number,
    /** Increases each time the find bar should take focus */
    focusRequest: number
};

export type BrowserUiState = {
    tabs: TabInfo[],
    groups: TabGroupInfo[],
    /** The group whose name is being typed, right after it was made or when renaming */
    editingGroupId: string | null,
    activeTabId: string | null,
    bookmarks: Bookmark[],
    downloads: FileDownload[],
    downloadsOpen: boolean,
    /** Null while the find bar is closed */
    find: FindState | null,
    sidebarOpen: boolean,
    /** Increases each time the address bar should take focus */
    focusAddressRequest: number
};

export const providerIds = ["anthropic", "openai", "downloaded", "trained", "local", "remote"] as const;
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
    /** For each model that can be told how hard to think, the levels it takes */
    efforts: Record<string, Effort[]>,
    coordinates: CoordinateMode
};

export type SettingsInfo = {
    activeProvider: ProviderId | null,
    approval: ApprovalMode,
    /** The agent types like a person: now and then it hits a neighboring key, notices, and corrects it */
    typingMistakes: boolean,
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

/** What a chat belongs to: one tab, or a group of tabs. The agent only sees and uses the tabs in it */
export type ChatAttachment = {
    kind: "tab" | "group",
    name: string,
    color: GroupColor | null,
    tabCount: number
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

/** A model the user marked to keep at hand. It stays listed after its files are deleted, so it can be downloaded again */
export type StarredModel = {
    repo: string,
    canSee: boolean,
    /** The versions that were downloaded at some point, whether or not they're still on this computer */
    versions: Array<{id: string, size: number}>
};

export const hubSorts = ["downloads", "likes", "trendingScore", "createdAt"] as const;
export type HubSort = (typeof hubSorts)[number];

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
    /** The downloaded models in memory right now. Several stay loaded when they fit together */
    loadedModels: string[],
    installed: InstalledModel[],
    starred: StarredModel[],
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
    pending: PendingRequest | null,
    /** The steps that this one's arrows led to. Null until it's done */
    followed: string[] | null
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
    /** What the chat on screen is attached to. Null when no tab is open */
    attachment: ChatAttachment | null,
    /** Another chat's agent is working, so this one has to wait. The name says where */
    busyElsewhere: string | null,
    settings: SettingsInfo,
    library: LibraryInfo,
    workflows: WorkflowsInfo,
    teach: TeachInfo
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
    /** Moves a tab next to another one, and into that one's group */
    moveTab(tabId: string, targetId: string, side: "before" | "after"): void,
    /** Opens the right-click menu of a tab or a group */
    showTabMenu(tabId: string): void,
    showGroupMenu(groupId: string): void,
    /** Puts a tab in a group. Without a group, a new one is made */
    groupTab(tabId: string, groupId?: string): void,
    ungroupTab(tabId: string): void,
    renameGroup(groupId: string, name: string): void,
    setGroupColor(groupId: string, color: GroupColor): void,
    toggleGroup(groupId: string): void,
    /** Keeps the tabs and removes the group */
    removeGroup(groupId: string): void,
    /** Closes the group's tabs */
    closeGroup(groupId: string): void,
    reopenClosedTab(): void,
    /** Looks for text in the page, or goes to the next or previous place that has it */
    find(text: string, forward: boolean): void,
    closeFind(): void,
    toggleDownloads(): void,
    showDownload(id: string): void,
    cancelDownload(id: string): void,
    clearDownloads(): void,
    /** Answers the message a page is showing */
    answerDialog(tabId: string, accept: boolean): void,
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
    setTypingMistakes(isOn: boolean): void,
    /** The skill as JSON. Answers false when it isn't valid */
    saveSkill(json: string): boolean,
    removeSkill(id: string): void,
    /** Lets the user pick a text file to look things up in */
    addDocument(): Promise<Result<null>>,
    removeDocument(id: string): void,
    setAgentLookup(isOn: boolean): void,
    /** Keeps a finished step's answer, as it is or as the user corrected it, to show the model next time */
    saveStepExample(stepId: string, answer: string): Result<null>,
    /** Keeps the chat's last answer the same way */
    saveChatExample(answer: string): Result<null>,
    removeExample(id: string): void,
    setUseExamples(isOn: boolean): void,
    /** Saves the examples as a file that training tools read. Answers how many were written */
    exportExamples(): Promise<Result<number>>,
    /** Installs the training tools, which is a download of about a gigabyte */
    setUpTraining(): void,
    setTrainingModel(model: string): void,
    /** Trains an add-on for the chosen model from the saved examples */
    startTraining(): Result<null>,
    stopTraining(): void,
    setAddOnEnabled(id: string, isEnabled: boolean): void,
    removeAddOn(id: string): void,
    /** Makes the sidebar wider, for the workflow drawing, or back to its usual width */
    setWide(isWide: boolean): void,
    send(text: string): void,
    stop(): void,
    reset(): void,
    respond(requestId: number, answer: string): void,
    /** Shows the tab where another chat's agent is working */
    showBusyChat(): void,
    openLink(url: string): void,
    searchModels(query: string, onlyVision: boolean, sort: HubSort): Promise<Result<HubModel[]>>,
    /** Adds a model to the starred list, or takes it off. Its files aren't touched */
    starModel(repo: string, canSee: boolean, isStarred: boolean): void,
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
