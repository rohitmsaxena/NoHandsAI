import {useEffect, useRef, useState} from "react";
import classNames from "classnames";
import {createApi, useUiState} from "../lib/ui.ts";
import {Icon} from "./Icon.tsx";
import "./Toolbar.css";
import type {Bookmark, BrowserUiState, TabInfo, ToolbarApi} from "../../shared/types.ts";

const api = createApi<ToolbarApi>();

export function Toolbar() {
    const state = useUiState<BrowserUiState>(api.getState);
    if (state == null)
        return null;

    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    const isBookmarked = state.bookmarks.some((bookmark) => bookmark.url === active?.url);

    return <div className="toolbar">
        <div className="tabs" role="tablist">
            {state.tabs.map((tab) => <TabButton key={tab.id} tab={tab} isActive={tab.id === state.activeTabId} />)}
            <button className="iconButton newTab" title="New tab" aria-label="New tab" onClick={() => void api.newTab()}>
                <Icon name="plus" />
            </button>
        </div>

        <div className="controls">
            <button
                className="iconButton"
                title="Back"
                aria-label="Back"
                disabled={!active?.canGoBack}
                onClick={() => void api.goBack()}
            >
                <Icon name="back" />
            </button>
            <button
                className="iconButton"
                title="Forward"
                aria-label="Forward"
                disabled={!active?.canGoForward}
                onClick={() => void api.goForward()}
            >
                <Icon name="forward" />
            </button>
            <button
                className="iconButton"
                title={active?.isLoading ? "Stop" : "Reload"}
                aria-label={active?.isLoading ? "Stop" : "Reload"}
                onClick={() => void (active?.isLoading ? api.stop() : api.reload())}
            >
                <Icon name={active?.isLoading ? "close" : "reload"} />
            </button>

            <AddressBar tabId={active?.id ?? ""} url={active?.url ?? ""} focusRequest={state.focusAddressRequest} />

            <button
                className={classNames("iconButton", isBookmarked && "on")}
                title={isBookmarked ? "Remove bookmark" : "Bookmark this page"}
                aria-label={isBookmarked ? "Remove bookmark" : "Bookmark this page"}
                onClick={() => void api.toggleBookmark()}
            >
                <Icon name="star" filled={isBookmarked} />
            </button>
            <button
                className={classNames("iconButton", state.sidebarOpen && "on")}
                aria-pressed={state.sidebarOpen}
                title={state.sidebarOpen ? "Hide agent" : "Show agent"}
                aria-label={state.sidebarOpen ? "Hide agent" : "Show agent"}
                onClick={() => void api.toggleSidebar()}
            >
                <Icon name="sidebar" />
            </button>
        </div>

        {state.bookmarks.length > 0 && <div className="bookmarks">
            {state.bookmarks.map((bookmark) => <BookmarkButton key={bookmark.url} bookmark={bookmark} />)}
        </div>}
    </div>;
}

function TabButton({tab, isActive}: {tab: TabInfo, isActive: boolean}) {
    const ref = useRef<HTMLDivElement>(null);
    const [failedIcon, setFailedIcon] = useState<string | null>(null);

    useEffect(() => {
        if (isActive)
            ref.current?.scrollIntoView({inline: "nearest", block: "nearest"});
    }, [isActive]);

    return <div
        ref={ref}
        className={classNames("tab", isActive && "active", tab.agentActive && "agent")}
        onAuxClick={(event) => event.button === 1 && void api.closeTab(tab.id)}
    >
        <button
            className="tabMain"
            role="tab"
            aria-selected={isActive}
            title={tab.agentActive ? `${tab.title} (agent working)` : tab.title}
            onClick={() => void api.switchTab(tab.id)}
        >
            {tab.isLoading
                ? <span className="spinner" />
                : tab.favicon != null && tab.favicon !== failedIcon
                    ? <img src={tab.favicon} alt="" referrerPolicy="no-referrer" onError={() => setFailedIcon(tab.favicon!)} />
                    : <Icon name="globe" />}
            <span className="tabTitle">{tab.title}</span>
        </button>
        <button className="tabClose" title="Close tab" aria-label={`Close ${tab.title}`} onClick={() => void api.closeTab(tab.id)}>
            <Icon name="close" />
        </button>
    </div>;
}

function AddressBar({tabId, url, focusRequest}: {tabId: string, url: string, focusRequest: number}) {
    const shown = url === "about:blank" ? "" : url;
    const inputRef = useRef<HTMLInputElement>(null);
    // A page that finishes loading mustn't wipe out what's being typed, but changing tabs should
    const [draft, setDraft] = useState<{tabId: string, text: string} | null>(null);

    // A page that changes its address clears the selection, and typing would then add to the old address
    useEffect(() => {
        if (draft == null && document.activeElement === inputRef.current)
            inputRef.current?.select();
    }, [shown]);

    useEffect(() => {
        if (focusRequest > 0) {
            inputRef.current?.focus();
            inputRef.current?.select();
        }
    }, [focusRequest]);

    return <input
        ref={inputRef}
        className="address"
        type="text"
        value={draft?.tabId === tabId ? draft.text : shown}
        placeholder="Search or enter an address"
        aria-label="Address"
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setDraft({tabId, text: event.target.value})}
        onFocus={(event) => event.target.select()}
        onBlur={() => setDraft(null)}
        onKeyDown={(event) => {
            if (event.nativeEvent.isComposing)
                return;

            if (event.key === "Enter") {
                void api.navigate(event.currentTarget.value);
                event.currentTarget.blur();
            } else if (event.key === "Escape") {
                setDraft(null);
                event.currentTarget.blur();
            }
        }}
    />;
}

function BookmarkButton({bookmark}: {bookmark: Bookmark}) {
    return <div className="bookmark">
        <button
            title={`${bookmark.title}\n${bookmark.url}`}
            onClick={(event) => void api.openBookmark(bookmark.url, event.metaKey || event.ctrlKey)}
            onAuxClick={(event) => event.button === 1 && void api.openBookmark(bookmark.url, true)}
        >
            {bookmark.title}
        </button>
        <button
            className="bookmarkRemove"
            title="Remove bookmark"
            aria-label={`Remove bookmark ${bookmark.title}`}
            onClick={() => void api.removeBookmark(bookmark.url)}
        >
            <Icon name="close" />
        </button>
    </div>;
}
