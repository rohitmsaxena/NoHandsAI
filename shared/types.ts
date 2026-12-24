// Types shared by the main process and the two UI views (toolbar and sidebar).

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

export const providerIds = ["anthropic", "openai", "local", "remote"] as const;
export type ProviderId = (typeof providerIds)[number];

/** How a model reports positions: pixels of the screenshot, or a 0-1000 grid (Qwen3-VL and similar) */
export type CoordinateMode = "pixels" | "grid1000";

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

export type AgentUiState = {
    status: "idle" | "running" | "waiting",
    items: ChatItem[],
    pending: PendingRequest | null,
    settings: SettingsInfo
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
    getState(): AgentUiState,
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
    openLink(url: string): void
};
