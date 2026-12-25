import {AgentRunner, type AgentBrowser, type AgentModel} from "./runner.ts";
import type {Tab, Tabs} from "../browser/tabs.ts";
import type {AgentState, ChatAttachment} from "../../shared/types.ts";

/** The parts of the window that every chat shares: one pointer, and one tab that's kept on screen for the agent */
export type ChatHost = Pick<AgentBrowser, "pageSize" | "moveCursor" | "pressCursor" | "setAgentTab"> & {
    /** Whether a tab the agent opens should stay behind the one the user is looking at */
    opensInBackground(): boolean
};

/** The tabs an agent may see and use: those of one group, or a single tab */
export type Scope = {
    key: string,
    readonly browser: AgentBrowser
};

type Chat = Scope & {
    runner: AgentRunner,
    /** The tabs it had when last checked, to find where it belongs after its group is taken apart */
    members: string[]
};

const emptyState: AgentState = {status: "idle", items: [], pending: null};

export function scopeKey(tab: Tab) {
    return tab.groupId == null ? `tab:${tab.id}` : `group:${tab.groupId}`;
}

/**
 * Keeps one chat for each tab or group of tabs. A chat's agent is only told about the tabs it's attached to,
 * and the tabs it opens join them.
 */
export class Chats {
    private readonly tabs: Tabs;
    private readonly model: AgentModel;
    private readonly host: ChatHost;
    private readonly onChange: () => void;
    private chats: Chat[] = [];

    public constructor(tabs: Tabs, model: AgentModel, host: ChatHost, onChange: () => void) {
        this.tabs = tabs;
        this.model = model;
        this.host = host;
        this.onChange = onChange;
    }

    /** The chat whose agent is working, if any. There's one pointer, so only one works at a time */
    public get busy() {
        return this.chats.find((chat) => chat.runner.isBusy) ?? null;
    }

    public find(tab: Tab | null) {
        return tab == null ? null : this.chats.find((chat) => chat.key === scopeKey(tab))?.runner ?? null;
    }

    /** The chat a tab belongs to, started if there isn't one yet */
    public open(tab: Tab) {
        const existing = this.find(tab);
        if (existing != null)
            return existing;

        // The chat is its scope, so the browser's functions follow the chat when it moves to a group
        const scope = this.createScope(tab);
        const chat: Chat = Object.assign(scope, {runner: new AgentRunner(this.model, scope.browser, this.onChange), members: [tab.id]});
        this.chats = [...this.chats, chat];
        return chat.runner;
    }

    public describe(tab: Tab | null): AgentState {
        return this.find(tab)?.describe() ?? emptyState;
    }

    public attachment(tab: Tab | null): ChatAttachment | null {
        if (tab == null)
            return null;

        const group = this.tabs.getGroup(tab.groupId);
        return group == null
            ? {kind: "tab", name: tab.title, color: null, tabCount: 1}
            : {kind: "group", name: group.name, color: group.color, tabCount: this.tabs.tabsIn(group.id).length};
    }

    /** Where the working agent is, in words for a chat that has to wait for it */
    public describeBusy() {
        const chat = this.busy;
        if (chat == null)
            return null;

        const tab = chat.runner.currentTab ?? this.membersOf(chat.key)[0] ?? null;
        const group = this.tabs.getGroup(tab?.groupId ?? null);
        return group != null ? group.name || "another group" : tab?.title || "another tab";
    }

    public busyTab() {
        const chat = this.busy;
        return chat == null ? null : chat.runner.currentTab ?? this.membersOf(chat.key)[0] ?? null;
    }

    public followPopup(tab: Tab, opener: Tab) {
        const chat = this.busy;
        if (chat == null || chat.runner.currentTab !== opener)
            return;

        // A page the agent is using opened this tab, so it belongs to the agent's chat
        this.adopt(chat, tab, opener);
        chat.runner.followPopup(tab, opener);
    }

    public tabClosed(tab: Tab) {
        for (const chat of this.chats)
            chat.runner.tabClosed(tab);

        this.sync();
    }

    /** Follows tabs that were grouped, ungrouped or closed. Called whenever the tabs change */
    public sync() {
        for (const chat of this.chats) {
            const members = this.membersOf(chat.key);
            if (members.length > 0) {
                chat.members = members.map((tab) => tab.id);
                continue;
            }

            // Its tab joined a group, or its group was taken apart. It goes where its tabs went, unless a chat is already there
            const moved = [chat.runner.currentTab, ...chat.members.map((id) => this.tabs.get(id))]
                .find((tab) => tab != null && this.tabs.get(tab.id) != null && this.isFree(scopeKey(tab), chat));
            if (moved != null) {
                this.chats = this.chats.filter((other) => other === chat || other.key !== scopeKey(moved));
                chat.key = scopeKey(moved);
                chat.members = this.membersOf(chat.key).map((tab) => tab.id);
            }
        }

        // A chat that lost all its tabs is over. One that's working opens a new tab for itself
        const stillOpen = (chat: Chat) => chat.members.some((id) => this.tabs.get(id) != null);
        this.chats = this.chats.filter((chat) => this.membersOf(chat.key).length > 0 || chat.runner.isBusy || stillOpen(chat));
    }

    public reset(tab: Tab | null) {
        const runner = this.find(tab);
        runner?.reset();
        this.chats = this.chats.filter((chat) => chat.runner !== runner);
        this.onChange();
    }

    public stopAll() {
        for (const chat of this.chats)
            chat.runner.stop();
    }

    /** The view of the browser that a chat or a workflow gets when it starts from this tab */
    public createScope(tab: Tab | null): Scope {
        const scope: Scope = {
            key: tab == null ? "none" : scopeKey(tab),
            browser: {
                listTabs: () => this.membersOf(scope.key)
                    .map((member) => ({tab: member, title: member.title, url: this.tabs.urlOf(member)})),
                activeTab: () => {
                    const members = this.membersOf(scope.key);
                    return members.find((member) => member === this.tabs.active) ?? members[0] ?? null;
                },
                openTab: (address, from) => {
                    const members = this.membersOf(scope.key);
                    const opener = from != null && members.includes(from) ? from : members.at(-1) ?? null;
                    const background = this.host.opensInBackground();
                    if (opener == null) {
                        // Every tab it had was closed, so it starts over in a tab of its own
                        const tab = this.tabs.create(address, {background});
                        scope.key = scopeKey(tab);
                        return tab;
                    }

                    const tab = this.tabs.create(address, {background, after: opener});
                    this.adopt(scope, tab, opener);
                    return tab;
                },
                closeTab: (member) => this.tabs.close(member.id),
                navigate: (member, address) => this.tabs.navigate(member, address),
                goBack: (member) => this.tabs.goBack(member),
                setAgentTab: (member) => this.host.setAgentTab(member),
                pageSize: () => this.host.pageSize(),
                moveCursor: (position) => this.host.moveCursor(position),
                pressCursor: () => this.host.pressCursor()
            }
        };
        return scope;
    }

    private membersOf(key: string) {
        return this.tabs.list.filter((tab) => scopeKey(tab) === key);
    }

    private isFree(key: string, asking: Chat) {
        const other = this.chats.find((chat) => chat.key === key && chat !== asking);
        return other == null || (!other.runner.isBusy && other.runner.describe().items.length === 0);
    }

    /** Puts a tab the agent opened with the tab it came from. Two single tabs become a group */
    public adopt(scope: Scope, tab: Tab, opener: Tab) {
        if (scopeKey(opener) !== scope.key)
            return;

        const group = this.tabs.getGroup(opener.groupId) ?? this.tabs.group([opener.id], null, "Agent");
        if (group == null)
            return;

        scope.key = `group:${group.id}`;
        this.tabs.group([tab.id], group.id);
    }
}
